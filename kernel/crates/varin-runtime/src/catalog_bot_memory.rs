use super::*;
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub recall_shared: bool,
    pub write_shared: bool,
}

impl Default for Settings {
    fn default() -> Self { Self { recall_shared: true, write_shared: true } }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub initial: Settings,
    pub changes: Vec<Boundary>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Boundary {
    pub heads: BTreeMap<String, String>,
    pub settings: Settings,
}

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS bot_conversation_memory (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, policy TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS bot_memory_schedule (
        branch_id TEXT PRIMARY KEY REFERENCES branches(id) ON DELETE CASCADE,
        activity_ms INTEGER, target TEXT);
        CREATE TABLE IF NOT EXISTS bot_memory_review (id INTEGER PRIMARY KEY CHECK(id=1), completed_ms INTEGER NOT NULL);")?;
    Ok(())
}

fn read_policy(db: &Connection, thread: &str) -> Result<Option<Policy>> {
    let row: Option<String> = db.query_row(
        "SELECT policy FROM bot_conversation_memory WHERE thread_id=?1", [thread], |row| row.get(0),
    ).optional()?;
    row.map(|text| Ok(serde_json::from_str(&text)?)).transpose()
}

pub(super) fn initialize_policy(db: &Connection, thread: &str, initial: Settings) -> Result<()> {
    db.execute("INSERT OR IGNORE INTO bot_conversation_memory(thread_id,policy) VALUES(?1,?2)",
        params![thread, encode(&Policy { initial, changes: Vec::new() })?])?;
    Ok(())
}

impl Catalog {
    pub fn bot_memory_policy(&self, thread: &str) -> Result<Option<Policy>> {
        read_policy(&self.db, thread)
    }

    pub fn set_bot_memory_policy(&mut self, thread: &str, settings: Option<Settings>, imported: Option<Policy>) -> Result<Policy> {
        let tx = self.db.transaction()?;
        if bot::thread_bot(&tx, thread)?.is_none() {
            return Err(RuntimeError::NotFound(thread.into()));
        }
        let mut policy = read_policy(&tx, thread)?.or(imported).unwrap_or_default();
        if let Some(settings) = settings {
            let current = policy.changes.last().map_or(policy.initial, |boundary| boundary.settings);
            if settings != current {
                let heads = tx.prepare("SELECT id,head FROM branches WHERE thread_id=?1 AND head IS NOT NULL
                    AND NOT EXISTS(SELECT 1 FROM events WHERE kind='branch.deleted' AND subject=branches.id)")?
                    .query_map([thread], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<std::result::Result<BTreeMap<String, String>, _>>()?;
                if heads.is_empty() { policy = Policy { initial: settings, changes: Vec::new() }; }
                else { policy.changes.push(Boundary { heads, settings }); }
            }
        }
        tx.execute("INSERT INTO bot_conversation_memory(thread_id,policy) VALUES(?1,?2)
            ON CONFLICT(thread_id) DO UPDATE SET policy=excluded.policy", params![thread, encode(&policy)?])?;
        tx.commit()?;
        Ok(policy)
    }

    pub fn bot_memory_schedule(&self) -> Result<Value> {
        let mut query = self.db.prepare("SELECT b.thread_id,s.branch_id,b.head,m.bot_id,t.principal_id,s.activity_ms,s.target
            FROM bot_memory_schedule s JOIN branches b ON b.id=s.branch_id JOIN threads t ON t.id=b.thread_id
            JOIN bot_thread_bindings m ON m.thread_id=t.id WHERE t.deleted_at_ms IS NULL
            AND NOT EXISTS(SELECT 1 FROM events WHERE kind='branch.deleted' AND subject=b.id)")?;
        let rows = query.query_map([], |row| Ok(json!({
            "threadId": row.get::<_, String>(0)?, "branchId": row.get::<_, String>(1)?,
            "head": row.get::<_, Option<String>>(2)?, "botId": row.get::<_, String>(3)?,
            "principal": row.get::<_, Option<String>>(4)?, "activityAt": row.get::<_, Option<i64>>(5)?,
            "target": row.get::<_, Option<String>>(6)?,
        })))?.collect::<std::result::Result<Vec<_>, _>>()?;
        let reviewed: Option<i64> = self.db.query_row("SELECT completed_ms FROM bot_memory_review WHERE id=1", [], |row| row.get(0)).optional()?;
        Ok(json!({"branches":rows,"reviewedAt":reviewed}))
    }

    pub fn update_bot_memory_schedule(&mut self, branch: Option<&str>, activity: Option<u64>,
        target: Option<&str>, completed: Option<&str>, review: Option<u64>) -> Result<()> {
        let tx = self.db.transaction()?;
        if let Some(branch) = branch {
            let active: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM branches b JOIN bot_thread_bindings m ON m.thread_id=b.thread_id WHERE b.id=?1)", [branch], |row| row.get(0))?;
            if !active { return Err(RuntimeError::NotFound(branch.into())); }
            if activity.is_some() || target.is_some() {
                tx.execute("INSERT INTO bot_memory_schedule(branch_id,activity_ms,target) VALUES(?1,?2,?3)
                    ON CONFLICT(branch_id) DO UPDATE SET activity_ms=coalesce(excluded.activity_ms,activity_ms),target=coalesce(excluded.target,target)",
                    params![branch, activity.map(sql_number).transpose()?, target])?;
            }
            if let Some(head) = completed {
                tx.execute("UPDATE bot_memory_schedule SET target=NULL WHERE branch_id=?1 AND target=?2", params![branch, head])?;
            }
        }
        if let Some(at) = review {
            tx.execute("INSERT INTO bot_memory_review VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET completed_ms=excluded.completed_ms", [sql_number(at)?])?;
        }
        tx.commit()?;
        Ok(())
    }
}
