//! Convert saved harness conversations into the same Thread records used for native work.
use super::harness_threads::{HarnessBinding, HarnessEntry, HarnessReplyPhase, HarnessSession};
use super::*;
use crate::output::IncomingMedia;
use serde::Deserialize;
use collaboration::{ChildCodeResult, ChildReport, ChildSource, ChildSourcePin, ChildSourceProvenance, ChildSourceRoot, ChildTask};
#[path = "catalog_harness_legacy.rs"]
pub(super) mod legacy;
use legacy::ExternalChild;

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RuntimeError::Invalid(format!("Saved harness record is missing {name}")))
}

pub(super) fn migrate(tx: &Transaction<'_>, store: &crate::content::ContentStore) -> Result<()> {
    let _publication = store.begin_publication();
    harness_threads::initialize(tx)?;
    tx.execute("UPDATE thread_harness_bindings SET body=json_remove(
        json_set(body,'$.materialOwner',coalesce(json_extract(body,'$.materialOwner'),json_extract(body,'$.legacyMaterialOwner'))),
        '$.legacyMaterialOwner') WHERE json_type(body,'$.legacyMaterialOwner') IS NOT NULL", [])?;
    let epoch = bot::current_epoch(tx)?;
    let mut query = tx.prepare(&format!(
        "SELECT id,body,{} FROM external_conversations
         ORDER BY rowid",
        legacy::PUBLISHED_CONVERSATION,
    ))?;
    let mut delegates = tx.prepare("SELECT body FROM external_children ORDER BY rowid")?;
    let mut dispatches = std::collections::BTreeMap::new();
    let mut messages = std::collections::BTreeMap::<String, Vec<ExternalChild>>::new();
    for row in delegates.query_map([], |row| row.get::<_, String>(0))? {
        let child: ExternalChild = serde_json::from_str(&row?)?;
        if child.message_kind.is_none() {
            dispatches.insert(child.conversation_id.clone(), child);
        } else {
            messages.entry(child.conversation_id.clone()).or_default().push(child);
        }
    }
    for raw in query.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, bool>(2)?))
    })? {
        let (thread_id, body, published) = raw?;
        let conversation: Value = serde_json::from_str(&body)?;
        if field(&conversation, "id")? != thread_id {
            return Err(RuntimeError::Invalid(
                "Saved harness conversation ID does not match its record".into(),
            ));
        }
        let delegate = dispatches.remove(&thread_id);
        migrate_thread(
            tx,
            store,
            &thread_id,
            &conversation,
            epoch,
            delegate.as_ref(),
            messages.get(&thread_id).map(Vec::as_slice).unwrap_or_default(),
            !published,
        )?;
    }
    for (thread_id, child) in dispatches {
        let parent: Run = record(tx, "runs", &child.parent_run_id)?;
        let conversation = json!({
            "id":thread_id,"title":child.name,"configurationId":child.binding.configuration_id,
            "harness":child.binding.harness,"cwd":child.source.as_ref().and_then(|source|source["cwd"].as_str()).unwrap_or(""),
            "principalId":parent.principal_id,"createdAt":child.accepted_at_ms,"updatedAt":child.finished_at_ms.unwrap_or(child.accepted_at_ms),
            "parent":{"threadId":child.parent_thread_id}
        });
        let messages = messages.get(&thread_id).map(Vec::as_slice).unwrap_or_default();
        migrate_thread(tx, store, &thread_id, &conversation, epoch, Some(&child), messages, false)?;
    }
    tx.execute("INSERT OR IGNORE INTO model_reference_conversations(reference_id,conversation_id)
        SELECT h.reference_id,e.conversation_id FROM model_reference_holders h
        JOIN external_turns e ON e.id=h.holder", [])?;
    migrate_history_references(tx, store)?;
    migrate_exchange_waits(tx, store)?;
    followups::migrate_harness_destinations(tx, store)?;
    migrate_original_exchange_sources(tx)?;
    migrate_attachments(tx)?;
    migrate_execution_references(tx)?;
    migrate_work_events(tx)?;
    Ok(())
}

fn migrate_thread(
    tx: &Transaction<'_>,
    store: &crate::content::ContentStore,
    thread_id: &str,
    conversation: &Value,
    epoch: u64,
    delegate: Option<&ExternalChild>,
    legacy_messages: &[ExternalChild],
    draft: bool,
) -> Result<()> {
    let needs_release = conversation["deleted"] != true || conversation["cleanupPending"] == true;
    let private_workspace_id = if needs_release && conversation["privateWorkspace"] == true {
        Some(field(conversation, "workspaceId")?.to_owned())
    } else { None };
    if let Some(mut current) = harness_threads::binding(tx, thread_id)? {
        if private_workspace_id.is_some() {
            current.private_workspace_id = private_workspace_id;
            tx.execute("UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
                params![thread_id,encode(&current)?])?;
        }
        return Ok(());
    }
    let branch_id = format!("{thread_id}:main");
    let principal = conversation["principalId"].as_str();
    let configuration_id = field(conversation, "configurationId")?;
    let source = conversation
        .get("executionSource")
        .filter(|source| !source.is_null())
        .or_else(|| conversation.get("nativeWorkspace").filter(|source| !source.is_null()))
        .or_else(|| delegate.and_then(|child| child.source.as_ref()).and_then(|source| {
            source.get("nativeSource").or_else(|| source.get("executionSource")).filter(|value| value.is_object())
        }))
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    if let Some(source) = &source {
        let source: &launches::SourceSelection = source;
        source.validate()?;
    }
    let session = match (
        conversation["sessionId"].as_str(),
        conversation["nativeNamespace"].as_str(),
    ) {
        (None, None) => None,
        (Some(session_id), Some(namespace)) if !session_id.is_empty() && !namespace.is_empty() => {
            Some(HarnessSession {
                session_id: session_id.into(),
                namespace: namespace.into(),
            })
        }
        // An already cleaned-up conversation can keep its deletion record even
        // when the old session ID cannot identify a native session store.
        (Some(_), None) if !needs_release => None,
        _ => {
            return Err(RuntimeError::Invalid(
                "Saved harness session is missing its store identity".into(),
            ))
        }
    };
    let binding = HarnessBinding {
        configuration_id: configuration_id.into(),
        profile_id: conversation["profileId"]
            .as_str()
            .unwrap_or(configuration_id)
            .into(),
        harness: serde_json::from_value(conversation["harness"].clone())?,
        cwd: if delegate.is_some() {
            conversation["cwd"].as_str().unwrap_or_default()
        } else {
            field(conversation, "cwd")?
        }
        .into(),
        source,
        session,
        capabilities: None,
        terminal_session_id: conversation["terminalHandoff"].as_str().map(str::to_owned),
        private_workspace_id,
        transport: conversation
            .get("transport")
            .filter(|value| needs_release && !value.is_null())
            .cloned(),
        history_incomplete: conversation["nativeHistoryBefore"].is_string(),
        legacy_media_checked: false,
        draft,
        material_owner: Some(match conversation["parent"]["threadId"].as_str() {
            Some(parent) => scheduling::thread_family(tx, parent)?,
            None => format!("external:{thread_id}"),
        }),
        delegation: delegate.map(|child| child.binding.clone()),
        prepared_launch: delegate.and_then(|child| child.source.as_ref()).and_then(|source| {
            let binding = &source["executionBinding"];
            Some(harness_threads::HarnessLaunch {
                command: binding["launch"]["command"].as_str()?.into(),
                args: serde_json::from_value(binding["launch"]["args"].clone()).ok()?,
                configuration_identity: binding["configurationIdentity"].as_str()?.into(),
            })
        }),
    };
    let created =
        sql_number(conversation["createdAt"].as_u64().ok_or_else(|| {
            RuntimeError::Invalid("Saved harness creation time is invalid".into())
        })?)?;
    let updated =
        sql_number(conversation["updatedAt"].as_u64().ok_or_else(|| {
            RuntimeError::Invalid("Saved harness update time is invalid".into())
        })?)?;
    let deleted = conversation["deleted"]
        .as_bool()
        .unwrap_or(false)
        .then_some(updated);
    if let Some(child) = delegate {
        threads::insert(
            tx,
            thread_id,
            &branch_id,
            identity::ThreadKind::Child,
            bot::thread_owner(tx, &child.parent_thread_id)?.into_bot(),
        )?;
        principals::assign_new(tx, thread_id, principal)?;
        tx.execute(
            "INSERT INTO branches(id,thread_id,head) VALUES(?1,?2,NULL)",
            params![branch_id, thread_id],
        )?;
    } else {
        identity::create_public(tx, thread_id, &branch_id, None, principal, epoch, false)?;
    }
    threads::name(tx, thread_id, field(conversation, "title")?)?;
    tx.execute(
        "INSERT INTO thread_harness_bindings(thread_id,branch_id,principal,namespace,session_id,body)
         VALUES(?1,?2,?3,?4,?5,?6)",
        params![thread_id, branch_id, principal.unwrap_or(""), binding.session.as_ref().map(|v| &v.namespace),
            binding.session.as_ref().map(|v| &v.session_id), encode(&binding)?],
    )?;
    tx.execute(
        "UPDATE organization_positions SET kind='native' WHERE kind='external' AND id=?1",
        [thread_id],
    )?;

    let unresolved = if conversation["needsReview"] == true {
        tx.query_row("SELECT id FROM external_turns WHERE conversation_id=?1 AND json_extract(body,'$.status')='interrupted' ORDER BY rowid DESC LIMIT 1",
            [thread_id],|row|row.get::<_,String>(0)).optional()?
    } else {
        None
    };
    let mut head = None;
    let mut active = false;
    let mut query = tx.prepare(
        "SELECT id,body FROM external_turns WHERE conversation_id=?1 ORDER BY coalesce(json_extract(body,'$.historyPage'),0),rowid",
    )?;
    for raw in query.query_map([thread_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })? {
        let (run_id, body) = raw?;
        let turn: Value = serde_json::from_str(&body)?;
        let is_dispatch = delegate.is_some_and(|child| child.turn_id.as_deref() == Some(&run_id));
        if is_dispatch && deleted.is_none()
            && matches!(turn["status"].as_str(), Some("queued" | "awaiting_input"))
            && turn["steering"].is_null()
        {
            // The original Dispatch still owns its preparation and first Run.
            continue;
        }
        let is_message_request = legacy_messages.iter().any(|message| message.message_kind == Some(MessageKind::Request)
            && message.turn_id.as_deref() == Some(&run_id));
        if is_message_request
            && (turn["status"] == "queued" || turn["steering"].is_object())
        {
            // These are inputs. A supplement never owns its own execution.
            continue;
        }
        let state = match field(&turn, "status")? {
            "completed" => RunState::Completed,
            "failed" => RunState::Failed,
            "cancelled" => RunState::Cancelled,
            "interrupted"
                if turn["settlementPending"] != true
                    && conversation["activeTurn"] != run_id
                    && unresolved.as_deref() != Some(run_id.as_str()) =>
            {
                RunState::Failed
            }
            "preparing" if !is_dispatch && !is_message_request && turn["steering"].is_null() && deleted.is_none() => RunState::Accepted,
            "preparing" | "running" | "waiting_user" | "stopping" | "interrupted" => {
                RunState::Waiting
            }
            "queued" | "awaiting_input" if deleted.is_none() => RunState::Accepted,
            "queued" | "awaiting_input" => RunState::Cancelled,
            state => {
                return Err(RuntimeError::Invalid(format!(
                    "Unknown saved harness Run state {state}"
                )))
            }
        };
        let input = legacy::reference(tx, thread_id, &run_id, false)?
            .map(|reference| store.load(&reference))
            .transpose()?;
        let mut configuration = json!({});
        for key in ["model", "thinking", "mode", "config", "permissionProfile"] {
            if let Some(value) = turn["execution"]
                .get(key)
                .or_else(|| input.as_ref().and_then(|input| input.get(key)))
            {
                configuration[key] = value.clone();
            }
        }
        let wait_id = (state == RunState::Waiting).then(|| format!("{run_id}:harness-recovery"));
        let run = Run {
            id: run_id.clone(),
            thread_id: thread_id.into(),
            branch_id: branch_id.clone(),
            principal_id: principal.map(str::to_owned),
            state,
            revision: 1,
            epoch,
            configuration,
            waiting_on: wait_id.clone(),
            cancel_requested: false,
        };
        tx.execute(
            "INSERT INTO runs(id,branch_id,body) VALUES(?1,?2,?3)",
            params![run_id, branch_id, encode(&run)?],
        )?;
        model_references::admit_native(tx, &run)?;
        if let Some(at_ms) = turn["updatedAt"].as_u64() {
            usage_ledger::record_harness_usage(tx, &run, at_ms, json!(binding.harness), turn["usage"].clone())?;
        }
        let related: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM external_input_executions WHERE input_id=?1 AND role<>'primary')",
            [&run_id], |row| row.get(0),
        )?;
        if !related && (state == RunState::Waiting || turn["nativeId"].is_string()) {
            tx.execute(
                "INSERT INTO harness_run_sessions(run_id,thread_id,native_id,dispatched_epoch) VALUES(?1,?2,?3,?4)",
                params![run_id, thread_id, turn["nativeId"].as_str(), sql_number(epoch)?],
            )?;
        }
        if let Some(wait_id) = wait_id {
            if active {
                return Err(RuntimeError::Invalid(
                    "Saved harness session has several unresolved Runs".into(),
                ));
            }
            let cursor: u64 =
                tx.query_row("SELECT coalesce(max(cursor),0) FROM events", [], |row| {
                    read_number(row, 0)
                })?;
            let wait = Wait {
                id: wait_id.clone(),
                run_id: run_id.clone(),
                kind: "recovery.reconciled".into(),
                subject: run_id.clone(),
                after_cursor: cursor,
                deadline_at_ms: None,
                trigger_cursor: None,
                cancelled: false,
            };
            tx.execute(
                "INSERT INTO waits(id,run_id,body) VALUES(?1,?2,?3)",
                params![wait_id, run_id, encode(&wait)?],
            )?;
            tx.execute(
                "UPDATE branches SET active_run=?2 WHERE id=?1",
                params![branch_id, run_id],
            )?;
            active = true;
        }
        if state == RunState::Accepted {
            let input = input.ok_or_else(|| {
                RuntimeError::Invalid("Saved queued harness input has no original content".into())
            })?;
            copy_input(
                tx,
                store,
                &run,
                &input,
                InputState::Queued,
                turn["status"] == "awaiting_input",
            )?;
            continue;
        }
        let mut items = tx.prepare(
            "SELECT item.id,item.body FROM external_items item
             WHERE item.turn_id IN (SELECT ?1 UNION
                SELECT related.id FROM external_children message
                JOIN external_turns related ON related.id=json_extract(message.body,'$.turn_id')
                WHERE related.conversation_id=?2
                  AND json_extract(message.body,'$.message_kind')='request'
                  AND ((json_extract(related.body,'$.steering.state')='appended'
                    AND EXISTS(SELECT 1 FROM external_input_executions link
                        WHERE link.input_id=related.id AND link.turn_id=?1 AND link.role='supplement'))
                    OR (json_extract(related.body,'$.steering.state')='handled'
                      AND json_extract(related.body,'$.steering.targetTurnId')=?1))
             )
             ORDER BY item.rowid",
        )?;
        for raw in items.query_map(params![run_id,thread_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })? {
            let (item_id, reference) = raw?;
            let item = store.load(&serde_json::from_str(&reference)?)?;
            let entry = history_entry(&item, &binding.cwd)?;
            head = harness_threads::append_migrated_item(tx, store, &run, head, &item_id, entry)?;
        }
        if let Some(input) = input.filter(|_| turn["arrangementOccurrenceId"].is_string()) {
            let input_state = if state == RunState::Cancelled {
                InputState::Cancelled
            } else {
                InputState::Delivered
            };
            copy_input(tx, store, &run, &input, input_state, false)?;
        }
        copy_attachments(tx, &run)?;
    }
    if let Some(source) = &binding.source {
        branch_workspace::write(tx, &branch_id, 1, head.as_deref(), &Some(source.clone()))?;
    }
    if let Some(delegate) = delegate {
        migrate_delegation(
            tx,
            store,
            thread_id,
            &branch_id,
            delegate,
            &binding,
            head.as_deref(),
        )?;
    }
    for message in legacy_messages {
        migrate_message(tx, store, &branch_id, message, epoch, deleted.is_none() && conversation["archived"] != true)?;
    }
    if !active
        && deleted.is_none()
        && conversation["archived"] != true
        && binding.terminal_session_id.is_none()
    {
        inputs::promote_next(tx, &branch_id, &crate::message_time::MessageTime::default())?;
    }
    // The native history writer publishes activity for new messages. The
    // imported history must retain the original unread position and date.
    tx.execute(
        "UPDATE threads SET created_at_ms=?2,updated_at_ms=?3,pinned=?4,archived=?5,deleted_at_ms=?6,
            activity_cursor=?7,read_cursor=?8 WHERE id=?1",
        params![thread_id, created, updated, conversation["pinned"].as_bool().unwrap_or(false),
            conversation["archived"].as_bool().unwrap_or(false), deleted,
            sql_number(conversation["activityCursor"].as_u64().unwrap_or(0))?,
            sql_number(conversation["readCursor"].as_u64().unwrap_or(0))?],
    )?;
    Ok(())
}

fn saved_baseline(child: &ExternalChild) -> Option<(launches::SourceSelection, ChildSourcePin, ChildSourceProvenance)> {
    let baseline = child.source.as_ref()?.get("baseline")?;
    let selection: launches::SourceSelection = serde_json::from_value(baseline.get("source")?.clone()).ok()?;
    let pin: ChildSourcePin = serde_json::from_value(baseline.get("pin")?.clone()).ok()?;
    let provenance = serde_json::from_value(baseline.get("provenance")?.clone()).ok()?;
    if selection.validate().is_err() || pin.source.validate().is_err()
        || pin.source.mode != SourceMode::FixedBranch || pin.source.branch_id != selection.branch_id
        || pin.source.workspace_id != selection.workspace_id || pin.source.execution_workspace_id != selection.execution_workspace_id
        || pin.source.resource_owner != selection.resource_owner || pin.pin_id.is_empty() || pin.root.is_empty()
    {
        return None;
    }
    Some((selection, pin, provenance))
}

fn original_exchange_source(child: &ExternalChild) -> Result<Option<launches::SourceSelection>> {
    let Some(source) = &child.source else { return Ok(None) };
    if let Some(native) = source.get("nativeSource").filter(|value| !value.is_null()) {
        return Ok(Some(serde_json::from_value(native.clone())?));
    }
    let Some(baseline) = source.pointer("/baseline/source") else { return Ok(None) };
    let mut target: launches::SourceSelection = serde_json::from_value(baseline.clone())?;
    target.mode = SourceMode::Materialized;
    target.environment_run_id = Some(child.conversation_id.clone());
    Ok(Some(target))
}

fn migrate_delegation(
    tx: &Transaction<'_>,
    store: &crate::content::ContentStore,
    thread_id: &str,
    branch_id: &str,
    old: &ExternalChild,
    binding: &HarnessBinding,
    head: Option<&str>,
) -> Result<()> {
    let operation: Operation = record(tx, "operations", &old.operation_id)?;
    let original = tool_content::ToolIntent::from_operation(&operation)?;
    let run: Option<Run> = old
        .turn_id
        .as_ref()
        .map(|id| optional_record(tx, "runs", id))
        .transpose()?
        .flatten();
    let raw = if old.input_ref.is_null() {
        json!({})
    } else {
        store.load(&old.input_ref)?
    };
    let task = raw["task"]
        .as_str()
        .or_else(|| raw["text"].as_str())
        .unwrap_or(&old.name);
    let invocation = original.clone().load(store)?;
    let input =
        dispatch::DispatchInput::from_tool_call(&invocation.call.name, &invocation.call.arguments)?;
    let profile = dispatch::ChildSelectedProfile {
        workbench: None,
        model_selection_required: false,
        project_mcp: None,
        avatar: old.avatar.clone(),
        preset_id: input.preset.clone(),
        catalog_identity: None,
        work_mode: old.work_mode,
        tools: vec![],
        instructions: String::new(),
    };
    let mut configuration = json!({});
    for key in ["model", "thinking", "mode", "config", "permissionProfile"] {
        if let Some(value) = raw.get(key) {
            configuration[key] = value.clone();
        }
    }
    let baseline = saved_baseline(old);
    let baseline_missing = baseline.is_none()
        && run.is_some()
        && (old.handoff.is_some() || old.project_source.is_some() || binding.source.is_some())
        && old.work_mode != dispatch::ChildWorkMode::Shared;
    let source = if let Some((selection, pin, provenance)) = baseline {
        ChildSource::Ready {
            handoff: old.handoff.clone(), selection, pin,
            provenance_ref: store.save(&serde_json::to_value(provenance)?)?,
        }
    } else if old.work_mode != dispatch::ChildWorkMode::Shared && run.is_none() {
        old.handoff.clone().map(|handoff| ChildSource::Pending { handoff })
            .or_else(|| old.project_source.clone()).unwrap_or(ChildSource::Absent)
    } else if let Some(selection) = &binding.source {
        ChildSource::Shared {
            handoff: old.handoff.clone(),
            selection: selection.clone(),
        }
    } else if baseline_missing {
        ChildSource::Absent
    } else if let Some(handoff) = &old.handoff {
        let mut selection = handoff.source.clone();
        match &handoff.root {
            ChildSourceRoot::Physical { root } | ChildSourceRoot::Derived { root, .. } => {
                selection.mode = SourceMode::LiveRoot;
                selection.live_root = Some(root.clone());
                selection.native_scope = None;
                selection.branch_id = None;
                selection.revision = None;
                selection.environment_run_id = None;
                ChildSource::Shared {
                    handoff: Some(handoff.clone()),
                    selection,
                }
            }
            _ if run.is_none() => ChildSource::Pending {
                handoff: handoff.clone(),
            },
            _ => ChildSource::Absent,
        }
    } else {
        old.project_source.clone().unwrap_or(ChildSource::Absent)
    };
    let outcome = old
        .report
        .as_ref()
        .and_then(|value| match value["status"].as_str()? {
            "completed" => Some(Outcome::Succeeded),
            "cancelled" => Some(Outcome::Cancelled),
            "failed" => Some(Outcome::Failed),
            "interrupted" => Some(Outcome::Indeterminate),
            _ => None,
        });
    let terminal = run.as_ref().is_some_and(|run| run.state.terminal());
    let report = if run.is_none() || terminal {
        outcome.map(|outcome| ChildReport {
            attachments: vec![],
            error: None,
            outcome,
            sender_thread_id: thread_id.into(),
            run_id: run.as_ref().map(|run| run.id.clone()),
            history_ids: old
                .report
                .as_ref()
                .and_then(|report| report["items"].as_array())
                .into_iter()
                .flatten()
                .filter_map(|item| item["itemId"].as_str().map(str::to_owned))
                .collect(),
            detail: old
                .report
                .as_ref()
                .and_then(|value| value["detail"].as_str().map(str::to_owned)),
        })
    } else {
        None
    };
    let receipt = run.as_ref().map(|run| -> Result<_> {
        let input_id = tx.query_row(
            "SELECT id FROM history WHERE run_id=?1 AND json_extract(body,'$.source') IN ('user','agent') ORDER BY rowid LIMIT 1",
            [&run.id],|row|row.get(0),
        ).optional()?.unwrap_or_else(||run.id.clone());
        Ok(Receipt { thread_id:thread_id.into(), branch_id:branch_id.into(), run_id:run.id.clone(), input_id, cursor:old.cursor })
    }).transpose()?;
    let agent_id = tx.query_row(
        "SELECT agent_code FROM threads WHERE id=?1",
        [thread_id],
        |row| row.get(0),
    )?;
    let code_result = match (&source, old.work_mode) {
        _ if baseline_missing
            || (run.is_some() && matches!(source, ChildSource::Absent) && old.handoff.is_some()) =>
        {
            ChildCodeResult::Unavailable {
                code: "original_workspace_baseline_missing".into(),
                effect: Effect::Unknown,
            }
        }
        (ChildSource::Absent, _) => ChildCodeResult::NotApplicable,
        (_, dispatch::ChildWorkMode::IsolatedWrite) if !old.resources_released => ChildCodeResult::Pending,
        (_, dispatch::ChildWorkMode::IsolatedWrite) => ChildCodeResult::Unavailable {
            code: "check_original_harness_workspace".into(), effect: Effect::Unknown,
        },
        (_, dispatch::ChildWorkMode::ReadOnly) => ChildCodeResult::NoChanges,
        _ => ChildCodeResult::SharedSource,
    };
    let child = ChildTask {
        inherited_context: None,
        avatar: old.avatar.clone(),
        agent_id,
        name: old.name.clone(),
        execution_id: old.operation_id.clone(),
        operation_id: old.operation_id.clone(),
        parent_run_id: old.parent_run_id.clone(),
        parent_thread_id: old.parent_thread_id.clone(),
        parent_branch_id: old.parent_branch_id.clone(),
        origin: Some(original.origin().clone()),
        call_id: Some(original.call().call_id.clone()),
        child_thread_id: thread_id.into(),
        child_branch_id: branch_id.into(),
        project_id: input.project_id.clone(),
        input_ref: store.save(&serde_json::to_value(input)?)?,
        configuration_ref: store.save(&configuration)?,
        selected_profile_ref: store.save(&serde_json::to_value(profile)?)?,
        dispatch_context_ref: Value::Null,
        launch: None,
        source,
        code_result,
        state: old.state.clone(),
        revision: old.revision,
        cursor: old.cursor,
        receipt,
        report,
        resources_released: old.resources_released,
    };
    delegated::insert_initial(tx, &child, false)?;
    if binding.source.is_none() {
        if let Some(source) = child.source.selection() {
            let mut binding = binding.clone();
            binding.source = Some(source.clone());
            tx.execute(
                "UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
                params![thread_id, encode(&binding)?],
            )?;
            branch_workspace::write(tx, branch_id, 1, head, &Some(source.clone()))?;
        }
    }
    let mut execution = delegated::execution(tx, &child.execution_id)?;
    execution.original_exchange_source = original_exchange_source(old)?;
    execution.cancel_requested = old.cancel_requested;
    if terminal {
        execution.terminal_head = head.map(str::to_owned);
    }
    delegated::write_execution(tx, &execution)?;
    if let Some(run) = &run {
        model_references::bind_delegated_run(tx, &child.execution_id, &run.id)?;
    }
    let attachments: Vec<super::attachments::Attachment> = raw
        .get("attachments")
        .cloned()
        .filter(|v| !v.is_null())
        .map(serde_json::from_value)
        .transpose()?
        .unwrap_or_default();
    let material =
        super::attachments::incoming_input(raw["text"].as_str().unwrap_or(task), &attachments, &[]);
    let input_ref =
        store.save_user_history(&format!("child-input:{}", child.operation_id), &material)?;
    super::attachments::publish(
        tx,
        &super::attachments::AttachmentDelivery {
            source_thread_id: None,
            source_branch_id: None,
            holder_kind: "dispatch".into(),
            holder_id: child.operation_id.clone(),
            thread_id: thread_id.into(),
            branch_id: branch_id.into(),
            attachments,
            input_ref: Some(input_ref),
        },
    )?;
    migrate_delegation_waits(tx, &child.operation_id)
}

fn migrate_delegation_waits(tx: &Transaction<'_>, operation_id: &str) -> Result<()> {
    let mut rows = tx.prepare("SELECT body FROM waits WHERE json_extract(body,'$.kind')='external.child_settled' AND json_extract(body,'$.subject')=?1")?;
    let waits = rows
        .query_map([operation_id], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for raw in waits {
        let mut wait: Wait = serde_json::from_str(&raw)?;
        wait.kind = "operation.settled".into();
        put(tx, "waits", &wait.id, &wait)?;
    }
    Ok(())
}

fn migrate_message(
    tx: &Transaction<'_>,
    store: &crate::content::ContentStore,
    branch_id: &str,
    old: &ExternalChild,
    epoch: u64,
    available: bool,
) -> Result<()> {
    use crate::execution::{Content, ConversationItem, Provenance};
    use activation::IngressActivationFact as Activation;
    use inputs::{InputActivation, InputOrigin, QueuedInputMetadata};
    use messages::{MessageActor, MessageIdentity};

    let kind = old.message_kind.expect("message migration");
    let operation: Operation = record(tx, "operations", &old.operation_id)?;
    let intent = tool_content::ToolIntent::from_operation(&operation)?;
    let original = intent.clone().load(store)?;
    let input: messages::MessageInput = serde_json::from_value(original.call.arguments)?;
    let identity = MessageIdentity {
        message_id: format!("external-message:{}", old.operation_id),
        sender_thread_id: old.parent_thread_id.clone(),
        sender_branch_id: old.parent_branch_id.clone(),
        target_thread_id: old.conversation_id.clone(),
        target_branch_id: branch_id.into(),
        actor: MessageActor::Agent {
            run_id: old.parent_run_id.clone(),
            operation_id: old.operation_id.clone(),
            origin: intent.origin().clone(),
        },
        kind,
        reply_to: None,
        source_agent: None,
    };
    let (turn, actual) = match old.turn_id.as_deref() {
        Some(id) => {
            if !tx.query_row("SELECT EXISTS(SELECT 1 FROM external_turns WHERE id=?1)", [id], |row| row.get::<_, bool>(0))?
                && !available && old.report.is_some() {
                (None, None)
            } else {
            let turn = legacy::turn(tx, &old.conversation_id, id)?;
            let actual = turn["consumedByTurnId"].as_str()
                .or_else(|| (turn["steering"]["state"] == "handled")
                    .then(|| turn["steering"]["targetTurnId"].as_str()).flatten())
                .unwrap_or(id).to_owned();
            (Some(turn), Some(actual))
            }
        }
        None => (None, None),
    };
    let cancelled = old.cancel_requested
        || old.report.as_ref().is_some_and(|report| report["status"] == "cancelled")
        || turn.as_ref().is_some_and(|turn| turn["status"] == "cancelled");
    let undelivered = !old.receipt_published && match (kind, &turn) {
        (MessageKind::Inform, None) => true,
        (MessageKind::Request, Some(turn)) => turn["consumedByTurnId"].is_null()
            && (turn["status"] == "queued" && turn["steering"].is_null()
                || matches!(turn["steering"]["state"].as_str(), Some("accepted" | "rejected"))),
        _ => false,
    };
    let observed = turn.as_ref().is_some_and(|turn| {
        (turn["status"] == "completed" && turn["steering"].is_null())
            || (turn["steering"]["state"] == "appended" && turn["consumedByTurnId"].is_string())
            || turn["steering"]["state"] == "handled"
    }) || (kind == MessageKind::Inform
        && old.report.as_ref().is_some_and(|report| report["status"] == "completed"));
    let run = actual.as_ref().map(|id| optional_record::<Run>(tx, "runs", id)).transpose()?.flatten();
    let payload = if old.input_ref.is_null() && !available && old.report.is_some() {
        json!({"text": input.text})
    } else {
        store.load(&old.input_ref)?
    };
    let configuration = saved_configuration(&payload);
    let first = if kind == MessageKind::Request && undelivered && !cancelled && available
        && activation::latest_run(tx, branch_id)?.is_none()
        && !tx.query_row("SELECT EXISTS(SELECT 1 FROM child_tasks WHERE child_thread_id=?1)",
            [&old.conversation_id], |row| row.get::<_, bool>(0))?
    {
        let id = actual.as_ref().ok_or_else(|| RuntimeError::Invalid("Saved request has no input identity".into()))?;
        let run = Run {
            id: id.clone(), thread_id: old.conversation_id.clone(), branch_id: branch_id.into(),
            principal_id: principals::thread(tx, &old.conversation_id)?,
            state: RunState::Accepted, epoch, revision: 1, waiting_on: None, cancel_requested: false,
            configuration: configuration.clone(),
        };
        tx.execute("INSERT INTO runs(id,branch_id,body) VALUES(?1,?2,?3)",params![run.id,run.branch_id,encode(&run)?])?;
        model_references::admit_native(tx, &run)?;
        Some(run.id)
    } else {
        None
    };
    let (state, activation, run_id) = if cancelled {
        (InputState::Cancelled, Activation::Cancelled { run_id: None, execution_id: None }, None)
    } else if let Some(run) = run.as_ref().filter(|_| observed) {
        (InputState::Delivered, Activation::Bound { run_id: run.id.clone(), execution_id: None }, Some(run.id.clone()))
    } else if let Some(id) = first {
        (InputState::Queued, Activation::Bound { run_id: id.clone(), execution_id: None }, Some(id))
    } else if undelivered {
        let activation = if kind == MessageKind::Inform { Activation::Passive } else { Activation::Pending { execution_id: None } };
        (InputState::Queued, activation, None)
    } else {
        (InputState::Queued, Activation::Failed {
            execution_id: None, code: "check_original_harness_session".into(),
        }, None)
    };
    let attachments: Vec<attachments::Attachment> = payload.get("attachments")
        .filter(|value| !value.is_null()).cloned().map(serde_json::from_value).transpose()?.unwrap_or_default();
    let text = payload["text"].as_str().or_else(|| payload["task"].as_str()).unwrap_or_default();
    let content = if attachments.is_empty() {
        Content::Text { text: text.into() }
    } else {
        Content::Output { output: attachments::output(text.into(), &attachments, vec![]) }
    };
    let history = store.save_history(&serde_json::to_value(ConversationItem {
        id: identity.message_id.clone(),
        provenance: Provenance::AgentMessage { thread_id: identity.sender_thread_id.clone() },
        content,
        opaque: None,
        resource_activation: None,
    })?, &None)?;
    let delivered_cursor = if state == InputState::Delivered {
        Some(event(tx, run_id.as_deref().expect("observed input Run"), 1,
            "message.delivered", json!({"input_id":identity.message_id}))?)
    } else {
        None
    };
    let key = format!("message:tool:{}", old.operation_id);
    messages::migrate_command(tx, store, &key, messages::MessageReceipt {
        identity: identity.clone(), accepted_cursor: old.cursor, accepted_at_ms: old.accepted_at_ms,
    }, input)?;
    let row = QueuedInputMetadata {
        id: identity.message_id.clone(),
        thread_id: old.conversation_id.clone(),
        branch_id: branch_id.into(),
        run_id,
        mode: if kind == MessageKind::Request { InputMode::NextRun } else { InputMode::Boundary },
        state,
        revision: old.revision,
        cursor: old.cursor,
        origin: InputOrigin::Message {
            identity: identity.clone(), command_key: key, activation,
            configuration: (configuration != json!({})).then_some(configuration), edited_intent: None,
        },
        activation: if kind == MessageKind::Request { InputActivation::Activating } else { InputActivation::Passive },
        delivered_cursor,
    };
    tx.execute("INSERT INTO input_queue(id,branch_id,run_id,mode,state,cursor,origin,activation,sender_thread_id,sender_branch_id,body)
        VALUES(?1,?2,?3,?4,?5,?6,'message',?7,?8,?9,?10)", params![
            row.id, row.branch_id, row.run_id, encode(&row.mode)?.trim_matches('"'), encode(&row.state)?.trim_matches('"'),
            sql_number(row.cursor)?, encode(&row.activation)?.trim_matches('"'), identity.sender_thread_id, identity.sender_branch_id, encode(&row)?
        ])?;
    tx.execute("INSERT INTO input_history_content(input_id,body) VALUES(?1,?2)", params![row.id, encode(&history)?])?;
    attachments::publish(tx, &attachments::AttachmentDelivery {
        source_thread_id: None, source_branch_id: None, holder_kind: "input".into(), holder_id: row.id.clone(),
        thread_id: row.thread_id.clone(), branch_id: row.branch_id.clone(), attachments, input_ref: None,
    })?;
    let waiting = migrate_message_waits(tx, &identity, old, cancelled)?;
    if let Some(run) = run.filter(|run| run.state.terminal() && observed && (!old.receipt_published || waiting)) {
        bot_reports::publish_run_pending(tx, &run)?;
    }
    Ok(())
}

fn migrate_message_waits(
    tx: &Transaction<'_>,
    identity: &messages::MessageIdentity,
    old: &ExternalChild,
    cancelled: bool,
) -> Result<bool> {
    let mut query = tx.prepare("SELECT body FROM waits WHERE json_extract(body,'$.kind')='external.child_settled' AND json_extract(body,'$.subject')=?1")?;
    let rows = query.query_map([&old.operation_id], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut waiting = false;
    for body in rows {
        let wait: Wait = serde_json::from_str(&body)?;
        let Some(operation_id) = wait.id.strip_prefix("child-wait:") else { continue };
        let mut operation: Operation = record(tx, "operations", operation_id)?;
        if operation.phase != OperationPhase::Waiting || operation.waiting_on.as_deref() != Some(wait.id.as_str()) {
            continue;
        }
        messages::reply_wait::register(tx, &mut operation, identity, old.cursor, wait.deadline_at_ms, old.accepted_at_ms)?;
        let mut sender: Run = record(tx, "runs", &operation.run_id)?;
        if sender.waiting_on.as_deref() == Some(wait.id.as_str()) {
            sender.waiting_on = operation.waiting_on.clone();
            put(tx, "runs", &sender.id, &sender)?;
        }
        if wait.cancelled || cancelled {
            let id = operation.waiting_on.as_deref().expect("Registered message wait");
            let mut migrated: Wait = record(tx, "waits", id)?;
            migrated.cancelled = true;
            put(tx, "waits", id, &migrated)?;
        }
        // The original acceptance is shared with the committed tool call receipt.
        put(tx, "operations", &operation.id, &operation)?;
        tx.execute("DELETE FROM resumptions WHERE wait_id=?1", [&wait.id])?;
        tx.execute("DELETE FROM waits WHERE id=?1", [&wait.id])?;
        waiting |= !wait.cancelled && !cancelled;
    }
    Ok(waiting)
}

fn saved_configuration(input: &Value) -> Value {
    let mut configuration = json!({});
    for key in ["model", "thinking", "mode", "config", "permissionProfile"] {
        if let Some(value) = input.get(key) {
            configuration[key] = value.clone();
        }
    }
    configuration
}

fn user_input(value: &Value) -> Result<Value> {
    let mut input = json!({"text":value["text"].as_str().unwrap_or("")});
    for key in [
        "contentReferences",
        "contentReferenceOccurrences",
        "attachmentImageReferences",
    ] {
        if let Some(field) = value.get(key) {
            input[key] = field.clone();
        }
    }
    if let Some(files) = value.get("attachments") {
        input["fileAttachments"] = files.clone();
    }
    let images = media(value)?;
    if !images.is_empty() {
        input["attachments"] = serde_json::to_value(images)?;
    }
    Ok(input)
}

fn media(item: &Value) -> Result<Vec<IncomingMedia>> {
    item["images"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|image| {
            Ok(IncomingMedia {
                media_type: field(image, "mimeType")?.into(),
                data_base64: field(image, "data")?.into(),
            })
        })
        .collect()
}

fn history_entry(item: &Value, cwd: &str) -> Result<HarnessEntry> {
    let kind = field(item, "kind")?;
    let id = field(item, "id")?.to_owned();
    let text = item["text"].as_str().unwrap_or("").to_owned();
    let attachments = item
        .get("attachments")
        .filter(|value| !value.is_null())
        .cloned()
        .map(serde_json::from_value)
        .transpose()?
        .unwrap_or_default();
    if kind == "user" && item["senderThreadId"].is_null() {
        return Ok(HarnessEntry::User {
            input: user_input(item)?,
            item_id: None,
        });
    }
    if let Some(tool) = item["tool"].as_object() {
        let raw_name = tool.get("name").and_then(Value::as_str).unwrap_or("tool");
        let (name, mut arguments, result) = migrated_tool(raw_name, item, cwd);
        if !arguments.is_object() {
            arguments = json!({"input":arguments});
        }
        let outcome = match tool.get("status").and_then(Value::as_str) {
            Some("completed") => Outcome::Succeeded,
            Some("failed") => Outcome::Failed,
            _ => Outcome::Indeterminate,
        };
        return Ok(HarnessEntry::Tool {
            name,
            call_id: id,
            arguments,
            result,
            outcome,
            text: Some(text),
            media: media(item)?,
            attachments,
        });
    }
    Ok(match kind {
        "assistant" => HarnessEntry::Assistant {
            item_id: id,
            text,
            phase: item
                .get("phase")
                .filter(|value| !value.is_null())
                .cloned()
                .map(serde_json::from_value::<HarnessReplyPhase>)
                .transpose()?,
            media: media(item)?,
            attachments,
        },
        "reasoning" => HarnessEntry::Reasoning { item_id: id, text },
        "notice" | "user" | "plan" | "tool" => HarnessEntry::Notice { text },
        kind => {
            return Err(RuntimeError::Invalid(format!(
                "Unknown saved harness history kind {kind}"
            )))
        }
    })
}

fn migrated_tool(name: &str, item: &Value, cwd: &str) -> (String, Value, Value) {
    let tool = &item["tool"];
    let mut input = tool.get("input").cloned().unwrap_or_else(|| json!({}));
    let mapped = match name {
        "Read" | "read" => "file_read",
        "Edit" | "edit" => "file_edit",
        "Write" | "write" | "fileChange" => "file_write",
        "Bash" | "bash" | "commandExecution" => "process_spawn",
        "Glob" | "glob" => "file_list",
        "Grep" | "grep" => "file_search",
        "WebFetch" | "webfetch" => "webfetch",
        _ => name,
    };
    if let Some(path) = input
        .get("file_path")
        .or_else(|| input.get("path"))
        .and_then(Value::as_str)
    {
        let path = path.replace('\\', "/");
        let cwd = cwd.replace('\\', "/");
        let relative = path
            .strip_prefix(cwd.trim_end_matches('/'))
            .and_then(|path| path.strip_prefix('/'))
            .unwrap_or(&path);
        if let Some(fields) = input.as_object_mut() {
            fields.insert("path".into(), json!(relative));
        }
    }
    let result = json!({"original":tool.get("output"),"blocks":item.get("blocks"),
        "attachments":item.get("attachments"),"harnessTool":name});
    (mapped.to_owned(), input, result)
}

fn copy_input(
    tx: &Transaction<'_>,
    store: &crate::content::ContentStore,
    run: &Run,
    input: &Value,
    state: InputState,
    passive: bool,
) -> Result<()> {
    let revision = tx.query_row(
        "SELECT revision FROM external_inputs WHERE id=?1",
        [&run.id],
        |row| read_number(row, 0),
    )?;
    let cursor = event(
        tx,
        &run.id,
        run.revision,
        "input.queued",
        json!({"input_id":run.id,"mode":"next_run"}),
    )?;
    let activation = if passive {
        inputs::InputActivation::Passive
    } else {
        inputs::InputActivation::Activating
    };
    let mode = if passive {
        InputMode::Boundary
    } else {
        InputMode::NextRun
    };
    let row = inputs::QueuedInputMetadata {
        id: run.id.clone(),
        thread_id: run.thread_id.clone(),
        branch_id: run.branch_id.clone(),
        run_id: Some(run.id.clone()),
        mode,
        state,
        revision,
        cursor,
        origin: inputs::InputOrigin::UserIngress,
        activation,
        delivered_cursor: (state == InputState::Delivered).then_some(cursor),
    };
    tx.execute(
        "INSERT INTO input_queue(id,branch_id,run_id,mode,state,cursor,origin,activation,body)
         VALUES(?1,?2,?1,?3,?4,?5,'user',?6,?7)",
        params![
            run.id,
            run.branch_id,
            encode(&mode)?.trim_matches('"'),
            encode(&state)?.trim_matches('"'),
            sql_number(cursor)?,
            if passive { "passive" } else { "activating" },
            encode(&row)?
        ],
    )?;
    let reference = store.save_user_history(&run.id, &user_input(input)?)?;
    tx.execute(
        "INSERT INTO input_history_content(input_id,body) VALUES(?1,?2)",
        params![run.id, encode(&reference)?],
    )?;
    copy_attachments(tx, run)
}

fn copy_attachments(tx: &Transaction<'_>, run: &Run) -> Result<()> {
    if let Some(mut delivery) = attachments::read(tx, "external_turn", &run.id)? {
        delivery.holder_kind = "input".into();
        delivery.branch_id = run.branch_id.clone();
        attachments::publish(tx, &delivery)?;
    }
    Ok(())
}


fn migrate_exchange_waits(tx: &Transaction<'_>, store: &crate::content::ContentStore) -> Result<()> {
    let mut query = tx.prepare("SELECT body FROM operations
        WHERE json_type(body,'$.host_job.codeExchange')='object'
          AND (json_extract(body,'$.phase')!='terminal' OR coalesce(json_extract(body,'$.external_receipt.executor_stopped'),0)=0)")?;
    let bodies: Vec<String> = query.query_map([], |row| row.get(0))?.collect::<std::result::Result<_, _>>()?;
    for body in bodies {
        let mut decoded: Value = serde_json::from_str(&body)?;
        let saved_queue = decoded.pointer_mut("/host_job/codeExchange").and_then(Value::as_object_mut)
            .ok_or_else(|| RuntimeError::Invalid("Saved exchange queue is missing".into()))?;
        if let Some(value) = saved_queue.remove("externalOperationId") {
            saved_queue.insert("afterExecutionId".into(), value);
        }
        let mut operation: Operation = serde_json::from_value(decoded)?;
        let queue = operation.host_job.as_mut().and_then(|job| job.code_exchange.as_mut())
            .ok_or_else(|| RuntimeError::Invalid("Saved exchange queue is missing its native Operation".into()))?;
        let mut output = store.load_output(&queue.request_ref)?;
        if output.data["kind"] != "external" {
            put(tx, "operations", &operation.id, &operation)?;
            continue;
        }
        let saved = &output.data["child"];
        let stored_id = field(saved, "operation_id")?;
        let dispatch_id = saved["dispatch_operation_id"].as_str().unwrap_or(stored_id);
        let execution_id = queue.after_execution_id.as_deref().unwrap_or(dispatch_id);
        let execution = delegated::execution(tx, execution_id)?;
        let child = delegated::relation(tx, &execution.child_operation_id)?;
        if child.child_thread_id != field(saved, "conversation_id")? || child.operation_id != dispatch_id {
            return Err(RuntimeError::Invalid("Saved exchange does not match its original child".into()));
        }
        let direction = field(&output.data, "direction")?;
        match direction {
            "send" => {
                if (queue.target_thread_id != child.parent_thread_id || queue.target_branch_id != child.parent_branch_id)
                    && (queue.target_thread_id != child.child_thread_id || queue.target_branch_id != child.child_branch_id) {
                    return Err(RuntimeError::Invalid("Saved exchange target does not match its original child".into()));
                }
                queue.target_thread_id = child.child_thread_id.clone();
                queue.target_branch_id = child.child_branch_id.clone();
                if queue.after_execution_id.is_some() { queue.after_execution_id = Some(execution.execution_id.clone()); }
            }
            "receive" => (),
            _ => return Err(RuntimeError::Invalid("Unknown saved file exchange direction".into())),
        }
        output.data = json!({
            "kind": if queue.started { "original_journal" } else { "prepared_peer" },
            "authority": output.data["authority"], "branchId": output.data["branchId"],
            "self": output.data["self"], "direction": direction, "result": output.data["result"],
            "peer": {"threadId":child.child_thread_id,"branchId":child.child_branch_id,
                     "executionId":execution.execution_id,"name":execution.name},
            "journal": queue.started.then(|| json!({
                "operation_id":stored_id,"dispatch_operation_id":saved["dispatch_operation_id"],
                "conversation_id":saved["conversation_id"],"parent_branch_id":saved["parent_branch_id"],
                "handoff":saved["handoff"],"source":saved["source"]
            })),
        });
        queue.request_ref = store.save_output(&output)?;
        put(tx, "operations", &operation.id, &operation)?;
    }
    tx.execute("UPDATE operations SET body=json_remove(json_set(body,'$.host_job.codeExchange.afterExecutionId',
        json_extract(body,'$.host_job.codeExchange.externalOperationId')),'$.host_job.codeExchange.externalOperationId')
        WHERE json_type(body,'$.host_job.codeExchange.externalOperationId') IS NOT NULL", [])?;
    Ok(())
}

fn migrate_history_references(tx: &Transaction<'_>, store: &crate::content::ContentStore) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct SavedRead {
        conversation_id: String,
        snapshot_ref: Value,
        query: Value,
        position: usize,
    }
    let mut query = tx.prepare(
        "SELECT id,target FROM model_references r WHERE owner='external_history'
          AND EXISTS(SELECT 1 FROM model_reference_holders holder WHERE holder.reference_id=r.id)",
    )?;
    let saved: Vec<(i64, String)> = query.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<std::result::Result<_, _>>()?;
    for (id, value) in saved {
        let read: SavedRead = serde_json::from_str(&value)?;
        let snapshot = store.load(&read.snapshot_ref)?;
        if snapshot["conversationId"] != read.conversation_id {
            return Err(RuntimeError::Invalid("Saved history reference belongs to a different conversation".into()));
        }
        let records = snapshot["items"].as_array().ok_or_else(|| RuntimeError::Invalid("Invalid saved history reference".into()))?;
        let branch: Option<String> = tx.query_row(
            "SELECT branch_id FROM thread_harness_bindings WHERE thread_id=?1",
            [&read.conversation_id], |row| row.get(0),
        ).optional()?;
        let Some(branch) = branch else {
            return Err(RuntimeError::Invalid("Saved history reference has no original Thread".into()));
        };
        let deleted: bool = tx.query_row("SELECT deleted_at_ms IS NOT NULL FROM threads WHERE id=?1",
            [&read.conversation_id], |row| row.get(0))?;
        if deleted { continue; }
        let mut history = std::collections::BTreeMap::new();
        for record in records {
            let item = field(record, "itemId")?;
            let run: Option<String> = tx.query_row(
                "SELECT run_id FROM history WHERE id=?1 AND thread_id=?2",
                params![item, read.conversation_id], |row| row.get(0),
            ).optional()?;
            if let Some(run) = run { history.insert(item, run); }
        }
        let mut query = read.query;
        let item_read = query["kind"] == "item";
        let boundary = |key: &str| -> Result<Option<usize>> {
            query[key].as_str().map(|item| records.iter().position(|record| record["itemId"] == item)
                .ok_or_else(|| RuntimeError::Invalid("Saved history boundary is missing from its snapshot".into())))
                .transpose()
        };
        let after = boundary("afterId")?;
        let before = boundary("beforeId")?;
        let mut candidates: Vec<_> = records.iter().enumerate()
            .filter(|(i, _)| after.is_none_or(|after| *i > after) && before.is_none_or(|before| *i < before))
            .map(|(_, record)| field(record, "itemId")).collect::<Result<_>>()?;
        if query["kind"] == "recent" || query["direction"] == "older" { candidates.reverse(); }
        let missing_boundary = ["afterId", "beforeId", "itemId"].iter().any(|key| {
            query[key].as_str().is_some_and(|item| !history.contains_key(item))
        });
        if missing_boundary || !records.is_empty() && history.is_empty() {
            return Err(RuntimeError::Invalid("Saved history reference has no matching native history".into()));
        }
        let head = records.iter().rev().find_map(|record| {
            record["itemId"].as_str().filter(|item| history.contains_key(item))
        });
        let run = history.values().next().filter(|run| history.values().all(|other| other == *run));
        let anchor = json!({"kind":"family_anchor","thread":read.conversation_id,"branch":branch,"run":run,"head":head});
        let mut view = json!({"anchor":anchor});
        if item_read {
            // Offsets belonged to the legacy serialization. Reopen the same item
            // at its start in the native representation.
            query["offset"] = json!(0);
        } else {
            let _: family::FamilyReadQuery = serde_json::from_value(query.clone())?;
            if read.position > 0 {
                let next = candidates.iter().skip(read.position).find(|item| history.contains_key(**item))
                    .ok_or_else(|| RuntimeError::Invalid("Saved history continuation has no matching native page".into()))?;
                view["cursor"] = json!({"kind":"family_read","anchor":anchor,"query":query,"next":next});
            }
        }
        let target = json!({"tool":family::READ_TOOL,
            "arguments":{"threadId":read.conversation_id,"branchId":branch,"runId":run,"query":query},
            "view":view,"originalReference":id});
        tx.execute("UPDATE model_references SET owner='history',target=?2 WHERE id=?1", params![id, encode(&target)?])?;
    }
    Ok(())
}

fn migrate_original_exchange_sources(tx: &Transaction<'_>) -> Result<()> {
    let mut query = tx.prepare("SELECT x.body FROM external_children x JOIN delegated_executions d ON d.id=x.id")?;
    for row in query.query_map([], |row| row.get::<_, String>(0))? {
        let child: ExternalChild = serde_json::from_str(&row?)?;
        if let Some(source) = original_exchange_source(&child)? {
            let mut execution = delegated::execution(tx, &child.operation_id)?;
            execution.original_exchange_source = Some(source);
            delegated::write_execution(tx, &execution)?;
        }
    }
    Ok(())
}

fn migrate_attachments(tx: &Transaction<'_>) -> Result<()> {
    let mut query = tx.prepare("SELECT d.body FROM attachment_deliveries d WHERE d.holder_kind='external_turn'")?;
    for row in query.query_map([], |row| row.get::<_, String>(0))? {
        let mut delivery: attachments::AttachmentDelivery = serde_json::from_str(&row?)?;
        let branch: Option<String> = tx.query_row(
            "SELECT branch_id FROM thread_harness_bindings WHERE thread_id=?1",
            [&delivery.thread_id], |row| row.get(0),
        ).optional()?;
        if let Some(branch) = branch {
            let holder: Option<String> = tx.query_row(
                "SELECT id FROM input_queue WHERE branch_id=?2 AND id=?1
                 UNION ALL SELECT id FROM runs WHERE branch_id=?2 AND id=?1
                 UNION ALL SELECT m.id FROM external_children c JOIN input_queue m ON m.id='external-message:'||c.id
                 WHERE m.branch_id=?2 AND json_extract(c.body,'$.turn_id')=?1 LIMIT 1",
                params![delivery.holder_id,branch], |row| row.get(0),
            ).optional()?;
            if let Some(holder) = holder {
                let original = std::mem::replace(&mut delivery.holder_id, holder);
                delivery.holder_kind = "input".into();
                delivery.branch_id = branch;
                if let Some(mut previous) = attachments::read(tx, "input", &delivery.holder_id)? {
                    for attachment in delivery.attachments {
                        if !previous.attachments.iter().any(|saved| saved.reference == attachment.reference) {
                            previous.attachments.push(attachment);
                        }
                    }
                    previous.input_ref = previous.input_ref.or(delivery.input_ref);
                    delivery = previous;
                }
                attachments::publish(tx, &delivery)?;
                tx.execute("INSERT OR IGNORE INTO model_reference_holders
                    SELECT reference_id,?2 FROM model_reference_holders WHERE holder=?1",
                    params![original,delivery.holder_id])?;
                model_references::publish_holder_scope(tx, &delivery.holder_id, &delivery.thread_id)?;
            }
        }
    }
    tx.execute_batch("
        DELETE FROM attachment_deliveries WHERE holder_kind='external_turn';
        DROP INDEX attachment_deliveries_thread;
        ALTER TABLE attachment_deliveries RENAME TO previous_attachment_deliveries;
    ")?;
    attachments::initialize(tx)?;
    tx.execute_batch("INSERT INTO attachment_deliveries SELECT * FROM previous_attachment_deliveries;
        DROP TABLE previous_attachment_deliveries")?;
    Ok(())
}

fn migrate_execution_references(tx: &Transaction<'_>) -> Result<()> {
    // Execution numbers are stable within the original agent code. Native and
    // migrated codes may address the same Run or delegated execution.
    tx.execute_batch("
        ALTER TABLE model_executions RENAME TO previous_model_executions;
        CREATE TABLE model_executions(owner_kind TEXT NOT NULL,owner_id TEXT NOT NULL,
            sequence INTEGER NOT NULL CHECK(sequence>0),kind TEXT NOT NULL,identity TEXT NOT NULL,
            PRIMARY KEY(owner_kind,owner_id,sequence));
        INSERT INTO model_executions SELECT * FROM previous_model_executions WHERE owner_kind='thread';
        INSERT INTO model_executions
        SELECT 'harness_alias',e.owner_id,e.sequence,'delegated',d.id
        FROM previous_model_executions e JOIN delegated_executions d ON d.id=e.identity
        WHERE e.kind='external_child';
        INSERT INTO model_executions
        SELECT 'harness_alias',e.owner_id,e.sequence,'native',r.id
        FROM previous_model_executions e
        LEFT JOIN external_children c ON e.kind='external_child' AND c.id=e.identity
        JOIN runs r ON r.id=coalesce(json_extract(c.body,'$.turn_id'),e.identity)
        JOIN branches b ON b.id=r.branch_id AND b.thread_id=e.owner_id
        WHERE e.owner_kind='external' AND NOT EXISTS(SELECT 1 FROM model_executions n
            WHERE n.owner_kind='harness_alias' AND n.owner_id=e.owner_id AND n.sequence=e.sequence);
        DROP TABLE previous_model_executions;
        DELETE FROM model_execution_aliases WHERE owner_kind='external';
        UPDATE model_agents SET owner_kind='harness_alias' WHERE owner_kind='external';
        DELETE FROM organization_positions WHERE kind='external'
            AND NOT EXISTS(SELECT 1 FROM thread_harness_bindings WHERE thread_id=organization_positions.id);
        DELETE FROM organization_positions WHERE kind='external'
            AND EXISTS(SELECT 1 FROM organization_positions n WHERE n.kind='native'
                       AND n.id=organization_positions.id AND n.scope=organization_positions.scope);
        UPDATE organization_positions SET kind='native' WHERE kind='external';
    ")?;
    let mut targets = tx.prepare("SELECT operation_id,purpose,target FROM model_bound_targets
        WHERE purpose IN ('child-target','child-cancel-target') AND json_extract(target,'$.target.kind')='external'")?;
    let rows: Vec<(String, String, String)> = targets.query_map([], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?
        .collect::<std::result::Result<_, _>>()?;
    for (operation, purpose, raw) in rows {
        let old: Value = serde_json::from_str(&raw)?;
        let reference = field(&old, "reference")?;
        let native = model_references::resolve_execution_reference(tx, reference)?;
        tx.execute("UPDATE model_bound_targets SET target=?3 WHERE operation_id=?1 AND purpose=?2",
            params![operation,purpose,encode(&native)?])?;
    }
    Ok(())
}

fn migrate_work_events(tx: &Transaction<'_>) -> Result<()> {
    let mut query = tx.prepare("SELECT cursor, data FROM events WHERE subject='bot-work-pending'
        AND kind='bot.work_pending' AND json_extract(data,'$.kind') IN ('external_attention','external_report','external_arrangement_report')
        AND NOT EXISTS(SELECT 1 FROM input_queue WHERE id='bot-work-event:'||events.cursor)
        AND NOT EXISTS(SELECT 1 FROM deliveries WHERE observer='bot-work-suppressed' AND fact_cursor=events.cursor)")?;
    for raw in query.query_map([], |row| Ok((row.get::<_, i64>(0)?,row.get::<_, String>(1)?)))? {
        let (cursor, raw) = raw?;
        let data: Value = serde_json::from_str(&raw)?;
        if data["kind"] == "external_report" {
            let operation = field(&data, "operationId")?;
            let delivered: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM deliveries WHERE observer='bot-external-report' AND request=?1)",
                [operation], |row| row.get(0),
            )?;
            if !delivered {
                if let Some(execution) = optional_record::<delegated::DelegatedExecution>(tx, "delegated_executions", operation)? {
                    if execution.report.is_some() {
                        bot_reports::publish_pending(tx, operation, execution.revision)?;
                    }
                }
            }
        } else if data["kind"] == "external_arrangement_report" {
            let run_id = field(&data, "turnId")?;
            if let Some(run) = optional_record::<Run>(tx, "runs", run_id)? {
                let target = field(&data, "targetThreadId")?;
                let branch = field(&data, "targetBranchId")?;
                event(tx, "bot-work-pending", run.revision, "bot.work_pending",
                    json!({"kind":"run_report","runId":run.id,"sourceThreadId":run.thread_id,
                           "sourceBranchId":run.branch_id,"targetThreadId":target,"targetBranchId":branch}))?;
            }
        }
        tx.execute("INSERT INTO deliveries(observer,fact_cursor,request,state)
            VALUES('bot-work-suppressed',?1,'replaced_by_native_thread',json_quote('committed'))", [cursor])?;
    }
    Ok(())
}
