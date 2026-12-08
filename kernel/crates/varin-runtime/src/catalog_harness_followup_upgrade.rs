//! Translate legacy arrangement destinations and delivery receipts once during upgrade.
use super::*;

pub(in crate::catalog) fn migrate_harness_destinations(
    tx: &Transaction<'_>,
    store: &crate::content::ContentStore,
) -> Result<()> {
    fn destination(tx: &Transaction<'_>, thread: &str, user_input: bool) -> Result<EventDeliveryTarget> {
        let branch_id = tx.query_row(
            "SELECT branch_id FROM thread_harness_bindings WHERE thread_id=?1", [thread], |row| row.get(0),
        ).optional()?.unwrap_or_else(|| format!("{thread}:main"));
        Ok(EventDeliveryTarget { thread_id: thread.into(), branch_id, user_input })
    }
    fn remove(value: &mut Value, key: &str) -> Option<Value> {
        value.as_object_mut()?.remove(key).filter(|value| !value.is_null())
    }
    fn string(value: &Value) -> Result<&str> {
        value.as_str().filter(|id| !id.is_empty())
            .ok_or_else(|| RuntimeError::Invalid("Invalid saved arrangement destination".into()))
    }
    fn rows(tx: &Transaction<'_>, query: &str) -> Result<Vec<(String, String)>> {
        Ok(tx.prepare(query)?.query_map([], |row| Ok((row.get(0)?,row.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?)
    }
    for (id, raw) in rows(tx, "SELECT id,body FROM followups WHERE json_type(body,'$.external_conversation_id') IS NOT NULL")? {
        let mut body: Value = serde_json::from_str(&raw)?;
        if let Some(thread) = remove(&mut body, "external_conversation_id") {
            body["delivery_target"] = serde_json::to_value(destination(tx, string(&thread)?, false)?)?;
        }
        put(tx, "followups", &id, &body)?;
    }
    for (id, raw) in rows(tx, "SELECT id,body FROM followup_event_routes WHERE json_type(body,'$.externalConversationId') IS NOT NULL")? {
        let mut body: Value = serde_json::from_str(&raw)?;
        if let Some(thread) = remove(&mut body, "externalConversationId") {
            let target = destination(tx, string(&thread)?, body["userInput"] == true)?;
            body["threadId"] = json!(target.thread_id);
            body["branchId"] = json!(target.branch_id);
        }
        put(tx, "followup_event_routes", &id, &body)?;
    }
    for (followup_id, raw) in rows(tx, "SELECT followup_id,body FROM followup_occurrences
        WHERE json_type(body,'$.external_delivery') IS NOT NULL OR json_type(body,'$.target.externalConversationId') IS NOT NULL
           OR EXISTS(SELECT 1 FROM external_turns WHERE id=followup_occurrences.input_id)")? {
        let mut body: Value = serde_json::from_str(&raw)?;
        let receipt = remove(&mut body, "external_delivery");
        let target = remove(&mut body["target"], "externalConversationId");
        let mut occurrence: Occurrence = serde_json::from_value(body)?;
        if let Some(thread) = target {
            occurrence.target = Some(destination(tx, string(&thread)?, occurrence.user_input)?);
        }
        let turn_id = if let Some(receipt) = &receipt {
            Some(string(&receipt["turn_id"])?)
        } else { occurrence.input_id.as_deref() };
        if let Some(turn_id) = turn_id {
            let saved: Option<(String, String)> = tx.query_row(
                "SELECT conversation_id,body FROM external_turns WHERE id=?1", [turn_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            ).optional()?;
            if let Some((thread, raw)) = saved {
                if receipt.as_ref().is_some_and(|receipt| receipt["conversation_id"] != thread) {
                    return Err(RuntimeError::Invalid("Saved arrangement receipt belongs to another conversation".into()));
                }
                let turn: Value = serde_json::from_str(&raw)?;
                if turn["arrangementOccurrenceId"] != occurrence.id {
                    return Err(RuntimeError::Invalid("Saved arrangement receipt belongs to another occurrence".into()));
                }
                let target = destination(tx, &thread, occurrence.user_input)?;
                let existing: Option<QueuedInputMetadata> = optional_record(tx, "input_queue", turn_id)?;
                let run: Run = record(tx, "runs", turn_id)?;
                let existed = existing.is_some();
                let mut input = if let Some(input) = existing {
                    input
                } else {
                    let state = match run.state {
                        RunState::Cancelled => InputState::Cancelled,
                        RunState::Accepted => return Err(RuntimeError::Invalid("Saved arrangement is missing queued input".into())),
                        _ => InputState::Delivered,
                    };
                    let cursor = event(tx, &run.id, run.revision, "input.queued",
                        json!({"input_id":turn_id,"mode":"next_run"}))?;
                    QueuedInputMetadata {
                        id: turn_id.into(), thread_id: thread.clone(), branch_id: target.branch_id.clone(),
                        run_id: Some(run.id), mode: if occurrence.passive { InputMode::Boundary } else { InputMode::NextRun },
                        state, revision: 1, cursor, origin: InputOrigin::UserIngress,
                        activation: if occurrence.passive { inputs::InputActivation::Passive } else { inputs::InputActivation::Activating },
                        delivered_cursor: (state == InputState::Delivered).then_some(cursor),
                    }
                };
                let mut consumer: Option<String> = tx.query_row(
                    "SELECT link.turn_id FROM external_input_executions link
                     JOIN runs r ON r.id=link.turn_id AND r.branch_id=?2
                     WHERE link.input_id=?1 AND link.role!='primary' ORDER BY link.rowid LIMIT 1",
                    params![turn_id,target.branch_id], |row| row.get(0),
                ).optional()?;
                if consumer.is_some() {
                    input.state = InputState::Delivered;
                    input.delivered_cursor = Some(input.delivered_cursor.unwrap_or(input.cursor));
                } else if input.state == InputState::Delivered || !occurrence.passive {
                    consumer = input.run_id.clone();
                }
                let activation = if input.state == InputState::Cancelled {
                    IngressActivationFact::Cancelled { run_id: consumer.clone(), execution_id: None }
                } else if occurrence.passive {
                    IngressActivationFact::Passive
                } else if let Some(run_id) = &consumer {
                    IngressActivationFact::Bound { run_id: run_id.clone(), execution_id: None }
                } else {
                    IngressActivationFact::Pending { execution_id: None }
                };
                input.run_id = consumer;
                input.origin = InputOrigin::Followup { user_input: occurrence.user_input,
                    followup_id, occurrence_id: occurrence.id.clone(), generation: occurrence.generation,
                    activation, goal: None };
                if existed {
                    tx.execute("UPDATE input_queue SET run_id=?2,state=?3,origin='followup',body=?4 WHERE id=?1",
                        params![turn_id,input.run_id,encode(&input.state)?.trim_matches('"'),encode(&input)?])?;
                } else {
                    tx.execute("INSERT INTO input_queue(id,branch_id,run_id,mode,state,cursor,origin,activation,body)
                        VALUES(?1,?2,?3,?4,?5,?6,'followup',?7,?8)",
                        params![turn_id,input.branch_id,input.run_id,encode(&input.mode)?.trim_matches('"'),
                            encode(&input.state)?.trim_matches('"'),sql_number(input.cursor)?,
                            encode(&input.activation)?.trim_matches('"'),encode(&input)?])?;
                }
                if let Some(old) = super::super::harness_migration::legacy::reference(tx, &thread, turn_id, false)? {
                    let payload = store.load(&old)?;
                    if let Some(history) = payload.get("_eventHistory") {
                        store.load_history_payload(history)?;
                        tx.execute("INSERT INTO input_history_content(input_id,body) VALUES(?1,?2)
                            ON CONFLICT(input_id) DO UPDATE SET body=excluded.body", params![turn_id,encode(history)?])?;
                    }
                }
                if let TriggerEvidence::PluginEvents { calendar_occurrence_id: Some(calendar), .. } = &occurrence.evidence {
                    calendar::bind_arrangement_input(tx, calendar, turn_id)?;
                }
                occurrence.input_id = Some(turn_id.into());
                occurrence.target = Some(target);
            } else if receipt.is_some() {
                return Err(RuntimeError::Invalid("Saved arrangement receipt has no original input".into()));
            }
        }
        tx.execute("UPDATE followup_occurrences SET input_id=?2,body=?3 WHERE id=?1",
            params![occurrence.id,occurrence.input_id,encode(&occurrence)?])?;
    }
    Ok(())
}
