//! Journal inspection is observation, never replay. Physical evidence is read
//! beside the mount; only the original Storage owner can commit its receipt.
use super::file_effects::{Control, Local};
use super::authority_store::FileAuthority;
use super::file_resources::FileState;
use super::*;
use crate::protocol_generated::{
    KernelFileOperationListParams, KernelFileOperationReconcileParams,
};

#[derive(Clone)]
pub(crate) enum Inspection {
    Reconcile(KernelFileOperationReconcileParams),
    List(KernelFileOperationListParams),
    Register { workspace_id: String, root_id: String },
}

impl Inspection {
    pub(crate) fn decode(method: &str, value: &Value) -> Result<Option<Self>, KernelError> {
        use serde::Deserialize;
        let request = match method {
            "file.operation.reconcile" => KernelFileOperationReconcileParams::deserialize(value).map(Self::Reconcile),
            "file.operation.list" => KernelFileOperationListParams::deserialize(value).map(Self::List),
            _ => return Ok(None),
        };
        request.map(Some).map_err(|error| KernelError::Protocol(format!("invalid {method} params: {error}")))
    }

    fn method(&self) -> &'static str {
        match self {
            Self::Reconcile(_) => "file.operation.reconcile",
            Self::List(_) => "file.operation.list",
            Self::Register { .. } => "file.root.register",
        }
    }

    fn scope(&self) -> (&str, &str) {
        match self {
            Self::Reconcile(params) => (&params.workspace_id, &params.root_id),
            Self::List(params) => (&params.workspace_id, &params.root_id),
            Self::Register { workspace_id, root_id } => (workspace_id, root_id),
        }
    }
}

#[derive(Clone)]
pub(super) struct Row {
    pub id: String,
    kind: String,
    state: String,
    envelope: Value,
    created: i64,
    updated: i64,
}
impl Row {
    fn paths(&self) -> Result<Vec<String>, KernelError> {
        let intent = &self.envelope["intent"];
        let fields = if self.kind == "file.rename" {
            &["fromPath", "toPath"][..]
        } else {
            &["path"][..]
        };
        fields
            .iter()
            .map(|field| {
                intent[*field]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| KernelError::Storage("Pending file intent has no path".into()))
            })
            .collect()
    }
    fn descriptor(
        &self,
        root: &str,
        reason: &str,
        disposition: &str,
    ) -> Result<Value, KernelError> {
        Ok(
            json!({"operationId":self.id,"kind":self.kind,"state":self.state,"rootId":root,"paths":self.paths()?,
            "reason":reason,"disposition":disposition,"createdAt":self.created,"updatedAt":self.updated}),
        )
    }
    fn pending(&self, root: &str, reason: &str, disposition: &str) -> Result<Value, KernelError> {
        Ok(json!({"status":"pending","operation":self.descriptor(root,reason,disposition)?}))
    }
    fn committed(&self) -> Value {
        json!({"status":"reconciled","operationId":self.id,"kind":self.kind,"result":self.envelope})
    }
}
#[derive(Clone)]
pub(crate) struct Task {
    inspection: Inspection,
    cancellation: Arc<AtomicBool>,
    root: FileRoot,
    authority: Arc<FileAuthority>,
}
impl Task {
    fn authorize(&self, s: &Storage) -> Result<&Grant, KernelError> {
        if self.cancellation.load(Ordering::Acquire) {
            return Err(KernelError::Cancelled);
        }
        let grant = self.authority.grant()?;
        let root = s.admitted_file_root(&self.root.root_id, grant)?;
        if root.canonical_root != self.root.canonical_root
            || root.owning_workspace_id != self.root.owning_workspace_id
            || root.execution_workspace_id != self.root.execution_workspace_id
        {
            return Err(KernelError::Authorization(
                "Original file inspection root changed".into(),
            ));
        }
        Ok(grant)
    }
    fn control<T: Send + 'static>(
        &self,
        owner: &mut impl Control,
        work: impl FnOnce(&Task, &mut Storage) -> Result<T, KernelError> + Send + 'static,
    ) -> Result<T, KernelError> {
        let task = self.clone();
        owner.call(move |s| work(&task, s))
    }
    pub(crate) fn run(
        &self,
        mut port: workspace_session::StoragePort,
    ) -> Result<Value, KernelError> {
        self.run_with(&mut port)
    }
    pub(super) fn run_local(&self, s: &mut Storage) -> Result<Value, KernelError> {
        self.run_with(&mut Local(s))
    }
    pub(super) fn run_with(&self, owner: &mut impl Control) -> Result<Value, KernelError> {
        if let Inspection::Reconcile(params) = &self.inspection {
            let operation_id = params.operation_id.clone();
            let row = self.control(owner, move |t, s| {
                t.authorize(s)?;
                s.file_inspection_row(&t.root, &operation_id)
            })?;
            let Some(row) = row else {
                return Ok(json!({"status":"missing","operationId":params.operation_id}));
            };
            return self.inspect(owner, row, true);
        }
        let register = matches!(self.inspection, Inspection::Register { .. });
        let (rows, total, next) = self.control(owner, |t, s| {
            t.authorize(s)?;
            let (cursor, size) = match &t.inspection {
                Inspection::List(params) => (params.cursor.unwrap_or(0), params.page_size.unwrap_or(128).clamp(1, 512)),
                Inspection::Register { .. } => (0, -1),
                Inspection::Reconcile(_) => unreachable!("specific file inspection handled above"),
            };
            s.pending_file_inspections(&t.root, cursor, size)
        })?;
        let grant = self.authority.grant()?;
        let mut operations = Vec::new();
        let mut reconciled = 0;
        let mut pending = 0;
        for row in rows {
            if register
                && row
                    .paths()?
                    .iter()
                    .any(|path| !path_allowed(grant, path))
            {
                pending += 1;
                continue;
            }
            let value = self.inspect(owner, row, register)?;
            if value["status"] == "reconciled" {
                reconciled += 1;
            } else if value["status"] == "pending" {
                pending += 1;
                operations.push(value["operation"].clone());
            }
        }
        if register {
            return Ok(json!({"reconciledOperations":reconciled,"pendingOperations":pending}));
        }
        Ok(
            json!({"operations":operations,"total":total,"nextCursor":next}),
        )
    }
    fn inspect(
        &self,
        owner: &mut impl Control,
        row: Row,
        settle: bool,
    ) -> Result<Value, KernelError> {
        if row.state == "committed" {
            return Ok(row.committed());
        }
        let id = row.id.clone();
        if self.control(owner, move |t, s| {
            t.authorize(s)?;
            Ok(s.file_effects.contains(&id))
        })? {
            return row.pending(
                &self.root.root_id,
                "original-file-worker-running",
                "needs-attention",
            );
        }
        for path in row.paths()? {
            if !path_allowed(self.authority.grant()?, &path) {
                return Err(KernelError::Authorization(
                    "File inspection is outside grant scope".into(),
                ));
            }
        }
        if row.kind == "file.materialize" {
            return row.pending(
                &self.root.root_id,
                "materialization-observation-required",
                "reconcile",
            );
        }
        if !matches!(
            row.kind.as_str(),
            "file.apply" | "file.mkdir" | "file.remove" | "file.rename"
        ) {
            return row.pending(
                &self.root.root_id,
                "unknown-file-operation-kind",
                "needs-attention",
            );
        }
        let original = row.clone();
        let effect = self.control(owner, move |t, s| {
            let grant = t.authorize(s)?;
            let mut intent = original.envelope["intent"].clone();
            intent
                .as_object_mut()
                .ok_or_else(|| KernelError::Storage("Pending file operation has no intent".into()))?
                .remove("leaseId");
            if intent["operationId"] != original.id {
                return Err(KernelError::Storage(
                    "Pending file intent identity changed".into(),
                ));
            }
            s.prepare_file_effect_with_access(&original.kind, &intent, grant, t.cancellation.clone(), Some(t.inspection.method()))
        })?;
        let effect = Arc::new(effect);
        let mut retained = false;
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let canonical = effect.canonical()?;
            let (work, proof) = (effect.clone(), canonical.clone());
            let admitted = self.control(owner, move |t, s| {
                t.authorize(s)?;
                s.try_retain_file_effect(&work, &proof, false)
            })?;
            if !admitted {
                return row.pending(
                    &self.root.root_id,
                    "original-file-worker-running",
                    "needs-attention",
                );
            }
            retained = true;
            let id = row.id.clone();
            let current = self.control(owner, move |t, s| {
                t.authorize(s)?;
                s.file_inspection_row(&t.root, &id)
            })?;
            let Some(current) = current else {
                return Ok(json!({"status":"missing","operationId":row.id}));
            };
            if current.state == "committed" {
                return Ok(current.committed());
            }
            if current.kind != row.kind || current.envelope != row.envelope {
                return Err(KernelError::Operation(
                    "Original file journal changed while being inspected".into(),
                ));
            }
            let mut states = Vec::new();
            for field in if row.kind == "file.rename" {
                &["fromPath", "toPath"][..]
            } else {
                &["path"][..]
            } {
                effect.check()?;
                let resource = effect.resolve(field)?;
                let state = if matches!(row.kind.as_str(), "file.mkdir" | "file.remove") {
                    match fs::symlink_metadata(&resource.absolute) {
                        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {
                            FileState::Directory {
                                native: None,
                                mode: Some(super::file_resources::file_mode(&meta)),
                            }
                        }
                        Ok(_) => FileState::Unsupported,
                        Err(error) if error.kind() == io::ErrorKind::NotFound => FileState::Missing,
                        Err(error) => return Err(error.into()),
                    }
                } else if row.envelope["intent"]["expectedRevision"].is_string()
                    || (super::text_commit::Journal::of(&row.envelope["intent"]).is_text_write() && effect.root.native.is_none()) {
                    super::capture_resources::observe_text_effect(&effect.root, &resource.path, &effect.grant, &effect.cancellation)?
                } else {
                    super::capture_resources::observe_effect(
                        &effect.root,
                        &resource.path,
                        &effect.grant,
                        &effect.cancellation,
                    )?
                };
                states.push(state);
            }
            if effect.canonical()? != canonical {
                return Err(KernelError::Authorization(
                    "File inspection resource changed during observation".into(),
                ));
            }
            let (receipt, reason) = evidence(&row, &states)?;
            let (work, original) = (effect.clone(), row.clone());
            self.control(owner, move |t, s| {
                let grant = t.authorize(s)?;
                s.validate_file_effect(&work)?;
                let current = s
                    .file_inspection_row(&t.root, &original.id)?
                    .ok_or_else(|| {
                        KernelError::Storage(
                            "Original file operation disappeared during inspection".into(),
                        )
                    })?;
                if current.state == "committed" {
                    return Ok(current.committed());
                }
                if current.envelope != original.envelope || current.kind != original.kind {
                    return Err(KernelError::Operation(
                        "Original file journal changed during inspection".into(),
                    ));
                }
                if settle {
                    if let Some(receipt) = receipt {
                        s.finish_file_operation_owned(
                            &original.id,
                            &receipt,
                            original.envelope["intent"]["ownerId"].as_str(),
                            Some(&t.root.owning_workspace_id),
                        )?;
                        return Ok(s
                            .file_inspection_row(&t.root, &original.id)?
                            .ok_or_else(|| {
                                KernelError::Storage(
                                    "Original inspected receipt disappeared".into(),
                                )
                            })?
                            .committed());
                    }
                }
                // grant remains the original admitted observer; it never revives
                // the historical writer whose receipt is being reconciled.
                let _ = grant;
                original.pending(
                    &t.root.root_id,
                    reason,
                    if receipt.is_some() {
                        "reconcile"
                    } else {
                        "needs-attention"
                    },
                )
            })
        }))
        .unwrap_or_else(|_| {
            Err(KernelError::Storage(
                "File inspection worker panicked".into(),
            ))
        });
        if retained {
            let work = effect.clone();
            let cleanup = owner.call(move |s| {
                s.file_effects.remove(work.operation());
                s.finish_retained_file_lease(&work.lease_id);
                Ok(())
            });
            if outcome.is_ok() {
                cleanup?;
            }
        }
        outcome
    }
}
fn evidence(row: &Row, states: &[FileState]) -> Result<(Option<Value>, &'static str), KernelError> {
    let observed = &states[0];
    Ok(match row.kind.as_str() {
        "file.apply" => {
            let target: FileState =
                serde_json::from_str(row.envelope["intent"]["targetJson"].as_str().ok_or_else(
                    || KernelError::Storage("Original apply target is missing".into()),
                )?)?;
            if super::text_commit::Journal::of(&row.envelope["intent"]).is_text_write() {
                let before: FileState = serde_json::from_str(row.envelope["intent"]["expectedJson"].as_str().ok_or_else(||KernelError::Storage("Missing original text state".into()))?)?;
                (super::text_commit::evidence(&before,&target,observed)?, "text-content-observed")
            } else if Storage::file_state_matches(observed, &target) {
                (
                    Some(
                        json!({"status":"applied","reconciled":true,"stateJson":serde_json::to_string(observed)?}),
                    ),
                    "target-observed",
                )
            } else if row.envelope["intent"]["__recoveryTool"] == "file_restore"
                && row.envelope["intent"]["expectedJson"].as_str()
                    .map(serde_json::from_str::<FileState>).transpose()?
                    .is_some_and(|before| Storage::file_state_matches(observed, &before)) {
                // The original worker has drained and the selected file is
                // still at its saved before-image. Finish without writing it.
                (
                    Some(json!({"status":"conflict","reconciled":true,"stateJson":serde_json::to_string(observed)?})),
                    "restore-before-image-observed",
                )
            } else {
                (None, "target-not-observed")
            }
        }
        "file.mkdir" => {
            if matches!(observed, FileState::Directory { .. }) {
                (
                    Some(json!({"status":"created","reconciled":true})),
                    "directory-observed",
                )
            } else {
                (None, "directory-not-observed")
            }
        }
        "file.remove" => {
            if matches!(observed, FileState::Missing) {
                (
                    Some(json!({"status":"removed","reconciled":true})),
                    "path-absent",
                )
            } else {
                (None, "path-present-after-interrupted-remove")
            }
        }
        "file.rename" => {
            let before = row
                .envelope
                .get("renameSourceState")
                .cloned()
                .map(serde_json::from_value::<FileState>)
                .transpose()?;
            if let Some(before) = before.as_ref().filter(|before| {
                matches!(observed, FileState::Missing) &&
                    matches!(
                        before,
                        FileState::RegularFile { .. } | FileState::Symlink { .. }
                    ) && Storage::file_state_matches(&states[1], before)
                }) {
                let receipt = if row.envelope["intent"]["expectedRevision"].is_string() {
                    super::file_effects::Task::document_move_receipt(before, true)?
                } else {
                    json!({"status":"renamed","reconciled":true})
                };
                (
                    Some(receipt),
                    "saved-source-state-observed-at-target",
                )
            } else if before.is_some_and(|before| matches!(before, FileState::Directory { .. })) {
                (
                    None,
                    "directory-rename-cannot-be-proven-from-directory-metadata",
                )
            } else {
                (None, "rename-result-not-provable")
            }
        }
        _ => unreachable!("validated original file operation"),
    })
}
#[cfg(test)]
#[test]
fn interrupted_file_restore_settles_only_at_its_target_or_before_image() {
    let before = FileState::Missing;
    let target = FileState::Directory { native: None, mode: None };
    let row = Row {
        id: "restore:file:0".into(), kind: "file.apply".into(), state: "started".into(),
        envelope: json!({"intent":{"__recoveryTool":"file_restore","targetJson":serde_json::to_string(&target).unwrap(),
            "expectedJson":serde_json::to_string(&before).unwrap()}}), created: 0, updated: 0,
    };
    assert_eq!(evidence(&row, &[before]).unwrap().0.unwrap()["status"], "conflict");
    assert_eq!(evidence(&row, &[target]).unwrap().0.unwrap()["status"], "applied");
    assert!(evidence(&row, &[FileState::Unsupported]).unwrap().0.is_none());
}

impl Storage {
    pub(crate) fn prepare_file_inspection(
        &self,
        inspection: Inspection,
        grant: &Grant,
        cancellation: Arc<AtomicBool>,
    ) -> Result<Task, KernelError> {
        require_capability(grant, inspection.method())?;
        let (workspace, root) = inspection.scope();
        let root = self.admitted_file_root(root, grant)?;
        if root.owning_workspace_id != workspace {
            return Err(KernelError::Authorization(
                "File inspection workspace differs from its root".into(),
            ));
        }
        let task = Task {
            inspection,
            root,
            authority: self.file_authorities.retain(grant)?,
            cancellation,
        };
        task.authorize(self)?;
        Ok(task)
    }
    fn file_inspection_row(&self, root: &FileRoot, id: &str) -> Result<Option<Row>, KernelError> {
        let row:Option<(String,String,Option<String>,i64,i64)>=self.conn.query_row(
            "SELECT o.kind,o.state,o.result_json,o.created_at,o.updated_at FROM operations o JOIN operation_owners w ON w.operation_id=o.operation_id WHERE o.operation_id=?1 AND w.workspace_id=?2",
            params![id,root.owning_workspace_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional()?;
        let Some((kind, state, raw, created, updated)) = row else {
            return Ok(None);
        };
        if !kind.starts_with("file.") {
            return Err(KernelError::Operation(
                "operation is not a file-resource operation".into(),
            ));
        }
        let envelope = raw
            .map(|raw| serde_json::from_str::<Value>(&raw))
            .transpose()?
            .ok_or_else(|| KernelError::Storage("Original file operation has no body".into()))?;
        if state == "started" && envelope["intent"]["rootId"] != root.root_id {
            return Err(KernelError::Authorization(
                "file operation belongs to another root".into(),
            ));
        }
        Ok(Some(Row {
            id: id.into(),
            kind,
            state,
            envelope,
            created,
            updated,
        }))
    }
    fn pending_file_inspections(
        &self,
        root: &FileRoot,
        cursor: i64,
        limit: i64,
    ) -> Result<(Vec<Row>, i64, Option<i64>), KernelError> {
        const PENDING: &str = "FROM operations o INDEXED BY operations_pending_files
            JOIN operation_owners w ON w.operation_id=o.operation_id
            WHERE o.state='started' AND w.workspace_id=?1 AND o.kind GLOB 'file.*'
            AND json_extract(o.result_json,'$.intent.rootId')=?2";
        if cursor < 0 {
            return Err(KernelError::Operation("file operation cursor is invalid".into()));
        }
        let total: Option<i64> = if limit >= 0 {
            Some(self.conn.query_row(&format!("SELECT COUNT(*) {PENDING}"),
                params![root.owning_workspace_id, root.root_id], |row| row.get(0))?)
        } else { None };
        if total.is_some_and(|total| cursor > total) {
            return Err(KernelError::Operation("file operation cursor is out of range".into()));
        }
        let mut query = self.conn.prepare_cached(&format!(
            "SELECT o.operation_id,o.kind,o.result_json,o.created_at,o.updated_at {PENDING}
            ORDER BY o.created_at,o.operation_id LIMIT ?3 OFFSET ?4"
        ))?;
        let mut selected = query.query(params![root.owning_workspace_id, root.root_id, limit, cursor])?;
        let mut rows = Vec::new();
        while let Some(row) = selected.next()? {
            let raw: String = row.get(2)?;
            rows.push(Row {
                id: row.get(0)?, kind: row.get(1)?, state: "started".into(),
                envelope: serde_json::from_str(&raw)?, created: row.get(3)?, updated: row.get(4)?,
            });
        }
        let total = total.unwrap_or(rows.len() as i64);
        let end = cursor + rows.len() as i64;
        Ok((rows, total, (end < total).then_some(end)))
    }
}
