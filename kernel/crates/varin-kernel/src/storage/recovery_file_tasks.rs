//! Recovery keeps its original journal and receipts. Filesystem work runs beside
//! the mounted source and returns metadata stages to the same Storage owner.
use super::file_effects::{Control, Local, RestoreBinding, RestoreFileEffect};
use super::file_mutations::TextMutation;
use super::file_resources::FileState;
use super::recovery::{LocalRecoveryOperation, RecoveryFileRegistration};
use super::recovery_points::{restored_file, FileRestoreArgs, RecoveryPointsArgs};
use super::text_formats::RestoredText;
use super::*;
use crate::protocol_generated::{KernelFileRecoveryParams, KernelRecoveryOperationFile, KernelRecoveryReference};
use varin_runtime::catalog::journal::JournalAnchor;

/// A reservation query resolves filesystem aliases on a worker, just like file
/// effects. Resolving a mounted pathname on Storage would wait on its own I/O.
#[derive(Clone)]
pub(crate) struct ConflictTask {
    root: FileRoot,
    grant: Grant,
    authority: Arc<super::authority_store::FileAuthority>,
    paths: Vec<String>,
    except: Option<String>,
    cancellation: Arc<AtomicBool>,
    _native_retention: Option<Arc<super::native_sources::NativeReadRetention>>,
}
impl ConflictTask {
    fn authorize(&self, storage: &Storage) -> Result<(), KernelError> {
        if self.cancellation.load(Ordering::Acquire) { return Err(KernelError::Cancelled); }
        let grant = self.authority.grant()?;
        let root = storage.admitted_file_root(&self.root.root_id, grant)?;
        if root.canonical_root != self.root.canonical_root
            || root.owning_workspace_id != self.root.owning_workspace_id
            || root.execution_workspace_id != self.root.execution_workspace_id {
            return Err(KernelError::Authorization("Original reservation query root changed".into()));
        }
        Ok(())
    }
    fn requested(&self) -> Result<Vec<crate::model::CanonicalFileLeaseResource>, KernelError> {
        self.paths.iter().map(|path| {
            if self.cancellation.load(Ordering::Acquire) { return Err(KernelError::Cancelled); }
            let resolved = super::file_resources::resolve_admitted_resource(&self.root, path, &self.grant, true)?;
            Ok(crate::model::CanonicalFileLeaseResource {
                absolute: super::file_resource_leases::canonical_lease_path(resolved.absolute)?,
                subtree: true,
            })
        }).collect()
    }
    fn run_with(&self, owner: &mut impl Control) -> Result<Value, KernelError> {
        loop {
            let task = self.clone();
            let reservations = owner.call(move |s| {
                task.authorize(s)?;
                s.recovery_file_reservations(&task.root.owning_workspace_id, task.except.as_deref())
            })?;
            let requested = self.requested()?;
            let operations = super::recovery::resolve_reservation_conflicts(&reservations, &requested)?;
            if self.requested()? != requested {
                return Err(KernelError::Authorization("Reservation query path identity changed".into()));
            }
            let task = self.clone();
            let current = owner.call(move |s| {
                task.authorize(s)?;
                Ok(s.recovery_file_reservations(&task.root.owning_workspace_id, task.except.as_deref())? == reservations)
            })?;
            if current { return Ok(json!({"operations":operations})); }
        }
    }
    pub(crate) fn run(&self, mut port: workspace_session::StoragePort) -> Result<Value, KernelError> {
        self.run_with(&mut port)
    }
    pub(super) fn run_local(&self, storage: &mut Storage) -> Result<Value, KernelError> {
        self.run_with(&mut Local(storage))
    }
}
impl Storage {
    pub(crate) fn prepare_recovery_conflicts(&self, params: crate::protocol_generated::KernelRecoveryOperationConflictsParams, grant: &Grant,
        cancellation: Arc<AtomicBool>) -> Result<ConflictTask, KernelError> {
        require_capability(grant, "recovery.operation.conflicts")?;
        Self::require_recovery_workspace(grant, &params.workspace_id)?;
        let root = self.admitted_file_root(&params.root_id, grant)?;
        if root.owning_workspace_id != params.workspace_id {
            return Err(KernelError::Authorization("Reservation query workspace differs from its original root".into()));
        }
        for path in &params.paths {
            let path = super::file_resources::resource_path(&root, path, grant, true)?;
            if !path_allowed(grant, &path) { return Err(KernelError::Authorization("Reservation query is outside grant scope".into())); }
        }
        Ok(ConflictTask { _native_retention:self.retain_native_reader(&params.root_id)?, root,
            grant:grant.clone(), authority:self.file_authorities.retain(grant)?,
            paths:params.paths, except:params.except_operation_id, cancellation })
    }
}

pub(crate) fn journal_anchor(
    anchor: crate::protocol_generated::RecoveryAnchor,
) -> Result<JournalAnchor, KernelError> {
    Ok(JournalAnchor {
        execution_id: anchor.execution_id,
        thread_id: anchor.thread_id,
        branch_id: anchor.branch_id,
        run_id: anchor.run_id,
        entry_id: anchor.entry_id,
        epoch: u64::try_from(anchor.epoch)
            .map_err(|_| KernelError::Protocol("Recovery journal epoch must be nonnegative".into()))?,
    })
}

#[derive(Clone)]
pub(crate) struct NamedPoint {
    pub operation: String,
    pub source_run: String,
    pub name: String,
}

impl NamedPoint {
    pub(crate) fn from_params(params: &KernelFileRecoveryParams) -> Result<Self, KernelError> {
        Ok(Self {
            operation: params.operation_id.clone()
                .ok_or_else(|| KernelError::Operation("Point operation is required".into()))?,
            source_run: params.source_run_id.clone()
                .ok_or_else(|| KernelError::Operation("Point source is required".into()))?,
            name: params.arguments.get("name").and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
                .ok_or_else(|| KernelError::Operation("Point name is required".into()))?.to_owned(),
        })
    }
}

pub(super) enum RestorePlan {
    Ready(Value),
    Existing(Value),
    Targets(BTreeMap<String, (Value, Value, Option<Value>)>),
}

struct RestoreFile {
    target: FileState,
    safety: FileState,
    text: Option<Arc<RestoredText>>,
}

enum RestoreInspection<'a> {
    Observe,
    SettleReceipt,
    Resume {
        leases: &'a mut Vec<String>, dispatched: &'a mut bool,
        blocked: Option<&'a BTreeMap<String, String>>,
    },
}

fn restore_lease(operation: &str, path: &str) -> String {
    format!("restore:{operation}:{}", hex::encode(Sha256::digest(path.as_bytes())))
}
#[derive(Clone)]
pub(crate) enum Action {
    Points(RecoveryPointsArgs),
    Restore {
        operation: String,
        args: FileRestoreArgs,
    },
    Reconcile {
        operation: String,
    },
    RestoreReceipt {
        operation: String,
        args: FileRestoreArgs,
    },
    TextReceipt {
        operation: String,
        mutation: TextMutation,
        executor: String,
    },
    CreatePoint(NamedPoint),
}
impl Action {
    fn method(&self) -> &'static str {
        match self {
            Self::Points(_) | Self::Reconcile { .. } => "recovery.points",
            Self::Restore { .. } => "recovery.files.restore",
            Self::RestoreReceipt { .. } | Self::TextReceipt { .. } => "file.operation.reconcile",
            Self::CreatePoint(_) => "recovery.point.create",
        }
    }
    fn reservation(&self) -> Option<&str> {
        match self {
            Self::Restore { operation, .. } => Some(operation),
            Self::CreatePoint(point) => Some(&point.operation),
            _ => None,
        }
    }
}
#[derive(Clone)]
pub(crate) struct Task {
    workspace: String,
    root: FileRoot,
    thread: String,
    action: Arc<Action>,
    grant: Grant,
    authority: Arc<super::authority_store::FileAuthority>,
    anchor: Option<JournalAnchor>,
    mode: varin_runtime::SourceMode,
    pub cancellation: Arc<AtomicBool>,
    live_root: Option<varin_runtime::catalog::launches::LiveRoot>,
}
impl Task {
    pub(crate) fn with_live_root(
        mut self,
        root: Option<varin_runtime::catalog::launches::LiveRoot>,
    ) -> Self {
        self.live_root = root;
        self
    }
    fn control<T: Send + 'static>(
        &self,
        owner: &mut impl Control,
        work: impl FnOnce(&Task, &mut Storage) -> Result<T, KernelError> + Send + 'static,
    ) -> Result<T, KernelError> {
        let task = self.clone();
        owner.call(move |s| work(&task, s))
    }
    fn authorize(&self, s: &Storage) -> Result<Grant, KernelError> {
        if self.cancellation.load(Ordering::Acquire) {
            return Err(KernelError::Cancelled);
        }
        let grant = self.authority.grant()?;
        let root = s.admitted_file_root(&self.root.root_id, grant)?;
        if root.canonical_root != self.root.canonical_root
            || root.owning_workspace_id != self.workspace
            || root.execution_workspace_id != self.root.execution_workspace_id
        {
            return Err(KernelError::Authorization(
                "Original recovery source changed".into(),
            ));
        }
        if let Some(live) = &self.live_root {
            s.validate_recorded_live_root(live, grant, &grant.host_id)?;
        }
        Ok(grant.clone())
    }
    pub(crate) fn run(
        &self,
        mut port: workspace_session::StoragePort,
    ) -> Result<Value, crate::tools::ResourceFailure> {
        let mut dispatched = false;
        self.run_with(&mut port, &mut dispatched)
            .map_err(|error| crate::tools::ResourceFailure { error, dispatched })
    }
    pub(crate) fn run_wire(
        &self,
        mut port: workspace_session::StoragePort,
    ) -> Result<Value, KernelError> {
        self.run_with(&mut port, &mut false)
    }
    pub(crate) fn run_local(
        &self,
        storage: &mut Storage,
        dispatched: &mut bool,
    ) -> Result<Value, KernelError> {
        self.run_with(&mut Local(storage), dispatched)
    }
    fn lease(&self, owner: &mut impl Control, path: &str, id: &str) -> Result<bool, KernelError> {
        let (path, id) = (path.to_owned(), id.to_owned());
        let task = self.control(owner, move |t, s| {
            s.prepare_file_lease_task(
                super::file_lease_tasks::LeaseAction::Acquire,
                crate::protocol_generated::KernelFileLeaseAcquireParams {
                    workspace_id: t.workspace.clone(), root_id: t.root.root_id.clone(), lease_id: id,
                    resources: vec![crate::protocol_generated::KernelFileLeaseResource {
                        path, scope: "exact".into(),
                    }],
                },
                &t.authorize(s)?,
                t.cancellation.clone(),
            )
        })?;
        let resolved = task.run();
        let value = self.control(owner, move |t, s| {
            let grant = t.authorize(s)?;
            s.finish_file_lease_task("recovery", &task, resolved, &grant)?
                .ok_or_else(|| KernelError::Storage("Recovery acquire unexpectedly queued".into()))
        })?;
        Ok(value["status"] == "acquired")
    }
    fn release_lease(&self, owner: &mut impl Control, id: String) -> Result<(), KernelError> {
        self.control(owner, move |t, s| {
            s.release_file_lease(
                crate::protocol_generated::KernelFileLeaseReleaseParams {
                    workspace_id: t.workspace.clone(), root_id: t.root.root_id.clone(), lease_id: id,
                },
                &t.grant,
            )
            .map(|_| ())
        })
    }
    fn capture(
        &self,
        owner: &mut impl Control,
        path: &str,
        lease: &str,
    ) -> Result<Value, KernelError> {
        let (path, id) = (path.to_owned(), lease.to_owned());
        let prepared = self.control(owner, move |t, s| s.prepare_capture_resolution("file.capture",
            &json!({"workspaceId":t.workspace,"operationId":format!("capture:{id}"),"rootId":t.root.root_id,
                "path":path,"leaseId":id,"store":true}), &t.authorize(s)?, t.cancellation.clone()))?;
        let resolved = prepared.resolve()?;
        let task = self.control(owner, move |t, s| {
            t.authorize(s)?;
            s.finish_capture_resolution(prepared, resolved)
        })?;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let hashed = task.hash_sources()?;
            let (task, hashed) = self.control(owner, move |t, s| {
                let mut task = task;
                s.retain_capture_objects(&mut task, &hashed, &t.authorize(s)?)?;
                Ok((task, hashed))
            })?;
            let batch = task.finish_sources(hashed)?;
            self.control(owner, move |t, s| {
                s.publish_capture(&task, batch, &t.authorize(s)?)
            })
        }))
        .unwrap_or_else(|_| {
            Err(KernelError::Storage(
                "Recovery capture worker panicked".into(),
            ))
        });
        let id = lease.to_owned();
        let release = self.control(owner, move |_, s| {
            s.finish_retained_file_lease(&id);
            Ok(())
        });
        if result.is_ok() {
            release?;
        }
        result
    }
    fn inspect(&self, owner: &mut impl Control, operation: String) -> Result<Value, KernelError> {
        let task =
            self.control(owner, move |t, s| {
                let inspection = super::file_inspections::Inspection::Reconcile(
                    crate::protocol_generated::KernelFileOperationReconcileParams {
                        workspace_id: t.workspace.clone(), root_id: t.root.root_id.clone(), operation_id: operation,
                    },
                );
                s.prepare_file_inspection(inspection, &t.authorize(s)?, t.cancellation.clone())
            })?;
        task.run_with(owner)
    }
    fn reconcile(
        &self,
        owner: &mut impl Control,
        operation: &str,
        inspection: RestoreInspection<'_>,
    ) -> Result<Value, KernelError> {
        let id = operation.to_owned();
        let (row, active) = self.control(owner, move |t, s| {
            t.authorize(s)?;
            Ok((
                s.recovery_operation_get(&t.workspace, &id, &t.grant)?,
                s.active_recoveries.contains(&id),
            ))
        })?;
        if active && row.is_null() {
            return Ok(
                json!({"operationId":operation,"status":"pending","reason":"original-recovery-worker-running","appliedPaths":[],"conflictPaths":[],"files":[]}),
            );
        }
        if row.is_null() {
            return Ok(
                json!({"operationId":operation,"status":"failed","appliedPaths":[],"conflictPaths":[],"files":[]}),
            );
        }
        if row["kind"] != "file-restore"
            || row["threadId"] != self.thread
            || row["data"]["rootId"] != self.root.root_id
        {
            return Err(KernelError::Authorization("Restore source changed".into()));
        }
        if row["state"] == "complete" {
            return Ok(row["result"].clone());
        }
        if active {
            return Ok(
                json!({"operationId":operation,"status":"pending","reason":"original-recovery-worker-running",
            "appliedPaths":[],"conflictPaths":[],"files":row["data"]["files"]}),
            );
        }
        self.reconcile_restore_files(owner, operation, row, inspection)
    }

    fn reconcile_restore_files(
        &self, owner: &mut impl Control, operation: &str, row: Value, mut inspection: RestoreInspection<'_>,
    ) -> Result<Value, KernelError> {
        let mut results = row["data"]["files"].as_array().cloned().unwrap_or_default();
        let mut resumable = false;
        let previous = row["result"]["files"].as_array().into_iter().flatten()
            .filter_map(|file| Some((file["path"].as_str()?, file)))
            .collect::<BTreeMap<_, _>>();
        for (index, file) in row["files"].as_array().into_iter().flatten().enumerate() {
            let receipt = self.inspect(owner, format!("{operation}:file:{index}"))?;
            if receipt["status"] == "missing" {
                if let Some(prior) = file["path"].as_str().and_then(|path| previous.get(path))
                    .filter(|prior| prior["status"] != "pending")
                {
                    results.push((*prior).clone());
                    continue;
                }
                let result = match &mut inspection {
                    RestoreInspection::Observe => restored_file(file, "pending")?,
                    RestoreInspection::SettleReceipt => restored_file(file, "interrupted")?,
                    RestoreInspection::Resume { leases, dispatched, blocked } => self.resume_unstarted_file(
                        owner, operation, index, file, &row["data"], leases, dispatched, *blocked,
                    )?,
                };
                if result["status"] == "pending" { resumable = true; }
                results.push(result);
            } else {
                results.push(restored_file(file, if receipt["status"] == "pending" {
                    "pending"
                } else {
                    receipt["result"]["status"].as_str().unwrap_or("interrupted")
                })?);
            }
        }
        let id = operation.to_owned();
        self.control(owner, move |t, s| {
            s.finish_file_restore(&t.workspace, &id, results, resumable, &t.grant)
        })
    }

    fn resume_unstarted_file(
        &self, owner: &mut impl Control, operation: &str, index: usize, file: &Value, data: &Value,
        leases: &mut Vec<String>, dispatched: &mut bool, blocked: Option<&BTreeMap<String, String>>,
    ) -> Result<Value, KernelError> {
        let path = file["path"].as_str().ok_or_else(|| KernelError::Storage("Recovery plan omitted its path".into()))?;
        if let Some(message) = blocked.and_then(|paths| paths.get(path)) {
            let mut result = restored_file(file, "pending")?;
            result["message"] = json!(message);
            return Ok(result);
        }
        let lease = restore_lease(operation, path);
        if !self.lease(owner, path, &lease)? {
            let mut result = restored_file(file, "pending")?;
            result["reason"] = json!("busy");
            return Ok(result);
        }
        leases.push(lease);
        let state = |field| -> Result<Value, KernelError> {
            let raw = file[field].as_str().ok_or_else(|| KernelError::Storage(format!("Recovery plan omitted {field}")))?;
            Ok(serde_json::from_str(raw)?)
        };
        let safety = state("safetyJson")?;
        let target = state("targetJson")?;
        let planned_format = data["textFormats"][path].clone();
        let (before, after, source_path) = (safety.clone(), target.clone(), path.to_owned());
        let (format_matches, text) = self.control(owner, move |t, s| {
            let metadata = s.restore_text_metadata(&t.authorize(s)?, &t.root.root_id, &source_path,
                &before, &after, planned_format.get("target"), t.mode)?;
            let planned_safety = planned_format.get("safety").cloned().map(serde_json::from_value).transpose()?;
            Ok((metadata.safety == planned_safety, metadata.intent))
        })?;
        if !format_matches {
            let mut result = restored_file(file, "conflict")?;
            result["reason"] = json!("text-format-changed");
            return Ok(result);
        }
        let effect = RestoreFile {
            target: serde_json::from_value(target)?,
            safety: serde_json::from_value(safety)?,
            text: text.map(Arc::new),
        };
        let mut result = self.apply_restore_file(owner, operation, index, file, effect,
            data.get("journal").filter(|journal| !journal.is_null()).cloned(), dispatched)?;
        if result["status"] == "busy" {
            result["status"] = json!("pending");
            result["reason"] = json!("busy");
        }
        Ok(result)
    }

    fn apply_restore_file(
        &self, owner: &mut impl Control, operation: &str, index: usize, file: &Value, effect: RestoreFile,
        journal: Option<Value>, dispatched: &mut bool,
    ) -> Result<Value, KernelError> {
        let path = file["path"].as_str().ok_or_else(|| KernelError::Storage("Recovery plan omitted its path".into()))?;
        let id = format!("{operation}:file:{index}");
        let input = RestoreFileEffect {
            operation: id.clone(), path: path.to_owned(), lease: restore_lease(operation, path),
            target: effect.target, expected: effect.safety, record: format!("operation-file:{operation}:{path}"),
            binding: RestoreBinding { turn: journal, text: effect.text },
        };
        let effect = self.control(owner, move |t, s| {
            s.prepare_restore_file_effect(&t.root, &t.authorize(s)?, input, t.cancellation.clone())
        });
        let receipt = effect.and_then(|effect| {
            *dispatched = true;
            effect.run_control(owner)
        });
        match receipt {
            Ok(receipt) => restored_file(file, receipt["status"].as_str().unwrap_or("unknown")),
            Err(error) => {
                let prior = self.control(owner, move |_, s| s.operation_get(&json!({"operationId":id})))?;
                let status = if prior["state"] == "committed" {
                    prior["result"]["status"].as_str().unwrap_or("failed")
                } else if prior["state"] == "started" {
                    "pending"
                } else if matches!(error, KernelError::ActiveProcessWriter(..)) {
                    "busy"
                } else if matches!(error, KernelError::Cancelled) {
                    "cancelled"
                } else {
                    "failed"
                };
                let mut result = restored_file(file, status)?;
                result["message"] = json!(error.to_string());
                Ok(result)
            }
        }
    }
    fn restore(
        &self,
        owner: &mut impl Control,
        operation: &str,
        args: &FileRestoreArgs,
        leases: &mut Vec<String>,
        owners: &mut Vec<String>,
        dispatched: &mut bool,
    ) -> Result<Value, KernelError> {
        let (id, arguments) = (operation.to_owned(), args.clone());
        let plan = self.control(owner, move |t, s| {
            s.prepare_restore_metadata(
                &t.workspace,
                &t.root.root_id,
                &t.thread,
                &id,
                &arguments,
                t.anchor.as_ref(),
                &t.authorize(s)?,
            )
        })?;
        let targets = match plan {
            RestorePlan::Ready(value) => return Ok(value),
            RestorePlan::Existing(row) => return self.reconcile_restore_files(
                owner, operation, row, RestoreInspection::Resume { leases, dispatched, blocked: args.blocked_paths.as_ref() },
            ),
            RestorePlan::Targets(targets) => targets,
        };
        let mut files = Vec::new();
        let mut results = args.paths.iter().flatten().filter(|p| !targets.contains_key(*p))
            .map(|path| json!({"path":path,"status":"unavailable","message":"This path has no recorded state at the selected point."})).collect::<Vec<_>>();
        for (path, (expected, target, target_format)) in targets {
            self.control(owner, |t, s| t.authorize(s).map(|_| ()))?;
            if target.is_null() || target["kind"] == "unsupported" {
                results.push(json!({"path":path,"status":"unavailable"}));
                continue;
            }
            if let Some(message) = args.blocked_paths.as_ref().and_then(|p| p.get(&path)) {
                results.push(json!({"path":path,"status":"busy","message":message}));
                continue;
            }
            let lease = restore_lease(operation, &path);
            if !self.lease(owner, &path, &lease)? {
                results.push(json!({"path":path,"status":"busy"}));
                continue;
            }
            leases.push(lease.clone());
            // One stable stored observation provides both the comparison and the
            // exact undo image; the later effect still compares it conditionally.
            let safety = self.capture(owner, &path, &lease)?;
            if let Some(id) = safety["ownerId"].as_str() {
                owners.push(id.into());
            }
            let state: Value =
                serde_json::from_str(safety["stateJson"].as_str().ok_or_else(|| {
                    KernelError::Storage("Recovery capture omitted state".into())
                })?)?;
            let (observed,desired,format,path_key)=(state.clone(),target.clone(),target_format.clone(),path.clone());
            let text_metadata=self.control(owner,move |t,s|s.restore_text_metadata(&t.authorize(s)?,&t.root.root_id,&path_key,&observed,&desired,format.as_ref(),t.mode))?;
            if state == target && !text_metadata.changed {
                results.push(json!({"path":path,"status":"unchanged"}));
                continue;
            }
            if state != expected
                && !args
                    .overwrite_paths
                    .as_ref()
                    .is_some_and(|p| p.contains(&path))
            {
                results.push(json!({"path":path,"status":"conflict"}));
                continue;
            }
            let mut references = Vec::new();
            let mut receipt_refs = Vec::new();
            for (slot, value) in [
                ("expected", &state),
                ("target", &target),
                ("safety", &state),
            ] {
                if let Some(hash) = value["objectHash"].as_str() {
                    let mut receipt_reference = json!({"slot":slot,"objectHash":hash});
                    if slot != "target" {
                        receipt_reference["ownerId"] = safety["ownerId"].clone();
                    }
                    references.push(KernelRecoveryReference {
                        slot: slot.into(), object_hash: hash.into(), owner_id: receipt_reference["ownerId"].as_str().map(str::to_owned),
                    });
                    receipt_refs.push(receipt_reference);
                }
            }
            let observed = state.to_string();
            let desired = target.to_string();
            let depth = path.split('/').count() as i64;
            let order = match target["kind"].as_str() {
                Some("missing") => (0, -depth),
                Some("directory") => (1, depth),
                _ => (2, depth),
            };
            let text_record = text_metadata.legacy_record();
            let effect = RestoreFile {
                target: serde_json::from_value(target)?,
                safety: serde_json::from_value(state)?,
                text: text_metadata.intent.map(Arc::new),
            };
            files.push((order, RecoveryFileRegistration {
                receipt: json!({"path":path,"expectedJson":observed,"targetJson":desired,
                    "safetyJson":observed,"references":receipt_refs,"textMetadata":text_record}),
                file: KernelRecoveryOperationFile {
                    path, expected_json: Some(observed.clone()), target_json: Some(desired),
                    safety_json: Some(observed), phase: None, references: Some(references),
                },
            }, effect));
        }
        files.sort_unstable_by(|(left_order, left, _), (right_order, right, _)| {
            left_order.cmp(right_order).then_with(|| left.file.path.cmp(&right.file.path))
        });
        let (registrations, effects): (Vec<_>, Vec<_>) = files.into_iter().map(|(_, registration, effect)| (registration, effect)).unzip();
        let registrations = Arc::new(registrations);
        let (id, arguments, initial, selected) = (
            operation.to_owned(),
            args.clone(),
            results.clone(),
            registrations.clone(),
        );
        let journal = self.control(owner, move |t, s| {
            let grant = t.authorize(s)?;
            let journal = if selected.is_empty() {None} else {Some(s.restore_journal(&t.workspace,&t.root.root_id,
                &t.thread,&id,t.anchor.as_ref(),t.mode,&grant)?)};
            let formats: serde_json::Map<String,Value> = selected.iter()
                .map(|file| (file.file.path.clone(), file.receipt["textMetadata"].clone())).collect();
            s.create_local_recovery_operation(LocalRecoveryOperation {
                workspace: &t.workspace, operation: &id, thread: &t.thread, kind: "file-restore", state: "applying",
                data: json!({"rootId":t.root.root_id,"runId":grant.run_id,
                    "pointRunId":t.anchor.as_ref().map(|a|&a.run_id),"epoch":grant.kernel_epoch,"arguments":arguments,
                    "files":initial,"journal":journal,"textFormats":formats}), files: &selected,
            }, &grant)?;
            Ok(journal)
        })?;
        for (index, (registration, effect)) in registrations.iter().zip(effects).enumerate() {
            results.push(self.apply_restore_file(
                owner, operation, index, &registration.receipt, effect, journal.clone(), dispatched,
            )?);
        }
        let id = operation.to_owned();
        self.control(owner, move |t, s| {
            s.finish_file_restore(&t.workspace, &id, results, false, &t.grant)
        })
    }
    fn create_point(
        &self,
        owner: &mut impl Control,
        point: &NamedPoint,
        leases: &mut Vec<String>,
        owners: &mut Vec<String>,
    ) -> Result<Value, KernelError> {
        let request = point.clone();
        let paths = self.control(owner, move |t, s| {
            s.prepare_named_point_metadata(&t.workspace, &t.root.root_id, &t.thread, &request, &t.authorize(s)?)
        })?;
        let files = if let Some(paths) = paths {
            let mut files = Vec::new();
            for path in paths {
                let id = format!(
                    "point:{}:{}",
                    point.operation,
                    hex::encode(Sha256::digest(path.as_bytes()))
                );
                if !self.lease(owner, &path, &id)? {
                    return Err(KernelError::Operation(format!(
                        "Recovery point path is busy: {path}"
                    )));
                }
                leases.push(id.clone());
                let captured = self.capture(owner, &path, &id)?;
                if let Some(id) = captured["ownerId"].as_str() {
                    owners.push(id.into());
                }
                self.release_lease(owner, id.clone())?;
                leases.retain(|lease| lease != &id);
                let state: Value =
                    serde_json::from_str(captured["stateJson"].as_str().ok_or_else(|| {
                        KernelError::Storage("Point capture omitted state".into())
                    })?)?;
                let hash = state["objectHash"].as_str();
                let refs = hash.map(|hash| vec![json!({"slot":"target","objectHash":hash,"ownerId":captured["ownerId"]})]).unwrap_or_default();
                let (path_key,observed)=(path.clone(),state.clone());
                let format=self.control(owner,move |t,s|s.restore_text_metadata(&t.authorize(s)?,&t.root.root_id,&path_key,&observed,&observed,None,t.mode))?;
                let target_json = state.to_string();
                let mut receipt = json!({"path":path,"targetJson":target_json,"references":refs});
                if let Some(format) = format.safety { receipt["textFormat"] = json!(format); }
                files.push(RecoveryFileRegistration {
                    file: KernelRecoveryOperationFile {
                        path, target_json: Some(target_json), expected_json: None, safety_json: None, phase: None,
                        references: Some(hash.map(|hash| vec![KernelRecoveryReference {
                            slot: "target".into(), object_hash: hash.into(), owner_id: captured["ownerId"].as_str().map(str::to_owned),
                        }]).unwrap_or_default()),
                    },
                    receipt,
                });
            }
            Some(files)
        } else {
            None
        };
        let point = point.clone();
        self.control(owner, move |t, s| {
            s.commit_named_point_metadata(&t.workspace, &t.root.root_id, &t.thread, &point, files, &t.authorize(s)?)
        })
    }
    fn run_with(
        &self,
        owner: &mut impl Control,
        dispatched: &mut bool,
    ) -> Result<Value, KernelError> {
        let mut reserved = false;
        let mut leases = Vec::new();
        let mut owners = Vec::new();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.control(owner, |t, s| {
                t.authorize(s)?;
                if let Some(id) = t.action.reservation() {
                    if !s.active_recoveries.insert(id.into()) {
                        return Err(KernelError::Operation(
                            "Original recovery executor is still running".into(),
                        ));
                    }
                }
                Ok(())
            })?;
            reserved = self.action.reservation().is_some();
            match &*self.action {
                Action::Restore { operation, args } => {
                    self.restore(owner, operation, args, &mut leases, &mut owners, dispatched)
                }
                Action::Reconcile { operation } => self.reconcile(owner, operation, RestoreInspection::Observe),
                Action::Points(args) => {
                    if let Some(operation) = &args.operation {
                        self.reconcile(owner, operation, RestoreInspection::Observe)
                    } else {
                        let args = args.clone();
                        self.control(owner, move |t, s| {
                            s.file_recovery_points(
                                &t.workspace,
                                &t.root.root_id,
                                &t.thread,
                                &args,
                                t.anchor.as_ref(),
                                &t.authorize(s)?,
                            )
                        })
                    }
                }
                Action::CreatePoint(point) => {
                    self.create_point(owner, point, &mut leases, &mut owners)
                }
                Action::RestoreReceipt { operation, args } => {
                    let (id, a) = (operation.clone(), args.clone());
                    self.control(owner, move |t, s| {
                        s.file_restore_receipt_metadata(
                            &t.workspace,
                            &t.root.root_id,
                            &t.thread,
                            &id,
                            &a,
                            &t.authorize(s)?,
                            None,
                        )
                    })?;
                    let result = self.reconcile(owner, operation, RestoreInspection::SettleReceipt)?;
                    let (id, a) = (operation.clone(), args.clone());
                    self.control(owner, move |t, s| {
                        Ok(serde_json::to_value(s.file_restore_receipt_metadata(
                            &t.workspace,
                            &t.root.root_id,
                            &t.thread,
                            &id,
                            &a,
                            &t.authorize(s)?,
                            Some(result),
                        )?)?)
                    })
                }
                Action::TextReceipt {
                    operation,
                    mutation,
                    executor,
                } => {
                    let (id, m, e) = (operation.clone(), mutation.clone(), executor.clone());
                    let ready = self.control(owner, move |t, s| {
                        s.reconcile_text_mutation(
                            &t.workspace,
                            &t.root.root_id,
                            &id,
                            &m,
                            &t.authorize(s)?,
                            &e,
                        )
                    })?;
                    if ready.is_some() {
                        return Ok(serde_json::to_value(ready)?);
                    }
                    let id = operation.clone();
                    let inspectable = self.control(owner, move |_, s| {
                        let row = s.operation_get(&json!({"operationId":id}))?;
                        Ok(row["state"] == "started"
                            && super::text_commit::Journal::of(&row["result"]["intent"]).hash().is_string())
                    })?;
                    if !inspectable {
                        return Ok(Value::Null);
                    }
                    self.inspect(owner, operation.clone())?;
                    let (id, m, e) = (operation.clone(), mutation.clone(), executor.clone());
                    self.control(owner, move |t, s| {
                        Ok(serde_json::to_value(s.reconcile_text_mutation(
                            &t.workspace,
                            &t.root.root_id,
                            &id,
                            &m,
                            &t.authorize(s)?,
                            &e,
                        )?)?)
                    })
                }
            }
        }))
        .unwrap_or_else(|_| {
            Err(KernelError::Storage(
                "Recovery worker panicked; inspect its original operation".into(),
            ))
        });
        let cleanup = self.control(owner, move |t, s| {
            if reserved {
                if let Some(id) = t.action.reservation() {
                    s.active_recoveries.remove(id);
                }
            }
            for id in leases {
                let _ = s.file_lease_release(
                    &json!({"workspaceId":t.workspace,"rootId":t.root.root_id,"leaseId":id}),
                    &t.grant,
                );
            }
            for id in owners {
                let _ = s.release_object_owner(
                    &json!({"ownerId":id}),
                    Some(&t.workspace),
                    &t.grant.grant_id,
                );
            }
            Ok(())
        });
        if result.is_ok() {
            cleanup?;
        }
        result
    }
}
impl Storage {
    pub(crate) fn prepare_recovery_file_task(
        &self,
        workspace: &str,
        root: &str,
        thread: &str,
        mut action: Action,
        anchor: Option<&JournalAnchor>,
        mode: varin_runtime::SourceMode,
        grant: &Grant,
        cancellation: Arc<AtomicBool>,
    ) -> Result<Task, KernelError> {
        if anchor.is_some_and(|a| a.thread_id != thread) {
            return Err(KernelError::Authorization(
                "Recovery journal belongs to a different conversation".into(),
            ));
        }
        require_capability(grant, action.method())?;
        Self::require_recovery_file_scope(grant, workspace, thread)?;
        let admitted=self.admitted_file_root(root, grant)?;
        if let Action::Points(args)=&mut action {
            if let Some(paths)=&mut args.paths {
                for path in paths { *path=super::file_resources::resource_path(&admitted,path,grant,true)?; }
            }
        }
        if let Action::Restore{args,..}|Action::RestoreReceipt{args,..}=&mut action {
            for paths in [&mut args.paths,&mut args.overwrite_paths].into_iter().flatten() {
                for path in paths { *path=super::file_resources::resource_path(&admitted,path,grant,true)?; }
            }
            if let Some(blocked)=args.blocked_paths.take() {
                args.blocked_paths=Some(blocked.into_iter().map(|(path,reason)| {
                    Ok((super::file_resources::resource_path(&admitted,&path,grant,true)?,reason))
                }).collect::<Result<_,KernelError>>()?);
            }
        }
        let task = Task {
            workspace: workspace.into(),
            root: admitted,
            thread: thread.into(),
            action: Arc::new(action),
            anchor: anchor.cloned(),
            mode,
            grant: grant.clone(),
            authority: self.file_authorities.retain(grant)?,
            cancellation,
            live_root: None,
        };
        task.authorize(self)?;
        Ok(task)
    }
}
