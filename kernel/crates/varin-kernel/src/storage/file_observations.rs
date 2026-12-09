//! A bounded durable read acceptance in the original operation journal. There is no
//! condition/cursor/occurrence database here and no reusable observation credential.
use super::capture_resources::CaptureTask;
use super::*;
use crate::model::GrantState;
use crate::tools::ToolBinding;
use serde::{Deserialize, Serialize};
use varin_runtime::catalog::followups::{FileObservationRequest, FileState, FollowupActor};
use varin_runtime::catalog::launches::LiveRoot;

const KIND: &str = "file.observation.accept";
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "scope",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Hint {
    Root {
        root_id: String,
        canonical_root: String,
    },
    Receipt {
        receipt_id: String,
        revoked: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Target {
    pub receipt_id: String,
    pub followup_id: String,
    pub source_index: usize,
    pub source_run_id: String,
    pub thread_id: String,
    pub source: varin_runtime::catalog::launches::SourceSelection,
    pub physical_root: Option<LiveRoot>,
    pub path: String,
    pub immutable: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    identity: Value,
    target: Target,
    original_grant_id: String,
    pin_id: Option<String>,
    fixed_root: Option<String>,
    released: bool,
    initial_observation: Option<varin_runtime::catalog::followups::PreparedFileObservation>,
}
pub(crate) struct ActiveRead {
    receipt_id: String,
    grant_id: String,
    cancel: Arc<AtomicBool>,
    lease_id: Option<String>,
}
pub(crate) struct ReadTask {
    id: String,
    request: FileObservationRequest,
    epoch: String,
    host_generation: String,
    capture: Option<CaptureTask>,
    fixed: Option<FileState>,
    storage_idle: bool,
    native:Option<NativeRead>,
}
struct NativeRead{root:FileRoot,grant:Grant,storage_root:PathBuf,cancel:Arc<AtomicBool>,port:workspace_session::StoragePort,_retention:Option<Arc<super::native_sources::NativeReadRetention>>}
pub(crate) struct Snapshot {
    pub state: FileState,
    pub storage_idle: bool,
}
impl ReadTask {
    pub(crate) fn run(&self) -> Result<FileState, KernelError> {
        if let Some(native)=&self.native{
            let resource=super::file_resources::resolve_admitted_resource(&native.root,&self.request.path,&native.grant,false)?;
            let canonical=super::file_resource_leases::canonical_lease_path(resource.absolute)?;
            let (id,request,root,grant,storage_root,cancel)=(self.id.clone(),self.request.clone(),native.root.clone(),native.grant.clone(),native.storage_root.clone(),native.cancel.clone());
            let capture=native.port.call(move|s|{
                let receipt=s.observation_receipt(&request)?;let actual=s.observation_grant(&receipt,&grant.host_id)?;
                let current=s.observation_root(&request.source,&request.source_run_id,&grant.host_id)?.ok_or_else(||denied("Native observation source is missing"))?;
                if current.root_id!=root.root_id||current.canonical_root!=root.canonical_root||actual.grant_id!=grant.grant_id{return Err(denied("Native observation owner changed during path resolution"));}
                let resources=vec![FileLeaseResource{path:request.path.clone(),subtree:false}];
                let canonical_resources=vec![crate::model::CanonicalFileLeaseResource{absolute:canonical,subtree:false}];
                s.assert_file_observation_resources(&canonical_resources)?;
                let lease=FileLease{lease_id:format!("file-observation-read:{id}"),root_id:root.root_id.clone(),workspace_id:request.source.workspace_id.clone(),grant_id:grant.grant_id.clone(),resources,canonical_resources};
                let active=s.observation_reads.get_mut(&id).ok_or_else(||denied("Original observation read ended"))?;
                if active.cancel.load(Ordering::Acquire){return Err(KernelError::Cancelled);}
                active.lease_id=Some(lease.lease_id.clone());
                s.retained_file_leases.insert(lease.lease_id.clone(),super::file_resource_leases::RetainedFileLease{release_requested:false});
                s.file_leases.insert(lease.lease_id.clone(),lease.clone());
                Ok(CaptureTask::observation(root,grant,request.path,lease,storage_root,cancel))
            })?;
            capture.run()?.single_state()
        }else if let Some(capture) = &self.capture {
            capture.run()?.single_state()
        } else {
            self.fixed
                .clone()
                .ok_or_else(|| KernelError::Storage("file state missing".into()))
        }
    }
}
fn denied(message: &str) -> KernelError {
    KernelError::Authorization(message.into())
}
impl Storage {
    pub(super) fn observation_process_idle(&mut self, target: &Path) -> Result<bool, KernelError> {
        Ok(self.active_process_writer(target)?.is_none())
    }
    pub(super) fn active_process_writer(&mut self, target: &Path) -> Result<Option<String>, KernelError> {
        self.ensure_recovered_process_receipt_wake();
        let rows = {
            let mut query = self
                .conn
                .prepare("SELECT process_id,status_json FROM process_records")?;
            let rows = query
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for (id, raw) in rows {
            let record: Value = serde_json::from_str(&raw)?;
            if record["writerActive"] == false {
                continue;
            }
            let root = record["sourceRoot"]
                .as_str()
                .or(record["cwd"].as_str())
                .ok_or_else(|| KernelError::Storage("process writer scope missing".into()))?;
            let path = Path::new(root);
            if !target.starts_with(path) && !path.starts_with(target) {
                continue;
            }
            let record = self
                .refresh_process_writer_record(&id)?
                .ok_or_else(|| KernelError::Storage("process writer record disappeared".into()))?;
            if record["writerActive"] == false {
                continue;
            }
            if !self.processes.is_live(&id) {
                if let Some(error) = &self.process_receipt_wake_failure {
                    return Err(KernelError::Operation(format!(
                        "process receipt notification unavailable: {error}"
                    )));
                }
            }
            let kind = if record["mode"] == "pty" { "Terminal" } else { "Process" };
            let cwd = record["cwd"].as_str().unwrap_or(root);
            return Ok(Some(format!("{kind} {id} in {cwd}")));
        }
        Ok(None)
    }
    pub(super) fn is_file_observation_read_lease(&self, id: &str) -> bool {
        self.observation_reads
            .values()
            .any(|read| read.lease_id.as_deref() == Some(id))
    }
    pub(crate) fn file_observation_reads_active(&self) -> bool {
        !self.observation_reads.is_empty()
    }
    pub(crate) fn cancel_file_observation_reads(&self) {
        for r in self.observation_reads.values() {
            r.cancel.store(true, Ordering::Release);
        }
    }
    pub(crate) fn observe_file_writer_stopped(&mut self, id: &str) -> Result<(), KernelError> {
        if let Some(record) = self.refresh_process_writer_record(id)? {
            if record["writerActive"] == false {
                if let Some(cwd) = record["sourceRoot"].as_str().or(record["cwd"].as_str()) {
                    self.hint_file_path(Path::new(cwd));
                }
            }
        }
        Ok(())
    }
    pub(crate) fn set_file_observation_hints(
        &mut self,
        hint: impl Fn(Hint) + Send + Sync + 'static,
    ) {
        self.observation_hints = Some(Arc::new(hint));
    }
    pub(super) fn hint_file_root(&self, root_id: &str) {
        if let Some(session)=self.file_roots.get(root_id).and_then(|root|root.native.as_ref()).and_then(|native|native.session.upgrade()){session.notify_native_idle();}
        if let (Some(hint), Some(root)) = (&self.observation_hints, self.file_roots.get(root_id)) {
            hint(Hint::Root {
                root_id: root_id.into(),
                canonical_root: root.canonical_root.to_string_lossy().into_owned(),
            });
        }
    }
    pub(super) fn hint_file_path(&self, path: &Path) {
        for root in self.file_roots.values() {
            if path.starts_with(&root.canonical_root) || root.canonical_root.starts_with(path) {
                self.hint_file_root(&root.root_id);
            }
        }
    }
    pub(super) fn cancel_file_observation_grant(
        &mut self,
        grant_id: &str,
    ) -> Result<(), KernelError> {
        for read in self
            .observation_reads
            .values()
            .filter(|r| r.grant_id == grant_id)
        {
            read.cancel.store(true, Ordering::Release);
        }
        let rows = {
            let mut query=self.conn.prepare("SELECT operation_id,result_json FROM operations WHERE kind='file.observation.accept' AND state='committed' AND CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.originalGrantId')=?1 AND json_extract(result_json,'$.released')=0 ELSE 1 END")?;
            let rows = query
                .query_map([grant_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut corrupt = false;
        for (id, body) in rows {
            let receipt: Receipt = match serde_json::from_str(&body) {
                Ok(receipt) => receipt,
                Err(_) => {
                    if let Some(hint) = &self.observation_hints {
                        hint(Hint::Receipt {
                            receipt_id: id,
                            revoked: false,
                        });
                    }
                    corrupt = true;
                    continue;
                }
            };
            // The original receipt, rather than a grant-wide ephemeral-pin rule,
            // owns fixed observation pins and in-flight reads.
            if let Some(hint) = &self.observation_hints {
                hint(Hint::Receipt {
                    receipt_id: id.clone(),
                    revoked: true,
                });
            }
            if receipt.original_grant_id != grant_id {
                return Err(denied("Observation revoke changed its original grant"));
            }
            let t = receipt.target;
            let request = FileObservationRequest {
                resource_authority: serde_json::from_value(
                    receipt.identity["resourceAuthority"].clone(),
                )?,
                registration_scope: None,
                followup_id: t.followup_id,
                source_index: t.source_index,
                source_run_id: t.source_run_id,
                thread_id: t.thread_id,
                actor: serde_json::from_value(receipt.identity["actor"].clone())?,
                source: t.source,
                path: t.path,
                condition: varin_runtime::catalog::followups::FileCondition::Exists,
                intent_ref: receipt.identity["intentRef"].clone(),
            };
            if request.receipt_id() != id {
                return Err(denied("Observation revoke changed its receipt"));
            }
            self.release_file_observation(&request)?;
        }
        if corrupt {
            return Err(KernelError::Storage(
                "file observation receipt is corrupt".into(),
            ));
        }
        Ok(())
    }
    fn observation_receipt(&self, r: &FileObservationRequest) -> Result<Receipt, KernelError> {
        let value = self.operation_get(&json!({"operationId":r.receipt_id()}))?;
        if value["kind"] != KIND || value["state"] != "committed" {
            return Err(denied("file observation acceptance unavailable"));
        }
        let receipt: Receipt = serde_json::from_value(value["result"].clone())?;
        let owned:bool=self.conn.query_row("SELECT EXISTS(SELECT 1 FROM operation_owners WHERE operation_id=?1 AND workspace_id=?2)",params![r.receipt_id(),r.source.workspace_id],|row|row.get(0))?;
        if !owned
            || receipt.target.receipt_id != r.receipt_id()
            || receipt.target.source != r.source
            || receipt.target.path != r.path
            || receipt.target.source_run_id != r.source_run_id
            || receipt.target.thread_id != r.thread_id
            || receipt.target.followup_id != r.followup_id
            || receipt.target.source_index != r.source_index
            || receipt.identity != r.authorization_identity()
        {
            return Err(denied("file observation acceptance identity changed"));
        }
        Ok(receipt)
    }
    fn observation_grant(&self, receipt: &Receipt, host: &str) -> Result<Grant, KernelError> {
        let grant = self.load_grant(&receipt.original_grant_id)?;
        if grant.state == GrantState::Revoked {
            return Err(denied("file_observation_revoked"));
        }
        if receipt.released {
            return Err(denied("file observation released"));
        }
        if grant.host_id != host || grant.storage_identity != self.root.to_string_lossy() {
            return Err(denied("file observation original authority moved"));
        }
        // Retirement and the historical creating epoch are provenance, not execution authority.
        // Only the private single-path task below consumes this receipt under the current owner.
        Ok(grant)
    }
    fn observation_root(
        &mut self,
        source: &varin_runtime::catalog::launches::SourceSelection,
        run: &str,
        host: &str,
    ) -> Result<Option<FileRoot>, KernelError> {
        if source.mode == varin_runtime::SourceMode::FixedBranch {
            return Ok(None);
        }
        if source.mode==varin_runtime::SourceMode::NativeWorkspace{
            let branch=source.branch_id.as_deref().ok_or_else(||denied("Native observation branch is missing"))?;
            let id=super::native_sources::root_id(&source.workspace_id,&source.execution_workspace_id,branch,source.native_scope.as_deref().unwrap_or(""));
            let root=self.file_roots.get(&id).cloned().ok_or_else(||denied("Native observation source has not rebound its mount"))?;
            let session=root.native.as_ref().and_then(|native|native.session.upgrade()).ok_or_else(||denied("Native observation owner is unavailable"))?;
            session.check_open()?;
            if self.native_closing_roots.contains(&(branch.into(),session.identity().to_string())){return Err(denied("Native observation source is closing"));}
            return Ok(Some(root));
        }
        let requested = if source.mode == varin_runtime::SourceMode::LiveRoot {
            let root = source
                .live_root
                .as_ref()
                .ok_or_else(|| denied("live root identity missing"))?;
            if root.host_id != host {
                return Err(denied("live root belongs to another Host"));
            }
            PathBuf::from(&root.canonical_root)
        } else {
            let key = hex::encode(Sha256::digest(serde_json::to_vec(&json!([
                source.workspace_id,
                source.environment_run_id.as_deref().unwrap_or(run)
            ]))?));
            self.root.join("managed").join("runs").join(key)
        };
        let canonical = fs::canonicalize(&requested)?;
        #[cfg(not(windows))]
        let same_path = canonical == requested;
        #[cfg(windows)]
        let same_path = {
            // Node and Rust use different Win32 namespace spellings. Only remove
            // that spelling difference; a symlink/junction retarget still fails.
            let plain = |path: &Path| {
                let value = path.to_string_lossy().replace('/', "\\");
                if let Some(rest) = value.strip_prefix("\\\\?\\UNC\\") { format!("\\\\{rest}") }
                else { value.strip_prefix("\\\\?\\").unwrap_or(&value).to_owned() }
            };
            plain(&canonical) == plain(&requested)
        };
        if !same_path || !fs::metadata(&canonical)?.is_dir() {
            return Err(denied("observation source root changed"));
        }
        let identity = format!(
            "file-root-v2\0{}\0{}\0{}",
            source.workspace_id,
            source.execution_workspace_id,
            canonical.to_string_lossy()
        );
        let root_id = format!(
            "file-root-{}",
            hex::encode(Sha256::digest(identity.as_bytes()))
        );
        if source
            .live_root
            .as_ref()
            .is_some_and(|r| r.root_id != root_id)
        {
            return Err(denied("observation live root changed"));
        }
        let root = FileRoot {
            root_id: root_id.clone(),
            owning_workspace_id: source.workspace_id.clone(),
            execution_workspace_id: source.execution_workspace_id.clone(),
            canonical_root: canonical,
            native: None,
        };
        // Pure root identity registration. In particular this never invokes file-operation
        // reconciliation/materialization (the public write-capable registration does).
        self.file_roots.insert(root_id, root.clone());
        Ok(Some(root))
    }
    pub(crate) fn describe_file_observation(
        &self,
        r: &FileObservationRequest,
        authorize: bool,
        host: &str,
    ) -> Result<Target, KernelError> {
        let receipt = self.observation_receipt(r)?;
        if authorize {
            self.observation_grant(&receipt, host)?;
        }
        let mut target=receipt.target;
        if target.source.mode==varin_runtime::SourceMode::NativeWorkspace{
            let source=&target.source;
            let id=super::native_sources::root_id(&source.workspace_id,&source.execution_workspace_id,source.branch_id.as_deref().ok_or_else(||denied("Native observation branch is missing"))?,source.native_scope.as_deref().unwrap_or(""));
            if let Some(root)=self.file_roots.get(&id){target.physical_root=Some(LiveRoot{host_id:host.into(),root_id:id,canonical_root:root.canonical_root.to_string_lossy().into()});}
        }
        Ok(target)
    }
    pub(crate) fn file_acceptance_page(
        &self,
        after: Option<&str>,
        strict: bool,
        followup_id: Option<&str>,
    ) -> Result<(Vec<FileObservationRequest>, Option<String>), KernelError> {
        // Public pending pages must not expose another Thread's operation key through
        // their scan cursor. The existing row position carries no receipt metadata.
        let cursor = after
            .map(str::parse::<i64>)
            .transpose()
            .map_err(|_| KernelError::Protocol("invalid file acceptance cursor".into()))?
            .unwrap_or(0);
        if cursor < 0 {
            return Err(KernelError::Protocol(
                "invalid file acceptance cursor".into(),
            ));
        }
        let mut query=self.conn.prepare("SELECT rowid,operation_id,result_json FROM operations WHERE kind='file.observation.accept' AND state='committed' AND rowid>?1 AND (?2 IS NULL OR (substr(operation_id,1,length(?2))=?2 AND length(substr(operation_id,length(?2)+1))>0 AND substr(operation_id,length(?2)+1) NOT GLOB '*[^0-9]*')) ORDER BY rowid LIMIT 65")?;
        let prefix = followup_id.map(|id| format!("file-observation:{id}:"));
        let rows = query
            .query_map(params![cursor, prefix], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let next = if rows.len() > 64 {
            Some(rows[63].0.to_string())
        } else {
            None
        };
        let mut result = Vec::new();
        for (_, operation_id, raw) in rows.into_iter().take(64) {
            let receipt = match serde_json::from_str::<Receipt>(&raw) {
                Ok(receipt) => receipt,
                Err(_) if strict => {
                    return Err(KernelError::Storage(
                        "file observation receipt is corrupt".into(),
                    ))
                }
                Err(_) => continue,
            };
            if receipt.released {
                continue;
            }
            let actor = match serde_json::from_value(receipt.identity["actor"].clone()) {
                Ok(actor) => actor,
                Err(_) if strict => {
                    return Err(KernelError::Storage(
                        "file observation actor is corrupt".into(),
                    ))
                }
                Err(_) => continue,
            };
            let t = receipt.target;
            let request = FileObservationRequest {
                resource_authority: serde_json::from_value(
                    receipt.identity["resourceAuthority"].clone(),
                )?,
                registration_scope: None,
                followup_id: t.followup_id,
                source_index: t.source_index,
                source_run_id: t.source_run_id,
                thread_id: t.thread_id,
                actor,
                source: t.source,
                path: t.path,
                condition: varin_runtime::catalog::followups::FileCondition::Exists,
                intent_ref: receipt.identity["intentRef"].clone(),
            };
            if request.receipt_id() != operation_id {
                if strict {
                    return Err(KernelError::Storage(
                        "file observation receipt identity is corrupt".into(),
                    ));
                }
                continue;
            }
            if strict {
                self.observation_receipt(&request)?;
            }
            result.push(request);
        }
        Ok((result, next))
    }
    pub(crate) fn accept_file_observation(
        &mut self,
        r: &FileObservationRequest,
        grant_id: &str,
        binding: Option<&ToolBinding>,
        epoch: &str,
        host: &str,
        generation: &str,
    ) -> Result<Target, KernelError> {
        let identity = r.authorization_identity();
        if let Some(value) =
            self.operation_existing(&r.receipt_id(), KIND, &hash_json(&identity)?)?
        {
            let _ = value;
            let receipt = self.observation_receipt(r)?;
            self.observation_grant(&receipt, host)?;
            return Ok(receipt.target);
        }
        let (grant, _) = self.authorize(
            Some(grant_id),
            epoch,
            host,
            generation,
            "storage.health",
            &json!({"workspaceId":r.source.workspace_id}),
        )?;
        if !(grant.capabilities.contains("storage.read")
            || grant.capabilities.contains("storage.admin"))
            || grant.thread_id.as_deref() != Some(&r.thread_id)
            || grant.owning_workspace.as_deref() != Some(&r.source.workspace_id)
            || grant
                .execution_workspace
                .as_deref()
                .or(grant.owning_workspace.as_deref())
                != Some(&r.source.execution_workspace_id)
            || !path_allowed(&grant, &r.path)
        {
            return Err(denied("file acceptance exceeds original read authority"));
        }
        match &r.actor {
            FollowupActor::Agent { run_id, .. } => {
                let b = binding.ok_or_else(|| {
                    denied("Agent file acceptance requires its original tool binding")
                })?;
                if b.grant_id != grant_id
                    || b.run_id != *run_id
                    || b.run_id != r.source_run_id
                    || b.thread_id != r.thread_id
                    || b.source_selection()? != r.source
                    || grant.run_id.as_deref() != Some(run_id)
                {
                    return Err(denied("file tool source binding changed"));
                }
            }
            FollowupActor::User => {
                if binding.is_some()
                    || grant
                        .run_id
                        .as_deref()
                        .is_some_and(|run| run != r.source_run_id)
                {
                    return Err(denied("User file authority changed"));
                }
            }
            FollowupActor::Goal { .. } => {
                return Err(denied(
                    "file acceptance requires User or original tool invocation",
                ))
            }
        }
        let physical = self.observation_root(&r.source, &r.source_run_id, host)?;
        if let Some(root) = &physical {
            super::file_resources::resolve_admitted_resource(root, &r.path, &grant, false)?;
            if let Some(b) = binding {
                if b.root_id.as_deref() != Some(&root.root_id) {
                    return Err(denied("tool physical root changed"));
                }
            }
        } else {
            let branch = self.branch(
                r.source
                    .branch_id
                    .as_deref()
                    .ok_or_else(|| denied("fixed branch missing"))?,
            )?;
            if branch.workspace_id != r.source.workspace_id {
                return Err(denied("fixed branch workspace changed"));
            }
        }
        let target = Target {
            receipt_id: r.receipt_id(),
            followup_id: r.followup_id.clone(),
            source_index: r.source_index,
            source_run_id: r.source_run_id.clone(),
            thread_id: r.thread_id.clone(),
            source: r.source.clone(),
            physical_root: physical.map(|root| LiveRoot {
                host_id: host.into(),
                root_id: root.root_id,
                canonical_root: root.canonical_root.to_string_lossy().into_owned(),
            }),
            path: r.path.clone(),
            immutable: r.source.mode == varin_runtime::SourceMode::FixedBranch,
        };
        let value = super::operations::idempotent(self, KIND, &identity, |storage| {
            let (pin_id, fixed_root) = if target.immutable {
                let id = format!("{}:pin", r.receipt_id());
                let pin = storage.branch_pin(
                    &json!({"branchId":r.source.branch_id,"revision":r.source.revision,"pinId":id}),
                    true,
                    grant_id,
                )?;
                (
                    Some(id),
                    Some(
                        pin["root"]
                            .as_str()
                            .ok_or_else(|| KernelError::Storage("file pin root missing".into()))?
                            .to_owned(),
                    ),
                )
            } else {
                (None, None)
            };
            Ok(serde_json::to_value(Receipt {
                identity: identity.clone(),
                target: target.clone(),
                original_grant_id: grant_id.into(),
                pin_id,
                fixed_root,
                released: false,
                initial_observation: None,
            })?)
        })?;
        Ok(serde_json::from_value::<Receipt>(value)?.target)
    }
    pub(crate) fn accept_managed_file_observation(
        &mut self,
        r: &FileObservationRequest,
        address: &crate::source_resources::SourceAuthorityAddress,
        epoch: &str,
        host: &str,
        generation: &str,
    ) -> Result<Target, KernelError> {
        let existing = !self
            .operation_get(&json!({"operationId":r.receipt_id()}))?
            .is_null();
        let record = self.source_authority(address, !existing, epoch)?;
        if !existing {
            if record.result.phase != "ready" {
                return Err(denied("Original file source has not completed admission"));
            }
            match (&r.actor, &record.result.scope) {
                (
                    FollowupActor::User,
                    crate::source_resources::SourceAuthorityScope::SourceRead {
                        thread_id,
                        branch_id,
                        key,
                    },
                ) => {
                    let scope = r
                        .registration_scope
                        .as_ref()
                        .ok_or_else(|| denied("Original User registration scope missing"))?;
                    if record.purpose != "read"
                        || thread_id != &r.thread_id
                        || branch_id != &scope.branch_id
                        || key != &scope.key
                        || scope.key != format!("file-followup:{}", r.followup_id)
                        || scope.coordinator_host_id != address.coordinator_host_id
                    {
                        return Err(denied(
                            "File registration belongs to another source-read scope",
                        ));
                    }
                }
                (
                    FollowupActor::Agent { .. },
                    crate::source_resources::SourceAuthorityScope::Run { .. },
                ) if record.purpose == "source" && r.registration_scope.is_none() => {}
                _ => {
                    return Err(denied(
                        "File registration requires its original caller scope",
                    ))
                }
            }
        }
        let binding = match r.actor {
            FollowupActor::Agent { .. } => record.result.tool_binding.as_ref(),
            _ => None,
        };
        self.accept_file_observation(r, &record.result.grant_id, binding, epoch, host, generation)
    }
    /// Initial capture is part of the original acceptance receipt, not a condition cursor.
    pub(crate) fn initial_file_observation(
        &mut self,
        r: &FileObservationRequest,
        observed: Option<varin_runtime::catalog::followups::PreparedFileObservation>,
        address: &crate::source_resources::SourceAuthorityAddress,
        epoch: &str,
        host: &str,
    ) -> Result<Option<varin_runtime::catalog::followups::PreparedFileObservation>, KernelError>
    {
        let mut receipt = self.observation_receipt(r)?;
        self.observation_grant(&receipt, host)?;
        if receipt.initial_observation.is_none() {
            if let Some(observed) = observed {
                if observed.receipt_id != r.receipt_id()
                    || observed.source_index != r.source_index
                    || observed.resource_authority != r.resource_authority
                {
                    return Err(denied("initial file observation identity changed"));
                }
                receipt.initial_observation = Some(observed);
                self.operation_finish(&r.receipt_id(), &serde_json::to_value(&receipt)?)?;
            }
        }
        let _ = (address, epoch); // Caller retirement follows admission of every leaf.
        Ok(receipt.initial_observation)
    }
    pub(crate) fn release_managed_file_observation(
        &mut self,
        r: &FileObservationRequest,
        address: &crate::source_resources::SourceAuthorityAddress,
        epoch: &str,
        host: &str,
    ) -> Result<bool, KernelError> {
        let record = self.source_authority(address, false, epoch)?;
        if self
            .operation_get(&json!({"operationId":r.receipt_id()}))?
            .is_null()
        {
            let identity = r.authorization_identity();
            let target = Target {
                receipt_id: r.receipt_id(),
                followup_id: r.followup_id.clone(),
                source_index: r.source_index,
                source_run_id: r.source_run_id.clone(),
                thread_id: r.thread_id.clone(),
                source: r.source.clone(),
                physical_root: None,
                path: r.path.clone(),
                immutable: r.source.mode == varin_runtime::SourceMode::FixedBranch,
            };
            super::operations::idempotent(self, KIND, &identity, |_| {
                Ok(serde_json::to_value(Receipt {
                    identity: identity.clone(),
                    target,
                    original_grant_id: record.result.grant_id.clone(),
                    pin_id: None,
                    fixed_root: None,
                    released: true,
                    initial_observation: None,
                })?)
            })?;
        }
        let released = self.release_file_observation(r)?;
        if released
            && matches!(
                record.result.scope,
                crate::source_resources::SourceAuthorityScope::SourceRead { .. }
            )
        {
            self.release_source_authority(address, "retire", host, epoch)?;
        }
        Ok(released)
    }
    pub(crate) fn file_observation_idle(
        &mut self,
        r: &FileObservationRequest,
        host: &str,
    ) -> Result<bool, KernelError> {
        let receipt = self.observation_receipt(r)?;
        self.observation_grant(&receipt, host)?;
        let root = self.observation_root(&r.source, &r.source_run_id, host)?;
        if let Some(root) = root {
            if receipt.target.physical_root.as_ref().is_none_or(|v| {
                v.root_id != root.root_id || (r.source.mode!=varin_runtime::SourceMode::NativeWorkspace&&!fs::canonicalize(&v.canonical_root).is_ok_and(|path| path == root.canonical_root))
            }) {
                return Err(denied("accepted physical root changed"));
            }
            self.observation_process_idle(&root.canonical_root)
        } else {
            Ok(true)
        }
    }
    pub(crate) fn prepare_file_observation(
        &mut self,
        r: FileObservationRequest,
        cancel: Arc<AtomicBool>,
        epoch: &str,
        host: &str,
        generation: &str,
    ) -> Result<ReadTask, KernelError> {
        if cancel.load(Ordering::Acquire) {
            return Err(KernelError::Cancelled);
        }
        let receipt = self.observation_receipt(&r)?;
        let grant = self.observation_grant(&receipt, host)?;
        let root = self.observation_root(&r.source, &r.source_run_id, host)?;
        let id = Uuid::new_v4().to_string();
        let mut native=None;
        let (capture, fixed, lease_id, storage_idle) = if let Some(root) = root {
            if receipt.target.physical_root.as_ref().is_none_or(|v| {
                v.root_id != root.root_id || (r.source.mode!=varin_runtime::SourceMode::NativeWorkspace&&!fs::canonicalize(&v.canonical_root).is_ok_and(|path| path == root.canonical_root))
            }) {
                return Err(denied("accepted physical root changed"));
            }
            let paths = vec![FileLeaseResource {
                path: r.path.clone(),
                subtree: false,
            }];
            if let Some(owner)=&root.native{
                let session=owner.session.upgrade().ok_or_else(||denied("Native observation owner is unavailable"))?;
                let idle=self.observation_process_idle(&root.canonical_root)?;
                native=Some(NativeRead{port:session.storage_port(),_retention:self.retain_native_reader(&root.root_id)?,root,grant:grant.clone(),storage_root:self.root.clone(),cancel:cancel.clone()});
                (None,None,None,idle)
            }else{
            self.assert_file_observation_lease(&grant, &root.root_id, &paths)?;
            let canonical = self.canonical_lease_resources(&root.root_id, &paths, &grant)?;
            let idle = self.observation_process_idle(&root.canonical_root)?;
            let lease_id = format!("file-observation-read:{id}");
            self.file_leases.insert(
                lease_id.clone(),
                FileLease {
                    lease_id: lease_id.clone(),
                    root_id: root.root_id.clone(),
                    workspace_id: r.source.workspace_id.clone(),
                    grant_id: grant.grant_id.clone(),
                    resources: paths,
                    canonical_resources: canonical,
                },
            );
            self.retained_file_leases.insert(
                lease_id.clone(),
                super::file_resource_leases::RetainedFileLease {
                    release_requested: false,
                },
            );
            (
                Some(CaptureTask::observation(
                    root,
                    grant.clone(),
                    r.path.clone(),
                    self.file_leases
                        .get(&lease_id)
                        .expect("admitted observation lease")
                        .clone(),
                    self.root.clone(),
                    cancel.clone(),
                )),
                None,
                Some(lease_id),
                idle,
            )
            }
        } else {
            let root = receipt
                .fixed_root
                .as_ref()
                .ok_or_else(|| denied("fixed observation pin missing"))?;
            let pin = self.pin_read_scoped(
                &json!({"pinId":receipt.pin_id,"paths":[r.path]}),
                &grant.grant_id,
                Some(&grant.path_scopes),
            )?;
            if pin["root"] != *root {
                return Err(denied("fixed observation root changed"));
            }
            let state = self
                .root_get(root, &r.path)?
                .map(|s| super::file_resources::materialized_expected_state(&s))
                .unwrap_or(FileState::Missing);
            (None, Some(state), None, true)
        };
        self.observation_reads.insert(
            id.clone(),
            ActiveRead {
                receipt_id: r.receipt_id(),
                grant_id: grant.grant_id,
                cancel,
                lease_id,
            },
        );
        Ok(ReadTask {
            id,
            request: r,
            epoch: epoch.into(),
            host_generation: generation.into(),
            capture,
            fixed,
            storage_idle,
            native,
        })
    }
    pub(crate) fn finish_file_observation(
        &mut self,
        task: ReadTask,
        result: Result<FileState, KernelError>,
        epoch: &str,
        host: &str,
        generation: &str,
    ) -> Result<Snapshot, KernelError> {
        let active = self
            .observation_reads
            .remove(&task.id)
            .ok_or_else(|| denied("file observation read ended"))?;
        let result = (|| {
            if active.cancel.load(Ordering::Acquire) {
                return Err(KernelError::Cancelled);
            }
            if task.epoch != epoch || task.host_generation != generation {
                return Err(denied("file observation owner epoch changed"));
            }
            let receipt = self.observation_receipt(&task.request)?;
            let grant = self.observation_grant(&receipt, host)?;
            let idle = if let Some(root) =
                self.observation_root(&task.request.source, &task.request.source_run_id, host)?
            {
                if let Some(native)=&task.native{
                    if root.root_id!=native.root.root_id||root.canonical_root!=native.root.canonical_root{return Err(denied("Native observation source changed before completion"));}
                }else{super::file_resources::resolve_admitted_resource(
                    &root,
                    &task.request.path,
                    &grant,
                    false,
                )?;}
                self.observation_process_idle(&root.canonical_root)?
            } else {
                true
            };
            Ok(Snapshot {
                state: result?,
                storage_idle: task.storage_idle && idle,
            })
        })();
        if let Some(id) = active.lease_id {
            self.retained_file_leases.remove(&id);
            self.file_leases.remove(&id);
            self.notify_file_lease_waiters();
        }
        if self
            .observation_receipt(&task.request)
            .is_ok_and(|r| r.released)
        {
            if let Some(hint) = &self.observation_hints {
                hint(Hint::Receipt {
                    receipt_id: task.request.receipt_id(),
                    revoked: false,
                });
            }
        }
        result
    }
    pub(crate) fn release_file_observation(
        &mut self,
        r: &FileObservationRequest,
    ) -> Result<bool, KernelError> {
        let mut receipt = self.observation_receipt(r)?;
        if !receipt.released {
            self.conn.execute_batch("BEGIN IMMEDIATE")?;
            let result = (|| {
                if let Some(pin) = &receipt.pin_id {
                    self.conn.execute(
                        "DELETE FROM pins WHERE pin_id=?1 AND grant_id=?2",
                        params![pin, receipt.original_grant_id],
                    )?;
                }
                receipt.released = true;
                self.operation_finish(&r.receipt_id(), &serde_json::to_value(&receipt)?)?;
                Ok::<_, KernelError>(())
            })();
            match result {
                Ok(()) => self.conn.execute_batch("COMMIT")?,
                Err(e) => {
                    let _ = self.conn.execute_batch("ROLLBACK");
                    return Err(e);
                }
            }
        }
        let mut drained = true;
        for read in self
            .observation_reads
            .values()
            .filter(|read| read.receipt_id == r.receipt_id())
        {
            read.cancel.store(true, Ordering::Release);
            drained = false;
        }
        Ok(drained)
    }
}
