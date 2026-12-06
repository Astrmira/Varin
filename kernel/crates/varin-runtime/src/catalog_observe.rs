//! Read-side discovery and coalesced committed-event notifications for Host projections.
use super::*;
use std::sync::mpsc::SyncSender;

pub struct EventDispatch {
    pub cursor: u64,
    pub reconcile_continuations: bool,
    pub check_managed_processes: bool,
    pub wake_deferred_effects: bool,
}

/// A notification carries no authority or payload; callers inspect committed state
/// after taking Catalog's lock. Dropping a worker removes its observer immediately.
pub struct EventSubscription {
    observers: std::sync::Arc<std::sync::Mutex<std::collections::BTreeMap<String, SyncSender<()>>>>,
    id: String,
}
impl Drop for EventSubscription {
    fn drop(&mut self) { self.observers.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id); }
}

impl Catalog {
    /// The hook sends no transaction data. The receiver reads the committed cursor under the
    /// Catalog owner lock after the transaction ends; a rollback is only a harmless wakeup.
    pub fn set_event_notifier(&self, sender: SyncSender<()>) -> Result<()> {
        self.event_observers.lock().unwrap_or_else(|e| e.into_inner()).insert("host".into(), sender);
        Ok(())
    }
    pub fn subscribe_events(&self, sender: SyncSender<()>) -> EventSubscription {
        let id = uuid::Uuid::new_v4().to_string();
        self.event_observers.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), sender);
        EventSubscription { observers: self.event_observers.clone(), id }
    }
    pub(super) fn install_event_notifier(&mut self) -> Result<()> {
        let observers = self.event_observers.clone();
        self.db.update_hook(Some(
            move |action, _database: &str, table: &str, _row: i64| {
                if action == rusqlite::hooks::Action::SQLITE_INSERT && table == "events" {
                    for sender in observers.lock().unwrap_or_else(|e| e.into_inner()).values() {
                        let _ = sender.try_send(());
                    }
                }
            },
        ))?;
        Ok(())
    }
    pub fn event_cursor(&self) -> Result<u64> {
        self.db
            .query_row("SELECT coalesce(max(cursor),0) FROM events", [], |row| {
                read_number(row, 0)
            })
            .map_err(Into::into)
    }
    /// Called under the Catalog owner lock after a coalesced wake. Unknown events
    /// wake every applicable owner. Selection/preparation alone changes neither
    /// execution state nor deadlines, but can satisfy an explicitly registered Wait.
    pub fn event_dispatch_since(&self, previous: Option<u64>) -> Result<EventDispatch> {
        let cursor = self.event_cursor()?;
        let reconcile = match previous {
            None => true, // restart includes work committed before subscription
            Some(after) if after == cursor => false,
            Some(after) => self.db.prepare_cached(&format!(
                "SELECT EXISTS(SELECT 1 FROM events e WHERE e.cursor>?1 AND (
                e.kind NOT IN ('run.driver_prepared','run.extensions_prepared','run.mcp_prepared',
                  'run.policy_prepared','run.model_selected','run.model_prepared','model.prepared')
                OR EXISTS(SELECT 1 FROM waits INDEXED BY pending_waits_by_event WHERE {PENDING_WAIT}
                  AND json_extract(body,'$.subject')=e.subject AND json_extract(body,'$.kind')=e.kind)))"
            ))?.query_row([sql_number(after)?], |r| r.get(0))?,
        };
        let managed = reconcile && self.db.prepare_cached(&format!(
            "SELECT EXISTS(SELECT 1 FROM operations INDEXED BY unsettled_managed_processes WHERE {})",
            managed_process::UNSETTLED_MANAGED_PROCESS
        ))?.query_row([], |r| r.get::<_,bool>(0))?;
        let wake_deferred_effects = match previous {
            None => true,
            Some(after) if after == cursor => false,
            Some(after) => self.db.prepare_cached(&format!(
                "SELECT EXISTS(SELECT 1 FROM events e WHERE e.cursor>?1 AND (
                    (e.kind IN ('host_job.accepted','operation.cancel_requested')
                      AND EXISTS(SELECT 1 FROM operations WHERE id=e.subject AND {pending}))
                    OR ((e.kind='run.cancel_requested' OR (e.kind='run.changed'
                        AND json_extract(e.data,'$.state') IN ('completed','failed','cancelled')))
                      AND EXISTS(SELECT 1 FROM operations INDEXED BY pending_extension_effects WHERE run_id=e.subject AND {pending}))))",
                pending = host_jobs::PENDING_EXTENSION_EFFECT
            ))?.query_row([sql_number(after)?], |r| r.get(0))?,
        };
        Ok(EventDispatch { cursor, reconcile_continuations: reconcile, check_managed_processes: managed, wake_deferred_effects })
    }
    pub fn inspect_thread(&self, thread_id: &str) -> Result<Value> {
        threads::inspect(&self.db, thread_id)
    }
    pub fn list_threads(&self) -> Result<Vec<Value>> {
        let ids: Vec<String> = {
            let mut statement = self.db.prepare("SELECT t.id FROM threads t WHERE NOT EXISTS(SELECT 1 FROM runs r JOIN branches b ON b.id=r.branch_id JOIN operations o ON o.run_id=r.id WHERE b.thread_id=t.id AND json_extract(o.body,'$.intent.kind')='memory_work_v1')  AND NOT EXISTS(SELECT 1 FROM child_tasks internal JOIN operations owner ON owner.id=internal.id WHERE internal.child_thread_id=t.id AND json_extract(owner.body,'$.executor')='code_retrieval') ORDER BY t.rowid")?;
            let rows = statement.query_map([], |r| r.get(0))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        ids.iter().map(|id| self.inspect_thread(id)).collect()
    }
}

const RUN_ACTIVITY_REQUEST: &str = "varin.run.activity@1";

fn validate_observer_scope(observer: &str, thread_id: &str) -> Result<Option<String>> {
    // The Host owns selection; the kernel owns exact scope membership for both reads and ACKs.
    // Null is an absent project. An empty project string must not alias absence.
    let (request, provider, thread, project): (String, String, String, Option<String>) =
        serde_json::from_str(observer)?;
    if request != RUN_ACTIVITY_REQUEST || provider.is_empty() || thread != thread_id || thread_id.is_empty() {
        return Err(RuntimeError::Invalid("activity subscription scope mismatch".into()));
    }
    Ok(project)
}

impl Catalog {
    /// Read the original committed event log, never a second queue. Only Run activity facts and
    /// safe state metadata cross the extension boundary; the stored source event is unchanged.
    pub fn observer_run_activity(&self, observer: &str, thread_id: &str, through_cursor: u64, limit: u32) -> Result<Vec<Event>> {
        let project = validate_observer_scope(observer, thread_id)?;
        let mut statement = self.db.prepare(
            "SELECT e.cursor,e.subject,e.revision,e.kind,e.data FROM events e
             JOIN runs r ON r.id=e.subject JOIN branches b ON b.id=r.branch_id
             LEFT JOIN context_checkpoints c ON c.id=r.context_checkpoint_id
             WHERE b.thread_id=?1 AND c.project_id IS ?6 AND e.cursor<=?5 AND e.kind IN ('run.accepted','run.changed','run.cancel_requested')
             AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.observer=?2 AND d.fact_cursor=e.cursor
                 AND d.request=?3 AND d.state='\"committed\"') ORDER BY e.cursor LIMIT ?4")?;
        let rows = statement.query_map(params![thread_id, observer, RUN_ACTIVITY_REQUEST, limit, sql_number(through_cursor)?, project], |row| {
            Ok((read_number(row, 0)?, row.get::<_, String>(1)?, read_number(row, 2)?,
                row.get::<_, String>(3)?, row.get::<_, String>(4)?))
        })?;
        rows.map(|row| {
            let (cursor, subject, revision, kind, raw) = row?;
            let original: Value = serde_json::from_str(&raw)?;
            let state = if kind == "run.accepted" { json!("accepted") }
                else if kind == "run.changed" { original.get("state").cloned().unwrap_or(Value::Null) }
                else { Value::Null };
            Ok(Event { thread_id: Some(thread_id.into()), branch_id: None, cursor, subject, revision, kind, data: json!({"state":state}) })
        }).collect()
    }

    pub fn acknowledge_run_activity(&mut self, observer: &str, thread_id: &str,
        cursor: u64, next: DeliveryState) -> Result<()> {
        let project = validate_observer_scope(observer, thread_id)?;
        let belongs: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM events e JOIN runs r ON r.id=e.subject JOIN branches b ON b.id=r.branch_id
             LEFT JOIN context_checkpoints c ON c.id=r.context_checkpoint_id
             WHERE e.cursor=?1 AND b.thread_id=?2 AND c.project_id IS ?3 AND e.kind IN ('run.accepted','run.changed','run.cancel_requested'))",
            params![sql_number(cursor)?, thread_id, project], |row| row.get(0))?;
        if !belongs { return Err(RuntimeError::Invalid("activity cursor does not belong to subscription".into())); }
        let old: Option<String> = self.db.query_row(
            "SELECT state FROM deliveries WHERE observer=?1 AND fact_cursor=?2 AND request=?3",
            params![observer, sql_number(cursor)?, RUN_ACTIVITY_REQUEST], |row| row.get(0)).optional()?;
        // Retrying an in-flight delivery must not rewind sent to selected. All forward state
        // transitions still go through the existing selected -> sent -> committed authority.
        if old.as_deref() == Some("\"committed\"")
            || (old.as_deref() == Some("\"sent\"") && next == DeliveryState::Selected) { return Ok(()); }
        self.set_delivery(observer, cursor, RUN_ACTIVITY_REQUEST, next)
    }
}
