use super::*;

#[test]
fn workspace_metadata_storage_upgrade_keeps_old_pin_and_collects_new_leaves() {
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
         ('filesystem-pin:old-data', 'workspace-metadata:deleted-source', 'ws', -1, -1, ?2, 'old-grant', 0, 0)",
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
    // The common schema is the exact format 22 schema. Create an old catalog
    // fixture with a detached pin and the original content-addressed path.
    original.conn.execute_batch("BEGIN IMMEDIATE; DROP TABLE workspace_file_metadata").unwrap();
    let fingerprint = format!("sha256-{}", hex::encode(Sha256::digest(CATALOG_SCHEMA.as_bytes())));
    original.conn.execute(
        "UPDATE metadata SET value = CASE key WHEN 'format_version' THEN '22' ELSE ?1 END
         WHERE key IN ('format_version', 'schema_fingerprint')",
        [fingerprint],
    ).unwrap();
    original.conn.pragma_update(None, "user_version", LEGACY_CATALOG_USER_VERSION).unwrap();
    original.conn.execute_batch("COMMIT").unwrap();
    drop(original);

    assert_eq!(Storage::format_preflight(&directory).unwrap()["status"], "upgrade");
    let mut upgraded = Storage::open(&directory, "host").unwrap();
    assert_eq!(upgraded.pinned_filesystem("old-data", &root).unwrap().unwrap().1, old_root);
    assert_eq!(upgraded.metadata_value::<Attributes>(&old_root, &path).unwrap(), Some(attrs.clone()));
    let mut edited = attrs;
    edited.mode = 0o700;
    let new_root = upgraded.metadata_set(&old_root, &path, &edited).unwrap();
    let new_leaf = upgraded.find_path_node(&new_root, &path).unwrap().unwrap();
    assert!(matches!(upgraded.load_node(&new_leaf).unwrap(), TrieNode::WorkspaceMetadata { .. }));
    assert_eq!(upgraded.metadata_value::<Attributes>(&new_root, &path).unwrap(), Some(edited.clone()));

    let difference = super::super::tree_diff::compare_metadata(
        &directory.join("catalog.sqlite"), &old_root, &new_root, &AtomicBool::new(false),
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
    assert_eq!(upgraded.metadata_value::<Attributes>(&old_root, &path).unwrap().unwrap().mode, 0o750);
    upgraded.conn.execute("DELETE FROM pins WHERE pin_id = 'old-data'", []).unwrap();
    upgraded.prune_filesystem_pins().unwrap();
    upgraded.gc().unwrap();
    assert!(upgraded.load_node(&old_root).is_err());
    drop(upgraded);
    assert_eq!(Storage::format_preflight(&directory).unwrap()["status"], "current");
    fs::remove_dir_all(directory).unwrap();
}
