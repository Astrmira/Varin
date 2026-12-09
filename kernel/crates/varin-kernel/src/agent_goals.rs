//! Goal commands and the ordinary original-call report endpoint share Catalog authority.
use crate::agent_runtime::domain;
use crate::error::KernelError;
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use varin_runtime::catalog::goals::*;
use varin_runtime::execution::*;
use varin_runtime::{Catalog, Lifetime};

pub(crate) fn execute_rpc(
    catalog: Arc<Mutex<Catalog>>,
    method: &str,
    params: Value,
    cancelled: Arc<AtomicBool>,
) -> Result<Value, KernelError> {
    let check = || {
        if cancelled.load(Ordering::Acquire) {
            Err(KernelError::Cancelled)
        } else {
            Ok(())
        }
    };
    check()?;
    let preparation = if method == "runtime.goal.start" {
        let p: crate::protocol_generated::GoalStartParams = serde_json::from_value(params)?;
        catalog
            .lock()
            .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
            .prepare_goal_start(
                &p.key,
                &p.run_id,
                GoalScope {
                    thread_id: p.thread_id,
                    branch_id: p.branch_id,
                },
                p.objective,
                p.budget.0,
            )
            .map_err(domain)?
    } else {
        let p: crate::protocol_generated::GoalUpdateParams = serde_json::from_value(params)?;
        catalog
            .lock()
            .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
            .prepare_goal_update(
                &p.goal_id,
                p.expected_revision.try_into().map_err(|_| {
                    KernelError::Protocol("Goal revision must be nonnegative".into())
                })?,
                GoalScope {
                    thread_id: p.thread_id,
                    branch_id: p.branch_id,
                },
                p.objective,
                p.budget.0,
            )
            .map_err(domain)?
    };
    let prepared = preparation.load().map_err(domain)?;
    check()?;
    let receipt = catalog
        .lock()
        .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
        .admit_goal_mutation(prepared)
        .map_err(domain)?;
    Ok(serde_json::to_value(receipt)?)
}
pub(crate) fn schema() -> ToolSchema {
    ToolSchema{requirements: None,name:REPORT_TOOL.into(),version:"1".into(),description:"Report the explicitly established continuing Goal as complete or blocked. An ordinary final answer only finishes one Run. Give the real reason. A blocked report may name waitOperationId from this Run's original process_spawn Job; continuation then waits for its real stop. This does not grant new permissions or control a parent Goal from a child task.".into(),output_schema:None,metadata:None,
        schema:json!({"type":"object","properties":{"state":{"type":"string","enum":["complete","blocked"]},"reason":{"type":"string","minLength":1},"waitOperationId":{"type":"string","minLength":1}},"required":["state","reason"],"additionalProperties":false})}
}
fn error(e: impl ToString) -> ExecutionError {
    ExecutionError::new("goal_report", e.to_string())
}
fn contract() -> ToolContract {
    ToolContract {
        name: REPORT_TOOL.into(),
        schema_version: "1".into(),
        read_only: false,
        completion: CompletionKind::Result,
        lifetime: Lifetime::Run,
        resources: Vec::new(),
    }
}
struct GoalReports {
    catalog: Arc<Mutex<Catalog>>,
}
impl ToolExecutor for GoalReports {
    fn plan(
        &self,
        call: &ToolCall,
        request: &FrozenToolContext,
        cancel: &CancellationToken,
    ) -> Result<ToolPreparation, ExecutionError> {
        self.prepare(call, request, cancel)
            .map(ToolPreparation::Ready)
    }
    fn prepare(
        &self,
        call: &ToolCall,
        request: &FrozenToolContext,
        _cancel: &CancellationToken,
    ) -> Result<ToolContract, ExecutionError> {
        if call.name != REPORT_TOOL
            || call.schema_version != "1"
            || !request.selects(&schema())
        {
            return Err(error("Goal report schema is not bound"));
        }
        let input: GoalReportInput =
            serde_json::from_value(call.arguments.clone()).map_err(error)?;
        if input.reason.trim().is_empty()
            || (input.state == GoalReportState::Complete && input.wait_operation_id.is_some())
        {
            return Err(error(
                "Goal report requires a reason and only blocked work can have a dependency",
            ));
        }
        Ok(contract())
    }
    fn authorize(
        &self,
        c: &ToolExecutionContext,
        _call: &ToolCall,
        _contract: &ToolContract,
        cancel: &CancellationToken,
    ) -> Result<(), ExecutionError> {
        if cancel.is_cancelled() {
            return Err(error("Goal report cancelled"));
        }
        self.catalog
            .lock()
            .map_err(error)?
            .prepare_goal_report(c)
            .map_err(error)?;
        Ok(())
    }
    fn execute(
        &self,
        c: &ToolExecutionContext,
        _call: &ToolCall,
        _contract: &ToolContract,
        cancel: &CancellationToken,
    ) -> ToolCompletion {
        let result = (|| {
            let preparation = {
                self.catalog
                    .lock()
                    .map_err(error)?
                    .prepare_goal_report(c)
                    .map_err(error)?
            };
            let prepared = preparation.load().map_err(error)?;
            if cancel.is_cancelled() {
                return Err(error("Goal report cancelled"));
            }
            self.catalog
                .lock()
                .map_err(error)?
                .admit_goal_report(prepared)
                .map_err(error)
        })();
        result.unwrap_or_else(|e| ToolCompletion::not_dispatched(e))
    }
}
pub(crate) fn declaration(
    catalog: Arc<Mutex<Catalog>>,
) -> varin_runtime::composition::tools::ToolDeclaration {
    varin_runtime::composition::tools::ToolDeclaration::new(
        schema(),
        Arc::new(GoalReports { catalog }),
    )
}
