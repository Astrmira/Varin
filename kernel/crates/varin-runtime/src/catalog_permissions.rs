//! One-action permission rendezvous on the admitted Operation and existing Wait authority.
//! This is not a policy store. The Host evaluates existing rules; only authenticated user
//! decisions reach decide_permission. A decision is unusable after an owner/kernel restart.
use super::permission_content::PreparedPermission;
use super::tool_content::ToolIntent;
use super::*;

pub(super) const HARNESS_PERMISSION: &str = "harness.permission";

impl Catalog {
    /// Synchronous fixture convenience; production uses capture/prepare, unlocked I/O, then commit.
    pub fn open_permission(
        &mut self,
        operation_id: &str,
        permission_id: &str,
        call: Value,
        scope: Value,
    ) -> Result<Operation> {
        let _synchronous = self.content.begin_synchronous()?;
        let prepared = self.prepare_permission(call, scope).load()?;
        self.open_permission_prepared(operation_id, permission_id, prepared)
    }
    pub fn open_permission_prepared(
        &mut self,
        operation_id: &str,
        permission_id: &str,
        prepared: PreparedPermission,
    ) -> Result<Operation> {
        if permission_id.is_empty() {
            return Err(RuntimeError::Invalid("invalid permission identity".into()));
        }
        let tx = self.db.transaction()?;
        let mut op: Operation = record(&tx, "operations", operation_id)?;
        let run: Run = record(&tx, "runs", &op.run_id)?;
        let tool = ToolIntent::from_operation(&op)?;
        let call = &prepared.identity;
        if tool.origin() != &call.origin
            || call.run_id != op.run_id
            || call.operation_id != op.id
            || call.call_id != tool.call().call_id
            || call.name != tool.call().name
            || call.schema_version != tool.call().schema_version
            || prepared.arguments_ref != tool.call().arguments_ref
            || call.origin.operation_id(&call.call_id) != op.id
            || op.phase != OperationPhase::Accepted
            || op.effect != Effect::None
            || op.cancel_requested
            || run.cancel_requested
            || run.state.terminal()
            || op.epoch != run.epoch
        {
            return Err(RuntimeError::Conflict(
                "permission action is no longer admitted".into(),
            ));
        }
        let active: Option<String> = tx.query_row(
            "SELECT active_run FROM branches WHERE id=?1",
            [&run.branch_id],
            |r| r.get(0),
        )?;
        if active.as_deref() != Some(&run.id) {
            return Err(RuntimeError::Conflict(
                "permission branch owner changed".into(),
            ));
        }
        let launch: launch_content::LaunchMetadata = record(&tx, "run_launches", &run.id)?;
        attach_permission(&tx, &mut op, &run, permission_id, prepared.call_ref, prepared.scope_ref,
            serde_json::to_value(launch.selection.credential_scope)?)?;
        tx.commit()?;
        Ok(op)
    }

    pub fn open_harness_permission(&mut self, run_id: &str, epoch: u64, operation_id: &str, permission_id: &str, call: Value, scope: Value) -> Result<()> {
        let options = scope["options"].as_array().filter(|options| !options.is_empty())
            .ok_or_else(|| RuntimeError::Invalid("The harness approval requires its native options".into()))?;
        let mut ids = std::collections::BTreeSet::new();
        for option in options {
            let id = option["id"].as_str().filter(|id| !id.is_empty());
            if !id.is_some_and(|id| ids.insert(id)) || !matches!(option["decision"].as_str(), Some("allow_once" | "allow_always" | "deny" | "select")) {
                return Err(RuntimeError::Invalid("The harness supplied an invalid approval option".into()));
            }
        }
        let _publication = self.content.begin_synchronous()?;
        let call_ref = self.content.save(&call)?;
        let scope_ref = self.content.save(&scope)?;
        let tx = self.db.transaction()?;
        let run: Run = record(&tx, "runs", run_id)?;
        fence(&run, epoch)?;
        super::harness_threads::require_dispatched(&tx, &run)?;
        let mut op = Operation {
            id: operation_id.into(), run_id: run_id.into(), epoch, revision: 0, phase: OperationPhase::Accepted,
            outcome: None, effect: Effect::None, cancel_requested: false, lifetime: Lifetime::Call,
            handed_off: false, executor: Some(HARNESS_PERMISSION.into()), execution_owner: None,
            waiting_on: None, intent: json!({"options":options}), result: None, host_job: None, resource_source: None,
            mcp_resource_subscription: None, managed_process: None, external_receipt: None, call_completion: None,
        };
        tx.execute("INSERT INTO operations(id,run_id,body) VALUES(?1,?2,?3)", params![operation_id, run_id, encode(&op)?])?;
        attach_permission(&tx, &mut op, &run, permission_id, call_ref, scope_ref, Value::Null)?;
        tx.commit()?;
        Ok(())
    }

    pub fn settle_harness_permission(&mut self, run_id: &str, epoch: u64, operation_id: &str, permission_id: &str) -> Result<Option<String>> {
        let tx = self.db.transaction()?;
        let run: Run = record(&tx, "runs", run_id)?;
        fence(&run, epoch)?;
        let mut op: Operation = record(&tx, "operations", operation_id)?;
        if op.run_id != run_id || op.epoch != epoch || op.executor.as_deref() != Some(HARNESS_PERMISSION) {
            return Err(RuntimeError::Conflict("The approval belongs to a different harness invocation".into()));
        }
        let mut permission = permission_record(&op, permission_id)?;
        if op.phase == OperationPhase::Terminal {
            return Ok(None);
        }
        let selected = if let Some(option) = permission["option_id"].as_str() {
            match validate_live_permission(&tx, &op, &run, &permission) {
                Ok(()) => Some(option.to_owned()),
                Err(RuntimeError::Conflict(_)) => None,
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        if let Some(wait_id) = op.waiting_on.take() {
            let mut wait: Wait = record(&tx, "waits", &wait_id)?;
            if wait.trigger_cursor.is_none() {
                wait.cancelled = true;
                put(&tx, "waits", &wait_id, &wait)?;
            }
        }
        let allowed = selected.is_some() && permission["decision"] != "deny";
        permission["consumed"] = json!(selected.is_some());
        op.result = Some(OperationResultMetadata::Control { value: json!({"permission":permission}) });
        op.phase = OperationPhase::Terminal;
        op.outcome = Some(if allowed { Outcome::Succeeded } else { Outcome::Cancelled });
        op.revision += 1;
        put(&tx, "operations", operation_id, &op)?;
        event(&tx, operation_id, op.revision, "permission.consumed", json!({"permission_id":permission_id}))?;
        tx.commit()?;
        Ok(selected)
    }
}

fn attach_permission(tx: &Transaction<'_>, op: &mut Operation, run: &Run, permission_id: &str,
    call_ref: Value, scope_ref: Value, actor: Value) -> Result<()> {
        let wait_id = format!("permission:{permission_id}");
        let cursor = tx.query_row("SELECT coalesce(max(cursor),0) FROM events", [], |r| {
            read_number(r, 0)
        })?;
        let wait = Wait {
            id: wait_id.clone(),
            run_id: run.id.clone(),
            subject: op.id.clone(),
            kind: "permission.decided".into(),
            after_cursor: cursor,
            deadline_at_ms: None,
            trigger_cursor: None,
            cancelled: false,
        };
        tx.execute(
            "INSERT INTO waits(id,run_id,body) VALUES(?1,?2,?3)",
            params![wait.id, wait.run_id, encode(&wait)?],
        )?;
        op.phase = OperationPhase::Waiting;
        op.waiting_on = Some(wait_id);
        op.result = Some(OperationResultMetadata::Control {
            value: json!({"permission":{"id":permission_id,"call_ref":call_ref,"scope_ref":scope_ref,"actor":actor,"epoch":run.epoch,"decision":null,"consumed":false}}),
        });
        op.revision += 1;
        put(tx, "operations", &op.id, op)?;
        event(
            tx,
            &op.id,
            op.revision,
            "permission.opened",
            serde_json::to_value(&*op)?,
        )?;
        Ok(())
    }

impl Catalog {
    pub fn decide_permission(
        &mut self,
        operation_id: &str,
        permission_id: &str,
        decision: &str,
    ) -> Result<Operation> {
        self.decide_permission_with_rule(operation_id, permission_id, decision, None)
    }
    pub fn decide_permission_with_rule(
        &mut self,
        operation_id: &str,
        permission_id: &str,
        decision: &str,
        persisted_rule: Option<Value>,
    ) -> Result<Operation> {
        self.decide_permission_option(operation_id, permission_id, decision, persisted_rule, None)
    }

    pub fn decide_permission_option(
        &mut self, operation_id: &str, permission_id: &str, decision: &str,
        persisted_rule: Option<Value>, option_id: Option<&str>,
    ) -> Result<Operation> {
        let tx = self.db.transaction()?;
        let mut op: Operation = record(&tx, "operations", operation_id)?;
        if op.executor.as_deref() == Some(HARNESS_PERMISSION) {
            let offered = op.intent["options"].as_array().is_some_and(|options| options.iter().any(|option|
                option["id"].as_str() == option_id && option["decision"] == decision));
            if option_id.is_none() || !offered || persisted_rule.is_some() {
                return Err(RuntimeError::Invalid("Choose an option offered by the original harness approval".into()));
            }
        } else if option_id.is_some() || !matches!(decision, "allow_once" | "deny") {
            return Err(RuntimeError::Invalid("invalid permission decision".into()));
        }
        let run: Run = record(&tx, "runs", &op.run_id)?;
        let mut permission = permission_record(&op, permission_id)?;
        validate_live_permission(&tx, &op, &run, &permission)?;
        if !permission["decision"].is_null() {
            if permission["decision"] == decision && permission.get("persisted_rule") == persisted_rule.as_ref()
                && permission["option_id"].as_str() == option_id {
                return Ok(op);
            }
            return Err(RuntimeError::Conflict("permission already decided".into()));
        }
        permission["decision"] = json!(decision);
        if let Some(option_id) = option_id { permission["option_id"] = json!(option_id); }
        if let Some(rule) = persisted_rule { permission["persisted_rule"] = rule; }
        op.result = Some(OperationResultMetadata::Control {
            value: json!({"permission":permission}),
        });
        op.revision += 1;
        put(&tx, "operations", &op.id, &op)?;
        let cursor = event(
            &tx,
            &op.id,
            op.revision,
            "permission.decided",
            json!({"permission_id":permission_id,"decision":decision,"persisted_rule":permission.get("persisted_rule")}),
        )?;
        let mut wait: Wait = record(&tx, "waits", op.waiting_on.as_deref().unwrap())?;
        wait.trigger_cursor = Some(cursor);
        put(&tx, "waits", &wait.id, &wait)?;
        tx.commit()?;
        Ok(op)
    }

    /// Only the live authorizing Host consumes the exact decision. There is no session grant.
    /// Synchronous fixture convenience; production uses capture/prepare, unlocked I/O, then commit.
    pub fn consume_permission(
        &mut self,
        operation_id: &str,
        permission_id: &str,
        call: Value,
        scope: Value,
    ) -> Result<Operation> {
        let _synchronous = self.content.begin_synchronous()?;
        let prepared = self.prepare_permission(call, scope).load()?;
        self.consume_permission_prepared(operation_id, permission_id, prepared)
    }
    pub fn consume_permission_prepared(
        &mut self,
        operation_id: &str,
        permission_id: &str,
        prepared: PreparedPermission,
    ) -> Result<Operation> {
        let tx = self.db.transaction()?;
        let mut op: Operation = record(&tx, "operations", operation_id)?;
        let run: Run = record(&tx, "runs", &op.run_id)?;
        let mut permission = permission_record(&op, permission_id)?;
        validate_live_permission(&tx, &op, &run, &permission)?;
        if permission["call_ref"] != prepared.call_ref
            || permission["scope_ref"] != prepared.scope_ref
            || permission["decision"] != "allow_once"
        {
            return Err(RuntimeError::Conflict(
                "permission does not authorize this action".into(),
            ));
        }
        permission["consumed"] = json!(true);
        op.result = Some(OperationResultMetadata::Control {
            value: json!({"permission":permission}),
        });
        op.phase = OperationPhase::Accepted;
        op.waiting_on = None;
        op.revision += 1;
        put(&tx, "operations", &op.id, &op)?;
        event(
            &tx,
            &op.id,
            op.revision,
            "permission.consumed",
            json!({"permission_id":permission_id}),
        )?;
        tx.commit()?;
        Ok(op)
    }
}
fn permission_record(op: &Operation, id: &str) -> Result<Value> {
    let value = op
        .result
        .as_ref()
        .map(OperationResultMetadata::control)
        .transpose()?
        .and_then(|v| v.get("permission"))
        .cloned()
        .ok_or_else(|| RuntimeError::Conflict("permission unavailable".into()))?;
    if value["id"] != id {
        return Err(RuntimeError::Conflict("permission identity changed".into()));
    }
    Ok(value)
}
fn validate_live_permission(
    tx: &Connection,
    op: &Operation,
    run: &Run,
    permission: &Value,
) -> Result<()> {
    let actor = if op.executor.as_deref() == Some(HARNESS_PERMISSION) {
        if super::harness_threads::binding(tx, &run.thread_id)?.is_none() {
            return Err(RuntimeError::Conflict("The harness permission has lost its Thread".into()));
        }
        Value::Null
    } else {
        let launch: launch_content::LaunchMetadata = record(tx, "run_launches", &run.id)?;
        serde_json::to_value(launch.selection.credential_scope)?
    };
    let active: Option<String> = tx.query_row(
        "SELECT active_run FROM branches WHERE id=?1",
        [&run.branch_id],
        |r| r.get(0),
    )?;
    let wait: Wait = record(
        tx,
        "waits",
        op.waiting_on
            .as_deref()
            .ok_or_else(|| RuntimeError::Conflict("permission not waiting".into()))?,
    )?;
    if active.as_deref() != Some(&run.id)
        || op.phase != OperationPhase::Waiting
        || op.effect != Effect::None
        || op.cancel_requested
        || run.cancel_requested
        || run.state.terminal()
        || op.epoch != run.epoch
        || permission["epoch"] != run.epoch
        || permission["consumed"] != false
        || wait.cancelled
        || permission["actor"] != actor
    {
        return Err(RuntimeError::Conflict(
            "permission expired or cancelled".into(),
        ));
    }
    Ok(())
}

/// Metadata-only projection of the same one-action owner checked by decide/consume.
/// This is evidence for navigation, never a permission grant.
pub(super) fn attention(db: &Connection, op: &Operation, run: &Run, epoch: u64) -> Result<Option<String>> {
    if op.run_id != run.id || run.epoch != epoch || op.epoch != epoch
        || op.phase != OperationPhase::Waiting || op.effect != Effect::None
        || op.cancel_requested || run.cancel_requested || run.state.terminal() {
        return Ok(None);
    }
    let Some(OperationResultMetadata::Control { value }) = &op.result else { return Ok(None); };
    let Some(permission) = value.get("permission") else { return Ok(None); };
    let Some(id) = permission.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()) else { return Ok(None); };
    if permission.get("decision") != Some(&Value::Null)
        || permission.get("consumed") != Some(&Value::Bool(false))
        || permission.get("epoch").and_then(Value::as_u64) != Some(epoch) { return Ok(None); }
    let active: Option<String> = db.query_row("SELECT active_run FROM branches WHERE id=?1", [&run.branch_id], |r| r.get(0))?;
    if active.as_deref() != Some(&run.id) { return Ok(None); }
    match validate_live_permission(db, op, run, permission) {
        Ok(()) => Ok(Some(id.to_owned())),
        Err(RuntimeError::Conflict(_)) => Ok(None),
        Err(error) => Err(error),
    }
}
