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
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, policy TEXT NOT NULL);")?;
    Ok(())
}

pub(super) fn read_policy(db: &Connection, thread: &str) -> Result<Option<Policy>> {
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
}
