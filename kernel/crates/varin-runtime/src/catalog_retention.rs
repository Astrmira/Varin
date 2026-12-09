//! Retire deleted conversations and branches through their original Catalog before content tracing.
//! Live executors and surviving relational references remain roots. Thread tombstones keep
//! deletion replay and agent identity stable without retaining every historical request body.
use super::*;
use std::collections::BTreeMap;

type RetirementCandidates = (Vec<(String, Vec<String>)>, usize);

fn quoted(value: &str) -> String { format!("\"{}\"", value.replace('"', "\"\"")) }

fn seed(tx: &Transaction<'_>, table: &str, condition: &str) -> Result<()> {
    tx.execute(&format!("INSERT OR IGNORE INTO thread_gc_rows SELECT ?1,rowid FROM {} WHERE {condition}", quoted(table)), [table])?;
    Ok(())
}


fn owned(tx: &Transaction<'_>, table: &str, query: &str) -> Result<()> {
    tx.execute(&format!("INSERT OR IGNORE INTO thread_gc_owners SELECT ?1,row_id,run_id FROM ({query}) WHERE run_id IN (SELECT id FROM thread_gc_runs)"), [table])?;
    tx.execute("INSERT OR IGNORE INTO thread_gc_rows SELECT table_name,row_id FROM thread_gc_owners WHERE table_name=?1", [table])?;
    Ok(())
}

impl Catalog {
    pub(crate) fn deleted_thread_retirement_candidates(&self) -> Result<RetirementCandidates> {
        self.retirement_candidates("SELECT id FROM threads WHERE deleted_at_ms IS NOT NULL",
            "SELECT r.body FROM runs r JOIN branches b ON b.id=r.branch_id WHERE b.thread_id=?1")
    }

    pub(crate) fn deleted_branch_retirement_candidates(&self) -> Result<RetirementCandidates> {
        self.retirement_candidates(
            "SELECT b.id FROM branches b JOIN threads t ON t.id=b.thread_id
             WHERE b.deleted_at_ms IS NOT NULL AND t.deleted_at_ms IS NULL",
            "SELECT body FROM runs WHERE branch_id=?1",
        )
    }

    fn retirement_candidates(&self, targets: &str, runs: &str) -> Result<RetirementCandidates> {
        let targets: Vec<String> = self.db.prepare(targets)?.query_map([], |row| row.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        let mut query = self.db.prepare(runs)?;
        let mut ready = Vec::new();
        let mut pending = 0;
        for id in targets {
            let runs: Vec<Run> = query.query_map([&id], |row| row.get::<_, String>(0))?
                .map(|row| Ok(serde_json::from_str(&row?)?)).collect::<Result<_>>()?;
            let mut drained = true;
            for run in &runs {
                let pending: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE run_id=?1 AND json_extract(body,'$.phase')!='terminal') OR EXISTS(SELECT 1 FROM model_steps WHERE run_id=?1 AND state IN ('prepared','dispatched'))", [&run.id], |row| row.get(0))?;
                let (stops, _, models) = self.bot_run_barriers(&run.id)?;
                let child_resources:bool=self.db.query_row("SELECT EXISTS(SELECT 1 FROM delegated_executions d JOIN operations o ON o.id=d.child_operation_id WHERE o.run_id=?1 AND json_extract(d.body,'$.resources_released')=0)",[&run.id],|row|row.get(0))?;
                if !run.state.terminal() || pending || child_resources || !stops.is_empty() || !models.is_empty() { drained = false; break; }
            }
            if drained { ready.push((id, runs.into_iter().map(|run| run.id).collect())); } else { pending += 1; }
        }
        Ok((ready, pending))
    }

    pub(crate) fn retire_deleted_threads(&mut self, drained_runs: &[String]) -> Result<(usize, usize)> {
        let (candidates, mut pending) = self.deleted_thread_retirement_candidates()?;
        let (branches, branch_pending) = self.deleted_branch_retirement_candidates()?;
        pending += branch_pending;
        let mut ready = Vec::new();
        for ((id, runs), table) in candidates.into_iter().map(|target| (target, "thread_gc_threads"))
            .chain(branches.into_iter().map(|target| (target, "thread_gc_branches"))) {
            if runs.iter().all(|run| drained_runs.contains(run)) { ready.push((id, table)); }
            else { pending += 1; }
        }
        if ready.is_empty() { return Ok((0, pending)); }
        let tx = self.db.transaction()?;
        let removed = retire_graph(&tx, &self.content, ready.iter().map(|(id, table)| (id.as_str(), *table)), None)?;
        tx.commit()?;
        Ok((removed, pending))
    }
}

pub(super) fn retire_graph<'a>(
    tx: &Transaction<'_>,
    content: &crate::content::ContentStore,
    targets: impl IntoIterator<Item = (&'a str, &'a str)>,
    bot_scope: Option<&str>,
) -> Result<usize> {
    tx.execute_batch("CREATE TEMP TABLE IF NOT EXISTS thread_gc_threads(id TEXT PRIMARY KEY);
        CREATE TEMP TABLE IF NOT EXISTS thread_gc_branches(id TEXT PRIMARY KEY);
        CREATE TEMP TABLE IF NOT EXISTS thread_gc_runs(id TEXT PRIMARY KEY);
        CREATE TEMP TABLE IF NOT EXISTS thread_gc_rows(table_name TEXT NOT NULL,row_id INTEGER NOT NULL,PRIMARY KEY(table_name,row_id));
        CREATE TEMP TABLE IF NOT EXISTS thread_gc_owners(table_name TEXT NOT NULL,row_id INTEGER NOT NULL,run_id TEXT NOT NULL,PRIMARY KEY(table_name,row_id));
        DELETE FROM thread_gc_threads; DELETE FROM thread_gc_branches; DELETE FROM thread_gc_runs; DELETE FROM thread_gc_rows; DELETE FROM thread_gc_owners;")?;
    for (id, table) in targets {
        tx.execute(&format!("INSERT INTO {table} VALUES(?1)"), [id])?;
    }
    tx.execute("INSERT INTO thread_gc_branches SELECT id FROM branches WHERE thread_id IN (SELECT id FROM thread_gc_threads)", [])?;
    tx.execute("INSERT INTO thread_gc_runs SELECT r.id FROM runs r JOIN thread_gc_branches b ON b.id=r.branch_id", [])?;
    for table in ["history", "goals", "calendar_occurrences"] {
        seed(tx, table, "thread_id IN (SELECT id FROM thread_gc_threads)")?;
    }
    for table in ["input_queue", "context_checkpoints", "memory_states", "active_contexts", "goals", "thread_title_progress"] {
        seed(tx, table, "branch_id IN (SELECT id FROM thread_gc_branches)")?;
    }
    seed(tx, "thread_model_preferences", "thread_id IN (SELECT id FROM thread_gc_threads)")?;
    seed(tx, "thread_title_state", "thread_id IN (SELECT id FROM thread_gc_threads)")?;
    seed(tx, "followups", "json_extract(body,'$.owner.kind')='work' AND (thread_id IN (SELECT id FROM thread_gc_threads) OR json_extract(body,'$.branch_id') IN (SELECT id FROM thread_gc_branches))")?;
    if let Some(bot) = bot_scope {
        tx.execute("INSERT OR IGNORE INTO thread_gc_rows SELECT 'followups',rowid FROM followups
            WHERE json_extract(body,'$.owner.kind')='bot' AND json_extract(body,'$.owner.bot_id')=?1", [bot])?;
    }
    seed(tx, "calendar_occurrences", "input_id IN (SELECT id FROM input_queue WHERE branch_id IN (SELECT id FROM thread_gc_branches))")?;
    seed(tx, "runs", "id IN (SELECT id FROM thread_gc_runs)")?;
    for table in ["run_drivers", "driver_checkpoints", "driver_calls", "operations", "model_steps", "model_selections", "policy_checkpoints", "policy_selections", "waits", "bot_run_holds", "context_jobs", "context_job_nodes", "context_job_steps", "resumptions"] {
        owned(tx, table, &format!("SELECT rowid AS row_id,run_id FROM {table}"))?;
    }
    owned(tx, "context_observation_captures", "SELECT rowid AS row_id,source_run_id AS run_id FROM context_observation_captures")?;
    owned(tx, "context_observation_imports", "SELECT rowid AS row_id,id AS run_id FROM context_observation_imports")?;
    owned(tx, "history", "SELECT rowid AS row_id,run_id FROM history")?;
    owned(tx, "run_launches", "SELECT rowid AS row_id,id AS run_id FROM run_launches")?;
    owned(tx, "computer_requests", "SELECT rowid AS row_id,requester_run_id AS run_id FROM computer_requests")?;
    for table in ["model_outputs", "tool_calls"] {
        owned(tx, table, &format!("SELECT x.rowid AS row_id,m.run_id FROM {table} x JOIN model_steps m ON m.id=x.request_id"))?;
    }
    for (table, column) in [("policy_graph_nodes", "action_id"), ("policy_graph_dependencies", "action_id"), ("resource_occupancy", "operation_id"), ("mcp_interactions", "operation_id"), ("code_exchange_peers", "operation_id"), ("child_tasks", "id")] {
        owned(tx, table, &format!("SELECT x.rowid AS row_id,o.run_id FROM {table} x JOIN operations o ON o.id=x.{column}"))?;
    }
    owned(tx, "delegated_executions", "SELECT x.rowid AS row_id,o.run_id FROM delegated_executions x JOIN operations o ON o.id=x.child_operation_id")?;
    owned(tx, "child_result_files", "SELECT x.rowid AS row_id,o.run_id FROM child_result_files x JOIN delegated_executions d ON d.id=x.execution_id JOIN operations o ON o.id=d.child_operation_id")?;
    // A surviving child still needs its original dispatch/parent identity, even when
    // the parent conversation is hidden. Relational protection retains that Run too.
    tx.execute("DELETE FROM thread_gc_rows WHERE table_name='child_tasks' AND row_id IN (SELECT rowid FROM child_tasks WHERE child_thread_id NOT IN (SELECT id FROM thread_gc_threads))", [])?;
    seed(tx, "input_history_content", "input_id IN (SELECT id FROM input_queue WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='input_queue'))")?;
    seed(tx, "followup_event_routes", "followup_id IN (SELECT id FROM followups WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='followups'))")?;
    seed(tx, "followup_event_matches", "followup_id IN (SELECT id FROM followups WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='followups'))")?;
    seed(tx, "followup_occurrences", "followup_id IN (SELECT id FROM followups WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='followups'))")?;
    // Bot definitions outlive the conversation, not the conversation's settled
    // input/history graph. Matching watermarks and compact source dedup remain.
    seed(tx, "followup_occurrences", "input_id IN (SELECT id FROM input_queue WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='input_queue'))")?;
    seed(tx, "followup_event_matches", "occurrence_id IN (SELECT id FROM followup_occurrences WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='followup_occurrences'))")?;

    for table in ["goal_children", "goal_runs"] { seed(tx, table, "goal_id IN (SELECT id FROM goals WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='goals'))")?; }
    seed(tx, "goal_usage", "id IN (SELECT id FROM goals WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='goals'))")?;

    // These are typed receipt identity fields, never a scan of arbitrary user text for IDs.
    seed(tx, "commands", "coalesce(json_extract(intent,'$.kind'),'') NOT IN ('thread.delete','branch.delete') AND (
        json_extract(receipt,'$.thread_id') IN (SELECT id FROM thread_gc_threads)
        OR json_extract(receipt,'$.threadId') IN (SELECT id FROM thread_gc_threads)
        OR json_extract(receipt,'$.run_id') IN (SELECT id FROM thread_gc_runs)
        OR json_extract(receipt,'$.runId') IN (SELECT id FROM thread_gc_runs)
        OR json_extract(receipt,'$.branch_id') IN (SELECT id FROM thread_gc_branches)
        OR json_extract(receipt,'$.branchId') IN (SELECT id FROM thread_gc_branches)
        OR json_extract(receipt,'$.input_id') IN (SELECT id FROM input_queue WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='input_queue'))
        OR json_extract(receipt,'$.id') IN (SELECT id FROM operations WHERE run_id IN (SELECT id FROM thread_gc_runs)))")?;
    seed(tx, "events", "kind NOT IN ('thread.deleted','branch.created') AND (subject IN (SELECT id FROM thread_gc_threads)
        OR subject IN (SELECT id FROM thread_gc_branches)
        OR subject IN (SELECT id FROM thread_gc_runs)
        OR subject IN (SELECT id FROM operations WHERE run_id IN (SELECT id FROM thread_gc_runs))
        OR subject IN (SELECT id FROM driver_calls WHERE run_id IN (SELECT id FROM thread_gc_runs))
        OR subject IN (SELECT id FROM model_steps WHERE run_id IN (SELECT id FROM thread_gc_runs))
        OR subject IN (SELECT id FROM input_queue WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name='input_queue')))")?;
    seed(tx, "deliveries", "state='\"committed\"' AND fact_cursor IN (SELECT row_id FROM thread_gc_rows WHERE table_name='events')")?;
    // Shared history also keeps the original command and event receipts for its Run.
    owned(tx, "commands", "SELECT rowid AS row_id,coalesce(json_extract(receipt,'$.run_id'),json_extract(receipt,'$.runId')) AS run_id FROM commands")?;
    owned(tx, "events", "SELECT e.rowid AS row_id,r.id AS run_id FROM events e JOIN runs r ON r.id=e.subject UNION SELECT e.rowid AS row_id,o.run_id FROM events e JOIN operations o ON o.id=e.subject UNION SELECT e.rowid AS row_id,m.run_id FROM events e JOIN model_steps m ON m.id=e.subject UNION SELECT e.rowid AS row_id,d.run_id FROM events e JOIN driver_calls d ON d.id=e.subject")?;

    // A surviving branch can share history owned by a retired Run. Recovery
    // receipts also keep their previous heads available for undo.
    tx.execute_batch("WITH RECURSIVE retained(id) AS (
        SELECT head FROM branches WHERE id NOT IN (SELECT id FROM thread_gc_branches) AND head IS NOT NULL
        UNION SELECT json_extract(e.data,'$.previousHeadId') FROM branches b
        JOIN events e ON e.subject=b.id AND e.kind='branch.navigated'
        WHERE b.thread_id IN (SELECT thread_id FROM branches WHERE id IN (SELECT id FROM thread_gc_branches))
          AND b.id NOT IN (SELECT id FROM thread_gc_branches) AND b.deleted_at_ms IS NULL
          AND json_extract(e.data,'$.previousHeadId') IS NOT NULL
        UNION SELECT h.parent FROM history h JOIN retained r ON r.id=h.id WHERE h.parent IS NOT NULL)
        DELETE FROM thread_gc_rows WHERE table_name='history' AND row_id IN (SELECT rowid FROM history WHERE id IN retained);")?;

    let tables: Vec<String> = tx.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")?
        .query_map([], |row| row.get(0))?.collect::<std::result::Result<_, _>>()?;
    let mut constraints = Vec::new();
    for table in &tables {
        let mut keys: BTreeMap<i64, (String, Vec<(String, String)>)> = BTreeMap::new();
        let mut query = tx.prepare(&format!("PRAGMA foreign_key_list({})", quoted(table)))?;
        for key in query.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?)))? {
            let (id, parent, from, to) = key?;
            keys.entry(id).or_insert_with(|| (parent, Vec::new())).1.push((from, to));
        }
        for (_, (parent, columns)) in keys {
            let equality = columns.iter().map(|(from, to)| format!("c.{}=p.{}", quoted(from), quoted(to))).collect::<Vec<_>>().join(" AND ");
            constraints.push((parent.clone(), table.clone(), format!("SELECT p.rowid FROM {} p JOIN {} c ON {equality} WHERE NOT EXISTS(SELECT 1 FROM thread_gc_rows g WHERE g.table_name=?2 AND g.row_id=c.rowid)", quoted(&parent), quoted(table))));
        }
    }
    // Preserve surviving FK consumers, including composite keys. A shared historical Run
    // keeps its source, requests and receipts so file navigation and inspection still work.
    loop {
        let mut protected = 0;
        for (parent, child, query) in &constraints {
            protected += tx.execute(&format!("DELETE FROM thread_gc_rows WHERE table_name=?1 AND row_id IN ({query})"), params![parent, child])?;
        }
        protected += tx.execute("DELETE FROM thread_gc_rows WHERE EXISTS(SELECT 1 FROM thread_gc_owners o JOIN runs r ON r.id=o.run_id WHERE o.table_name=thread_gc_rows.table_name AND o.row_id=thread_gc_rows.row_id AND NOT EXISTS(SELECT 1 FROM thread_gc_rows g WHERE g.table_name='runs' AND g.row_id=r.rowid))", [])?;
        if protected == 0 { break; }
    }
    tx.execute_batch("PRAGMA defer_foreign_keys=ON;")?;
    let mut removed = 0;
    for table in &tables {
        removed += tx.execute(&format!("DELETE FROM {} WHERE rowid IN (SELECT row_id FROM thread_gc_rows WHERE table_name=?1)", quoted(table)), [table])?;
    }
    attachments::retire(tx)?;
    model_references::collect_unheld(tx, content)?;
    // Heads are not SQL foreign keys. Only retired branches can have lost their final head.
    tx.execute("UPDATE branches SET head=NULL,active_run=NULL WHERE thread_id IN (SELECT id FROM thread_gc_threads) AND head IS NOT NULL AND NOT EXISTS(SELECT 1 FROM history WHERE id=branches.head)", [])?;
    tx.execute("UPDATE branches SET head=NULL WHERE id IN (SELECT id FROM thread_gc_branches) AND head IS NOT NULL AND deleted_at_ms IS NOT NULL", [])?;
    tx.execute_batch("DELETE FROM thread_gc_threads; DELETE FROM thread_gc_branches; DELETE FROM thread_gc_runs; DELETE FROM thread_gc_rows; DELETE FROM thread_gc_owners;")?;
    Ok(removed)
}
