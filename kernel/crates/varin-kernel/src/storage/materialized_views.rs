//! Derived physical views of immutable roots. The language supervisor owns its Run
//! references; Storage owns only this physical resource, its original tree and cleanup.
use super::file_resources::{materialize_side_path, parse_file_params};
use super::materialization::{directory_identity, Admission, DirectoryIdentity};
use super::*;
use crate::protocol_generated::{
    KernelMaterializedViewParams, KernelMaterializedViewPrepareParams,
};

const RECORD_TYPE: &str = "file.materialized-view";
fn unavailable(message: &str) -> KernelError {
    KernelError::Operation(message.into())
}
fn field<'a>(value: &'a Value, name: &str) -> Result<&'a str, KernelError> {
    value[name]
        .as_str()
        .ok_or_else(|| KernelError::Storage(format!("materialized view omitted {name}")))
}
fn record_id(view: &str) -> String {
    format!("materialized-view:{view}")
}

#[derive(Clone)]
pub(crate) struct CleanupTask {
    storage_root: PathBuf,
    pub(crate) workspace_id: String,
    pub(crate) view_id: String,
    operation_id: String,
    lease_id: String,
    paths: Vec<(PathBuf, DirectoryIdentity)>,
    expected: Option<(PathBuf, Vec<(String, PathState)>)>,
}
impl CleanupTask {
    pub(crate) fn run(&self) -> Result<(), KernelError> {
        for (path, identity) in &self.paths {
            if directory_identity(path)?.as_ref().is_some_and(|current| current != identity) {
                return Err(unavailable("Derived view cleanup directory changed; the directory was preserved"));
            }
        }
        if let Some((root, entries)) = &self.expected {
          if root.try_exists()? {
            // Published child output is the deletion boundary. Preserve any file
            // added or edited afterwards, including files excluded from capture.
            let mut actual = BTreeSet::new();
            let mut pending = vec![root.clone()];
            while let Some(directory) = pending.pop() {
                for entry in fs::read_dir(&directory)? {
                    let entry = entry?; let file = entry.path();
                    let relative = file.strip_prefix(root).map_err(|_| unavailable("Child cleanup escaped its root"))?.to_string_lossy().replace('\\', "/");
                    actual.insert(relative);
                    let metadata = fs::symlink_metadata(&file)?;
                    if metadata.is_dir() && !metadata.file_type().is_symlink() { pending.push(file); }
                }
            }
            let expected: BTreeSet<_> = entries.iter().filter(|(_, state)| !matches!(state, PathState::Missing)).map(|(path, _)| path.clone()).collect();
            if actual != expected { return Err(unavailable("Child directory contains unpublished files; cleanup preserved it")); }
            for (relative, state) in entries {
                let file = root.join(relative);
                if matches!(state, PathState::Missing) { continue; }
                let metadata = fs::symlink_metadata(&file)?;
                let same = match state {
                    PathState::RegularFile { object_hash, byte_length, mode } => metadata.is_file() && !metadata.file_type().is_symlink()
                        && super::file_resources::file_mode(&metadata) == *mode
                        && super::file_content::matches_file(&self.storage_root, object_hash, *byte_length, &file, &AtomicBool::new(false))?,
                    PathState::Directory { mode } => metadata.is_dir() && !metadata.file_type().is_symlink()
                        && mode.is_none_or(|mode| super::file_resources::file_mode(&metadata) == mode),
                    PathState::Symlink { symlink_target, .. } => metadata.file_type().is_symlink() && fs::read_link(&file)?.to_string_lossy() == *symlink_target,
                    PathState::Missing => !file.exists(), _ => false,
                };
                if !same { return Err(unavailable("Child directory changed after result publication; cleanup preserved it")); }
            }
          }
        }
        for (path, identity) in &self.paths {
            match directory_identity(path)? {
                None => continue,
                Some(current) if &current == identity => {}
                _ => {
                    return Err(unavailable(
                        "Derived view cleanup directory changed; the directory was preserved",
                    ))
                }
            }
            // The directory is owned by its materialization identity and is
            // protected by the original retained physical lease until completion.
            fs::remove_dir_all(path)?;
            if let Some(parent) = path.parent() {
                sync_directory(parent)?;
            }
        }
        Ok(())
    }
}
impl Storage {
    /// A published result and the stopped original Run authorize reclaiming only
    /// this Run's private directory through the existing physical-view GC owner.
    pub(crate) fn settle_child_environment(&mut self, value: &Value, grant: &Grant) -> Result<Value, KernelError> {
        let params: crate::protocol_generated::KernelChildEnvironmentSettleParams = parse_file_params(value)?;
        let run = grant.run_id.as_deref().ok_or_else(|| unavailable("Child environment requires its original Run"))?;
        let branch = self.branch(&params.branch_id)?;
        if grant.owning_workspace.as_deref() != Some(&branch.workspace_id) || params.workspace_id != branch.workspace_id {
            return Err(unavailable("Child environment belongs to another workspace"));
        }
        let published = self.operation_get(&json!({"operationId":params.publication_id}))?;
        if published["kind"] != "working.result.publish" || published["state"] != "committed"
            || published["result"]["branchId"] != params.branch_id || published["result"]["workspaceId"] != params.workspace_id {
            return Err(unavailable("Child environment has no published file result"));
        }
        let key = hex::encode(Sha256::digest(serde_json::to_vec(&json!([params.workspace_id, run]))?));
        let operation = format!("source-materialize:{key}");
        let receipt = self.operation_get(&json!({"operationId":operation}))?;
        if receipt.is_null() { return Ok(json!({"physical":false})); }
        if receipt["kind"] != "file.materialize" || receipt["state"] != "committed" || receipt["result"]["status"] != "materialized"
            || receipt["result"]["root"] != branch.base_root { return Err(unavailable("Child environment materialization has not settled")); }
        let id = format!("child-environment:{run}");
        if let Some(record) = self.materialized_view_record(&params.workspace_id, &id)? {
            if record["cleanupRoot"] != published["result"]["root"] { return Err(unavailable("Child result changed during environment cleanup")); }
            return Ok(json!({"physical":true,"viewId":id}));
        }
        self.save_materialized_view_record(&json!({"viewId":id,"workspaceId":params.workspace_id,
            "executionWorkspaceId":grant.execution_workspace.as_deref().unwrap_or(&params.workspace_id),
            "branchId":params.branch_id,"revision":0,"sourceRoot":branch.base_root,"cleanupRoot":published["result"]["root"],
            "directoryIdentity":receipt["result"]["directoryIdentity"],"kernelEpoch":grant.kernel_epoch,
            "ownerGrantId":grant.grant_id,"operationId":operation,"path":format!("managed/runs/{key}"),"state":"ready"}))?;
        Ok(json!({"physical":true,"viewId":id}))
    }
    pub(super) fn materialized_view_record(
        &self,
        workspace: &str,
        view: &str,
    ) -> Result<Option<Value>, KernelError> {
        self.require_native_record_owner(workspace, &record_id(view))?;
        self.conn.query_row("SELECT payload_json FROM domain_records WHERE workspace_id=?1 AND record_id=?2 AND record_type=?3",
            params![workspace,record_id(view),RECORD_TYPE], |row| row.get::<_,String>(0)).optional()?
            .map(|raw| serde_json::from_str(&raw).map_err(Into::into)).transpose()
    }
    pub(super) fn save_materialized_view_record(&self, record: &Value) -> Result<(), KernelError> {
        self.require_native_record_owner(field(record, "workspaceId")?, &record_id(field(record, "viewId")?))?;
        self.conn.execute("INSERT INTO domain_records(record_id,workspace_id,record_type,state,record_revision,payload_json,created_at,updated_at) VALUES(?1,?2,?3,?4,1,?5,?6,?6) ON CONFLICT(workspace_id,record_id) DO UPDATE SET state=excluded.state,record_revision=domain_records.record_revision+1,payload_json=excluded.payload_json,updated_at=excluded.updated_at",
            params![record_id(field(record,"viewId")?),field(record,"workspaceId")?,RECORD_TYPE,field(record,"state")?,serde_json::to_string(record)?,now_ms()])?;
        Ok(())
    }
    fn view_descriptor(&self, record: &Value) -> Value {
        json!({"viewId":record["viewId"],"branchId":record["branchId"],"revision":record["revision"],
            "sourceRoot":record["sourceRoot"],"canonicalRoot":self.root.join(record["path"].as_str().unwrap_or("")),"kernelEpoch":record["kernelEpoch"]})
    }
    fn view_container(
        &mut self,
        workspace: &str,
        execution: &str,
        grant: &Grant,
    ) -> Result<String, KernelError> {
        let result = self.file_root_register(&json!({"workspaceId":workspace,"executionWorkspaceId":execution,"canonicalRoot":self.root}),grant)?;
        Ok(field(&result, "rootId")?.into())
    }
    pub(crate) fn prepare_materialized_view(
        &mut self,
        value: &Value,
        grant: &Grant,
        cancellation: Arc<AtomicBool>,
    ) -> Result<Admission, KernelError> {
        let params: KernelMaterializedViewPrepareParams = parse_file_params(value)?;
        if params.view_id.is_empty()
            || params.revision < 0
            || !grant.path_scopes.iter().any(String::is_empty)
            || grant
                .execution_workspace
                .as_deref()
                .or(grant.owning_workspace.as_deref())
                != Some(&params.execution_workspace_id)
        {
            return Err(KernelError::Authorization(
                "Derived language view requires its original complete source environment".into(),
            ));
        }
        let branch = self.branch_read(
            &json!({"branchId":params.branch_id,"revision":params.revision,"includeEntries":false}),
        )?;
        if branch["workspaceId"] != params.workspace_id || branch["view"] != "revision" {
            return Err(KernelError::Authorization(
                "Derived language view source changed".into(),
            ));
        }
        let container =
            self.view_container(&params.workspace_id, &params.execution_workspace_id, grant)?;
        let key = hex::encode(Sha256::digest(serde_json::to_vec(&json!([
            grant.kernel_epoch,
            params.workspace_id,
            params.execution_workspace_id,
            params.view_id
        ]))?));
        let record = if let Some(mut record) =
            self.materialized_view_record(&params.workspace_id, &params.view_id)?
        {
            if record["branchId"] != params.branch_id || record["revision"] != params.revision
                || record["sourceRoot"] != branch["root"] || record["executionWorkspaceId"] != params.execution_workspace_id
                || record["state"]=="releasing" {
                return Err(KernelError::Authorization("Derived view baseline changed or is retiring".into()));
            }
            if params.view_id.starts_with("run-execution:") {
                self.validate_execution_view_grant(&record,grant)?;
                if record["state"]=="ready" {
                    return self.checked_execution_view(&record,grant).map(Admission::Complete);
                }
                if record["state"]=="preparing" && !self.materializations.contains_key(field(&record,"operationId")?) {
                    // Resume the same physical journal and directory. Only caller
                    // authority advances; neither the baseline nor operation changes.
                    record["ownerGrantId"]=json!(grant.grant_id);
                    record["kernelEpoch"]=json!(grant.kernel_epoch);
                    self.save_materialized_view_record(&record)?;
                }
            }
            if record["branchId"] != params.branch_id
                || record["revision"] != params.revision
                || record["sourceRoot"] != branch["root"]
                || record["executionWorkspaceId"] != params.execution_workspace_id
                || record["kernelEpoch"] != grant.kernel_epoch
                || record["ownerGrantId"] != grant.grant_id
                || record["state"] == "releasing"
            {
                return Err(KernelError::Authorization(
                    "Derived view identity was reused or is retiring".into(),
                ));
            }
            if record["state"] == "ready" {
                return self
                    .check_materialized_view(
                        &json!({"workspaceId":params.workspace_id,"viewId":params.view_id}),
                        grant,
                    )
                    .map(Admission::Complete);
            }
            record
        } else {
            let record = json!({"viewId":params.view_id,"workspaceId":params.workspace_id,"executionWorkspaceId":params.execution_workspace_id,
                "branchId":params.branch_id,"revision":params.revision,"sourceRoot":branch["root"],"kernelEpoch":grant.kernel_epoch,
                "ownerGrantId":grant.grant_id,"operationId":format!("materialized-view:{key}"),"rootId":container,
                "path":format!("managed/source-views/{key}"),"state":"preparing"});
            self.save_materialized_view_record(&record)?;
            record
        };
        self.prepare_materialization(&json!({"workspaceId":params.workspace_id,"rootId":container,"operationId":record["operationId"],"path":record["path"],"sourceRoot":record["sourceRoot"]}),grant,cancellation)
    }
    pub(crate) fn finish_materialized_view(
        &mut self,
        value: &Value,
        grant: &Grant,
        result: Value,
    ) -> Result<Value, KernelError> {
        let params: KernelMaterializedViewPrepareParams = parse_file_params(value)?;
        let mut record = self
            .materialized_view_record(&params.workspace_id, &params.view_id)?
            .ok_or_else(|| unavailable("Derived source view was released during preparation"))?;
        // A ready fast path returns the actual checked descriptor, not a materialization receipt.
        if record["state"] == "ready" {
            return self.check_materialized_view(
                &json!({"workspaceId":params.workspace_id,"viewId":params.view_id}),
                grant,
            );
        }
        if result["status"] != "materialized" || result["root"] != record["sourceRoot"] {
            return Err(unavailable("Derived source view materialization requires reconciliation; the source was preserved"));
        }
        let identity: DirectoryIdentity =
            serde_json::from_value(result["directoryIdentity"].clone())?;
        let target = self.root.join(field(&record, "path")?);
        if directory_identity(&target)?.as_ref() != Some(&identity) {
            return Err(unavailable(
                "Derived source view directory changed during preparation",
            ));
        }
        record["directoryIdentity"] = serde_json::to_value(identity)?;
        record["state"] = json!("ready");
        self.save_materialized_view_record(&record)?;
        self.check_materialized_view(
            &json!({"workspaceId":params.workspace_id,"viewId":params.view_id}),
            grant,
        )
    }
    pub(crate) fn check_materialized_view(
        &self,
        value: &Value,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        let params: KernelMaterializedViewParams = parse_file_params(value)?;
        let record = self
            .materialized_view_record(&params.workspace_id, &params.view_id)?
            .ok_or_else(|| {
                unavailable("Derived source view is unavailable; retry the language query")
            })?;
        if record["executionWorkspaceId"]
            != json!(grant
                .execution_workspace
                .as_deref()
                .or(grant.owning_workspace.as_deref()))
            || !grant.path_scopes.iter().any(String::is_empty)
        {
            return Err(KernelError::Authorization(
                "Derived source view belongs to another environment".into(),
            ));
        }
        if record["state"] != "ready" || record["kernelEpoch"] != grant.kernel_epoch {
            return Err(unavailable(
                "Derived source view generation is unavailable; retry the language query",
            ));
        }
        let expected: DirectoryIdentity =
            serde_json::from_value(record["directoryIdentity"].clone())?;
        if directory_identity(&self.root.join(field(&record, "path")?))?.as_ref() != Some(&expected)
        {
            return Err(unavailable(
                "Derived source view directory changed; retry after the old language process stops",
            ));
        }
        Ok(self.view_descriptor(&record))
    }
    pub(crate) fn prepare_materialized_view_release(
        &mut self,
        value: &Value,
        grant: &Grant,
    ) -> Result<Option<CleanupTask>, KernelError> {
        let params: KernelMaterializedViewParams = parse_file_params(value)?;
        let lease_id = format!("materialized-view-cleanup:{}", params.view_id);
        let already_active = self.file_leases.contains_key(&lease_id);
        let result = self.prepare_materialized_view_release_inner(value, grant);
        if let Err(error) = &result {
            if !already_active {
                self.finish_retained_file_lease(&lease_id);
            }
            if let Some(mut record) =
                self.materialized_view_record(&params.workspace_id, &params.view_id)?
            {
                record["cleanupRequested"] = json!(true);
                record["cleanupError"] = json!(error.to_string());
                self.save_materialized_view_record(&record)?;
            }
        }
        result
    }
    fn prepare_materialized_view_release_inner(
        &mut self,
        value: &Value,
        grant: &Grant,
    ) -> Result<Option<CleanupTask>, KernelError> {
        let params: KernelMaterializedViewParams = parse_file_params(value)?;
        let Some(mut record) =
            self.materialized_view_record(&params.workspace_id, &params.view_id)?
        else {
            return Ok(None);
        };
        if self.execution_view_handoff_retained(&record)? {
            return Err(unavailable("Execution view is retained by an original child source handoff"));
        }
        if record["ownerGrantId"] != grant.grant_id && record["kernelEpoch"] == grant.kernel_epoch {
            return Err(KernelError::Authorization(
                "Derived view release belongs to its original service owner".into(),
            ));
        }
        let operation_id = field(&record, "operationId")?.to_string();
        if self.materializations.contains_key(&operation_id) {
            return Err(unavailable(
                "Derived source view preparation has not stopped",
            ));
        }
        let root_id = field(&self.storage_cleanup_file_root(grant)?, "rootId")?.to_string();
        let path = field(&record, "path")?.to_string();
        let mut paths = Vec::<(String, DirectoryIdentity)>::new();
        if record["state"] == "releasing" {
            paths = serde_json::from_value(record["cleanupPaths"].clone())?;
        } else {
            let operation = self.operation_get(&json!({"operationId":operation_id}))?;
            let journal = &operation["result"];
            let identity = record
                .get("directoryIdentity")
                .filter(|v| !v.is_null())
                .or_else(|| journal.get("directoryIdentity"))
                .or_else(|| journal.get("materializationStage"));
            for (candidate, expected) in [
                (path.clone(), identity),
                (
                    materialize_side_path(&path, &operation_id, "staging"),
                    journal.get("materializationStage"),
                ),
                (
                    materialize_side_path(&path, &operation_id, "backup"),
                    journal.get("materializationOriginal"),
                ),
            ] {
                if let Some(current) = directory_identity(&self.root.join(&candidate))? {
                    let expected = expected
                        .cloned()
                        .map(serde_json::from_value::<DirectoryIdentity>)
                        .transpose()?;
                    if expected.as_ref() != Some(&current) {
                        return Err(unavailable("Derived view directory was replaced; cleanup preserved the unowned directory"));
                    }
                    paths.push((candidate, current));
                }
            }
        }
        for (path, _) in &paths {
            self.assert_process_directory_idle(&self.root.join(path))?;
        }
        // Check the original target even after it disappeared: a native writer's
        // recorded cwd remains authoritative until actual guardian stop.
        self.assert_process_directory_idle(&self.root.join(&path))?;
        let lease_id = format!("materialized-view-cleanup:{}", params.view_id);
        if self.file_leases.contains_key(&lease_id) {
            return Err(unavailable("Derived view cleanup is already active"));
        }
        let resources = paths
            .iter()
            .map(|(path, _)| FileLeaseResource {
                path: path.clone(),
                subtree: true,
            })
            .collect::<Vec<_>>();
        if !resources.is_empty() {
            self.assert_file_lease(grant, &root_id, &resources, None)?;
        }
        let canonical_resources = self.canonical_lease_resources(&root_id, &resources, grant)?;
        self.file_leases.insert(
            lease_id.clone(),
            FileLease {
                lease_id: lease_id.clone(),
                root_id,
                workspace_id: params.workspace_id.clone(),
                grant_id: grant.grant_id.clone(),
                resources,
                canonical_resources,
            },
        );
        self.retained_file_leases.insert(
            lease_id.clone(),
            super::file_resource_leases::RetainedFileLease {
                release_requested: true,
            },
        );
        record["state"] = json!("releasing");
        record["cleanupRequested"] = json!(true);
        record
            .as_object_mut()
            .expect("view record")
            .remove("cleanupError");
        record["cleanupPaths"] = serde_json::to_value(&paths)?;
        self.save_materialized_view_record(&record)?;
        Ok(Some(CleanupTask {
            storage_root: self.root.clone(),
            expected: record.get("cleanupRoot").and_then(Value::as_str).map(|root| {
                self.root_entries(root).map(|entries| (self.root.join(&path), entries))
            }).transpose()?,
            workspace_id: params.workspace_id,
            view_id: params.view_id,
            operation_id,
            lease_id,
            paths: paths
                .into_iter()
                .map(|(path, id)| (self.root.join(path), id))
                .collect(),
        }))
    }
    pub(crate) fn finish_materialized_view_release(
        &mut self,
        task: &CleanupTask,
        result: Result<(), KernelError>,
    ) -> Result<Value, KernelError> {
        self.finish_retained_file_lease(&task.lease_id);
        if let Err(error) = result {
            if let Some(mut record) =
                self.materialized_view_record(&task.workspace_id, &task.view_id)?
            {
                record["cleanupError"] = json!(error.to_string());
                self.save_materialized_view_record(&record)?;
            }
            return Err(error);
        }
        // The view is already gone. Resolve the still-owned Storage directory,
        // then append its recorded relative path (Windows verbatim paths and
        // macOS /var aliases must match the canonical roots in format evidence).
        let canonical_storage_root = fs::canonicalize(&self.root)?;
        let directory=self.materialized_view_record(&task.workspace_id,&task.view_id)?
            .and_then(|record|record["path"].as_str().map(|path|canonical_storage_root.join(path)));
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let removed = (|| {
            if let Some(directory)=directory { self.delete_directory_text_facts(&task.workspace_id,&directory)?; }
            self.conn.execute("DELETE FROM domain_records WHERE workspace_id=?1 AND record_id=?2 AND record_type=?3",params![task.workspace_id,record_id(&task.view_id),RECORD_TYPE])?;
            self.conn.execute(
                "DELETE FROM operations WHERE operation_id=?1",
                [&task.operation_id],
            )?;
            self.conn.execute(
                "DELETE FROM operation_owners WHERE operation_id=?1",
                [&task.operation_id],
            )?;
            Ok::<_, KernelError>(())
        })();
        if let Err(error) = removed {
            let _ = self.conn.execute_batch("ROLLBACK");
            return Err(error);
        }
        self.conn.execute_batch("COMMIT")?;
        Ok(json!({"viewId":task.view_id,"released":true}))
    }
    /// Old Host references cannot resurrect. Their physical writers still can
    /// delay cleanup, so the normal GC worker retries only proved-idle resources.
    pub(crate) fn obsolete_materialized_views(
        &self,
        epoch: &str,
    ) -> Result<Vec<(Value, Grant)>, KernelError> {
        let mut records = self
            .conn
            .prepare("SELECT payload_json FROM domain_records WHERE record_type=?1")?;
        let rows = records
            .query_map([RECORD_TYPE], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut result = Vec::new();
        for raw in rows {
            let record: Value = serde_json::from_str(&raw)?;
            if self.execution_view_handoff_retained(&record)? {continue;}
            let grant = self.load_grant(field(&record, "ownerGrantId")?)?;
            let execution_view=record["viewId"].as_str().is_some_and(|id|id.starts_with("run-execution:") || id.starts_with("child-environment:"));
            let run_retained=execution_view && grant.run_id.is_some()
                && self.conn.query_row("SELECT EXISTS(SELECT 1 FROM grants WHERE state='active' AND json_extract(grant_json,'$.run_id')=?1 AND json_extract(grant_json,'$.thread_id')=?2)",
                    params![grant.run_id,grant.thread_id],|row|row.get::<_,bool>(0))?;
            if (!execution_view && record["kernelEpoch"] != epoch)
                || (grant.state != crate::model::GrantState::Active && !run_retained)
                || record["cleanupRequested"] == true
            {
                result.push((
                    json!({"workspaceId":record["workspaceId"],"viewId":record["viewId"]}),
                    grant,
                ));
            }
        }
        Ok(result)
    }
    fn execution_view_handoff_retained(&self,record:&Value)->Result<bool,KernelError> {
        if record["viewId"].as_str().is_some_and(|id|id.starts_with("child-environment:")) {
            let directory=self.root.join(field(record,"path")?);
            let mut query=self.conn.prepare("SELECT o.result_json FROM operations o JOIN pins p ON p.pin_id=json_extract(o.result_json,'$.retention_pin.pin_id') WHERE o.kind='source.handoff' AND o.state='committed'")?;
            for raw in query.query_map([],|row|row.get::<_,String>(0))? {
                let handoff:Value=serde_json::from_str(&raw?)?;
                let selected=PathBuf::from(handoff["root"]["root"]["canonicalRoot"].as_str().unwrap_or(""));
                if selected.starts_with(&directory) || record["viewId"] == format!("child-environment:{}",handoff["retention_pin"]["source"]["environment_run_id"].as_str().unwrap_or("")) {return Ok(true);}
            }
            return Ok(false);
        }
        if !record["viewId"].as_str().is_some_and(|id|id.starts_with("run-execution:")) {return Ok(false)}
        Ok(self.conn.query_row("SELECT EXISTS(SELECT 1 FROM operations o JOIN pins p ON p.pin_id=json_extract(o.result_json,'$.root.pin.pin_id') WHERE o.kind='source.handoff' AND o.state='committed' AND json_extract(o.result_json,'$.root.kind')='derived' AND json_extract(o.result_json,'$.root.view_id')=?1)",
            [field(record,"viewId")?],|row|row.get(0))?)
    }
}
