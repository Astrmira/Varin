use super::*;

struct LegacyMetadataFixture {
    directory: PathBuf,
    path: [String; 2],
    attrs: Attributes,
    root: String,
    old_root: String,
    leaf: String,
}

fn legacy_metadata_fixture() -> LegacyMetadataFixture {
    let directory = std::env::temp_dir().join(format!("varin-metadata-upgrade-{}", Uuid::new_v4()));
    let mut original = Storage::open(&directory, "host").unwrap();
    let path = ["inodes".into(), Uuid::new_v4().to_string()];
    let state = PathState::Directory { mode: Some(0o750) };
    let attrs = defaults(path[1].parse().unwrap(), &state, Timestamp::now());
    let root = original.empty_root().unwrap();
    let bytes = serde_json::to_vec(&attrs).unwrap();
    let index = original.make_index(
        format!("v1-{}", URL_SAFE_NO_PAD.encode(bytes)),
        root.clone(),
        None,
        None,
    ).unwrap();
    let leaf = original.store_node(&TrieNode::Path {
        state: Some(PathState::Directory { mode: None }),
        children: Some(index),
    }).unwrap();
    let old_root = original.graft_tree_node(&root, &path, Some(&leaf), true, true).unwrap();
    original.conn.execute(
        "INSERT INTO pins VALUES
         ('old-data', 'deleted-source', 'ws', -1, -1, ?1, 'old-grant', 0, 0),
         ('filesystem-pin:old-data', 'workspace-metadata:deleted-source', 'ws', -1, -1, ?2, 'old-grant', 0, 0),
         ('result-filesystem:prepared', 'workspace-metadata:pending-source', 'ws', -1, -1, ?2, 'old-grant', 0, 0),
         ('native-result:original', 'workspace-metadata:published-source', 'ws', -1, -1, ?2, 'old-grant', 0, 0),
         ('native-result-base:original', 'workspace-metadata:published-source', 'ws', -1, -1, ?1, 'old-grant', 0, 0)",
        params![root, old_root],
    ).unwrap();
    let head = Head {
        version: 1,
        branch_id: "deleted-source".into(),
        metadata_branch: "workspace-metadata:deleted-source".into(),
        namespace: attrs.file_id,
        outside_namespaces: BTreeSet::new(),
        created: attrs.created,
    };
    original.conn.execute(
        "INSERT INTO domain_records(record_id,workspace_id,record_type,state,record_revision,payload_json,created_at,updated_at)
         VALUES ('workspace-filesystem-pin:old-data','ws','workspace.filesystem-pin','active',1,?1,0,0)",
        [json!({"pinId":"old-data","head":head,"root":old_root,"dataRoot":root}).to_string()],
    ).unwrap();
    let published = super::super::workspace_results::FilesystemRevision {
        head: Head { metadata_branch: "workspace-metadata:published-source".into(), ..head },
        session_id: None,
        root: old_root.clone(), base_root: root.clone(),
        pin_id: "native-result:original".into(), base_pin_id: "native-result-base:original".into(),
    };
    original.conn.execute(
        "INSERT INTO domain_records(record_id,workspace_id,record_type,state,record_revision,payload_json,created_at,updated_at)
         VALUES ('workspace-result-filesystem:original','ws','workspace.result-filesystem','active',1,?1,0,0)",
        [serde_json::to_string(&published).unwrap()],
    ).unwrap();
    // Freeze a catalog whose source branch was removed before the upgrade.
    original.conn.execute_batch("BEGIN IMMEDIATE; DROP TABLE workspace_metadata_roots; DROP TABLE workspace_file_metadata").unwrap();
    let mut digest = Sha256::new();
    digest.update(CATALOG_SCHEMA.as_bytes());
    let fingerprint = format!("sha256-{}", hex::encode(digest.finalize()));
    original.conn.execute(
        "UPDATE metadata SET value = CASE key WHEN 'format_version' THEN ?1 ELSE ?2 END
         WHERE key IN ('format_version', 'schema_fingerprint')",
        params!["22", fingerprint],
    ).unwrap();
    original.conn.pragma_update(None, "user_version", LEGACY_CATALOG_USER_VERSION).unwrap();
    original.conn.execute_batch("COMMIT").unwrap();
    drop(original);

    LegacyMetadataFixture {
        directory,
        path,
        attrs,
        root,
        old_root,
        leaf,
    }
}

#[test]
fn workspace_metadata_storage_upgrade_keeps_old_pin_and_collects_new_leaves() {
    let LegacyMetadataFixture {
        directory,
        path,
        attrs,
        root,
        old_root,
        leaf,
    } = legacy_metadata_fixture();
    assert_eq!(Storage::format_preflight(&directory).unwrap()["status"], "upgrade");
    let mut upgraded = Storage::open(&directory, "host").unwrap();
    let migrated_root = upgraded.pinned_filesystem("old-data", &root).unwrap().unwrap().1;
    assert_ne!(migrated_root, old_root);
    let prepared_root: String = upgraded.conn.query_row(
        "SELECT root_hash FROM pins WHERE pin_id='result-filesystem:prepared'",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(prepared_root, migrated_root);
    upgraded.conn.execute("DELETE FROM pins WHERE pin_id='result-filesystem:prepared'", []).unwrap();
    upgraded.release_result_filesystem("ws", "original").unwrap();
    let result_pins: i64 = upgraded.conn.query_row(
        "SELECT COUNT(*) FROM pins WHERE branch_id='workspace-metadata:published-source'",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(result_pins, 0);
    assert_eq!(resolve_receipt_root(&upgraded.conn, &old_root).unwrap(), Some(migrated_root.clone()));
    assert_eq!(upgraded.metadata_value::<Attributes>(&migrated_root, &path).unwrap(), Some(attrs.clone()));
    upgraded.gc().unwrap();
    assert!(upgraded.load_node(&old_root).is_err());
    assert!(upgraded.load_node(&leaf).is_err());
    let mut edited = attrs;
    edited.mode = 0o700;
    let new_root = upgraded.metadata_set(&migrated_root, &path, &edited).unwrap();
    let new_leaf = upgraded.find_path_node(&new_root, &path).unwrap().unwrap();
    assert!(matches!(upgraded.load_node(&new_leaf).unwrap(), TrieNode::WorkspaceMetadata { .. }));
    assert_eq!(upgraded.metadata_value::<Attributes>(&new_root, &path).unwrap(), Some(edited.clone()));

    let difference = super::super::tree_diff::compare_metadata(
        &directory.join("catalog.sqlite"), &migrated_root, &new_root, &AtomicBool::new(false),
    ).unwrap();
    assert!(difference.paths.contains_key(&path.join("/")));

    upgraded.conn.execute(
        "INSERT INTO pins VALUES ('new-metadata', 'deleted-source', 'ws', -1, -1, ?1, 'old-grant', 0, 0)",
        [&new_root],
    ).unwrap();
    upgraded.gc().unwrap();
    upgraded.conn.execute(
        "UPDATE workspace_file_metadata SET payload = X'00' WHERE node_hash = ?1",
        [&new_leaf],
    ).unwrap();
    assert!(matches!(upgraded.gc(), Err(KernelError::Storage(message)) if message.contains("corrupt metadata payload")));
    upgraded.conn.execute(
        "UPDATE workspace_file_metadata SET payload = ?1 WHERE node_hash = ?2",
        params![serde_json::to_vec(&edited).unwrap(), new_leaf],
    ).unwrap();
    upgraded.conn.execute("DELETE FROM pins WHERE pin_id = 'new-metadata'", []).unwrap();
    upgraded.gc().unwrap();
    assert!(upgraded.load_node(&new_leaf).is_err(), "an unowned typed leaf must leave the cache and disk");
    let payload_exists: bool = upgraded.conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM workspace_file_metadata WHERE node_hash = ?1)",
        [&new_leaf],
        |row| row.get(0),
    ).unwrap();
    assert!(!payload_exists);
    assert_eq!(upgraded.metadata_value::<Attributes>(&migrated_root, &path).unwrap().unwrap().mode, 0o750);
    upgraded.conn.execute("DELETE FROM pins WHERE pin_id = 'old-data'", []).unwrap();
    upgraded.prune_filesystem_pins().unwrap();
    upgraded.gc().unwrap();
    assert!(upgraded.load_node(&migrated_root).is_err());
    assert_eq!(resolve_receipt_root(&upgraded.conn, &old_root).unwrap(), None);
    drop(upgraded);
    assert_eq!(Storage::format_preflight(&directory).unwrap()["status"], "current");
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn workspace_metadata_upgrade_rolls_back_roots_and_format_after_late_failure() {
    let LegacyMetadataFixture {
        directory,
        path,
        attrs,
        root,
        old_root,
        ..
    } = legacy_metadata_fixture();
    let catalog = directory.join("catalog.sqlite");
    // Also exercise live branch and revision pointers. The shared fixture retains
    // its existing coverage for pins whose source branch is already gone.
    let db = Connection::open(&catalog).unwrap();
    db.execute(
        "INSERT INTO branches(branch_id, workspace_id, create_params_hash, base_root, head_root,
            head_revision, write_revision, draft_base_paths_json, capture_scopes_json, created_at, updated_at)
         VALUES ('workspace-metadata:published-source', 'ws', 'legacy-branch', ?1, ?2, 1, 1, '[]', '[]', 0, 0)",
        params![root, old_root],
    ).unwrap();
    db.execute(
        "INSERT INTO revisions(branch_id, revision, root_hash, created_at)
         VALUES ('workspace-metadata:published-source', 1, ?1, 0)",
        [&old_root],
    ).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_upgrade_marker BEFORE UPDATE OF value ON metadata
         WHEN NEW.key = 'format_version' AND NEW.value <> OLD.value
         BEGIN SELECT RAISE(ABORT, 'fixture rejects upgrade marker'); END;",
    ).unwrap();

    // Observe persisted roots and headers, not calls made by the migration.
    fn durable_rows(conn: &Connection) -> (i64, Vec<String>) {
        let user_version = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        let rows = [
            "SELECT json_group_array(json_array(key, value))
             FROM (SELECT key, value FROM metadata WHERE key IN ('format_version', 'schema_fingerprint') ORDER BY key)",
            "SELECT json_group_array(json_array(branch_id, base_root, head_root))
             FROM (SELECT branch_id, base_root, head_root FROM branches ORDER BY branch_id)",
            "SELECT json_group_array(json_array(branch_id, revision, root_hash))
             FROM (SELECT branch_id, revision, root_hash FROM revisions ORDER BY branch_id, revision)",
            "SELECT json_group_array(json_array(pin_id, root_hash))
             FROM (SELECT pin_id, root_hash FROM pins ORDER BY pin_id)",
            "SELECT json_group_array(json_array(record_id, payload_json))
             FROM (SELECT record_id, payload_json FROM domain_records ORDER BY record_id)",
            "SELECT json_group_array(name)
             FROM (SELECT name FROM sqlite_schema WHERE type='table'
                 AND name IN ('workspace_file_metadata','workspace_metadata_roots') ORDER BY name)",
        ]
        .iter()
        .map(|query| conn.query_row(query, [], |row| row.get(0)).unwrap())
        .collect();
        (user_version, rows)
    }

    let before = durable_rows(&db);
    assert_eq!(before.0, LEGACY_CATALOG_USER_VERSION);
    assert_eq!(before.1.last().map(String::as_str), Some("[]"));
    drop(db);

    let Err(error) = Storage::open(&directory, "host") else {
        panic!("the real legacy upgrade must reach the late SQLite failure");
    };
    assert!(
        matches!(error, KernelError::Storage(message) if message.contains("fixture rejects upgrade marker"))
    );
    let db = Connection::open_with_flags(&catalog, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        durable_rows(&db),
        before,
        "rollback must preserve old roots, receipts and both format markers"
    );
    drop(db);
    assert_eq!(Storage::format_preflight(&directory).unwrap()["status"], "upgrade");

    let db = Connection::open(&catalog).unwrap();
    db.execute_batch("DROP TRIGGER reject_upgrade_marker").unwrap();
    drop(db);

    let upgraded = Storage::open(&directory, "host").unwrap();
    let migrated = upgraded.pinned_filesystem("old-data", &root).unwrap().unwrap().1;
    assert_ne!(migrated, old_root);
    assert_eq!(
        resolve_receipt_root(&upgraded.conn, &old_root).unwrap(),
        Some(migrated.clone())
    );
    assert_eq!(
        upgraded.metadata_value::<Attributes>(&migrated, &path).unwrap(),
        Some(attrs)
    );
    let (branch_root, revision_root): (String, String) = upgraded.conn.query_row(
        "SELECT b.head_root, r.root_hash FROM branches b JOIN revisions r
         ON r.branch_id=b.branch_id AND r.revision=b.head_revision
         WHERE b.branch_id='workspace-metadata:published-source'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert_eq!(branch_root, migrated);
    assert_eq!(revision_root, migrated);
    assert_eq!(durable_rows(&upgraded.conn).0, CATALOG_USER_VERSION);
    drop(upgraded);
    assert_eq!(Storage::format_preflight(&directory).unwrap()["status"], "current");
    fs::remove_dir_all(directory).unwrap();
}
