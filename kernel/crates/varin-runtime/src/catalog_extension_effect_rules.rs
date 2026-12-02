//! An authenticated thread rule contributes one original Host Job at Run completion.
use super::host_jobs::{DeferredExtensionEffect, HostJobBinding, HostJobLink, HostJobSubject};
use super::*;
use serde::Deserialize;

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch("CREATE TABLE extension_effect_rules (
        id TEXT PRIMARY KEY, branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE, body TEXT NOT NULL
    );
    CREATE INDEX extension_effect_rules_branch ON extension_effect_rules(branch_id);")?;
    Ok(())
}

pub(super) fn check_format(db: &Connection) -> Result<()> {
    db.prepare("SELECT id,branch_id,body FROM extension_effect_rules INDEXED BY extension_effect_rules_branch WHERE branch_id=?1")?;
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeferredEffectRuleRevision {
    pub id: String,
    pub revision: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeferredEffectRuleState {
    pub id: String,
    pub revision: u64,
    pub enabled: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    #[serde(flatten)]
    state: DeferredEffectRuleState,
    thread_id: String,
    principal_id: Option<String>,
    source_run_id: String,
    subject: HostJobSubject,
    executor: String,
    request_ref: Value,
    acceptance_ref: Value,
    reconciles: bool,
}

impl Catalog {
    pub(super) fn extension_effect_operations(&self, branch: &str, latest_run: Option<&str>) -> Result<Vec<Operation>> {
        let mut stmt = self.db.prepare_cached("SELECT operations.body FROM extension_effect_rules rule
            JOIN operations ON operations.id=rule.id WHERE rule.branch_id=?1
            UNION ALL SELECT operations.body FROM operations WHERE operations.run_id=?2
            AND json_extract(operations.body,'$.host_job.binding.domain')='extension.effect'")?;
        let rows = stmt.query_map(params![branch, latest_run], |row| row.get::<_, String>(0))?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }

    pub fn deferred_effect_rule(&self, id: &str) -> Result<Option<DeferredEffectRuleState>> {
        Ok(optional_record::<Rule>(&self.db, "extension_effect_rules", id)?.map(|rule| rule.state))
    }

    pub fn set_deferred_effect_rule(
        &mut self,
        operation_id: &str,
        expected_revision: Option<u64>,
        enabled: bool,
        acceptance: result_content::PreparedOperationResult,
    ) -> Result<DeferredEffectRuleState> {
        let tx = self.db.transaction()?;
        let operation = record(&tx, "operations", operation_id)?;
        let state = set_rule_in(&tx, &operation, expected_revision, enabled, &acceptance)?;
        tx.commit()?;
        Ok(state)
    }

    pub fn retry_deferred_extension_effect(
        &mut self, operation_id: &str, acceptance: result_content::PreparedOperationResult,
    ) -> Result<String> {
        let tx = self.db.transaction()?;
        let original: Operation = record(&tx, "operations", operation_id)?;
        let link = original.host_job.as_ref().ok_or_else(|| RuntimeError::Conflict("Select an extension effect".into()))?;
        let plan = link.deferred_effect.as_ref().ok_or_else(|| RuntimeError::Conflict("Select an extension effect".into()))?;
        if original.phase != OperationPhase::Terminal || !original.external_receipt.as_ref().is_some_and(|receipt|
            receipt.executor_stopped && receipt.outcome == Outcome::Failed && receipt.effect == Effect::None)
        {
            return Err(RuntimeError::Conflict("Only an action that failed without an effect can be retried".into()));
        }
        let run: Run = record(&tx, "runs", &original.run_id)?;
        if run.state != RunState::Completed || run.cancel_requested {
            return Err(RuntimeError::Conflict("The source Run did not complete successfully".into()));
        }
        let id = derived_id(&json!(["retry", operation_id]))?;
        let operation = new_effect_job(&run, id.clone(), link.binding.subject.clone(),
            original.executor.ok_or_else(|| RuntimeError::Invalid("Original tool name missing".into()))?,
            acceptance.reference, DeferredExtensionEffect {
                request_ref: plan.request_ref.clone(), claimed: false, rule: None, reconciles: plan.reconciles,
                original_operation_id: Some(plan.original_operation_id.clone()
                    .or_else(|| plan.rule.as_ref().map(|rule| rule.id.clone())).unwrap_or_else(|| operation_id.into())),
            }, json!({"kind":"extension_effect_retry","previousOperationId":operation_id}));
        insert_effect_job(&tx, &operation)?;
        tx.commit()?;
        Ok(id)
    }
}

pub(super) fn set_rule_in(
    tx: &Transaction<'_>, operation: &Operation, expected_revision: Option<u64>, enabled: bool,
    acceptance: &result_content::PreparedOperationResult,
) -> Result<DeferredEffectRuleState> {
    let operation_id = &operation.id;
    let source: Run = record(tx, "runs", &operation.run_id)?;
    let link = operation.host_job.as_ref().filter(|link| {
        operation.intent["kind"] == "tool" && link.acceptance_ref.is_some()
            && matches!(link.binding.subject, HostJobSubject::ExtensionEffect { .. })
    }).ok_or_else(|| RuntimeError::Conflict("Select an approved original extension Job".into()))?;
    let plan = link.deferred_effect.as_ref().ok_or_else(||
        RuntimeError::Conflict("The approved extension Job has no request".into()))?;
    let mut rule = match optional_record::<Rule>(tx, "extension_effect_rules", operation_id)? {
        Some(rule) if Some(rule.state.revision) == expected_revision => rule,
        None if expected_revision.is_none() && enabled => Rule {
            state: DeferredEffectRuleState { id: operation_id.into(), revision: 0, enabled: false },
            thread_id: source.thread_id.clone(),
            principal_id: source.principal_id,
            source_run_id: source.id,
            subject: link.binding.subject.clone(),
            executor: operation.executor.clone().ok_or_else(|| RuntimeError::Invalid("Original tool name missing".into()))?,
            request_ref: plan.request_ref.clone(),
            acceptance_ref: acceptance.reference.clone(),
            reconciles: plan.reconciles,
        },
        _ => return Err(RuntimeError::Conflict("Extension effect rule changed; refresh it".into())),
    };
    if enabled == rule.state.enabled {
        return Ok(rule.state);
    }
    rule.state.enabled = enabled;
    rule.state.revision += 1;
    tx.execute(
        "INSERT INTO extension_effect_rules(id,branch_id,body) VALUES(?1,?2,?3)
         ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        params![operation_id, source.branch_id, encode(&rule)?],
    )?;
    event(tx, operation_id, rule.state.revision, "extension_effect.rule_changed", json!(&rule.state))?;
    Ok(rule.state)
}

pub(super) fn permits_claim(tx: &Transaction<'_>, effect: &DeferredExtensionEffect) -> Result<bool> {
    let Some(original) = &effect.rule else { return Ok(true) };
    Ok(optional_record::<Rule>(tx, "extension_effect_rules", &original.id)?
        .is_some_and(|rule| rule.state.enabled && rule.state.revision == original.revision))
}

pub(super) fn accept_for_run(tx: &Transaction<'_>, run: &Run) -> Result<()> {
    if run.state != RunState::Completed || run.cancel_requested {
        return Ok(());
    }
    let mut select = tx.prepare_cached("SELECT body FROM extension_effect_rules
        WHERE branch_id=?1 AND json_extract(body,'$.enabled')=1 ORDER BY rowid")?;
    let rows = select.query_map([&run.branch_id], |row| row.get::<_, String>(0))?;
    for row in rows {
        let rule: Rule = serde_json::from_str(&row?)?;
        if rule.thread_id != run.thread_id || rule.principal_id != run.principal_id || rule.source_run_id == run.id {
            continue;
        }
        let already_approved: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE run_id=?1
            AND json_extract(body,'$.intent.kind')='tool'
            AND json_extract(body,'$.host_job.deferredEffect.requestRef.content_object')=?2)",
            params![run.id, rule.request_ref["content_object"].as_str()], |row| row.get(0))?;
        if already_approved {
            continue;
        }
        let id = derived_id(&json!([rule.state.id, run.id]))?;
        let op = new_effect_job(run, id, rule.subject, rule.executor, rule.acceptance_ref, DeferredExtensionEffect {
            request_ref: rule.request_ref, claimed: false, reconciles: rule.reconciles, original_operation_id: None,
            rule: Some(DeferredEffectRuleRevision { id: rule.state.id, revision: rule.state.revision }),
        }, json!({"kind":"extension_effect_rule"}));
        insert_effect_job(tx, &op)?;
    }
    Ok(())
}

fn derived_id(key: &Value) -> Result<String> {
    let reference = crate::content::ContentStore::reference(key)?;
    Ok(format!("extension-effect:{}", reference["content_object"].as_str()
        .ok_or_else(|| RuntimeError::Invalid("Deferred effect Operation identity missing".into()))?))
}

fn new_effect_job(run: &Run, id: String, subject: HostJobSubject, executor: String,
    acceptance_ref: Value, plan: DeferredExtensionEffect, intent: Value) -> Operation
{
    let owner = ExecutorOwner::External { identity: "extension.effect".into(), epoch: id.clone() };
    let binding = HostJobBinding {
        operation_id: id.clone(), execution_owner: owner.clone(), domain: "extension.effect".into(), domain_version: 1, subject,
    };
    Operation {
        id, run_id: run.id.clone(), epoch: run.epoch, revision: 1,
        phase: OperationPhase::Running, outcome: None, effect: Effect::Confirmed,
        cancel_requested: false, lifetime: Lifetime::Thread, handed_off: true,
        executor: Some(executor), execution_owner: Some(owner), intent,
        result: Some(OperationResultMetadata::Content { reference: acceptance_ref.clone() }),
        host_job: Some(HostJobLink {
            binding, acceptance_ref: Some(acceptance_ref), mcp_holder_released: true,
            mcp_task: None, code_exchange: None, deferred_effect: Some(plan),
        }),
        resource_source: None, managed_process: None, mcp_resource_subscription: None,
        external_receipt: None, call_completion: None, waiting_on: None,
    }
}

fn insert_effect_job(tx: &Transaction<'_>, op: &Operation) -> Result<()> {
    let inserted = tx.execute("INSERT INTO operations(id,run_id,body) VALUES(?1,?2,?3) ON CONFLICT(id) DO NOTHING",
        params![op.id, op.run_id, encode(op)?])?;
    if inserted > 0 {
        event(tx, &op.id, op.revision, "host_job.accepted", serde_json::to_value(op)?)?;
    }
    Ok(())
}
