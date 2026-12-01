//! Storage lifecycle, catalog validation, process ownership, and cancellation state.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
enum CatalogFormat {
    EncodedMetadata,
    TypedMetadata,
    MetadataRoots,
    Current,
}

impl CatalogFormat {
    fn parse(format: &str) -> Option<Self> {
        match format {
            "22" => Some(Self::EncodedMetadata),
            "23" => Some(Self::TypedMetadata),
            "24" => Some(Self::MetadataRoots),
            STORAGE_FORMAT_VERSION => Some(Self::Current),
            _ => None,
        }
    }

    fn user_version(self) -> i64 {
        match self {
            Self::EncodedMetadata => LEGACY_CATALOG_USER_VERSION,
            Self::TypedMetadata => TYPED_METADATA_USER_VERSION,
            Self::MetadataRoots => METADATA_ROOTS_USER_VERSION,
            Self::Current => CATALOG_USER_VERSION,
        }
    }

    fn contains(self, table: &str) -> bool {
        match table {
            "workspace_file_metadata" => self != Self::EncodedMetadata,
            "workspace_metadata_roots" | "workspace_metadata_roots_target" => self.has_metadata_roots(),
            _ => true,
        }
    }

    fn has_metadata_roots(self) -> bool {
        matches!(self, Self::MetadataRoots | Self::Current)
    }
}

impl Storage {
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(super) fn catalog_schema_fingerprint() -> String {
        Self::schema_fingerprint(CatalogFormat::Current)
    }

    fn schema_fingerprint(format: CatalogFormat) -> String {
        let mut digest = Sha256::new();
        digest.update(CATALOG_SCHEMA.as_bytes());
        if format != CatalogFormat::EncodedMetadata {
            digest.update(b"\n");
            digest.update(WORKSPACE_METADATA_SCHEMA.as_bytes());
        }
        if format.has_metadata_roots() {
            digest.update(b"\n");
            digest.update(WORKSPACE_METADATA_ROOTS_SCHEMA.as_bytes());
        }
        if format == CatalogFormat::Current {
            digest.update(b"\n");
            digest.update(super::file_operation_record::SCHEMA_IDENTITY);
        }
        format!("sha256-{}", hex::encode(digest.finalize()))
    }

    pub(super) fn validate_catalog_schema(conn: &Connection) -> Result<(), KernelError> {
        Self::validate_schema_version(conn, CatalogFormat::Current)
    }

    fn validate_schema_version(conn: &Connection, format: CatalogFormat) -> Result<(), KernelError> {
        let user_version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        let expected_version = format.user_version();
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
        let expected_fingerprint = Self::schema_fingerprint(format);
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
            .filter(|name| format.contains(name))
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
            .filter(|name| format.contains(name))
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
            if !format.contains(table) {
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
        let status = match version.as_deref().and_then(CatalogFormat::parse) {
            Some(format) => {
                Self::validate_schema_version(&db, format)?;
                if format == CatalogFormat::Current { "current" } else { "upgrade" }
            }
            None if version.is_none() && empty => "new",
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
        let previous_format = if initialize_catalog {
            None
        } else {
            let version = format.as_deref().ok_or_else(|| KernelError::Storage("catalog format version is missing".into()))?;
            Some(CatalogFormat::parse(version).ok_or_else(|| KernelError::Storage(format!("unsupported catalog format version: {version}")))?)
        };
        let mut conn = Connection::open(catalog_path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        if previous_format != Some(CatalogFormat::Current) {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            match previous_format {
                Some(format) => Self::validate_schema_version(&tx, format)?,
                None => tx.execute_batch(CATALOG_SCHEMA)?,
            }
            if previous_format.is_none() || previous_format == Some(CatalogFormat::EncodedMetadata) {
                tx.execute_batch(WORKSPACE_METADATA_SCHEMA)?;
            }
            if !previous_format.is_some_and(CatalogFormat::has_metadata_roots) {
                tx.execute_batch(WORKSPACE_METADATA_ROOTS_SCHEMA)?;
            }
            tx.execute_batch(CATALOG_QUERY_INDEXES)?;
            if previous_format.is_some_and(|format| !format.has_metadata_roots()) {
                workspace_metadata::migrate_legacy_roots(&tx)?;
            }
            if previous_format.is_some() {
                tx.execute_batch("DROP VIEW IF EXISTS file_text_history;
                    DROP INDEX IF EXISTS text_receipt_path; DROP INDEX IF EXISTS text_receipt_branch;
                    DROP INDEX IF EXISTS text_receipt_point; DROP INDEX IF EXISTS text_receipt_sequence;")?;
            }
            tx.execute_batch(include_str!("text_formats.sql"))?;
            tx.execute(
                "INSERT INTO metadata(key, value) VALUES ('format_version', ?1), ('schema_fingerprint', ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![STORAGE_FORMAT_VERSION, Self::catalog_schema_fingerprint()],
            )?;
            tx.pragma_update(None, "user_version", CATALOG_USER_VERSION)?;
            tx.commit()?;
        } else {
            Self::validate_catalog_schema(&conn)?;
            conn.execute_batch(CATALOG_QUERY_INDEXES)?;
            conn.execute_batch(include_str!("text_formats.sql"))?;
        }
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
    fn format_24_preserves_pending_file_identity_and_indexes_the_old_receipts() {
        let root = std::env::temp_dir().join(format!("varin-file-record-upgrade-{}", Uuid::new_v4()));
        let mut storage = Storage::open(&root, "host").unwrap();
        let pending = json!({"intent":{"workspaceId":"ws","rootId":"root","path":"notes.txt",
            "operationId":"pending","__artifactGrantId":"original-grant","__recoveryBeforeOwner":null}});
        storage.operation_begin("pending", "file.apply", "original-hash").unwrap();
        storage.conn.execute("UPDATE operations SET result_json=?1 WHERE operation_id='pending'", [pending.to_string()]).unwrap();
        storage.operation_begin("old-receipt", "file.apply", "first-hash").unwrap();
        storage.operation_finish("old-receipt", &json!({"status":"applied","__textReceipt":{"sequence":17}})).unwrap();
        let format = CatalogFormat::MetadataRoots;
        storage.conn.execute("UPDATE metadata SET value='24' WHERE key='format_version'", []).unwrap();
        storage.conn.execute("UPDATE metadata SET value=?1 WHERE key='schema_fingerprint'",
            [Storage::schema_fingerprint(format)]).unwrap();
        storage.conn.pragma_update(None, "user_version", format.user_version()).unwrap();
        drop(storage);

        assert_eq!(Storage::format_preflight(&root).unwrap()["status"], "upgrade");
        let storage = Storage::open(&root, "host").unwrap();
        let row = storage.operation_get(&json!({"operationId":"pending"})).unwrap();
        assert_eq!(row["result"], pending);
        assert_eq!(row["paramsHash"], "original-hash");
        assert_eq!(storage.text_receipt_sequence(), 17);
        drop(storage);
        assert_eq!(Storage::format_preflight(&root).unwrap()["current"], "25");
        fs::remove_dir_all(root).unwrap();
    }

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
