//! Conditional filesystem effects retain the original operation and lease.
//! Workers do path/body I/O; every admission and durable receipt returns to the
//! same Storage owner. Local owner fixtures drive these identical stages.
use super::file_resource_leases::{canonical_lease_path, FileLeaseRequest, RetainedFileLease};
use super::recovery_journal::JournalBinding;
use super::file_resources::{
    file_effect_receipt_input, file_params_value, parse_file_params, parse_persisted_file_effect, resolve_admitted_resource,
    FileState, ResolvedFileResource,
};
use super::*;
use crate::model::CanonicalFileLeaseResource;
use crate::protocol_generated::{
    KernelFileApplyParams, KernelFileLeaseAcquireParams, KernelFileMkdirParams,
    KernelFileRemoveParams, KernelFileRenameParams,
};

/// Execution consumes typed inputs. The original JSON is kept separately as
/// the durable identity so receipts written by existing versions still replay.
#[derive(Clone)]
pub(crate) enum Effect {
    Apply {
        target: FileState,
        expected: Option<FileState>,
        owner: Option<String>,
        record: Option<String>,
        slot: Option<String>,
        recovery_format: Option<crate::text::Format>,
    },
    Mkdir { recursive: bool },
    Remove { recursive: bool, force: bool },
    Rename {
        expected_from: Option<FileState>,
        expected_to: Option<FileState>,
        target_must_be_missing: bool,
    },
}

pub(crate) struct EffectAddress {
    operation: String,
    workspace: String,
    root: String,
    path: String,
    destination: Option<String>,
    lease: Option<String>,
    document_revision: Option<String>,
    reservation: Option<String>,
    journal: Option<JournalBinding>,
}
impl EffectAddress {
    fn single(operation: String, workspace: String, root: String, path: String, lease: Option<String>) -> Self {
        Self { operation, workspace, root, path, lease, destination: None, document_revision: None,
            reservation: None, journal: None }
    }
    fn paths(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.path.as_str()).chain(self.destination.as_deref())
    }
}

fn decode_params<T: serde::de::DeserializeOwned>(
    method: &str, value: &Value, persisted: bool,
) -> Result<T, KernelError> {
    if persisted {
        parse_persisted_file_effect(value)
    } else {
        T::deserialize(value).map_err(|error| KernelError::Protocol(format!("invalid {method} params: {error}")))
    }
}

impl Effect {
    pub(crate) fn decode(method: &str, value: &Value, persisted: bool) -> Result<(&'static str, EffectAddress, Self), KernelError> {
        let parse_state = |raw: Option<String>| -> Result<Option<FileState>, KernelError> {
            raw.as_deref().map(serde_json::from_str).transpose().map_err(Into::into)
        };
        Ok(match method {
            "file.apply" => {
                let params: KernelFileApplyParams = decode_params(method, value, persisted)?;
                let mut address = EffectAddress::single(params.operation_id, params.workspace_id, params.root_id, params.path, params.lease_id);
                address.journal = JournalBinding::from_wire(params.journal_binding, params.external_journal_binding, params.reservation_operation_id.as_deref())?;
                address.reservation = params.reservation_operation_id;
                address.document_revision = params.expected_revision;
                let expected = match params.expected_json {
                    Some(raw) if address.journal.is_some() => {
                        let state = serde_json::from_str(&raw)?;
                        Storage::validate_recovery_state(&state, "before")?;
                        Some(serde_json::from_value(state)?)
                    }
                    raw => parse_state(raw)?,
                };
                ("file.apply", address, Effect::Apply {
                    target: serde_json::from_str(&params.target_json)?,
                    expected,
                    owner: params.owner_id, record: params.record_id, slot: params.slot,
                    recovery_format: params.recovery_text_format,
                })
            }
            "file.mkdir" => {
                let params: KernelFileMkdirParams = decode_params(method, value, persisted)?;
                ("file.mkdir", EffectAddress::single(params.operation_id, params.workspace_id, params.root_id, params.path, params.lease_id),
                    Effect::Mkdir { recursive: params.recursive })
            }
            "file.remove" => {
                let params: KernelFileRemoveParams = decode_params(method, value, persisted)?;
                ("file.remove", EffectAddress::single(params.operation_id, params.workspace_id, params.root_id, params.path, params.lease_id),
                    Effect::Remove { recursive: params.recursive, force: params.force })
            }
            "file.rename" => {
                let params: KernelFileRenameParams = decode_params(method, value, persisted)?;
                let mut address = EffectAddress::single(params.operation_id, params.workspace_id, params.root_id, params.from_path, params.lease_id);
                address.destination = Some(params.to_path);
                address.document_revision = params.expected_revision;
                ("file.rename", address, Effect::Rename {
                    expected_from: parse_state(params.expected_from_json)?,
                    expected_to: parse_state(params.expected_to_json)?,
                    target_must_be_missing: params.target_must_be_missing.unwrap_or(false),
                })
            }
            _ => return Err(KernelError::Protocol("Unknown file effect".into())),
        })
    }


    fn map_states(&self, mut map: impl FnMut(&FileState) -> Result<FileState, KernelError>) -> Result<Self, KernelError> {
        Ok(match self {
            Self::Apply { target, expected, owner, record, slot, recovery_format } => Self::Apply {
                target: map(target)?,
                expected: expected.as_ref().map(&mut map).transpose()?,
                owner: owner.clone(),
                record: record.clone(),
                slot: slot.clone(),
                recovery_format: recovery_format.clone(),
            },
            Self::Rename { expected_from, expected_to, target_must_be_missing } => Self::Rename {
                expected_from: expected_from.as_ref().map(&mut map).transpose()?,
                expected_to: expected_to.as_ref().map(&mut map).transpose()?,
                target_must_be_missing: *target_must_be_missing,
            },
            _ => self.clone(),
        })
    }
}

#[derive(Clone)]
pub(crate) struct Task {
    receipt_input: Arc<Value>,
    address: Arc<EffectAddress>,
    historical_text: bool,
    effect: Arc<Effect>,
    pub cancellation: Arc<AtomicBool>,
    pub(super) method: &'static str,
    pub(super) root: FileRoot,
    pub(super) grant: Grant,
    authority: Arc<super::authority_store::FileAuthority>,
    storage_root: PathBuf,
    resources: Vec<FileLeaseResource>,
    pub(super) lease_id: String,
    private_lease: bool,
    root_metadata: bool,
    text_intent: Option<Arc<super::text_commit::TextIntent>>,
    restore_binding: Option<Arc<RestoreBinding>>,
}

pub(super) struct RestoreBinding {
    pub(super) turn: Option<Value>,
    pub(super) text: Option<Arc<super::text_formats::RestoredText>>,
}

pub(super) struct RestoreFileEffect {
    pub(super) operation: String,
    pub(super) path: String,
    pub(super) lease: String,
    pub(super) target: FileState,
    pub(super) expected: FileState,
    pub(super) record: String,
    pub(super) binding: RestoreBinding,
}
struct Plan {
    ready: Option<Value>,
    resuming: bool,
    _content: Option<blob_reads::BlobReadRetention>,
    reservations: Option<Vec<Value>>,
}
pub(super) trait Control {
    fn call<T: Send + 'static>(
        &mut self,
        action: impl FnOnce(&mut Storage) -> Result<T, KernelError> + Send + 'static,
    ) -> Result<T, KernelError>;
}
pub(super) struct Local<'a>(pub(super) &'a mut Storage);
impl Control for Local<'_> {
    fn call<T: Send + 'static>(
        &mut self,
        action: impl FnOnce(&mut Storage) -> Result<T, KernelError> + Send + 'static,
    ) -> Result<T, KernelError> {
        action(self.0)
    }
}
impl Control for workspace_session::StoragePort {
    fn call<T: Send + 'static>(
        &mut self,
        action: impl FnOnce(&mut Storage) -> Result<T, KernelError> + Send + 'static,
    ) -> Result<T, KernelError> {
        workspace_session::StoragePort::call(self, action)
    }
}
impl Task {
    pub(super) fn operation(&self) -> &str {
        &self.address.operation
    }
    fn workspace(&self) -> &str {
        &self.root.owning_workspace_id
    }
    fn document_revision(&self) -> Option<&str> {
        self.address.document_revision.as_deref()
    }
    pub(super) fn check(&self) -> Result<(), KernelError> {
        if self.cancellation.load(Ordering::Acquire) {
            Err(KernelError::Cancelled)
        } else {
            Ok(())
        }
    }
    pub(super) fn paths(&self) -> impl Iterator<Item = &str> {
        self.address.paths()
    }
    pub(super) fn resolve(&self, path: &str) -> Result<ResolvedFileResource, KernelError> {
        resolve_admitted_resource(
            &self.root,
            path,
            &self.grant,
            self.root_metadata,
        )
    }
    pub(super) fn canonical(&self) -> Result<Vec<CanonicalFileLeaseResource>, KernelError> {
        self.resources
            .iter()
            .map(|resource| {
                self.check()?;
                let path =
                    resolve_admitted_resource(&self.root, &resource.path, &self.grant, self.root_metadata)?;
                Ok(CanonicalFileLeaseResource {
                    absolute: canonical_lease_path(path.absolute)?,
                    subtree: resource.subtree,
                })
            })
            .collect()
    }
    pub(crate) fn run(
        &self,
        mut port: workspace_session::StoragePort,
    ) -> Result<Value, KernelError> {
        self.run_with(&mut port, false, None)
    }
    pub(super) fn run_local(&self, storage: &mut Storage) -> Result<Value, KernelError> {
        self.run_with(&mut Local(storage), false, None)
    }
    pub(super) fn run_borrowed(&self, owner: &mut impl Control) -> Result<Value, KernelError> {
        self.run_with(owner, true, None)
    }
    pub(super) fn run_control(&self, owner: &mut impl Control) -> Result<Value, KernelError> {
        self.run_with(owner, false, None)
    }
    /// The mutation has already resolved and leased this exact path. Only the
    /// persisted operation uses the same wire representation as older journals.
    pub(super) fn for_text(storage_root: &Path, root: &FileRoot, authority: Arc<super::authority_store::FileAuthority>,
        before: &FileState, intent: super::text_commit::TextIntent, cancellation: Arc<AtomicBool>) -> Result<Self,KernelError> {
        let grant = authority.grant()?.clone();
        let file = &intent.file;
        let params = json!({"workspaceId":root.owning_workspace_id,"operationId":file.operation,"rootId":root.root_id,
            "path":file.path,"leaseId":file.lease,"expectedJson":serde_json::to_string(before)?,
            "targetJson":serde_json::to_string(&file.target)?,"ownerId":file.owner});
        let effect = Arc::new(Effect::Apply {
            target: file.target.clone(), expected: Some(before.clone()), owner: file.owner.clone(),
            record: None, slot: None, recovery_format: None,
        });
        Ok(Self {
            receipt_input: Arc::new(params),
            address: Arc::new(EffectAddress::single(file.operation.clone(), root.owning_workspace_id.clone(),
                root.root_id.clone(), file.path.clone(), Some(file.lease.clone()))),
            historical_text: false, effect, cancellation, method:"file.apply",
            root:root.clone(), grant, authority, storage_root:storage_root.to_owned(),
            resources:vec![FileLeaseResource {path:file.path.clone(),subtree:false}], lease_id:file.lease.clone(),
            root_metadata:false, private_lease:false, text_intent:Some(Arc::new(intent)), restore_binding:None,
        })
    }
    pub(super) fn commit_text(&self, owner: &mut impl Control, text: super::text_commit::TextCommit, admitted: &CanonicalFileLeaseResource) -> Result<Value, KernelError> {
        self.run_with(owner, true, Some((&text,admitted)))
    }
    fn confirm_reservations(&self, owner: &mut impl Control, reservations: &[Value], canonical: &[CanonicalFileLeaseResource]) -> Result<(), KernelError> {
        if !super::recovery::resolve_reservation_conflicts(reservations, canonical)?.is_empty() {
            return Err(KernelError::Operation("affected resource has an unfinished Integration".into()));
        }
        let (task, expected) = (self.clone(), reservations.to_vec());
        owner.call(move |s| {
            s.validate_file_effect(&task)?;
            if s.recovery_file_reservations(task.workspace(), task.address.reservation.as_deref())? != expected {
                return Err(KernelError::Operation("Integration reservations changed before the file effect".into()));
            }
            Ok(())
        })
    }
    fn run_with(&self, owner: &mut impl Control, borrowed: bool, text: Option<(&super::text_commit::TextCommit,&CanonicalFileLeaseResource)>) -> Result<Value, KernelError> {
        let mut retained = false;
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.check()?;
            let canonical = match text { Some((_,admitted)) => vec![admitted.clone()], None => self.canonical()? };
            let (task, proof) = (self.clone(), canonical.clone());
            owner.call(move |s| s.retain_file_effect(&task, &proof, borrowed))?;
            retained = true;
            let physical = self
                .resources
                .iter()
                .map(|resource| {
                    resolve_admitted_resource(&self.root, &resource.path, &self.grant, self.root_metadata)
                        .map(|resolved| resolved.absolute)
                })
                .collect::<Result<Vec<_>, _>>()?;
            for (path, admitted) in physical.iter().zip(&canonical) {
                if canonical_lease_path(path.clone())? != admitted.absolute {
                    return Err(KernelError::Authorization("File resource changed during effect admission".into()));
                }
            }
            let task = self.clone();
            let plan = owner.call(move |s| s.begin_file_effect(&task, &physical))?;
            if let Some(mut value) = plan.ready {
                if self.document_revision().is_some() { value["replayed"] = json!(true); }
                return Ok(value);
            }
            if let Some((text,admitted)) = text.filter(|(text,_)| self.root.native.is_none() && !plan.resuming
                && (text.before_identity.is_some() || matches!(text.before, FileState::Missing))) {
                self.check()?;
                if let Some(reservations) = &plan.reservations {
                    self.confirm_reservations(owner, reservations, &canonical)?;
                } else {
                    let task=self.clone();
                    owner.call(move |s| s.validate_file_effect(&task).map(|_| ()))?;
                }
                let target=self.resolve(&self.address.path)?;
                if canonical_lease_path(target.absolute.clone())? != admitted.absolute {
                    return Err(KernelError::Authorization("The text destination changed".into()));
                }
                let result=text.install(&target.absolute,&self.cancellation,
                    self.text_intent.as_ref().is_some_and(|intent|intent.provenance.recovery.is_some()))?;
                let (task,receipt)=(self.clone(),result.clone());
                owner.call(move |s| s.finish_file_effect(&task,&receipt))?;
                return Ok(result);
            }
            let mut observations = Vec::new();
            let mut before_identity = None;
            if matches!(self.method, "file.apply" | "file.rename") {
                for (position, path) in self.paths().enumerate() {
                    if self.document_revision().is_some() {
                        if position == 1 && !plan.resuming {
                            let target = self.resolve(path)?;
                            observations.push(match fs::symlink_metadata(&target.absolute) {
                                Ok(_) => FileState::Unsupported,
                                Err(error) if error.kind() == io::ErrorKind::NotFound => FileState::Missing,
                                Err(error) => return Err(error.into()),
                            });
                        } else {
                            let (state, identity) = super::capture_resources::observe_versioned_effect(
                                &self.root, path, &self.grant, &self.cancellation,
                            )?;
                            if position == 0 { before_identity = identity; }
                            observations.push(state);
                        }
                        continue;
                    }
                    let observe = if plan.resuming && self.root.native.is_none() && (self.historical_text || self.text_intent.is_some()) {
                        super::capture_resources::observe_text_effect
                    } else { super::capture_resources::observe_effect };
                    observations.push(observe(
                        &self.root,
                        path,
                        &self.grant,
                        &self.cancellation,
                    )?);
                }
            }
            if self.canonical()? != canonical {
                return Err(KernelError::Authorization(
                    "File resource changed while observing its original state".into(),
                ));
            }
            let (task, resuming) = (self.clone(), plan.resuming);
            let original_states = observations.clone();
            let decision = if self.document_revision().is_some() {
                owner.call(move |s| s.decide_document_effect(&task, &original_states, resuming))?
            } else {
                let before = observations.iter().map(|state| super::file_content::physical_state(&self.storage_root, state, &self.cancellation))
                    .collect::<Result<Vec<_>, _>>()?;
                let comparisons = self.effect.map_states(|state| {
                    let state = self.target_state(state.clone())?;
                    super::file_content::physical_state(&self.storage_root, &state, &self.cancellation)
                })?;
                owner.call(move |s| s.decide_file_effect(&task, &before, &original_states, &comparisons, resuming))?
            };
            if let Some(value) = decision { return Ok(value); }
            self.check()?;
            if self.canonical()? != canonical {
                return Err(KernelError::Authorization(
                    "File resource changed before its effect".into(),
                ));
            }
            if let Some(reservations) = &plan.reservations {
                self.confirm_reservations(owner, reservations, &canonical)?;
            } else {
                let task = self.clone();
                owner.call(move |s| s.validate_file_effect(&task).map(|_| ()))?;
            }
            let value = if let Some(revision) = self.document_revision() {
                self.apply_document(revision, &observations[0], before_identity.as_deref())?
            } else {
                self.apply(plan.resuming, &observations)?
            };
            // Cancellation/revocation after an effect does not erase the actual
            // outcome. The original journal records it before the lease drains.
            let (task, receipt) = (self.clone(), value.clone());
            owner.call(move |s| s.finish_file_effect(&task, &receipt))?;
            Ok(value)
        }))
        .unwrap_or_else(|_| {
            Err(KernelError::Storage(
                "File effect worker panicked; inspect its original operation receipt".into(),
            ))
        });
        let outcome=outcome.and_then(|mut value| {
            if self.method=="file.apply" && self.document_revision().is_none() && value["status"]=="applied" {
                let operation=self.operation().to_owned();
                let attachment=owner.call(move |storage|Ok(storage.operation_get(&json!({"operationId":operation}))?["result"].get("attachment").cloned()))?;
                if let Some(attachment)=attachment {value["attachment"]=attachment;}
            }
            Ok(value)
        });
        if retained {
            let task = self.clone();
            let released = owner.call(move |s| {
                s.file_effects.remove(task.operation());
                if !borrowed {
                    s.finish_retained_file_lease(&task.lease_id);
                }
                Ok(())
            });
            if outcome.is_ok() {
                released?;
            }
        }
        outcome
    }
    fn target_state(&self, mut state: FileState) -> Result<FileState, KernelError> {
        if let Some(mut native) = state.native().cloned() {
            native.windows_attributes &= !0x80;
            native.security = native.security.as_deref().map(crate::native_security::canonical).transpose()?;
            state.set_native(native);
        }
        #[cfg(windows)]
        if self.root.native.is_none() {
            // Ordinary Windows files expose readonly/writable permissions;
            // mounted workspaces keep their full stored mode unchanged.
            match &mut state {
                FileState::RegularFile { mode, .. } | FileState::Directory { mode, .. } =>
                    *mode = mode.map(|value| if value & 0o200 == 0 { 0o444 } else { 0o666 }),
                _ => (),
            }
        }
        Ok(state)
    }
    pub(super) fn document_move_receipt(state: &FileState, reconciled: bool) -> Result<Value, KernelError> {
        Ok(json!({"status":"renamed","reconciled":reconciled,"stateJson":serde_json::to_string(state)?}))
    }

    fn apply_document(&self, revision: &str, before: &FileState, identity: Option<&str>) -> Result<Value, KernelError> {
        let moving = self.method == "file.rename";
        let source = self.resolve(&self.address.path)?;
        let target = self.address.destination.as_deref().map(|path| self.resolve(path)).transpose()?;
        if let Some(parent) = target.as_ref().and_then(|target| target.absolute.parent()) {
            fs::create_dir_all(parent)?;
        }
        let still_matches = if let Some(identity) = identity {
            super::file_identity::capture_identity(&source.absolute).as_deref() == Some(identity)
        } else {
            let state = super::capture_resources::observe_text_effect(&self.root, &source.path, &self.grant, &self.cancellation)?;
            super::file_resources::matches_document_revision(&state, revision)
        };
        if !still_matches { return Ok(json!({"status":"conflict"})); }
        self.check()?;
        if let Some(target) = target {
            if let Err(error) = super::atomic_file::rename_new(&source.absolute, &target.absolute) {
                if error.kind() == io::ErrorKind::AlreadyExists {
                    return Ok(json!({"status":"target-exists"}));
                }
                return Err(error.into());
            }
            if source.absolute.parent() != target.absolute.parent() {
                if let Some(parent) = target.absolute.parent() { sync_directory(parent)?; }
            }
        } else {
            fs::remove_file(&source.absolute)?;
        }
        if let Some(parent) = source.absolute.parent() { sync_directory(parent)?; }
        if moving { Self::document_move_receipt(before, false) }
        else { Ok(json!({"status":"applied","reconciled":false,"stateJson":"{\"kind\":\"missing\"}"})) }
    }
    fn apply(&self, resuming: bool, before: &[FileState]) -> Result<Value, KernelError> {
        match self.effect.as_ref() {
            Effect::Apply { target, expected, .. } => {
                let mut target = self.target_state(target.clone())?;
                // A caller replacing text/Office bytes need not reconstruct the
                // original ACL and xattrs. Unspecified attributes preserve the
                // actually admitted inode; explicitly selected result attributes
                // still use their exact conditional restore contract.
                if target.native().is_none(){
                    if let Some(current)=before.first(){
                        if matches!((&target,current),(FileState::RegularFile{..},FileState::RegularFile{..})|(FileState::Directory{..},FileState::Directory{..})){
                            if let Some(mut attributes)=current.native().cloned(){
                                if matches!((&target,current),(FileState::RegularFile{object_hash:a,..},FileState::RegularFile{object_hash:b,..})if a!=b){
                                    let stamp=super::workspace_metadata::Timestamp::now();attributes.modified=varin_runtime::catalog::followups::FileTimestamp{seconds:stamp.seconds,nanos:stamp.nanos};
                                }
                                match(&mut target,current){
                                    (FileState::RegularFile{mode,..},FileState::RegularFile{mode:old,..})|(FileState::Directory{mode,..},FileState::Directory{mode:old,..})=>{if mode.is_none(){*mode=*old;}},_=>()
                                }
                                target.set_native(attributes);
                            }
                        }
                    }
                }
                let resource = self.resolve(&self.address.path)?;
                if let Some(metadata)=target.native() {
                    super::workspace_metadata::validate_file_metadata(metadata)?;
                    if let Some(bytes)=&metadata.reparse_data{
                        let parsed=crate::reparse_data::parse(bytes)?;
                        if !matches!(&target,FileState::Symlink{symlink_target,..}if symlink_target==&parsed.target){return Err(KernelError::Operation("Reparse attributes differ from the selected symlink target".into()));}
                    }
                    if resource.native.is_none(){crate::native_metadata::validate_apply(&resource.absolute,metadata)?;}
                }
                let content_unchanged=before.first().is_some_and(|current| {
                    let(mut left,mut right)=(current.clone(),target.clone());
                    for value in [&mut left,&mut right]{match value{FileState::RegularFile{mode,native,..}|FileState::Directory{mode,native,..}|FileState::Symlink{mode,native,..}=>{*mode=None;*native=None;},_=>()}}
                    left==right
                });
                if !content_unchanged && !super::file_resources::apply_physical_state(
                    &self.storage_root,
                    &resource,
                    &target,
                    &self.cancellation,
                    matches!(before.first(),Some(FileState::Missing)) && expected.is_some(),
                )? {return Ok(json!({"status":"conflict","reason":"create_target_exists"}));}
                let mode=match &target{FileState::RegularFile{mode,..}|FileState::Directory{mode,..}|FileState::Symlink{mode,..}=>*mode,_=>None};
                if let Some(metadata)=target.native(){
                    if let Some(native)=&resource.native{native.apply(&resource.path,mode,metadata)?;}
                    else{crate::native_metadata::apply(&resource.absolute,mode,metadata)?;}
                }else if content_unchanged&&!matches!(target,FileState::Symlink{..}){super::file_resources::apply_mode(&resource.absolute,mode)?;}
                let observed = super::capture_resources::observe_effect(
                    &self.root,
                    &resource.path,
                    &self.grant,
                    &AtomicBool::new(false),
                )?;
                let observed_physical = super::file_content::physical_state(&self.storage_root, &observed, &AtomicBool::new(false))?;
                let target_physical = super::file_content::physical_state(&self.storage_root, &target, &AtomicBool::new(false))?;
                if !Storage::file_state_matches(&observed_physical, &target_physical) {
                    let details = match (observed.native(), target.native()) {
                        (_, None) => "content, mode or entry type",
                        (None, Some(_)) => "native attributes unavailable",
                        (Some(old), Some(new)) if old == new => "content, mode or entry type",
                        (Some(old), Some(new)) if old.security != new.security => "security descriptor",
                        (Some(old), Some(new)) if old.modified != new.modified || old.created != new.created || old.backup != new.backup => "timestamps",
                        (Some(old), Some(new)) if old.windows_attributes != new.windows_attributes => "Windows attributes",
                        _ => "native attributes",
                    };
                    return Err(KernelError::Storage(format!(
                        "file state did not match target after apply: {} ({details})", resource.path
                    )));
                }
                Ok(
                    json!({"status":"applied","reconciled":false,"stateJson":serde_json::to_string(&observed)?}),
                )
            }
            Effect::Mkdir { recursive } => {
                let resource = self.resolve(&self.address.path)?;
                match fs::symlink_metadata(&resource.absolute) {
                    Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
                    Ok(_) => {
                        return Err(KernelError::Operation(
                            "mkdir target exists and is not a directory".into(),
                        ))
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        if *recursive {
                            fs::create_dir_all(&resource.absolute)?;
                        } else {
                            fs::create_dir(&resource.absolute)?;
                        }
                        if let Some(parent) = resource.absolute.parent() {
                            sync_directory(parent)?;
                        }
                    }
                    Err(error) => return Err(error.into()),
                }
                Ok(json!({"status":"created","reconciled":resuming}))
            }
            Effect::Remove { recursive, force } => {
                let resource = self.resolve(&self.address.path)?;
                if resuming {
                    if fs::symlink_metadata(&resource.absolute)
                        .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
                    {
                        return Ok(json!({"status":"removed","reconciled":true}));
                    }
                    return Err(KernelError::Operation("remove needs attention: target exists after interrupted operation; refusing destructive replay".into()));
                }
                match fs::symlink_metadata(&resource.absolute) {
                    Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {
                        if *recursive {
                            fs::remove_dir_all(&resource.absolute)?;
                        } else {
                            fs::remove_dir(&resource.absolute)?;
                        }
                    }
                    Ok(_) => fs::remove_file(&resource.absolute)?,
                    Err(error) if error.kind() == io::ErrorKind::NotFound && *force => {}
                    Err(error) => return Err(error.into()),
                }
                if let Some(parent) = resource.absolute.parent() {
                    sync_directory(parent)?;
                }
                Ok(json!({"status":"removed","reconciled":false}))
            }
            Effect::Rename { .. } => {
                let source = self.resolve(&self.address.path)?;
                let target = self.resolve(self.address.destination.as_deref().expect("rename target"))?;
                if let Some(parent) = target.absolute.parent() {
                    fs::create_dir_all(parent)?;
                }
                durable_rename(&source.absolute, &target.absolute)?;
                if let Some(parent) = source.absolute.parent() {
                    sync_directory(parent)?;
                }
                if source.absolute.parent() != target.absolute.parent() {
                    if let Some(parent) = target.absolute.parent() {
                        sync_directory(parent)?;
                    }
                }
                Ok(json!({"status":"renamed","reconciled":false}))
            }
        }
    }
}
impl Storage {
    pub(super) fn prepare_restore_file_effect(
        &self, root: &FileRoot, grant: &Grant, input: RestoreFileEffect, cancellation: Arc<AtomicBool>,
    ) -> Result<Task, KernelError> {
        let workspace = &root.owning_workspace_id;
        let mut receipt = json!({"workspaceId":workspace,"rootId":root.root_id,"path":input.path,
            "operationId":input.operation,"leaseId":input.lease,"targetJson":serde_json::to_value(&input.target)?.to_string(),
            "expectedJson":serde_json::to_value(&input.expected)?.to_string()});
        let (record, slot) = if matches!(input.target, FileState::RegularFile { .. }) {
            receipt["recordId"] = json!(input.record);
            receipt["slot"] = json!("target");
            (Some(input.record), Some("target".into()))
        } else {
            (None, None)
        };
        let effect = Effect::Apply {
            target: input.target, expected: Some(input.expected), owner: None, record, slot, recovery_format: None,
        };
        let address = EffectAddress::single(input.operation, workspace.clone(), root.root_id.clone(), input.path, Some(input.lease));
        let mut task = self.prepare_decoded_file_effect("file.apply", address, effect, &receipt, grant, cancellation, None)?;
        task.restore_binding = Some(Arc::new(input.binding));
        Ok(task)
    }

    pub(crate) fn prepare_file_effect(
        &self,
        method: &str,
        value: &Value,
        grant: &Grant,
        cancellation: Arc<AtomicBool>,
    ) -> Result<Task, KernelError> {
        self.prepare_file_effect_with_access(method, value, grant, cancellation, None)
    }

    pub(super) fn prepare_file_effect_with_access(
        &self,
        method: &str,
        value: &Value,
        grant: &Grant,
        cancellation: Arc<AtomicBool>,
        inspection_method: Option<&'static str>,
    ) -> Result<Task, KernelError> {
        let (method, address, effect) = Effect::decode(method, value, true)?;
        self.prepare_decoded_file_effect(method, address, effect, value, grant, cancellation, inspection_method)
    }

    pub(crate) fn prepare_decoded_file_effect(
        &self,
        method: &'static str,
        address: EffectAddress,
        effect: Effect,
        value: &Value,
        grant: &Grant,
        cancellation: Arc<AtomicBool>,
        inspection_method: Option<&'static str>,
    ) -> Result<Task, KernelError> {
        if let Effect::Apply { target, expected, recovery_format: Some(_), .. } = &effect {
            if !grant.capabilities.contains("recovery.maintenance")
                || !matches!(target, FileState::RegularFile { .. }) || expected.is_none()
            {
                return Err(KernelError::Authorization("A recovery format requires a conditional file restore by its recovery owner".into()));
            }
        }
        if address.document_revision.is_some() {
            let delete = matches!(effect, Effect::Apply { target: FileState::Missing, .. })
                && value.get("expectedJson").is_none()
                && value.get("journalBinding").is_none()
                && value.get("externalJournalBinding").is_none();
            let rename = method == "file.rename" && value["targetMustBeMissing"] == true
                && value.get("expectedFromJson").is_none() && value.get("expectedToJson").is_none();
            if !delete && !rename {
                return Err(KernelError::Operation("A document revision requires a conditional move or delete".into()));
            }
            if inspection_method.is_none() && address.lease.is_none() {
                return Err(KernelError::Operation("File leaseId is missing".into()));
            }
        }
        let root = self.admitted_file_root(&address.root, grant)?;
        if root.owning_workspace_id != address.workspace {
            return Err(KernelError::Authorization(
                "File effect workspace differs from its original root".into(),
            ));
        }
        let mut resources = Vec::new();
        let root_metadata = method == "file.apply" && matches!(address.path.as_str(), "" | ".");
        if root_metadata && !matches!(effect, Effect::Apply {
            target: FileState::Directory { .. },
            expected: Some(FileState::Directory { .. }), ..
        }) {
            return Err(KernelError::Authorization("workspace root accepts a conditional directory metadata update only".into()));
        }
        for path in address.paths() {
            let path = super::file_resources::resource_path(&root, path, grant, root_metadata)?;
            if !path_allowed(grant, &path) {
                return Err(KernelError::Authorization(
                    "File effect is outside grant scope".into(),
                ));
            }
            resources.push(FileLeaseResource {
                path,
                subtree: matches!(effect, Effect::Rename { .. } | Effect::Mkdir { .. } | Effect::Remove { recursive: true, .. }),
            });
        }
        resources.sort_by(|a, b| a.path.cmp(&b.path).then(a.subtree.cmp(&b.subtree)));
        resources.dedup();
        let lease = address.lease.clone();
        require_capability(grant, inspection_method.unwrap_or(method))?;
        let task = Task {
            receipt_input: Arc::new(file_params_value(value)),
            historical_text: super::file_operation_record::Journal::original(value).is_text_write(),
            address: Arc::new(address),
            effect: Arc::new(effect),
            text_intent: None,
            restore_binding: None,
            cancellation,
            method,
            root,
            grant: grant.clone(),
            authority: self.file_authorities.retain(grant)?,
            storage_root: self.root.clone(),
            resources,
            private_lease: lease.is_none(),
            root_metadata,
            lease_id: lease.unwrap_or_else(|| format!("file-effect:{}", Uuid::new_v4())),
        };
        task.check()?;
        Ok(task)
    }
    pub(super) fn validate_file_effect(&self, task: &Task) -> Result<Grant, KernelError> {
        task.check()?;
        let grant = task.authority.grant()?;
        let root = self.admitted_file_root(&task.root.root_id, grant)?;
        if root.canonical_root != task.root.canonical_root
            || root.execution_workspace_id != task.root.execution_workspace_id
            || root.owning_workspace_id != task.root.owning_workspace_id
        {
            return Err(KernelError::Authorization(
                "File effect root changed after admission".into(),
            ));
        }
        if self.file_effects.contains(task.operation()) {
            let lease = self.file_leases.get(&task.lease_id).ok_or_else(|| {
                KernelError::Storage("Original file executor lost its lease".into())
            })?;
            if lease.grant_id != task.grant.grant_id || lease.root_id != task.root.root_id {
                return Err(KernelError::Authorization(
                    "Original file executor lease changed owner".into(),
                ));
            }
        }
        Ok(grant.clone())
    }
    pub(super) fn retain_file_effect(
        &mut self,
        task: &Task,
        canonical: &[CanonicalFileLeaseResource],
        borrowed: bool,
    ) -> Result<(), KernelError> {
        if self.file_effects.contains(task.operation()) {
            return Err(KernelError::Operation(
                "The original file operation is still executing".into(),
            ));
        }
        if !self.try_retain_file_effect(task, canonical, borrowed)? {
            return Err(KernelError::Operation("file resource is busy".into()));
        }
        Ok(())
    }
    pub(super) fn try_retain_file_effect(
        &mut self,
        task: &Task,
        canonical: &[CanonicalFileLeaseResource],
        borrowed: bool,
    ) -> Result<bool, KernelError> {
        if self.file_effects.contains(task.operation()) {
            return Ok(false);
        }
        let grant = self.validate_file_effect(task)?;
        if borrowed {
            if task.private_lease {
                return Err(KernelError::Storage(
                    "An inner file effect must borrow its original lease".into(),
                ));
            }
            self.assert_retained_canonical_file_lease(
                &grant,
                &task.root.root_id,
                canonical,
                &task.lease_id,
            )?;
        } else if task.private_lease {
            let params: KernelFileLeaseAcquireParams = parse_file_params(
                &json!({"workspaceId":task.workspace(),"rootId":task.root.root_id,"leaseId":task.lease_id,
                "resources":task.resources.iter().map(|resource|json!({"path":resource.path,"scope":if resource.subtree {"subtree"}else{"exact"}})).collect::<Vec<_>>()}),
            )?;
            let result = self.acquire_file_lease_for(
                FileLeaseRequest {
                    params,
                    resources: task.resources.clone(),
                    canonical_resources: canonical.to_vec(),
                },
                &grant,
                None,
            )?;
            if result["status"] != "acquired" {
                return Ok(false);
            }
        } else {
            self.assert_canonical_file_lease(
                &grant,
                &task.root.root_id,
                canonical,
                Some(&task.lease_id),
            )?;
        }
        if !borrowed {
            self.retained_file_leases.insert(
                task.lease_id.clone(),
                RetainedFileLease {
                    release_requested: task.private_lease,
                },
            );
        }
        self.file_effects.insert(task.operation().into());
        Ok(true)
    }
    fn begin_file_effect(
        &mut self,
        task: &Task,
        physical: &[PathBuf],
    ) -> Result<Plan, KernelError> {
        let grant = self.validate_file_effect(task)?;
        let journal = match task.effect.as_ref() {
            Effect::Apply { expected, .. } if task.text_intent.is_none() && task.restore_binding.is_none() => {
                self.bind_file_journal(task.workspace(), &task.root.root_id, task.operation(), &grant,
                    task.address.journal.as_ref(), task.address.reservation.as_deref(), expected.as_ref())?
            }
            _ => None,
        };
        let restored_text = if let Effect::Apply { target, expected: Some(expected), recovery_format: Some(format), .. } = task.effect.as_ref() {
            let mode = if task.root.native.is_some() { varin_runtime::SourceMode::NativeWorkspace }
                else { varin_runtime::SourceMode::LiveRoot };
            self.restore_text_metadata(&grant, &task.root.root_id, &task.address.path,
                &serde_json::to_value(expected)?, &serde_json::to_value(target)?,
                Some(&serde_json::to_value(format)?), mode)?.intent
        } else { None };
        let receipt_input = file_effect_receipt_input(&task.receipt_input, task.text_intent.as_deref(),
            task.restore_binding.as_deref(), journal.as_ref(), restored_text.as_ref())?;
        let input = receipt_input.as_ref();
        let maintenance = grant.capabilities.contains("recovery.maintenance");
        if maintenance && (task.method == "file.apply" || task.document_revision().is_some()) {
            for resource in physical {
                let Some(writer) = self.active_process_writer(resource)? else { continue };
                // Replaying a completed receipt needs no writer admission. A new
                // refusal must not create a started intent or a pending checkpoint.
                if let Some(value) = self.committed_file_operation(task.operation(), task.method, input, task.workspace())? {
                    return Ok(Plan { ready: Some(value), resuming: false, _content: None, reservations: None });
                }
                return Err(KernelError::ActiveProcessWriter(writer));
            }
        }
        let (_, ready, resuming) =
            self.begin_file_operation(task.operation(), task.method, input,
                task.text_intent.as_ref().map(|text| &text.provenance), restored_text.as_ref())?;
        let mut plan = Plan {
            ready,
            resuming,
            _content: None,
            reservations: None,
        };
        if plan.ready.is_some() {
            return Ok(plan);
        }
        if maintenance && (task.method == "file.apply" || task.document_revision().is_some()) {
            plan.reservations = Some(self.recovery_file_reservations(
                task.workspace(),
                task.address.reservation.as_deref(),
            )?);
        }
        if let Effect::Apply { target, owner, record, slot, .. } = task.effect.as_ref() {
            let (owner_id, record_id, slot) = (owner.as_ref(), record.as_ref(), slot.as_ref());
            // A live, non-journalled native text commit already owns its bytes.
            // A restarted worker only inspects the original durable intent.
            if owner_id.is_none() && (task.text_intent.is_some() || resuming && task.historical_text)
                && super::file_operation_record::Journal::original(input).turn().is_none() && task.root.native.is_none()
            {
                return Ok(plan);
            }
            if record_id.is_some() || slot.is_some() {
                let FileState::RegularFile { object_hash, .. } = &target else {
                    return Err(KernelError::Authorization(
                        "only a file target can use a content record".into(),
                    ));
                };
                let mut reference = json!({"recordId":record_id,"slot":slot});
                if let Some(owner) = owner_id {
                    reference["ownerId"] = json!(owner);
                }
                self.validate_blob_read_source(&reference, object_hash, &grant.grant_id, false)?;
            } else if let Some(owner) = owner_id {
                let FileState::RegularFile { object_hash, .. } = &target else {
                    return Err(KernelError::Authorization(
                        "only a file target can consume an object owner".into(),
                    ));
                };
                self.validate_object_owners(
                    task.workspace(),
                    &grant.grant_id,
                    &BTreeMap::from([(owner.clone(), object_hash.clone())]),
                )?;
            } else if matches!(target, FileState::RegularFile { .. })
                && !grant.capabilities.contains("storage.maintenance")
                && !grant.capabilities.contains("recovery.maintenance")
                && !grant.capabilities.contains("storage.admin")
            {
                return Err(KernelError::Authorization(
                    "file apply requires an exact object owner or Host maintenance authority"
                        .into(),
                ));
            }
            if let FileState::RegularFile { object_hash, .. } = &target {
                if !self.blob_owned(object_hash, Some(task.workspace()))? {
                    return Err(KernelError::Authorization(
                        "file target object is not owned by the workspace".into(),
                    ));
                }
                plan._content = Some(self.blob_read_roots.retain(object_hash));
            }
        }
        if task.method == "file.remove" || task.method == "file.rename" {
            for resource in physical {
                self.assert_process_directory_idle(resource)?;
            }
        }
        Ok(plan)
    }
    fn record_rename_source(&self, task: &Task, source: &FileState) -> Result<(), KernelError> {
        let raw: String = self.conn.query_row(
            "SELECT result_json FROM operations WHERE operation_id=?1",
            [task.operation()],
            |row| row.get(0),
        )?;
        let mut envelope: Value = serde_json::from_str(&raw)?;
        envelope["renameSourceState"] = serde_json::to_value(source)?;
        self.conn.execute(
            "UPDATE operations SET result_json=?2 WHERE operation_id=?1",
            params![task.operation(), envelope.to_string()],
        )?;
        Ok(())
    }

    fn decide_document_effect(&mut self, task: &Task, states: &[FileState], resuming: bool) -> Result<Option<Value>, KernelError> {
        self.validate_file_effect(task)?;
        let result = self.compare_document_state(task, states, resuming)?;
        if let Some(receipt) = &result { self.finish_file_effect(task, receipt)?; }
        Ok(result)
    }

    fn compare_document_state(&self, task: &Task, states: &[FileState], resuming: bool) -> Result<Option<Value>, KernelError> {
        let source = &states[0];
        let target = states.get(1);
        if resuming {
            if matches!(source, FileState::Missing) {
                if let Some(target) = target {
                    let stored = self.operation_get(&json!({"operationId":task.operation()}))?;
                    let before = stored["result"].get("renameSourceState").cloned()
                        .map(serde_json::from_value::<FileState>).transpose()?;
                    if let Some(before) = before.as_ref().filter(|before| Self::file_state_matches(target, before)) {
                        return Ok(Some(Task::document_move_receipt(before, true)?));
                    }
                } else {
                    return Ok(Some(json!({"status":"applied","reconciled":true,"stateJson":"{\"kind\":\"missing\"}"})));
                }
            }
            return Err(KernelError::Operation("Interrupted document operation has no provable outcome; refusing replay".into()));
        }
        if *source == FileState::Missing { return Ok(Some(json!({"status":"missing"}))); }
        let revision = task.document_revision().expect("admitted document revision");
        if !super::file_resources::matches_document_revision(source, revision) {
            return Ok(Some(json!({"status":"conflict"})));
        }
        if let Some(target) = target {
            if *target != FileState::Missing { return Ok(Some(json!({"status":"target-exists"}))); }
            self.record_rename_source(task, source)?;
        }
        Ok(None)
    }

    fn decide_file_effect(
        &mut self,
        task: &Task,
        states: &[FileState],
        original_states: &[FileState],
        comparisons: &Effect,
        resuming: bool,
    ) -> Result<Option<Value>, KernelError> {
        self.validate_file_effect(task)?;
        let result = match comparisons {
            Effect::Apply { target, expected, recovery_format, .. } => {
                let current = &states[0];
                if resuming && (task.historical_text || task.text_intent.is_some()) {
                    let before = expected.as_ref().ok_or_else(|| KernelError::Storage("Missing original text state".into()))?;
                    Some(super::text_commit::evidence(before,target,current)?.ok_or_else(||KernelError::Operation("Interrupted text write: the file now has different contents".into()))?)
                } else if !resuming && task.text_intent.is_some()
                    && matches!(expected, Some(FileState::Missing))
                    && !matches!(current, FileState::Missing) {
                    Some(json!({"status":"conflict","reason":"create_target_exists","stateJson":serde_json::to_string(&original_states[0])?}))
                } else if Self::file_state_matches(current, target) && (resuming
                    || recovery_format.is_none() && task.restore_binding.is_none()
                    || expected.as_ref().is_some_and(|before| Self::file_state_matches(current, before))) {
                    Some(
                        json!({"status":"applied","reconciled":resuming,"stateJson":serde_json::to_string(&original_states[0])?}),
                    )
                } else if expected.as_ref()
                    .is_some_and(|expected| !Self::file_state_matches(current, expected))
                {
                    Some(json!({"status":"conflict","stateJson":serde_json::to_string(&original_states[0])?}))
                } else {
                    None
                }
            }
            Effect::Rename { expected_from, expected_to, target_must_be_missing } => {
                let (source, target) = (&states[0], &states[1]);
                if resuming {
                    let stored = self.operation_get(&json!({"operationId":task.operation()}))?;
                    let before = stored["result"]
                        .get("renameSourceState")
                        .cloned()
                        .map(serde_json::from_value::<FileState>)
                        .transpose()?;
                    if matches!(source, FileState::Missing)
                        && before.as_ref().is_some_and(|before| {
                            matches!(
                                before,
                                FileState::RegularFile { .. } | FileState::Symlink { .. }
                            ) && Self::file_state_matches(target, before)
                        })
                    {
                        Some(json!({"status":"renamed","reconciled":true}))
                    } else {
                        return Err(KernelError::Operation("rename needs attention: interrupted operation has no provable target; refusing replay".into()));
                    }
                } else if expected_from.as_ref()
                    .is_some_and(|expected| !Self::file_state_matches(source, expected))
                    || expected_to.as_ref()
                        .is_some_and(|expected| !Self::file_state_matches(target, expected))
                {
                    Some(
                        json!({"status":"conflict","sourceStateJson":serde_json::to_string(&original_states[0])?,"targetStateJson":serde_json::to_string(&original_states[1])?}),
                    )
                } else if matches!(source, FileState::Missing) {
                    return Err(KernelError::Operation("rename source is missing".into()));
                } else if *target_must_be_missing
                    && !matches!(target, FileState::Missing)
                {
                    Some(json!({"status":"target-exists"}))
                } else {
                    self.record_rename_source(task, source)?;
                    None
                }
            }
            _ => None,
        };
        if let Some(receipt) = &result {
            self.finish_file_effect(task, receipt)?;
        }
        Ok(result)
    }
    fn finish_file_effect(&mut self, task: &Task, result: &Value) -> Result<(), KernelError> {
        if !self.file_effects.contains(task.operation()) {
            return Err(KernelError::Storage(
                "The original file executor is no longer retained".into(),
            ));
        }
        self.finish_file_operation_owned(
            task.operation(),
            result,
            match task.effect.as_ref() { Effect::Apply { owner, .. } => owner.as_deref(), _ => None },
            Some(task.workspace()),
        )
    }
}
