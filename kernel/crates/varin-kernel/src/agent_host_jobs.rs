//! Private Host domain commands. Body writes run on this worker, outside Catalog.
use super::*;
use varin_runtime::catalog::host_jobs::HostJobPending;
use varin_runtime::{ExecutorOwner, ExternalReceipt};
pub(super) fn execute(
    runtime: Arc<RunSupervisor>,
    method: &str,
    params: Value,
    cancelled: &AtomicBool,
) -> Result<Value, KernelError> {
    if cancelled.load(Ordering::Acquire) {
        return Err(KernelError::Cancelled);
    }
    let owner = runtime.catalog();
    match method {
        "runtime.host_job.deferred.accept" => {
            let p: HostJobDeferredAcceptParams = serde_json::from_value(params)?;
            let (acceptance, request, save_rule) = {
                let db = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
                let rule = p.rule.as_ref().map(|_| {
                    let op = db.operation(&p.binding.operation_id).map_err(domain)?;
                    let executor = op.executor.ok_or_else(|| KernelError::Protocol("Rule tool executor missing".into()))?;
                    Ok::<_, KernelError>((executor, db.prepare_result_content(), db.prepare_result_content()))
                }).transpose()?;
                (db.prepare_result_content(), db.prepare_result_content(), rule)
            };
            let data = match p.rule {
                Some(delivery) => json!({"status":"rule_saved", "operationId":p.binding.operation_id, "delivery":delivery}),
                None => json!({"status":"queued", "operationId":p.binding.operation_id}),
            };
            let parts: Vec<_> = p.attachments.unwrap_or_default().into_iter()
                .map(|attachment| varin_runtime::output::OutputPart::Attachment { attachment }).collect();
            let rule = save_rule.map(|(executor, queue, receipt)| {
                let ExecutorOwner::External { epoch, .. } = &p.binding.execution_owner else {
                    return Err(KernelError::Authorization("Original external owner required".into()));
                };
                let queued = queue.write_output(&varin_runtime::output::OutputBody {
                    data: json!({"status":"queued"}), model_data: None, parts: parts.clone(),
                }).map_err(domain)?;
                let receipt = receipt.write_external_receipt(ExternalReceipt {
                    executor, identity: p.binding.operation_id.clone(), epoch: epoch.clone(),
                    outcome: varin_runtime::Outcome::Succeeded, effect: varin_runtime::Effect::Confirmed,
                    result: data.clone().into(),
                }).map_err(domain)?;
                Ok((queued, receipt))
            }).transpose()?;
            let acceptance = acceptance.write_output(&varin_runtime::output::OutputBody { data, model_data: None, parts }).map_err(domain)?;
            let request = request.write_result(&p.request).map_err(domain)?;
            if cancelled.load(Ordering::Acquire) { return Err(KernelError::Cancelled); }
            let mut db = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let reconciles = p.reconciles.unwrap_or(false);
            let op = match rule {
                Some((queued, receipt)) => db.accept_deferred_extension_rule(p.binding, acceptance, request, reconciles, queued, receipt),
                None => db.accept_deferred_extension_effect(p.binding, acceptance, request, reconciles),
            }.map_err(domain)?;
            Ok(serde_json::to_value(HostJobPending::from_operation(op).map_err(domain)?)?)
        }
        "runtime.host_job.deferred.rule.inspect" => {
            let p: HostJobDeferredRuleInspectParams = serde_json::from_value(params)?;
            let rule = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .deferred_effect_rule(&p.operation_id).map_err(domain)?;
            Ok(json!(rule))
        }
        "runtime.host_job.deferred.retry" => {
            let p: HostJobDeferredRuleInspectParams = serde_json::from_value(params)?;
            let content = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?.prepare_result_content();
            let acceptance = content.write_result(&json!({"status":"queued"})).map_err(domain)?;
            if cancelled.load(Ordering::Acquire) { return Err(KernelError::Cancelled); }
            let operation_id = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .retry_deferred_extension_effect(&p.operation_id, acceptance).map_err(domain)?;
            Ok(json!({"operationId":operation_id}))
        }
        "runtime.host_job.deferred.rule.set" => {
            let p: HostJobDeferredRuleSetParams = serde_json::from_value(params)?;
            let content = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?.prepare_result_content();
            let acceptance = content.write_result(&json!({"status":"queued"})).map_err(domain)?;
            if cancelled.load(Ordering::Acquire) { return Err(KernelError::Cancelled); }
            let rule = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .set_deferred_effect_rule(&p.operation_id, p.expected_revision.map(u64::try_from).transpose()
                    .map_err(|_| KernelError::Protocol("invalid effect rule revision".into()))?, p.enabled, acceptance).map_err(domain)?;
            Ok(json!(rule))
        }
        "runtime.host_job.deferred.pending" => {
            let _: KernelEmptyParams = serde_json::from_value(params)?;
            let pending = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .pending_deferred_extension_effects().map_err(domain)?;
            let rows = pending.into_iter().map(|(operation, cancelled)| {
                HostJobPending::from_operation(operation).map(|job| json!({ "job": job, "cancelled": cancelled }))
            }).collect::<std::result::Result<Vec<_>, _>>().map_err(domain)?;
            Ok(json!(rows))
        }
        "runtime.host_job.deferred.artifacts.freeze" => {
            let p: DeferredArtifactFreezeParams = serde_json::from_value(params)?;
            let db = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let frozen = p.selections.iter().map(|item| db.model_history_read_target(
                varin_runtime::catalog::family::READ_TOOL, item)).collect::<Result<Vec<_>, _>>().map_err(domain)?;
            Ok(json!(frozen))
        }
        "runtime.host_job.deferred.artifacts.restore" => {
            let p: DeferredArtifactRestoreParams = serde_json::from_value(params)?;
            let db = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let restored = p.selections.iter().map(|item| db.model_history_read_arguments(&p.run_id, item))
                .collect::<Result<Vec<_>, _>>().map_err(domain)?;
            Ok(json!(restored))
        }
        "runtime.host_job.deferred.request" => {
            let p: HostJobBeginParams = serde_json::from_value(params)?;
            let read = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .deferred_extension_effect_request(&p.binding).map_err(domain)?;
            Ok(serde_json::to_value(read.load().map_err(domain)?)?)
        }
        "runtime.host_job.deferred.claim" => {
            let p: HostJobBeginParams = serde_json::from_value(params)?;
            let claimed = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .claim_deferred_extension_effect(&p.binding).map_err(domain)?;
            Ok(json!(claimed))
        }
        "runtime.host_job.code_exchange.pending" => {
            let _: KernelEmptyParams = serde_json::from_value(params)?;
            let operations = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?.pending_code_exchanges().map_err(domain)?;
            let result = operations.into_iter().map(HostJobPending::from_operation).collect::<std::result::Result<Vec<_>, _>>().map_err(domain)?;
            Ok(serde_json::to_value(result)?)
        }
        "runtime.host_job.code_exchange.queue" => {
            let p: CodeExchangeQueueParams = serde_json::from_value(params)?;
            let preparation = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?.prepare_result_content();
            let prepared = preparation.write_result(&p.payload).map_err(domain)?;
            let mut db = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            db.begin_host_job(p.binding.clone()).map_err(domain)?;
            let op = db.queue_code_exchange(&p.binding, &p.thread_id, &p.branch_id, p.after_current, p.external_operation_id.as_deref(), prepared).map_err(domain)?;
            Ok(serde_json::to_value(op)?)
        }
        "runtime.host_job.code_exchange.request" => {
            let p: OperationParams = serde_json::from_value(params)?;
            let read = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?.code_exchange_request(&p.operation_id).map_err(domain)?;
            Ok(serde_json::to_value(read.load().map_err(domain)?)?)
        }
        "runtime.host_job.code_exchange.control" => {
            let p: CodeExchangeControlParams = serde_json::from_value(params)?;
            let op = owner.lock().map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .control_code_exchange(&p.thread_id, &p.branch_id, &p.operation_id,
                    p.expected_revision.try_into().map_err(|_| KernelError::Protocol("exchange revision".into()))?, &p.action).map_err(domain)?;
            Ok(serde_json::to_value(op)?)
        }
        "runtime.research.scopes" => {
            let p: ResearchScopeParams = serde_json::from_value(params)?;
            let result = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .research_scopes(
                    &p.thread_id,
                    &p.branch_id,
                    p.source_run_id.as_deref(),
                    p.operation_id.as_deref(),
                )
                .map_err(domain)?;
            Ok(serde_json::to_value(result)?)
        }
        "runtime.host_job.user" => {
            let p: HostJobUserParams = serde_json::from_value(params)?;
            let preparation = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .prepare_result_content();
            let body = preparation.write_data(&p.request).map_err(domain)?;
            if cancelled.load(Ordering::Acquire) {
                return Err(KernelError::Cancelled);
            }
            let mut db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let op = db
                .admit_user_host_job(
                    &p.thread_id,
                    &p.branch_id,
                    &p.source_run_id,
                    &p.key,
                    &p.domain,
                    p.domain_version
                        .try_into()
                        .map_err(|_| KernelError::Protocol("job domain version".into()))?,
                    &p.subject_id,
                    body,
                )
                .map_err(domain)?;
            Ok(serde_json::to_value(
                HostJobPending::from_operation(op).map_err(domain)?,
            )?)
        }
        "runtime.host_job.begin" => {
            let p: HostJobBeginParams = serde_json::from_value(params)?;
            let captured = if matches!(
                &p.binding.subject,
                varin_runtime::catalog::host_jobs::HostJobSubject::Mcp { .. }
                    | varin_runtime::catalog::host_jobs::HostJobSubject::EnvironmentForward { .. }
            ) {
                let db = owner
                    .lock()
                    .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
                let op = db.operation(&p.binding.operation_id).map_err(domain)?;
                let intent = varin_runtime::catalog::tool_content::ToolIntent::from_operation(&op)
                    .map_err(domain)?;
                let context = varin_runtime::execution::ToolExecutionContext {
                    run_id: op.run_id,
                    operation_id: op.id,
                    origin: intent.origin().clone(),
                };
                Some(
                    db.capture_tool_invocation(&context, &intent.call().call_id)
                        .map_err(domain)?,
                )
            } else {
                None
            };
            let forward = matches!(
                &p.binding.subject,
                varin_runtime::catalog::host_jobs::HostJobSubject::EnvironmentForward { .. }
            );
            let invocation = if forward {
                captured
                    .as_ref()
                    .map(|r| r.load())
                    .transpose()
                    .map_err(domain)?
            } else {
                None
            };
            let frozen = if forward {
                None
            } else {
                captured
                    .as_ref()
                    .map(|r| r.load_mcp())
                    .transpose()
                    .map_err(domain)?
            };
            let mut db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let op = if let Some(snapshot) = &invocation {
                db.begin_environment_forward_job(p.binding, snapshot)
            } else if let Some((snapshot, frozen)) = &frozen {
                db.begin_mcp_host_job(p.binding, snapshot, frozen)
            } else {
                db.begin_host_job(p.binding)
            }
            .map_err(domain)?;
            Ok(serde_json::to_value(
                HostJobPending::from_operation(op).map_err(domain)?,
            )?)
        }
        "runtime.host_job.acceptance" => {
            let p: OperationParams = serde_json::from_value(params)?;
            let read = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .capture_job_acceptance(&p.operation_id)
                .map_err(domain)?;
            Ok(serde_json::to_value(read.load().map_err(domain)?)?)
        }
        "runtime.host_job.accept" => {
            let p: HostJobAcceptParams = serde_json::from_value(params)?;
            let (preparation, source) = {
                let db = owner
                    .lock()
                    .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
                let operation = db.operation(&p.binding.operation_id).map_err(domain)?;
                (
                    db.prepare_result_content(),
                    output_source(&operation).map_err(domain)?,
                )
            };
            let output = p
                .content
                .map_media(|media| media.admit(source.clone()))
                .map_err(domain)?;
            let body = preparation.write_output(&output).map_err(domain)?;
            // A domain accepted work before this call. Caller cancellation cannot erase that receipt.
            let mut db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let op = db
                .accept_host_job_task(p.binding, body, p.task)
                .map_err(domain)?;
            Ok(serde_json::to_value(
                HostJobPending::from_operation(op).map_err(domain)?,
            )?)
        }
        "runtime.host_job.observe" => {
            let p: HostJobObserveParams = serde_json::from_value(params)?;
            let mut db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let op = db
                .wait_for_host_job_mode(
                    &p.operation_id,
                    &p.target_operation_id,
                    p.mode.unwrap_or(varin_runtime::HostJobWaitMode::Stopped),
                )
                .map_err(domain)?;
            let read = db.capture_operation_read(op);
            drop(db);
            Ok(serde_json::to_value(read.load().map_err(domain)?)?)
        }
        "runtime.host_job.task.update" => {
            let p: HostJobTaskUpdateParams = serde_json::from_value(params)?;
            let (preparation, final_preparation, operation) = {
                let db = owner
                    .lock()
                    .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
                (
                    db.prepare_result_content(),
                    db.prepare_result_content(),
                    db.operation(&p.binding.operation_id).map_err(domain)?,
                )
            };
            let body = preparation
                .write_output(&varin_runtime::output::OutputBody {
                    model_data: None,
                    data: p.content,
                    parts: vec![],
                })
                .map_err(domain)?;
            let result = p
                .result
                .map(|result| {
                    let ExecutorOwner::External { epoch, .. } = &p.binding.execution_owner else {
                        return Err(KernelError::Authorization(
                            "Task original external owner required".into(),
                        ));
                    };
                    let source = output_source(&operation).map_err(domain)?;
                    final_preparation
                        .write_external_receipt(ExternalReceipt {
                            executor: operation.executor.clone().ok_or_else(|| {
                                KernelError::Protocol("Task executor missing".into())
                            })?,
                            identity: operation.id.clone(),
                            epoch: epoch.clone(),
                            outcome: result.outcome,
                            effect: result.effect,
                            result: result
                                .content
                                .map_media(|media| media.admit(source.clone()))
                                .map_err(domain)?,
                        })
                        .map(|prepared| (result.kind, prepared))
                        .map_err(domain)
                })
                .transpose()?;
            let mut db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let op = db
                .update_mcp_task(
                    &p.binding,
                    p.expected_revision
                        .try_into()
                        .map_err(|_| KernelError::Protocol("task revision".into()))?,
                    p.task,
                    p.availability,
                    p.problem,
                    result,
                    body,
                )
                .map_err(domain)?;
            Ok(serde_json::to_value(
                HostJobPending::from_operation(op).map_err(domain)?,
            )?)
        }
        "runtime.host_job.task.finish" => {
            let p: HostJobBeginParams = serde_json::from_value(params)?;
            let mut db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let op = db.finish_mcp_task(&p.binding).map_err(domain)?;
            Ok(serde_json::to_value(
                HostJobPending::from_operation(op).map_err(domain)?,
            )?)
        }
        "runtime.host_job.task.holder_released" => {
            let p: HostJobBeginParams = serde_json::from_value(params)?;
            let op = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .acknowledge_mcp_holder_released(&p.binding)
                .map_err(domain)?;
            Ok(serde_json::to_value(
                HostJobPending::from_operation(op).map_err(domain)?,
            )?)
        }
        "runtime.host_job.task.context" => {
            let p: OperationParams = serde_json::from_value(params)?;
            let (read, thread_id) = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .capture_mcp_host_job_context(&p.operation_id)
                .map_err(domain)?;
            let (snapshot, binding) = read.load_mcp().map_err(domain)?;
            owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .validate_tool_invocation(&snapshot, false)
                .map_err(domain)?;
            Ok(
                serde_json::json!({"threadId":thread_id,"source":snapshot.frozen.source,"binding":binding}),
            )
        }
        "runtime.host_job.task.read" => {
            let p: HostJobAccessParams = serde_json::from_value(params)?;
            let read = {
                let db = owner
                    .lock()
                    .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
                let op = db
                    .access_host_job(
                        &p.run_id,
                        &p.target_operation_id,
                        p.control.unwrap_or(false),
                    )
                    .map_err(domain)?;
                db.capture_operation_read(op)
            };
            read.load_mcp_task().map_err(domain)
        }
        "runtime.host_job.access" => {
            let p: HostJobAccessParams = serde_json::from_value(params)?;
            let db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let op = db
                .access_host_job(
                    &p.run_id,
                    &p.target_operation_id,
                    p.control.unwrap_or(false),
                )
                .map_err(domain)?;
            let read = db.capture_operation_read(op);
            drop(db);
            Ok(serde_json::to_value(read.load().map_err(domain)?)?)
        }
        "runtime.host_job.sources" => {
            let p: RunParams = serde_json::from_value(params)?;
            let result = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
                .host_job_sources(&p.run_id)
                .map_err(domain)?;
            Ok(serde_json::to_value(result)?)
        }
        "runtime.host_job.pending" => {
            let _: KernelEmptyParams = serde_json::from_value(params)?;
            let db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let result = db
                .pending_host_jobs()
                .map_err(domain)?
                .into_iter()
                .map(HostJobPending::from_operation)
                .collect::<std::result::Result<Vec<_>, varin_runtime::catalog::RuntimeError>>()
                .map_err(domain)?;
            Ok(serde_json::to_value(result)?)
        }
        "runtime.host_job.terminal" => {
            let p: HostJobTerminalParams = serde_json::from_value(params)?;
            let (preparation, executor, source) = {
                let db = owner
                    .lock()
                    .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
                let operation = db.operation(&p.binding.operation_id).map_err(domain)?;
                let source = output_source(&operation).map_err(domain)?;
                (
                    db.prepare_result_content(),
                    operation
                        .executor
                        .ok_or_else(|| KernelError::Protocol("job executor missing".into()))?,
                    source,
                )
            };
            let ExecutorOwner::External { epoch, .. } = &p.binding.execution_owner else {
                return Err(KernelError::Authorization(
                    "external job owner required".into(),
                ));
            };
            let prepared = preparation
                .write_external_receipt(ExternalReceipt {
                    executor,
                    identity: p.binding.operation_id.clone(),
                    epoch: epoch.clone(),
                    outcome: p.outcome,
                    effect: p.effect,
                    result: p
                        .content
                        .map_media(|media| media.admit(source.clone()))
                        .map_err(domain)?,
                })
                .map_err(domain)?;
            let mut db = owner
                .lock()
                .map_err(|_| KernelError::Storage("catalog owner failed".into()))?;
            let op = db
                .record_host_job_terminal(&p.binding, prepared, p.executor_stopped)
                .map_err(domain)?;
            Ok(serde_json::to_value(
                HostJobPending::from_operation(op).map_err(domain)?,
            )?)
        }
        _ => Err(KernelError::Protocol("unknown Host job command".into())),
    }
}

fn output_source(
    operation: &varin_runtime::OperationMetadata,
) -> Result<varin_runtime::output::OutputSource, varin_runtime::catalog::RuntimeError> {
    Ok(if operation.intent["kind"] == "tool" {
        let intent = varin_runtime::catalog::tool_content::ToolIntent::from_operation(operation)?;
        varin_runtime::output::OutputSource::Tool {
            context: varin_runtime::execution::ToolExecutionContext {
                run_id: operation.run_id.clone(),
                origin: intent.origin().clone(),
                operation_id: operation.id.clone(),
            },
        }
    } else {
        varin_runtime::output::OutputSource::Operation {
            operation_id: operation.id.clone(),
        }
    })
}
