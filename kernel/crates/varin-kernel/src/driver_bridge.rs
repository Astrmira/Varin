//! Original Run-driver rendezvous. Host callbacks choose algorithms; native contexts
//! admit work and retain their real executors until drainage, including after cancellation.
use crate::error::KernelError;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{mpsc, Arc, Mutex};
use varin_runtime::catalog::harness_threads::{HarnessImportPreparation, HarnessRunInput};
use varin_runtime::driver::*;
use varin_runtime::execution::{CancellationToken, ExecutionError, ExecutionEvent, ExecutionReport, ProviderEvent};
use varin_runtime::supervisor::HarnessRunContext;

struct Pending {
    owner: InvocationOwner,
    reply: Option<Result<DriverRunOutcome, ExecutionError>>,
    wake: mpsc::SyncSender<()>,
}
enum InvocationOwner {
    Extension(Arc<DriverContext>),
    Harness { run_id: String, thread_id: String, branch_id: String, epoch: u64, cancel: CancellationToken, sequence: u64 },
}
impl InvocationOwner {
    fn identity(&self) -> (&str, u64, &CancellationToken) {
        match self {
            Self::Extension(context) => (&context.run_id, context.epoch, &context.cancel),
            Self::Harness { run_id, epoch, cancel, .. } => (run_id, *epoch, cancel),
        }
    }
    fn close_admission(&self) {
        if let Self::Extension(context) = self { context.close_admission(); }
    }
}
#[derive(Default)]
struct State {
    epoch: Option<String>,
    pending: HashMap<String, Pending>,
    imports: HashMap<String, Arc<Mutex<HarnessImportPreparation>>>,
}
#[derive(Clone)]
pub(crate) struct DriverBridge {
    state: Arc<Mutex<State>>,
    output: crate::transport::Sender,
}
fn failed(message: impl ToString) -> ExecutionError {
    ExecutionError::new("driver_bridge", message.to_string())
}
impl DriverBridge {
    pub fn new(output: impl Into<crate::transport::Sender>) -> Self {
        Self {
            state: Arc::new(Mutex::new(State::default())),
            output: output.into(),
        }
    }
    pub fn initialize(&self, epoch: &str) {
        self.close();
        self.state.lock().unwrap_or_else(|p| p.into_inner()).epoch = Some(epoch.into());
    }
    pub fn close(&self) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.epoch = None;
        state.imports.clear();
        for pending in state.pending.values_mut() {
            pending.owner.identity().2.cancel();
            pending.reply = Some(Err(failed(
                "original driver transport closed; work will not be replayed",
            )));
            let _ = pending.wake.try_send(());
        }
    }
    pub fn start_import(
        &self,
        id: String,
        import: impl FnOnce() -> Result<HarnessImportPreparation, KernelError>,
    ) -> Result<(), KernelError> {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.epoch.is_none() {
            return Err(KernelError::Cancelled);
        }
        match state.imports.entry(id) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(Arc::new(Mutex::new(import()?)));
                Ok(())
            }
            std::collections::hash_map::Entry::Occupied(_) => {
                Err(KernelError::Operation("Harness import already started".into()))
            }
        }
    }
    pub fn history_import(&self, id: &str, take: bool) -> Option<Arc<Mutex<HarnessImportPreparation>>> {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if take {
            state.imports.remove(id)
        } else {
            state.imports.get(id).cloned()
        }
    }
    pub fn release(&self, run_id: &str) {
        if let Some(epoch) = self
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .epoch
            .clone()
        {
            let _ = self.output.send(
                json!({"v":1,"kind":"agent-driver-release","kernelEpoch":epoch,"runId":run_id}),
            );
        }
    }
    pub fn receive(&self, value: Value) {
        if value.get("kind").and_then(Value::as_str) == Some("agent-driver-closing") {
            let Ok(closing) = serde_json::from_value::<Closing>(value) else {
                return;
            };
            let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if closing.v != 1
                || closing.kind != "agent-driver-closing"
                || closing.id != closing.instance_id
                || state.epoch.as_deref() != Some(&closing.kernel_epoch)
            {
                return;
            }
            if let Some(pending) = state.pending.get(&closing.instance_id) {
                let (run_id, epoch, _) = pending.owner.identity();
                if run_id == closing.run_id && epoch == closing.generation
                {
                    pending.owner.close_admission();
                }
            }
            return;
        }
        let Ok(reply) = serde_json::from_value::<Reply>(value) else {
            return;
        };
        if reply.v != 1
            || reply.kind != "agent-driver-response"
            || reply.id != reply.instance_id
            || reply.ok != reply.outcome.is_some()
            || reply.ok == reply.error.is_some()
        {
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.epoch.as_deref() != Some(&reply.kernel_epoch) {
            return;
        }
        if let Some(pending) = state.pending.get_mut(&reply.instance_id) {
            if pending.reply.is_none() {
                pending.owner.close_admission();
                pending.reply = Some(if reply.ok {
                    Ok(reply.outcome.expect("checked outcome"))
                } else {
                    Err(reply.error.expect("checked failure"))
                });
                let _ = pending.wake.try_send(());
            }
        }
    }
    pub fn context(&self, instance: &str) -> Result<Arc<DriverContext>, ExecutionError> {
        self.state
            .lock()
            .map_err(failed)?
            .pending
            .get(instance)
            .filter(|p| p.reply.is_none())
            .and_then(|p| match &p.owner {
                InvocationOwner::Extension(context) => Some(context.clone()),
                InvocationOwner::Harness { .. } => None,
            })
            .ok_or_else(|| failed("original Run driver instance is unavailable"))
    }
    pub fn harness_identity(&self, instance: &str) -> Result<(String, u64), ExecutionError> {
        let state = self.state.lock().map_err(failed)?;
        match state.pending.get(instance).filter(|pending| pending.reply.is_none()).map(|p| &p.owner) {
            Some(InvocationOwner::Harness { run_id, epoch, .. }) => Ok((run_id.clone(), *epoch)),
            _ => Err(failed("original harness driver instance is unavailable")),
        }
    }
    pub fn harness_progress(&self, instance: &str, item_id: &str, events: Vec<ProviderEvent>) -> Result<(), ExecutionError> {
        let frame = {
            let mut state = self.state.lock().map_err(failed)?;
            let epoch = state.epoch.clone().ok_or_else(|| failed("original harness transport is unavailable"))?;
            let Some(Pending { owner: InvocationOwner::Harness { run_id, thread_id, branch_id, sequence, cancel, .. }, reply: None, .. }) =
                state.pending.get_mut(instance)
            else {
                return Err(failed("original harness progress owner is unavailable"));
            };
            if cancel.is_cancelled() { return Ok(()); }
            *sequence += 1;
            let request_id = varin_runtime::catalog::harness_threads::request_id(run_id, item_id);
            json!({"v":crate::protocol::PROTOCOL_VERSION,"kind":"runtime-event","kernelEpoch":epoch,"stream":"progress",
                "runId":run_id,"threadId":thread_id,"branchId":branch_id,"requestId":request_id,
                "streamId":instance,"sequence":sequence,"event":{"kind":"batch","events":events.into_iter().map(ExecutionEvent::Provider).collect::<Vec<_>>()} })
        };
        self.output.send_progress(frame).map_err(failed)
    }
    pub fn driver(&self, binding: DriverBinding) -> Result<Arc<dyn RunDriver>, ExecutionError> {
        DriverSelection::Extension {
            artifact: binding.artifact.clone(),
        }
        .validate()
        .map_err(failed)?;
        if binding.reference.is_empty() {
            return Err(failed("driver live reference is required"));
        }
        Ok(Arc::new(HostDriver {
            bridge: self.clone(),
            binding,
        }))
    }
    fn invoke(
        &self,
        reference: &str,
        owner: InvocationOwner,
        input: Value,
    ) -> Result<DriverRunOutcome, ExecutionError> {
        let instance = uuid::Uuid::new_v4().to_string();
        let (wake, receive) = mpsc::sync_channel(1);
        let (run_id, generation, cancel) = owner.identity();
        let run_id = run_id.to_owned();
        let cancel = cancel.clone();
        let context = match &owner {
            InvocationOwner::Extension(context) => Some(context.clone()),
            InvocationOwner::Harness { .. } => None,
        };
        let _cancel_wake = cancel.wake_on_cancel(wake.clone());
        let epoch = {
            let mut state = self.state.lock().map_err(failed)?;
            let epoch = state
                .epoch
                .clone()
                .ok_or_else(|| failed("driver bridge is not initialized"))?;
            state.pending.insert(
                instance.clone(),
                Pending {
                    owner,
                    reply: None,
                    wake,
                },
            );
            epoch
        };
        let result = (|| {
            self.output.send(json!({"v":1,"kind":"agent-driver-run","kernelEpoch":epoch,"id":instance,"instanceId":instance,"runId":run_id,"generation":generation,"reference":reference,"input":input})).map_err(failed)?;
            let mut sent_cancel = false;
            loop {
                let reply = self
                    .state
                    .lock()
                    .map_err(failed)?
                    .pending
                    .get(&instance)
                    .and_then(|p| p.reply.clone());
                if let Some(reply) = reply {
                    return reply;
                }
                if cancel.is_cancelled() && !sent_cancel {
                    sent_cancel = true;
                    self.output.send(json!({"v":1,"kind":"agent-driver-cancel","kernelEpoch":epoch,"id":instance,"instanceId":instance,"runId":run_id,"generation":generation})).map_err(failed)?;
                }
                // A stop request does not fabricate callback completion. The original Host
                // invocation must return, or its actual transport owner must close.
                receive.recv().map_err(failed)?;
            }
        })();
        // Original native calls still hold their context. Fence all new work before removing
        // the live capability; wait for the actual primitive workers outside bridge ownership.
        if let Some(context) = context { context.close_and_drain(); }
        self.state.lock().map_err(failed)?.pending.remove(&instance);
        result
    }
    pub fn run_harness(&self, context: HarnessRunContext) -> Result<ExecutionReport, ExecutionError> {
        let finish = |error| context.catalog.lock().map_err(failed)?
            .finish_harness_run(&context.run_id, context.epoch, error).map_err(failed);
        if context.cancel.is_cancelled() { return finish(None); }
        let delivery = {
            let catalog = context.catalog.lock().map_err(failed)?;
            let run = catalog.run(&context.run_id).map_err(failed)?;
            let head = catalog.head(&run.branch_id).map_err(failed)?;
            catalog.prepare_input_delivery(&run.id, context.epoch, head.as_deref()).map_err(failed)?
        }.load().map_err(failed)?;
        if context.cancel.is_cancelled() { return finish(None); }
        context.catalog.lock().map_err(failed)?.admit_input_delivery(delivery).map_err(failed)?;
        let read = context.catalog.lock().map_err(failed)?
            .capture_harness_run(&context.run_id, context.epoch).map_err(failed)?;
        let Some(read) = read else { return finish(None); };
        let input: HarnessRunInput = read.load().map_err(failed)?;
        if context.cancel.is_cancelled() { return finish(None); }
        let result = self.invoke("varin:harness", InvocationOwner::Harness {
            run_id: context.run_id.clone(), thread_id: input.thread_id.clone(), branch_id: input.branch_id.clone(),
            epoch: context.epoch, cancel: context.cancel.clone(), sequence: 0,
        }, serde_json::to_value(input).map_err(failed)?);
        match result {
            Ok(DriverRunOutcome::Complete) => finish(None),
            Ok(DriverRunOutcome::Fail { error }) => finish(Some(error)),
            Ok(DriverRunOutcome::Pause { reason }) => Err(ExecutionError::new("harness_interrupted", reason)),
            Err(error) => Err(error),
        }
    }
}
struct HostDriver {
    bridge: DriverBridge,
    binding: DriverBinding,
}
impl RunDriver for HostDriver {
    fn selection(&self) -> DriverSelection {
        DriverSelection::Extension {
            artifact: self.binding.artifact.clone(),
        }
    }
    fn run(&self, context: Arc<DriverContext>) -> Result<ExecutionReport, ExecutionError> {
        let input = context.prepare_custom()?;
        let result = self.bridge.invoke(&self.binding.reference, InvocationOwner::Extension(context.clone()),
            serde_json::to_value(input).map_err(failed)?);
        context.finish_custom(result)
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reply {
    v: u64,
    kind: String,
    kernel_epoch: String,
    id: String,
    instance_id: String,
    ok: bool,
    outcome: Option<DriverRunOutcome>,
    error: Option<ExecutionError>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Closing {
    v: u64,
    kind: String,
    kernel_epoch: String,
    id: String,
    instance_id: String,
    run_id: String,
    generation: u64,
}
