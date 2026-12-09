//! Read and convert the last Catalog format with separate harness storage.
use super::*;
use serde::Deserialize;

pub(super) const PUBLISHED_CONVERSATION: &str = "(
    json_type(external_conversations.body,'$.nativeHistoryBefore') IS NOT NULL
    OR json_type(external_conversations.body,'$.parent') IS 'object'
    OR EXISTS(SELECT 1 FROM external_turns WHERE conversation_id=external_conversations.id)
)";

fn required(s: &str) -> Result<()> {
    if s.trim().is_empty() {
        Err(RuntimeError::Invalid("external identity is empty".into()))
    } else {
        Ok(())
    }
}
#[cfg(test)]
pub(in crate::catalog) fn initialize_new(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch("CREATE TABLE external_settings(id TEXT PRIMARY KEY,body TEXT NOT NULL);
        CREATE TABLE external_conversations(id TEXT PRIMARY KEY,body TEXT NOT NULL);
        CREATE TABLE external_turns(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES external_conversations(id),request_key TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(conversation_id,request_key));
        CREATE TABLE external_items(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES external_conversations(id),turn_id TEXT NOT NULL REFERENCES external_turns(id),native_id TEXT NOT NULL,body TEXT NOT NULL,kind TEXT,tool_status TEXT,UNIQUE(turn_id,native_id));
        CREATE INDEX external_items_conversation ON external_items(conversation_id);
        CREATE TABLE external_commands(id TEXT PRIMARY KEY,intent TEXT NOT NULL,receipt TEXT NOT NULL);
        CREATE TABLE external_children(id TEXT PRIMARY KEY,body TEXT NOT NULL);
        CREATE INDEX external_children_pending ON external_children(id) WHERE json_extract(body,'$.receipt_published')=0 OR json_extract(body,'$.resources_released')=0;")?;
    tx.execute(
        "INSERT INTO external_settings VALUES('settings',?1)",
        [encode(
            &json!({"revision":0,"defaultAgent":null,"agents":[]}),
        )?],
    )?;
    Ok(())
}
pub(in crate::catalog) fn check_format(db: &Connection) -> Result<()> {
    for sql in [
        "SELECT id,body FROM external_settings",
        "SELECT id,body FROM external_conversations",
        "SELECT id,conversation_id,request_key,body FROM external_turns",
        "SELECT id,conversation_id,turn_id,native_id,body,kind,tool_status FROM external_items",
        "SELECT id,intent,receipt FROM external_commands",
        "SELECT id,body FROM external_children",
    ] {
        db.prepare(sql)?;
    }
    let mut statement=db.prepare("SELECT body FROM external_conversations")?;
    let rows=statement.query_map([],|row|row.get::<_,String>(0))?;
    for row in rows {
        let value:Value=serde_json::from_str(&row?)?;
        if let Some(source)=value.get("executionSource") { let source:super::launches::SourceSelection=serde_json::from_value(source.clone())?;source.validate()?; }
        if let Some(transport)=value.get("transport") {
            if transport["conversationId"]!=value["id"] || transport["source"]!=value["executionSource"] || transport["configurationId"]!=value["configurationId"]
                || transport["harness"]!=value["harness"] || transport["id"]!=transport["processId"]
                || !matches!(transport["state"].as_str(),Some("pending"|"bound"|"closed")) {
                return Err(RuntimeError::Invalid("External transport storage identity is invalid".into()));
            }
            required(transport["id"].as_str().unwrap_or(""))?;
            if transport["state"]=="bound" { for field in ["authorityId","resourceEpoch","configurationIdentity"] { required(transport[field].as_str().unwrap_or(""))?; } }
        }
    }
    Ok(())
}

pub(in crate::catalog) fn require_turn_owner(db: &Connection, id: &str, turn_id: &str) -> Result<Value> {
    let v: Value = record(db, "external_turns", turn_id)?;
    if v["conversationId"] != id {
        return Err(RuntimeError::Invalid(
            "external turn belongs to another conversation".into(),
        ));
    }
    Ok(v)
}

pub(super) fn turn(db: &Connection, id: &str, turn_id: &str) -> Result<Value> {
    let mut turn = require_turn_owner(db, id, turn_id)?;
    project_consumer(db, &mut turn)?;
    Ok(turn)
}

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

pub(in crate::catalog) fn check_input_format(db: &Connection) -> Result<()> {
    db.prepare("SELECT id,conversation_id,original_ref,edited_ref,revision,preview FROM external_inputs")?;
    db.prepare("SELECT input_id,turn_id,role FROM external_input_executions")?;
    Ok(())
}

#[cfg(test)]
pub(in crate::catalog) fn restore_legacy_layout(db: &Connection) {
    restore_tables(db);
    db.execute_batch(include_str!("catalog_upgrade_fixtures/catalog-pre-external-inputs.sql")).unwrap();
}


pub(super) fn project_consumer(db: &Connection, value: &mut Value) -> Result<()> {
    let target: Option<String> = db.query_row(
        "SELECT turn_id FROM external_input_executions WHERE input_id=?1 AND role<>'primary' ORDER BY rowid LIMIT 1",
        [value["id"].as_str()], |row| row.get(0),
    ).optional()?;
    if let Some(target) = target { value["consumedByTurnId"] = json!(target); }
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


#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(in crate::catalog) struct ExternalChild {
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub project_source:Option<collaboration::ChildSource>,
    pub operation_id: String,
    pub dispatch_operation_id: Option<String>,
    pub message_kind: Option<MessageKind>,
    pub parent_run_id: String,
    pub parent_thread_id: String,
    pub parent_branch_id: String,
    pub conversation_id: String,
    pub name: String,
    pub avatar: Option<String>,
    pub binding: dispatch::ExternalChildBinding,
    pub work_mode: dispatch::ChildWorkMode,
    pub handoff: Option<collaboration::ChildSourceHandoff>,
    pub input_ref: Value,
    pub turn_id: Option<String>,
    pub state: String,
    pub cancel_requested: bool,
    pub report: Option<Value>,
    pub source: Option<Value>,
    pub resources_released: bool,
    pub receipt_published: bool,
    pub revision: u64,
    pub cursor: u64,
    pub accepted_at_ms: u64,
    pub finished_at_ms: Option<u64>,
}

#[cfg(test)]
pub(in crate::catalog) fn restore_tables(db: &Connection) {
    let tx = db.unchecked_transaction().unwrap();
    initialize_new(&tx).unwrap();
    initialize(&tx).unwrap();
    tx.execute_batch("DROP TABLE harness_settings;
        DROP INDEX attachment_deliveries_thread;
        ALTER TABLE attachment_deliveries RENAME TO new_attachment_deliveries;
        CREATE TABLE attachment_deliveries(holder_kind TEXT NOT NULL CHECK(holder_kind IN ('input','dispatch','external_turn')),
          holder_id TEXT NOT NULL,thread_id TEXT NOT NULL,branch_id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(holder_kind,holder_id));
        CREATE INDEX attachment_deliveries_thread ON attachment_deliveries(thread_id,branch_id);
        INSERT INTO attachment_deliveries SELECT * FROM new_attachment_deliveries;
        DROP TABLE new_attachment_deliveries;
    ").unwrap();
    tx.commit().unwrap();
}

pub(in crate::catalog) fn drop_tables(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch("
        DROP TABLE external_input_executions;
        DROP TABLE external_inputs;
        DROP TABLE external_items;
        DROP TABLE external_turns;
        DROP TABLE external_children;
        DROP TABLE external_conversations;
        DROP TABLE external_commands;
        DROP TABLE external_settings;
    ")?;
    Ok(())
}
