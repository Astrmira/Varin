use super::*;

#[test]
fn workspace_metadata_storage_upgrade_keeps_old_pin_and_collects_new_leaves() {
    for format in ["22", "23"] {
        upgrade_detached_filesystem_pin(format);
    }
}

fn upgrade_detached_filesystem_pin(format: &str) {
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
    original.conn.execute_batch("BEGIN IMMEDIATE; DROP TABLE workspace_metadata_roots").unwrap();
    let mut digest = Sha256::new();
    digest.update(CATALOG_SCHEMA.as_bytes());
    let user_version = if format == "22" {
        original.conn.execute_batch("DROP TABLE workspace_file_metadata").unwrap();
        LEGACY_CATALOG_USER_VERSION
    } else {
        digest.update(b"\n");
        digest.update(WORKSPACE_METADATA_SCHEMA.as_bytes());
        TYPED_METADATA_USER_VERSION
    };
    let fingerprint = format!("sha256-{}", hex::encode(digest.finalize()));
    original.conn.execute(
        "UPDATE metadata SET value = CASE key WHEN 'format_version' THEN ?1 ELSE ?2 END
         WHERE key IN ('format_version', 'schema_fingerprint')",
        params![format, fingerprint],
    ).unwrap();
    original.conn.pragma_update(None, "user_version", user_version).unwrap();
    original.conn.execute_batch("COMMIT").unwrap();
    drop(original);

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
