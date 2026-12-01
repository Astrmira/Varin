//! Convert private metadata trees inside the catalog format transaction.
use super::*;
use crate::storage::state_tree::{read_verified_node, write_node};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
enum Slot {
    Root,
    Namespace,
    Children,
    Inodes,
    Directories,
    Links,
    Value(&'static str),
}

impl Slot {
    fn child(self, key: &str) -> Result<Self, KernelError> {
        let slot = match (self, key) {
            (Self::Root, "namespace") => Self::Namespace,
            (Self::Root, "inodes") => Self::Inodes,
            (Self::Root, "directories") => Self::Directories,
            (Self::Root, "links") => Self::Links,
            (Self::Namespace, "info") => Self::Value("binding"),
            (Self::Namespace, "children") => Self::Children,
            (Self::Children, _) => Self::Namespace,
            (Self::Inodes, _) => Self::Value("inode"),
            (Self::Directories, _) => Self::Value("directory"),
            (Self::Links, _) => Self::Value("links"),
            _ => {
                return Err(KernelError::Storage(format!(
                    "Invalid historical workspace metadata key {key}"
                )))
            }
        };
        Ok(slot)
    }
}

struct Converter<'a> {
    conn: &'a Connection,
    converted: HashMap<(Slot, String), String>,
}

impl Converter<'_> {
    fn node(&mut self, slot: Slot, hash: &str) -> Result<String, KernelError> {
        let identity = (slot, hash.to_owned());
        if let Some(mapped) = self.converted.get(&identity) {
            return Ok(mapped.clone());
        }
        let mut node = read_verified_node(self.conn, hash)?;
        let mapped = if let Slot::Value(kind) = slot {
            self.value(kind, hash, node)?
        } else {
            let changed = match &mut node {
                TrieNode::Path { state, children }
                    if state.as_ref().is_none_or(PathState::is_directory) =>
                {
                    self.replace(slot, children.as_mut())?
                }
                TrieNode::Index {
                    key,
                    child,
                    left,
                    right,
                    ..
                } => {
                    let child_changed = self.replace(slot.child(key)?, Some(child))?;
                    let left_changed = self.replace(slot, left.as_mut())?;
                    let right_changed = self.replace(slot, right.as_mut())?;
                    child_changed || left_changed || right_changed
                }
                _ => {
                    return Err(KernelError::Storage(format!(
                        "Invalid historical workspace metadata node {hash}"
                    )))
                }
            };
            if changed {
                write_node(self.conn, &node)?
            } else {
                hash.to_owned()
            }
        };
        self.converted.insert(identity, mapped.clone());
        Ok(mapped)
    }

    fn replace(&mut self, slot: Slot, child: Option<&mut String>) -> Result<bool, KernelError> {
        let Some(child) = child else {
            return Ok(false);
        };
        let mapped = self.node(slot, child)?;
        if mapped == *child {
            return Ok(false);
        }
        *child = mapped;
        Ok(true)
    }

    fn value(&self, kind: &str, hash: &str, node: TrieNode) -> Result<String, KernelError> {
        let invalid = || {
            KernelError::Storage(format!(
                "Invalid historical workspace metadata value {hash}"
            ))
        };
        let bytes = match node {
            TrieNode::WorkspaceMetadata { value_hash } => {
                let (saved_kind, _) = read_metadata_payload(self.conn, hash, &value_hash)?;
                if saved_kind != kind {
                    return Err(invalid());
                }
                return Ok(hash.to_owned());
            }
            TrieNode::Path {
                state: Some(PathState::Directory { .. }),
                children: Some(index),
            } => {
                let TrieNode::Index {
                    key,
                    left: None,
                    right: None,
                    ..
                } = read_verified_node(self.conn, &index)?
                else {
                    return Err(invalid());
                };
                URL_SAFE_NO_PAD
                    .decode(key.strip_prefix("v1-").ok_or_else(invalid)?)
                    .map_err(|_| invalid())?
            }
            _ => return Err(invalid()),
        };
        match kind {
            "binding" => {
                serde_json::from_slice::<Binding>(&bytes)?;
            }
            "inode" => serde_json::from_slice::<Attributes>(&bytes)?.validate()?,
            "directory" => {
                serde_json::from_slice::<DirectoryName>(&bytes)?;
            }
            "links" => {
                serde_json::from_slice::<LinkSet>(&bytes)?;
            }
            _ => return Err(invalid()),
        }
        store_metadata_payload(self.conn, kind, &bytes)
    }
}

pub(in crate::storage) fn migrate_legacy_roots(conn: &Connection) -> Result<(), KernelError> {
    conn.execute_batch(
        "CREATE TEMP TABLE metadata_migration_owners (
            workspace_id TEXT NOT NULL,
            branch_id TEXT NOT NULL CHECK (branch_id GLOB 'workspace-metadata:*'),
            PRIMARY KEY (workspace_id, branch_id)
        ) WITHOUT ROWID;",
    )?;
    let owners = conn.execute(
        "INSERT INTO metadata_migration_owners
         SELECT workspace_id, coalesce(json_extract(payload_json, '$.metadataBranch'), json_extract(payload_json, '$.head.metadataBranch'))
         FROM domain_records WHERE record_type IN ('workspace.filesystem', 'workspace.filesystem-pin', 'workspace.revision-filesystem', 'workspace.result-filesystem')
         UNION SELECT workspace_id, branch_id FROM pins WHERE pin_id GLOB 'result-filesystem:*' OR pin_id GLOB 'result-filesystem-base:*'",
        [],
    )?;
    if owners == 0 {
        conn.execute_batch("DROP TABLE metadata_migration_owners")?;
        return Ok(());
    }

    let roots = conn.prepare(
        "SELECT base_root FROM branches JOIN metadata_migration_owners USING (workspace_id, branch_id)
         UNION SELECT head_root FROM branches JOIN metadata_migration_owners USING (workspace_id, branch_id)
         UNION SELECT r.root_hash FROM revisions r JOIN branches USING (branch_id)
               JOIN metadata_migration_owners USING (workspace_id, branch_id)
         UNION SELECT root_hash FROM pins JOIN metadata_migration_owners USING (workspace_id, branch_id)",
    )?.query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;

    let mut converter = Converter {
        conn,
        converted: HashMap::new(),
    };
    for old in roots {
        let root = converter.node(Slot::Root, &old)?;
        if root == old {
            continue;
        }
        conn.execute(
            "INSERT INTO workspace_metadata_roots(old_root, root_hash) VALUES (?1, ?2)",
            params![old, root],
        )?;
    }

    // Retain record and pin IDs. The only payload fields changing are their
    // private pointers, so existing references to revisions still work.
    conn.execute_batch(
        "UPDATE branches AS b SET
            base_root=coalesce((SELECT root_hash FROM workspace_metadata_roots WHERE old_root=b.base_root), b.base_root),
            head_root=coalesce((SELECT root_hash FROM workspace_metadata_roots WHERE old_root=b.head_root), b.head_root)
         WHERE (workspace_id, branch_id) IN metadata_migration_owners
           AND EXISTS (SELECT 1 FROM workspace_metadata_roots WHERE old_root IN (b.base_root, b.head_root));
         UPDATE revisions AS r SET root_hash=(SELECT root_hash FROM workspace_metadata_roots WHERE old_root=r.root_hash)
         WHERE branch_id IN (SELECT b.branch_id FROM branches b JOIN metadata_migration_owners USING (workspace_id, branch_id))
           AND root_hash IN (SELECT old_root FROM workspace_metadata_roots);
         UPDATE pins AS p SET root_hash=(SELECT root_hash FROM workspace_metadata_roots WHERE old_root=p.root_hash)
         WHERE (workspace_id, branch_id) IN metadata_migration_owners
           AND root_hash IN (SELECT old_root FROM workspace_metadata_roots);
         UPDATE domain_records SET payload_json=json_replace(payload_json,
            '$.root', coalesce((SELECT root_hash FROM workspace_metadata_roots WHERE old_root=json_extract(payload_json,'$.root')), json_extract(payload_json,'$.root')),
            '$.baseRoot', coalesce((SELECT root_hash FROM workspace_metadata_roots WHERE old_root=json_extract(payload_json,'$.baseRoot')), json_extract(payload_json,'$.baseRoot')))
         WHERE record_type IN ('workspace.filesystem-pin', 'workspace.revision-filesystem', 'workspace.result-filesystem')
           AND EXISTS (SELECT 1 FROM workspace_metadata_roots WHERE old_root IN (json_extract(payload_json,'$.root'), json_extract(payload_json,'$.baseRoot')));
         DROP TABLE metadata_migration_owners;"
    )?;
    Ok(())
}

pub(in crate::storage) fn resolve_receipt_root(
    conn: &Connection,
    root: &str,
) -> Result<Option<String>, KernelError> {
    Ok(conn
        .prepare_cached("SELECT root_hash FROM workspace_metadata_roots WHERE old_root=?1")?
        .query_row([root], |row| row.get(0))
        .optional()?)
}
