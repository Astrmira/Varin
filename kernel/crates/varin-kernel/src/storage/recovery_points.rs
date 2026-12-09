//! File-only recovery uses the same before-images, file.apply receipts and journal as edits.
use super::*;
use crate::protocol_generated::KernelFileRecoveryParams;
use serde::{Deserialize, Serialize};
use varin_runtime::catalog::journal::JournalAnchor;

pub(super) fn restored_file(file: &Value, status: &str) -> Result<Value, KernelError> {
    let mut result = json!({"path":file["path"],"status":status});
    if status == "applied" {
        let before: Value = serde_json::from_str(file["safetyJson"].as_str().ok_or_else(|| KernelError::Storage("Restore before state is missing".into()))?)?;
        let after: Value = serde_json::from_str(file["targetJson"].as_str().ok_or_else(|| KernelError::Storage("Restore target state is missing".into()))?)?;
        result["change"] = json!(if after["kind"] == "missing" { "deleted" } else if before["kind"] == "missing" { "created" } else { "updated" });
    }
    Ok(result)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RecoveryPointsArgs {
    pub operation: Option<String>,
    pub point: Option<String>,
    pub paths: Option<Vec<String>>,
    pub cursor: Option<usize>,
    pub limit: Option<usize>,
    pub references: Option<bool>,
    pub operations: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileRestoreArgs {
    pub point: Option<String>,
    pub undo: Option<String>,
    pub paths: Option<Vec<String>>,
    pub overwrite_paths: Option<Vec<String>>,
    /// Host editor observations; omitted from the model's tool schema.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_paths: Option<BTreeMap<String, String>>,
}

fn same_restore_selection(stored: &Value, args: &FileRestoreArgs) -> Result<bool, KernelError> {
    let mut previous = stored.clone();
    let mut current = serde_json::to_value(args)?;
    for value in [&mut previous, &mut current] {
        if let Some(fields) = value.as_object_mut() { fields.remove("blockedPaths"); }
    }
    Ok(previous == current)
}

#[derive(Clone)]
struct Change {
    checkpoint: String,
    sequence: i64,
    run: String,
    path: String,
    before: Value,
    after: Value,
    before_format: Option<Value>,
    after_format: Option<Value>,
    created_at: String,
    state: String,
    source_run: String,
}

fn round_ref(run: &str) -> String {
    format!("r{}", &hex::encode(Sha256::digest(run.as_bytes()))[..12])
}

impl Storage {
    pub(crate) fn recovery_statistics(
        &self,
        workspace: &str,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        Self::require_recovery_workspace(grant, workspace)?;
        let mut retained = BTreeMap::new();
        let mut statement = self.conn.prepare("SELECT hash,byte_length FROM blobs WHERE hash IN (SELECT DISTINCT object_hash FROM recovery_refs WHERE workspace_id=?1)")?;
        for row in statement.query_map([workspace], |row| Ok((row.get::<_,String>(0)?,row.get::<_,i64>(1)?)))? {
            let (hash, length) = row?;
            let length = u64::try_from(length).map_err(|_| KernelError::Storage("Invalid retained content length".into()))?;
            if super::file_content::is_range(&hash) {
                let version = super::file_content::Version::load(&self.root, &hash)?;
                // Count shared backing objects once, and descriptor bytes rather
                // than charging a complete logical file for every small edit.
                retained.extend(version.dependencies());
                retained.insert(hash.clone(), fs::metadata(super::file_content::path(&self.root, &hash)?)?.len());
            } else { retained.insert(hash, length); }
        }
        let bytes = retained.values().try_fold(0u64, |sum, length| sum.checked_add(*length))
            .ok_or_else(|| KernelError::Storage("Retained content size overflow".into()))?;
        Ok(json!({"objectCount":retained.len(),"byteLength":bytes,"scope":"workspace"}))
    }

    fn named_file_points(
        &self,
        workspace: &str,
        root: &str,
        thread: &str,
        grant: &Grant,
    ) -> Result<Vec<Value>, KernelError> {
        let mut query=self.conn.prepare("SELECT o.operation_id,o.data_json,c.created_at,c.sequence
            FROM recovery_operations o JOIN recovery_checkpoints c ON c.workspace_id=o.workspace_id AND c.execution_id=o.operation_id
            WHERE o.workspace_id=?1 AND o.thread_id=?2 AND o.kind='file-point' AND o.state='complete' AND json_extract(o.data_json,'$.rootId')=?3")?;
        let rows = query
            .query_map(params![workspace, thread, root], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter().map(|(id,data,created,sequence)|{
            let data:Value=serde_json::from_str(&data)?;
            let row=self.read_recovery_operation(workspace,&id,None)?;
            let paths=row["files"].as_array().into_iter().flatten().filter_map(|file|file["path"].as_str())
                .filter(|path|path_allowed(grant,path)).collect::<Vec<_>>();
            let point=format!("p{}",&hex::encode(Sha256::digest(id.as_bytes()))[..12]);
            Ok(json!({"id":point,"before":point,"after":point,"runId":id,"sourceRunId":data["sourceRunId"],
                "label":data["name"],"createdAt":created,"sequence":sequence,"state":"ready","paths":paths,"byteLength":row["files"].as_array().into_iter().flatten().filter(|file|file["path"].as_str().is_some_and(|p|path_allowed(grant,p))).filter_map(|file|serde_json::from_str::<Value>(file["targetJson"].as_str()?).ok()).filter_map(|state|state["byteLength"].as_u64()).sum::<u64>()}))
        }).collect()
    }

    fn file_point_targets(
        &self,
        workspace: &str,
        root: &str,
        thread: &str,
        changes: &[Change],
        point: &str,
        anchor: Option<&JournalAnchor>,
        paths: Option<&[String]>,
        grant: &Grant,
    ) -> Result<BTreeMap<String, (Value, Value, Option<Value>)>, KernelError> {
        if !point.starts_with('p') {
            return Self::point_targets(changes, point, anchor, paths);
        }
        let named = self
            .named_file_points(workspace, root, thread, grant)?
            .into_iter()
            .find(|p| p["id"] == point)
            .ok_or_else(|| KernelError::Operation("Named recovery point is unavailable".into()))?;
        let row =
            self.read_recovery_operation(workspace, named["runId"].as_str().unwrap(), None)?;
        let mut targets = BTreeMap::new();
        for file in row["files"].as_array().into_iter().flatten() {
            let path = file["path"].as_str().unwrap();
            if !path_allowed(grant, path)
                || paths.is_some_and(|paths| !paths.iter().any(|p| p == path))
            {
                continue;
            }
            let state: Value = serde_json::from_str(file["targetJson"].as_str().unwrap())?;
            targets.insert(path.to_string(), (state.clone(), state, row["data"]["textFormats"].get(path).cloned()));
        }
        for change in changes
            .iter()
            .filter(|c| paths.is_none_or(|paths| paths.contains(&c.path)))
        {
            targets
                .entry(change.path.clone())
                .or_insert_with(|| (change.after.clone(), change.before.clone(),change.before_format.clone()))
                .0 = change.after.clone();
        }
        Ok(targets)
    }

    pub(super) fn prepare_named_point_metadata(&self,workspace:&str,root:&str,thread:&str,point:&super::recovery_file_tasks::NamedPoint,grant:&Grant)->Result<Option<Vec<String>>,KernelError>{
        let changes = self.point_changes(workspace, root, thread, grant)?;
        let existing = self.recovery_operation_get(workspace, &point.operation, grant)?;
        if !existing.is_null()
            && (existing["kind"] != "file-point"
                || existing["threadId"] != thread
                || existing["data"]["rootId"] != root
                || existing["data"]["name"] != point.name
                || existing["data"]["sourceRunId"] != point.source_run)
        {
            return Err(KernelError::Operation(
                "Named point operation changed".into(),
            ));
        }
        Ok(existing.is_null().then(||changes.iter().map(|change|change.path.clone()).collect::<BTreeSet<_>>().into_iter().collect()))
    }
    pub(super) fn commit_named_point_metadata(&mut self,workspace:&str,root:&str,thread:&str,point:&super::recovery_file_tasks::NamedPoint,files:Option<Vec<super::recovery::RecoveryFileRegistration>>,grant:&Grant)->Result<Value,KernelError>{
        let (operation, source, name) = (&point.operation, &point.source_run, &point.name);
        if let Some(files)=files {
            let formats:serde_json::Map<String,Value>=files.iter().filter_map(|file|Some((file.file.path.clone(),file.receipt.get("textFormat")?.clone()))).collect();
            self.create_local_recovery_operation(super::recovery::LocalRecoveryOperation {
                workspace, operation, thread, kind: "file-point", state: "planned",
                data: json!({"rootId":root,"sourceRunId":source,"name":name,"textFormats":formats}), files: &files,
            }, grant)?;
        }
        let checkpoint = self.create_local_recovery_checkpoint(workspace, format!("point-label:{operation}"), name, grant)?;
        self.conn.execute(
            "UPDATE recovery_checkpoints SET execution_id=?3 WHERE workspace_id=?1 AND id=?2",
            params![workspace, checkpoint["id"].as_str(), operation],
        )?;
        let row = self.recovery_operation_get(workspace, operation, grant)?;
        if row["state"] != "complete" {
            let revision = row["revision"].as_i64()
                .ok_or_else(|| KernelError::Storage("recovery operation revision is missing".into()))?;
            self.complete_local_recovery_operation(workspace, operation, revision, "complete", &json!({"checkpointId":checkpoint["id"]}), grant)?;
        }
        Ok(json!({"points":self.named_file_points(workspace,root,thread,grant)?}))
    }

    pub(crate) fn release_file_point(
        &mut self,
        params: &KernelFileRecoveryParams,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        let workspace = &params.workspace_id;
        let root = &params.root_id;
        let thread = &params.thread_id;
        if let Some(operation) = params.operation_id.as_deref() {
            self.recovery_operation_owner(workspace, operation, grant)?;
        }
        let point = params.arguments.get("point")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("Recovery point is required".into()))?;
        let changes = self.point_changes(workspace, root, thread, grant)?;
        let named = self.named_file_points(workspace, root, thread, grant)?;
        if let Some(found) = named.iter().find(|p| p["id"] == point) {
            let id = found["runId"].as_str().unwrap();
            self.conn.execute_batch("BEGIN IMMEDIATE")?;
            let result = (|| {
                self.conn.execute(
                    "DELETE FROM recovery_checkpoints WHERE workspace_id=?1 AND execution_id=?2",
                    params![workspace, id],
                )?;
                self.release_local_recovery_operation(workspace, id, grant)
            })();
            match result {
                Ok(_) => self.conn.execute_batch("COMMIT")?,
                Err(error) => {
                    let _ = self.conn.execute_batch("ROLLBACK");
                    return Err(error);
                }
            };
            return self.prune_released_file_points(workspace, root, thread, grant);
        }
        let reference = point.split(':').next().unwrap_or(point);
        let selected = changes
            .iter()
            .filter(|c| round_ref(&c.run) == reference)
            .collect::<Vec<_>>();
        if selected.is_empty() {
            return Ok(json!({"released":false}));
        }
        if selected.iter().any(|c| c.state == "pending") {
            return Err(KernelError::Operation(
                "This round is still using its recovery record".into(),
            ));
        }
        let run = &selected[0].run;
        // Removing a point hides it immediately. Shared journal records remain until
        // older retained points no longer need their expected states and new paths.
        self.create_local_recovery_operation(super::recovery::LocalRecoveryOperation {
            workspace, operation: &format!("release-point:{root}:{thread}:{run}"), thread,
            kind: "file-point-release", state: "complete", data: json!({"rootId":root,"runId":run}), files: &[],
        }, grant)?;
        self.prune_released_file_points(workspace, root, thread, grant)
    }

    fn prune_released_file_points(
        &mut self,
        workspace: &str,
        root: &str,
        thread: &str,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        let changes = self.point_changes(workspace, root, thread, grant)?;
        let named = self.named_file_points(workspace, root, thread, grant)?;
        let hidden = self.released_file_rounds(workspace, root, thread)?;
        let first_retained = changes
            .iter()
            .filter(|c| !hidden.contains(&c.run))
            .map(|c| c.sequence)
            .min();
        let first_named = named.iter().filter_map(|p| p["sequence"].as_i64()).min();
        let boundary = first_retained
            .into_iter()
            .chain(first_named)
            .min()
            .unwrap_or(i64::MAX);
        let checkpoints = {
            let mut query=self.conn.prepare("SELECT t.checkpoint_id,t.run_id,c.sequence FROM recovery_turns t
                JOIN recovery_checkpoints c ON c.workspace_id=t.workspace_id AND c.id=t.checkpoint_id
                WHERE t.workspace_id=?1 AND json_extract(t.conversation_json,'$.threadId')=?2 AND json_extract(t.file_target_json,'$.rootId')=?3")?;
            let rows = query
                .query_map(params![workspace, thread, root], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows.into_iter()
                .filter(|(_, run, sequence)| {
                    hidden.contains(run)
                        && *sequence < boundary
                        && !named.iter().any(|point| point["sourceRunId"] == *run)
                })
                .map(|(id, _, _)| id)
                .collect::<Vec<_>>()
        };
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| {
            for id in &checkpoints {
                self.conn.execute("DELETE FROM recovery_refs WHERE workspace_id=?1 AND owner_kind='change' AND owner_id IN (SELECT 'change:'||checkpoint_id||':'||path FROM recovery_changes WHERE workspace_id=?1 AND checkpoint_id=?2)",params![workspace,id])?;
                self.conn.execute(
                    "DELETE FROM recovery_changes WHERE workspace_id=?1 AND checkpoint_id=?2",
                    params![workspace, id],
                )?;
                self.conn.execute(
                    "DELETE FROM recovery_turns WHERE workspace_id=?1 AND checkpoint_id=?2",
                    params![workspace, id],
                )?;
                self.conn.execute(
                    "DELETE FROM recovery_checkpoints WHERE workspace_id=?1 AND id=?2",
                    params![workspace, id],
                )?;
            }
            Ok::<_, KernelError>(json!({"released":true,"checkpoints":checkpoints.len()}))
        })();
        match result {
            Ok(value) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(value)
            }
            Err(error) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    fn released_file_rounds(
        &self,
        workspace: &str,
        root: &str,
        thread: &str,
    ) -> Result<BTreeSet<String>, KernelError> {
        let mut query=self.conn.prepare("SELECT json_extract(data_json,'$.runId') FROM recovery_operations WHERE workspace_id=?1 AND thread_id=?2 AND kind='file-point-release' AND json_extract(data_json,'$.rootId')=?3")?;
        let rows = query
            .query_map(params![workspace, thread, root], |r| r.get::<_, String>(0))?
            .collect::<Result<BTreeSet<_>, _>>()?;
        Ok(rows)
    }

    fn point_changes(
        &self,
        workspace: &str,
        root: &str,
        thread: &str,
        grant: &Grant,
    ) -> Result<Vec<Change>, KernelError> {
        Self::require_recovery_file_scope(grant, workspace, thread)?;
        self.admitted_file_root(root, grant)?;
        let mut query = self.conn.prepare(
            "SELECT c.sequence,t.run_id,d.path,d.before_json,d.after_json,c.created_at,t.status,json_extract(t.file_target_json,'$.runId'),c.id,d.mutation_id
             FROM recovery_checkpoints c JOIN recovery_turns t ON t.workspace_id=c.workspace_id AND t.checkpoint_id=c.id
             JOIN recovery_changes d ON d.workspace_id=c.workspace_id AND d.checkpoint_id=c.id
             WHERE c.workspace_id=?1 AND json_extract(t.conversation_json,'$.threadId')=?2
               AND json_extract(t.file_target_json,'$.rootId')=?3 ORDER BY c.sequence,d.path")?;
        let rows = query
            .query_map(params![workspace, thread, root], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, String>(8)?,
                    r.get::<_, Option<String>>(9)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter()
            .filter(|row| path_allowed(grant, &row.2))
            .map(|row| {
                let before:Value=serde_json::from_str(&row.3)?;
                let after:Value=row.4.as_ref().map(|v|serde_json::from_str(v)).transpose()?.unwrap_or(Value::Null);
                let mut metadata=json!({"workspaceId":workspace,"checkpointId":row.8,"path":row.2,"mutationId":row.9,"before":before,"after":after});
                self.enrich_recovery_text_formats(&mut metadata)?;
                Ok(Change {
                    before_format:metadata.get("beforeFormat").cloned(),
                    after_format:metadata.get("afterFormat").cloned(),
                    checkpoint: row.8,
                    sequence: row.0,
                    run: row.1,
                    path: row.2,
                    before: serde_json::from_str(&row.3)?,
                    after: row
                        .4
                        .map(|v| serde_json::from_str(&v))
                        .transpose()?
                        .unwrap_or(Value::Null),
                    created_at: row.5,
                    state: row.6,
                    source_run: row.7,
                })
            })
            .collect()
    }

    fn point_targets(
        changes: &[Change],
        point: &str,
        anchor: Option<&JournalAnchor>,
        paths: Option<&[String]>,
    ) -> Result<BTreeMap<String, (Value, Value, Option<Value>)>, KernelError> {
        let (reference, position) = point.rsplit_once(':').ok_or_else(|| {
            KernelError::Operation("Use a point's before/after reference or current:before".into())
        })?;
        if !matches!(position, "before" | "after") {
            return Err(KernelError::Operation(
                "Recovery point position must be before or after".into(),
            ));
        }
        let run = if reference == "current" {
            anchor
                .map(|a| a.run_id.clone())
                .ok_or_else(|| KernelError::Operation("Current round is unavailable".into()))?
        } else {
            let runs = changes
                .iter()
                .filter(|c| round_ref(&c.run) == reference)
                .map(|c| c.run.clone())
                .collect::<BTreeSet<_>>();
            if runs.len() != 1 {
                return Err(KernelError::Operation(
                    "Recovery point is unavailable".into(),
                ));
            }
            runs.into_iter().next().unwrap()
        };
        let boundary = changes.iter().filter(|c| c.run == run).map(|c| c.sequence);
        let boundary = boundary.min();
        let Some(boundary) = boundary else {
            if reference == "current" {
                return Ok(BTreeMap::new());
            }
            return Err(KernelError::Operation(
                "Recovery point has no recorded files".into(),
            ));
        };
        let mut targets = BTreeMap::new();
        for change in changes
            .iter()
            .filter(|c| c.sequence >= boundary && paths.is_none_or(|p| p.contains(&c.path)))
        {
            let (target,format) = if position == "after" && change.run == run {
                (change.after.clone(),change.after_format.clone())
            } else {
                (change.before.clone(),change.before_format.clone())
            };
            let entry = targets
                .entry(change.path.clone())
                .or_insert_with(|| (change.after.clone(), target,format));
            if position == "after" && change.run == run {
                entry.1 = change.after.clone();
                entry.2 = change.after_format.clone();
            }
            // Latest recorded content is the expected current state. A gap is reported
            // per file; it does not prevent other recorded files from being restored.
            entry.0 = change.after.clone();
        }
        Ok(targets)
    }

    pub(crate) fn file_recovery_points(
        &mut self,
        workspace: &str,
        root: &str,
        thread: &str,
        args: &RecoveryPointsArgs,
        anchor: Option<&JournalAnchor>,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        if let Some(operation) = &args.operation {
            return self.reconcile_file_restore(workspace, root, thread, operation, grant);
        }
        if args.operations == Some(true) {
            Self::require_recovery_file_scope(grant, workspace, thread)?;
            self.admitted_file_root(root, grant)?;
            let cursor = args.cursor.unwrap_or(0);
            let limit = args.limit.unwrap_or(20);
            if limit == 0 {
                return Err(KernelError::Operation("limit must be positive".into()));
            }
            let mut operations = self.file_restore_operations(
                workspace,
                root,
                thread,
                cursor,
                limit.saturating_add(1),
                grant,
            )?;
            let more = operations.len() > limit;
            operations.truncate(limit);
            return Ok(
                json!({"operations":operations,"nextCursor":if more {Some(cursor.saturating_add(limit))}else{None}}),
            );
        }
        let changes = self.point_changes(workspace, root, thread, grant)?;
        if let Some(point) = &args.point {
            let targets = self.file_point_targets(
                workspace,
                root,
                thread,
                &changes,
                point,
                anchor,
                args.paths.as_deref(),
                grant,
            )?;
            let named = if args.references == Some(true) && point.starts_with('p') {
                self.named_file_points(workspace, root, thread, grant)?
                    .into_iter()
                    .find(|value| value["id"] == *point)
            } else {
                None
            };
            let files=targets.into_iter().map(|(path,(expected,target,format))|{
                let mut value=json!({"path":path,"expected":expected,"target":target});
                if let Some(format)=format{value["textFormat"]=format;}
                if args.references==Some(true) {
                    if let Some(hash)=target["objectHash"].as_str() {
                        let source=changes.iter().filter(|change|change.path==path).find_map(|change|{
                            ["before","after"].into_iter().find(|slot|(if *slot=="before" {&change.before}else{&change.after})["objectHash"]==hash)
                                .map(|slot|json!({"recordId":format!("change:{}:{path}",change.checkpoint),"slot":slot}))
                        }).or_else(||named.as_ref().map(|named|json!({"recordId":format!("operation-file:{}:{path}",named["runId"].as_str().unwrap()),"slot":"target"})));
                        value["targetSource"]=source.unwrap_or(Value::Null);
                    }
                }
                value
            }).collect::<Vec<_>>();
            return Ok(json!({"point":point,"files":files,"coverage":"recorded-files"}));
        }
        let mut groups: BTreeMap<String, Value> = BTreeMap::new();
        let mut round_files: BTreeMap<(String, String), (Value, Value)> = BTreeMap::new();
        for change in &changes {
            let entry=groups.entry(change.run.clone()).or_insert_with(||json!({
                "id":round_ref(&change.run),"runId":change.run,"sourceRunId":change.source_run,"before":format!("{}:before",round_ref(&change.run)),
                "after":format!("{}:after",round_ref(&change.run)),"createdAt":change.created_at,"sequence":change.sequence,
                "state":change.state,"paths":[],"byteLength":0
            }));
            if change.state == "incomplete" {
                entry["state"] = json!("incomplete");
            }
            round_files
                .entry((change.run.clone(), change.path.clone()))
                .or_insert_with(|| (change.before.clone(), change.after.clone()))
                .1 = change.after.clone();
            let paths = entry["paths"].as_array_mut().unwrap();
            if change.before != change.after && !paths.contains(&json!(change.path)) {
                paths.push(json!(change.path));
            }
        }
        for (run, point) in &mut groups {
            let changed = round_files
                .iter()
                .filter(|((owner, _), (before, after))| owner == run && before != after);
            let files = changed
                .map(|((_, path), (before, after))| {
                    (
                        path.clone(),
                        before["byteLength"]
                            .as_u64()
                            .unwrap_or(0)
                            .max(after["byteLength"].as_u64().unwrap_or(0)),
                    )
                })
                .collect::<Vec<_>>();
            point["paths"] = json!(files.iter().map(|(path, _)| path).collect::<Vec<_>>());
            point["byteLength"] = json!(files.iter().map(|(_, bytes)| bytes).sum::<u64>());
        }
        let hidden = self.released_file_rounds(workspace, root, thread)?;
        let mut points = groups
            .into_iter()
            .filter(|(run, _)| !hidden.contains(run))
            .map(|(_, point)| point)
            .collect::<Vec<_>>();
        points.extend(self.named_file_points(workspace, root, thread, grant)?);
        points.sort_by_key(|v| std::cmp::Reverse(v["sequence"].as_i64().unwrap_or(0)));
        let cursor = args.cursor.unwrap_or(0);
        let limit = args.limit.unwrap_or(20);
        if limit == 0 {
            return Err(KernelError::Operation("limit must be positive".into()));
        }
        let next = cursor.saturating_add(limit);
        let more = next < points.len();
        let operations = self.file_restore_operations(workspace, root, thread, 0, limit, grant)?;
        Ok(
            json!({"points":points.into_iter().skip(cursor).take(limit).collect::<Vec<_>>(),"nextCursor":if more {Some(next)} else {None},"operations":operations}),
        )
    }

    fn file_restore_operations(
        &self,
        workspace: &str,
        root: &str,
        thread: &str,
        cursor: usize,
        limit: usize,
        grant: &Grant,
    ) -> Result<Vec<Value>, KernelError> {
        let operations={
            let mut query=self.conn.prepare("SELECT operation_id,state,data_json,result_json,created_at FROM recovery_operations WHERE workspace_id=?1 AND thread_id=?2 AND kind='file-restore' AND json_extract(data_json,'$.rootId')=?3 ORDER BY rowid DESC LIMIT ?4 OFFSET ?5")?;
            let rows=query.query_map(params![workspace,thread,root,limit as i64,cursor as i64],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?)))?.collect::<Result<Vec<_>,_>>()?;
            rows
        }.into_iter().map(|(id,state,data,result,created)| {
            let data:Value=serde_json::from_str(&data)?;
            let mut value:Value=result.map(|r|serde_json::from_str(&r)).transpose()?.unwrap_or_else(||json!({"operationId":id,"status":"pending","files":[],"appliedPaths":[],"conflictPaths":[]}));
            if state!="complete" {value["status"]=json!("pending");}
            value["sourceRunId"]=data["journal"]["fileTarget"]["runId"].as_str().or(data["runId"].as_str()).map(Value::from).unwrap_or(Value::Null);
            value["createdAt"]=json!(created);
            for field in ["appliedPaths","conflictPaths"] {
                if let Some(paths)=value[field].as_array_mut() {paths.retain(|path|path.as_str().is_some_and(|p|path_allowed(grant,p)));}
            }
            if let Some(files)=value["files"].as_array_mut() {files.retain(|file|file["path"].as_str().is_some_and(|p|path_allowed(grant,p)));}
            Ok::<_,KernelError>(value)
        }).collect::<Result<Vec<_>,_>>()?;
        Ok(operations)
    }


    pub(super) fn restore_journal(
        &mut self,
        workspace: &str,
        root: &str,
        thread: &str,
        operation: &str,
        anchor: Option<&JournalAnchor>,
        mode: varin_runtime::SourceMode,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        if let Some(anchor) = anchor {
            return self.prepare_journal_turn(workspace, root, anchor, mode, grant);
        }
        let original:Option<(String,String)>=self.conn.query_row(
            "SELECT file_target_json,conversation_json FROM recovery_turns WHERE workspace_id=?1 AND json_extract(file_target_json,'$.rootId')=?2 AND json_extract(conversation_json,'$.threadId')=?3 ORDER BY rowid DESC LIMIT 1",
            params![workspace,root,thread],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        let (target, conversation) = original.ok_or_else(|| {
            KernelError::Operation("Original file journal source is unavailable".into())
        })?;
        let target: Value = serde_json::from_str(&target)?;
        let conversation: varin_runtime::RecoveryConversation = serde_json::from_str(&conversation)?;
        let execution = format!("restore:{operation}");
        let turn = self.start_local_recovery_turn(super::recovery::LocalRecoveryTurn {
            operation: format!("restore-turn:{operation}"), workspace, execution: &execution,
            conversation: &conversation, file_target: &target, run: Some(&execution),
            entry: operation, worker: "user", generation: Some(0),
        }, grant)?;
        self.conn.execute(
            "UPDATE recovery_checkpoints SET source='restore' WHERE workspace_id=?1 AND id=?2",
            params![workspace, turn["checkpointId"].as_str()],
        )?;
        Ok(
            json!({"workspaceId":workspace,"executionId":execution,"checkpointId":turn["checkpointId"],"conversation":conversation,"fileTarget":target,"runId":execution,"synthetic":true}),
        )
    }

    pub(crate) fn restore_recorded_files(&mut self,workspace:&str,root:&str,thread:&str,operation:&str,args:&FileRestoreArgs,
        anchor:Option<&JournalAnchor>,mode:varin_runtime::SourceMode,grant:&Grant,dispatched:&mut bool)->Result<Value,KernelError>{
        let task=self.prepare_recovery_file_task(workspace,root,thread,super::recovery_file_tasks::Action::Restore{operation:operation.into(),args:args.clone()},
            anchor,mode,grant,self.cancellation.clone().unwrap_or_else(||Arc::new(AtomicBool::new(false))))?;
        task.run_local(self,dispatched)
    }
    pub(super) fn prepare_restore_metadata(&mut self,workspace:&str,root:&str,thread:&str,operation:&str,args:&FileRestoreArgs,
        anchor:Option<&JournalAnchor>,grant:&Grant)->Result<super::recovery_file_tasks::RestorePlan,KernelError>{
        if args.point.is_some() && args.undo.is_some() {
            return Err(KernelError::Operation("Provide point or undo".into()));
        }
        let resume = args.point.is_none() && args.undo.is_none();
        Self::require_recovery_file_scope(grant, workspace, thread)?;
        let admitted = self.admitted_file_root(root, grant)?;
        for path in args
            .paths
            .iter()
            .flatten()
            .chain(args.overwrite_paths.iter().flatten())
        {
            let canonical=super::file_resources::resource_path(&admitted,path,grant,true)?;
            if !path_allowed(grant,&canonical){return Err(KernelError::Authorization("Restore path is outside grant scope".into()));}
        }
        let original = self.recovery_operation_get(workspace, operation, grant)?;
        if !original.is_null() {
            if original["kind"] != "file-restore"
                || original["threadId"] != thread
                || original["data"]["rootId"] != root
                || (!resume && !same_restore_selection(&original["data"]["arguments"], args)?)
                || (resume && (args.paths.is_some() || args.overwrite_paths.is_some()))
            {
                return Err(KernelError::Operation(
                    "Restore operation identity changed".into(),
                ));
            }
            if original["state"] == "complete" {
                return Ok(super::recovery_file_tasks::RestorePlan::Ready(original["result"].clone()));
            }
            return Ok(super::recovery_file_tasks::RestorePlan::Existing(original));
        }
        if resume {
            return Err(KernelError::Operation("The original restore plan is unavailable".into()));
        }
        let targets = if let Some(undo) = &args.undo {
            let old = self.read_recovery_operation(workspace, undo, None)?;
            if old["kind"] != "file-restore"
                || old["threadId"] != thread
                || old["data"]["rootId"] != root
                || old["state"] != "complete"
            {
                return Err(KernelError::Operation(
                    "Undo requires a completed restore in this conversation and worktree".into(),
                ));
            }
            let applied = old["result"]["appliedPaths"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            old["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|f| applied.contains(&f["path"]))
                .filter(|f| {
                    args.paths.as_ref().is_none_or(|p| {
                        f["path"].as_str().is_some_and(|f| p.iter().any(|p| p == f))
                    })
                })
                .map(|f| {
                    Ok((
                        f["path"].as_str().unwrap().to_string(),
                        (
                            serde_json::from_str(f["targetJson"].as_str().unwrap())?,
                            serde_json::from_str(f["safetyJson"].as_str().unwrap())?,
                            old["data"]["textFormats"][f["path"].as_str().unwrap()].get("safety").cloned(),
                        ),
                    ))
                })
                .collect::<Result<BTreeMap<String, (Value, Value, Option<Value>)>, KernelError>>()?
        } else {
            let changes = self.point_changes(workspace, root, thread, grant)?;
            self.file_point_targets(
                workspace,
                root,
                thread,
                &changes,
                args.point.as_deref().unwrap(),
                anchor,
                args.paths.as_deref(),
                grant,
            )?
        };
        Ok(super::recovery_file_tasks::RestorePlan::Targets(targets))
    }

    pub(super) fn finish_file_restore(
        &mut self,
        workspace: &str,
        operation: &str,
        files: Vec<Value>,
        resumable: bool,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        let applied = files
            .iter()
            .filter(|f| f["status"] == "applied")
            .map(|f| f["path"].clone())
            .collect::<Vec<_>>();
        let conflicts = files
            .iter()
            .filter(|f| !matches!(f["status"].as_str(), Some("applied" | "unchanged")))
            .map(|f| f["path"].clone())
            .collect::<Vec<_>>();
        let pending = files.iter().any(|f| f["status"] == "pending");
        let mut result = json!({"operationId":operation,"status":if pending {"pending"} else if conflicts.is_empty() {"applied"} else if applied.is_empty() {"failed"} else {"partial"},
            "appliedPaths":applied,"conflictPaths":conflicts,"files":files});
        if resumable { result["resumable"] = json!(true); }
        let row = self.recovery_operation_get(workspace, operation, grant)?;
        if let Some(point) = row["data"]["arguments"]["point"].as_str() {
            result["point"] = json!(match (
                point.strip_prefix("current:"),
                row["data"]["pointRunId"]
                    .as_str()
                    .or(row["data"]["runId"].as_str())
            ) {
                (Some(position), Some(run)) => format!("{}:{position}", round_ref(run)),
                _ => point.to_owned(),
            });
        }
        if let Some(undo) = row["data"]["arguments"]["undo"].as_str() {
            result["undoOf"] = json!(undo);
        }
        if pending && row["result"] == result {
            return Ok(result);
        }
        if !pending && row["data"]["journal"]["synthetic"] == true {
            let execution = row["data"]["journal"]["executionId"].as_str().unwrap();
            if let Some(turn) = self.recovery_turn_value(workspace, execution)? {
                let revision = turn["revision"].as_i64()
                    .ok_or_else(|| KernelError::Storage("recovery turn revision is missing".into()))?;
                self.settle_local_recovery_turn(workspace, execution, format!("restore-settle:{operation}"), revision, grant)?;
            }
        }
        let revision = row["revision"].as_i64()
            .ok_or_else(|| KernelError::Storage("recovery operation revision is missing".into()))?;
        self.complete_local_recovery_operation(workspace, operation, revision, if pending {"applying-files"} else {"complete"}, &result, grant)?;
        Ok(result)
    }

    pub(crate) fn reconcile_file_restore(&mut self,workspace:&str,root:&str,thread:&str,operation:&str,grant:&Grant)->Result<Value,KernelError>{
        let task=self.prepare_recovery_file_task(workspace,root,thread,super::recovery_file_tasks::Action::Reconcile{operation:operation.into()},None,
            varin_runtime::SourceMode::LiveRoot,grant,self.cancellation.clone().unwrap_or_else(||Arc::new(AtomicBool::new(false))))?;
        task.run_local(self,&mut false)
    }

    pub(super) fn file_restore_receipt_metadata(
        &mut self,
        workspace: &str,
        root: &str,
        thread: &str,
        operation: &str,
        args: &FileRestoreArgs,
        grant: &Grant,
        result: Option<Value>,
    ) -> Result<Option<varin_runtime::ExternalReceipt>, KernelError> {
        let row = self.recovery_operation_get(workspace, operation, grant)?;
        if row.is_null() {
            return Ok(None);
        }
        if row["kind"] != "file-restore" || row["threadId"] != thread || row["data"]["rootId"] != root
            || row["data"]["arguments"] != serde_json::to_value(args)?
            || row["data"]["runId"] != json!(grant.run_id)
        {
            return Err(KernelError::Authorization(
                "Restore receipt differs from its original invocation".into(),
            ));
        }
        let epoch = row["data"]["epoch"]
            .as_str()
            .ok_or_else(|| KernelError::Storage("Restore epoch is missing".into()))?
            .to_owned();
        let Some(result)=result else{return Ok(None);};
        if result["status"] == "pending" {
            return Ok(None);
        }
        let applied = result["appliedPaths"]
            .as_array()
            .is_some_and(|p| !p.is_empty());
        Ok(Some(varin_runtime::ExternalReceipt {
            executor: "file_restore".into(),
            identity: operation.into(),
            epoch,
            outcome: if result["status"] == "applied" {
                varin_runtime::Outcome::Succeeded
            } else {
                varin_runtime::Outcome::Failed
            },
            effect: if applied {
                if result["status"] == "applied" {
                    varin_runtime::Effect::Confirmed
                } else {
                    varin_runtime::Effect::Partial
                }
            } else {
                varin_runtime::Effect::None
            },
            result: result.into(),
        }))
    }
}
