//! Storage lifecycle, catalog validation, process ownership, and cancellation state.
use super::*;

const LEGACY_STORAGE_FORMAT: &str = "22";

impl Storage {
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(super) fn catalog_schema_fingerprint() -> String {
        Self::schema_fingerprint(false)
    }

    fn schema_fingerprint(legacy: bool) -> String {
        let mut digest = Sha256::new();
        digest.update(CATALOG_SCHEMA.as_bytes());
        if !legacy {
            digest.update(b"\n");
            digest.update(WORKSPACE_METADATA_SCHEMA.as_bytes());
        }
        format!("sha256-{}", hex::encode(digest.finalize()))
    }

    pub(super) fn validate_catalog_schema(conn: &Connection) -> Result<(), KernelError> {
        Self::validate_schema_version(conn, false)
    }

    fn validate_schema_version(conn: &Connection, legacy: bool) -> Result<(), KernelError> {
        let user_version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        let expected_version = if legacy { LEGACY_CATALOG_USER_VERSION } else { CATALOG_USER_VERSION };
        if user_version != expected_version {
            return Err(KernelError::Storage(format!(
                "catalog user_version is {user_version}, expected {expected_version}"
            )));
        }
        let fingerprint: Option<String> = conn
            .query_row(
                "SELECT value FROM metadata WHERE key = 'schema_fingerprint'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let expected_fingerprint = Self::schema_fingerprint(legacy);
        if fingerprint.as_deref() != Some(expected_fingerprint.as_str()) {
            return Err(KernelError::Storage(
                "catalog schema fingerprint does not match this kernel".to_string(),
            ));
        }
        let tables = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let expected_tables = REQUIRED_TABLES
            .iter()
            .filter(|&&name| !legacy || name != "workspace_file_metadata")
            .map(|value| value.to_string())
            .collect::<Vec<_>>();
        if tables != expected_tables {
            return Err(KernelError::Storage(format!(
                "catalog table set is corrupt: expected {:?}, found {:?}",
                expected_tables, tables
            )));
        }
        let indexes = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let expected_indexes = REQUIRED_INDEXES
            .iter()
            .map(|value| value.to_string())
            .collect::<Vec<_>>();
        // Extra derived indexes are query plans, not another catalog format.
        // Required indexes still have to exist before opening stored assets.
        if expected_indexes.iter().any(|index| !indexes.contains(index)) {
            return Err(KernelError::Storage(format!(
                "catalog index set is corrupt: expected {:?}, found {:?}",
                expected_indexes, indexes
            )));
        }
        for (table, expected) in REQUIRED_COLUMNS {
            if legacy && *table == "workspace_file_metadata" {
                continue;
            }
            let pragma = format!("PRAGMA table_info({table})");
            let columns = conn
                .prepare(&pragma)?
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()?;
            let expected = expected
                .iter()
                .map(|value| value.to_string())
                .collect::<Vec<_>>();
            if columns != expected {
                return Err(KernelError::Storage(format!(
                    "catalog columns are corrupt for {table}: expected {:?}, found {:?}",
                    expected, columns
                )));
            }
        }
        Ok(())
    }

    fn read_catalog_format(conn: &Connection) -> Result<(Option<String>, bool), KernelError> {
        let format = match conn.query_row(
            "SELECT value FROM metadata WHERE key = 'format_version'", [], |row| row.get(0),
        ).optional() {
            Ok(format) => format,
            Err(rusqlite::Error::SqliteFailure(_, Some(message))) if message.contains("no such table") => None,
            Err(error) => return Err(error.into()),
        };
        let empty = conn.query_row("SELECT COUNT(*) = 0 FROM sqlite_master WHERE type = 'table'", [], |row| row.get(0))?;
        Ok((format, empty))
    }

    pub(crate) fn format_preflight(root: &Path) -> Result<Value, KernelError> {
        let file = root.join("catalog.sqlite");
        let target = STORAGE_FORMAT_VERSION;
        if !file.try_exists()? {
            return Ok(json!({"status":"new", "target":target}));
        }
        let db = varin_runtime::catalog::open_checkpointed_database(&file)
            .map_err(|error| KernelError::Storage(error.to_string()))?;
        let (version, empty) = Self::read_catalog_format(&db)?;
        let status = match version.as_deref() {
            Some(value) if value == target => {
                Self::validate_catalog_schema(&db)?;
                "current"
            }
            Some(LEGACY_STORAGE_FORMAT) => {
                Self::validate_schema_version(&db, true)?;
                "upgrade"
            }
            None if empty => "new",
            _ => "unsupported",
        };
        Ok(json!({"status":status, "current":version, "target":target}))
    }

    pub(crate) fn open(root: &Path, host_id: &str) -> Result<Self, KernelError> {
        fs::create_dir_all(root)?;
        let lock_path = root.join("kernel.lock");
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)?;
        if file.try_lock_exclusive().is_err() {
            return Err(KernelError::Storage(format!(
                "storage is owned by another Host: {}",
                root.display()
            )));
        }
        file.set_len(0)?;
        let lock_record =
            json!({"hostId": host_id, "pid": std::process::id(), "createdAt": now_ms()});
        file.write_all(lock_record.to_string().as_bytes())?;
        file.sync_all()?;
        let catalog_path = root.join("catalog.sqlite");
        let catalog_existed = catalog_path.exists();
        let (format, catalog_empty): (Option<String>, bool) = if catalog_existed {
            let probe =
                Connection::open_with_flags(&catalog_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            Self::read_catalog_format(&probe)?
        } else {
            (None, true)
        };
        let initialize_catalog = !catalog_existed || (format.is_none() && catalog_empty);
        let upgrade_catalog = format.as_deref() == Some(LEGACY_STORAGE_FORMAT);
        if !initialize_catalog {
            match format.as_deref() {
                Some(STORAGE_FORMAT_VERSION | LEGACY_STORAGE_FORMAT) => {}
                Some(value) => {
                    return Err(KernelError::Storage(format!(
                        "unsupported catalog format version: {value}"
                    )))
                }
                None => {
                    return Err(KernelError::Storage(
                        "catalog format version is missing".to_string(),
                    ))
                }
            }
        }
        let mut conn = Connection::open(catalog_path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        if initialize_catalog || upgrade_catalog {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if initialize_catalog {
                tx.execute_batch(CATALOG_SCHEMA)?;
            } else {
                Self::validate_schema_version(&tx, true)?;
            }
            tx.execute_batch(WORKSPACE_METADATA_SCHEMA)?;
            tx.execute(
                "INSERT INTO metadata(key, value) VALUES ('format_version', ?1), ('schema_fingerprint', ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![STORAGE_FORMAT_VERSION, Self::catalog_schema_fingerprint()],
            )?;
            tx.pragma_update(None, "user_version", CATALOG_USER_VERSION)?;
            tx.commit()?;
        } else {
            Self::validate_catalog_schema(&conn)?;
        }
        conn.execute_batch(CATALOG_QUERY_INDEXES)?;
        conn.execute_batch(include_str!("text_formats.sql"))?;
        for directory in ["objects", "staging"] {
            fs::create_dir_all(root.join(directory))?;
        }
        // Cleanup requires both the exclusive owner and a verified current catalog.
        // Unsupported or corrupt formats must retain their original in-flight assets.
        if let Ok(entries) = fs::read_dir(root.join("staging")) {
            for entry in entries.flatten() {
                if entry.path().extension().and_then(|value| value.to_str()) == Some("stream") {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        // Query pins belong to the process epoch that created them. Durable
        // revision pins and pending domain-operation references remain intact.
        conn.execute("DELETE FROM pins WHERE ephemeral = 1", [])?;
        let mut storage = Self {
            root: PathBuf::from(root),
            conn,
            _lock: StorageLock { _file: file },
            cancellation: None,
            streams: HashMap::new(),
            branch_builders: HashMap::new(),
            branch_write_builders: HashMap::new(),
            immutable_nodes: Default::default(),
            verified_objects: super::file_content::VerifiedObjects::default(),
            text_formats: Default::default(),
            object_view_tasks: BTreeSet::new(),
            source_capture_cache: HashMap::new(),
            blob_read_roots: Default::default(),
            private_files: HashMap::new(),
            workspace_revocations: HashMap::new(),
            file_authorities: Default::default(),
            workspace_sessions: HashMap::new(),
            workspace_holders: HashMap::new(),
            private_cleanup: Arc::default(),
            file_roots: HashMap::new(),
            native_file_roots: HashMap::new(),
            native_closing_roots: BTreeSet::new(),
            native_readers: std::sync::Mutex::new(HashMap::new()),
            observation_reads: HashMap::new(),
            observation_hints: None,
            file_leases: HashMap::new(),
            file_lease_waiters: Default::default(),
            file_lease_notify: None,
            retained_file_leases: HashMap::new(),
            materializations: HashMap::new(),
            result_publications: BTreeSet::new(),
            file_effects: BTreeSet::new(),
            active_recoveries: BTreeSet::new(),
            processes: crate::process::ProcessManager::default(),
            process_receipt_wake: None,
            process_receipt_notify: None,
            process_receipt_wake_failure: None,
            computations: crate::compute::ComputeManager::default(),
        };
        // A process may have exited after the SQLite commit and before the
        // object unlink. Retry durable cleanup on the next owner start; a
        // failure remains visible through health instead of being swallowed.
        storage.load_text_sequence()?;
        storage.refresh_process_records()?;
        storage.recover_workspace_adoptions()?;
        storage.recover_native_handoffs()?;
        storage.prune_filesystem_pins()?;
        storage.private_cleanup.recover(&root.join("staging"));
        storage.sweep_orphan_objects()?;
        storage.drain_gc_files()?;
        Ok(storage)
    }

    pub(crate) fn set_cancellation(&mut self, cancellation: Arc<AtomicBool>) {
        self.cancellation = Some(cancellation);
    }

    pub(crate) fn clear_cancellation(&mut self) {
        self.cancellation = None;
    }

    pub(super) fn check_cancelled(&self) -> Result<(), KernelError> {
        if self
            .cancellation
            .as_ref()
            .is_some_and(|token| token.load(Ordering::Acquire))
        {
            return Err(KernelError::Cancelled);
        }
        Ok(())
    }
}

#[cfg(test)]
mod format_tests {
    use super::*;
    #[test]
    fn obsolete_storage_rejection_preserves_catalog_objects_and_inflight_streams() {
        let root = std::env::temp_dir().join(format!("varin-rejected-storage-{}", Uuid::new_v4()));
        let storage = Storage::open(&root, "original-host").unwrap();
        storage
            .conn
            .execute(
                "UPDATE metadata SET value='10' WHERE key='format_version'",
                [],
            )
            .unwrap();
        drop(storage);
        let object = root.join("objects/retained-original");
        let stream = root.join("staging/original.stream");
        fs::write(&object, b"original immutable bytes").unwrap();
        fs::write(&stream, b"original in-flight bytes").unwrap();
        let catalog = fs::read(root.join("catalog.sqlite")).unwrap();
        assert!(
            matches!(Storage::open(&root,"replacement-host"),Err(KernelError::Storage(message)) if message.contains("unsupported catalog format version: 10"))
        );
        assert_eq!(fs::read(root.join("catalog.sqlite")).unwrap(), catalog);
        assert_eq!(fs::read(&object).unwrap(), b"original immutable bytes");
        assert_eq!(fs::read(&stream).unwrap(), b"original in-flight bytes");
        fs::remove_dir_all(root).unwrap();
    }
}
