//! Typed Recovery checkpoints, turns, changes, operations, and per-file phases.
use super::*;
use crate::protocol_generated::{
    KernelBranchRecoveryParams, KernelRecoveryOperationGetParams, KernelRecoveryOperationListParams,
    KernelRecoveryChangeGetParams, KernelRecoveryChangeListParams, KernelRecoveryCheckpointListParams,
    KernelRecoveryEntryResolveParams, KernelRecoveryTurnGetParams, KernelWorkspaceIdentityParams,
    KernelRecoveryOperationCompleteParams, KernelRecoveryOperationCreateParams,
    KernelRecoveryOperationFile, KernelRecoveryOperationFileCasParams, KernelRecoveryOperationReleaseParams,
};

const CHECKPOINT_COLUMNS: &str = "id, workspace_id, sequence, source, state, created_at, label,
    conversation_json, entry_id, execution_id, changed_path_count, byte_length, revision";

pub(crate) enum RecoveryQuery {
    Operation(KernelRecoveryOperationGetParams),
    Operations(KernelRecoveryOperationListParams),
    Branch(KernelBranchRecoveryParams),
    Changes(KernelRecoveryChangeListParams),
    Change(KernelRecoveryChangeGetParams),
    Checkpoints(KernelRecoveryCheckpointListParams),
    Turn(KernelRecoveryTurnGetParams),
    PendingTurns(KernelWorkspaceIdentityParams),
    Entry(KernelRecoveryEntryResolveParams),
}

impl RecoveryQuery {
    pub(crate) fn decode(method: &str, request: &Value) -> Result<Option<Self>, KernelError> {
        use serde::Deserialize;
        let decoded = match method {
            "recovery.operation.get" => KernelRecoveryOperationGetParams::deserialize(request).map(Self::Operation),
            "recovery.operation.list" => KernelRecoveryOperationListParams::deserialize(request).map(Self::Operations),
            "recovery.operation.branch" => KernelBranchRecoveryParams::deserialize(request).map(Self::Branch),
            "recovery.change.list" => KernelRecoveryChangeListParams::deserialize(request).map(Self::Changes),
            "recovery.change.get" => KernelRecoveryChangeGetParams::deserialize(request).map(Self::Change),
            "recovery.checkpoint.list" => KernelRecoveryCheckpointListParams::deserialize(request).map(Self::Checkpoints),
            "recovery.turn.get" => KernelRecoveryTurnGetParams::deserialize(request).map(Self::Turn),
            "recovery.turn.pending" => KernelWorkspaceIdentityParams::deserialize(request).map(Self::PendingTurns),
            "recovery.entry.resolve" => KernelRecoveryEntryResolveParams::deserialize(request).map(Self::Entry),
            _ => return Ok(None),
        };
        decoded.map(Some).map_err(|error| KernelError::Protocol(format!("invalid {method} params: {error}")))
    }

    pub(crate) fn execute(self, storage: &Storage, grant: &Grant) -> Result<Value, KernelError> {
        match self {
            Self::Operation(params) => storage.recovery_operation_get(&params.workspace_id, &params.operation_id, grant),
            Self::Operations(params) => storage.recovery_operation_list(&params, grant),
            Self::Branch(params) => storage.recovery_branch_operations(&params, grant),
            Self::Changes(params) => storage.recovery_changes_for(&params, grant),
            Self::Change(params) => storage.recovery_change_get(&params, grant),
            Self::Checkpoints(params) => storage.recovery_checkpoint_list(&params, grant),
            Self::Turn(params) => storage.recovery_turn_get(&params, grant),
            Self::PendingTurns(params) => storage.recovery_pending_turns(&params.workspace_id, grant),
            Self::Entry(params) => storage.recovery_entry_resolve(&params, grant),
        }
    }
}

pub(crate) enum RecoveryTransition {
    Create(KernelRecoveryOperationCreateParams),
    File(KernelRecoveryOperationFileCasParams),
    Complete(KernelRecoveryOperationCompleteParams),
    Release(KernelRecoveryOperationReleaseParams),
}

struct RecoveryOperationOwner {
    state: String,
    kind: String,
}

struct RecoveryCompletion<'a> {
    expected: i64,
    state: &'a str,
    result_json: Option<&'a str>,
    failure_json: Option<&'a str>,
}

#[derive(Clone)]
pub(super) struct RecoveryFileRegistration {
    pub file: KernelRecoveryOperationFile,
    // Historical file-point and file-restore receipts carry text metadata in
    // their public result and original operation hash.
    pub receipt: Value,
}

pub(super) struct LocalRecoveryOperation<'a> {
    pub workspace: &'a str,
    pub operation: &'a str,
    pub thread: &'a str,
    pub kind: &'static str,
    pub state: &'static str,
    pub data: Value,
    pub files: &'a [RecoveryFileRegistration],
}

impl RecoveryTransition {
    pub(crate) fn decode(method: &str, request: &Value) -> Result<Option<Self>, KernelError> {
        use serde::Deserialize;
        let decoded = match method {
            "recovery.operation.create" => KernelRecoveryOperationCreateParams::deserialize(request).map(Self::Create),
            "recovery.operation.file.cas" => KernelRecoveryOperationFileCasParams::deserialize(request).map(Self::File),
            "recovery.operation.complete" => KernelRecoveryOperationCompleteParams::deserialize(request).map(Self::Complete),
            "recovery.operation.release" => KernelRecoveryOperationReleaseParams::deserialize(request).map(Self::Release),
            _ => return Ok(None),
        };
        decoded.map(Some).map_err(|error| KernelError::Protocol(format!("invalid {method} params: {error}")))
    }

    pub(crate) fn execute(self, storage: &mut Storage, grant: &Grant, mut original: Value) -> Result<Value, KernelError> {
        let (method, workspace, operation, transition) = match &self {
            Self::Create(params) => {
                original["__pathScopes"] = json!(grant.path_scopes);
                return storage.recovery_operation_create(params, grant, original);
            }
            Self::File(params) => ("recovery.operation.file.cas", &params.workspace_id, &params.operation_id, &params.transition_id),
            Self::Complete(params) => ("recovery.operation.complete", &params.workspace_id, &params.operation_id, &params.transition_id),
            Self::Release(params) => ("recovery.operation.release", &params.workspace_id, &params.operation_id, &params.transition_id),
        };
        if transition.is_empty() {
            return Err(KernelError::Operation(format!("{method} requires transitionId")));
        }
        let owner = storage.recovery_operation_owner(workspace, operation, grant)?;
        // The frozen operation ledger hashes this representation. Preserve it
        // at the receipt boundary so a pre-upgrade acknowledgement can replay.
        original["targetOperationId"] = json!(operation);
        original["operationId"] = json!(transition);
        original["__pathScopes"] = json!(grant.path_scopes);
        super::operations::idempotent(storage, method, &original, |storage| match &self {
            Self::Create(_) => unreachable!("creation owns its original operation identity"),
            Self::File(params) => {
                let owner = owner.ok_or_else(|| KernelError::Operation("recovery operation is not found".into()))?;
                storage.recovery_operation_file_cas(params, &owner.kind, grant)
            }
            Self::Complete(params) => {
                if owner.is_none() { return Err(KernelError::Operation("recovery operation is not found".into())); }
                storage.complete_recovery_operation(workspace, operation, RecoveryCompletion {
                    expected: params.expected_revision, state: &params.state,
                    result_json: params.result_json.as_deref(), failure_json: params.failure_json.as_deref(),
                })
            }
            Self::Release(_) => storage.release_recovery_operation(workspace, operation, owner.as_ref()),
        })
    }
}

impl Storage {
    pub(super) fn create_local_recovery_operation(&mut self, request: LocalRecoveryOperation<'_>, grant: &Grant) -> Result<Value, KernelError> {
        let input = KernelRecoveryOperationCreateParams {
            operation_id: request.operation.into(),
            workspace_id: request.workspace.into(),
            kind: request.kind.into(),
            state: request.state.into(),
            data_json: request.data.to_string(),
            files: request.files.iter().map(|entry| entry.file.clone()).collect(),
            session_id: None,
            thread_id: Some(request.thread.into()),
            run_id: None,
        };
        let files = request.files.iter().map(|entry| entry.receipt.clone()).collect::<Vec<_>>();
        let original = json!({"operationId":request.operation,"workspaceId":request.workspace,"threadId":request.thread,
            "kind":request.kind,"state":request.state,"dataJson":input.data_json,"files":files});
        self.recovery_operation_create(&input, grant, original)
    }

    fn recovery_operation_owner(
        &self, workspace: &str, operation: &str, grant: &Grant,
    ) -> Result<Option<RecoveryOperationOwner>, KernelError> {
        Self::require_recovery_workspace(grant, workspace)?;
        let row = self.conn.query_row(
            "SELECT state, kind, session_id, thread_id, run_id FROM recovery_operations WHERE workspace_id=?1 AND operation_id=?2",
            params![workspace, operation],
            |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, Option<String>>(3)?, row.get::<_, Option<String>>(4)?)),
        ).optional()?;
        row.map(|(state, kind, session, thread, run)| {
            Self::require_recovery_grant_owner(grant, session.as_deref(), thread.as_deref(), run.as_deref())?;
            Ok(RecoveryOperationOwner { state, kind })
        }).transpose()
    }
    pub(super) fn recovery_conversation(params: &Value) -> Result<Value, KernelError> {
        let value = params
            .get("conversation")
            .ok_or_else(|| KernelError::Operation("recovery conversation is required".into()))?;
        let object = value
            .as_object()
            .ok_or_else(|| KernelError::Operation("recovery conversation must be tagged".into()))?;
        let fields: &[&str] = match value["kind"].as_str() {
            Some("thread") => &["kind", "threadId", "branchId"],
            Some("external") => &["kind", "conversationId"],
            _ => {
                return Err(KernelError::Operation(
                    "invalid recovery conversation kind".into(),
                ));
            }
        };
        if object.len() != fields.len()
            || fields
                .iter()
                .any(|field| value[*field].as_str().is_none_or(str::is_empty))
        {
            return Err(KernelError::Operation(
                "incomplete recovery conversation identity".into(),
            ));
        }
        Ok(value.clone())
    }

    pub(super) fn recovery_workspace(
        &self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<String, KernelError> {
        let workspace_id = params_value
            .get("workspaceId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                KernelError::Operation("recovery workspaceId is required".to_string())
            })?;
        let grant = self.load_grant(grant_id)?;
        Self::require_recovery_workspace(&grant, workspace_id)?;
        if params_value.get("sessionId").is_some_and(|value| !value.is_null()) {
            return Err(KernelError::Operation("recovery requires an original native Thread owner".into()));
        }
        for key in ["threadId", "runId"] {
            let supplied = params_value.get(key).and_then(Value::as_str);
            let expected = match key {
                "threadId" => grant.thread_id.as_deref(),
                _ => grant.run_id.as_deref(),
            };
            if supplied.is_some() && expected.is_some() && supplied != expected {
                return Err(KernelError::Authorization(format!(
                    "recovery {key} does not match actor grant"
                )));
            }
            if supplied.is_some()
                && expected.is_none()
                && !grant.capabilities.contains("recovery.maintenance")
                && !grant.capabilities.contains("storage.admin")
            {
                return Err(KernelError::Authorization(format!(
                    "recovery {key} requires an actor-bound grant"
                )));
            }
        }
        if params_value.get("conversation").is_some() {
            let conversation = Self::recovery_conversation(params_value)?;
            self.require_recovery_conversation_owner(grant_id, &conversation, params_value["runId"].as_str())?;
        }
        // Original persisted owners are checked before a cached transition can return.
        if let Some(operation) = params_value.get("operationId").and_then(Value::as_str) {
            let owner: Option<(Option<String>, Option<String>, Option<String>)> = self.conn.query_row(
                "SELECT session_id, thread_id, run_id FROM recovery_operations WHERE workspace_id=?1 AND operation_id=?2",
                params![workspace_id, operation], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            ).optional()?;
            if let Some((session, thread, run)) = owner {
                self.require_recovery_owner(grant_id, session.as_deref(), thread.as_deref(), run.as_deref())?;
            }
        }
        if let Some(execution) = params_value.get("executionId").and_then(Value::as_str) {
            let owner: Option<(Option<String>, String, Option<String>)> = self.conn.query_row(
                "SELECT session_id, conversation_json, run_id FROM recovery_turns WHERE workspace_id=?1 AND execution_id=?2",
                params![workspace_id, execution], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            ).optional()?;
            if let Some((session, conversation, run)) = owner {
                let conversation = Self::recovery_conversation(&json!({"conversation":serde_json::from_str::<Value>(&conversation)?}))?;
                if session.is_some() { return Err(KernelError::Authorization("legacy session cannot authorize Recovery".into())); }
                self.require_recovery_conversation_owner(grant_id, &conversation, run.as_deref())?;
            }
        }
        if let Some(checkpoint) = params_value.get("checkpointId").and_then(Value::as_str) {
            self.require_recovery_checkpoint_owner(workspace_id, checkpoint, &grant)?;
        }
        Ok(workspace_id.to_string())
    }

    fn require_recovery_checkpoint_owner(&self, workspace_id: &str, checkpoint: &str, grant: &Grant) -> Result<(), KernelError> {
        let owner: Option<(Option<String>, Option<String>)> = self.conn.query_row(
            "SELECT session_id, conversation_json FROM recovery_checkpoints WHERE workspace_id=?1 AND id=?2",
            params![workspace_id, checkpoint], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        if let Some((session, conversation)) = owner {
            if session.is_some() {
                return Err(KernelError::Authorization("legacy session checkpoint cannot authorize native recovery".into()));
            }
            if let Some(conversation) = conversation {
                let conversation = Self::recovery_conversation(&json!({"conversation":serde_json::from_str::<Value>(&conversation)?}))?;
                Self::require_recovery_conversation_grant(grant, &conversation, None)?;
            }
        }
        Ok(())
    }

    fn require_recovery_workspace(grant: &Grant, workspace: &str) -> Result<(), KernelError> {
        if workspace.is_empty() {
            return Err(KernelError::Operation("recovery workspaceId is required".into()));
        }
        if grant.owning_workspace.as_deref() != Some(workspace)
            && !grant.capabilities.contains("storage.admin")
        {
            return Err(KernelError::Authorization("recovery workspace does not match actor grant".into()));
        }
        Ok(())
    }

    pub(super) fn require_recovery_conversation_owner(
        &self, grant_id: &str, conversation: &Value, run_id: Option<&str>,
    ) -> Result<(), KernelError> {
        let grant = self.load_grant(grant_id)?;
        Self::require_recovery_conversation_grant(&grant, conversation, run_id)
    }

    fn require_recovery_conversation_grant(grant: &Grant, conversation: &Value, run_id: Option<&str>) -> Result<(), KernelError> {
        if conversation["kind"] != "external" {
            return Self::require_recovery_grant_owner(grant, None, conversation["threadId"].as_str(), run_id);
        }
        if run_id.is_some() || !(grant.capabilities.contains("recovery.maintenance")
            || grant.capabilities.contains("storage.admin")
            || grant.external_transport_id.is_some() && grant.thread_id.as_deref() == conversation["conversationId"].as_str()) {
            return Err(KernelError::Authorization("Recovery conversation differs from the original external owner".into()));
        }
        Ok(())
    }

    pub(super) fn require_recovery_owner(
        &self,
        grant_id: &str,
        session_id: Option<&str>,
        thread_id: Option<&str>,
        run_id: Option<&str>,
    ) -> Result<(), KernelError> {
        let grant = self.load_grant(grant_id)?;
        Self::require_recovery_grant_owner(&grant, session_id, thread_id, run_id)
    }

    fn require_recovery_grant_owner(
        grant: &Grant,
        session_id: Option<&str>,
        thread_id: Option<&str>,
        run_id: Option<&str>,
    ) -> Result<(), KernelError> {
        if session_id.is_some() {
            return Err(KernelError::Storage("unsupported legacy recovery owner; stored assets were not changed".into()));
        }
        if grant.capabilities.contains("recovery.maintenance")
            || grant.capabilities.contains("storage.admin")
        {
            return Ok(());
        }
        let identities = [
            ("threadId", thread_id, grant.thread_id.as_deref()),
            ("runId", run_id, grant.run_id.as_deref()),
        ];
        if identities.iter().all(|(_, value, _)| value.is_none()) {
            return Err(KernelError::Authorization(
                "unowned recovery resources require a maintenance grant".to_string(),
            ));
        }
        for (name, resource, actor) in identities {
            if let Some(resource) = resource {
                if actor != Some(resource) {
                    return Err(KernelError::Authorization(format!(
                        "recovery {name} does not match actor grant"
                    )));
                }
            }
        }
        Ok(())
    }

    fn recovery_path(path: &str) -> Result<String, KernelError> {
        if Path::new(path).is_absolute() {
            return super::file_resources::device_path(Path::new(""),path)
                .map(|path|path.to_string_lossy().replace('\\',"/"));
        }
        if path == "." { Ok(".".into()) } else { Self::validate_path(path).map(|parts|parts.join("/")) }
    }
    fn validate_root_recovery_state(path:&str,state:&Value)->Result<(),KernelError>{
        if path == "." && state["kind"] != "directory" {
            return Err(KernelError::Operation("Workspace root recovery accepts directory metadata only".into()));
        }
        Ok(())
    }
    pub(super) fn validate_recovery_state(value: &Value, label: &str) -> Result<(), KernelError> {
        let object = value.as_object().ok_or_else(|| {
            KernelError::Operation(format!("{label} must be a recovery state object"))
        })?;
        let kind = object
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation(format!("{label}.kind is required")))?;
        let allowed: &[&str] = match kind {
            "missing" | "unsupported" => &["kind"],
            "directory" => &["kind", "mode", "native"],
            "symlink" => &["kind", "mode", "symlinkTarget", "native"],
            "regular-file" => &["kind", "objectHash", "byteLength", "mode", "native"],
            _ => return Err(KernelError::Operation(format!("{label}.kind is invalid"))),
        };
        if object.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err(KernelError::Operation(format!(
                "{label} contains unknown fields"
            )));
        }
        if let Some(native)=object.get("native") { super::workspace_metadata::validate_file_metadata(&serde_json::from_value(native.clone())?)?; }
        if let Some(mode) = object.get("mode") {
            if mode.as_u64().is_none_or(|mode| mode > u32::MAX as u64) {
                return Err(KernelError::Operation(format!("{label}.mode is invalid")));
            }
        }
        match kind {
            "regular-file" => {
                let hash = object
                    .get("objectHash")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !super::file_content::valid_reference(hash)
                {
                    return Err(KernelError::Operation(format!(
                        "{label}.objectHash is invalid"
                    )));
                }
                if object.get("byteLength").and_then(Value::as_u64).is_none() {
                    return Err(KernelError::Operation(format!(
                        "{label}.byteLength is invalid"
                    )));
                }
            }
            "symlink" => {
                if object
                    .get("symlinkTarget")
                    .and_then(Value::as_str)
                    .is_none()
                {
                    return Err(KernelError::Operation(format!(
                        "{label}.symlinkTarget is required"
                    )));
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub(super) fn recovery_state_hash(
        value: &Value,
        label: &str,
    ) -> Result<Option<String>, KernelError> {
        Self::validate_recovery_state(value, label)?;
        Ok(value
            .get("objectHash")
            .and_then(Value::as_str)
            .map(str::to_string))
    }

    pub(super) fn require_recovery_state_reference(
        state: &Value,
        label: &str,
        references: &[(String, String, Option<String>)],
    ) -> Result<(), KernelError> {
        if let Some(hash) = Self::recovery_state_hash(state, label)? {
            if !references
                .iter()
                .any(|(_, reference_hash, _)| reference_hash == &hash)
            {
                return Err(KernelError::Operation(format!(
                    "{label} content is missing its durable reference"
                )));
            }
        }
        Ok(())
    }

    /// Combined recovery keeps editor safety beside its disk state. Host Documents
    /// owns the editor binding contract; Storage owns every attached content root.
    fn require_operation_state_references(
        state: &Value,
        label: &str,
        references: &[(String, String, Option<String>)],
        operation_kind: &str,
    ) -> Result<(), KernelError> {
        if operation_kind != "combined" {
            return Self::require_recovery_state_reference(state, label, references);
        }
        let mut disk = state.clone();
        if let Some(format) = disk.as_object_mut().and_then(|object| object.remove("textFormat")) {
            if disk["kind"] != "regular-file" {
                return Err(KernelError::Operation(format!("{label}.textFormat requires a regular file")));
            }
            let _: crate::text::Format = serde_json::from_value(format)?;
        }
        let attachment_key = match label {
            "safetyJson" => "surfaces",
            "targetJson" => "surfaceTargets",
            _ => return Self::require_recovery_state_reference(&disk, label, references),
        };
        let attachments = disk.as_object_mut().and_then(|object| object.remove(attachment_key));
        Self::require_recovery_state_reference(&disk, label, references)?;
        fn visit(value: &Value, label: &str, references: &[(String, String, Option<String>)]) -> Result<(), KernelError> {
            match value {
                Value::Object(object) if object.contains_key("objectHash") => {
                    Storage::require_recovery_state_reference(value, label, references)
                }
                Value::Object(object) => {
                    for child in object.values() { visit(child, label, references)?; }
                    Ok(())
                }
                Value::Array(values) => {
                    for child in values { visit(child, label, references)?; }
                    Ok(())
                }
                _ => Ok(()),
            }
        }
        if let Some(attachments) = attachments {
            if !attachments.is_array() {
                return Err(KernelError::Operation(format!("{label}.{attachment_key} must be an array")));
            }
            visit(&attachments, label, references)?;
        }
        Ok(())
    }

    pub(super) fn recovery_json_object(
        params_value: &Value,
        field: &str,
    ) -> Result<Value, KernelError> {
        let raw = params_value
            .get(field)
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation(format!("{field} is required")))?;
        Self::parse_recovery_json_object(raw, field)
    }

    fn parse_recovery_json_object(raw: &str, field: &str) -> Result<Value, KernelError> {
        let value = serde_json::from_str::<Value>(raw)
            .map_err(|error| KernelError::Operation(format!("{field} is malformed: {error}")))?;
        if !value.is_object() {
            return Err(KernelError::Operation(format!(
                "{field} must contain an object"
            )));
        }
        if let Some(kind) = value.get("kind").and_then(Value::as_str) {
            match kind {
                "missing" | "unsupported" | "directory" => {}
                "symlink" => {
                    if value.get("symlinkTarget").and_then(Value::as_str).is_none() {
                        return Err(KernelError::Operation(format!(
                            "{field} symlinkTarget is required"
                        )));
                    }
                }
                "regular-file" => {
                    let hash = value
                        .get("objectHash")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let byte_length = value.get("byteLength").and_then(Value::as_i64);
                    if !super::file_content::valid_reference(hash) || byte_length.is_none_or(|length| length < 0) {
                        return Err(KernelError::Operation(format!(
                            "{field} regular-file state is malformed"
                        )));
                    }
                }
                _ => {
                    return Err(KernelError::Operation(format!(
                        "{field} kind is unsupported"
                    )));
                }
            }
        }
        Ok(value)
    }

    pub(super) fn recovery_references(
        &self,
        params_value: &Value,
        workspace_id: &str,
        grant_id: &str,
    ) -> Result<Vec<(String, String, Option<String>)>, KernelError> {
        let references = params_value
            .get("references")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                KernelError::Operation("recovery references are required".to_string())
            })?;
        self.validate_recovery_reference_fields(workspace_id, grant_id, references.iter().map(|reference| (
            reference["slot"].as_str(), reference["objectHash"].as_str(), reference["ownerId"].as_str(),
        )))
    }

    fn validate_recovery_reference_fields<'a>(
        &self,
        workspace_id: &str,
        grant_id: &str,
        references: impl Iterator<Item = (Option<&'a str>, Option<&'a str>, Option<&'a str>)>,
    ) -> Result<Vec<(String, String, Option<String>)>, KernelError> {
        let mut slots = BTreeSet::new();
        let mut result = Vec::with_capacity(references.size_hint().0);
        for (slot, hash, owner_id) in references {
            let slot = slot
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    KernelError::Operation("recovery reference slot is malformed".to_string())
                })?;
            if !slots.insert(slot.to_string()) {
                return Err(KernelError::Operation(
                    "recovery reference slots must be unique".to_string(),
                ));
            }
            let hash = hash
                .filter(|value| super::file_content::valid_reference(value))
                .ok_or_else(|| {
                    KernelError::Operation("recovery reference objectHash is malformed".to_string())
                })?;
            let owner_id = owner_id.filter(|value| !value.is_empty());
            if let Some(owner_id) = owner_id {
                let owned_hash: Option<String> = self
                    .conn
                    .query_row(
                        "SELECT blob_hash FROM object_owners WHERE owner_id = ?1 AND blob_hash = ?2 AND workspace_id = ?3 AND grant_id = ?4",
                        params![owner_id, hash, workspace_id, grant_id],
                        |row| row.get(0),
                    )
                    .optional()?;
                if owned_hash.is_none() {
                    return Err(KernelError::Authorization(format!(
                        "recovery owner is not valid: {owner_id}"
                    )));
                }
            } else {
                let durable = self
                    .conn
                    .query_row(
                        "SELECT 1 FROM blobs WHERE hash = ?1 AND (EXISTS (SELECT 1 FROM recovery_refs WHERE object_hash = ?1 AND workspace_id = ?2) OR EXISTS (SELECT 1 FROM domain_record_refs WHERE object_hash = ?1 AND workspace_id = ?2) OR EXISTS (SELECT 1 FROM root_blobs WHERE blob_hash = ?1))",
                        params![hash, workspace_id],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some();
                if !durable {
                    return Err(KernelError::Authorization(
                        "recovery reference must consume an owner or existing durable reference"
                            .to_string(),
                    ));
                }
            }
            result.push((
                slot.to_string(),
                hash.to_string(),
                owner_id.map(str::to_string),
            ));
        }
        Ok(result)
    }

    pub(super) fn insert_recovery_refs(
        &mut self,
        workspace_id: &str,
        owner_kind: &str,
        owner_id: &str,
        references: &[(String, String, Option<String>)],
        grant_id: &str,
    ) -> Result<(), KernelError> {
        self.conn.execute(
            "DELETE FROM recovery_refs WHERE workspace_id = ?1 AND owner_kind = ?2 AND owner_id = ?3",
            params![workspace_id, owner_kind, owner_id],
        )?;
        let mut consumed = BTreeMap::new();
        for (slot, hash, owner) in references {
            self.conn.execute(
                "INSERT INTO recovery_refs(workspace_id, owner_kind, owner_id, slot, object_hash) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![workspace_id, owner_kind, owner_id, slot, hash],
            )?;
            if let Some(owner) = owner {
                consumed.insert(owner.clone(), hash.clone());
            }
        }
        self.consume_object_owners(workspace_id, grant_id, &consumed)
    }

    pub(super) fn recovery_checkpoint_value(
        &self,
        workspace_id: &str,
        id: &str,
    ) -> Result<Option<Value>, KernelError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT {CHECKPOINT_COLUMNS} FROM recovery_checkpoints WHERE workspace_id=?1 AND id=?2",
        ))?;
        let mut rows = statement.query(params![workspace_id, id])?;
        rows.next()?.map(Self::recovery_checkpoint_row).transpose()
    }

    fn recovery_checkpoint_row(row: &rusqlite::Row<'_>) -> Result<Value, KernelError> {
        let conversation = row.get::<_, Option<String>>(7)?
            .map(|value| Self::recovery_conversation(&json!({"conversation":serde_json::from_str::<Value>(&value)?})))
            .transpose()?;
        Ok(json!({
            "id": row.get::<_, String>(0)?, "workspaceId": row.get::<_, String>(1)?,
            "sequence": row.get::<_, i64>(2)?, "source": row.get::<_, String>(3)?, "state": row.get::<_, String>(4)?,
            "createdAt": row.get::<_, String>(5)?, "label": row.get::<_, Option<String>>(6)?, "conversation": conversation,
            "entryId": row.get::<_, Option<String>>(8)?, "executionId": row.get::<_, Option<String>>(9)?,
            "changedPathCount": row.get::<_, i64>(10)?, "byteLength": row.get::<_, i64>(11)?, "revision": row.get::<_, i64>(12)?,
        }))
    }

    pub(super) fn recovery_turn_value(
        &self,
        workspace_id: &str,
        execution_id: &str,
    ) -> Result<Option<Value>, KernelError> {
        self.read_recovery_turn(workspace_id, execution_id, None)
    }

    fn read_recovery_turn(&self, workspace_id: &str, execution_id: &str, grant: Option<&Grant>) -> Result<Option<Value>, KernelError> {
        let mut statement = self.conn.prepare_cached(
            "SELECT runtime_key, runtime_generation, worker_id, conversation_json, user_entry_id, assistant_entry_id,
                checkpoint_id, active_writer_scopes_json, provenance, status, observed_resource_ids_json,
                unrecorded_resource_ids_json, failure_json, started_at, settled_at, revision, run_id, file_target_json, session_id
             FROM recovery_turns WHERE workspace_id=?1 AND execution_id=?2",
        )?;
        let mut rows = statement.query(params![workspace_id, execution_id])?;
        let Some(row) = rows.next()? else { return Ok(None); };
        let conversation = Self::recovery_conversation(&json!({"conversation":serde_json::from_str::<Value>(&row.get::<_, String>(3)?)?}))?;
        let run_id = row.get::<_, Option<String>>(16)?;
        if let Some(grant) = grant {
            if row.get::<_, Option<String>>(18)?.is_some() {
                return Err(KernelError::Authorization("legacy session cannot authorize Recovery".into()));
            }
            Self::require_recovery_conversation_grant(grant, &conversation, run_id.as_deref())?;
        }
        let file_target = row.get::<_, Option<String>>(17)?.as_deref().map(serde_json::from_str::<Value>).transpose()?;
        Ok(Some(json!({
            "runId": run_id, "fileTarget": file_target, "executionId": execution_id, "workspaceId": workspace_id,
            "runtimeKey": row.get::<_, String>(0)?, "runtimeGeneration": row.get::<_, i64>(1)?,
            "workerId": row.get::<_, String>(2)?, "conversation": conversation,
            "userEntryId": row.get::<_, String>(4)?, "assistantEntryId": row.get::<_, Option<String>>(5)?, "checkpointId": row.get::<_, String>(6)?,
            "activeWriterScopes": serde_json::from_str::<Value>(&row.get::<_, String>(7)?)?,
            "provenance": row.get::<_, String>(8)?, "status": row.get::<_, String>(9)?,
            "observedResourceIds": serde_json::from_str::<Value>(&row.get::<_, String>(10)?)?,
            "unrecordedResourceIds": serde_json::from_str::<Value>(&row.get::<_, String>(11)?)?,
            "failure": row.get::<_, Option<String>>(12)?.and_then(|value| serde_json::from_str::<Value>(&value).ok()),
            "startedAt": row.get::<_, String>(13)?, "settledAt": row.get::<_, Option<String>>(14)?, "revision": row.get::<_, i64>(15)?,
        })))
    }

    pub(super) fn recovery_turn_start(
        &mut self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace_id = self.recovery_workspace(params_value, grant_id)?;
        let execution_id = params_value
            .get("executionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| KernelError::Operation("executionId is required".to_string()))?;
        let conversation = Self::recovery_conversation(params_value)?;
        let session_id = conversation.get("sessionId").and_then(Value::as_str);
        self.require_recovery_conversation_owner(grant_id, &conversation, params_value["runId"].as_str())?;
        let conversation_json = serde_json::to_string(&conversation)?;
        let operation_id = params_value
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| KernelError::Operation("operationId is required".to_string()))?;
        let identity_hash = hash_json(params_value)?;
        if let Some(existing) =
            self.operation_existing(operation_id, "recovery.turn.start", &identity_hash)?
        {
            return Ok(existing);
        }
        if let Some(existing) = self.recovery_turn_value(&workspace_id, execution_id)? {
            return Ok(existing);
        }
        let now = format!("{}", chrono_like_now());
        let checkpoint_id = format!("recovery.checkpoint:{workspace_id}:{execution_id}");
        let sequence: i64 = self.conn.query_row("SELECT COALESCE(MAX(sequence), 0) + 1 FROM recovery_checkpoints WHERE workspace_id = ?1", params![workspace_id], |row| row.get(0))?;
        let active = serde_json::to_string(
            &params_value
                .get("activeWriterScopes")
                .cloned()
                .unwrap_or_else(|| json!([])),
        )?;
        let runtime_generation = params_value
            .get("runtimeGeneration")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let runtime_key = format!(
            "{}@{}",
            params_value
                .get("workerId")
                .and_then(Value::as_str)
                .unwrap_or(""),
            runtime_generation
        );
        let status = if params_value
            .get("failure")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            "incomplete"
        } else {
            "pending"
        };
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| {
            self.operation_begin(operation_id, "recovery.turn.start", &identity_hash)?;
            self.record_operation_workspace(operation_id, Some(&workspace_id))?;
            recovery_fault("turn-intent")?;
            self.conn.execute("INSERT INTO recovery_checkpoints(id, workspace_id, sequence, source, state, created_at, session_id, conversation_json, entry_id, execution_id, revision) VALUES (?1, ?2, ?3, 'turn', ?4, ?5, ?6, ?9, ?7, ?8, 1)", params![checkpoint_id, workspace_id, sequence, status, now, session_id, params_value.get("userEntryId").and_then(Value::as_str), execution_id, conversation_json])?;
            self.conn.execute("INSERT INTO recovery_turns(execution_id, workspace_id, runtime_key, runtime_generation, worker_id, session_id, conversation_json, run_id, file_target_json, user_entry_id, checkpoint_id, active_writer_scopes_json, provenance, status, observed_resource_ids_json, unrecorded_resource_ids_json, started_at, revision) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?13, ?14, ?15, ?7, ?8, ?9, ?10, ?11, '[]', '[]', ?12, 1)", params![execution_id, workspace_id, runtime_key, runtime_generation, params_value.get("workerId").and_then(Value::as_str).unwrap_or(""), session_id, params_value.get("userEntryId").and_then(Value::as_str).unwrap_or(""), checkpoint_id, active, params_value.get("provenance").and_then(Value::as_str).unwrap_or("caused-by"), status, now, conversation_json, params_value.get("runId").and_then(Value::as_str), params_value.get("fileTarget").map(serde_json::to_string).transpose()?])?;
            let value = self
                .recovery_turn_value(&workspace_id, execution_id)?
                .ok_or_else(|| {
                    KernelError::Storage("recovery turn disappeared after commit".to_string())
                })?;
            self.operation_finish(operation_id, &value)?;
            Ok(value)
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

    fn recovery_turn_get(
        &self,
        input: &KernelRecoveryTurnGetParams,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        Self::require_recovery_workspace(grant, &input.workspace_id)?;
        let requested = input.conversation.as_ref().map(|conversation| {
            Self::recovery_conversation(&json!({"conversation":conversation}))
        }).transpose()?;
        if let Some(conversation) = requested.as_ref() {
            Self::require_recovery_conversation_grant(grant, conversation, None)?;
        }
        let turn = self
            .read_recovery_turn(&input.workspace_id, &input.execution_id, Some(grant))?
            .unwrap_or(Value::Null);
        if !turn.is_null() && requested.as_ref().is_some_and(|conversation| conversation != &turn["conversation"]) {
            return Err(KernelError::Authorization("recovery conversation differs from stored turn".into()));
        }
        Ok(turn)
    }

    fn recovery_pending_turns(&self, workspace_id: &str, grant: &Grant) -> Result<Value, KernelError> {
        Self::require_recovery_workspace(grant, workspace_id)?;
        Self::require_recovery_grant_owner(grant, None, None, None)?;
        // Persisted turns with this older marker were acknowledged before the
        // original run settled. They remain eligible for a later completion.
        let mut statement = self.conn.prepare_cached(
            "SELECT DISTINCT t.run_id FROM recovery_turns t
             JOIN recovery_checkpoints c ON c.workspace_id=t.workspace_id AND c.id=t.checkpoint_id
             WHERE t.workspace_id=?1 AND t.run_id<>'' AND t.session_id IS NULL
               AND c.source='turn' AND c.state<>'ready' AND json_extract(t.conversation_json,'$.kind')='thread'
               AND (t.settled_at IS NULL OR json_extract(CASE WHEN json_valid(t.failure_json) THEN t.failure_json END,'$.message')='Original input work is not settled')
             ORDER BY t.run_id",
        )?;
        let run_ids = statement.query_map([workspace_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({"runIds":run_ids}))
    }

    pub(super) fn recovery_turn_settle(
        &mut self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace_id = self.recovery_workspace(params_value, grant_id)?;
        let execution_id = params_value
            .get("executionId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("executionId is required".to_string()))?;
        let operation_id = params_value
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| KernelError::Operation("operationId is required".to_string()))?;
        let identity_hash = hash_json(params_value)?;
        if let Some(existing) =
            self.operation_existing(operation_id, "recovery.turn.settle", &identity_hash)?
        {
            return Ok(existing);
        }
        let expected = params_value
            .get("expectedRevision")
            .and_then(Value::as_i64)
            .ok_or_else(|| KernelError::Operation("expectedRevision is required".to_string()))?;
        let current: Option<(i64, String, String)> = self.conn.query_row("SELECT revision, checkpoint_id, status FROM recovery_turns WHERE workspace_id = ?1 AND execution_id = ?2", params![workspace_id, execution_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional()?;
        let Some((revision, checkpoint_id, _)) = current else {
            return Err(KernelError::Operation(
                "recovery turn not found".to_string(),
            ));
        };
        if revision != expected {
            return Err(KernelError::Operation(
                "recovery turn revision conflict".to_string(),
            ));
        }
        let status = params_value
            .get("status")
            .and_then(Value::as_str)
            .filter(|value| matches!(*value, "pending" | "ready" | "incomplete" | "failed"))
            .ok_or_else(|| KernelError::Operation("recovery turn status is invalid".to_string()))?;
        let observed = serde_json::to_string(
            &params_value
                .get("observedResourceIds")
                .cloned()
                .unwrap_or_else(|| json!([])),
        )?;
        let unrecorded = serde_json::to_string(
            &params_value
                .get("unrecordedResourceIds")
                .cloned()
                .unwrap_or_else(|| json!([])),
        )?;
        let active = serde_json::to_string(
            &params_value
                .get("activeWriterScopes")
                .cloned()
                .unwrap_or_else(|| json!([])),
        )?;
        let provenance = params_value
            .get("provenance")
            .and_then(Value::as_str)
            .unwrap_or("caused-by");
        let failure = params_value.get("failureJson").and_then(Value::as_str);
        let now = format!("{}", chrono_like_now());
        let mut changed_path_count = 0_i64;
        let mut byte_length = 0_i64;
        {
            let mut statement = self.conn.prepare("SELECT before_json, after_json FROM recovery_changes WHERE workspace_id = ?1 AND checkpoint_id = ?2 AND after_json IS NOT NULL")?;
            let rows = statement
                .query_map(params![workspace_id, checkpoint_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            for (before_json, after_json) in rows {
                let before = serde_json::from_str::<Value>(&before_json)?;
                let after = serde_json::from_str::<Value>(&after_json)?;
                if before == after {
                    continue;
                }
                changed_path_count += 1;
                let before_bytes = before
                    .get("byteLength")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                let after_bytes = after.get("byteLength").and_then(Value::as_i64).unwrap_or(0);
                byte_length += before_bytes.max(after_bytes);
            }
        }
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| {
            self.operation_begin(operation_id, "recovery.turn.settle", &identity_hash)?;
            self.record_operation_workspace(operation_id, Some(&workspace_id))?;
            self.conn.execute("UPDATE recovery_turns SET assistant_entry_id = ?1, status = ?2, observed_resource_ids_json = ?3, unrecorded_resource_ids_json = ?4, active_writer_scopes_json = ?5, provenance = ?6, failure_json = ?7, settled_at = ?8, revision = revision + 1 WHERE workspace_id = ?9 AND execution_id = ?10 AND revision = ?11", params![params_value.get("assistantEntryId").and_then(Value::as_str), status, observed, unrecorded, active, provenance, failure, now, workspace_id, execution_id, expected])?;
            self.conn.execute("UPDATE recovery_checkpoints SET state = ?1, changed_path_count = ?2, byte_length = ?3, revision = revision + 1 WHERE workspace_id = ?4 AND id = ?5", params![status, changed_path_count, byte_length, workspace_id, checkpoint_id])?;
            let value = self
                .recovery_turn_value(&workspace_id, execution_id)?
                .ok_or_else(|| {
                    KernelError::Storage("recovery turn disappeared after settle".to_string())
                })?;
            self.operation_finish(operation_id, &value)?;
            Ok(value)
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

    pub(super) fn recovery_checkpoint_create(
        &mut self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace_id = self.recovery_workspace(params_value, grant_id)?;
        let label = params_value
            .get("label")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| KernelError::Operation("checkpoint label is required".to_string()))?;
        let operation_id = params_value
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| KernelError::Operation("operationId is required".to_string()))?;
        let identity_hash = hash_json(params_value)?;
        if let Some(existing) =
            self.operation_existing(operation_id, "recovery.checkpoint.create", &identity_hash)?
        {
            return Ok(existing);
        }
        let id = format!(
            "recovery.checkpoint:{workspace_id}:named:{}",
            Uuid::new_v4()
        );
        let sequence: i64 = self.conn.query_row("SELECT COALESCE(MAX(sequence), 0) + 1 FROM recovery_checkpoints WHERE workspace_id = ?1", params![workspace_id], |row| row.get(0))?;
        let now = format!("{}", chrono_like_now());
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| {
            self.operation_begin(operation_id, "recovery.checkpoint.create", &identity_hash)?;
            self.record_operation_workspace(operation_id, Some(&workspace_id))?;
            self.conn.execute("INSERT INTO recovery_checkpoints(id, workspace_id, sequence, source, state, created_at, label, revision) VALUES (?1, ?2, ?3, 'named', 'ready', ?4, ?5, 1)", params![id, workspace_id, sequence, now, label])?;
            let value = self
                .recovery_checkpoint_value(&workspace_id, &id)?
                .ok_or_else(|| {
                    KernelError::Storage("checkpoint disappeared after commit".to_string())
                })?;
            self.operation_finish(operation_id, &value)?;
            Ok(value)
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

    fn recovery_checkpoint_list(
        &self,
        input: &KernelRecoveryCheckpointListParams,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        Self::require_recovery_workspace(grant, &input.workspace_id)?;
        let cursor = input.cursor.filter(|cursor| *cursor > 0).unwrap_or(i64::MAX);
        let page_size = input.page_size.unwrap_or(128);
        if page_size <= 0 {
            return Err(KernelError::Operation(
                "pageSize must be positive".to_string(),
            ));
        }
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT {CHECKPOINT_COLUMNS} FROM recovery_checkpoints WHERE workspace_id=?1 AND sequence < ?2
             AND coalesce(json_extract(conversation_json,'$.kind'),'') <> 'external' ORDER BY sequence DESC LIMIT ?3",
        ))?;
        let mut rows = statement.query(params![input.workspace_id, cursor, page_size.saturating_add(1)])?;
        let mut checkpoints = Vec::new();
        let mut has_more = false;
        while let Some(row) = rows.next()? {
            if checkpoints.len() as i64 == page_size {
                has_more = true;
                break;
            }
            checkpoints.push(Self::recovery_checkpoint_row(row)?);
        }
        let next_cursor = checkpoints
            .last()
            .and_then(|value| value.get("sequence").and_then(Value::as_i64))
            .filter(|_| has_more);
        Ok(json!({"checkpoints": checkpoints, "nextCursor": next_cursor}))
    }

    fn recovery_entry_resolve(
        &self,
        input: &KernelRecoveryEntryResolveParams,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        let workspace_id = &input.workspace_id;
        Self::require_recovery_workspace(grant, workspace_id)?;
        let conversation = Self::recovery_conversation(&json!({"conversation":input.conversation}))?;
        Self::require_recovery_conversation_grant(grant, &conversation, None)?;
        let conversation_json = serde_json::to_string(&conversation)?;
        let entry_id = &input.entry_id;
        let row: Option<(String, String, String)> = self.conn.query_row("SELECT execution_id, checkpoint_id, status FROM recovery_turns WHERE workspace_id = ?1 AND conversation_json = ?2 AND (user_entry_id = ?3 OR assistant_entry_id = ?3) ORDER BY started_at DESC LIMIT 1", params![workspace_id, conversation_json, entry_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional()?;
        let Some((execution_id, checkpoint_id, status)) = row else {
            return Ok(json!({"status": "unbound", "reason": "entry-unbound"}));
        };
        let checkpoint = self
            .recovery_checkpoint_value(workspace_id, &checkpoint_id)?
            .unwrap_or(Value::Null);
        if status != "ready" || checkpoint.get("state").and_then(Value::as_str) != Some("ready") {
            return Ok(
                json!({"status": "incomplete", "reason": "checkpoint-incomplete", "executionId": execution_id, "checkpoint": checkpoint}),
            );
        }
        Ok(
            json!({"status": "ready", "executionId": execution_id, "checkpoint": checkpoint, "position": "before"}),
        )
    }

    pub(super) fn recovery_change_before(
        &mut self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace_id = self.recovery_workspace(params_value, grant_id)?;
        let before = Self::recovery_json_object(params_value, "beforeJson")?;
        Self::validate_recovery_state(&before, "beforeJson")?;
        let checkpoint_id = params_value
            .get("checkpointId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("checkpointId is required".to_string()))?;
        let execution_id = params_value
            .get("executionId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("executionId is required".to_string()))?;
        let conversation = Self::recovery_conversation(params_value)?;
        let conversation_json = serde_json::to_string(&conversation)?;
        let raw_path = params_value
            .get("path")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                KernelError::Operation("recovery change path is required".to_string())
            })?;
        let path = Self::recovery_path(raw_path)?;
        Self::validate_root_recovery_state(&path,&before)?;
        let turn: Option<(String, String)> = self.conn.query_row(
            "SELECT checkpoint_id, conversation_json FROM recovery_turns WHERE workspace_id = ?1 AND execution_id = ?2",
            params![workspace_id, execution_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        let Some((turn_checkpoint, turn_session)) = turn else {
            return Err(KernelError::Operation(
                "recovery turn is not found".to_string(),
            ));
        };
        if turn_checkpoint != checkpoint_id || turn_session != conversation_json {
            return Err(KernelError::Authorization(
                "recovery change does not belong to the actor turn".to_string(),
            ));
        }
        self.require_recovery_conversation_owner(grant_id, &conversation, None)?;
        let references = self.recovery_references(params_value, &workspace_id, grant_id)?;
        Self::require_recovery_state_reference(&before, "beforeJson", &references)?;
        let now = format!("{}", chrono_like_now());
        let existing: Option<(i64, String, String, String)> = self.conn.query_row("SELECT revision, execution_id, mutation_id, before_json FROM recovery_changes WHERE workspace_id = ?1 AND checkpoint_id = ?2 AND path = ?3", params![workspace_id, checkpoint_id, path], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).optional()?;
        if let Some((revision, stored_execution, _, _)) = &existing {
            if stored_execution != execution_id {
                return Err(KernelError::Operation(
                    "recovery change identity was reused with different input".to_string(),
                ));
            }
            return Ok(
                json!({"workspaceId": workspace_id, "checkpointId": checkpoint_id, "path": path, "revision": revision, "recorded": true, "existing": true}),
            );
        } else {
            self.conn.execute("INSERT INTO recovery_changes(workspace_id, checkpoint_id, path, execution_id, tool_name, mutation_id, before_json, state, created_at, updated_at, revision) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'before', ?8, ?8, 1)", params![workspace_id, checkpoint_id, path, execution_id, params_value.get("toolName").and_then(Value::as_str).unwrap_or(""), params_value.get("mutationId").and_then(Value::as_str).unwrap_or(""), serde_json::to_string(&before)?, now])?;
        }
        self.insert_recovery_refs(
            &workspace_id,
            "change",
            &format!("change:{checkpoint_id}:{path}"),
            &references,
            grant_id,
        )?;
        Ok(
            json!({"workspaceId": workspace_id, "checkpointId": checkpoint_id, "path": path, "revision": existing.map(|value| value.0).unwrap_or(1), "recorded": true}),
        )
    }

    fn recovery_change_get(
        &self,
        input: &KernelRecoveryChangeGetParams,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        let (workspace_id, checkpoint_id) = (&input.workspace_id, &input.checkpoint_id);
        Self::require_recovery_workspace(grant, workspace_id)?;
        self.require_recovery_checkpoint_owner(workspace_id, checkpoint_id, grant)?;
        let path = Self::recovery_path(&input.path)?;
        let mut statement = self.conn.prepare_cached(
            "SELECT c.path, c.before_json, c.state, c.execution_id, c.after_json, c.updated_at, c.revision, t.conversation_json
             FROM recovery_changes c LEFT JOIN recovery_turns t
                ON t.workspace_id=c.workspace_id AND t.execution_id=c.execution_id AND t.checkpoint_id=c.checkpoint_id
             WHERE c.workspace_id=?1 AND c.checkpoint_id=?2 AND c.path=?3",
        )?;
        let mut rows = statement.query(params![workspace_id, checkpoint_id, path])?;
        let Some(row) = rows.next()? else { return Ok(Value::Null); };
        let conversation = row.get::<_, Option<String>>(7)?
            .as_deref()
            .map(|value| Self::recovery_conversation(&json!({"conversation": serde_json::from_str::<Value>(value)?})))
            .transpose()?;
        Self::require_recovery_conversation_grant(grant, conversation.as_ref().unwrap_or(&Value::Null), None)?;
        Ok(json!({
            "workspaceId": workspace_id, "checkpointId": checkpoint_id, "path": row.get::<_, String>(0)?,
            "executionId": row.get::<_, String>(3)?, "before": serde_json::from_str::<Value>(&row.get::<_, String>(1)?)?,
            "after": row.get::<_, Option<String>>(4)?.as_deref().and_then(|value| serde_json::from_str::<Value>(value).ok()),
            "state": row.get::<_, String>(2)?, "updatedAt": row.get::<_, String>(5)?, "revision": row.get::<_, i64>(6)?,
        }))
    }

    #[cfg(test)]
    pub(super) fn recovery_change_list(&self, params: &Value, grant_id: &str) -> Result<Value, KernelError> {
        let grant = self.load_grant(grant_id)?;
        let query = RecoveryQuery::decode("recovery.change.list", params)?.expect("Recovery change query");
        query.execute(self, &grant)
    }

    fn recovery_changes_for(&self, input: &KernelRecoveryChangeListParams, grant: &Grant) -> Result<Value, KernelError> {
        let workspace_id = &input.workspace_id;
        Self::require_recovery_workspace(grant, workspace_id)?;
        let conversation = input.conversation.as_ref().map(|conversation| {
            Self::recovery_conversation(&json!({"conversation":conversation}))
        }).transpose()?;
        Self::require_recovery_conversation_grant(grant, conversation.as_ref().unwrap_or(&Value::Null), None)?;
        let conversation_json = conversation
            .map(|value| serde_json::to_string(&value))
            .transpose()?;
        let requested_entries = input.entry_ids.as_ref().filter(|entries| !entries.is_empty())
            .map(serde_json::to_string).transpose()?;
        let by_conversation = if conversation_json.is_some() { "t.conversation_json = ?2" }
            else { "?2 IS NULL AND json_extract(t.conversation_json,'$.kind') <> 'external'" };
        let by_execution = if input.execution_id.is_some() { "t.execution_id = ?3" } else { "?3 IS NULL" };
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT t.execution_id, t.checkpoint_id, c.sequence, t.status, t.conversation_json, t.user_entry_id, t.assistant_entry_id,
                    t.active_writer_scopes_json, t.unrecorded_resource_ids_json, t.failure_json, t.file_target_json
             FROM recovery_turns t JOIN recovery_checkpoints c ON c.workspace_id = t.workspace_id AND c.id = t.checkpoint_id
             WHERE t.workspace_id=?1 AND {by_conversation} AND {by_execution}
               AND (?4 IS NULL OR t.user_entry_id IN (SELECT value FROM json_each(?4))
                                OR t.assistant_entry_id IN (SELECT value FROM json_each(?4)))
             ORDER BY c.sequence ASC",
        ))?;
        let mut rows = statement.query(params![workspace_id, conversation_json, input.execution_id, requested_entries])?;

        let mut change_statement = self.conn.prepare_cached(
            "SELECT path, tool_name, mutation_id, before_json, after_json, state, revision FROM recovery_changes WHERE workspace_id = ?1 AND checkpoint_id = ?2 AND after_json IS NOT NULL ORDER BY path",
        )?;
        let mut turns = Vec::new();
        let mut changes = Vec::new();
        while let Some(row) = rows.next()? {
            let execution_id: String = row.get(0)?;
            let checkpoint_id: String = row.get(1)?;
            let sequence: i64 = row.get(2)?;
            let file_target = row.get::<_, Option<String>>(10)?.as_deref().map(serde_json::from_str::<Value>).transpose()?;
            turns.push(json!({
                "fileTarget": file_target,
                "executionId": execution_id,
                "checkpointId": checkpoint_id,
                "sequence": sequence,
                "status": row.get::<_, String>(3)?,
                "conversation": Self::recovery_conversation(&json!({"conversation": serde_json::from_str::<Value>(&row.get::<_, String>(4)?)?}))?,
                "userEntryId": row.get::<_, String>(5)?,
                "assistantEntryId": row.get::<_, Option<String>>(6)?,
                "activeWriterScopes": serde_json::from_str::<Value>(&row.get::<_, String>(7)?)?,
                "unrecordedResourceIds": serde_json::from_str::<Value>(&row.get::<_, String>(8)?)?,
                "failure": row.get::<_, Option<String>>(9)?.and_then(|value| serde_json::from_str::<Value>(&value).ok()),
            }));
            let change_rows = change_statement
                .query_map(params![workspace_id, checkpoint_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, i64>(6)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            for (path, tool_name, mutation_id, before_json, after_json, state, revision) in
                change_rows
            {
                let mut change = json!({
                    "workspaceId": workspace_id,
                    "checkpointId": checkpoint_id,
                    "fileTarget": file_target,
                    "executionId": execution_id,
                    "sequence": sequence,
                    "path": path,
                    "toolName": tool_name,
                    "mutationId": mutation_id,
                    "before": serde_json::from_str::<Value>(&before_json)?,
                    "after": serde_json::from_str::<Value>(&after_json)?,
                    "state": state,
                    "revision": revision,
                });
                self.enrich_recovery_text_formats(&mut change)?;
                changes.push(change);
            }
        }
        Ok(json!({"turns": turns, "changes": changes}))
    }

    pub(super) fn recovery_change_after(
        &mut self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace_id = self.recovery_workspace(params_value, grant_id)?;
        let after = Self::recovery_json_object(params_value, "afterJson")?;
        Self::validate_recovery_state(&after, "afterJson")?;
        let checkpoint_id = params_value
            .get("checkpointId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("checkpointId is required".to_string()))?;
        let execution_id = params_value
            .get("executionId")
            .and_then(Value::as_str)
            .ok_or_else(|| KernelError::Operation("executionId is required".to_string()))?;
        let conversation = Self::recovery_conversation(params_value)?;
        let conversation_json = serde_json::to_string(&conversation)?;
        let raw_path = params_value
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                KernelError::Operation("recovery change path is required".to_string())
            })?;
        let path = Self::recovery_path(raw_path)?;
        Self::validate_root_recovery_state(&path,&after)?;
        let expected = params_value
            .get("expectedRevision")
            .and_then(Value::as_i64)
            .ok_or_else(|| KernelError::Operation("expectedRevision is required".to_string()))?;
        let current: Option<(i64, String, String)> = self.conn.query_row("SELECT revision, before_json, execution_id FROM recovery_changes WHERE workspace_id = ?1 AND checkpoint_id = ?2 AND path = ?3", params![workspace_id, checkpoint_id, path], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional()?;
        let Some((revision, before_json, stored_execution)) = current else {
            return Err(KernelError::Operation(
                "recovery before-image is missing".to_string(),
            ));
        };
        let turn_session: Option<String> = self.conn.query_row("SELECT conversation_json FROM recovery_turns WHERE workspace_id = ?1 AND execution_id = ?2 AND checkpoint_id = ?3", params![workspace_id, execution_id, checkpoint_id], |row| row.get(0)).optional()?;
        if stored_execution != execution_id
            || turn_session.as_deref() != Some(conversation_json.as_str())
        {
            return Err(KernelError::Authorization(
                "recovery change does not belong to the actor turn".to_string(),
            ));
        }
        self.require_recovery_conversation_owner(grant_id, &conversation, None)?;
        if revision != expected {
            return Err(KernelError::Operation(
                "recovery change revision conflict".to_string(),
            ));
        }
        let references = self.recovery_references(params_value, &workspace_id, grant_id)?;
        let now = format!("{}", chrono_like_now());
        let before_value = serde_json::from_str::<Value>(&before_json)?;
        if before_value == after {
            self.conn.execute("UPDATE recovery_changes SET after_json = ?1, state = 'unchanged', updated_at = ?2, revision = revision + 1 WHERE workspace_id = ?3 AND checkpoint_id = ?4 AND path = ?5 AND revision = ?6", params![serde_json::to_string(&after)?, now, workspace_id, checkpoint_id, path, expected])?;
            self.insert_recovery_refs(
                &workspace_id,
                "change",
                &format!("change:{checkpoint_id}:{path}"),
                &references,
                grant_id,
            )?;
            return Ok(
                json!({"workspaceId": workspace_id, "checkpointId": checkpoint_id, "path": path, "before": before_value, "after": after, "unchanged": true, "revision": expected + 1}),
            );
        }
        Self::require_recovery_state_reference(&after, "afterJson", &references)?;
        self.conn.execute("UPDATE recovery_changes SET after_json = ?1, state = ?2, updated_at = ?3, revision = revision + 1 WHERE workspace_id = ?4 AND checkpoint_id = ?5 AND path = ?6 AND revision = ?7", params![serde_json::to_string(&after)?, if params_value.get("succeeded").and_then(Value::as_bool).unwrap_or(false) { "after" } else { "failed" }, now, workspace_id, checkpoint_id, path, expected])?;
        self.insert_recovery_refs(
            &workspace_id,
            "change",
            &format!("change:{checkpoint_id}:{path}"),
            &references,
            grant_id,
        )?;
        Ok(
            json!({"workspaceId": workspace_id, "checkpointId": checkpoint_id, "path": path, "before": before_value, "after": after, "revision": expected + 1}),
        )
    }

    fn recovery_operation_create(
        &mut self,
        input: &KernelRecoveryOperationCreateParams,
        grant: &Grant,
        mut original: Value,
    ) -> Result<Value, KernelError> {
        let workspace_id = input.workspace_id.as_str();
        let operation_id = input.operation_id.as_str();
        let kind = input.kind.as_str();
        let state = input.state.as_str();
        let grant_id = grant.grant_id.as_str();
        Self::require_recovery_workspace(grant, workspace_id)?;
        if input.session_id.is_some() {
            return Err(KernelError::Operation("recovery requires an original native Thread owner".into()));
        }
        let thread_id = input.thread_id.as_deref();
        let run_id = input.run_id.as_deref();
        for (name, supplied, actor) in [
            ("threadId", thread_id, grant.thread_id.as_deref()),
            ("runId", run_id, grant.run_id.as_deref()),
        ] {
            if supplied.is_some() && actor.is_some() && supplied != actor {
                return Err(KernelError::Authorization(format!("recovery {name} does not match actor grant")));
            }
        }
        if operation_id.is_empty() { return Err(KernelError::Operation("operationId is required".into())); }
        if kind.is_empty() { return Err(KernelError::Operation("operation kind is required".into())); }
        if !matches!(state, "planned" | "applying" | "applying-files" | "complete" | "aborted" | "compensated"
            | "needs-attention" | "undone" | "awaiting-surface" | "awaiting-turn-binding") {
            return Err(KernelError::Operation("operation state is invalid".into()));
        }
        Self::require_recovery_grant_owner(grant, None, thread_id, run_id)?;
        let data = Self::parse_recovery_json_object(&input.data_json, "dataJson")?;
        let mut paths = BTreeSet::new();
        let now = format!("{}", chrono_like_now());
        // Preserve the old acknowledgement identity and file projection. The
        // mutation itself uses only the admitted owner and typed file plans.
        let identity_hash = hash_json(&original)?;
        let files = original.as_object_mut().expect("decoded Recovery operation").remove("files");
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = (|| {
            let existing = self.conn.query_row(
                "SELECT revision, state, data_json, session_id, thread_id, run_id FROM recovery_operations WHERE workspace_id=?1 AND operation_id=?2",
                params![workspace_id, operation_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?, row.get::<_, Option<String>>(4)?, row.get::<_, Option<String>>(5)?)),
            ).optional()?;
            if let Some((_, _, _, session, thread, run)) = existing.as_ref() {
                Self::require_recovery_grant_owner(grant, session.as_deref(), thread.as_deref(), run.as_deref())?;
            }
            if let Some(existing_result) =
                self.operation_existing(operation_id, "recovery.operation.create", &identity_hash)?
            {
                return Ok(existing_result);
            }
            if let Some((revision, state, data, ..)) = existing {
                return Ok(
                    json!({"operationId": operation_id, "workspaceId": workspace_id, "state": state, "revision": revision, "data": serde_json::from_str::<Value>(&data)?, "files": []}),
                );
            }
            self.operation_begin(operation_id, "recovery.operation.create", &identity_hash)?;
            self.record_operation_workspace(operation_id, Some(workspace_id))?;
            self.conn.execute("INSERT INTO recovery_operations(operation_id, workspace_id, kind, state, thread_id, run_id, data_json, created_at, updated_at, revision) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 1)", params![operation_id, workspace_id, kind, state, thread_id, run_id, serde_json::to_string(&data)?, now])?;
            recovery_fault("operation-before-files")?;
            for (ordinal, file) in input.files.iter().enumerate() {
                if file.path.is_empty() { return Err(KernelError::Operation("operation file path is required".into())); }
                let path = Self::recovery_path(&file.path)?;
                if !paths.insert(path.clone()) {
                    return Err(KernelError::Operation(
                        "operation file paths must be unique".to_string(),
                    ));
                }
                let normalized = self.validate_recovery_reference_fields(workspace_id, grant_id,
                    file.references.iter().flatten().map(|reference| (Some(reference.slot.as_str()),
                        Some(reference.object_hash.as_str()), reference.owner_id.as_deref())))?;
                for (field, raw) in [("expectedJson", &file.expected_json), ("targetJson", &file.target_json), ("safetyJson", &file.safety_json)] {
                    if let Some(raw) = raw {
                        let value = serde_json::from_str::<Value>(raw)?;
                        Self::validate_root_recovery_state(&path,&value)?;
                        Self::require_operation_state_references(&value, field, &normalized, kind)?;
                    }
                }
                let phase = file.phase.as_deref().unwrap_or("pending");
                if !matches!(
                    phase,
                    "pending"
                        | "apply-intent"
                        | "target-observed"
                        | "compensate-intent"
                        | "safety-observed"
                        | "needs-attention"
                        | "external-intent"
                        | "external-dispatched"
                        | "external-target-observed"
                        | "external-compensate-intent"
                        | "external-safety-observed"
                ) {
                    return Err(KernelError::Operation(
                        "operation file phase is invalid".to_string(),
                    ));
                }
                self.conn.execute("INSERT INTO recovery_operation_files(workspace_id, operation_id, ordinal, path, expected_json, target_json, safety_json, phase, revision, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)", params![workspace_id, operation_id, ordinal as i64, path, file.expected_json, file.target_json, file.safety_json, phase, now])?;
                self.insert_recovery_refs(
                    workspace_id,
                    "operation-file",
                    &format!("operation-file:{operation_id}:{path}"),
                    &normalized,
                    grant_id,
                )?;
            }
            recovery_fault("operation-before-finish")?;
            let result = json!({"operationId": operation_id, "workspaceId": workspace_id, "kind": kind, "state": state, "revision": 1, "data": data, "files": files});
            self.operation_finish(operation_id, &result)?;
            Ok(result)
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

    fn recovery_operation_file_cas(
        &mut self,
        input: &KernelRecoveryOperationFileCasParams,
        operation_kind: &str,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        let (workspace_id, operation_id, grant_id) = (&input.workspace_id, &input.operation_id, grant.grant_id.as_str());
        let path = Self::recovery_path(&input.path)?;
        let expected = input.expected_revision;
        let expected_phase = input.expected_phase.as_str();
        let phase = input.phase.as_str();
        if !matches!(
            phase,
            "pending" | "apply-intent" | "target-observed" | "compensate-intent" | "safety-observed"
                | "needs-attention" | "external-intent" | "external-dispatched" | "external-target-observed"
                | "external-compensate-intent" | "external-safety-observed"
        ) {
            return Err(KernelError::Operation("operation file phase is invalid".into()));
        }
        let current: Option<(i64, String)> = self.conn.query_row("SELECT revision, phase FROM recovery_operation_files WHERE workspace_id = ?1 AND operation_id = ?2 AND path = ?3", params![workspace_id, operation_id, path], |row| Ok((row.get(0)?, row.get(1)?))).optional()?;
        let Some((revision, current_phase)) = current else {
            return Err(KernelError::Operation(
                "operation file is not found".to_string(),
            ));
        };
        if revision != expected || current_phase != expected_phase {
            return Err(KernelError::Operation(
                "operation file phase conflict".to_string(),
            ));
        }
        let normalized = input.references.as_ref().map(|refs| {
            self.validate_recovery_reference_fields(workspace_id, grant_id, refs.iter().map(|reference| (
                Some(reference.slot.as_str()), Some(reference.object_hash.as_str()), reference.owner_id.as_deref(),
            )))
        }).transpose()?;
        for (field, raw) in [
            ("expectedJson", input.expected_json.as_deref()),
            ("targetJson", input.target_json.as_deref()),
            ("safetyJson", input.safety_json.as_deref()),
        ] {
            if let Some(raw) = raw {
                let value = serde_json::from_str::<Value>(raw)?;
                Self::validate_root_recovery_state(&path,&value)?;
                let refs = normalized.as_ref().ok_or_else(|| {
                    KernelError::Operation(format!("{field} update requires references"))
                })?;
                Self::require_operation_state_references(&value, field, refs, operation_kind)?;
            }
        }
        recovery_fault("file-phase-cas")?;
        let changed = self.conn.execute("UPDATE recovery_operation_files SET phase = ?1, observed_fingerprint = COALESCE(?2, observed_fingerprint), expected_json = COALESCE(?3, expected_json), target_json = COALESCE(?4, target_json), safety_json = COALESCE(?5, safety_json), revision = revision + 1, updated_at = ?6 WHERE workspace_id = ?7 AND operation_id = ?8 AND path = ?9 AND revision = ?10 AND phase = ?11", params![phase, input.observed_fingerprint.as_deref(), input.expected_json.as_deref(), input.target_json.as_deref(), input.safety_json.as_deref(), chrono_like_now(), workspace_id, operation_id, path, expected, expected_phase])?;
        if changed != 1 {
            return Err(KernelError::Operation(
                "operation file phase conflict".to_string(),
            ));
        }
        if let Some(normalized) = normalized {
            self.insert_recovery_refs(
                &workspace_id,
                "operation-file",
                &format!("operation-file:{operation_id}:{path}"),
                &normalized,
                grant_id,
            )?;
        }
        Ok(
            json!({"operationId": operation_id, "workspaceId": workspace_id, "path": path, "phase": phase, "revision": expected + 1}),
        )
    }

    // R1 accepts non-terminal durable phase markers (awaiting-surface/undoing) so
    // restart reconciliation can observe them through the same operation identity.
    pub(super) fn recovery_operation_complete(
        &mut self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace = params_value["workspaceId"].as_str()
            .ok_or_else(|| KernelError::Operation("recovery workspaceId is required".into()))?;
        let operation = params_value["operationId"].as_str()
            .ok_or_else(|| KernelError::Operation("operationId is required".into()))?;
        let grant = self.load_grant(grant_id)?;
        if self.recovery_operation_owner(workspace, operation, &grant)?.is_none() {
            return Err(KernelError::Operation("recovery operation is not found".into()));
        }
        self.complete_recovery_operation(workspace, operation, RecoveryCompletion {
            expected: params_value["expectedRevision"].as_i64()
                .ok_or_else(|| KernelError::Operation("expectedRevision is required".into()))?,
            state: params_value["state"].as_str()
                .ok_or_else(|| KernelError::Operation("terminal operation state is invalid".into()))?,
            result_json: params_value["resultJson"].as_str(),
            failure_json: params_value["failureJson"].as_str(),
        })
    }

    fn complete_recovery_operation(
        &mut self, workspace_id: &str, operation_id: &str, completion: RecoveryCompletion<'_>,
    ) -> Result<Value, KernelError> {
        let RecoveryCompletion { expected, state, result_json, failure_json } = completion;
        if !matches!(
            state,
            "complete" | "conflict" | "aborted" | "compensated" | "undone" | "needs-attention"
                | "undoing" | "awaiting-surface" | "awaiting-turn-binding" | "applying-files"
                | "files-restored" | "navigating-conversation" | "compensating-files"
        ) {
            return Err(KernelError::Operation("terminal operation state is invalid".into()));
        }
        for (field, raw) in [("resultJson", result_json), ("failureJson", failure_json)] {
            if let Some(raw) = raw {
                let value = serde_json::from_str::<Value>(raw)?;
                if !value.is_object() {
                    return Err(KernelError::Operation(format!(
                        "{field} must contain an object"
                    )));
                }
            }
        }
        recovery_fault("operation-complete")?;
        let changed = self.conn.execute("UPDATE recovery_operations SET state = ?1, result_json = ?2, failure_json = ?3, revision = revision + 1, updated_at = ?4 WHERE workspace_id = ?5 AND operation_id = ?6 AND revision = ?7 AND (state NOT IN ('complete', 'aborted', 'compensated', 'undone', 'needs-attention') OR (?1 = 'undoing' AND state IN ('complete', 'conflict')) OR (?1 = 'needs-attention' AND state IN ('complete', 'conflict')))", params![state, result_json, failure_json, chrono_like_now(), workspace_id, operation_id, expected])?;
        if changed == 0 {
            return Err(KernelError::Operation(
                "operation terminal state conflict".to_string(),
            ));
        }
        Ok(
            json!({"operationId": operation_id, "workspaceId": workspace_id, "state": state, "revision": expected + 1}),
        )
    }

    fn recovery_branch_operations(&self, params: &KernelBranchRecoveryParams, grant: &Grant) -> Result<Value, KernelError> {
        Self::require_recovery_workspace(grant, &params.workspace_id)?;
        if params.workspace_id != format!("recovery-coordinator:{}", grant.host_id)
            || grant.run_id.is_some() || grant.thread_id.is_some()
            || !(grant.capabilities.contains("recovery.maintenance") || grant.capabilities.contains("storage.admin")) {
            return Err(KernelError::Authorization("branch recovery summaries require the Host coordinator".into()));
        }
        // Return just the list fields. The editor draft, before-images and file
        // targets belong to an individual operation and can be large.
        let mut query = self.conn.prepare_cached(
            "WITH matching AS (
               SELECT o.*, coalesce(result_json -> '$.plan', data_json -> '$.plan') AS plan,
                 coalesce(result_json, data_json) AS current
               FROM recovery_operations o WHERE kind='combined' AND thread_id=?1
                 AND json_extract(data_json,'$.plan.conversation.branchId')=?2
                 AND json_extract(data_json,'$.fileParticipant') IS NULL
             )
             SELECT json_object('id',operation_id,'workspaceId',workspace_id,'state',state,
               'entryId',plan ->> '$.entryId', 'revision',plan ->> '$.revision',
               'conversation',json(plan -> '$.conversation'), 'expectedLeafId',plan ->> '$.expectedLeafId',
               'targetLeafId',plan ->> '$.targetLeafId', 'undoOf',plan ->> '$.undoOf',
               'affectedPathCount',json_array_length(plan,'$.affectedPaths'),
               'appliedPathCount',(SELECT count(*) FROM (
                  SELECT value FROM json_each(current,'$.appliedPaths')
                  UNION SELECT path FROM recovery_operation_files f WHERE f.workspace_id=m.workspace_id
                    AND f.operation_id=m.operation_id AND phase IN ('target-observed','compensate-intent'))),
               'conversationState',current ->> '$.conversationState','fileState',current ->> '$.fileState',
               'navigationMarkerId',current ->> '$.navigationMarkerId','failure',json(current -> '$.failure'),
               'createdAt',current ->> '$.createdAt','updatedAt',current ->> '$.updatedAt')
             FROM matching m ORDER BY created_at DESC, operation_id")?;
        let mut operations = Vec::new();
        let mut rows = query.query(params![params.thread_id, params.branch_id])?;
        while let Some(row) = rows.next()? {
            let mut op: Value = serde_json::from_str(&row.get::<_, String>(0)?)?;
            for name in ["failure", "undoOf", "navigationMarkerId"] {
                if op[name].is_null() { op.as_object_mut().unwrap().remove(name); }
            }
            operations.push(op);
        }
        Ok(Value::Array(operations))
    }
    fn recovery_operation_list(
        &self,
        params: &KernelRecoveryOperationListParams,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        let workspace_id = &params.workspace_id;
        Self::require_recovery_workspace(grant, workspace_id)?;
        Self::require_recovery_grant_owner(grant, None, None, None)?;
        let cursor = params.cursor.unwrap_or(0);
        let page_size = params.page_size.unwrap_or(128);
        if page_size <= 0 {
            return Err(KernelError::Operation(
                "pageSize must be positive".to_string(),
            ));
        }
        let kind = params.kind.as_deref();
        let columns = "SELECT operation_id,kind,state,data_json,revision,session_id,thread_id,run_id,created_at,updated_at FROM recovery_operations WHERE workspace_id=?1";
        let filter = if kind.is_some() { " AND kind=?4" } else { "" };
        let resumable = if params.resumable_only.unwrap_or(false) {
            if kind != Some("combined") { return Err(KernelError::Operation("resumable lookup requires combined recovery".into())); }
            " AND state NOT IN ('complete','aborted','compensated','needs-attention')
              AND json_extract(data_json,'$.fileParticipant') IS NULL
              AND (state != 'planned' OR json_extract(coalesce(result_json,data_json),'$.cancelRequested')=1
                   OR json_extract(coalesce(result_json,data_json),'$.managedPreparation') IS NOT NULL)"
        } else { "" };
        let sql = format!("{columns}{filter}{resumable} ORDER BY updated_at DESC,rowid DESC LIMIT ?2 OFFSET ?3");
        let mut statement = self.conn.prepare_cached(&sql)?;
        let limit = page_size.saturating_add(1);
        let mut rows = match kind {
            Some(kind) => statement.query(params![workspace_id, limit, cursor, kind])?,
            None => statement.query(params![workspace_id, limit, cursor])?,
        };
        let mut operations = Vec::new();
        while let Some(row) = rows.next()? {
            let operation_id: String = row.get(0)?;
            operations.push(json!({"operationId": operation_id, "workspaceId": workspace_id, "kind": row.get::<_, String>(1)?, "state": row.get::<_, String>(2)?, "data": serde_json::from_str::<Value>(&row.get::<_, String>(3)?)?, "revision": row.get::<_, i64>(4)?, "sessionId": row.get::<_, Option<String>>(5)?, "threadId": row.get::<_, Option<String>>(6)?, "runId": row.get::<_, Option<String>>(7)?, "createdAt": row.get::<_, String>(8)?, "updatedAt": row.get::<_, String>(9)?}));
        }
        let has_more = operations.len() as i64 > page_size;
        operations.truncate(page_size as usize);
        Ok(
            json!({"operations": operations, "nextCursor": if has_more { Value::from(cursor + page_size) } else { Value::Null }}),
        )
    }

    pub(super) fn recovery_operation_release(
        &mut self,
        params_value: &Value,
        grant_id: &str,
    ) -> Result<Value, KernelError> {
        let workspace = params_value["workspaceId"].as_str()
            .ok_or_else(|| KernelError::Operation("recovery workspaceId is required".into()))?;
        let operation = params_value["operationId"].as_str()
            .ok_or_else(|| KernelError::Operation("operationId is required".into()))?;
        let grant = self.load_grant(grant_id)?;
        let owner = self.recovery_operation_owner(workspace, operation, &grant)?;
        self.release_recovery_operation(workspace, operation, owner.as_ref())
    }

    fn release_recovery_operation(
        &mut self, workspace_id: &str, operation_id: &str, owner: Option<&RecoveryOperationOwner>,
    ) -> Result<Value, KernelError> {
        let Some(owner) = owner else {
            return Ok(json!({"operationId": operation_id, "released": false}));
        };
        if !matches!(
            owner.state.as_str(),
            "complete" | "aborted" | "compensated" | "undone"
        ) {
            return Err(KernelError::Operation(
                "only terminal recovery operations can be released".to_string(),
            ));
        }
        self.conn.execute("DELETE FROM recovery_refs WHERE workspace_id = ?1 AND ((owner_kind = 'operation-file' AND owner_id LIKE ?2) OR (owner_kind = 'operation' AND owner_id = ?3))", params![workspace_id, format!("operation-file:{operation_id}:%"), format!("operation:{operation_id}")])?;
        let deleted = self.conn.execute(
            "DELETE FROM recovery_operations WHERE workspace_id = ?1 AND operation_id = ?2",
            params![workspace_id, operation_id],
        )?;
        Ok(json!({"operationId": operation_id, "released": deleted > 0}))
    }

    pub(super) fn recovery_operation_get(
        &self,
        workspace: &str,
        operation: &str,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        Self::require_recovery_workspace(grant, workspace)?;
        if operation.is_empty() { return Err(KernelError::Operation("operationId is required".into())); }
        self.read_recovery_operation_with_owner(workspace, operation, Some(grant))
    }
    pub(super) fn read_recovery_operation(
        &self,
        workspace_id: &str,
        operation_id: &str,
        grant_id: Option<&str>,
    ) -> Result<Value, KernelError> {
        let grant = grant_id.map(|id| self.load_grant(id)).transpose()?;
        self.read_recovery_operation_with_owner(workspace_id, operation_id, grant.as_ref())
    }

    fn read_recovery_operation_with_owner(
        &self,
        workspace_id: &str,
        operation_id: &str,
        grant: Option<&Grant>,
    ) -> Result<Value, KernelError> {
        let typed: Option<(String, String, String, Option<String>, Option<String>, Option<String>, String, Option<String>, Option<String>, i64)> = self.conn.query_row(
            "SELECT kind, state, data_json, session_id, thread_id, run_id, created_at, result_json, failure_json, revision FROM recovery_operations WHERE workspace_id = ?1 AND operation_id = ?2",
            params![workspace_id, operation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?, row.get(9)?)),
        ).optional()?;
        let Some((
            kind,
            state,
            data_json,
            session_id,
            thread_id,
            run_id,
            created_at,
            result_json,
            failure_json,
            revision,
        )) = typed
        else {
            return Ok(Value::Null);
        };
        if let Some(grant) = grant {
            Self::require_recovery_grant_owner(
                grant,
                session_id.as_deref(),
                thread_id.as_deref(),
                run_id.as_deref(),
            )?;
        }
        let mut files = Vec::new();
        let mut files_statement = self.conn.prepare("SELECT path, expected_json, target_json, safety_json, phase, observed_fingerprint, revision FROM recovery_operation_files WHERE workspace_id = ?1 AND operation_id = ?2 ORDER BY ordinal")?;
        let mut rows = files_statement.query(params![workspace_id, operation_id])?;
        while let Some(row) = rows.next()? {
            files.push(json!({
                "path": row.get::<_, String>(0)?,
                "expectedJson": row.get::<_, Option<String>>(1)?,
                "targetJson": row.get::<_, Option<String>>(2)?,
                "safetyJson": row.get::<_, Option<String>>(3)?,
                "phase": row.get::<_, String>(4)?,
                "observedFingerprint": row.get::<_, Option<String>>(5)?,
                "revision": row.get::<_, i64>(6)?,
            }));
        }
        Ok(json!({
            "operationId": operation_id,
            "workspaceId": workspace_id,
            "kind": kind,
            "state": state,
            "sessionId": session_id,
            "threadId": thread_id,
            "runId": run_id,
            "createdAt": created_at,
            "data": serde_json::from_str::<Value>(&data_json)?,
            "result": result_json.map(|value| serde_json::from_str::<Value>(&value)).transpose()?,
            "failure": failure_json.map(|value| serde_json::from_str::<Value>(&value)).transpose()?,
            "revision": revision,
            "files": files,
        }))
    }
}

impl Storage {
    /// A scoped physical overlap query. It discloses only reservations intersecting the
    /// caller's authorized target, including aliases owned by another workspace identity.
    pub(super) fn recovery_operation_conflicts(
        &mut self,
        params_value: &Value,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        self.prepare_recovery_conflicts(super::file_resources::parse_file_params(params_value)?, grant, self.cancellation.clone()
            .unwrap_or_else(|| Arc::new(AtomicBool::new(false))))?.run_local(self)
    }

    pub(super) fn recovery_file_reservations(&self, workspace: &str, except: Option<&str>) -> Result<Vec<Value>, KernelError> {
        let mut statement=self.conn.prepare("SELECT workspace_id,operation_id,state,revision,COALESCE(json_extract(result_json,'$.reservedResources.canonicalRoot'),json_extract(data_json,'$.reservedResources.canonicalRoot'),json_extract(result_json,'$.applyCanonicalRoot'),json_extract(data_json,'$.applyCanonicalRoot')),COALESCE(json_extract(result_json,'$.reservedResources.paths'),json_extract(data_json,'$.reservedResources.paths')),COALESCE(json_extract(result_json,'$.targets'),json_extract(data_json,'$.targets')),COALESCE(json_extract(result_json,'$.applyRootId'),json_extract(data_json,'$.applyRootId')) FROM recovery_operations WHERE kind='integration' AND COALESCE(json_extract(result_json,'$.parentBranchId'),json_extract(data_json,'$.parentBranchId')) IS NULL AND state NOT IN ('complete','conflict','compensated','aborted','undone') ORDER BY workspace_id,operation_id")?;
        let mut rows = statement.query([])?;
        let mut operations = Vec::new();
        while let Some(row) = rows.next()? {
            let owning: String = row.get(0)?;
            let operation: String = row.get(1)?;
            if owning == workspace && except == Some(operation.as_str()) {
                continue;
            }
            let mut directory = row.get::<_, Option<String>>(4)?.ok_or_else(|| {
                KernelError::Operation(format!(
                    "unresolved Integration reservation root: {owning}/{operation}"
                ))
            })?;
            if let Some(id)=row.get::<_,Option<String>>(7)?{
                if self.native_file_roots.contains_key(&id){
                    if let Some(root)=self.file_roots.get(&id).filter(|root|root.owning_workspace_id==owning){
                        directory=root.canonical_root.to_str().ok_or_else(||KernelError::Storage("Native reservation path is not UTF-8".into()))?.into();
                    }
                }
            }
            let paths: Vec<String> = if let Some(raw) = row.get::<_, Option<String>>(5)? {
                serde_json::from_str(&raw)?
            } else if let Some(raw) = row.get::<_, Option<String>>(6)? {
                serde_json::from_str::<Value>(&raw)?
                    .as_object()
                    .ok_or_else(|| {
                        KernelError::Storage("Integration targets are malformed".into())
                    })?
                    .keys()
                    .cloned()
                    .collect()
            } else {
                return Err(KernelError::Operation(format!(
                    "unresolved Integration reservation paths: {owning}/{operation}"
                )));
            };
            let directory_path = PathBuf::from(&directory);
            if !directory_path.is_absolute() {
                return Err(KernelError::Storage(
                    "Integration reservation root is not canonical".into(),
                ));
            }

                operations.push(json!({"operationId":operation,"workspaceId":owning,"state":row.get::<_,String>(2)?,"revision":row.get::<_,i64>(3)?,"canonicalRoot":directory,"paths":paths}));

        }
        Ok(operations)
    }

}
pub(super) fn resolve_reservation_conflicts(reservations: &[Value], requested: &[crate::model::CanonicalFileLeaseResource]) -> Result<Vec<Value>, KernelError> {
    let mut operations = Vec::new();
    for reservation in reservations {
        let directory = reservation["canonicalRoot"].as_str().ok_or_else(||KernelError::Storage("Integration reservation root is missing".into()))?;
        let paths: Vec<String> = serde_json::from_value(reservation["paths"].clone())?;
        let physical = paths.iter().map(|path| {
            // These are original journal names, not a new effect authorization.
            if Path::new(path).is_absolute() {
                return super::file_resource_leases::canonical_lease_path(PathBuf::from(path));
            }
            let resolved = super::file_resources::resolve_scoped_resource(Path::new(directory), path, true, true, |_|true)?;
            super::file_resource_leases::canonical_lease_path(resolved.absolute)
        }).collect::<Result<Vec<_>, KernelError>>()?;
        if requested.iter().any(|left|physical.iter().any(|right|physical_paths_overlap(&left.absolute,right))) {
            operations.push(reservation.clone());
        }
    }
    Ok(operations)
}

fn physical_paths_overlap(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    let (left, right) = (
        PathBuf::from(left.to_string_lossy().to_lowercase()),
        PathBuf::from(right.to_string_lossy().to_lowercase()),
    );
    left.starts_with(&right) || right.starts_with(&left)
}

#[cfg(test)]
mod native_conversation_tests {
    use super::*;

    #[test]
    fn requires_exact_native_thread_identity() {
        let native = json!({"conversation":{"kind":"thread","threadId":"thread","branchId":"main"}});
        assert_eq!(Storage::recovery_conversation(&native).unwrap(), native["conversation"]);
        for conversation in [
            json!({"kind":"pi","sessionId":"old-session"}),
            json!({"kind":"thread","threadId":"thread"}),
            json!({"kind":"thread","threadId":"thread","branchId":"main","sessionId":"old-session"}),
        ] {
            assert!(Storage::recovery_conversation(&json!({"conversation":conversation})).is_err());
        }
    }

    #[test]
    fn rejects_persisted_legacy_checkpoint_without_rewriting_it() {
        let root = std::env::temp_dir().join(format!("recovery-native-owner-{}", Uuid::new_v4()));
        let storage = Storage::open(&root, "host").unwrap();
        let conversation = r#"{"kind":"pi","sessionId":"preserved-history"}"#;
        storage.conn.execute("INSERT INTO recovery_checkpoints(id,workspace_id,sequence,source,state,created_at,conversation_json,revision) VALUES('old','workspace',1,'turn','ready','2026-10-14',?1,1)", params![conversation]).unwrap();
        assert!(storage.recovery_checkpoint_value("workspace", "old").is_err());
        let retained: String = storage.conn.query_row("SELECT conversation_json FROM recovery_checkpoints WHERE id='old'", [], |row| row.get(0)).unwrap();
        assert_eq!(retained, conversation);
        drop(storage);
        fs::remove_dir_all(root).unwrap();
    }
}
