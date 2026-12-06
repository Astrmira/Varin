//! Text mutation orchestration runs beside the filesystem, with metadata stages
//! returning to the sole Storage owner. Its read and apply borrow one lease.
use super::file_effects::Control;
#[cfg(test)]
use super::file_effects::Local;
use super::file_mutations::{
    located_edits, fixed_read_namespace, read_version, FileWriteArgs, FileWriteMode, TextMutation,
};
use super::file_resource_leases::{canonical_lease_path, FileLeaseRequest};
use super::file_resources::{
    parse_file_params, resolve_admitted_resource, FileState,
};
use super::*;
use crate::model::CanonicalFileLeaseResource;
use std::borrow::Cow;
use varin_runtime::catalog::journal::JournalAnchor;

struct DocumentWrite {
    expected_revision: Option<String>,
    encoding: Option<String>,
    default_encoding: Option<String>,
    edits: Option<Vec<crate::text::Edit>>,
    max_read_bytes: Option<u64>,
}

impl DocumentWrite {
    fn matches(&self, state: &FileState) -> bool {
        match (&self.expected_revision, state) {
            (None, FileState::Missing) => true,
            (Some(revision), _) => super::file_resources::matches_document_revision(state, revision),
            _ => false,
        }
    }
}

#[derive(Clone)]
pub(crate) struct Task {
    workspace: String,
    storage_root: PathBuf,
    root: FileRoot,
    operation: String,
    mutation: Arc<TextMutation>,
    grant: Grant,
    authority: Arc<super::authority_store::FileAuthority>,
    journal: Option<JournalAnchor>,
    source_mode: varin_runtime::SourceMode,
    baseline: Option<crate::tools::FixedFileSource>,
    lease: String,
    pub cancellation: Arc<AtomicBool>,
    expected_key: Option<String>,
    text_policy:Option<crate::text::Policy>,
    text_branch:Option<String>,
    live_root: Option<varin_runtime::catalog::launches::LiveRoot>,
    document: Option<Arc<DocumentWrite>>,
}
impl Task {
    pub(crate) fn with_text_branch(mut self,branch:Option<String>)->Self{self.text_branch=branch;self}

    pub(crate) fn with_text_policy(mut self,policy:Option<crate::text::Policy>)->Self{self.text_policy=policy;self}
    pub(crate) fn with_source(
        mut self,
        key: Option<String>,
        root: Option<varin_runtime::catalog::launches::LiveRoot>,
    ) -> Self {
        self.expected_key = key;
        self.live_root = root;
        self
    }
    fn check(&self) -> Result<(), KernelError> {
        if self.cancellation.load(Ordering::Acquire) {
            Err(KernelError::Cancelled)
        } else {
            Ok(())
        }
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
        self.check()?;
        let grant = self.authority.grant()?;
        let root = s.admitted_file_root(&self.root.root_id, grant)?;
        if root.canonical_root != self.root.canonical_root
            || root.owning_workspace_id != self.workspace
            || root.execution_workspace_id != self.root.execution_workspace_id
        {
            return Err(KernelError::Authorization(
                "Original text mutation source changed".into(),
            ));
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
    #[cfg(test)]
    pub(crate) fn run_local(
        &self,
        s: &mut Storage,
        dispatched: &mut bool,
    ) -> Result<Value, KernelError> {
        self.run_with(&mut Local(s), dispatched)
    }
    fn retain_content(&self, owner: &mut impl Control, bytes: &[u8], hash: &str, label: &str) -> Result<String, KernelError> {
        let operation = format!("{label}:{}", self.operation);
        let id = blob_owner_id(&operation);
        let (key, owner_id, key_operation) = (hash.to_owned(), id.clone(), operation.clone());
        let pin = self.control(owner, move |t, s| {
            t.authorize(s)?;
            if s.verified_objects.contains(&key) {
                s.record_object_owner(&owner_id, &key, Some(&t.workspace), Some(&key_operation), &t.grant.grant_id)?;
                return Ok(None);
            }
            Ok(Some(s.blob_read_roots.retain(&key)))
        })?;
        let Some(_pin) = pin else { return Ok(id) };

        let target = object_path(&self.storage_root, hash)?;
        let length = bytes.len() as u64;
        let mut stage = if target.try_exists()? {
            if hash_file(&target)? != (hash.to_owned(), length) {
                return Err(KernelError::Storage(format!("Corrupt content object {hash}")));
            }
            None
        } else {
            let (stage, mut file) = super::atomic_file::Temporary::create(&self.storage_root.join("staging"), true)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            Some(stage)
        };
        let hash = hash.to_owned();
        self.control(owner, move |t, s| {
            t.authorize(s)?;
            if let Some(stage) = stage.as_mut().filter(|_| !s.verified_objects.contains(&hash)) {
                let shard = target.parent().expect("content shard");
                if !shard.exists() {
                    fs::create_dir_all(shard)?;
                    sync_directory(&s.root.join("objects"))?;
                }
                durable_rename(&stage.path, &target)?;
                stage.moved();
                sync_directory(shard)?;
            }
            let length = i64::try_from(length).map_err(|_| KernelError::Operation("Text content is too large".into()))?;
            s.conn.execute("INSERT OR IGNORE INTO blobs(hash,byte_length) VALUES (?1,?2)", params![hash,length])?;
            s.record_object_owner(&id, &hash, Some(&t.workspace), Some(&operation), &t.grant.grant_id)?;
            s.verified_objects.insert(hash);
            Ok(id)
        })
    }
    fn run_with(
        &self,
        owner: &mut impl Control,
        dispatched: &mut bool,
    ) -> Result<Value, KernelError> {
        let mut retained = false;
        let mut provisional = Vec::<String>::new();
        let outcome=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||{
            self.check()?;
            let resource=resolve_admitted_resource(&self.root,self.mutation.path(),&self.grant,false)?;
            let canonical=CanonicalFileLeaseResource{absolute:canonical_lease_path(resource.absolute.clone())?,subtree:false};
            if let Some(root)=&self.live_root {
                if fs::canonicalize(&root.canonical_root)?!=self.root.canonical_root || root.root_id!=self.root.root_id || root.host_id!=self.grant.host_id {
                    return Err(KernelError::Authorization("Text mutation live source differs from admitted root".into()));
                }
            }
            let key=serde_json::to_string(&["file",self.grant.host_id.as_str(),canonical.absolute.to_str().ok_or_else(||KernelError::Authorization("File resource is not UTF-8".into()))?])?;
            if self.expected_key.as_ref().is_some_and(|expected|expected!=&key){
                return Err(KernelError::Authorization("Canonical file resource changed after admission".into()));
            }
            let proof=canonical.clone();
            if self.document.is_some() {
                self.control(owner,move |t,s| {
                    let grant=t.authorize(s)?;
                    s.retain_host_file_lease(&grant,&t.root.root_id,&proof,&t.lease)
                })?;
            } else {
                let waiting=self.control(owner,move |t,s|{
                    let grant=t.authorize(s)?;
                    let paths=vec![FileLeaseResource{path:t.mutation.path().into(),subtree:false}];
                    let params=parse_file_params(&json!({"workspaceId":t.workspace,"rootId":t.root.root_id,"leaseId":t.lease,
                        "resources":[{"path":t.mutation.path(),"scope":"exact"}]}))?;
                    s.queue_worker_file_lease(FileLeaseRequest{params,resources:paths,canonical_resources:vec![proof]},&grant,t.cancellation.clone())
                })?;
                waiting.recv().map_err(|_|KernelError::Storage("File lease owner disconnected".into()))??;
            }
            retained=true;
            self.check()?;
            let current=resolve_admitted_resource(&self.root,self.mutation.path(),&self.grant,false)?;
            if canonical_lease_path(current.absolute)? != canonical.absolute {
                return Err(KernelError::Authorization("Queued mutation path changed physical identity".into()));
            }
            let request_hash=if self.document.is_some(){ self.operation.clone() }
                else { hash_json(&json!(["text-mutation-v1",self.grant.grant_id,self.workspace,self.root.root_id,self.operation,self.mutation.request_identity()?]))? };
            let prior = self.control(owner, |t,s| { t.authorize(s)?; s.stored_operation(&t.operation) })?;
            if let Some(prior) = prior {
                if self.document.is_some() {
                    // The Documents receipt reader can reconcile this original
                    // operation under a new Host grant, including legacy writes.
                    return Ok(json!({"status":"existing"}));
                }
                let record = prior.file()?.filter(|record| prior.kind == "file.apply" && record.journal().hash() == Some(request_hash.as_str()))
                    .ok_or_else(|| KernelError::Operation("mutation operation identity was reused with different arguments".into()))?;
                if prior.state == "committed" {
                    return Storage::mutation_receipt(record, &self.root.root_id, self.mutation.path());
                }
                if prior.state != "started" {return Err(KernelError::Operation("mutation journal state cannot be replayed".into()));}
                // Preserve the original digest spelling during execution replay.
                let mut intent = record.into_wire()?["intent"].take();
                intent["leaseId"] = json!(self.lease);
                *dispatched=true;
                let effect=self.control(owner,move |t,s|s.prepare_file_effect("file.apply",&intent,&t.authorize(s)?,t.cancellation.clone()))?;
                let receipt=effect.run_borrowed(owner)?;
                return self.control(owner, move |t,s| s.finished_mutation_receipt(&t.operation, receipt, &t.root.root_id, t.mutation.path()));
            }
            if self.document.is_none() && !self.mutation.uses_current() && self.mutation.read_version().is_empty() {
                match fs::symlink_metadata(&resource.absolute) {
                    Ok(_) => return Ok(json!({"path":self.mutation.path(),"status":"conflict",
                        "reason":"create_target_exists"})),
                    Err(error) if error.kind()==io::ErrorKind::NotFound => {},
                    Err(error) => return Err(error.into()),
                }
                if matches!(&*self.mutation, TextMutation::Write(args) if args.mode==Some(FileWriteMode::Replace)) {
                    return Ok(json!({"path":self.mutation.path(),"status":"conflict","reason":"replace_target_missing"}));
                }
            }
            let reader=self.control(owner,|t,s|{
                let grant=t.authorize(s)?;
                let max=t.document.as_ref().and_then(|document|document.max_read_bytes);
                s.prepare_retained_mutation_read(&json!({"rootId":t.root.root_id,"path":t.mutation.path(),"offset":0,"raw":true,"leaseId":t.lease,"maxReadBytes":max}),&grant,t.cancellation.clone(),t.mutation.read_version(),t.journal.is_some())
            })?;
            let mut prepared=reader.run()?;
            let previous=prepared.bytes.take();
            let before_identity=prepared.identity.take();
            let expected=prepared.state.clone();
            self.control(owner,move |t,s|s.finish_file_read(&reader,Ok(prepared),&t.authorize(s)?))?;
            let current_version=if let Some(document)=&self.document {
                if !document.matches(&expected) {
                    return Ok(json!({"status":"conflict"}));
                }
                String::new()
            } else {
                super::file_mutations::observation_version(Some(self.mutation.read_version()),&self.root.root_id,self.mutation.path(),&expected)?
            };
            if let TextMutation::Write(args)=&*self.mutation {
                let missing=matches!(expected,FileState::Missing);
                if (args.mode==Some(FileWriteMode::Create)&&!missing)||(args.mode==Some(FileWriteMode::Replace)&&missing){
                    return Ok(json!({"path":self.mutation.path(),"status":"conflict","readVersion":current_version,
                        "reason":if missing{"replace_target_missing"}else{"create_target_exists"}}));
                }
            }
            let mut version_matches=self.document.is_some() || if self.mutation.read_version().is_empty() {
                matches!(expected,FileState::Missing)
            } else { self.mutation.raw_read_version()==current_version };
            if self.document.is_none() && !version_matches && !self.mutation.read_version().is_empty(){
                if let Some(baseline)=&self.baseline {
                    let original=self.control(owner,|t,s|{
                        t.authorize(s)?;let base=t.baseline.as_ref().expect("fixed mutation baseline");
                        s.branch_read(&json!({"branchId":base.branch_id,"revision":base.revision,"paths":[t.mutation.path()]}))
                    })?;
                    let state=original["entries"].as_array().and_then(|entries|entries.first()).and_then(|entry|entry.get("state")).cloned().unwrap_or_else(||json!({"kind":"missing"}));
                    let mut state:FileState=serde_json::from_value(state)?;
                    if super::file_mutations::observation_version(Some(self.mutation.read_version()),&fixed_read_namespace(&self.workspace,baseline),self.mutation.path(),&state)?==self.mutation.raw_read_version(){
                        #[cfg(windows)]
                        if let FileState::RegularFile{mode:Some(mode),..}=&mut state{*mode=if *mode&0o222==0{0o444}else{0o666};}
                        if let FileState::RegularFile{object_hash,..}=&mut state {
                            if super::file_content::is_range(object_hash) {
                                let hash=object_hash.clone();
                                let reader=self.control(owner,move |t,s|{
                                    let grant=t.authorize(s)?;let base=t.baseline.as_ref().expect("fixed mutation baseline");
                                    s.prepare_blob_read(&json!({"hash":hash,"branchId":base.branch_id,"revision":base.revision,"path":t.mutation.path(),"offset":0,"length":0}),&grant,t.cancellation.clone())
                                })?;
                                *object_hash=reader.content_digest()?;
                            }
                        }
                        version_matches=if self.mutation.raw_read_version().starts_with("content-v1:") {
                            read_version(&self.root.root_id,self.mutation.path(),&expected)?==read_version(&self.root.root_id,self.mutation.path(),&state)?
                        } else {Storage::file_state_matches(&expected,&state)};
                    }
                }
            }
            let changed_since_read = self.mutation.uses_current() && !self.mutation.read_version().is_empty() && !version_matches;
            if !version_matches && !self.mutation.uses_current() {
                return Ok(json!({"path":self.mutation.path(),"status":"conflict","readVersion":current_version,
                    "reason":if self.mutation.read_version().is_empty(){"create_target_exists"}else{"read_version_changed"}}));
            }
            let mode=match &expected{
                FileState::Missing=>None,FileState::RegularFile{mode,..}=>*mode,
                _=>return Err(KernelError::Operation("text mutation requires a regular file or a missing write target".into()))
            };

            if let (Some(encoding),Some(format))=(self.mutation.read_encoding(),self.mutation.source_format()){
                if crate::text::canonical(encoding).map_err(crate::text::Failure::kernel)?!=crate::text::canonical(&format.encoding).map_err(crate::text::Failure::kernel)?{
                    return Err(KernelError::Operation("sourceFormat differs from the original read interpretation; read again with the requested encoding".into()));
                }
            }
            let text_receipts=if self.document.is_some(){Default::default()}else{
                self.control(owner,|t,s| s.text_format_for_path(&t.authorize(s)?,&t.root,t.mutation.path()))?
            };
            let receipt_format=match &expected { FileState::RegularFile { object_hash, .. } => text_receipts.format(self.mutation.path(),object_hash), _ => None };
            let fallback_encoding=self.document.as_ref().and_then(|d|d.encoding.as_deref()).or_else(||self.text_policy.as_ref().and_then(|p|p.encoding(self.mutation.path())));
            let default_encoding=self.document.as_ref().and_then(|d|d.default_encoding.as_deref()).or_else(||self.text_policy.as_ref().and_then(|p|p.default_for(self.mutation.path())));
            let read_encoding = if self.mutation.uses_current() { None } else { self.mutation.read_encoding() };
            let decoded=previous.as_deref().map(|bytes|crate::text::decode(bytes,read_encoding.or_else(||self.mutation.source_format().map(|f|f.encoding.as_str())).or_else(||receipt_format.map(|f|f.encoding.as_str())).or(fallback_encoding),default_encoding)).transpose().map_err(crate::text::Failure::kernel)?;
            let empty_format=if previous.is_none() && self.document.is_none(){Some(crate::text::decode(&[],fallback_encoding,default_encoding).map_err(crate::text::Failure::kernel)?.1)}else{None};
            let mut source_format=decoded.as_ref().map(|(_,format)|format.clone()).or(empty_format);
            if let (Some(actual),Some(observed))=(&mut source_format,self.mutation.source_format().or(receipt_format)) {
                actual.source.clone_from(&observed.source);
            }
            let source_format=if self.document.is_some(){self.mutation.source_format().or(source_format.as_ref())}else{source_format.as_ref()};
            let (content,edits,normalized)=match &*self.mutation{
                TextMutation::Write(args)=>(Cow::Borrowed(args.content.as_str()),None,false),
                TextMutation::Edit(args)=>{let(content,edits,normalized)=located_edits(decoded.as_ref().map(|(text,_)|text.as_ref()).ok_or_else(||KernelError::Operation("cannot edit a missing file".into()))?,&args.edits,&args.path)?;(Cow::Owned(content),Some(edits),normalized)}
            };
            if self.document.is_none() && content.contains('\0'){return Err(KernelError::Operation("text mutation content must not contain NUL bytes".into()));}
            let (normalized,edits)=self.document.as_ref().map_or((normalized,edits.as_deref()),|d|(true,d.edits.as_deref()));
            let (content,format)=crate::text::serialize_decoded(&content,previous.as_deref(),decoded.as_ref(),source_format,self.mutation.target_format(),normalized,edits).map_err(crate::text::Failure::kernel)?;
            let hash=format!("sha256-{}", hex::encode(Sha256::digest(&content)));
            let direct = self.root.native.is_none() && (before_identity.is_some() || matches!(expected, FileState::Missing))
                && (self.document.is_some() || !self.grant.capabilities.contains("recovery.maintenance"));
            let content_owner = if self.journal.is_some() || !direct {
                let id = self.retain_content(owner,&content,&hash,"text-content")?;
                provisional.push(id.clone());
                Some(id)
            } else { None };
            let native=expected.native().map(|metadata|{
                let mut value=metadata.clone();if previous.as_deref()==Some(content.as_slice()){return value;}let now=super::workspace_metadata::Timestamp::now();
                value.modified=varin_runtime::catalog::followups::FileTimestamp{seconds:now.seconds,nanos:now.nanos};value
            });
            let target=FileState::RegularFile{object_hash:hash.clone(),byte_length:content.len() as u64,mode,native};
            let turn=self.control(owner,|t,s|{
                let grant=t.authorize(s)?;
                t.journal.as_ref().map(|anchor|s.prepare_journal_turn(&t.workspace,&t.root.root_id,anchor,t.source_mode,&grant)).transpose()
            })?;
            let mut before_owner=None;
            if let (Some(turn), Some(bytes), FileState::RegularFile{object_hash,..})=(&turn,&previous,&expected) {
                let checkpoint=turn["checkpointId"].as_str().expect("prepared checkpoint").to_owned();
                let recorded:bool=self.control(owner,move |t,s| Ok(s.conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM recovery_changes WHERE workspace_id=?1 AND checkpoint_id=?2 AND path=?3)",
                    params![t.workspace,checkpoint,t.mutation.path()],|r|r.get(0))?))?;
                if !recorded {
                    let id=self.retain_content(owner,bytes,object_hash,"journal-before")?;
                    provisional.push(id.clone());
                    before_owner=Some(id);
                }
            }
            let selected_encoding = self.mutation.target_format().and_then(|choice| choice.encoding.as_ref());
            let conversion = source_format.filter(|source| selected_encoding.is_some() && source.encoding != format.encoding)
                .map(|source| super::text_commit::EncodingChange {
                    source_encoding:source.encoding.clone(), target_encoding:format.encoding.clone(), raw_hash:hash,
                    choice_revision:self.text_policy.as_ref().and_then(|p|p.choice_revision(self.mutation.path())).unwrap_or(0),
                });
            let intent = super::text_commit::TextIntent {
                file:super::text_commit::TextFile { operation:self.operation.clone(), path:self.mutation.path().to_owned(),
                    lease:self.lease.clone(), target:target.clone(), owner:content_owner },
                provenance: super::text_commit::TextProvenance {
                grant:self.grant.grant_id.clone(), epoch:self.grant.kernel_epoch.clone(), request_hash,
                // The Documents settings owner commits explicit encoding preferences.
                explicit_encoding:self.document.is_none() && (selected_encoding.is_some() || self.mutation.source_format().is_some_and(|f| f.source=="explicit")),
                original_format:source_format.cloned(), format:format.clone(), conversion:if self.document.is_none(){conversion}else{None}, source_mode:self.source_mode,
                branch:self.text_branch.clone(), policy_root:self.text_policy.as_ref().and_then(|p|p.root.clone()),
                recovery:turn.map(|turn|super::text_commit::RecoveryIntent {turn, before_owner,
                    tool:match &*self.mutation {TextMutation::Write(_)=>"file_write",TextMutation::Edit(_)=>"file_edit"}.into() }),
                admission: None,
                },
            };
            self.check()?;
            let effect=super::file_effects::Task::for_text(&self.storage_root,&self.root,self.authority.clone(),&expected,intent,self.cancellation.clone())?;
            *dispatched=true;
            let commit=super::text_commit::TextCommit { before:expected, before_identity, target, bytes:content };
            let receipt=effect.commit_text(owner,commit,&canonical)?;
            if self.document.is_some() {
                if receipt["status"] == "conflict" {
                    return Ok(json!({"status":"conflict"}));
                }
                let state: FileState = serde_json::from_str(receipt["stateJson"].as_str()
                    .ok_or_else(|| KernelError::Storage("Document save returned no file state".into()))?)?;
                return Ok(json!({"status":"applied","state":state,"format":format}));
            }
            let mut receipt = self.control(owner, move |t,s| s.finished_mutation_receipt(&t.operation, receipt, &t.root.root_id, t.mutation.path()))?;
            if changed_since_read && receipt["status"] == "applied" {
                receipt["notice"] = json!(format!("{} had changed since you last read it; the edits were applied to its current content.", self.mutation.path()));
            }
            Ok(receipt)
        })).unwrap_or_else(|_|Err(KernelError::Storage("Text mutation worker panicked; inspect its original operation receipt".into())));
        let cleanup = self.control(owner, move |t, s| {
            if retained {
                s.finish_retained_file_lease(&t.lease);
            }
            if provisional.is_empty() {
                return Ok(());
            }
            // An accepted intent owns its target and before-image; otherwise
            // the worker releases the objects it staged.
            let intent = s.stored_operation(&t.operation)?.filter(|op| op.state == "started")
                .map(|op| op.file()).transpose()?.flatten();
            for id in provisional {
                if intent.as_ref().is_some_and(|record| record.body()["ownerId"] == id || record.journal().before_owner() == Some(id.as_str())) {
                    continue;
                }
                let _ = s.release_object_owner(
                    &json!({"ownerId":id}),
                    Some(&t.workspace),
                    &t.grant.grant_id,
                );
            }
            Ok(())
        });
        if outcome.is_ok() {
            cleanup?;
        }
        outcome
    }
}
impl Storage {
    pub(crate) fn prepare_document_write(
        &self,
        params: crate::protocol_generated::KernelFileWriteTextParams,
        grant: &Grant,
        cancellation: Arc<AtomicBool>,
    ) -> Result<Task, KernelError> {
        let root = self.admitted_file_root(&params.root_id, grant)?;
        if root.owning_workspace_id != params.workspace_id {
            return Err(KernelError::Authorization("Document workspace differs from admitted root".into()));
        }
        let path = super::file_resources::resource_path(&root, &params.path, grant, false)?;
        require_capability(grant, "file.apply")?;
        if !path_allowed(grant, &path) {
            return Err(KernelError::Authorization("Document path is outside grant scope".into()));
        }
        let invalid = |_| KernelError::Operation("Invalid document edit bounds".into());
        let edits = params.edits.map(|edits| {
            edits.into_iter().map(|edit| Ok(crate::text::Edit {
                start: usize::try_from(edit.start).map_err(invalid)?,
                end: usize::try_from(edit.end).map_err(invalid)?,
                text: edit.text,
            })).collect::<Result<Vec<_>, KernelError>>()
        }).transpose()?;
        let max_read_bytes = params.max_read_bytes.map(u64::try_from).transpose()
            .map_err(|_| KernelError::Operation("Invalid document byte limit".into()))?;
        let source_mode = if root.native.is_some() { varin_runtime::SourceMode::NativeWorkspace }
            else { varin_runtime::SourceMode::LiveRoot };
        Ok(Task {
            workspace: params.workspace_id,
            storage_root: self.root.clone(),
            root,
            operation: params.operation_id,
            mutation: Arc::new(TextMutation::Write(FileWriteArgs {
                path, read_version: String::new(), use_latest_observation: false, content: params.content,
                source_format: params.source_format,
                target_format: Some(crate::text::TargetFormat {
                    encoding: params.target_format.encoding,
                    bom: params.target_format.bom,
                    line_ending: params.target_format.line_ending,
                }),
                mode: None,
            })),
            grant: grant.clone(),
            authority: self.file_authorities.retain(grant)?,
            journal: None,
            source_mode,
            baseline: None,
            lease: params.lease_id,
            cancellation,
            expected_key: None,
            text_policy: None,
            text_branch: None,
            live_root: None,
            document: Some(Arc::new(DocumentWrite {
                expected_revision: params.expected_revision.0,
                encoding: params.encoding,
                default_encoding: params.default_encoding,
                edits,
                max_read_bytes,
            })),
        })
    }

    pub(crate) fn prepare_text_mutation(
        &self,
        workspace: &str,
        root: &str,
        operation: &str,
        mutation: &TextMutation,
        grant: &Grant,
        journal: Option<&JournalAnchor>,
        source_mode: varin_runtime::SourceMode,
        baseline: Option<&crate::tools::FixedFileSource>,
        cancellation: Arc<AtomicBool>,
    ) -> Result<Task, KernelError> {
        let admitted = self.admitted_file_root(root, grant)?;
        if admitted.owning_workspace_id != workspace {
            return Err(KernelError::Authorization(
                "Text mutation workspace differs from admitted root".into(),
            ));
        }
        let normalized = super::file_resources::resource_path(&admitted, mutation.path(), grant, false)?;
        if !path_allowed(grant, &normalized) {
            return Err(KernelError::Authorization("Text mutation path is outside grant scope".into()));
        }
        if mutation.missing_required_version() {
            return Err(KernelError::Operation("readVersion is required".into()));
        }
        let mut mutation = mutation.clone();
        match &mut mutation {
            TextMutation::Write(args) => args.path = normalized,
            TextMutation::Edit(args) => args.path = normalized,
        }
        require_capability(grant, "file.apply")?;
        Ok(Task {
            workspace: workspace.into(),
            storage_root: self.root.clone(),
            root: admitted,
            operation: operation.into(),
            mutation: Arc::new(mutation),
            grant: grant.clone(),
            authority: self.file_authorities.retain(grant)?,
            journal: journal.cloned(),
            source_mode,
            baseline: baseline.cloned(),
            lease: format!("write:{}", Uuid::new_v4()),
            cancellation,
            expected_key: None,
            text_policy:None,
            text_branch:None,
            live_root: None,
            document: None,
        })
    }
}
