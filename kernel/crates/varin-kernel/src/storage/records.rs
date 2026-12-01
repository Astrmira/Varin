//! Durable product records and their object references.
use super::*;
use crate::protocol_generated::{KernelRecordGetParams, KernelRecordListParams, KernelRecordPutParams,
    KernelRecordReleaseParams, KernelRecordWorkspacesParams};
use sha2::{Digest, Sha256};

pub(crate) enum RecordQuery {
    Get(KernelRecordGetParams),
    List(KernelRecordListParams),
    Workspaces(KernelRecordWorkspacesParams),
}

impl RecordQuery {
    pub(crate) fn decode(method: &str, input: &Value) -> Result<Option<Self>, KernelError> {
        use serde::Deserialize;
        let decoded = match method {
            "storage.record.get" => KernelRecordGetParams::deserialize(input).map(Self::Get),
            "storage.record.list" => KernelRecordListParams::deserialize(input).map(Self::List),
            "storage.record.workspaces" => KernelRecordWorkspacesParams::deserialize(input).map(Self::Workspaces),
            _ => return Ok(None),
        };
        decoded.map(Some).map_err(|error| KernelError::Protocol(format!("invalid {method} params: {error}")))
    }

    pub(crate) fn execute(self, storage: &Storage, grant: &Grant) -> Result<Value, KernelError> {
        match self {
            Self::Get(query) => storage.read_domain_record(&query.workspace_id, &query.record_id, grant),
            Self::List(query) => storage.list_domain_records(&query, grant),
            Self::Workspaces(query) => storage.record_type_workspaces(&query.record_type, grant),
        }
    }
}

pub(crate) enum RecordMutation {
    Put(KernelRecordPutParams),
    Release(KernelRecordReleaseParams),
}

impl RecordMutation {
    pub(crate) fn decode(method: &str, input: &Value) -> Result<Option<Self>, KernelError> {
        use serde::Deserialize;
        let decoded = match method {
            "storage.record.put" => KernelRecordPutParams::deserialize(input).map(Self::Put),
            "storage.record.release" => KernelRecordReleaseParams::deserialize(input).map(Self::Release),
            _ => return Ok(None),
        };
        decoded.map(Some).map_err(|error| KernelError::Protocol(format!("invalid {method} params: {error}")))
    }

    pub(crate) fn execute(self, storage: &mut Storage, grant: &Grant, mut receipt_input: Value) -> Result<Value, KernelError> {
        let (method, workspace, id) = match &self {
            Self::Put(p) => {
                admit_record_identity(grant, &p.workspace_id, p.session_id.is_some(), p.thread_id.as_deref(), p.run_id.as_deref())?;
                ("storage.record.put", p.workspace_id.as_str(), p.record_id.as_str())
            }
            Self::Release(p) => {
                admit_record_identity(grant, &p.workspace_id, false, None, None)?;
                ("storage.record.release", p.workspace_id.as_str(), p.record_id.as_str())
            }
        };
        let existing_type = storage.admit_record_owner(workspace, id, grant)?;
        // Existing operation receipts bind the admitted scopes. The legacy
        // digest input belongs to replay and is never passed to the writer.
        receipt_input["__pathScopes"] = json!(grant.path_scopes);
        super::operations::idempotent(storage, method, &receipt_input, |storage| match &self {
            Self::Put(p) => storage.write_domain_record(p, grant),
            Self::Release(_) => storage.release_domain_record(workspace, id, existing_type.as_deref(), false),
        })
    }
}

fn admit_record_identity(
    grant: &Grant, workspace: &str, legacy_session: bool, thread: Option<&str>, run: Option<&str>,
) -> Result<(), KernelError> {
    if workspace.is_empty() {
        return Err(KernelError::Operation("record workspaceId is required".into()));
    }
    require_record_workspace(grant, workspace)?;
    if legacy_session {
        return Err(KernelError::Authorization("legacy session record owner is not supported".into()));
    }
    for (key, owner, expected) in [("threadId", thread, grant.thread_id.as_deref()), ("runId", run, grant.run_id.as_deref())] {
        let Some(owner) = owner else { continue };
        match expected {
            Some(expected) if expected != owner => return Err(KernelError::Authorization(format!("record {key} does not match actor grant"))),
            None if !record_maintenance(grant) => return Err(KernelError::Authorization(format!("record {key} requires an actor-bound grant"))),
            _ => {}
        }
    }
    Ok(())
}

fn record_maintenance(grant: &Grant) -> bool {
    grant.capabilities.contains("recovery.maintenance")
        || grant.capabilities.contains("storage.maintenance")
        || grant.capabilities.contains("storage.admin")
}

fn require_record_workspace(grant: &Grant, workspace: &str) -> Result<(), KernelError> {
    if grant.owning_workspace.as_deref() != Some(workspace)
        && !grant.capabilities.contains("storage.admin")
    {
        return Err(KernelError::Authorization("record workspace does not match actor grant".into()));
    }
    Ok(())
}

impl Storage {
    fn working_reference_map(params: &Value) -> Result<BTreeMap<String, String>, KernelError> {
        let references = params
            .get("references")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                KernelError::Operation("working record references are required".to_string())
            })?;
        let mut mapped = BTreeMap::new();
        for reference in references {
            let slot = reference
                .get("slot")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    KernelError::Operation("working record reference slot is malformed".to_string())
                })?;
            let hash = reference
                .get("objectHash")
                .and_then(Value::as_str)
                .filter(|value| super::file_content::valid_reference(value))
                .ok_or_else(|| {
                    KernelError::Operation("working record reference hash is malformed".to_string())
                })?;
            if mapped.insert(slot.to_string(), hash.to_string()).is_some() {
                return Err(KernelError::Operation(
                    "working record reference slots must be unique".to_string(),
                ));
            }
        }
        Ok(mapped)
    }

    fn require_no_working_owner_ids(params: &Value) -> Result<(), KernelError> {
        let owners = params
            .get("ownerIds")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                KernelError::Operation("working record ownerIds are required".to_string())
            })?;
        if !owners.is_empty() {
            return Err(KernelError::Operation(
                "working records reference published roots and cannot consume temporary owners"
                    .to_string(),
            ));
        }
        Ok(())
    }

    pub(super) fn require_native_record_owner(&self, workspace: &str, record: &str) -> Result<(), KernelError> {
        let legacy: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM domain_records WHERE workspace_id=?1 AND record_id=?2 AND session_id IS NOT NULL)",
            params![workspace, record], |row| row.get(0),
        )?;
        if legacy {
            return Err(KernelError::Authorization("legacy session record owner is not supported; stored assets were not changed".into()));
        }
        Ok(())
    }

    pub(super) fn validate_domain_record_identity(
        &self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<String, KernelError> {
        let workspace_id = params_value
            .get("workspaceId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| KernelError::Operation("record workspaceId is required".to_string()))?;
        admit_record_identity(&self.load_grant(grant_id)?, workspace_id,
            params_value.get("sessionId").is_some_and(|value| !value.is_null()),
            params_value["threadId"].as_str(), params_value["runId"].as_str())?;
        Ok(workspace_id.to_string())
    }

    pub(super) fn validate_domain_record_payload(
        record_type: &str,
        record_id: &str,
        workspace_id: &str,
        state: &str,
        envelope_session_id: Option<&str>,
        payload: &Value,
    ) -> Result<(), KernelError> {
        let object = payload.as_object().ok_or_else(|| {
            KernelError::Operation("typed record payload must be an object".to_string())
        })?;
        let same = |field: &str, expected: &str| -> Result<(), KernelError> {
            if let Some(value) = object.get(field).and_then(Value::as_str) {
                if value != expected {
                    return Err(KernelError::Operation(format!(
                        "typed record {field} does not match its identity"
                    )));
                }
            }
            Ok(())
        };
        let required = |field: &str| -> Result<&str, KernelError> {
            object
                .get(field)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| KernelError::Operation(format!("typed record {field} is required")))
        };
        let derived = |prefix: &str| -> Result<(), KernelError> {
            let id = required("id")?;
            if record_id != format!("{prefix}:{id}") {
                return Err(KernelError::Operation(format!(
                    "typed record recordId is not derived from its {prefix} id"
                )));
            }
            Ok(())
        };
        let state_in = |states: &[&str]| -> Result<(), KernelError> {
            if !states.contains(&state) {
                return Err(KernelError::Operation(format!(
                    "typed record state is invalid: {state}"
                )));
            }
            Ok(())
        };
        match record_type {
            "attachment.file" => {
                state_in(&["temporary", "released"])?;
                let attachment: varin_runtime::catalog::attachments::Attachment = serde_json::from_value(payload["attachment"].clone())?;
                attachment.validate().map_err(|error|KernelError::Operation(error.to_string()))?;
                if !super::file_content::valid_reference(required("contentHash")?) {
                    return Err(KernelError::Operation("Attachment object identity is invalid".into()));
                }
            }
            "attachment.managed-capture-intent" => {
                state_in(&["temporary", "released"])?;
                let capture=required("captureId")?;
                if capture.len()!=64 || !capture.bytes().all(|byte|byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                    || record_id!=format!("attachment.managed-capture-intent:{capture}")
                    || !required("ref")?.starts_with("attachment:") || required("ref")?.len()<=11
                    || object.len()!=4 {
                    return Err(KernelError::Operation("Managed capture intent identity is invalid".into()));
                }
                required("operationId")?; required("path")?;
            }
            "attachment.import" => {
                state_in(&["preparing","ready"])?;
                for field in ["principalId","coordinatorHostId","authorityId","threadId","operationId"] {required(field)?;}
                if payload.get("externalTransportId").is_some() {
                    required("externalTransportId")?;
                    if !payload["runId"].is_null() {
                        return Err(KernelError::Authorization("External attachment import cannot impersonate a native Run".into()));
                    }
                } else { required("runId")?; }
                let attachment:varin_runtime::catalog::attachments::Attachment=serde_json::from_value(payload["attachment"].clone())?;
                attachment.validate().map_err(|error|KernelError::Operation(error.to_string()))?;
                if !super::file_content::valid_reference(required("contentHash")?)
                    || (state=="ready" && (!super::file_content::valid_reference(required("objectHash")?) || payload["byteLength"].as_u64().is_none()))
                    || (state=="preparing" && (payload.get("objectHash").is_some() || payload.get("byteLength").is_some())) {
                    return Err(KernelError::Operation("Attachment import identity is invalid".into()));
                }
            }
            "attachment.delivery" => {
                state_in(&["temporary", "released"])?;
                required("fromThreadId")?; required("toThreadId")?; required("operationId")?;
                if !payload["attachmentRefs"].as_array().is_some_and(|refs| !refs.is_empty() && refs.iter().all(|reference|reference.as_str().is_some_and(|reference|reference.starts_with("attachment:") && reference.len()>11))) {
                    return Err(KernelError::Operation("Attachment delivery requires its exact references".into()));
                }
            }
            "recovery.checkpoint" => {
                same("id", record_id)?;
                same("workspaceId", workspace_id)?;
                if !matches!(state, "pending" | "ready" | "incomplete" | "failed") {
                    return Err(KernelError::Operation(
                        "checkpoint state is invalid".to_string(),
                    ));
                }
                if let Some(sequence) = object.get("sequence") {
                    if sequence.as_i64().is_none_or(|value| value < 0) {
                        return Err(KernelError::Operation(
                            "checkpoint sequence is invalid".to_string(),
                        ));
                    }
                }
            }
            "recovery.turn" => {
                let execution = object
                    .get("executionId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        KernelError::Operation("turn executionId is required".to_string())
                    })?;
                if record_id != format!("recovery.turn:{execution}") {
                    return Err(KernelError::Operation(
                        "turn recordId is not derived from executionId".to_string(),
                    ));
                }
                same("workspaceId", workspace_id)?;
                if object.get("sessionId").and_then(Value::as_str).is_none()
                    || object.get("checkpointId").and_then(Value::as_str).is_none()
                {
                    return Err(KernelError::Operation(
                        "turn identity is incomplete".to_string(),
                    ));
                }
                if !matches!(state, "pending" | "ready" | "incomplete" | "failed") {
                    return Err(KernelError::Operation("turn state is invalid".to_string()));
                }
            }
            "recovery.change" => {
                if object.get("checkpointId").and_then(Value::as_str).is_none()
                    || object.get("path").and_then(Value::as_str).is_none()
                {
                    return Err(KernelError::Operation(
                        "change identity is incomplete".to_string(),
                    ));
                }
                if object.get("before").is_none() && object.get("beforeJson").is_none() {
                    return Err(KernelError::Operation(
                        "change before state is required".to_string(),
                    ));
                }
            }
            "recovery.operation" => {
                same("id", record_id)?;
                same("workspaceId", workspace_id)?;
                if object.get("kind").and_then(Value::as_str).is_none() {
                    return Err(KernelError::Operation(
                        "operation kind is required".to_string(),
                    ));
                }
            }
            "research.source" => {
                derived("research.source")?;
                same("workspaceId", workspace_id)?;
                required("kind")?;
                if object.get("uri").and_then(Value::as_str).is_none()
                    && object.get("path").and_then(Value::as_str).is_none()
                    && object.get("objectHash").and_then(Value::as_str).is_none()
                {
                    return Err(KernelError::Operation(
                        "research source requires a uri, path or objectHash locator".to_string(),
                    ));
                }
                state_in(&["available", "retired"])?;
            }
            "extension.package-capture" => {
                derived("extension.package-capture")?;
                same("workspaceId", workspace_id)?;
                state_in(&["capturing"])?;
                required("captureId")?;
                required("packagePath")?;
                let identity = object.get("identity").and_then(Value::as_object).ok_or_else(|| {
                    KernelError::Operation("package capture owner is required".into())
                })?;
                for field in ["principalId", "coordinatorHostId", "authorityId", "resourceEpoch", "operationId"] {
                    if identity.get(field).and_then(Value::as_str).is_none_or(str::is_empty) {
                        return Err(KernelError::Operation(format!("package capture {field} is required")));
                    }
                }
                if identity.get("source").and_then(|source| source.get("workspace_id")).and_then(Value::as_str) != Some(workspace_id)
                    || identity.get("scope").and_then(|scope| scope.get("kind")).and_then(Value::as_str) != Some("run")
                {
                    return Err(KernelError::Operation("package capture selection is invalid".into()));
                }
            }
            "experiment.input-capture" => {
                derived("experiment.input-capture")?;
                same("workspaceId", workspace_id)?;
                state_in(&["capturing"])?;
                let identity = object.get("identity").and_then(Value::as_object).ok_or_else(|| {
                    KernelError::Operation("experiment input capture owner is required".into())
                })?;
                for field in ["principalId", "coordinatorHostId", "authorityId", "resourceEpoch", "operationId"] {
                    if identity.get(field).and_then(Value::as_str).is_none_or(str::is_empty) {
                        return Err(KernelError::Operation(format!("experiment input capture {field} is required")));
                    }
                }
                if identity.get("source").and_then(|source| source.get("workspace_id")).and_then(Value::as_str) != Some(workspace_id)
                    || !object.get("cwd").is_some_and(Value::is_string)
                    || !object.get("captureScopes").and_then(Value::as_array).is_some_and(|values| values.iter().all(Value::is_string))
                {
                    return Err(KernelError::Operation("experiment input capture selection is invalid".into()));
                }
            }
            "experiment.spec" => {
                derived("experiment.spec")?;
                same("workspaceId", workspace_id)?;
                required("command")?;
                if let Some(args) = object.get("args") {
                    if !args.is_array()
                        || !args
                            .as_array()
                            .is_some_and(|items| items.iter().all(|item| item.is_string()))
                    {
                        return Err(KernelError::Operation(
                            "experiment spec args must be a string array".to_string(),
                        ));
                    }
                }
                state_in(&["active", "retired"])?;
            }
            "experiment.attempt" => {
                derived("experiment.attempt")?;
                required("backend")?;
                // Submission precedes immutable input/spec preparation. Stopping
                // or failing that accepted intent must remain durably representable.
                let pending_spec = object.get("specId") == Some(&Value::Null)
                    && object.get("backend").and_then(Value::as_str) == Some("unresolved")
                    && matches!(state, "submitted" | "stopping" | "failed" | "cancelled" | "lost");
                if !pending_spec { required("specId")?; }
                state_in(&[
                    "submitted",
                    "queued",
                    "running",
                    "stopping",
                    "completed",
                    "failed",
                    "cancelled",
                    "lost",
                ])?;
            }
            "experiment.job" => {
                derived("experiment.job")?;
                required("attemptId")?;
                required("backend")?;
                state_in(&[
                    "starting",
                    "running",
                    "exited",
                    "failed",
                    "cancelled",
                    "unknown",
                    "released",
                ])?;
            }
            "experiment.artifact" => {
                derived("experiment.artifact")?;
                required("attemptId")?;
                required("name")?;
                state_in(&["pending", "available", "failed", "expired"])?;
            }
            "followup.definition" => {
                derived("followup.definition")?;
                if required("workspaceId")? != workspace_id {
                    return Err(KernelError::Operation(
                        "followup definition workspaceId does not match its envelope".to_string(),
                    ));
                }
                let session_id = required("sessionId")?;
                if envelope_session_id != Some(session_id) {
                    return Err(KernelError::Operation(
                        "followup definition sessionId does not match its envelope".to_string(),
                    ));
                }
                required("instruction")?;
                if object
                    .get("experimentCaller")
                    .is_none_or(|value| !value.is_object())
                {
                    return Err(KernelError::Operation(
                        "followup definition requires experimentCaller authority".to_string(),
                    ));
                }
                for field in ["createdAt", "updatedAt"] {
                    if object.get(field).and_then(Value::as_u64).is_none() {
                        return Err(KernelError::Operation(format!(
                            "followup definition {field} must be an epoch millisecond"
                        )));
                    }
                }
                let source = object
                    .get("source")
                    .and_then(Value::as_object)
                    .ok_or_else(|| {
                        KernelError::Operation(
                            "followup definition requires a source object".to_string(),
                        )
                    })?;
                let source_kind = source.get("kind").and_then(Value::as_str).unwrap_or("");
                let source_kinds = [
                    "time",
                    "experiment",
                    "artifact",
                    "file",
                    "log",
                    "metric",
                    "external",
                    "shell",
                    "desktop",
                    "manual",
                    "any",
                    "all",
                ];
                if !source_kinds.contains(&source_kind) {
                    return Err(KernelError::Operation(
                        "followup definition source.kind is invalid".to_string(),
                    ));
                }
                if matches!(source_kind, "any" | "all") {
                    let children = source
                        .get("sources")
                        .and_then(Value::as_array)
                        .filter(|v| !v.is_empty())
                        .ok_or_else(|| {
                            KernelError::Operation(
                                "followup composite source requires children".to_string(),
                            )
                        })?;
                    if children.iter().any(|child| {
                        child
                            .as_object()
                            .and_then(|item| item.get("kind"))
                            .and_then(Value::as_str)
                            .is_none_or(|kind| !source_kinds[..10].contains(&kind))
                    }) {
                        return Err(KernelError::Operation(
                            "followup composite child source is invalid".to_string(),
                        ));
                    }
                }
                state_in(&[
                    "waiting",
                    "triggered",
                    "delivering",
                    "delivered",
                    "cancelled",
                    "superseded",
                    "unavailable",
                ])?;
            }
            "followup.occurrence" => {
                derived("followup.occurrence")?;
                required("followUpId")?;
                required("reason")?;
                if object.get("facts").is_none_or(|value| !value.is_object())
                    || object.get("at").and_then(Value::as_u64).is_none()
                {
                    return Err(KernelError::Operation(
                        "followup occurrence requires object facts and epoch at".to_string(),
                    ));
                }
                state_in(&["recorded", "delivering", "delivered", "held", "dropped"])?;
            }
            "followup.observation" => {
                derived("followup.observation")?;
                if required("workspaceId")? != workspace_id {
                    return Err(KernelError::Operation(
                        "followup observation workspaceId does not match its envelope".to_string(),
                    ));
                }
                let source_kind = required("sourceKind")?;
                if !["file", "metric", "shell"].contains(&source_kind) {
                    return Err(KernelError::Operation(
                        "followup observation sourceKind is invalid".to_string(),
                    ));
                }
                let payload_session_id = object.get("sessionId").and_then(Value::as_str);
                let session_identity_matches = if source_kind == "shell" {
                    payload_session_id.is_some() && payload_session_id == envelope_session_id
                } else {
                    payload_session_id.is_none() && envelope_session_id.is_none()
                };
                if !session_identity_matches {
                    return Err(KernelError::Operation(
                        "followup observation session identity does not match its source/envelope"
                            .to_string(),
                    ));
                }
                required("sourceKey")?;
                required("eventId")?;
                if object.get("at").and_then(Value::as_u64).is_none()
                    || object.get("facts").is_none_or(|value| !value.is_object())
                {
                    return Err(KernelError::Operation(
                        "followup observation requires epoch at and object facts".to_string(),
                    ));
                }
                state_in(&["available", "expired"])?;
            }
            "settings.operation" => {
                let id = required("id")?;
                let entry_id = required("entryId")?;
                let thread_id = required("threadId")?;
                let branch_id = required("branchId")?;
                if envelope_session_id.is_some() || object.contains_key("sessionId") || object.contains_key("workspaceId") {
                    return Err(KernelError::Operation("settings operations require native Thread/branch identity".into()));
                }
                let namespace = format!("thread-settings:{}", hex::encode(Sha256::digest(format!("{thread_id}\0{branch_id}").as_bytes())));
                if workspace_id != namespace {
                    return Err(KernelError::Operation("settings operation record namespace does not match its Thread/branch".into()));
                }
                let payload_state = required("state")?;
                if payload_state != state {
                    return Err(KernelError::Operation(
                        "settings operation payload state does not match its envelope".to_string(),
                    ));
                }
                required("verb")?;
                required("createdAt")?;
                required("updatedAt")?;
                let identity = format!("{thread_id}\0{branch_id}\0{entry_id}\0{id}");
                let expected_record_id = format!(
                    "settings.operation:{}",
                    hex::encode(Sha256::digest(identity.as_bytes()))
                );
                if record_id != expected_record_id {
                    return Err(KernelError::Operation(
                        "settings operation recordId does not match its caller/entry/owner identity".to_string(),
                    ));
                }
                state_in(&["running", "succeeded", "failed", "cancelled", "unavailable"])?;
            }
            "resource.machine" => {
                derived("resource.machine")?;
                required("kind")?;
                state_in(&["available", "degraded", "offline", "retired"])?;
            }
            "resource.commitment" => {
                derived("resource.commitment")?;
                required("machineId")?;
                if !object.get("resources").is_some_and(Value::is_object) {
                    return Err(KernelError::Operation(
                        "resource commitment requires a resources object".to_string(),
                    ));
                }
                state_in(&["requested", "confirmed", "released", "revoked", "failed"])?;
            }
            "resource.sample" => {
                let machine = required("machineId")?;
                if record_id != format!("resource.sample:{machine}") {
                    return Err(KernelError::Operation(
                        "typed record recordId is not derived from its resource.sample machineId"
                            .to_string(),
                    ));
                }
                if object.get("observedAt").and_then(Value::as_i64).is_none() {
                    return Err(KernelError::Operation(
                        "resource sample observedAt is required".to_string(),
                    ));
                }
                required("source")?;
                state_in(&["observed", "stale"])?;
            }
            "managed.remote.object" => {
                derived("managed.remote.object")?;
                required("objectHash")?;
                if object
                    .get("byteLength")
                    .and_then(Value::as_i64)
                    .is_none_or(|value| value < 0)
                {
                    return Err(KernelError::Operation(
                        "managed remote object byteLength is invalid".to_string(),
                    ));
                }
                state_in(&["available", "expired"])?;
            }
            "managed.remote.admission" => {
                derived("managed.remote.admission")?;
                required("principalId")?;
                required("coordinatorHostId")?;
                required("sourceWorkspaceId")?;
                required("machineId")?;
                required("attemptId")?;
                required("commitmentId")?;
                state_in(&["confirmed", "released", "revoked", "failed"])?;
            }
            "managed.remote.material" => {
                derived("managed.remote.material")?;
                required("materialId")?;
                required("root")?;
                required("rootId")?;
                required("canonicalRoot")?;
                state_in(&["ready", "expired"])?;
            }
            "managed.remote.job" => {
                derived("managed.remote.job")?;
                required("principalId")?;
                required("coordinatorHostId")?;
                required("attemptId")?;
                required("backendJobId")?;
                required("processId")?;
                state_in(&[
                    "accepted",
                    "running",
                    "stopping",
                    "exited",
                    "failed",
                    "cancelled",
                    "unknown",
                    "released",
                ])?;
            }
            "managed.remote.output" => {
                derived("managed.remote.output")?;
                required("principalId")?;
                required("jobId")?;
                required("path")?;
                required("objectHash")?;
                if object
                    .get("byteLength")
                    .and_then(Value::as_i64)
                    .is_none_or(|value| value < 0)
                {
                    return Err(KernelError::Operation(
                        "managed remote output byteLength is invalid".to_string(),
                    ));
                }
                state_in(&["available", "expired"])?;
            }
            "managed.remote.shell" => {
                derived("managed.remote.shell")?;
                required("principalId")?;
                required("coordinatorHostId")?;
                required("toolCallId")?;
                required("processId")?;
                required("command")?;
                required("canonicalCwd")?;
                state_in(&["accepted", "released"])?;
            }
            "managed.remote.scope" => {
                derived("managed.remote.scope")?;
                required("principalId")?;
                required("coordinatorHostId")?;
                required("scopeId")?;
                state_in(&["awake", "sleeping"])?;
            }
            "managed.shell.target" => {
                derived("managed.shell.target")?;
                required("machineId")?;
                state_in(&["used"])?;
            }
            "bot.profile" => {
                derived("bot.profile")?;
                required("name")?;
                required("coordinatorHostId")?;
                state_in(&["active", "archived"])?;
            }
            "bot.organization" => {
                derived("bot.organization")?;
                state_in(&["active"])?;
                if !object.get("groups").is_some_and(Value::is_array)
                    || !object.get("ungrouped").is_some_and(Value::is_array)
                {
                    return Err(KernelError::Operation("Bot organization requires groups and ungrouped lists".into()));
                }
            }
            "bot.group-chat" => {
                derived("bot.group-chat")?;
                required("name")?;
                state_in(&["active"])?;
            }
            "bot.appearance" => {
                derived("bot.appearance")?;
                required("name")?;
                state_in(&["active"])?;
            }
            "computer.machine" => {
                derived("computer.machine")?;
                required("name")?;
                required("coordinatorHostId")?;
                required("provider")?;
                required("platform")?;
                state_in(&["active", "unavailable", "archived"])?;
            }
            "computer.desktop" => {
                derived("computer.desktop")?;
                required("machineId")?;
                required("label")?;
                state_in(&["available", "unavailable", "stopped"])?;
            }
            "recovery.operation-file" => {
                if object.get("operationId").and_then(Value::as_str).is_none()
                    || object.get("path").and_then(Value::as_str).is_none()
                {
                    return Err(KernelError::Operation(
                        "operation-file identity is incomplete".to_string(),
                    ));
                }
                if !matches!(
                    state,
                    "pending"
                        | "apply-intent"
                        | "target-observed"
                        | "compensate-intent"
                        | "safety-observed"
                        | "needs-attention"
                        | "external-intent"
                        | "external-dispatched"
                        | "external-safety-observed"
                ) {
                    return Err(KernelError::Operation(
                        "operation-file phase is invalid".to_string(),
                    ));
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub(super) fn grant_can_access_domain_record(
        &self,
        value: &Value,
        grant_id: &str,
    ) -> Result<bool, KernelError> {
        Self::record_visible_to(value, &self.load_grant(grant_id)?)
    }

    fn record_visible_to(value: &Value, grant: &Grant) -> Result<bool, KernelError> {
        if value.get("sessionId").is_some_and(|value| !value.is_null()) {
            return Err(KernelError::Authorization("legacy session record owner is not supported".into()));
        }
        Ok(Self::record_scope_visible(value["threadId"].as_str(), value["runId"].as_str(), grant))
    }

    fn record_scope_visible(thread: Option<&str>, run: Option<&str>, grant: &Grant) -> bool {
        record_maintenance(grant) || ((thread.is_none() || thread == grant.thread_id.as_deref())
            && (run.is_none() || run == grant.run_id.as_deref()))
    }

    fn admit_record_owner(&self, workspace: &str, record: &str, grant: &Grant) -> Result<Option<String>, KernelError> {
        let owner = self.conn.prepare_cached(
            "SELECT record_type, session_id, thread_id, run_id FROM domain_records WHERE workspace_id=?1 AND record_id=?2",
        )?.query_row(params![workspace, record], |row| Ok((
            row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?, row.get::<_, Option<String>>(3)?,
        ))).optional()?;
        let Some((kind, legacy, thread, run)) = owner else { return Ok(None); };
        if legacy.is_some() {
            return Err(KernelError::Authorization("legacy session record owner is not supported; stored assets were not changed".into()));
        }
        if !Self::record_scope_visible(thread.as_deref(), run.as_deref(), grant) {
            return Err(KernelError::Authorization("record belongs to another actor".into()));
        }
        Ok(Some(kind))
    }

    pub(super) fn domain_record_value(
        &self,
        workspace_id: &str,
        record_id: &str,
    ) -> Result<Option<Value>, KernelError> {
        let row: Option<(
            String,
            String,
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<i64>,
            Option<i64>,
            i64,
            String,
            i64,
            i64,
        )> = self
            .conn
            .query_row(
                "SELECT record_id, workspace_id, record_type, state, session_id, thread_id, run_id, branch_id, revision, result_revision, record_revision, payload_json, created_at, updated_at FROM domain_records WHERE record_id = ?1 AND workspace_id = ?2",
                params![record_id, workspace_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                        row.get(9)?,
                        row.get(10)?,
                        row.get(11)?,
                        row.get(12)?,
                        row.get(13)?,
                    ))
                },
            )
            .optional()?;
        let Some((
            record_id,
            workspace_id,
            record_type,
            state,
            session_id,
            thread_id,
            run_id,
            branch_id,
            revision,
            result_revision,
            record_revision,
            payload_json,
            created_at,
            updated_at,
        )) = row
        else {
            return Ok(None);
        };
        if session_id.is_some() {
            return Err(KernelError::Authorization("legacy session record owner is not supported; stored assets were not changed".into()));
        }
        let references = self
            .conn
            .prepare("SELECT slot, object_hash FROM domain_record_refs WHERE record_id = ?1 AND workspace_id = ?2 ORDER BY slot")?
            .query_map(params![record_id, workspace_id], |row| {
                Ok(json!({"slot": row.get::<_, String>(0)?, "objectHash": row.get::<_, String>(1)?}))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let payload = serde_json::from_str::<Value>(&payload_json).map_err(|error| {
            KernelError::Storage(format!("domain record payload is corrupt: {error}"))
        })?;
        let mut record = json!({
            "recordId": record_id,
            "workspaceId": workspace_id,
            "recordType": record_type,
            "state": state,
            "sessionId": session_id,
            "threadId": thread_id,
            "runId": run_id,
            "branchId": branch_id,
            "revision": revision,
            "resultRevision": result_revision,
            "recordRevision": record_revision,
            "payloadJson": serde_json::to_string(&payload)?,
            "references": references,
            "createdAt": created_at,
            "updatedAt": updated_at,
        });
        // Optional record fields are absent on the wire, as declared by
        // KernelRecordResult. In particular, a session-owned record must not
        // appear to have a thread owner whose identity is JSON null.
        record
            .as_object_mut()
            .unwrap()
            .retain(|_, value| !value.is_null());
        Ok(Some(record))
    }

    #[cfg(test)]
    pub(super) fn domain_record_put(&mut self, input: &Value, grant_id: &str) -> Result<Value, KernelError> {
        use serde::Deserialize;
        let mut input = input.clone();
        input.as_object_mut().expect("record writer fixture").remove("__pathScopes");
        let params = KernelRecordPutParams::deserialize(&input)?;
        let grant = self.load_grant(grant_id)?;
        admit_record_identity(&grant, &params.workspace_id, params.session_id.is_some(),
            params.thread_id.as_deref(), params.run_id.as_deref())?;
        self.write_domain_record(&params, &grant)
    }

    fn write_domain_record(&mut self, params: &KernelRecordPutParams, grant: &Grant) -> Result<Value, KernelError> {
        let payload = serde_json::from_str::<Value>(&params.payload_json)
            .map_err(|error| KernelError::Operation(format!("payloadJson is malformed: {error}")))?;
        self.persist_domain_record(params, &payload, &serde_json::to_string(&payload)?, grant, false)
    }

    fn persist_domain_record(
        &mut self, params: &KernelRecordPutParams, payload: &Value, payload_json: &str, grant: &Grant, allow_working_record: bool,
    ) -> Result<Value, KernelError> {
        let workspace_id = params.workspace_id.as_str();
        let record_id = params.record_id.as_str();
        let record_type = params.record_type.as_str();
        let grant_id = grant.grant_id.as_str();
        if record_id.is_empty() {
            return Err(KernelError::Operation("recordId is required".into()));
        }
        if record_type.is_empty() {
            return Err(KernelError::Operation("recordType is required".into()));
        }
        if self.conn.query_row("SELECT EXISTS(SELECT 1 FROM domain_records WHERE workspace_id=?1 AND record_id=?2 AND record_type IN ('workspace.filesystem','workspace.result-filesystem','workspace.filesystem-pin','workspace.revision-filesystem'))",params![workspace_id,record_id],|row|row.get::<_,bool>(0))?
        {
            return Err(KernelError::Authorization("filesystem metadata is owned by its native branch".into()));
        }
        const KNOWN_RECORD_TYPES: &[&str] = &[
            "working.draft",
            "working.result",
            "working.verification.child",
            "working.verification.parent",
            "working.review",
            "retrieval.artifact",
            "retrieval.receipt",
            "retrieval.evidence",
            "web.snapshot",
            "attachment.file",
            "attachment.delivery",
            "attachment.import",
            "attachment.managed-capture-intent",
            "material.collection",
            "material.grant",
            "agent.source-view",
            "recovery.metadata",
            "recovery.checkpoint",
            "recovery.change",
            "recovery.turn",
            "recovery.operation",
            "recovery.operation-file",
            "research.source",
            "experiment.spec",
            "experiment.input-capture",
            "extension.package-capture",
            "experiment.attempt",
            "experiment.job",
            "experiment.artifact",
            "resource.machine",
            "resource.commitment",
            "resource.sample",
            "managed.remote.object",
            "managed.remote.admission",
            "managed.remote.material",
            "managed.remote.job",
            "managed.remote.output",
            "managed.remote.shell",
            "managed.remote.scope",
            "managed.shell.target",
            "followup.definition",
            "followup.occurrence",
            "followup.observation",
            "settings.operation",
            "bot.profile",
            "bot.organization",
            "bot.group-chat",
            "bot.appearance",
            "agent.personalization",
            "ui.work",
            "ui.view",
            "ui.snapshot",
            "ui.selection",
            "media.resource",
            "computer.machine",
            "computer.desktop",
            "computer.evidence.cursor",
            "computer.evidence.step",
        ];
        if !KNOWN_RECORD_TYPES.contains(&record_type)
            && !(record_type.starts_with("retrieval.evidence.")
                && record_type.len() > "retrieval.evidence.".len())
        {
            return Err(KernelError::Operation(format!(
                "recordType is not supported: {record_type}"
            )));
        }
        if !allow_working_record
            && matches!(
                record_type,
                "working.draft"
                    | "working.result"
                    | "working.verification.child"
                    | "working.verification.parent"
                    | "working.review"
            )
        {
            return Err(KernelError::Operation(format!(
                "{record_type} must use its typed working record method"
            )));
        }
        let state = params.state.as_str();
        if state.is_empty() {
            return Err(KernelError::Operation("record state is required".into()));
        }
        if !payload.is_object() {
            return Err(KernelError::Operation(
                "payloadJson must contain an object".to_string(),
            ));
        }
        if record_type == "settings.operation" {
            let thread_id = payload.get("threadId").and_then(Value::as_str);
            let branch_id = payload.get("branchId").and_then(Value::as_str);
            if thread_id.is_none() || branch_id.is_none()
                || params.thread_id.as_deref() != thread_id
                || params.branch_id.as_deref() != branch_id
                || grant.thread_id.as_deref() != thread_id || grant.session_id.is_some()
            {
                return Err(KernelError::Authorization("settings operation does not match its original Thread/branch actor".into()));
            }
        }
        Self::validate_domain_record_payload(
            record_type,
            record_id,
            workspace_id,
            state,
            params.session_id.as_deref(),
            payload,
        )?;
        let references = &params.references;
        if record_type=="attachment.managed-capture-intent" {
            if [params.thread_id.as_deref(), params.run_id.as_deref()].into_iter().any(|owner| owner.is_none_or(|value| value.trim().is_empty()))
                || !references.is_empty() {
                return Err(KernelError::Authorization("Managed capture intent requires its original Thread and Run".into()));
            }
        }
        if record_type=="attachment.import" {
            if let Some(transport) = payload["externalTransportId"].as_str() {
                if grant.external_transport_id.as_deref() != Some(transport)
                    || grant.operation_id.as_deref() != Some(transport)
                    || grant.thread_id.as_deref() != payload["threadId"].as_str()
                    || grant.run_id.is_some() || params.run_id.is_some() {
                    return Err(KernelError::Authorization("External attachment import requires its actual conversation and transport".into()));
                }
            } else if grant.external_transport_id.is_some() {
                return Err(KernelError::Authorization("External grant cannot own a native attachment import".into()));
            }
            if params.thread_id.as_deref() != payload["threadId"].as_str() || params.run_id.as_deref() != payload["runId"].as_str()
                || (state=="ready" && (references.len()!=1 || references[0].slot != "source" || Some(references[0].object_hash.as_str()) != payload["objectHash"].as_str()))
                || (state=="preparing" && !references.is_empty()) {
                return Err(KernelError::Authorization("Attachment import must retain its exact object and original consumer".into()));
            }
        }
        let mut owner_hashes = BTreeMap::new();
        for owner_id in &params.owner_ids {
            if owner_id.is_empty() {
                return Err(KernelError::Operation("record ownerId is malformed".into()));
            }
            let hash: String = self
                .conn
                .query_row(
                    "SELECT blob_hash FROM object_owners WHERE owner_id = ?1 AND workspace_id = ?2 AND grant_id = ?3",
                    params![owner_id, workspace_id, grant_id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| KernelError::Authorization(format!("record owner is not valid: {owner_id}")))?;
            owner_hashes.insert(owner_id.to_string(), hash);
        }
        let mut normalized_refs = Vec::new();
        let mut slots = BTreeSet::new();
        for reference in references {
            let slot = reference.slot.as_str();
            if slot.is_empty() {
                return Err(KernelError::Operation("record reference slot is malformed".into()));
            }
            if !slots.insert(slot.to_string()) {
                return Err(KernelError::Operation(
                    "record reference slots must be unique".to_string(),
                ));
            }
            let hash = reference.object_hash.as_str();
            if !super::file_content::valid_reference(hash) {
                return Err(KernelError::Operation("record reference objectHash is malformed".into()));
            }
            let owner_matches = owner_hashes.values().any(|owner_hash| owner_hash == hash);
            let durable = self
                .conn
                .query_row(
                    "SELECT 1 FROM blobs WHERE hash = ?1 AND (EXISTS (SELECT 1 FROM domain_record_refs WHERE object_hash = ?1 AND workspace_id = ?2) OR EXISTS (SELECT 1 FROM root_blobs WHERE blob_hash = ?1))",
                    params![hash, workspace_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .is_some();
            if !owner_matches && !durable {
                return Err(KernelError::Authorization(
                    "record reference must consume an owner or existing durable reference"
                        .to_string(),
                ));
            }
            normalized_refs.push((slot.to_string(), hash.to_string()));
        }
        let existing = self
            .conn
            .query_row(
                "SELECT workspace_id, record_type, record_revision, revision, session_id, thread_id, run_id, branch_id, result_revision FROM domain_records WHERE record_id = ?1 AND workspace_id = ?2",
                params![record_id, workspace_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?, row.get::<_, Option<i64>>(3)?, row.get::<_, Option<String>>(4)?, row.get::<_, Option<String>>(5)?, row.get::<_, Option<String>>(6)?, row.get::<_, Option<String>>(7)?, row.get::<_, Option<i64>>(8)?)),
            )
            .optional()?;
        let expected_record_revision = params.expected_record_revision;
        let record_revision = existing.as_ref().map_or(1, |row| row.2 + 1);
        if let Some((
            existing_workspace,
            existing_type,
            existing_record_revision,
            existing_revision,
            existing_session,
            existing_thread,
            existing_run,
            existing_branch,
            existing_result_revision,
        )) = existing
        {
            if existing_workspace != workspace_id || existing_type != record_type {
                return Err(KernelError::Authorization(
                    "record identity cannot be changed".to_string(),
                ));
            }
            for (label, old, new) in [
                (
                    "sessionId",
                    existing_session.as_deref(),
                    params.session_id.as_deref(),
                ),
                (
                    "threadId",
                    existing_thread.as_deref(),
                    params.thread_id.as_deref(),
                ),
                (
                    "runId",
                    existing_run.as_deref(),
                    params.run_id.as_deref(),
                ),
                (
                    "branchId",
                    existing_branch.as_deref(),
                    params.branch_id.as_deref(),
                ),
            ] {
                if old != new {
                    return Err(KernelError::Authorization(format!(
                        "record {label} identity cannot be changed"
                    )));
                }
            }
            if existing_result_revision
                != params.result_revision
            {
                return Err(KernelError::Authorization(
                    "record resultRevision identity cannot be changed".to_string(),
                ));
            }
            if existing_revision != params.revision {
                return Err(KernelError::Authorization(
                    "record revision identity cannot be changed".to_string(),
                ));
            }
            let expected = expected_record_revision.ok_or_else(|| {
                KernelError::Operation("record update requires expectedRecordRevision".to_string())
            })?;
            if existing_record_revision != expected {
                return Err(KernelError::RecordRevisionConflict);
            }
        } else if expected_record_revision.is_some() {
            return Err(KernelError::RecordRevisionConflict);
        }
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO domain_records(record_id, workspace_id, record_type, state, session_id, thread_id, run_id, branch_id, revision, result_revision, record_revision, payload_json, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, COALESCE((SELECT created_at FROM domain_records WHERE record_id = ?1 AND workspace_id = ?2), ?13), ?13) ON CONFLICT(workspace_id, record_id) DO UPDATE SET state = excluded.state, record_revision = excluded.record_revision, payload_json = excluded.payload_json, updated_at = excluded.updated_at",
            params![record_id, workspace_id, record_type, state, Option::<String>::None, params.thread_id.as_deref(), params.run_id.as_deref(), params.branch_id.as_deref(), params.revision, params.result_revision, record_revision, payload_json, now],
        )?;
        self.conn.execute(
            "DELETE FROM domain_record_refs WHERE workspace_id = ?1 AND record_id = ?2",
            params![workspace_id, record_id],
        )?;
        for (slot, hash) in &normalized_refs {
            self.conn.execute("INSERT INTO domain_record_refs(workspace_id, record_id, slot, object_hash) VALUES (?1, ?2, ?3, ?4)", params![workspace_id, record_id, slot, hash])?;
        }
        let mut consumed = BTreeMap::new();
        for (owner_id, hash) in owner_hashes {
            if !normalized_refs
                .iter()
                .any(|(_, reference_hash)| reference_hash == &hash)
            {
                return Err(KernelError::Operation(format!(
                    "record owner is not referenced: {owner_id}"
                )));
            }
            consumed.insert(owner_id, hash);
        }
        self.consume_object_owners(workspace_id, grant_id, &consumed)?;
        self.domain_record_value(workspace_id, record_id)?
            .ok_or_else(|| KernelError::Storage("record disappeared after commit".to_string()))
    }

    pub(super) fn domain_record_get(
        &self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace_id = params_value
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("record workspaceId is required".to_string()))?;
        let record_id = params_value
            .get("recordId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("recordId is required".to_string()))?;
        self.read_domain_record(workspace_id, record_id, &self.load_grant(grant_id)?)
    }

    pub(super) fn read_domain_record(
        &self, workspace_id: &str, record_id: &str, grant: &Grant,
    ) -> Result<Value, KernelError> {
        require_record_workspace(grant, workspace_id)?;
        match self.domain_record_value(workspace_id, record_id)? {
            Some(value)
                if value.get("workspaceId").and_then(Value::as_str) == Some(workspace_id)
                    && Self::record_visible_to(&value, grant)? =>
            {
                Ok(value)
            }
            Some(value)
                if value.get("workspaceId").and_then(Value::as_str) == Some(workspace_id) =>
            {
                Err(KernelError::Authorization(
                    "record belongs to another actor".to_string(),
                ))
            }
            Some(_) => Err(KernelError::Authorization(
                "record belongs to another workspace".to_string(),
            )),
            None => Ok(Value::Null),
        }
    }

    /// A bounded page of original chunk records. Bytes, publication and drain remain
    /// owned by ExperimentService's existing records, not this index projection.
    pub(super) fn experiment_log_chunk_page(
        &self,
        input: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace = input["workspaceId"]
            .as_str()
            .ok_or_else(|| KernelError::Operation("Log workspace required".into()))?;
        let attempt = input["attemptId"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| KernelError::Operation("Log attempt required".into()))?;
        let stream = input["stream"]
            .as_str()
            .filter(|v| matches!(*v, "stdout" | "stderr"))
            .ok_or_else(|| KernelError::Operation("Log stream required".into()))?;
        let offset = input["offset"]
            .as_u64()
            .and_then(|v| i64::try_from(v).ok())
            .ok_or_else(|| KernelError::Operation("Log byte offset is not representable".into()))?;
        let end = input["endOffset"]
            .as_u64()
            .and_then(|v| i64::try_from(v).ok())
            .filter(|v| *v >= offset)
            .ok_or_else(|| KernelError::Operation("Log byte range is not representable".into()))?;
        let grant = self.load_grant(grant_id)?;
        if grant.owning_workspace.as_deref() != Some(workspace)
            && !grant.capabilities.contains("storage.admin")
        {
            return Err(KernelError::Authorization(
                "Log workspace differs from its grant".into(),
            ));
        }
        let mut q = self.conn.prepare("SELECT record_id FROM domain_records
            WHERE workspace_id=?1 AND record_type='experiment.artifact'
              AND json_extract(payload_json,'$.attemptId')=?2 AND json_extract(payload_json,'$.stream')=?3
              AND json_extract(payload_json,'$.internalLogChunk')=1
              AND json_extract(payload_json,'$.streamOffset')>=COALESCE((SELECT max(json_extract(payload_json,'$.streamOffset')) FROM domain_records
                WHERE workspace_id=?1 AND record_type='experiment.artifact' AND json_extract(payload_json,'$.attemptId')=?2
                  AND json_extract(payload_json,'$.stream')=?3 AND json_extract(payload_json,'$.internalLogChunk')=1
                  AND json_extract(payload_json,'$.streamOffset')<=?4),?4)
              AND json_extract(payload_json,'$.streamOffset')<?5
            ORDER BY json_extract(payload_json,'$.streamOffset') LIMIT 129")?;
        let ids = q
            .query_map(params![workspace, attempt, stream, offset, end], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut records = Vec::new();
        let mut next_offset = None;
        for id in ids.iter().take(128) {
            let record = self
                .domain_record_value(workspace, id)?
                .ok_or_else(|| KernelError::Storage("Indexed log record disappeared".into()))?;
            if !self.grant_can_access_domain_record(&record, grant_id)? {
                return Err(KernelError::Authorization(
                    "Log record belongs to another actor".into(),
                ));
            }
            let payload: Value =
                serde_json::from_str(record["payloadJson"].as_str().ok_or_else(|| {
                    KernelError::Storage("Log record payload is unreadable".into())
                })?)?;
            next_offset = payload["streamOffset"].as_u64().and_then(|v| {
                payload["byteLength"]
                    .as_u64()
                    .and_then(|n| v.checked_add(n))
            });
            records.push(record);
        }
        Ok(json!({"records":records,"nextOffset":if ids.len()>128 { next_offset } else { None }}))
    }

    pub(super) fn experiment_recovery(
        &self,
        input: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace = input.get("workspaceId").and_then(Value::as_str);
        let grant = self.load_grant(grant_id)?;
        if grant.session_id.is_some() || grant.thread_id.is_some() || grant.run_id.is_some()
            || grant.operation_id.is_some() || (grant.owning_workspace.is_some() && grant.owning_workspace.as_deref() != workspace)
        {
            return Err(KernelError::Authorization("experiment recovery requires a matching Host maintenance grant".into()));
        }
        // A Catalog Job may already be terminal while its Host still has to
        // collect outputs or release the execution backend. Return identities,
        // never historical attempt bodies, log chunks, or artifact contents.
        let mut query = self.conn.prepare(
            "SELECT workspace_id,json_extract(payload_json,'$.id') FROM domain_records
             WHERE record_type='experiment.attempt' AND (?1 IS NULL OR workspace_id=?1)
               AND (state IN ('submitted','queued','running','stopping')
                 OR (state IN ('completed','failed','cancelled') AND
                    (json_extract(payload_json,'$.collection')='pending'
                     OR (json_extract(payload_json,'$.commitmentId') IS NOT NULL AND coalesce(json_extract(payload_json,'$.commitmentReleased'),0)=0)
                     OR (coalesce(json_extract(payload_json,'$.spawnDispatched'),0)=0 AND json_extract(payload_json,'$.collectionCompletion') IS NULL))))
             UNION
             SELECT workspace_id,json_extract(payload_json,'$.attemptId') FROM domain_records
             WHERE record_type='experiment.job' AND (?1 IS NULL OR workspace_id=?1)
               AND state!='released' AND json_extract(payload_json,'$.executorStopped')=1
               AND EXISTS (SELECT 1 FROM domain_records a WHERE a.workspace_id=domain_records.workspace_id
                   AND a.record_id='experiment.attempt:'||json_extract(domain_records.payload_json,'$.attemptId')
                   AND json_extract(a.payload_json,'$.collection')='done')")?;
        let rows = query.query_map([workspace], |row| {
            Ok(json!({"workspaceId":row.get::<_, String>(0)?, "attemptId":row.get::<_, String>(1)?}))
        })?;
        Ok(Value::Array(rows.collect::<Result<Vec<_>, _>>()?))
    }

    /// Concrete original-domain index. Keyset identity is unaffected by record updates.
    pub(super) fn experiment_artifact_page(
        &self,
        input: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace = input
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("artifact workspace required".into()))?;
        let attempt = input
            .get("attemptId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| KernelError::Operation("artifact attempt required".into()))?;
        let grant = self.load_grant(grant_id)?;
        if grant.owning_workspace.as_deref() != Some(workspace)
            && !grant.capabilities.contains("storage.admin")
        {
            return Err(KernelError::Authorization(
                "artifact workspace differs from its grant".into(),
            ));
        }
        let after = input.get("after").and_then(Value::as_str).unwrap_or("");
        let size = input.get("pageSize").and_then(Value::as_u64).unwrap_or(128);
        if size == 0 || size >= i64::MAX as u64 {
            return Err(KernelError::Operation(
                "artifact pageSize must be positive and representable".into(),
            ));
        }
        let mut q=self.conn.prepare("SELECT record_id FROM domain_records WHERE workspace_id=?1 AND record_type='experiment.artifact' AND json_extract(payload_json,'$.attemptId')=?2 AND COALESCE(json_extract(payload_json,'$.internalLogChunk'),0)!=1 AND record_id>?3 ORDER BY record_id LIMIT ?4")?;
        let ids = q
            .query_map(params![workspace, attempt, after, size as i64 + 1], |r| {
                r.get::<_, String>(0)
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let more = ids.len() > size as usize;
        let mut records = vec![];
        for id in ids.iter().take(size as usize) {
            let value = self
                .domain_record_value(workspace, id)?
                .ok_or_else(|| KernelError::Storage("indexed artifact disappeared".into()))?;
            if !self.grant_can_access_domain_record(&value, grant_id)? {
                return Err(KernelError::Authorization(
                    "artifact record is outside the reader scope".into(),
                ));
            }
            records.push(value);
        }
        let next = if more {
            ids.get(size as usize - 1).cloned()
        } else {
            None
        };
        Ok(json!({"records":records,"nextCursor":next}))
    }

    pub(super) fn domain_record_list(
        &self, input: &Value, grant_id: &str, record_type: Option<&str>,
    ) -> Result<Value, KernelError> {
        let field = |key| input.get(key).and_then(Value::as_str).map(str::to_owned);
        let query = KernelRecordListParams {
            workspace_id: field("workspaceId").ok_or_else(|| KernelError::Operation("record workspaceId is required".into()))?,
            record_type: record_type.map(str::to_owned).or_else(|| field("recordType")),
            session_id: field("sessionId"), thread_id: field("threadId"),
            run_id: field("runId"), branch_id: field("branchId"),
            cursor: input["cursor"].as_i64(), page_size: input["pageSize"].as_i64(),
        };
        self.list_domain_records(&query, &self.load_grant(grant_id)?)
    }

    fn list_domain_records(
        &self, query: &KernelRecordListParams, grant: &Grant,
    ) -> Result<Value, KernelError> {
        let workspace = &query.workspace_id;
        require_record_workspace(grant, workspace)?;
        let size = query.page_size.filter(|value| *value >= 0).unwrap_or(128);
        let cursor = query.cursor.filter(|value| *value >= 0).unwrap_or(0);
        if size == 0 {
            return Err(KernelError::Operation("pageSize must be positive when supplied".into()));
        }
        let legacy = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM domain_records WHERE workspace_id=?1
              AND session_id IS NOT NULL AND (?2 IS NULL OR record_type=?2))",
            params![workspace, query.record_type], |row| row.get::<_, bool>(0),
        )?;
        if legacy {
            return Err(KernelError::Authorization("legacy session record owner is not supported; stored assets were not changed".into()));
        }
        if query.session_id.is_some() {
            return Ok(json!({"records": [], "nextCursor": null}));
        }
        // Page the rows the grant can see before reading their payloads or references.
        // NULL is an unbound owner and remains visible to more specific actor grants.
        let mut statement = self.conn.prepare_cached(
            "SELECT record_id FROM domain_records
             WHERE workspace_id=?1 AND (?2 IS NULL OR record_type=?2)
               AND (?3 IS NULL OR thread_id=?3) AND (?4 IS NULL OR run_id=?4) AND (?5 IS NULL OR branch_id=?5)
               AND (?6 OR ((thread_id IS NULL OR thread_id=?7) AND (run_id IS NULL OR run_id=?8)))
             ORDER BY updated_at, record_id LIMIT ?9 OFFSET ?10",
        )?;
        let ids = statement.query_map(params![workspace, query.record_type, query.thread_id, query.run_id,
                query.branch_id, record_maintenance(grant), grant.thread_id, grant.run_id, size.saturating_add(1), cursor],
            |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        let size = usize::try_from(size).unwrap_or(usize::MAX);
        let has_more = ids.len() > size;
        let records = ids.iter().take(size).map(|id| {
            self.domain_record_value(workspace, id)?.ok_or_else(|| KernelError::Storage("record disappeared during its own page read".into()))
        }).collect::<Result<Vec<_>, KernelError>>()?;
        let next = has_more.then(|| cursor.saturating_add(records.len() as i64));
        Ok(json!({"records":records,"nextCursor":next}))
    }

    #[cfg(test)]
    pub(super) fn domain_record_workspaces(&self, input: &Value, grant_id: &str) -> Result<Value, KernelError> {
        self.record_type_workspaces(input["recordType"].as_str().unwrap_or_default(), &self.load_grant(grant_id)?)
    }

    /// Cross-workspace discovery of durable work after a restart.
    fn record_type_workspaces(&self, record_type: &str, grant: &Grant) -> Result<Value, KernelError> {
        if record_type.is_empty() {
            return Err(KernelError::Operation("recordType is required".into()));
        }
        if !record_maintenance(grant) {
            return Err(KernelError::Authorization("record workspace enumeration requires a maintenance grant".into()));
        }
        let mut workspace_ids = self.conn.prepare_cached(
            "SELECT DISTINCT workspace_id FROM domain_records WHERE record_type=?1 ORDER BY workspace_id",
        )?.query_map([record_type], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        if matches!(record_type, "ui.work" | "ui.view" | "ui.snapshot" | "ui.selection") {
            for row in self.conn.prepare("SELECT DISTINCT w.workspace_id FROM operations o JOIN operation_owners w ON w.operation_id=o.operation_id
                WHERE o.kind='storage.record.release' AND o.state='committed' AND json_extract(o.result_json,'$.uiCleanup.pending')=1
                AND json_extract(o.result_json,'$.uiCleanup.recordType')=?1")?
                .query_map([record_type], |row| row.get::<_, String>(0))? { workspace_ids.push(row?); }
            workspace_ids.sort(); workspace_ids.dedup();
        }
        Ok(json!({ "workspaceIds": workspace_ids }))
    }

    pub(super) fn ui_record_release_objects(&self, params_value: &Value) -> Result<Option<(String, BTreeSet<String>)>, KernelError> {
        let workspace = params_value.get("workspaceId").and_then(Value::as_str).unwrap_or("");
        let record = params_value.get("recordId").and_then(Value::as_str).unwrap_or("");
        let record_type: Option<String> = self.conn.query_row(
            "SELECT record_type FROM domain_records WHERE workspace_id=?1 AND record_id=?2 AND record_type IN ('ui.work','ui.view','ui.snapshot','ui.selection')",
            params![workspace, record], |row| row.get(0)).optional()?;
        let Some(record_type) = record_type else { return Ok(None); };
        let references = self.conn.prepare("SELECT object_hash FROM domain_record_refs WHERE workspace_id=?1 AND record_id=?2")?
            .query_map(params![workspace, record], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<BTreeSet<_>, _>>()?;
        Ok(Some((record_type, references)))
    }

    #[cfg(test)]
    pub(super) fn domain_record_release(
        &mut self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace_id = self.validate_domain_record_identity(params_value, grant_id)?;
        let record_id = params_value
            .get("recordId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("recordId is required".to_string()))?;
        let existing = self.admit_record_owner(&workspace_id, record_id, &self.load_grant(grant_id)?)?;
        self.release_domain_record(&workspace_id, record_id, existing.as_deref(), false)
    }

    fn release_domain_record(
        &mut self, workspace_id: &str, record_id: &str, record_type: Option<&str>, allow_working_record: bool,
    ) -> Result<Value, KernelError> {
        let Some(record_type) = record_type else { return Ok(json!({"recordId":record_id,"released":false})); };
        if matches!(record_type, "workspace.filesystem" | "workspace.result-filesystem" | "workspace.filesystem-pin" | "workspace.revision-filesystem") {
                return Err(KernelError::Authorization("filesystem metadata is released with its native branch".into()));
        }
        let release_ui_receipts = matches!(record_type, "ui.work" | "ui.view" | "ui.snapshot" | "ui.selection");
        if !allow_working_record && matches!(record_type, "working.draft" | "working.result"
            | "working.verification.child" | "working.verification.parent" | "working.review")
        {
            return Err(KernelError::Operation(format!("{record_type} must use its typed working release method")));
        }
        let deleted = self.conn.execute(
            "DELETE FROM domain_records WHERE record_id = ?1 AND workspace_id = ?2",
            params![record_id, workspace_id],
        )?;
        if release_ui_receipts && deleted > 0 {
            // UI retirement is final for this record. Its original put receipts
            // contain interaction payloads too, not just replay identities. The
            // enclosing storage dispatch transaction retires both atomically.
            let retired: Vec<String> = self.conn.prepare("DELETE FROM operations WHERE kind='storage.record.put' AND state='committed'
                AND json_extract(result_json,'$.workspaceId')=?1 AND json_extract(result_json,'$.recordId')=?2
                AND json_extract(result_json,'$.recordType') IN ('ui.work','ui.view','ui.snapshot','ui.selection')
                AND operation_id IN (SELECT operation_id FROM operation_owners WHERE workspace_id=?1)
                AND NOT EXISTS(SELECT 1 FROM operation_owners owner WHERE owner.operation_id=operations.operation_id AND owner.workspace_id!=?1) RETURNING operation_id")?
                .query_map(params![workspace_id, record_id], |row| row.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            for operation in retired {
                self.conn.execute("DELETE FROM operation_owners WHERE operation_id=?1", [operation])?;
            }
        }
        Ok(json!({"recordId": record_id, "released": deleted > 0}))
    }

    pub(super) fn working_record_release(
        &mut self,
        params_value: &Value,
        grant_id: &str,
        expected_type: &str,
    ) -> Result<Value, KernelError> {
        let workspace_id = self.validate_domain_record_identity(params_value, grant_id)?;
        let record_id = params_value
            .get("recordId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| KernelError::Operation("recordId is required".to_string()))?;
        let Some(value) = self.domain_record_value(&workspace_id, record_id)? else {
            return Ok(json!({"recordId": record_id, "released": false}));
        };
        let actual_type = value
            .get("recordType")
            .and_then(Value::as_str)
            .unwrap_or("");
        let type_matches = actual_type == expected_type
            || (expected_type == "working.verification"
                && matches!(
                    actual_type,
                    "working.verification.child" | "working.verification.parent"
                ));
        if !type_matches {
            return Err(KernelError::Operation(
                "working record type mismatch".to_string(),
            ));
        }
        if !self.grant_can_access_domain_record(&value, grant_id)? {
            return Err(KernelError::Authorization(
                "record belongs to another actor".to_string(),
            ));
        }
        if expected_type == "working.result" {
            self.clear_fixed_text_snapshots();
            let branch_id = value
                .get("branchId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    KernelError::Storage("working result branch identity is missing".to_string())
                })?;
            let revision = value
                .get("resultRevision")
                .and_then(Value::as_i64)
                .ok_or_else(|| {
                    KernelError::Storage("working result revision identity is missing".to_string())
                })?;
            let head_revision: i64 = self
                .conn
                .query_row(
                    "SELECT head_revision FROM branches WHERE branch_id = ?1 AND workspace_id = ?2",
                    params![branch_id, workspace_id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| {
                    KernelError::Operation("working result branch is unavailable".to_string())
                })?;
            if head_revision == revision {
                return Err(KernelError::Operation(
                    "the branch head result cannot be released".to_string(),
                ));
            }
            let legacy_dependent: bool = self.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM domain_records WHERE workspace_id = ?1 AND branch_id = ?2 AND result_revision = ?3 AND session_id IS NOT NULL AND record_type IN ('working.verification.child', 'working.verification.parent', 'working.review'))",
                params![workspace_id, branch_id, revision], |row| row.get(0),
            )?;
            if legacy_dependent {
                return Err(KernelError::Authorization("legacy session result dependent is not supported; stored assets were not changed".into()));
            }
            let released_dependents = self.conn.execute(
                "DELETE FROM domain_records WHERE workspace_id = ?1 AND branch_id = ?2 AND result_revision = ?3 AND record_type IN ('working.verification.child', 'working.verification.parent', 'working.review')",
                params![workspace_id, branch_id, revision],
            )?;
            self.release_result_filesystem(&workspace_id,record_id)?;
            self.release_filesystem_revision(branch_id, &workspace_id, revision)?;
            self.conn.execute(
                "DELETE FROM domain_records WHERE record_id = ?1 AND workspace_id = ?2",
                params![record_id, workspace_id],
            )?;
            self.conn.execute(
                "DELETE FROM revisions WHERE branch_id = ?1 AND revision = ?2",
                params![branch_id, revision],
            )?;
            return Ok(
                json!({"recordId": record_id, "released": true, "releasedDependents": released_dependents, "branchId": branch_id, "resultRevision": revision}),
            );
        }
        if expected_type == "working.draft" {
            let branch_id = value
                .get("branchId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    KernelError::Storage("working draft branch identity is missing".to_string())
                })?;
            if !branch_id.starts_with("working-draft:") {
                return Err(KernelError::Storage(
                    "working draft branch identity is invalid".to_string(),
                ));
            }
            self.conn.execute(
                "DELETE FROM domain_records WHERE record_id = ?1 AND workspace_id = ?2",
                params![record_id, workspace_id],
            )?;
            self.conn.execute(
                "DELETE FROM branches WHERE branch_id = ?1 AND workspace_id = ?2",
                params![branch_id, workspace_id],
            )?;
            self.conn.execute(
                "DELETE FROM revisions WHERE branch_id = ?1",
                params![branch_id],
            )?;
            return Ok(json!({"recordId": record_id, "released": true, "branchId": branch_id}));
        }
        self.release_domain_record(&workspace_id, record_id, Some(actual_type), true)
    }

    fn published_revision_root(
        &self,
        workspace_id: &str,
        branch_id: &str,
        revision: i64,
    ) -> Result<String, KernelError> {
        self.conn
            .query_row(
                "SELECT r.root_hash FROM revisions r JOIN branches b ON b.branch_id = r.branch_id WHERE r.branch_id = ?1 AND r.revision = ?2 AND b.workspace_id = ?3",
                params![branch_id, revision, workspace_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| KernelError::Operation(format!(
                "published working revision is unavailable: {branch_id}@{revision}"
            )))
    }

    fn validate_result_binding(
        &self,
        workspace_id: &str,
        branch_id: &str,
        result_revision: i64,
        root: &str,
    ) -> Result<(), KernelError> {
        let revision_root =
            self.published_revision_root(workspace_id, branch_id, result_revision)?;
        if revision_root != root {
            return Err(KernelError::Operation(
                "working record root does not match its published revision".to_string(),
            ));
        }
        let result_record = format!("working-result:{branch_id}@{result_revision}");
        let retained: Option<i64> = self
            .conn
            .query_row(
                "SELECT 1 FROM domain_records WHERE workspace_id = ?1 AND record_id = ?2 AND record_type = 'working.result' AND branch_id = ?3 AND result_revision = ?4 LIMIT 1",
                params![workspace_id, result_record, branch_id, result_revision],
                |row| row.get(0),
            )
            .optional()?;
        if retained.is_none() {
            return Err(KernelError::Operation(
                "working record must bind a retained result".to_string(),
            ));
        }
        Ok(())
    }

    /// Product-facing records deliberately use domain-shaped wire methods.  The catalog keeps a
    /// compact JSON envelope internally, but callers cannot select an arbitrary record type or
    /// submit an untyped payload through these methods.
    pub(super) fn working_record_put(
        &mut self,
        method: &str,
        record_type: &str,
        state: &str,
        document_field: &str,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let document = params_value
            .get(document_field)
            .ok_or_else(|| KernelError::Operation(format!("{method} requires {document_field}")))?;
        let object = document
            .as_object()
            .ok_or_else(|| KernelError::Operation(format!("{document_field} must be an object")))?;
        if let Err(error) =
            crate::protocol_generated::validate_generated_working_document(record_type, document)
        {
            return Err(KernelError::Operation(format!(
                "{method} document is malformed: {error}"
            )));
        }
        let workspace_id = params_value
            .get("workspaceId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                KernelError::Operation("working record workspaceId is required".to_string())
            })?;
        let record_id = params_value
            .get("recordId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                KernelError::Operation("working record recordId is required".to_string())
            })?;
        let same = |field: &str| -> Result<(), KernelError> {
            if let Some(value) = object.get(field).and_then(Value::as_str) {
                if params_value.get(field).and_then(Value::as_str) != Some(value) {
                    return Err(KernelError::Operation(format!(
                        "{method} document {field} does not match its identity"
                    )));
                }
            }
            Ok(())
        };
        for field in ["workspaceId", "branchId", "root"] {
            if params_value.get(field).is_some() {
                same(field)?;
            }
        }
        if let Some(revision) = params_value.get("resultRevision").and_then(Value::as_i64) {
            if object
                .get("resultRevision")
                .and_then(Value::as_i64)
                .is_some_and(|value| value != revision)
            {
                return Err(KernelError::Operation(format!(
                    "{method} resultRevision does not match its identity"
                )));
            }
        }
        if matches!(record_type, "working.result" | "working.draft")
            && object.keys().any(|key| key == "payloadJson")
        {
            return Err(KernelError::Operation(format!(
                "{method} document cannot contain payloadJson"
            )));
        }
        if record_type == "working.result"
            && (object.contains_key("baseStates") || object.contains_key("pathStates"))
            && !object.contains_key("baseRoot")
        {
            return Err(KernelError::Operation(
                "working.result state maps require the publish-time baseRoot".to_string(),
            ));
        }
        if record_type == "working.result" {
            let branch_id = params_value
                .get("branchId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    KernelError::Operation("working.result branchId is required".to_string())
                })?;
            let result_revision = params_value
                .get("resultRevision")
                .and_then(Value::as_i64)
                .filter(|value| *value > 0)
                .ok_or_else(|| {
                    KernelError::Operation("working.result resultRevision is required".to_string())
                })?;
            let expected_record_id = format!("working-result:{branch_id}@{result_revision}");
            if record_id != expected_record_id {
                return Err(KernelError::Operation(
                    "working.result recordId does not match branchId/resultRevision".to_string(),
                ));
            }
            let expected_root: Option<String> = self
                .conn
                .query_row(
                    "SELECT root_hash FROM revisions WHERE branch_id = ?1 AND revision = ?2",
                    params![branch_id, result_revision],
                    |row| row.get(0),
                )
                .optional()?;
            let expected_root = expected_root.ok_or_else(|| {
                KernelError::Operation("working.result revision is not published".to_string())
            })?;
            if params_value.get("root").and_then(Value::as_str) != Some(expected_root.as_str())
                || object.get("root").and_then(Value::as_str) != Some(expected_root.as_str())
            {
                return Err(KernelError::Operation(
                    "working.result root does not match published revision".to_string(),
                ));
            }
            let base_root: String = self
                .conn
                .query_row(
                    "SELECT base_root FROM branches WHERE branch_id = ?1 AND workspace_id = ?2",
                    params![branch_id, workspace_id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| {
                    KernelError::Operation("working.result branch is not available".to_string())
                })?;
            let mut added = Vec::new();
            let mut removed = Vec::new();
            let mut changed = Vec::new();
            self.diff_nodes(
                &base_root,
                &expected_root,
                "",
                &mut added,
                &mut removed,
                &mut changed,
            )?;
            let mut expected_paths = added;
            expected_paths.extend(removed);
            expected_paths.extend(changed);
            expected_paths.sort();
            let mut supplied_paths = object
                .get("changedPaths")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    KernelError::Operation("working.result changedPaths is required".to_string())
                })?
                .iter()
                .map(|value| {
                    value.as_str().map(str::to_string).ok_or_else(|| {
                        KernelError::Operation(
                            "working.result changedPaths contains a non-string".to_string(),
                        )
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
            supplied_paths.sort();
            if supplied_paths != expected_paths {
                return Err(KernelError::Operation(
                    "working.result changedPaths do not match the published root diff".to_string(),
                ));
            }
            let files = object
                .get("diffStats")
                .and_then(Value::as_object)
                .and_then(|stats| stats.get("files"))
                .and_then(Value::as_i64);
            if files != Some(expected_paths.len() as i64) {
                return Err(KernelError::Operation(
                    "working.result diffStats.files does not match changedPaths".to_string(),
                ));
            }
            Self::require_no_working_owner_ids(params_value)?;
            let supplied_references = Self::working_reference_map(params_value)?;
            let mut expected_references = BTreeMap::new();
            for path in &expected_paths {
                if let Some(hash) = self
                    .root_get(&base_root, path)?
                    .as_ref()
                    .and_then(PathState::object_hash)
                {
                    expected_references.insert(format!("base:{path}"), hash.to_string());
                }
                if let Some(hash) = self
                    .root_get(&expected_root, path)?
                    .as_ref()
                    .and_then(PathState::object_hash)
                {
                    expected_references.insert(format!("result:{path}"), hash.to_string());
                }
            }
            if supplied_references != expected_references {
                return Err(KernelError::Operation(
                    "working.result references do not match the published base/result states"
                        .to_string(),
                ));
            }
            // Frozen provenance: the document's base/path state maps must
            // mirror the publish-time roots so a later baseline rebase cannot
            // silently rewrite this revision's provenance (3.18D). A put
            // replays alongside its publish, so `base_root` is still the base
            // the result was published on.
            let document_base_root =
                object
                    .get("baseRoot")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        KernelError::Operation("working.result baseRoot is required".to_string())
                    })?;
            if document_base_root != base_root {
                return Err(KernelError::Operation(
                    "working.result baseRoot does not match the publish-time baseline".to_string(),
                ));
            }
            let state_map = |key: &str| -> Result<&serde_json::Map<String, Value>, KernelError> {
                object.get(key).and_then(Value::as_object).ok_or_else(|| {
                    KernelError::Operation(format!("working.result {key} is required"))
                })
            };
            let base_states = state_map("baseStates")?;
            let path_states = state_map("pathStates")?;
            if base_states.len() != expected_paths.len()
                || path_states.len() != expected_paths.len()
            {
                return Err(KernelError::Operation(
                    "working.result state maps must cover exactly the changed paths".to_string(),
                ));
            }
            let missing_state = json!({"kind": "missing"});
            for path in &expected_paths {
                let expected_base = self
                    .root_get(&base_root, path)?
                    .map(|state| serde_json::to_value(state))
                    .transpose()
                    .map_err(|error| {
                        KernelError::Operation(format!(
                            "working.result base state encode failed: {error}"
                        ))
                    })?
                    .unwrap_or_else(|| missing_state.clone());
                if base_states.get(path) != Some(&expected_base) {
                    return Err(KernelError::Operation(format!(
                        "working.result baseStates[{path}] does not match the publish-time baseline"
                    )));
                }
                let expected_result = self
                    .root_get(&expected_root, path)?
                    .map(|state| serde_json::to_value(state))
                    .transpose()
                    .map_err(|error| {
                        KernelError::Operation(format!(
                            "working.result result state encode failed: {error}"
                        ))
                    })?
                    .unwrap_or_else(|| missing_state.clone());
                if path_states.get(path) != Some(&expected_result) {
                    return Err(KernelError::Operation(format!(
                        "working.result pathStates[{path}] does not match the published result"
                    )));
                }
            }
        } else if record_type == "working.draft" {
            let id = object
                .get("id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    KernelError::Operation("working.draft id is required".to_string())
                })?;
            let branch_id = params_value
                .get("branchId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    KernelError::Operation("working.draft branchId is required".to_string())
                })?;
            let revision = params_value
                .get("revision")
                .and_then(Value::as_i64)
                .filter(|value| *value > 0)
                .ok_or_else(|| {
                    KernelError::Operation("working.draft revision is required".to_string())
                })?;
            let root = params_value
                .get("root")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    KernelError::Operation("working.draft root is required".to_string())
                })?;
            if record_id != id || branch_id != format!("working-draft:{id}") {
                return Err(KernelError::Operation(
                    "working.draft record and branch identities do not match its id".to_string(),
                ));
            }
            for (field, expected) in [
                ("workspaceId", workspace_id),
                ("branchId", branch_id),
                ("root", root),
            ] {
                if object.get(field).and_then(Value::as_str) != Some(expected) {
                    return Err(KernelError::Operation(format!(
                        "working.draft {field} does not match its identity"
                    )));
                }
            }
            if object.get("revision").and_then(Value::as_i64) != Some(revision) {
                return Err(KernelError::Operation(
                    "working.draft revision does not match its identity".to_string(),
                ));
            }
            if self.published_revision_root(workspace_id, branch_id, revision)? != root {
                return Err(KernelError::Operation(
                    "working.draft root does not match its published revision".to_string(),
                ));
            }
            Self::require_no_working_owner_ids(params_value)?;
            let provenance = object
                .get("provenance")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    KernelError::Operation("working.draft provenance is required".to_string())
                })?;
            let mut expected_references = BTreeMap::new();
            let mut paths = BTreeSet::new();
            for item in provenance {
                let path = item.get("path").and_then(Value::as_str).ok_or_else(|| {
                    KernelError::Operation("working.draft provenance path is malformed".to_string())
                })?;
                let canonical = Self::validate_path(path)?.join("/");
                if canonical != path || !paths.insert(canonical.clone()) {
                    return Err(KernelError::Operation(
                        "working.draft provenance paths must be canonical and unique".to_string(),
                    ));
                }
                let state = self.root_get(root, &canonical)?.ok_or_else(|| {
                    KernelError::Operation(format!(
                        "working.draft provenance path is absent from its root: {canonical}"
                    ))
                })?;
                let hash = state.object_hash().ok_or_else(|| {
                    KernelError::Operation(format!(
                        "working.draft provenance path is not a regular file: {canonical}"
                    ))
                })?;
                expected_references.insert(format!("draft:{canonical}"), hash.to_string());
            }
            for (path, state) in self.root_entries(root)? {
                if state.object_hash().is_some() && !paths.contains(&path) {
                    return Err(KernelError::Operation(format!(
                        "working.draft root contains a file without provenance: {path}"
                    )));
                }
            }
            if Self::working_reference_map(params_value)? != expected_references {
                return Err(KernelError::Operation(
                    "working.draft references do not match its fixed revision".to_string(),
                ));
            }
        } else if matches!(
            record_type,
            "working.verification.child" | "working.verification.parent" | "working.review"
        ) {
            let thread_id = params_value
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| KernelError::Operation(format!("{method} threadId is required")))?;
            let branch_id = params_value
                .get("branchId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| KernelError::Operation(format!("{method} branchId is required")))?;
            let result_revision = params_value
                .get("resultRevision")
                .and_then(Value::as_i64)
                .filter(|value| *value > 0)
                .ok_or_else(|| {
                    KernelError::Operation(format!("{method} resultRevision is required"))
                })?;
            let root = params_value
                .get("root")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| KernelError::Operation(format!("{method} root is required")))?;
            self.validate_result_binding(workspace_id, branch_id, result_revision, root)?;
            Self::require_no_working_owner_ids(params_value)?;
            if !Self::working_reference_map(params_value)?.is_empty() {
                return Err(KernelError::Operation(
                    "verification and review records cannot attach unrelated content references"
                        .to_string(),
                ));
            }
            let expected_record_id = match record_type {
                "working.verification.child" => {
                    if object.get("resultRevision").and_then(Value::as_i64) != Some(result_revision)
                        || object.get("branchId").and_then(Value::as_str) != Some(branch_id)
                        || object.get("resultTreeHash").and_then(Value::as_str) != Some(root)
                    {
                        return Err(KernelError::Operation(
                            "child verification does not match its result identity".to_string(),
                        ));
                    }
                    format!("working-verification:child:{thread_id}:{result_revision}")
                }
                "working.verification.parent" => {
                    if object.get("mergedResultRevision").and_then(Value::as_i64)
                        != Some(result_revision)
                    {
                        return Err(KernelError::Operation(
                            "parent verification does not match its result identity".to_string(),
                        ));
                    }
                    format!("working-verification:parent:{thread_id}:{result_revision}")
                }
                _ => {
                    if object.get("resultRevision").and_then(Value::as_i64) != Some(result_revision)
                    {
                        return Err(KernelError::Operation(
                            "review does not match its result identity".to_string(),
                        ));
                    }
                    let status = object.get("status").and_then(Value::as_str).unwrap_or("");
                    if !matches!(status, "running" | "completed" | "failed" | "cancelled") {
                        return Err(KernelError::Operation(
                            "working review status is invalid".to_string(),
                        ));
                    }
                    format!("working-review:{thread_id}:{result_revision}")
                }
            };
            if record_id != expected_record_id {
                return Err(KernelError::Operation(format!(
                    "{method} recordId does not match its identity"
                )));
            }
        }
        use serde::Deserialize;
        let mut document = document.clone();
        if record_type == "working.result" {
            // A caller-authored legacy put has no original candidate watermark.
            // Do not manufacture historical interpretation from today's receipt.
            document.as_object_mut().expect("validated working document").remove("textFormats");
        }
        let field = |key| params_value.get(key).and_then(Value::as_str).map(str::to_owned);
        let translated = KernelRecordPutParams {
            operation_id: field("operationId").ok_or_else(|| KernelError::Operation(format!("{method} requires operationId")))?,
            record_id: record_id.to_owned(),
            workspace_id: workspace_id.to_owned(),
            record_type: record_type.to_owned(),
            state: state.to_owned(),
            session_id: field("sessionId"), thread_id: field("threadId"), run_id: field("runId"), branch_id: field("branchId"),
            revision: params_value["revision"].as_i64(),
            result_revision: params_value["resultRevision"].as_i64(),
            expected_record_revision: params_value["expectedRecordRevision"].as_i64(),
            payload_json: serde_json::to_string(&document)?,
            owner_ids: Vec::deserialize(&params_value["ownerIds"])?,
            references: Vec::deserialize(&params_value["references"])?,
        };
        let grant = self.load_grant(grant_id)?;
        admit_record_identity(&grant, workspace_id, translated.session_id.is_some(),
            translated.thread_id.as_deref(), translated.run_id.as_deref())?;
        let value = self.persist_domain_record(&translated, &document, &translated.payload_json, &grant, true)?;
        Ok(
            json!({"record": document, "recordId": record_id, "workspaceId": workspace_id, "recordRevision": value.get("recordRevision"), "references": value.get("references")}),
        )
    }

    pub(super) fn working_record_get(
        &self,
        params_value: &Value,
        grant_id: &str,
        expected_type: &str,
    ) -> Result<Value, KernelError> {
        let value = self.domain_record_get(params_value, grant_id)?;
        if value.is_null() {
            return Ok(Value::Null);
        }
        if value.get("recordType").and_then(Value::as_str) != Some(expected_type) {
            return Err(KernelError::Operation(
                "working record type mismatch".to_string(),
            ));
        }
        let payload = value
            .get("payloadJson")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                KernelError::Storage("working record payload disappeared".to_string())
            })?;
        let document = serde_json::from_str::<Value>(payload).map_err(|error| {
            KernelError::Storage(format!("working record payload is corrupt: {error}"))
        })?;
        Ok(
            json!({"record": document, "recordId": value.get("recordId"), "workspaceId": value.get("workspaceId"), "recordRevision": value.get("recordRevision"), "references": value.get("references")}),
        )
    }

    pub(super) fn working_record_list(
        &self,
        params_value: &Value,
        grant_id: &str,
        expected_type: &str,
    ) -> Result<Value, KernelError> {
        let value = self.domain_record_list(params_value, grant_id, Some(expected_type))?;
        let records = value
            .get("records")
            .and_then(Value::as_array)
            .ok_or_else(|| KernelError::Storage("working record list is malformed".to_string()))?
            .iter()
            .map(|record| {
                let payload = record.get("payloadJson").and_then(Value::as_str).ok_or_else(|| KernelError::Storage("working record payload disappeared".to_string()))?;
                let document = serde_json::from_str::<Value>(payload).map_err(|error| KernelError::Storage(format!("working record payload is corrupt: {error}")))?;
                Ok(json!({"record": document, "recordId": record.get("recordId"), "workspaceId": record.get("workspaceId"), "recordRevision": record.get("recordRevision"), "references": record.get("references")}))
            })
            .collect::<Result<Vec<_>, KernelError>>()?;
        Ok(json!({"records": records, "nextCursor": value.get("nextCursor")}))
    }
}

impl Storage {
    pub(super) fn insert_prepared_working_result(
        &mut self,
        prepared: &super::result_publication::PreparedWorkingResult,
    ) -> Result<(), KernelError> {
        self.conn.execute("INSERT INTO domain_records(record_id,workspace_id,record_type,state,branch_id,result_revision,record_revision,payload_json,created_at,updated_at) VALUES(?1,?2,'working.result','published',?3,?4,1,?5,?6,?6)",
            params![prepared.record_id,prepared.workspace,prepared.branch_id,prepared.revision,prepared.payload,now_ms()])?;
        let mut statement=self.conn.prepare("INSERT INTO domain_record_refs(workspace_id,record_id,slot,object_hash) VALUES(?1,?2,?3,?4)")?;
        for (slot, hash) in &prepared.references {
            statement.execute(params![prepared.workspace, prepared.record_id, slot, hash])?;
        }
        Ok(())
    }
}

impl Storage {
    /// The original branch creation transaction owns this short provenance reference.
    pub(super) fn insert_source_provenance(
        &mut self,
        workspace: &str,
        branch: &str,
        root: &str,
        reference: &Value,
    ) -> Result<Value, KernelError> {
        let record_id = format!("working-source:{branch}");
        let hash = reference["objectHash"]
            .as_str()
            .ok_or_else(|| KernelError::Operation("source provenance hash missing".into()))?;
        let result = json!({"objectHash":hash,"recordId":record_id,"slot":"source-provenance"});
        let payload =
            serde_json::to_string(&json!({"branchId":branch,"root":root,"provenance":result}))?;
        self.conn.execute("INSERT INTO domain_records(record_id,workspace_id,record_type,state,branch_id,revision,record_revision,payload_json,created_at,updated_at) VALUES(?1,?2,'working.source','captured',?3,0,1,?4,?5,?5)",params![record_id,workspace,branch,payload,now_ms()])?;
        self.conn.execute("INSERT INTO domain_record_refs(workspace_id,record_id,slot,object_hash) VALUES(?1,?2,'source-provenance',?3)",params![workspace,record_id,hash])?;
        Ok(result)
    }
}

#[cfg(test)]
mod artifact_page_tests {
    use super::*;
    #[test]
    fn experiment_intent_can_settle_before_its_spec_is_prepared() {
        let mut payload = json!({"id":"attempt","specId":null,"backend":"unresolved"});
        let validate = |state: &str, payload: &Value| Storage::validate_domain_record_payload(
            "experiment.attempt", "experiment.attempt:attempt", "workspace", state, None, payload);
        for state in ["submitted", "stopping", "failed", "cancelled", "lost"] {
            validate(state, &payload).unwrap();
        }
        for state in ["queued", "running", "completed"] { assert!(validate(state, &payload).is_err()); }
        payload["backend"] = json!("local");
        assert!(validate("submitted", &payload).is_err());
        payload["specId"] = json!("immutable-spec");
        validate("running", &payload).unwrap();
    }
    #[test]
    fn ui_retirement_removes_only_its_original_put_payloads() {
        let root = std::env::temp_dir().join(format!("ui-retirement-{}", Uuid::new_v4()));
        let mut storage = Storage::open(&root, "host").unwrap();
        storage.issue_grant(&json!({"grantId":"owner","hostGeneration":"generation","capabilities":["storage.admin"],
            "pathScopes":[]}), "host","generation",&root.to_string_lossy(),"epoch").unwrap();
        let dispatch = |storage: &mut Storage, method: &str, input: &Value| {
            let (grant, input) = storage.authorize(Some("owner"), "epoch", "host", "generation", method, input).unwrap();
            storage.dispatch(method, &input, Some("owner"), &grant).unwrap()
        };
        let exists = |storage: &Storage, operation: &str| storage.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM operations WHERE operation_id=?1)", [operation], |row| row.get::<_, bool>(0)).unwrap();
        for kind in ["ui.work", "ui.view", "ui.snapshot", "ui.selection"] {
            for (workspace, record, operation) in [("family", "removed", "original"), ("family", "retained", "retained"), ("other", "removed", "other")] {
                let input = json!({"operationId":format!("{kind}-{operation}"),"workspaceId":workspace,"recordId":format!("{kind}:{record}"),
                    "recordType":kind,"state":"active","payloadJson":"{\"private\":\"interaction\"}","references":[],"ownerIds":[]});
                dispatch(&mut storage, "storage.record.put", &input);
            }
            dispatch(&mut storage, "storage.record.release", &json!({"operationId":format!("{kind}-release"),"workspaceId":"family","recordId":format!("{kind}:removed")}));
            assert!(!exists(&storage, &format!("{kind}-original")));
            assert!(exists(&storage, &format!("{kind}-retained")));
            assert!(exists(&storage, &format!("{kind}-other")));
            assert!(exists(&storage, &format!("{kind}-release")));
            assert!(!storage.conn.query_row("SELECT EXISTS(SELECT 1 FROM operation_owners WHERE operation_id=?1)", [format!("{kind}-original")], |row| row.get::<_, bool>(0)).unwrap());
        }
        drop(storage); std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bot_appearance_record_retains_media_across_restart_and_releases_it() {
        let root = std::env::temp_dir().join(format!("bot-appearance-{}", Uuid::new_v4()));
        let open = || {
            let mut storage = Storage::open(&root, "host").unwrap();
            storage.issue_grant(&json!({"grantId":"owner","hostGeneration":"generation","capabilities":["storage.read","storage.write","storage.maintenance"],
                "owningWorkspace":"__varin_bots__","executionWorkspace":"__varin_bots__","pathScopes":[""]}),
                "host", "generation", &root.to_string_lossy(), "epoch").unwrap();
            storage
        };
        let dispatch = |storage: &mut Storage, method: &str, input: &Value| {
            let (grant, input) = storage.authorize(Some("owner"), "epoch", "host", "generation", method, input).unwrap();
            storage.dispatch(method, &input, Some("owner"), &grant).unwrap()
        };
        let hash = format!("sha256-{}", hex::encode(Sha256::digest(b"image")));
        let mut storage = open();
        dispatch(&mut storage, "storage.putBlob.begin", &json!({"operationId":"art-blob","streamId":"image","workspaceId":"__varin_bots__","byteLength":5,"expectedHash":hash}));
        dispatch(&mut storage, "storage.putBlob.chunk", &json!({"streamId":"image","sequence":0,"bytesBase64":"aW1hZ2U="}));
        let blob = dispatch(&mut storage, "storage.putBlob.finish", &json!({"operationId":"art-blob","streamId":"image","workspaceId":"__varin_bots__","expectedHash":hash}));
        dispatch(&mut storage, "storage.record.put", &json!({"operationId":"art-save","workspaceId":"__varin_bots__","recordId":"bot.appearance:figure","recordType":"bot.appearance",
            "state":"active","payloadJson":json!({"id":"figure","name":"Figure"}).to_string(),"ownerIds":[blob["ownerId"]],"references":[{"slot":"image","objectHash":hash}]}));
        drop(storage);
        let mut reopened = open();
        let image = dispatch(&mut reopened, "storage.getBlob", &json!({"hash":hash,"recordId":"bot.appearance:figure","slot":"image"}));
        assert_eq!(image["bytesBase64"], "aW1hZ2U=");
        dispatch(&mut reopened, "storage.record.release", &json!({"operationId":"art-remove","workspaceId":"__varin_bots__","recordId":"bot.appearance:figure"}));
        assert!(!reopened.conn.query_row("SELECT EXISTS(SELECT 1 FROM domain_record_refs WHERE workspace_id='__varin_bots__' AND record_id='bot.appearance:figure')", [], |row| row.get::<_, bool>(0)).unwrap());
        drop(reopened); std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bot_organization_record_put_persists_and_checks_revision() {
        let root = std::env::temp_dir().join(format!("bot-organization-{}", Uuid::new_v4()));
        let open = || {
            let mut storage = Storage::open(&root, "host").unwrap();
            storage.issue_grant(&json!({"grantId":"owner","hostGeneration":"generation","capabilities":["storage.admin"],"pathScopes":[]}),
                "host", "generation", &root.to_string_lossy(), "epoch").unwrap();
            storage
        };
        let dispatch = |storage: &mut Storage, method: &str, input: &Value| {
            let (grant, input) = storage.authorize(Some("owner"), "epoch", "host", "generation", method, input).unwrap();
            storage.dispatch(method, &input, Some("owner"), &grant)
        };
        let mut storage = open();
        let mut input = json!({"operationId":"groups-create","workspaceId":"__varin_bots__","recordId":"bot.organization:sidebar",
            "recordType":"bot.organization","state":"active","payloadJson":json!({"id":"sidebar","groups":[{"id":"research","name":"Research","botIds":["bot-a"]}],"ungrouped":[]}).to_string(),"references":[],"ownerIds":[]});
        let first = dispatch(&mut storage, "storage.record.put", &input).unwrap();
        input["operationId"] = json!("groups-stale"); input["expectedRecordRevision"] = json!(0);
        assert!(matches!(dispatch(&mut storage, "storage.record.put", &input), Err(KernelError::RecordRevisionConflict)));
        input["operationId"] = json!("groups-remove"); input["expectedRecordRevision"] = first["recordRevision"].clone();
        let payload = json!({"id":"sidebar","groups":[],"ungrouped":["bot-a"]}); input["payloadJson"] = json!(payload.to_string());
        let saved = dispatch(&mut storage, "storage.record.put", &input).unwrap();
        drop(storage);
        let mut reopened = open();
        let read = dispatch(&mut reopened, "storage.record.get", &json!({"workspaceId":"__varin_bots__","recordId":"bot.organization:sidebar"})).unwrap();
        assert_eq!(read["recordRevision"], saved["recordRevision"]);
        assert_eq!(serde_json::from_str::<Value>(read["payloadJson"].as_str().unwrap()).unwrap(), payload);
        drop(reopened); std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn native_settings_operations_preserve_thread_branch_and_original_record_actor() {
        let root = std::env::temp_dir().join(format!("settings-operation-{}", Uuid::new_v4()));
        let namespace = format!("thread-settings:{}", hex::encode(Sha256::digest(b"thread\0branch")));
        let record_id = format!("settings.operation:{}", hex::encode(Sha256::digest(b"thread\0branch\0providers.auth\0owner-flow")));
        let mut storage = Storage::open(&root, "host").unwrap();
        for (id, thread) in [("original", "thread"), ("other", "foreign")] {
            storage.issue_grant(&json!({"grantId":id,"hostGeneration":"generation","capabilities":["storage.read","storage.write"],
                "pathScopes":[],"threadId":thread,"owningWorkspace":namespace,"executionWorkspace":namespace}),
                "host","generation",&root.to_string_lossy(),"epoch").unwrap();
        }
        let payload = json!({"id":"owner-flow","threadId":"thread","branchId":"branch","entryId":"providers.auth",
            "verb":"login","state":"running","createdAt":"now","updatedAt":"now"});
        let input = json!({"operationId":"put-original","recordId":record_id,"workspaceId":namespace,"recordType":"settings.operation",
            "state":"running","threadId":"thread","branchId":"branch","ownerIds":[],"references":[],"payloadJson":payload.to_string()});
        let dispatch = |storage: &mut Storage, method: &str, input: &Value, actor: &str| {
            let (grant, input) = storage.authorize(Some(actor), "epoch", "host", "generation", method, input)?;
            storage.dispatch(method, &input, Some(actor), &grant)
        };
        assert!(matches!(dispatch(&mut storage, "storage.record.put", &input, "other"), Err(KernelError::Authorization(_))));
        let mut mismatch = input.clone();
        mismatch["operationId"] = json!("put-mismatched-branch");
        mismatch["branchId"] = json!("another");
        assert!(dispatch(&mut storage, "storage.record.put", &mismatch, "original").is_err());
        let result = dispatch(&mut storage, "storage.record.put", &input, "original").unwrap();
        assert_eq!(result["threadId"], "thread"); assert_eq!(result["branchId"], "branch");
        let read = json!({"workspaceId":namespace,"recordId":record_id});
        assert!(matches!(dispatch(&mut storage, "storage.record.get", &read, "other"), Err(KernelError::Authorization(_))));
        drop(storage);
        let mut reopened = Storage::open(&root, "host").unwrap();
        assert_eq!(dispatch(&mut reopened, "storage.record.get", &read, "original").unwrap(), result);
        let mut legacy = input.clone(); legacy["operationId"] = json!("legacy"); legacy["sessionId"] = json!("fake");
        assert!(dispatch(&mut reopened, "storage.record.put", &legacy, "original").is_err());
        assert_eq!(dispatch(&mut reopened, "storage.record.get", &read, "original").unwrap(), result);
        drop(reopened); std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn original_artifact_index_pages_stably_excludes_chunks_and_rechecks_reader_authority() {
        let root = std::env::temp_dir().join(format!("artifact-index-{}", Uuid::new_v4()));
        let mut storage = Storage::open(&root, "host").unwrap();
        for (id, capabilities, thread) in [
            ("owner", vec!["storage.admin"], "thread"),
            ("reader", vec!["storage.read"], "thread"),
            ("other", vec!["storage.read"], "foreign"),
        ] {
            storage.issue_grant(&json!({"grantId":id,"hostGeneration":"generation","capabilities":capabilities,"pathScopes":[""],"threadId":thread,"owningWorkspace":"workspace","executionWorkspace":"workspace"}),"host","generation",&root.to_string_lossy(),"epoch").unwrap();
        }
        let write = |storage: &mut Storage,
                     id: &str,
                     attempt: &str,
                     internal: bool,
                     expected: Option<u64>| {
            let mut p = json!({"operationId":format!("{id}-{expected:?}"),"recordId":format!("experiment.artifact:{id}"),"workspaceId":"workspace","recordType":"experiment.artifact","state":"available","threadId":"thread","ownerIds":[],"references":[],"payloadJson":serde_json::to_string(&json!({"id":id,"attemptId":attempt,"name":id,"kind":"file","internalLogChunk":internal})).unwrap()});
            if let Some(revision) = expected {
                p["expectedRecordRevision"] = json!(revision);
            }
            let (grant, p) = storage
                .authorize(
                    Some("owner"),
                    "epoch",
                    "host",
                    "generation",
                    "storage.record.put",
                    &p,
                )
                .unwrap();
            storage
                .dispatch("storage.record.put", &p, Some("owner"), &grant)
                .unwrap()
        };
        write(&mut storage, "a", "selected", false, None);
        write(&mut storage, "b", "selected", false, None);
        write(&mut storage, "chunk", "selected", true, None);
        write(&mut storage, "irrelevant", "different", false, None);
        let page = storage
            .experiment_artifact_page(
                &json!({"workspaceId":"workspace","attemptId":"selected","pageSize":1}),
                "reader",
            )
            .unwrap();
        assert_eq!(page["records"][0]["recordId"], "experiment.artifact:a");
        assert_eq!(page["nextCursor"], "experiment.artifact:a");
        write(&mut storage, "a", "selected", false, Some(1));
        let page=storage.experiment_artifact_page(&json!({"workspaceId":"workspace","attemptId":"selected","pageSize":1,"after":page["nextCursor"]}),"reader").unwrap();
        assert_eq!(page["records"][0]["recordId"], "experiment.artifact:b");
        assert!(page["nextCursor"].is_null());
        let all = storage
            .experiment_artifact_page(
                &json!({"workspaceId":"workspace","attemptId":"selected"}),
                "reader",
            )
            .unwrap();
        assert_eq!(all["records"].as_array().unwrap().len(), 2);
        assert_eq!(all["records"][0]["recordRevision"], 2);
        assert!(storage
            .experiment_artifact_page(
                &json!({"workspaceId":"workspace","attemptId":"selected"}),
                "other"
            )
            .is_err());
        assert!(storage
            .experiment_artifact_page(
                &json!({"workspaceId":"different","attemptId":"selected"}),
                "reader"
            )
            .is_err());
        drop(storage);
        std::fs::remove_dir_all(root).unwrap();
    }
}
#[cfg(test)]
mod log_page_tests {
    use super::*;

    #[test]
    fn durable_record_pages_count_only_visible_rows_and_preserve_legacy_owner_failure() {
        let root = std::env::temp_dir().join(format!("record-page-{}", Uuid::new_v4()));
        let mut storage = Storage::open(&root, "host").unwrap();
        storage.issue_grant(&json!({"grantId":"reader","hostGeneration":"generation",
            "capabilities":["storage.read"],"pathScopes":[""],"threadId":"thread","runId":"run",
            "owningWorkspace":"workspace","executionWorkspace":"workspace"}),
            "host","generation",&root.to_string_lossy(),"epoch").unwrap();
        let grant = storage.load_grant("reader").unwrap();
        for (id, thread, run, timestamp) in [
            ("first", Some("thread"), Some("run"), 1),
            ("other-run", Some("thread"), Some("foreign"), 2),
            ("other-thread", Some("foreign"), None, 3),
            ("unbound", None, None, 4),
        ] {
            storage.conn.execute("INSERT INTO domain_records(record_id,workspace_id,record_type,state,thread_id,run_id,record_revision,payload_json,created_at,updated_at)
                VALUES(?1,'workspace','example','active',?2,?3,1,'{}',?4,?4)",
                params![id, thread, run, timestamp]).unwrap();
        }
        let read = |cursor| RecordQuery::decode("storage.record.list", &json!({"workspaceId":"workspace","recordType":"example","cursor":cursor,"pageSize":1}))
            .unwrap().unwrap().execute(&storage, &grant);
        let first = read(0).unwrap();
        assert_eq!(first["records"][0]["recordId"], "first");
        assert_eq!(first["nextCursor"], 1);
        let next = read(1).unwrap();
        assert_eq!(next["records"][0]["recordId"], "unbound");
        assert!(next["nextCursor"].is_null());
        storage.conn.execute("UPDATE domain_records SET session_id='legacy' WHERE record_id='other-run'", []).unwrap();
        assert!(matches!(read(0), Err(KernelError::Authorization(message)) if message.contains("legacy session record owner")));
        drop(storage);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn original_log_index_pages_byte_ranges_and_rechecks_record_authority() {
        let root = std::env::temp_dir().join(format!("log-index-{}", Uuid::new_v4()));
        let mut storage = Storage::open(&root, "host").unwrap();
        for (id, capabilities, thread) in [
            ("owner", vec!["storage.admin"], "thread"),
            ("reader", vec!["storage.read"], "thread"),
            ("other", vec!["storage.read"], "foreign"),
        ] {
            storage.issue_grant(&json!({"grantId":id,"hostGeneration":"generation","capabilities":capabilities,"pathScopes":[""],"threadId":thread,"owningWorkspace":"workspace","executionWorkspace":"workspace"}),"host","generation",&root.to_string_lossy(),"epoch").unwrap();
        }
        for (attempt, stream, count) in [
            ("selected", "stdout", 130),
            ("selected", "stderr", 1),
            ("different", "stdout", 1),
        ] {
            for chunk in 0..count {
                let id = format!("{attempt}:{stream}:{chunk}");
                let payload = json!({"id":id,"attemptId":attempt,"name":id,"internalLogChunk":true,"stream":stream,"streamOffset":chunk*4,"byteLength":4});
                let input = json!({"operationId":id,"recordId":format!("experiment.artifact:{id}"),"workspaceId":"workspace","recordType":"experiment.artifact","state":"available","threadId":"thread","ownerIds":[],"references":[],"payloadJson":payload.to_string()});
                let (grant, input) = storage
                    .authorize(
                        Some("owner"),
                        "epoch",
                        "host",
                        "generation",
                        "storage.record.put",
                        &input,
                    )
                    .unwrap();
                storage
                    .dispatch("storage.record.put", &input, Some("owner"), &grant)
                    .unwrap();
            }
        }
        let input = json!({"workspaceId":"workspace","attemptId":"selected","stream":"stdout","offset":2,"endOffset":520});
        let read = |storage: &mut Storage, input: &Value, actor: &str| {
            let (grant, input) = storage.authorize(
                Some(actor),
                "epoch",
                "host",
                "generation",
                "storage.experiment.logChunks",
                input,
            )?;
            storage.dispatch("storage.experiment.logChunks", &input, Some(actor), &grant)
        };
        let first = read(&mut storage, &input, "reader").unwrap();
        assert_eq!(first["records"].as_array().unwrap().len(), 128);
        assert_eq!(
            first["records"][0]["recordId"],
            "experiment.artifact:selected:stdout:0"
        );
        assert_eq!(first["nextOffset"], 512);
        let mut next = input.clone();
        next["offset"] = first["nextOffset"].clone();
        let second = read(&mut storage, &next, "reader").unwrap();
        assert_eq!(second["records"].as_array().unwrap().len(), 2);
        assert_eq!(
            second["records"][0]["recordId"],
            "experiment.artifact:selected:stdout:128"
        );
        assert!(second["nextOffset"].is_null());
        assert!(matches!(
            read(&mut storage, &input, "other"),
            Err(KernelError::Authorization(_))
        ));
        let mut wrong_workspace = input.clone();
        wrong_workspace["workspaceId"] = json!("different");
        assert!(matches!(
            read(&mut storage, &wrong_workspace, "reader"),
            Err(KernelError::Authorization(_))
        ));
        drop(storage);
        let mut reopened = Storage::open(&root, "host").unwrap();
        assert_eq!(read(&mut reopened, &next, "reader").unwrap(), second);
        drop(reopened);
        std::fs::remove_dir_all(root).unwrap();
    }
}
