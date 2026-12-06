//! One-time conversion at the Catalog open boundary.
use super::*;

pub(super) const OLDEST_DIRECT_FORMAT: i64 = 102;

pub(super) fn apply(db: &mut Connection, from: i64, content: &crate::content::ContentStore) -> Result<()> {
    apply_before_commit(db, from, content, |_| Ok(()))
}

fn apply_before_commit(
    db: &mut Connection,
    from: i64,
    content: &crate::content::ContentStore,
    before_commit: impl FnOnce(&Transaction<'_>) -> Result<()>,
) -> Result<()> {
    let result = (|| {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version = inspect_catalog_format(&tx)?;
        if version != from {
            return Err(RuntimeError::Conflict(
                "catalog generation changed before upgrade".into(),
            ));
        }

        // 103 changed the representation for new history references. Existing
        // immutable references keep their original body and are indexed on read.
        if version < 104 {
            external::inputs::upgrade(&tx)?;
        }
        if version < 105 {
            extension_effect_rules::initialize(&tx)?;
        }

        if version < 106 {
            tx.execute_batch("DROP TABLE IF EXISTS bot_memory_schedule; DROP TABLE IF EXISTS bot_memory_review;")?;
            clear_forgotten_source_references(&tx, content)?;
        }
        check_catalog_schema(&tx, FORMAT)?;
        tx.pragma_update(None, "user_version", FORMAT)?;
        event(
            &tx,
            "catalog",
            FORMAT as u64,
            "catalog.upgraded",
            json!({ "from": from, "to": FORMAT }),
        )?;
        before_commit(&tx)?;
        tx.commit()?;
        Ok(())
    })();
    result.map_err(|source| RuntimeError::Upgrade {
        from,
        to: FORMAT,
        source: Box::new(source),
    })
}

/// Stored originals and summary materials stay in ContentStore. Publish new
/// state and checkpoint references only when the Catalog upgrade commits.
fn clear_forgotten_source_references(db: &Transaction<'_>, content: &crate::content::ContentStore) -> Result<()> {
    fn clean(db: &Connection, branch: &str, value: &mut Value) -> Result<bool> {
        let Some(state) = value.get_mut("botKnowledge").and_then(Value::as_object_mut) else { return Ok(false) };
        let had_exclusions = state.remove("exclusions");
        if had_exclusions.as_ref().and_then(Value::as_array).is_some_and(|rows| !rows.is_empty())
            && state.get("isolated") != Some(&Value::Bool(true)) {
            let through = state.remove("redactedThrough");
            if let (Some(thread), Some(through)) = (
                state.get("threadId").and_then(Value::as_str), through.as_ref().and_then(Value::as_str),
            ) {
                if let Some(policy) = bot_memory::read_policy(db, thread)? {
                    // The shared field used to be moved by both forgetting and
                    // a recall switch. Recover an earlier switch on this ancestry.
                    let mut ancestry = db.prepare("WITH RECURSIVE lineage(id, parent) AS (
                        SELECT id, parent FROM history WHERE id=?1
                        UNION ALL SELECT h.id, h.parent FROM history h JOIN lineage l ON h.id=l.parent
                    ) SELECT EXISTS(SELECT 1 FROM lineage WHERE id=?2)")?;
                    for boundary in policy.changes.iter().rev().filter(|boundary| !boundary.settings.recall_shared) {
                        let Some(anchor) = boundary.heads.get(branch) else { continue };
                        if ancestry.query_row(params![through, anchor], |row| row.get::<_, bool>(0))? {
                            state.insert("redactedThrough".into(), json!(anchor));
                            break;
                        }
                    }
                }
            }
        }
        Ok(had_exclusions.is_some())
    }
    fn rows(db: &Transaction<'_>, sql: &str) -> Result<Vec<(String, String)>> {
        Ok(db.prepare(sql)?.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?)
    }
    for (id, reference) in rows(db, "SELECT branch_id,body FROM memory_states")? {
        let mut state = content.load(&serde_json::from_str(&reference)?)?;
        if clean(db, &id, &mut state)? {
            db.execute("UPDATE memory_states SET body=?2 WHERE branch_id=?1",
                params![id, encode(&content.save(&state)?)?])?;
        }
    }
    for (id, reference) in rows(db, "SELECT id,body FROM context_checkpoints")? {
        let checkpoint = content.load(&serde_json::from_str(&reference)?)?;
        if checkpoint.get("bot_memory_snapshot").is_none() { continue; }
        let mut checkpoint: context::ContextCheckpoint = serde_json::from_value(checkpoint)?;
        if let Some(snapshot) = checkpoint.bot_memory_snapshot.as_mut() {
            let mut state = content.load(&snapshot.state)?;
            if clean(db, &checkpoint.proposal.branch_id, &mut state)? {
                snapshot.state = content.save(&state)?;
                db.execute("UPDATE context_checkpoints SET body=?2 WHERE id=?1",
                    params![id, encode(&checkpoint.save(content)?)?])?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "catalog_upgrade_tests.rs"]
mod tests;
