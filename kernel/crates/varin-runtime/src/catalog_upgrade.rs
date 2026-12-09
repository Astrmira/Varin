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
            harness_migration::legacy::upgrade(&tx)?;
        }
        if version < 105 {
            extension_effect_rules::initialize(&tx)?;
        }

        if version < 106 {
            tx.execute_batch("DROP TABLE IF EXISTS bot_memory_schedule; DROP TABLE IF EXISTS bot_memory_review;")?;
            clear_forgotten_source_references(&tx, content)?;
        }
        if version < 107 {
            upgrade_thread_identity(&tx)?;
            model_references::upgrade_conversation_scopes(&tx)?;
            upgrade_deleted_conversations(&tx)?;
        }
        harness_migration::migrate(&tx, content)?;
        harness_configuration::migrate(&tx)?;
        harness_migration::legacy::drop_tables(&tx)?;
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

fn upgrade_deleted_conversations(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch("
        ALTER TABLE branches ADD COLUMN deleted_at_ms INTEGER;
        UPDATE branches SET deleted_at_ms=(SELECT coalesce(json_extract(e.data,'$.atMs'),0)
            FROM events e WHERE e.subject=branches.id AND e.kind='branch.deleted' ORDER BY e.cursor DESC LIMIT 1);
        DROP INDEX IF EXISTS deleted_conversation_branches;
    ")?;
    // Apply the same cancellation as a current Delete to old tombstones. Only
    // undispatched work settles immediately; original receipts retain authority.
    let deleted: Vec<(String,i64)> = tx.prepare("SELECT id,deleted_at_ms FROM threads WHERE deleted_at_ms IS NOT NULL")?
        .query_map([], |r|Ok((r.get(0)?,r.get(1)?)))?.collect::<std::result::Result<_,_>>()?;
    let mut visited = std::collections::BTreeSet::new();
    let time = crate::message_time::MessageTime::default();
    for (root, deleted_at) in deleted {
        if visited.contains(&root) { continue; }
        visited.extend(dispatch::conversation_tree(tx, &root)?);
        threads::delete_tree_in(tx, &time, &root, deleted_at)?;
    }
    let deleted_branches: Vec<(String,i64)> = tx.prepare("SELECT id,deleted_at_ms FROM branches WHERE deleted_at_ms IS NOT NULL")?
        .query_map([], |r|Ok((r.get(0)?,r.get(1)?)))?.collect::<std::result::Result<_,_>>()?;
    for (branch, deleted_at) in deleted_branches {
        threads::cancel_deleted_tree_in(tx, &time, dispatch::TreeCancelTarget::Branch { branch_id: branch.clone() })?;
        for helper in threads::summary_threads(tx, &branch)? {
            if visited.contains(&helper) { continue; }
            threads::delete_tree_in(tx, &time, &helper, deleted_at)?;
        }
    }
    Ok(())
}

fn upgrade_thread_identity(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch("ALTER TABLE thread_creations RENAME TO old_thread_creations;")?;
    identity::initialize(tx)?;
    // Recover the original creation and owner facts once. Children inherit through
    // delegation, summaries through their source branch, and MemoryWork owns a Bot
    // without a session. The legacy group prefix was only applied to direct Bot sessions.
    tx.execute_batch("
        WITH RECURSIVE links AS MATERIALIZED (
            SELECT t.id, c.initial_branch_id, b.bot_id AS direct_bot,
                coalesce(json_extract(child.body,'$.parent_thread_id'), summary.source_thread) AS parent,
                memory.bot_scope,
                CASE
                    WHEN coalesce(c.identity_known,0)=0 THEN 'unknown'
                    WHEN child.id IS NOT NULL AND (t.hidden_kind='code_retrieval' OR json_extract(dispatch.body,'$.executor')='code_retrieval') THEN 'code_retrieval'
                    WHEN child.id IS NOT NULL OR c.domain='child' THEN 'child'
                    WHEN summary.source_thread IS NOT NULL OR c.domain='summary' OR t.hidden_kind IN ('summary','context_job') THEN 'summary'
                    WHEN memory.bot_scope IS NOT NULL OR c.domain='memory' OR t.hidden_kind='memory' THEN 'memory'
                    WHEN c.domain='calendar' THEN 'calendar'
                    WHEN b.bot_id IS NOT NULL AND t.id GLOB 'thread:bot-group:*' THEN 'bot_group'
                    WHEN b.bot_id IS NOT NULL THEN 'bot_session'
                    WHEN c.domain='public' THEN 'conversation'
                    ELSE 'unknown'
                END AS kind
            FROM threads t LEFT JOIN old_thread_creations c ON c.thread_id=t.id
            LEFT JOIN bot_thread_bindings b ON b.thread_id=t.id
            LEFT JOIN child_tasks child ON child.child_thread_id=t.id
            LEFT JOIN operations dispatch ON dispatch.id=child.id
            LEFT JOIN (
                SELECT helper.thread_id,min(source.thread_id) AS source_thread FROM context_jobs job
                JOIN runs r ON r.id=job.run_id JOIN branches helper ON helper.id=r.branch_id
                JOIN branches source ON source.id=job.branch_id GROUP BY helper.thread_id
            ) summary ON summary.thread_id=t.id
            LEFT JOIN (
                SELECT b.thread_id,min(json_extract(o.body,'$.intent.scopeId')) AS bot_scope
                FROM operations o JOIN runs r ON r.id=o.run_id JOIN branches b ON b.id=r.branch_id
                WHERE json_extract(o.body,'$.intent.kind')='memory_work_v1' GROUP BY b.thread_id
            ) memory ON memory.thread_id=t.id
        ), ancestry(root,node) AS (
            SELECT id,id FROM links
            UNION
            SELECT a.root,l.parent FROM ancestry a JOIN links l ON l.id=a.node
                WHERE l.direct_bot IS NULL AND l.parent IS NOT NULL
        ), owners AS (
            SELECT a.root, l.direct_bot, CASE WHEN l.direct_bot IS NOT NULL THEN l.id END AS session,
                CASE WHEN l.bot_scope LIKE 'bot:%' THEN nullif(substr(l.bot_scope,5),'') END AS memory_bot
            FROM ancestry a JOIN links l ON l.id=a.node
            WHERE l.direct_bot IS NOT NULL OR l.parent IS NULL
        )
        INSERT INTO thread_creations
        SELECT l.id,l.initial_branch_id,l.kind,coalesce(o.direct_bot,o.memory_bot),o.session
        FROM links l LEFT JOIN owners o ON o.root=l.id;
        DROP TABLE old_thread_creations;
        DROP TABLE bot_thread_bindings;
        ALTER TABLE threads DROP COLUMN hidden_kind;
    ")?;
    Ok(())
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
pub(in crate::catalog) fn restore_thread_identity_layout(db: &Connection) {
    db.execute_batch(include_str!("catalog_upgrade_fixtures/catalog-pre-thread-identity.sql")).unwrap();
}

#[cfg(test)]
#[path = "catalog_upgrade_tests.rs"]
mod tests;
