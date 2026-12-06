//! Conversation presentation state. Execution authority remains in the frozen tool directory.
use super::*;
use crate::execution::ToolCompletion;
use crate::tool_disclosure::{DESCRIBE, INVOKE, promotion_group};

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS tool_promotions (
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        tool_group TEXT NOT NULL,
        last_use TEXT,
        PRIMARY KEY (branch_id, tool_group)
    )")?;
    Ok(())
}

impl Catalog {
    pub(super) fn promoted_tools(&self, branch: &str) -> Result<Vec<String>> {
        let mut query = self.db.prepare_cached("SELECT tool_group FROM tool_promotions WHERE branch_id=?1 ORDER BY tool_group")?;
        let groups = query.query_map([branch], |row| row.get(0))?.collect::<std::result::Result<_, _>>()?;
        Ok(groups)
    }
}

pub(super) fn inherit(db: &Connection, source: &str, target: &str) -> Result<()> {
    db.execute("INSERT INTO tool_promotions(branch_id, tool_group, last_use)
        SELECT ?2, tool_group, last_use FROM tool_promotions WHERE branch_id=?1", params![source, target])?;
    Ok(())
}

pub(super) fn record(db: &Connection, branch: &str, item: &str, name: &str, completion: &ToolCompletion) -> Result<()> {
    if let Some(group) = promotion_group(name) {
        db.execute("UPDATE tool_promotions SET last_use=?3 WHERE branch_id=?1 AND tool_group=?2",
            params![branch, group, item])?;
        return Ok(());
    }
    let ToolCompletion::Result { outcome: Outcome::Succeeded, content, .. } = completion else { return Ok(()); };
    let data = content.model_data();
    let promote = |name: &str| -> Result<()> {
        if let Some(group) = promotion_group(name) {
            db.execute("INSERT INTO tool_promotions(branch_id, tool_group, last_use) VALUES(?1,?2,?3)
                ON CONFLICT(branch_id, tool_group) DO UPDATE SET last_use=excluded.last_use",
                params![branch, group, item])?;
        }
        Ok(())
    };
    match name {
        DESCRIBE => {
            for entry in std::iter::once(data).chain(data["tools"].as_array().into_iter().flatten()) {
                if entry["promote"] == true && entry.get("parameters").is_some() {
                    if let Some(name) = entry["name"].as_str() { promote(name)?; }
                }
            }
        }
        INVOKE => {
            if let Some(name) = data["name"].as_str() { promote(name)?; }
        }
        _ => (),
    }
    Ok(())
}

pub(super) fn compact(db: &Connection, branch: &str, through: &str, originals: &std::collections::BTreeSet<&'static str>) -> Result<()> {
    let mut query = db.prepare_cached("SELECT tool_group, last_use FROM tool_promotions WHERE branch_id=?1")?;
    let groups = query.query_map([branch], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for (group, last_use) in groups {
        if let Some(item) = last_use {
            // Background compaction only summarizes its original prefix. Any use in
            // the untouched tail still counts towards the next compaction.
            db.execute("UPDATE tool_promotions SET last_use=NULL WHERE branch_id=?1 AND tool_group=?2
                AND COALESCE((SELECT rowid FROM history WHERE id=?3),0) <= (SELECT rowid FROM history WHERE id=?4)",
                params![branch, group, item, through])?;
        } else if !originals.contains(group.as_str()) {
            db.execute("DELETE FROM tool_promotions WHERE branch_id=?1 AND tool_group=?2", params![branch, group])?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn next_requests_inherit_promotions_until_compaction_can_drop_them() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE branches(id TEXT PRIMARY KEY);
            CREATE TABLE history(id TEXT PRIMARY KEY);
            INSERT INTO branches VALUES('main'),('fork'),('delegate');
            INSERT INTO history VALUES('describe'),('first-cut'),('browser-call'),('second-cut'),('third-cut');").unwrap();
        initialize(&db).unwrap();
        let groups = |branch: &str| {
            db.query_row("SELECT COUNT(*) FROM tool_promotions WHERE branch_id=?1", [branch], |row| row.get::<_, i64>(0)).unwrap()
        };
        let result = |promote| ToolCompletion::Result {
            outcome: Outcome::Succeeded,
            effect: Effect::None,
            content: json!({"name":"browser_open","promote":promote,"parameters":{}}).into(),
        };
        record(&db, "main", "describe", DESCRIBE, &result(false)).unwrap();
        assert_eq!(groups("main"), 0);
        record(&db, "main", "describe", DESCRIBE, &result(true)).unwrap();
        inherit(&db, "main", "fork").unwrap();
        assert_eq!(groups("fork"), 1);
        assert_eq!(groups("delegate"), 0);
        record(&db, "main", "browser-call", "browser_open", &result(false)).unwrap();
        compact(&db, "main", "first-cut", &BTreeSet::new()).unwrap();
        compact(&db, "main", "second-cut", &BTreeSet::new()).unwrap();
        compact(&db, "main", "third-cut", &BTreeSet::from(["browser"])).unwrap();
        assert_eq!(groups("main"), 1);
        compact(&db, "main", "third-cut", &BTreeSet::new()).unwrap();
        assert_eq!(groups("main"), 0);
        assert_eq!(groups("fork"), 1);
    }
}
