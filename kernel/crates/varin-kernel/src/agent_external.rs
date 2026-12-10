use super::*;
pub(super) fn execute(
    runtime: Arc<RunSupervisor>,
    bridge: &crate::driver_bridge::DriverBridge,
    params: Value,
    cancelled: &AtomicBool,
) -> Result<Value, KernelError> {
    let params: KernelExternalCommandParams = serde_json::from_value(params)?;
    if params.command["action"]
        .as_str()
        .is_some_and(|action| action.starts_with("harness_thread_"))
    {
        return execute_harness_thread(&runtime, bridge, params.command, cancelled);
    }
    let command = serde_json::from_value(params.command)?;
    if cancelled.load(Ordering::Acquire) {
        return Err(KernelError::Cancelled);
    }
    runtime.catalog().lock()
        .map_err(|_| KernelError::Storage("catalog owner failed".into()))?
        .harness_configuration(command).map_err(domain)
}

fn history_import_missing() -> KernelError {
    KernelError::Operation("Harness import is unavailable. Retry reading the original session.".into())
}

fn execute_harness_thread(
    runtime: &RunSupervisor,
    bridge: &crate::driver_bridge::DriverBridge,
    params: Value,
    cancelled: &AtomicBool,
) -> Result<Value, KernelError> {
    use varin_runtime::catalog::harness_threads::{
        HarnessAppend, HarnessDraft, HarnessEntry, HarnessImportedTurn, HarnessRecoveryTarget, HarnessSession,
        HarnessThreadImport, HarnessTurnMetrics,
    };
    use varin_runtime::catalog::inputs::HarnessSteerResult;
    #[derive(serde::Deserialize)]
    #[serde(
        tag = "action",
        rename_all = "snake_case",
        rename_all_fields = "camelCase",
        deny_unknown_fields
    )]
    enum Command {
        HarnessThreadBinding {
            thread_id: String,
        },
        HarnessThreadEditBegin { input: varin_runtime::catalog::navigation::MessageEdit },
        HarnessThreadEditFinish { thread_id: String, branch_id: String, key: String,
            replacement: Option<varin_runtime::catalog::navigation::HarnessEditReplacement> },
        HarnessThreadEditRelease { thread_id: String, branch_id: String, key: String },
        HarnessThreadImportBegin {
            import_id: String,
            input: HarnessThreadImport,
        },
        HarnessThreadImportAppend { import_id: String, turn: HarnessImportedTurn },
        HarnessThreadImportCommit { import_id: String },
        HarnessThreadImportAbort { import_id: String },
        HarnessThreadDraftCreate { input: HarnessDraft },
        HarnessThreadDraftRead { thread_id: String, principal_id: Option<String> },
        HarnessThreadDraftBind {
            thread_id: String, principal_id: Option<String>, session: HarnessSession, capabilities: Value, cwd: String,
        },
        HarnessThreadDraftDiscard { thread_id: String, principal_id: Option<String> },
        HarnessThreadLookup {
            namespace: String,
            session_ids: Vec<String>,
            principal_id: Option<String>,
        },
        HarnessThreadTerminalClaim {
            thread_id: String,
            session_id: String,
        },
        HarnessThreadTerminalRelease {
            thread_id: String,
            session_id: String,
        },
        HarnessThreadRefreshAnchor { thread_id: String },
        HarnessThreadWorkspaceReleasable { thread_id: String },
        HarnessThreadRetirementFinish { thread_id: String, workspace_released: bool },
        HarnessThreadTransportPrepare { id: String },
        HarnessThreadTransportBind {
            id: String, transport_id: String, authority_id: String, resource_epoch: String, configuration_identity: String,
        },
        HarnessThreadTransportClosed { id: String, transport_id: String },
        HarnessThreadRecoveryTarget {
            run_id: String,
        },
        HarnessThreadReconcile {
            run_id: String,
            target: HarnessRecoveryTarget,
            state: varin_runtime::RunState,
            entries: Vec<HarnessEntry>,
        },
        HarnessThreadBind {
            instance_id: String,
            session: HarnessSession,
            capabilities: Value,
            cwd: String,
        },
        HarnessThreadDispatch {
            instance_id: String,
        },
        HarnessThreadTurn {
            instance_id: String,
            native_id: String,
        },
        HarnessThreadSteerBegin {
            instance_id: String,
            input_id: String,
            revision: u64,
            native_id: Option<String>,
        },
        HarnessThreadSteerSettle {
            instance_id: String,
            operation_id: String,
            result: HarnessSteerResult,
        },
        HarnessThreadPermission {
            instance_id: String,
            operation_id: String,
            permission_id: String,
            call: Value,
            scope: Value,
        },
        HarnessThreadPermissionSettle {
            instance_id: String,
            operation_id: String,
            permission_id: String,
        },
        HarnessThreadQuestion {
            instance_id: String,
            operation_id: String,
            arguments: Value,
        },
        HarnessThreadQuestionRead {
            instance_id: String,
            operation_id: String,
            withdraw: bool,
        },
        HarnessThreadAppend {
            instance_id: String,
            entries: Vec<HarnessEntry>,
            metrics: Option<HarnessTurnMetrics>,
        },
        HarnessThreadProgress {
            instance_id: String,
            item_id: String,
            events: Vec<varin_runtime::execution::ProviderEvent>,
        },
    }
    let owner = runtime.catalog();
    let lock = || {
        owner
            .lock()
            .map_err(|_| KernelError::Storage("catalog owner failed".into()))
    };
    let check = || {
        if cancelled.load(Ordering::Acquire) {
            Err(KernelError::Cancelled)
        } else {
            Ok(())
        }
    };
    check()?;
    match serde_json::from_value(params)? {
        Command::HarnessThreadBinding { thread_id } => Ok(serde_json::to_value(
            lock()?.harness_binding(&thread_id).map_err(domain)?,
        )?),
        Command::HarnessThreadEditBegin { input } => {
            use varin_runtime::catalog::navigation::HarnessEditStart;
            let preparation = lock()?.prepare_harness_edit(input).map_err(domain)?;
            match preparation {
                HarnessEditStart::Ready(reply) => Ok(reply),
                HarnessEditStart::Check(read) => {
                    let (input, edit) = read.load().map_err(domain)?;
                    check()?;
                    lock()?.begin_harness_edit(input, edit).map_err(domain)
                }
            }
        }
        Command::HarnessThreadEditFinish { thread_id, branch_id, key, replacement } => {
            let (edit, preparation) = {
                let catalog = lock()?;
                let edit = catalog.harness_edit(&thread_id, &branch_id, &key).map_err(domain)?;
                let preparation = catalog.prepare_harness_edit_navigation(&edit).map_err(domain)?;
                (edit, preparation)
            };
            let prepared = preparation.load().map_err(domain)?;
            Ok(json!(lock()?.commit_harness_edit(prepared, edit, replacement).map_err(domain)?))
        }
        Command::HarnessThreadEditRelease { thread_id, branch_id, key } => {
            lock()?.release_harness_edit(&thread_id, &branch_id, &key).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadImportBegin { import_id, input } => {
            let preparation = lock()?.prepare_harness_import(input).map_err(domain)?;
            bridge.start_import(import_id, || {
                check()?;
                Ok(preparation)
            })?;
            Ok(Value::Null)
        }
        Command::HarnessThreadImportAppend { import_id, turn } => {
            let preparation = bridge.history_import(&import_id, false).ok_or_else(history_import_missing)?;
            let mut preparation = preparation.lock().map_err(|_| history_import_missing())?;
            check()?;
            preparation.append(turn).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadImportCommit { import_id } => {
            let preparation = bridge.history_import(&import_id, true).ok_or_else(history_import_missing)?;
            let prepared = Arc::try_unwrap(preparation).map_err(|_| history_import_missing())?
                .into_inner().map_err(|_| history_import_missing())?.finish();
            let mut catalog = lock()?;
            check()?;
            Ok(serde_json::to_value(
                catalog.import_harness_thread(prepared).map_err(domain)?,
            )?)
        }
        Command::HarnessThreadImportAbort { import_id } => {
            bridge.history_import(&import_id, true);
            Ok(Value::Null)
        }
        Command::HarnessThreadDraftCreate { input } =>
            Ok(json!(lock()?.create_harness_draft(input).map_err(domain)?)),
        Command::HarnessThreadDraftRead { thread_id, principal_id } =>
            lock()?.read_harness_draft(&thread_id, principal_id.as_deref()).map_err(domain),
        Command::HarnessThreadDraftBind { thread_id, principal_id, session, capabilities, cwd } => {
            lock()?.bind_harness_draft(&thread_id, principal_id.as_deref(), session, capabilities, cwd).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadDraftDiscard { thread_id, principal_id } => {
            lock()?.discard_harness_draft(&thread_id, principal_id.as_deref()).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadLookup { namespace, session_ids, principal_id } => lock()?
            .harness_session_threads(&namespace, &session_ids, principal_id.as_deref()).map_err(domain),
        Command::HarnessThreadTerminalClaim { thread_id, session_id } =>
            Ok(json!(lock()?.claim_harness_terminal(&thread_id, &session_id).map_err(domain)?)),
        Command::HarnessThreadTerminalRelease { thread_id, session_id } => {
            lock()?.release_harness_terminal(&thread_id, &session_id).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadRefreshAnchor { thread_id } => lock()?.harness_refresh_anchor(&thread_id).map_err(domain),
        Command::HarnessThreadWorkspaceReleasable { thread_id } => Ok(json!(lock()?.can_release_harness_workspace(&thread_id).map_err(domain)?)),
        Command::HarnessThreadRetirementFinish { thread_id, workspace_released } => {
            lock()?.finish_harness_retirement(&thread_id, workspace_released).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadTransportPrepare { id } => lock()?.prepare_harness_transport(&id).map_err(domain),
        Command::HarnessThreadTransportBind { id, transport_id, authority_id, resource_epoch, configuration_identity } => {
            lock()?.settle_harness_transport(&id, &transport_id, Some((&authority_id, &resource_epoch, &configuration_identity))).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadTransportClosed { id, transport_id } => {
            lock()?.settle_harness_transport(&id, &transport_id, None).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadRecoveryTarget { run_id } => Ok(serde_json::to_value(
            lock()?.harness_recovery_target(&run_id).map_err(domain)?,
        )?),
        Command::HarnessThreadReconcile { run_id, target, state, entries } => {
            if !runtime.start_available(&run_id).map_err(|error| KernelError::Operation(error.to_string()))? {
                return Ok(json!(false));
            }
            let preparation = lock()?.prepare_harness_append(HarnessAppend {
                run_id, epoch: target.epoch, entries, metrics: None,
            });
            let prepared = preparation.load().map_err(domain)?;
            check()?;
            Ok(json!(lock()?.reconcile_harness_run(prepared, target, state).map_err(domain)?))
        }
        Command::HarnessThreadBind {
            instance_id,
            session,
            capabilities,
            cwd,
        } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            lock()?
                .bind_harness_session(&run_id, epoch, session, capabilities, cwd)
                .map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadDispatch { instance_id } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            lock()?
                .dispatch_harness_run(&run_id, epoch)
                .map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadTurn {
            instance_id,
            native_id,
        } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            lock()?
                .bind_harness_turn(&run_id, epoch, &native_id)
                .map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadSteerBegin { instance_id, input_id, revision, native_id } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            Ok(serde_json::to_value(lock()?
                .begin_harness_steer(&run_id, epoch, &input_id, revision, native_id.as_deref())
                .map_err(domain)?)?)
        }
        Command::HarnessThreadSteerSettle { instance_id, operation_id, result } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            lock()?.settle_harness_steer(&run_id, epoch, &operation_id, result).map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadPermission {
            instance_id,
            operation_id,
            permission_id,
            call,
            scope,
        } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            lock()?
                .open_harness_permission(&run_id, epoch, &operation_id, &permission_id, call, scope)
                .map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadPermissionSettle {
            instance_id,
            operation_id,
            permission_id,
        } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            Ok(
                json!({"optionId":lock()?.settle_harness_permission(&run_id, epoch, &operation_id, &permission_id).map_err(domain)?}),
            )
        }
        Command::HarnessThreadQuestion {
            instance_id,
            operation_id,
            arguments,
        } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            lock()?
                .open_harness_question(&run_id, epoch, &operation_id, arguments)
                .map_err(domain)?;
            Ok(Value::Null)
        }
        Command::HarnessThreadQuestionRead {
            instance_id,
            operation_id,
            withdraw,
        } => {
            let (run_id, _) = harness_identity(bridge, &instance_id)?;
            if withdraw {
                let operation = lock()?.operation(&operation_id).map_err(domain)?;
                if operation.run_id != run_id || operation.intent["kind"] != "harness_question" {
                    return Err(KernelError::Authorization(
                        "The question belongs to a different Run".into(),
                    ));
                }
                if operation.phase != varin_runtime::OperationPhase::Terminal {
                    lock()?.cancel_question(&operation_id).map_err(domain)?;
                }
            }
            let read = lock()?
                .capture_question_status(&run_id, &operation_id)
                .map_err(domain)?;
            Ok(read.load().map_err(domain)?.value)
        }
        Command::HarnessThreadAppend {
            instance_id,
            entries,
            metrics,
        } => {
            let (run_id, epoch) = harness_identity(bridge, &instance_id)?;
            let preparation = lock()?.prepare_harness_append(HarnessAppend {
                run_id,
                epoch,
                entries,
                metrics,
            });
            let prepared = preparation.load().map_err(domain)?;
            check()?;
            Ok(json!({ "head": lock()?.append_harness_history(prepared).map_err(domain)? }))
        }
        Command::HarnessThreadProgress {
            instance_id,
            item_id,
            events,
        } => {
            bridge
                .harness_progress(&instance_id, &item_id, events)
                .map_err(|error| KernelError::Operation(error.to_string()))?;
            Ok(Value::Null)
        }
    }
}

fn harness_identity(
    bridge: &crate::driver_bridge::DriverBridge,
    instance_id: &str,
) -> Result<(String, u64), KernelError> {
    bridge
        .harness_identity(instance_id)
        .map_err(|error| KernelError::Authorization(error.to_string()))
}
