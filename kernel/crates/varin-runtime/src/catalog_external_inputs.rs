//! Input custody for external sessions. The product identity also addresses any
//! execution started for the input, so existing task and history links still resolve.
use super::*;

pub(in crate::catalog) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE external_inputs (
            id TEXT PRIMARY KEY REFERENCES external_turns(id) ON DELETE CASCADE,
            conversation_id TEXT NOT NULL REFERENCES external_conversations(id),
            original_ref TEXT NOT NULL, edited_ref TEXT, revision INTEGER NOT NULL DEFAULT 1,
            preview TEXT
         );
         CREATE INDEX external_inputs_conversation ON external_inputs(conversation_id);
         CREATE TABLE external_input_executions (
            input_id TEXT NOT NULL REFERENCES external_inputs(id) ON DELETE CASCADE,
            turn_id TEXT NOT NULL REFERENCES external_turns(id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK(role IN ('primary','supplement','inform')),
            PRIMARY KEY(input_id,turn_id)
         );
         CREATE INDEX external_input_executions_turn ON external_input_executions(turn_id,input_id);",
    )?;
    Ok(())
}

pub(in crate::catalog) fn upgrade(tx: &Transaction<'_>) -> Result<()> {
    initialize(tx)?;
    tx.execute_batch(
        "INSERT INTO external_inputs(id,conversation_id,original_ref)
         SELECT id,conversation_id,json_extract(body,'$.inputRef') FROM external_turns
         WHERE json_type(body,'$.inputRef')='object';
         INSERT INTO external_input_executions(input_id,turn_id,role)
         SELECT i.id,COALESCE(json_extract(t.body,'$.consumedByTurnId'),i.id),
           CASE WHEN json_extract(t.body,'$.steering.state')='appended' THEN 'supplement'
                WHEN json_extract(t.body,'$.consumedByTurnId') IS NOT NULL THEN 'inform' ELSE 'primary' END
         FROM external_inputs i JOIN external_turns t ON t.id=i.id
         WHERE json_extract(t.body,'$.consumedByTurnId') IS NOT NULL
            OR (json_extract(t.body,'$.nativeId') IS NOT NULL AND json_extract(t.body,'$.steering') IS NULL);
         UPDATE external_turns SET body=json_remove(body,'$.inputRef','$.consumedByTurnId')
         WHERE json_type(body,'$.inputRef') IS NOT NULL OR json_type(body,'$.consumedByTurnId') IS NOT NULL;",
    )?;
    Ok(())
}

pub(in crate::catalog) fn check_format(db: &Connection) -> Result<()> {
    db.prepare("SELECT id,conversation_id,original_ref,edited_ref,revision,preview FROM external_inputs")?;
    db.prepare("SELECT input_id,turn_id,role FROM external_input_executions")?;
    Ok(())
}

#[cfg(test)]
pub(in crate::catalog) fn restore_legacy_layout(db: &Connection) {
    db.execute_batch(
        "UPDATE external_turns AS t SET body=json_set(body,'$.inputRef',json((
           SELECT original_ref FROM external_inputs i WHERE i.id=t.id
         ))) WHERE EXISTS(SELECT 1 FROM external_inputs i WHERE i.id=t.id);
         UPDATE external_turns AS t SET body=json_set(body,'$.consumedByTurnId',(
           SELECT turn_id FROM external_input_executions e WHERE e.input_id=t.id AND e.role<>'primary' ORDER BY e.rowid LIMIT 1
         )) WHERE EXISTS(SELECT 1 FROM external_input_executions e WHERE e.input_id=t.id AND e.role<>'primary');
         DROP TABLE external_input_executions;
         DROP TABLE external_inputs;"
    ).unwrap();
}

pub(in crate::catalog) fn link(db: &Connection, input: &str, execution: &str, role: &str) -> Result<()> {
    db.execute("INSERT INTO external_input_executions(input_id,turn_id,role) VALUES(?1,?2,?3)
        ON CONFLICT(input_id,turn_id) DO NOTHING", params![input, execution, role])?;
    Ok(())
}

pub(in crate::catalog) fn detach_staged(db: &Connection, execution: &str) -> Result<()> {
    db.execute("DELETE FROM external_input_executions WHERE turn_id=?1 AND role='inform'", [execution])?;
    Ok(())
}

pub(super) fn project_consumer(db: &Connection, value: &mut Value) -> Result<()> {
    let target: Option<String> = db.query_row(
        "SELECT turn_id FROM external_input_executions WHERE input_id=?1 AND role<>'primary' ORDER BY rowid LIMIT 1",
        [value["id"].as_str()], |row| row.get(0),
    ).optional()?;
    if let Some(target) = target { value["consumedByTurnId"] = json!(target); }
    Ok(())
}

pub(in crate::catalog) fn put_turn(db: &Connection, id: &str, value: &Value) -> Result<()> {
    if value.get("consumedByTurnId").is_some() {
        let mut stored = value.clone();
        stored.as_object_mut().unwrap().remove("consumedByTurnId");
        put(db, "external_turns", id, &stored)
    } else {
        put(db, "external_turns", id, value)
    }
}

pub(in crate::catalog) fn insert(tx: &Transaction<'_>, conversation: &str, id: &str, reference: &Value) -> Result<()> {
    if !reference.is_object() {
        return Err(RuntimeError::Invalid("external input requires retained content".into()));
    }
    tx.execute(
        "INSERT INTO external_inputs(id,conversation_id,original_ref) VALUES(?1,?2,?3)",
        params![id, conversation, encode(reference)?],
    )?;
    Ok(())
}

pub(in crate::catalog) fn reference(db: &Connection, conversation: &str, id: &str, original: bool) -> Result<Option<Value>> {
    let raw: Option<String> = db.query_row(
        "SELECT CASE WHEN ?3 THEN original_ref ELSE coalesce(edited_ref,original_ref) END
         FROM external_inputs WHERE id=?1 AND conversation_id=?2",
        params![id, conversation, original], |row| row.get(0),
    ).optional()?;
    Ok(raw.map(|raw| serde_json::from_str(&raw)).transpose()?)
}

pub(in crate::catalog) fn revoke(db: &Connection, conversation: &str, id: &str) -> Result<()> {
    db.execute("DELETE FROM external_inputs WHERE id=?1 AND conversation_id=?2", params![id, conversation])?;
    Ok(())
}

pub(super) fn edit(tx: &Transaction<'_>, conversation: &str, id: &str, revision: u64, reference: &Value) -> Result<u64> {
    let changed = tx.execute(
        "UPDATE external_inputs SET edited_ref=?4,revision=revision+1 WHERE id=?1 AND conversation_id=?2 AND revision=?3",
        params![id, conversation, sql_number(revision)?, encode(reference)?],
    )?;
    if changed == 0 {
        return Err(RuntimeError::Conflict("external queued input changed while editing".into()));
    }
    Ok(revision + 1)
}

pub(super) fn require_editable(db: &Connection, turn: &Value) -> Result<()> {
    let child: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM external_children WHERE id=?1)",
        [turn["key"].as_str().unwrap_or_default()], |row| row.get(0))?;
    if child || turn["status"] != "queued" || !turn["control"].is_null() || !turn["arrangementOccurrenceId"].is_null()
        || !turn["steering"].is_null() || !turn["consumedByTurnId"].is_null()
    {
        return Err(RuntimeError::Conflict("the input is no longer editable in this queue".into()));
    }
    Ok(())
}

pub(super) fn set_preview(tx: &Transaction<'_>, id: &str, input: &Value) -> Result<()> {
    let text: String = input["text"].as_str().unwrap_or_default().trim().chars().take(160).collect();
    tx.execute("UPDATE external_inputs SET preview=?2 WHERE id=?1",params![id,text])?;
    Ok(())
}
