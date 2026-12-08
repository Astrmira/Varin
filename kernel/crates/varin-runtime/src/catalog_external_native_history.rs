//! Persist observations from a native session under its existing product binding.
use super::*;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeHistory {
    pub namespace: String,
    pub session_id: String,
    pub turns: Vec<NativeTurn>,
    pub before: Option<String>,
    pub next_cursor: Option<String>,
    pub reconcile: Option<ReconcileTurn>,
    #[serde(default)]
    pub media_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconcileTurn {
    turn_id: String,
    native_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeTurn {
    native_id: String,
    status: String,
    created_at: Option<u64>,
    fork_checkpoint: Option<String>,
    items: Vec<Value>,
}

pub(super) fn initialize_indexes(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS external_native_bindings ON external_conversations(
            json_extract(body,'$.nativeNamespace'),json_extract(body,'$.sessionId'),coalesce(json_extract(body,'$.principalId'),'')
        ) WHERE json_extract(body,'$.nativeNamespace') IS NOT NULL AND json_extract(body,'$.deleted')=0;
        CREATE INDEX IF NOT EXISTS external_native_turns ON external_turns(
            conversation_id,json_extract(body,'$.nativeId')
        ) WHERE json_extract(body,'$.nativeId') IS NOT NULL;",
    )?;
    Ok(())
}

pub(super) fn find(
    tx: &Transaction<'_>, namespace: &str, session: &str, principal: Option<&str>,
) -> Result<Option<Value>> {
    let found: Option<String> = tx.query_row(
        "SELECT body FROM external_conversations WHERE json_extract(body,'$.deleted')=0
         AND json_extract(body,'$.nativeNamespace')=?1 AND json_extract(body,'$.sessionId')=?2
         AND coalesce(json_extract(body,'$.principalId'),'')=?3",
        params![namespace,session,principal.unwrap_or("")], |row| row.get(0),
    ).optional()?;
    Ok(found.map(|body| serde_json::from_str(&body)).transpose()?)
}

pub(in crate::catalog) fn initialize_deleted_index(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch("CREATE INDEX IF NOT EXISTS external_deleted_native_bindings ON external_conversations(
        json_extract(body,'$.nativeNamespace'),json_extract(body,'$.sessionId'),coalesce(json_extract(body,'$.principalId'),'')
    ) WHERE json_extract(body,'$.nativeNamespace') IS NOT NULL AND json_extract(body,'$.deleted')=1;")?;
    Ok(())
}

pub(super) fn was_deleted(tx: &Transaction<'_>, namespace: &str, session: &str, principal: Option<&str>) -> Result<bool> {
    Ok(tx.query_row("SELECT EXISTS(SELECT 1 FROM external_conversations WHERE json_extract(body,'$.deleted')=1
        AND json_extract(body,'$.nativeNamespace')=?1 AND json_extract(body,'$.sessionId')=?2
        AND coalesce(json_extract(body,'$.principalId'),'')=?3)",
        params![namespace, session, principal.unwrap_or("")], |row| row.get(0))?)
}

pub(super) fn begin_operation(tx: &Transaction<'_>, key: &str, intent: &Value) -> Result<Value> {
    super::required(key)?;
    let key = format!("native-operation:{key}");
    let intent = encode(intent)?;
    let existing: Option<(String, String)> = tx.query_row(
        "SELECT intent,receipt FROM external_commands WHERE id=?1", [&key],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?;
    if let Some((saved, receipt)) = existing {
        if saved != intent {
            return Err(RuntimeError::Conflict("native operation key was reused with different input".into()));
        }
        return Ok(serde_json::from_str(&receipt)?);
    }
    tx.execute("INSERT INTO external_commands VALUES(?1,?2,?3)",
        params![key, intent, encode(&json!({"state":"dispatched"}))?])?;
    Ok(json!({"state":"begin"}))
}

pub(super) fn finish_operation(tx: &Transaction<'_>, key: &str, intent: &Value, receipt: &Value) -> Result<Value> {
    let key = format!("native-operation:{key}");
    let body: String = tx.query_row(
        "SELECT receipt FROM external_commands WHERE id=?1 AND intent=?2",
        params![key, encode(intent)?], |r| r.get(0),
    )?;
    let saved: Value = serde_json::from_str(&body)?;
    if &saved == receipt {
        return Ok(saved);
    }
    if saved["state"] != "dispatched" || !matches!(receipt["state"].as_str(), Some("confirmed" | "rejected")) {
        return Err(RuntimeError::Conflict("native operation receipt is already settled".into()));
    }
    tx.execute("UPDATE external_commands SET receipt=?2 WHERE id=?1", params![key, encode(receipt)?])?;
    Ok(receipt.clone())
}

fn product_turn(id: &str, native: &str) -> Result<String> {
    let key = serde_json::to_vec(&(id, native))?;
    Ok(format!("external-history:{}", hex::encode(Sha256::digest(key))))
}

impl NativeHistory {
    pub(super) fn prepare(&self, id: &str, content: &crate::content::ContentStore) -> Result<Vec<Vec<Value>>> {
        super::required(&self.namespace)?;
        super::required(&self.session_id)?;
        self.turns.iter().map(|turn| {
            super::required(&turn.native_id)?;
            if turn.status == "running" { return Ok(Vec::new()); }
            if !matches!(turn.status.as_str(), "completed" | "failed" | "cancelled" | "recorded") {
                return Err(RuntimeError::Invalid("invalid native history turn status".into()));
            }
            let repair = self.reconcile.as_ref().filter(|r| r.native_id == turn.native_id);
            let turn_id = repair.map(|r| Ok(r.turn_id.clone())).unwrap_or_else(|| product_turn(id, &turn.native_id))?;
            turn.items.iter().map(|item| {
                if self.media_only && !has_images(item) { return Ok(Value::Null); }
                if repair.is_some() && item["kind"] == "user" { return Ok(Value::Null); }
                let native_id = item["id"].as_str().unwrap_or_default();
                super::required(native_id)?;
                let mut body = item.clone();
                body["id"] = json!(format!("{turn_id}:{native_id}"));
                body["turnId"] = json!(turn_id);
                content.save(&body)
            }).collect()
        }).collect()
    }

    pub(super) fn merge(&self, tx: &Transaction<'_>, conversation: &mut Value, refs: &[Vec<Value>],
        content: &crate::content::ContentStore) -> Result<bool> {
        if conversation["nativeNamespace"] != self.namespace || conversation["sessionId"] != self.session_id {
            return Err(RuntimeError::Conflict("native history belongs to another binding".into()));
        }
        if self.media_only {
            return self.merge_media(tx, conversation["id"].as_str().unwrap(), refs, content);
        }
        if let Some(before) = &self.before {
            if conversation["nativeHistoryBefore"] != *before { return Ok(false); }
            if self.next_cursor.as_ref() == Some(before) {
                return Err(RuntimeError::Invalid("native history cursor did not advance".into()));
            }
        }
        let page = self.before.as_ref().map(|_| conversation["nativeHistoryPage"].as_i64().unwrap_or(0) - 1);
        let id = conversation["id"].as_str().unwrap();
        let mut changed = false;
        for (turn, items) in self.turns.iter().zip(refs) {
            let mut confirmed_receipt = None;
            let repair = self.reconcile.as_ref().filter(|r| r.native_id == turn.native_id);
            if turn.status == "running" || (repair.is_none() && items.is_empty()) { continue; }
            let existing: Option<String> = tx.query_row(
                "SELECT t.body FROM external_turns t WHERE t.conversation_id=?1 AND json_extract(t.body,'$.nativeId')=?2
                 AND NOT EXISTS(SELECT 1 FROM external_input_executions e WHERE e.input_id=t.id AND e.role<>'primary') LIMIT 1",
                params![id,turn.native_id], |row| row.get(0),
            ).optional()?;
            let settled = if turn.status == "recorded" { "completed" } else { turn.status.as_str() };
            let turn_id = if let Some(repair) = repair {
                let Some(saved) = existing else { continue; };
                let mut body: Value = serde_json::from_str(&saved)?;
                if body["id"] != repair.turn_id || body["status"] != "interrupted" { continue; }
                if let Some(checkpoint) = &turn.fork_checkpoint { body["forkCheckpoint"] = json!(checkpoint); }
                if turn.status != "recorded" {
                    body["status"] = json!(turn.status);
                    body["updatedAt"] = json!(super::now());
                    body.as_object_mut().unwrap().remove("error");
                    let pending = body.as_object_mut().unwrap().remove("settlementPending");
                    tx.execute(
                        "UPDATE external_turns SET body=json_set(body,'$.status',?3,'$.updatedAt',?4)
                         WHERE conversation_id=?1 AND id IN
                         (SELECT input_id FROM external_input_executions WHERE turn_id=?2 AND role<>'primary')",
                        params![id,repair.turn_id,turn.status,sql_number(super::now())?],
                    )?;
                    if pending == Some(json!(true)) { confirmed_receipt = Some(body.clone()); }
                }
                put(tx, "external_turns", &repair.turn_id, &body)?;
                repair.turn_id.clone()
            } else {
                if existing.is_some() { continue; }
                let turn_id = product_turn(id, &turn.native_id)?;
                let timestamp = turn.created_at.unwrap_or_else(super::now);
                let mut body = json!({
                    "id":turn_id,"conversationId":id,"key":turn_id,"nativeId":turn.native_id,
                    "origin":"native_history","createdAt":timestamp,"updatedAt":timestamp,"status":settled,
                    "recordedOnly":turn.status=="recorded"
                });
                if let Some(checkpoint) = &turn.fork_checkpoint { body["forkCheckpoint"] = json!(checkpoint); }
                if let Some(page) = page { body["historyPage"] = json!(page); }
                tx.execute("INSERT INTO external_turns VALUES(?1,?2,?1,?3)", params![turn_id,id,encode(&body)?])?;
                turn_id
            };
            changed = true;
            for (item, reference) in turn.items.iter().zip(items) {
                if reference.is_null() { continue; }
                let native_id = item["id"].as_str().unwrap();
                tx.execute(
                    "INSERT INTO external_items(id,conversation_id,turn_id,native_id,body,kind,tool_status)
                     VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(turn_id,native_id) DO UPDATE SET
                        body=excluded.body,kind=excluded.kind,tool_status=excluded.tool_status",
                    params![format!("{turn_id}:{native_id}"),id,turn_id,native_id,encode(reference)?,
                        item["kind"].as_str(),item["tool"]["status"].as_str()],
                )?;
            }
            if let Some(receipt) = confirmed_receipt {
                super::followups::external::publish_reports(tx, &receipt)?;
            }
        }
        if let Some(page) = page {
            conversation["nativeHistoryPage"] = json!(page);
            conversation["nativeHistoryBefore"] = json!(self.next_cursor);
            changed = true;
        }
        Ok(changed)
    }

    fn merge_media(&self, tx: &Transaction<'_>, id: &str, refs: &[Vec<Value>],
        content: &crate::content::ContentStore) -> Result<bool> {
        let mut changed = false;
        for (turn, items) in self.turns.iter().zip(refs) {
            let turn_id = product_turn(id, &turn.native_id)?;
            for (item, reference) in turn.items.iter().zip(items) {
                if reference.is_null() { continue; }
                let item_id = format!("{turn_id}:{}", item["id"].as_str().unwrap());
                let saved: Option<String> = tx.query_row(
                    "SELECT i.body FROM external_items i JOIN external_turns t ON t.id=i.turn_id
                     WHERE i.id=?1 AND i.conversation_id=?2 AND i.kind=?3
                     AND json_extract(t.body,'$.origin')='native_history'",
                    params![item_id,id,item["kind"].as_str()], |r| r.get(0),
                ).optional()?;
                let Some(saved) = saved else { continue; };
                let previous: Value = serde_json::from_str(&saved)?;
                if &previous == reference || has_images(&content.load(&previous)?) { continue; }
                tx.execute("UPDATE external_items SET body=?2 WHERE id=?1", params![item_id,encode(reference)?])?;
                changed = true;
            }
        }
        Ok(changed)
    }
}

fn has_images(item: &Value) -> bool {
    item["images"].as_array().is_some_and(|images| !images.is_empty())
}
