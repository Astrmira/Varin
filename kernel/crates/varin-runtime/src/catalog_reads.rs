//! Independent WAL readers share immutable content and live registries, never writer ownership.
use super::*;

/// Keep a warm WAL reader across hot reads. Overlapping snapshots use independent
/// handles, so acquiring a reader does not wait for another domain to finish.
#[derive(Default)]
pub(super) struct ReadConnections(std::sync::Mutex<ReadConnectionSlot>);

#[derive(Default)]
struct ReadConnectionSlot {
    idle: Option<Connection>,
    closed: bool,
}

impl ReadConnections {
    pub(super) fn checkout(&self, database: &std::path::Path, epoch: u64) -> Result<CatalogReader<'_>> {
        let idle = {
            let mut slot = self.0.lock().unwrap_or_else(|error| error.into_inner());
            if slot.closed {
                return Err(retired_reader());
            }
            slot.idle.take()
        };
        let db = match idle {
            Some(db) => db,
            None => Connection::open_with_flags(
                database,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?,
        };
        assert_epoch(&db, epoch)?;
        Ok(CatalogReader { db: Some(db), readers: self, cancellable: false })
    }

    pub(super) fn close(&self) {
        let retired = {
            let mut slot = self.0.lock().unwrap_or_else(|error| error.into_inner());
            slot.closed = true;
            slot.idle.take()
        };
        drop(retired);
    }
}

pub(super) struct CatalogReader<'a> {
    db: Option<Connection>,
    readers: &'a ReadConnections,
    cancellable: bool,
}

impl std::ops::Deref for CatalogReader<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        self.db.as_ref().expect("checked-out Catalog reader")
    }
}

impl std::ops::DerefMut for CatalogReader<'_> {
    fn deref_mut(&mut self) -> &mut Connection {
        self.db.as_mut().expect("checked-out Catalog reader")
    }
}

impl CatalogReader<'_> {
    fn assert_current(&self, epoch: u64) -> Result<()> {
        assert_epoch(self, epoch)?;
        let slot = self.readers.0.lock().unwrap_or_else(|error| error.into_inner());
        if slot.closed {
            return Err(retired_reader());
        }
        Ok(())
    }

    pub(super) fn cancel_on(&mut self, signal: std::sync::Arc<std::sync::atomic::AtomicBool>) -> Result<()> {
        self.cancellable = true;
        self.progress_handler(1000, Some(move || signal.load(std::sync::atomic::Ordering::Acquire)))?;
        Ok(())
    }
}

impl Drop for CatalogReader<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            return;
        }
        if self.cancellable && self.progress_handler(0, None::<fn() -> bool>).is_err() {
            return;
        }
        if !self.is_autocommit() && self.execute_batch("ROLLBACK").is_err() {
            return;
        }
        let mut slot = self.readers.0.lock().unwrap_or_else(|error| error.into_inner());
        if !slot.closed && slot.idle.is_none() {
            slot.idle = self.db.take();
        }
    }
}

fn retired_reader() -> RuntimeError {
    RuntimeError::Conflict("Catalog reader belongs to a previous owner epoch".into())
}

fn assert_epoch(db: &Connection, epoch: u64) -> Result<()> {
    let current = db
        .prepare_cached("SELECT epoch FROM runtime_meta WHERE id=1")?
        .query_row([], |row| read_number(row, 0))?;
    if current != epoch {
        return Err(retired_reader());
    }
    Ok(())
}

#[derive(Clone)]
pub(super) struct CatalogReadSource {
    database: std::path::PathBuf,
    epoch: u64,
    readers: std::sync::Arc<ReadConnections>,
}

impl CatalogReadSource {
    pub(super) fn checkout(&self) -> Result<CatalogReader<'_>> {
        self.readers.checkout(&self.database, self.epoch)
    }

    pub(super) fn snapshot<T>(&self, read: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let db = self.checkout()?;
        db.execute_batch("BEGIN DEFERRED")?;
        let result = assert_epoch(&db, self.epoch).and_then(|()| read(&db));
        db.execute_batch("ROLLBACK")?;
        db.assert_current(self.epoch)?;
        result
    }
}

impl Catalog {
    pub(super) fn read_source(&self) -> CatalogReadSource {
        CatalogReadSource {
            database: self.database_path.clone(),
            epoch: self.epoch,
            readers: self.read_connections.clone(),
        }
    }

    /// Opening a reader does not acquire or retain `runtime.owner`, run recovery, or install
    /// write hooks. SQLite READ_ONLY is the final guard even for legacy `&self` methods.
    pub fn read_view(&self) -> Result<Self> {
        let db = Connection::open_with_flags(
            &self.database_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        threads::install_functions(&db)?;
        db.pragma_update(None, "query_only", true)?;
        db.pragma_update(None, "foreign_keys", true)?;
        Ok(Self {
            db,
            message_time: self.message_time.clone(),
            content: self.content.clone(),
            resource_admission: self.resource_admission.clone(),
            nested_tools: self.nested_tools.clone(),
            live_tool_bindings: self.live_tool_bindings.clone(),
            _owner: None,
            database_path: self.database_path.clone(),
            epoch: self.epoch,
            plan_cursor_key: self.plan_cursor_key,
            continuation_stopping: self.continuation_stopping.clone(),
            event_observers: self.event_observers.clone(),
            attention_cache: Default::default(),
            context_inspections: Default::default(),
            read_connections: self.read_connections.clone(),
        })
    }

    /// A composed view sees one committed generation. The closure performs local reads only;
    /// it cannot await a model, executor, Host callback, or mutable Catalog acquisition.
    pub fn read_snapshot<T, E>(
        &mut self,
        read: impl FnOnce(&mut Self) -> std::result::Result<T, E>,
    ) -> std::result::Result<T, E>
    where
        E: From<RuntimeError>,
    {
        // Register before SQLite fixes its WAL cut: the current writer may retire
        // these body references while this reader still owns the older snapshot.
        let _publication = self.content.begin_read();
        self.db
            .execute_batch("BEGIN DEFERRED")
            .map_err(RuntimeError::from)?;
        let result = self
            .assert_read_epoch()
            .map_err(E::from)
            .and_then(|_| read(self));
        // Read transactions have nothing to commit; rollback also releases the WAL read mark
        // on an application error. No snapshot remains leased to the pooled connection.
        self.db.execute_batch("ROLLBACK").map_err(RuntimeError::from)?;
        self.assert_read_epoch()?;
        result
    }

    pub(super) fn assert_read_epoch(&self) -> Result<()> {
        let epoch = self
            .db
            .query_row("SELECT epoch FROM runtime_meta WHERE id=1", [], |row| {
                read_number(row, 0)
            })?;
        if epoch != self.epoch {
            return Err(RuntimeError::Conflict(
                "Catalog reader belongs to a previous owner epoch".into(),
            ));
        }
        Ok(())
    }

    /// Missing identities are omitted, including transitive ownership. Callers fail closed
    /// when a requested mapping is absent; public ownership is represented explicitly by null.
    pub fn resolve_ownership(
        &self,
        threads: &[String],
        runs: &[String],
        operations: &[String],
        inputs: &[String],
    ) -> Result<Value> {
        let ids = |values: &[String]| -> Result<String> { Ok(serde_json::to_string(values)?) };
        let operation_rows = self
            .db
            .prepare_cached(
                "SELECT id,run_id FROM operations WHERE id IN (SELECT value FROM json_each(?1))",
            )?
            .query_map([ids(operations)?], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let input_rows = self.db.prepare_cached("SELECT q.id,b.thread_id FROM input_queue q JOIN branches b ON b.id=q.branch_id WHERE q.id IN (SELECT value FROM json_each(?1))")?
            .query_map([ids(inputs)?], |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?)))?
            .collect::<std::result::Result<Vec<_>,_>>()?;
        let run_ids: Vec<_> = runs
            .iter()
            .cloned()
            .chain(operation_rows.iter().map(|(_, id)| id.clone()))
            .collect();
        let run_rows = self.db.prepare_cached("SELECT r.id,b.thread_id FROM runs r JOIN branches b ON b.id=r.branch_id WHERE r.id IN (SELECT value FROM json_each(?1))")?
            .query_map([ids(&run_ids)?], |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?)))?
            .collect::<std::result::Result<Vec<_>,_>>()?;
        let thread_ids: Vec<_> = threads
            .iter()
            .cloned()
            .chain(
                run_rows
                    .iter()
                    .chain(input_rows.iter())
                    .map(|(_, id)| id.clone()),
            )
            .collect();
        let thread_rows = self
            .db
            .prepare_cached(
                "SELECT id,principal_id FROM threads WHERE id IN (SELECT value FROM json_each(?1))",
            )?
            .query_map([ids(&thread_ids)?], |r| {
                Ok(json!({"id":r.get::<_,String>(0)?,"principalId":r.get::<_,Option<String>>(1)?}))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(
            json!({"threads":thread_rows,"runs":run_rows.into_iter().map(|(id,thread)|json!({"id":id,"threadId":thread})).collect::<Vec<_>>(),
            "operations":operation_rows.into_iter().map(|(id,run)|json!({"id":id,"runId":run})).collect::<Vec<_>>(),
            "inputs":input_rows.into_iter().map(|(id,thread)|json!({"id":id,"threadId":thread})).collect::<Vec<_>>() }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn readers_see_committed_writes_without_writer_lock_and_reject_writes() {
        let root = std::env::temp_dir().join(format!("varin-reader-{}", uuid::Uuid::new_v4()));
        let mut writer = Catalog::open(&root).unwrap();
        let mut reader = writer.read_view().unwrap();
        writer.create_thread("thread", "branch").unwrap();
        assert_eq!(
            reader.inspect_thread("thread").unwrap()["thread_id"],
            "thread"
        );
        assert!(matches!(
            reader.create_thread("forbidden", "forbidden-branch"),
            Err(RuntimeError::Sql(_))
        ));
        assert!(!writer.content.publication_active());
        reader
            .read_snapshot::<_, RuntimeError>(|catalog| {
                assert!(writer.content.publication_active(), "snapshot pins content before any read");
                assert_eq!(catalog.inspect_thread("thread")?["title"], "New thread");
                writer
                    .db
                    .execute("UPDATE threads SET title='committed' WHERE id='thread'", [])?;
                assert_eq!(catalog.inspect_thread("thread")?["title"], "New thread");
                Ok(())
            })
            .unwrap();
        assert_eq!(
            reader.inspect_thread("thread").unwrap()["title"],
            "committed"
        );
        assert!(!writer.content.publication_active(), "read lease ends with the snapshot");
        let source = writer.read_source();
        {
            let pooled = source.checkout().unwrap();
            pooled.execute_batch("BEGIN").unwrap();
            let before: String = pooled.query_row("SELECT title FROM threads WHERE id='thread'", [], |row| row.get(0)).unwrap();
            writer.db.execute("UPDATE threads SET title='next' WHERE id='thread'", []).unwrap();
            assert_eq!(before, "committed");
        }
        let latest: String = source.snapshot(|db| Ok(db.query_row(
            "SELECT title FROM threads WHERE id='thread'", [], |row| row.get(0),
        )?)).unwrap();
        assert_eq!(latest, "next");
        drop(writer);
        // A retained reader cannot keep the writer's OS lease alive.
        let reopened = Catalog::open(&root).unwrap();
        assert!(matches!(source.checkout(), Err(RuntimeError::Conflict(_))));
        drop(reopened);
        drop(reader);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn ownership_batches_include_transitive_links_and_explicit_public_ownership() {
        use crate::test_submission::InputAdmission;
        let root = std::env::temp_dir().join(format!("varin-owner-read-{}", id()));
        let mut db = Catalog::open(&root).unwrap();
        db.create_thread_with_principal("private", "main", Some("alice"))
            .unwrap();
        db.create_thread("public", "public-main").unwrap();
        let receipt = db
            .submit(&SubmitInput {
                key: "input".into(),
                thread_id: "private".into(),
                branch_id: "main".into(),
                expected_head: None,
                input: json!({"text":"original"}),
                configuration: json!({}),
            })
            .unwrap();
        db.admit_operation(
            "operation",
            &receipt.run_id,
            db.epoch(),
            Lifetime::Run,
            json!({"kind":"fixture"}),
        )
        .unwrap();
        let reader = db.read_view().unwrap();
        let result = reader
            .resolve_ownership(
                &["public".into(), "missing".into()],
                &[],
                &["operation".into(), "not-found".into()],
                &[],
            )
            .unwrap();
        assert_eq!(
            result["operations"],
            json!([{"id":"operation","runId":receipt.run_id}])
        );
        assert_eq!(
            result["runs"],
            json!([{"id":receipt.run_id,"threadId":"private"}])
        );
        assert_eq!(
            result["threads"],
            json!([{"id":"private","principalId":"alice"},{"id":"public","principalId":null}])
        );
        assert_eq!(result["inputs"], json!([]));
        drop(reader);
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
}
