//! WorkingResult publication is one Storage transaction. The original operation receipt and
//! retained root/base pins bridge capture, Catalog acknowledgement and publication without
//! recapturing a different directory or granting a caller general maintenance authority.
use super::operations::idempotent;
use super::*;

fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str, KernelError> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| KernelError::Operation(format!("{key} is required")))
}
/// Public projection excludes the original receipt's private owner provenance.
pub(crate) fn candidate_view(
    receipt: &Value,
) -> Result<varin_runtime::KernelWorkingResultCandidate, KernelError> {
    let fields = [
        "publicationId",
        "candidateOperationId",
        "workspaceId",
        "branchId",
        "root",
        "baseRoot",
        "writeRevision",
        "pinId",
        "basePinId",
    ];
    let object = fields
        .into_iter()
        .map(|key| (key.to_string(), receipt[key].clone()))
        .collect::<serde_json::Map<_, _>>();
    Ok(serde_json::from_value(Value::Object(object))?)
}
impl Storage {
    pub(super) fn require_result_scope(&self, grant_id: &str, workspace: &str) -> Result<Grant, KernelError> {
        let grant = self.load_grant(grant_id)?;
        if grant
            .owning_workspace
            .as_deref()
            .is_some_and(|id| id != workspace)
            || !grant.path_scopes.iter().any(String::is_empty)
        {
            return Err(KernelError::Authorization(
                "whole-root result publication exceeds grant scope".into(),
            ));
        }
        Ok(grant)
    }
    /// The builder is the existing bounded branch-write input stream. Its identity, complete
    /// changes and both pins commit together; a lost response is read by operation.get.
    pub(super) fn prepare_working_result(
        &mut self,
        params: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let operation = required(params, "operationId")?;
        let publication = required(params, "publicationId")?;
        if operation != format!("result-prepare:{publication}") {
            return Err(KernelError::Operation(
                "result candidate operation identity changed".into(),
            ));
        }
        let builder_id = required(params, "builderId")?;
        let builder = self.branch_write_builders.get(builder_id).ok_or_else(|| {
            KernelError::Operation("result candidate builder is unavailable".into())
        })?;
        if builder.grant_id != grant_id || builder.operation_id != operation {
            return Err(KernelError::Authorization(
                "result candidate builder belongs to another actor".into(),
            ));
        }
        let grant = self.require_result_scope(grant_id, &builder.workspace_id)?;
        let identity = json!({"operationId":operation,"publicationId":publication,
            "workspaceId":builder.workspace_id,"branchId":builder.branch_id,
            "expectedWriteRevision":builder.expected_write_revision,"expectedRoot":required(params,"expectedRoot")?,
            "changes":builder.changes});
        let prior = self.operation_get(&json!({"operationId":operation}))?;
        if prior["kind"] == "working.result.prepare" && prior["state"] == "committed" {
            Self::require_native_candidate(&prior["result"])?;
            self.validate_source_grant_owner(
                grant_id,
                required(&prior["result"], "ownerGrantId")?,
            )?;
        }
        self.branch_write_builders.remove(builder_id);
        idempotent(self, "working.result.prepare", &identity, |storage| {
            storage.check_cancelled()?;
            let branch_id = required(&identity, "branchId")?;
            let before = storage.branch(branch_id)?;
            if before.head_root != identity["expectedRoot"]
                || before.write_revision != identity["expectedWriteRevision"].as_i64().unwrap()
            {
                return Err(KernelError::Operation(
                    "working result candidate conflicts with current branch".into(),
                ));
            }
            if identity["changes"]
                .as_array()
                .is_some_and(|changes| !changes.is_empty())
            {
                let result = storage.branch_write(&identity, grant_id)?;
                if result["status"] != "committed" {
                    return Err(KernelError::Operation(
                        "working result capture changed during preparation".into(),
                    ));
                }
            }
            let branch = storage.branch(branch_id)?;
            let pin_id = format!("result-candidate:{publication}");
            let base_pin_id = format!("result-base:{publication}");
            for (id, root, revision, write_revision) in [
                (
                    &pin_id,
                    &branch.head_root,
                    branch.head_revision,
                    branch.write_revision,
                ),
                (&base_pin_id, &branch.base_root, 0, -1),
            ] {
                storage.conn.execute("INSERT INTO pins(pin_id,branch_id,workspace_id,revision,write_revision,root_hash,grant_id,ephemeral,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,0,?8)",
                    params![id,branch_id,branch.workspace_id,revision,write_revision,root,grant_id,now_ms()])?;
            }
            let mut candidate=json!({"publicationId":publication,"candidateOperationId":operation,
                "workspaceId":branch.workspace_id,"branchId":branch_id,"root":branch.head_root,
                "baseRoot":branch.base_root,"writeRevision":branch.write_revision,"pinId":pin_id,"basePinId":base_pin_id,
                "parentRef":branch.parent_ref,"ownerGrantId":grant.grant_id,"ownerThreadId":grant.thread_id,"ownerSessionId":Value::Null});
            storage.freeze_candidate_text_formats(&mut candidate)?;
            if let Some(filesystem)=storage.retain_branch_result_filesystem(publication,branch_id,grant_id)?{candidate["filesystem"]=serde_json::to_value(filesystem)?;}
            Ok(candidate)
        })
    }
    fn require_native_candidate(candidate: &Value) -> Result<(), KernelError> {
        if candidate.get("ownerSessionId").is_some_and(|value| !value.is_null()) {
            return Err(KernelError::Authorization("legacy session result candidate is not supported; stored assets were not changed".into()));
        }
        Ok(())
    }
    fn result_candidate(&self, params: &Value, grant_id: &str) -> Result<Value, KernelError> {
        let workspace = required(params, "workspaceId")?;
        let grant = self.require_result_scope(grant_id, workspace)?;
        let candidate_id = required(params, "candidateOperationId")?;
        let operation = self.operation_get(&json!({"operationId":candidate_id}))?;
        let mut candidate = operation["result"].clone();
        Self::require_native_candidate(&candidate)?;
        if operation["kind"] != "working.result.prepare"
            || operation["state"] != "committed"
            || candidate["workspaceId"] != workspace
            || candidate["branchId"] != params["branchId"]
            || candidate["candidateOperationId"] != candidate_id
        {
            return Err(KernelError::Operation(
                "working result candidate is unavailable or has another identity".into(),
            ));
        }
        self.validate_source_grant_owner(grant_id, required(&candidate, "ownerGrantId")?)?;
        for (key, actual) in [
            ("ownerThreadId", grant.thread_id.as_deref()),
        ] {
            if candidate[key]
                .as_str()
                .is_some_and(|owner| Some(owner) != actual)
                && !grant.capabilities.contains("storage.maintenance")
                && !grant.capabilities.contains("storage.admin")
            {
                return Err(KernelError::Authorization(
                    "working result candidate belongs to another actor".into(),
                ));
            }
        }
        // A prepared operation keeps its original receipt. Resolve only its
        // private metadata roots against the migrated pin graph for execution.
        if let Some(filesystem) = candidate.get_mut("filesystem") {
            for key in ["root", "baseRoot"] {
                if let Some(root) = workspace_metadata::resolve_receipt_root(&self.conn, required(filesystem, key)?)? {
                    filesystem[key] = json!(root);
                }
            }
        }
        Ok(candidate)
    }
    pub(crate) fn prepare_result_publication(
        &mut self,
        params: &Value,
        grant_id: &str,
        cancellation: Arc<AtomicBool>,
    ) -> Result<ResultPublicationAdmission, KernelError> {
        let candidate = self.result_candidate(params, grant_id)?;
        if params["operationId"] != candidate["publicationId"] {
            return Err(KernelError::Operation(
                "publication identity changed".into(),
            ));
        }
        if let Some(result) = self.operation_existing(
            required(params, "operationId")?,
            "working.result.publish",
            &hash_json(params)?,
        )? {
            return Ok(ResultPublicationAdmission::Complete(result));
        }
        self.require_candidate_pins(&candidate)?;
        let mut branch = self.branch(required(&candidate, "branchId")?)?;
        self.check_result_branch(&candidate, &branch)?;
        if candidate.get("filesystem").is_some() {
            branch.base_root = required(&candidate,"baseRoot")?.to_owned();
            branch.head_root = required(&candidate,"root")?.to_owned();
            branch.write_revision = candidate["writeRevision"].as_i64().ok_or_else(||KernelError::Storage("Native result has no boundary revision".into()))?;
            branch.parent_ref = candidate["parentRef"].as_str().map(str::to_owned);
        }
        let identity = required(&candidate, "candidateOperationId")?.to_string();
        if !self.result_publications.insert(identity) {
            return Err(KernelError::Operation(
                "result publication is already running".into(),
            ));
        }
        // The original candidate owns this small projection even if its source
        // file receipt is superseded/released before publication.
        let text_formats = candidate.get("__textFormats").cloned().map(serde_json::from_value)
            .transpose()?.unwrap_or_default();
        Ok(ResultPublicationAdmission::Work(ResultPublicationTask {
            text_formats,
            candidate,
            params: params.clone(),
            branch,
            database: self.root.join("catalog.sqlite"),
            cancellation,
        }))
    }
    fn check_result_branch(
        &self,
        candidate: &Value,
        branch: &BranchRow,
    ) -> Result<(), KernelError> {
        if candidate.get("filesystem").is_some() {
            if branch.workspace_id != candidate["workspaceId"] { return Err(KernelError::Authorization("Native result workspace identity changed".into())); }
            return self.require_candidate_pins(candidate);
        }
        if branch.workspace_id != candidate["workspaceId"]
            || branch.base_root != candidate["baseRoot"]
            || branch.head_root != candidate["root"]
            || Some(branch.write_revision) != candidate["writeRevision"].as_i64()
        {
            return Err(KernelError::Operation(
                "working result branch changed after candidate fixation".into(),
            ));
        }
        Ok(())
    }
    fn require_candidate_pins(&self, candidate: &Value) -> Result<(), KernelError> {
        for (pin_key, root_key) in [("pinId", "root"), ("basePinId", "baseRoot")] {
            let retained:bool=self.conn.query_row("SELECT EXISTS(SELECT 1 FROM pins WHERE pin_id=?1 AND branch_id=?2 AND workspace_id=?3 AND root_hash=?4 AND ephemeral=0)",
                params![required(candidate,pin_key)?,required(candidate,"branchId")?,required(candidate,"workspaceId")?,required(candidate,root_key)?],|row|row.get(0))?;
            if !retained {
                return Err(KernelError::Operation(
                    "working result candidate pin was released".into(),
                ));
            }
        }
        self.require_result_filesystem_pin(candidate)
    }
    pub(crate) fn finish_result_publication(
        &mut self,
        task: &ResultPublicationTask,
        prepared: PreparedWorkingResult,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let candidate = self.result_candidate(&task.params, grant_id)?;
        if candidate != task.candidate {
            return Err(KernelError::Operation(
                "result candidate changed during publication".into(),
            ));
        }
        if task.cancellation.load(Ordering::Acquire) {
            return Err(KernelError::Cancelled);
        }
        idempotent(self, "working.result.publish", &task.params, |storage| {
            storage.require_candidate_pins(&candidate)?;
            let branch_id = required(&candidate, "branchId")?;
            let branch = storage.branch(branch_id)?;
            storage.check_result_branch(&candidate, &branch)?;
            if branch.head_revision != task.branch.head_revision {
                return Err(KernelError::Operation(
                    "working result publication revision advanced".into(),
                ));
            }
            let published = if candidate.get("filesystem").is_some() {
                // This revision is the selected immutable boundary. Preserve
                // the active root and its newer writes throughout publication.
                let revision = branch.head_revision.checked_add(1).ok_or_else(||KernelError::Storage("Result revision overflow".into()))?;
                storage.conn.execute("INSERT INTO revisions(branch_id,revision,root_hash,operation_id,created_at) VALUES(?1,?2,?3,?4,?5)",
                    params![branch_id,revision,required(&candidate,"root")?,task.params["operationId"].as_str(),now_ms()])?;
                storage.conn.execute("UPDATE branches SET head_revision=?2,updated_at=?3 WHERE branch_id=?1",params![branch_id,revision,now_ms()])?;
                json!({"revision":revision})
            } else { storage.branch_publish(
                &json!({"operationId":task.params["operationId"],"branchId":branch_id,
                "expectedWriteRevision":branch.write_revision,"expectedRoot":branch.head_root}),
                grant_id,
            )? };
            if published["revision"] != prepared.revision {
                return Err(KernelError::Storage("result revision mismatch".into()));
            }
            storage.insert_prepared_working_result(&prepared)?;
            storage.persist_branch_text_snapshot(branch_id,prepared.revision,&prepared.text_snapshot)?;
            storage.retain_published_result_filesystem(&candidate,&prepared)?;
            Ok(prepared.receipt)
        })
    }
    pub(crate) fn release_result_publication_worker(&mut self, task: &ResultPublicationTask) {
        if let Some(id) = task.candidate["candidateOperationId"].as_str() {
            self.result_publications.remove(id);
        }
    }
    // Direct owner harnesses use the identical preparation/commit boundary. Production intercepts
    // this method in Kernel::handle and runs the task on an independent data worker.
    pub(super) fn publish_working_result(
        &mut self,
        params: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        match self.prepare_result_publication(params, grant_id, Arc::new(AtomicBool::new(false)))? {
            ResultPublicationAdmission::Complete(value) => Ok(value),
            ResultPublicationAdmission::Work(task) => {
                let result = task
                    .run()
                    .and_then(|prepared| self.finish_result_publication(&task, prepared, grant_id));
                self.release_result_publication_worker(&task);
                result
            }
        }
    }
    pub(super) fn release_working_result_candidate(
        &mut self,
        params: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let candidate = self.result_candidate(params, grant_id)?;
        if required(params, "operationId")?
            != format!(
                "result-candidate-release:{}",
                required(&candidate, "publicationId")?
            )
        {
            return Err(KernelError::Operation(
                "candidate release identity changed".into(),
            ));
        }
        if self
            .result_publications
            .contains(required(&candidate, "candidateOperationId")?)
        {
            return Err(KernelError::Operation(
                "candidate is retained by a result publication worker".into(),
            ));
        }
        idempotent(
            self,
            "working.result.candidate.release",
            params,
            |storage| {
                let count = storage.conn.execute(
                    "DELETE FROM pins WHERE pin_id IN (?1,?2) AND branch_id=?3 AND workspace_id=?4",
                    params![
                        required(&candidate, "pinId")?,
                        required(&candidate, "basePinId")?,
                        required(&candidate, "branchId")?,
                        required(&candidate, "workspaceId")?
                    ],
                )?;
                if let Some(value)=candidate.get("filesystem") {
                    let filesystem: super::workspace_results::FilesystemRevision=serde_json::from_value(value.clone())?;
                    storage.conn.execute("DELETE FROM pins WHERE pin_id=?1 AND branch_id=?2 AND workspace_id=?3 AND root_hash=?4",
                        params![filesystem.pin_id,filesystem.head.metadata_branch,required(&candidate,"workspaceId")?,filesystem.root])?;
                    storage.conn.execute("DELETE FROM pins WHERE pin_id=?1 AND branch_id=?2 AND workspace_id=?3 AND root_hash=?4",
                        params![filesystem.base_pin_id,filesystem.head.metadata_branch,required(&candidate,"workspaceId")?,filesystem.base_root])?;
                }
                Ok(json!({"released":count>0}))
            },
        )
    }
}

pub(crate) enum ResultPublicationAdmission {
    Complete(Value),
    Work(ResultPublicationTask),
}
pub(crate) struct ResultPublicationTask {
    text_formats: super::text_formats::WorkingSnapshot,
    candidate: Value,
    params: Value,
    branch: BranchRow,
    database: PathBuf,
    cancellation: Arc<AtomicBool>,
}
/// Only this module can construct a verified, serialized record. Record commit does no tree
/// traversal, body deserialization or hashing; metadata/ref insertion remains real work.
pub(crate) struct PreparedWorkingResult {
    text_snapshot: super::text_formats::BranchSnapshot,
    pub(super) workspace: String,
    pub(super) branch_id: String,
    pub(super) record_id: String,
    pub(super) revision: i64,
    pub(super) payload: String,
    pub(super) references: Vec<(String, String)>,
    receipt: Value,
}
impl ResultPublicationTask {
    pub(crate) fn run(&self) -> Result<PreparedWorkingResult, KernelError> {
        let mut difference = super::tree_diff::compare(&self.database, &self.branch.base_root,
            &self.branch.head_root, &self.cancellation)?;
        let connection = Connection::open_with_flags(&self.database,OpenFlags::SQLITE_OPEN_READ_ONLY|OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        let nodes = super::state_tree::ImmutableNodes::default();
        let reader = super::workspace_metadata::Reader {
            connection: &connection,
            cancel: &self.cancellation,
            nodes: &nodes,
        };
        let filesystem=self.candidate.get("filesystem").map(|value|serde_json::from_value::<super::workspace_results::FilesystemRevision>(value.clone())).transpose()?;
        if let Some(fs)=&filesystem{
            let attrs=super::tree_diff::compare_metadata(&self.database,&fs.base_root,&fs.root,&self.cancellation)?;
            let mut paths=super::workspace_metadata::changed_paths(&attrs);
            // Every name of a shared inode has the same attributes. Include
            // aliases selected by this exact version, never an unscoped graph.
            for path in paths.clone(){
                for(root,data)in [(&fs.base_root,&self.branch.base_root),(&fs.root,&self.branch.head_root)]{
                    let state=reader.state(data,&path)?;
                    if !matches!(state,PathState::RegularFile{..}){continue;}
                    let metadata=reader.metadata(&fs.head,root,&path,&state)?;
                    paths.extend(reader.links(&fs.head,root,metadata.binding.file_id,&path)?);
                }
            }
            for path in paths{
                let before=reader.state(&self.branch.base_root,&path)?;
                let after=reader.state(&self.branch.head_root,&path)?;
                let attrs=|root:&str,state:&PathState|->Result<Option<(u32,varin_runtime::catalog::followups::FileMetadata)>,KernelError>{
                    if matches!(state,PathState::Missing|PathState::Unsupported){Ok(None)}else{let attributes=reader.metadata(&fs.head,root,&path,state)?.attributes;Ok(Some((attributes.mode,attributes.file_metadata()?)))}
                };
                if before!=after||attrs(&fs.base_root,&before)?!=attrs(&fs.root,&after)?{
                    difference.paths.insert(path,(Some(before),Some(after)));
                }
            }
        }
        // The wire result uses an explicit root metadata entry. Empty strings
        // elsewhere retain their existing meaning of an omitted path/scope.
        difference.paths = difference.paths.into_iter().map(|(path, states)| (if path.is_empty() {".".into()} else {path}, states)).collect();
        let paths = difference.paths.keys().cloned().collect::<Vec<_>>();
        let (mut base, mut current) = (BTreeMap::new(), BTreeMap::new());
        for (path, (before, after)) in difference.paths {
            if let Some(before) = before { base.insert(path.clone(), before); }
            if let Some(after) = after { current.insert(path, after); }
        }
        let mut base_states = serde_json::Map::new();
        let mut path_states = serde_json::Map::new();
        let mut references = Vec::new();
        for path in &paths {
            if self.cancellation.load(Ordering::Acquire) {
                return Err(KernelError::Cancelled);
            }
            for (tree, prefix, states) in [
                (&base, "base", &mut base_states),
                (&current, "result", &mut path_states),
            ] {
                let state = tree.get(path).cloned().unwrap_or(PathState::Missing);
                if let Some(hash) = state.object_hash() {
                    // The retained immutable tree above owns this exact path.
                    // root_blobs is a collectable hint, not content authority.
                    let length:Option<i64>=connection.query_row("SELECT byte_length FROM blobs WHERE hash=?1",[hash],|row|row.get(0)).optional()?;
                    let present=matches!(&state,PathState::RegularFile {byte_length,..} if length.and_then(|value|u64::try_from(value).ok())==Some(*byte_length));
                    if !present {
                        return Err(KernelError::Storage(
                            "result references an unavailable captured object".into(),
                        ));
                    }
                    references.push((format!("{prefix}:{path}"), hash.to_string()));
                }
                let mut value = serde_json::to_value(&state)?;
                if let Some(fs)=&filesystem{
                    if !matches!(state,PathState::Missing|PathState::Unsupported){
                        let metadata=reader.metadata(&fs.head,if prefix=="base"{&fs.base_root}else{&fs.root},path,&state)?;
                        value["native"]=serde_json::to_value(metadata.attributes.file_metadata()?)?;
                        value["mode"]=json!(metadata.attributes.mode);
                    }
                }
                if value.get("mode").is_some_and(Value::is_null) {
                    value.as_object_mut().unwrap().remove("mode");
                }
                states.insert(path.clone(), value);
            }
        }
        let mut insertions = 0usize;
        let mut deletions = 0usize;
        for path in &paths {
            if base.get(path).and_then(PathState::object_hash) == current.get(path).and_then(PathState::object_hash) {
                continue;
            }
            let read = |state: Option<&PathState>| -> Result<Option<String>, KernelError> {
                let Some(PathState::RegularFile {
                    object_hash,
                    byte_length,
                    ..
                }) = state
                else {
                    return Ok(Some(String::new()));
                };
                let storage = self.database.parent().ok_or_else(|| KernelError::Storage("object root missing".into()))?;
                let ranged = super::file_content::is_range(object_hash);
                let bytes = if ranged { super::file_content::read_all(storage, object_hash, *byte_length, &self.cancellation)? }
                    else { std::fs::read(crate::protocol::object_path(storage, object_hash)?)? };
                if bytes.len() as u64 != *byte_length
                    || (!ranged && format!("sha256-{}", hex::encode(Sha256::digest(&bytes))) != *object_hash)
                {
                    return Err(KernelError::Storage(
                        "result object content differs from captured identity".into(),
                    ));
                }
                if bytes.contains(&0) {
                    return Ok(None);
                }
                Ok(String::from_utf8(bytes).ok())
            };
            if let (Some(before), Some(after)) = (read(base.get(path))?, read(current.get(path))?) {
                let (added, removed) = text_line_changes(&before, &after, &self.cancellation)?;
                insertions += added;
                deletions += removed;
            }
        }
        let revision = self.branch.head_revision + 1;
        let branch_id = required(&self.candidate, "branchId")?.to_string();
        let record_id = format!("working-result:{branch_id}@{revision}");
        let created_at = chrono_like_now();
        let mut document = json!({"resultRevision":revision,"branchId":branch_id,"root":self.branch.head_root,"baseRoot":self.branch.base_root,
            "changedPaths":paths,"baseStates":base_states,"pathStates":path_states,
            "diffStats":{"files":paths.len(),"insertions":insertions,"deletions":deletions},"createdAt":created_at});
        if let Some(parent) = &self.branch.parent_ref {
            document["parentRef"] = json!(parent);
        }
        let baseline: super::text_formats::BranchSnapshot = self.candidate.get("__textBaseline").cloned().map(serde_json::from_value).transpose()?.unwrap_or_default();
        let previous: super::text_formats::BranchSnapshot = self.candidate.get("__textPrevious").cloned().map(serde_json::from_value).transpose()?.unwrap_or_default();
        baseline.inherit(&mut document,"base",|path|Ok(reader.state(&self.branch.base_root,path)?.object_hash().map(str::to_owned)))?;
        previous.inherit(&mut document,"child",|path|Ok(reader.state(&self.branch.head_root,path)?.object_hash().map(str::to_owned)))?;
        self.text_formats.attach(&mut document,|selected,path| {
            let state=reader.state(if selected=="baseRoot"{&self.branch.base_root}else{&self.branch.head_root},path)?;
            let PathState::RegularFile{object_hash,byte_length,..}=state else{return Ok(None);};
            if !super::file_content::is_range(&object_hash){return Ok(Some(object_hash));}
            // Range identities hash their descriptor, not their assembled bytes.
            // Prove correspondence on this worker rather than stripping a prefix.
            let storage=self.database.parent().ok_or_else(||KernelError::Storage("object root missing".into()))?;
            let mut file=super::file_content::Reader::open(storage,&object_hash,byte_length,self.cancellation.clone())?;
            let mut digest=Sha256::new();let mut buffer=[0u8;128*1024];
            loop {if self.cancellation.load(Ordering::Acquire){return Err(KernelError::Cancelled);}let count=file.read(&mut buffer)?;if count==0{break;}digest.update(&buffer[..count]);}
            Ok(Some(format!("sha256-{}",hex::encode(digest.finalize()))))
        })?;
        let mut text_snapshot = previous.published(&self.branch.head_root,&document,|path|Ok(reader.state(&self.branch.head_root,path)?.object_hash().map(str::to_owned)))?;
        self.text_formats.apply_choice_revisions(&mut text_snapshot,&document)?;
        let payload = serde_json::to_string(&document)?;
        let receipt = json!({"publicationId":self.params["operationId"],"workspaceId":self.branch.workspace_id,"branchId":branch_id,
            "resultRevision":revision,"root":self.branch.head_root,"baseRoot":self.branch.base_root,"recordId":record_id,"createdAt":created_at});
        Ok(PreparedWorkingResult {
            text_snapshot,
            workspace: self.branch.workspace_id.clone(),
            branch_id,
            record_id,
            revision,
            payload,
            references,
            receipt,
        })
    }
}

/// Myers edit distance gives exact insertion/deletion counts without retaining a diff body.
/// Binary objects contribute file changes only, as in normal text diff statistics.
fn text_line_changes(
    before: &str,
    after: &str,
    cancel: &AtomicBool,
) -> Result<(usize, usize), KernelError> {
    let left = before.split_inclusive('\n').collect::<Vec<_>>();
    let right = after.split_inclusive('\n').collect::<Vec<_>>();
    let n = left.len() as isize;
    let m = right.len() as isize;
    let max = (n + m) as usize;
    let offset = max as isize + 1;
    let mut frontier = vec![0isize; 2 * max + 3];
    for distance in 0..=max {
        if cancel.load(Ordering::Acquire) {
            return Err(KernelError::Cancelled);
        }
        let d = distance as isize;
        for diagonal in (-d..=d).step_by(2) {
            let i = (diagonal + offset) as usize;
            let mut x = if diagonal == -d || (diagonal != d && frontier[i - 1] < frontier[i + 1]) {
                frontier[i + 1]
            } else {
                frontier[i - 1] + 1
            };
            let mut y = x - diagonal;
            while x < n && y < m && left[x as usize] == right[y as usize] {
                x += 1;
                y += 1;
            }
            frontier[i] = x;
            if x >= n && y >= m {
                return Ok((((d + m - n) / 2) as usize, ((d + n - m) / 2) as usize));
            }
        }
    }
    unreachable!("finite line edit distance")
}
