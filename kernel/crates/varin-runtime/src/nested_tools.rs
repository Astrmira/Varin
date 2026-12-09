//! Live retention for an executing invocation, never an independent operation/receipt store.
use crate::ExecutorOwner;
use crate::execution::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, Weak};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NestedToolInput {
    pub call_id: String,
    pub name: String,
    pub arguments: serde_json::Value,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NestedToolReceipt {
    pub operation_id: String,
    pub completion: ToolCompletion,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ExecutionError>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NestedToolSummary {
    pub name: String,
    pub version: String,
    pub description: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum NestedToolInspection {
    List {
        origin: String,
        permission: String,
        #[serde(rename = "runId")]
        run_id: String,
        generation: u64,
        tools: Vec<NestedToolSummary>,
    },
    Describe {
        origin: String,
        permission: String,
        #[serde(rename = "runId")]
        run_id: String,
        generation: u64,
        tool: Option<ToolSchema>,
    },
}
type Invoke = dyn Fn(ToolExecutionContext, Arc<ToolCall>) -> Result<ToolExecutionReceipt, ExecutionError>
    + Send
    + Sync;
struct Call {
    context: ToolExecutionContext,
    call: Arc<ToolCall>,
    metadata: crate::catalog::tool_content::ToolCallMetadata,
    result: Mutex<Option<Result<Arc<ToolExecutionReceipt>, ExecutionError>>>,
    ready: Condvar,
}
struct Scope {
    owner: ExecutorOwner,
    context: ToolExecutionContext,
    frozen: Arc<FrozenToolContext>,
    invoke: Arc<Invoke>,
    state: Mutex<ScopeState>,
    drained: Condvar,
    cancel: CancellationToken,
}
struct ScopeState {
    accepting: bool,
    active: usize,
    calls: HashMap<String, Arc<Call>>,
    inference_owner: Option<ExecutorOwner>,
}
#[derive(Default)]
pub struct NestedTools {
    scopes: Mutex<HashMap<String, Arc<Scope>>>,
    calls: Mutex<HashMap<String, Weak<Call>>>,
}
pub struct NestedScopeGuard {
    owner: Arc<NestedTools>,
    operation_id: String,
    scope: Arc<Scope>,
}
/// A subordinate HTTP executor belongs to this real invocation, including cheap reads.
/// This grants admission only; durable execution and receipts belong to Catalog inference.
pub struct InferenceScopeGuard {
    scope: Arc<Scope>,
    owner: ExecutorOwner,
}
impl InferenceScopeGuard {
    pub fn owner(&self) -> &ExecutorOwner {
        &self.owner
    }
}
impl Drop for InferenceScopeGuard {
    fn drop(&mut self) {
        let mut state = self.scope.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.inference_owner.as_ref() == Some(&self.owner) {
            state.inference_owner = None;
        }
    }
}
impl NestedScopeGuard {
    /// Close admission atomically against new registrations, then drain actual calls.
    /// An Unknown receipt is a completed call; its separate Operation retains occupancy.
    pub(crate) fn close(&self) {
        let mut state = self.scope.state.lock().unwrap_or_else(|p| p.into_inner());
        state.accepting = false;
        while state.active != 0 {
            state = self
                .scope
                .drained
                .wait(state)
                .unwrap_or_else(|p| p.into_inner());
        }
    }
}
impl Drop for NestedScopeGuard {
    fn drop(&mut self) {
        self.close();
        let mut scopes = self.owner.scopes.lock().unwrap_or_else(|p| p.into_inner());
        if scopes
            .get(&self.operation_id)
            .is_some_and(|scope| Arc::ptr_eq(scope, &self.scope))
        {
            scopes.remove(&self.operation_id);
        }
    }
}
fn error(message: &str) -> ExecutionError {
    ExecutionError::new("nested_tool", message)
}
impl NestedTools {
    /// Stop subordinate work while the outer invocation retains its own final receipt.
    pub fn cancel(&self, parent_operation_id: &str, owner: &ExecutorOwner) -> Result<(), ExecutionError> {
        let scope = self.scopes.lock().map_err(|_| error("invocation scopes unavailable"))?
            .get(parent_operation_id).cloned();
        let Some(scope) = scope else { return Ok(()); };
        if &scope.owner != owner { return Err(error("invocation owner changed")); }
        scope.state.lock().map_err(|_| error("invocation scope unavailable"))?.accepting = false;
        scope.cancel.cancel();
        Ok(())
    }
    /// Observe only this live invocation's original frozen directory. Inspection cannot
    /// register work, select a provider, or change the executing Run's capabilities.
    pub fn inspect(
        &self,
        parent_operation_id: &str,
        owner: &ExecutorOwner,
        name: Option<&str>,
    ) -> Result<NestedToolInspection, ExecutionError> {
        let scope = self.scopes.lock().map_err(|_| error("invocation scopes unavailable"))?
            .get(parent_operation_id).cloned().ok_or_else(|| error("parent invocation has ended"))?;
        let frozen = {
            let state = scope.state.lock().map_err(|_| error("invocation scope unavailable"))?;
            if &scope.owner != owner || !state.accepting || scope.cancel.is_cancelled() {
                return Err(error("parent invocation is unavailable"));
            }
            scope.frozen.clone()
        };
        // Schemas can be large. Clone/serialize them outside the admission/cancellation fences.
        let origin = "accepted_run".to_owned();
        let permission = "checked_on_invocation".to_owned();
        let run_id = frozen.run_id.clone();
        let generation = frozen.tool_schema_generation;
        if let Some(name) = name {
            if name.trim().is_empty() { return Err(error("tool name is required")); }
            Ok(NestedToolInspection::Describe { origin, permission, run_id, generation,
                tool: frozen.tools.iter().find(|tool| tool.name == name).cloned() })
        } else {
            Ok(NestedToolInspection::List { origin, permission, run_id, generation,
                tools: frozen.tools.iter().map(|tool| NestedToolSummary {
                    name: tool.name.clone(), version: tool.version.clone(), description: tool.description.clone(),
                }).collect() })
        }
    }
    pub(crate) fn register(
        self: &Arc<Self>,
        context: ToolExecutionContext,
        owner: ExecutorOwner,
        frozen: Arc<FrozenToolContext>,
        cancel: CancellationToken,
        invoke: Arc<Invoke>,
    ) -> Result<NestedScopeGuard, ExecutionError> {
        let mut scopes = self
            .scopes
            .lock()
            .map_err(|_| error("invocation scopes unavailable"))?;
        if scopes.contains_key(&context.operation_id) {
            return Err(error("invocation scope already active"));
        }
        let operation_id = context.operation_id.clone();
        let scope = Arc::new(Scope {
            owner,
            context,
            frozen,
            invoke,
            cancel,
            state: Mutex::new(ScopeState {
                accepting: true,
                active: 0,
                calls: HashMap::new(),
                inference_owner: None,
            }),
            drained: Condvar::new(),
        });
        scopes.insert(operation_id.clone(), scope.clone());
        Ok(NestedScopeGuard {
            owner: self.clone(),
            operation_id,
            scope,
        })
    }
    /// Trusted executor entry only. No Host request can create this delegation.
    pub fn delegate_inference(
        &self,
        context: &ToolExecutionContext,
    ) -> Result<InferenceScopeGuard, ExecutionError> {
        let scope = self
            .scopes
            .lock()
            .map_err(|_| error("invocation scopes unavailable"))?
            .get(&context.operation_id)
            .cloned()
            .ok_or_else(|| error("invocation has ended"))?;
        let mut state = scope
            .state
            .lock()
            .map_err(|_| error("invocation scope unavailable"))?;
        if scope.context != *context
            || scope.owner != ExecutorOwner::Kernel
            || !state.accepting
            || scope.cancel.is_cancelled()
            || state.inference_owner.is_some()
        {
            return Err(error("inference delegation unavailable"));
        }
        let owner = ExecutorOwner::External {
            identity: "host.inference".into(),
            epoch: uuid::Uuid::new_v4().to_string(),
        };
        state.inference_owner = Some(owner.clone());
        drop(state);
        Ok(InferenceScopeGuard { scope, owner })
    }
    /// Hold the same short admission fence through the caller's Catalog metadata commit.
    /// Neither body I/O nor a callback into Catalog is performed by the scope itself.
    pub(crate) fn with_inference_context<T>(
        &self,
        parent: &str,
        owner: &ExecutorOwner,
        action: impl FnOnce(&ToolExecutionContext) -> Result<T, crate::RuntimeError>,
    ) -> Result<T, crate::RuntimeError> {
        let scope = self
            .scopes
            .lock()
            .map_err(|_| crate::RuntimeError::DispatchCancelled)?
            .get(parent)
            .cloned()
            .ok_or(crate::RuntimeError::DispatchCancelled)?;
        let state = scope
            .state
            .lock()
            .map_err(|_| crate::RuntimeError::DispatchCancelled)?;
        if !state.accepting
            || scope.cancel.is_cancelled()
            || state.inference_owner.as_ref() != Some(owner)
        {
            return Err(crate::RuntimeError::DispatchCancelled);
        }
        action(&scope.context)
    }
    pub fn invoke(
        &self,
        parent_operation_id: &str,
        owner: &ExecutorOwner,
        input: NestedToolInput,
    ) -> Result<NestedToolReceipt, ExecutionError> {
        self.invoke_owned(parent_operation_id, owner, input, || {})
    }
    /// `owned` runs only after the complete call is registered against an accepting scope.
    /// Transport may release body credit then; this actual invocation still owns its receipt.
    pub fn invoke_owned(
        &self,
        parent_operation_id: &str,
        owner: &ExecutorOwner,
        input: NestedToolInput,
        owned: impl FnOnce(),
    ) -> Result<NestedToolReceipt, ExecutionError> {
        let scope = self
            .scopes
            .lock()
            .map_err(|_| error("invocation scopes unavailable"))?
            .get(parent_operation_id)
            .cloned()
            .ok_or_else(|| error("parent invocation has ended"))?;
        if &scope.owner != owner || scope.cancel.is_cancelled() {
            return Err(error("parent invocation is unavailable"));
        }
        if input.call_id.trim().is_empty() || input.name.trim().is_empty() {
            return Err(error("callId and name are required"));
        }
        let schema = scope
            .frozen
            .tools
            .iter()
            .find(|schema| schema.name == input.name)
            .ok_or_else(|| error("tool is not selected in the original invocation"))?;
        let call = ToolCall {
            call_id: input.call_id,
            name: input.name,
            arguments: input.arguments,
            schema_version: schema.version.clone(),
        };
        // Body identity is prepared before either scope/Catalog lock. Pure reads need no fsync.
        let metadata = crate::catalog::tool_content::ToolCallMetadata {
            call_id: call.call_id.clone(),
            name: call.name.clone(),
            schema_version: call.schema_version.clone(),
            arguments_ref: crate::content::ContentStore::reference(&call.arguments)
                .map_err(|_| error("nested input identity unavailable"))?,
        };
        let call = Arc::new(call);
        let origin = ToolOrigin::NestedCall {
            parent_operation_id: parent_operation_id.into(),
        };
        let context = ToolExecutionContext {
            run_id: scope.context.run_id.clone(),
            operation_id: origin.operation_id(&call.call_id),
            origin,
        };
        let (entry, fresh) = {
            let mut state = scope
                .state
                .lock()
                .map_err(|_| error("invocation calls unavailable"))?;
            if !state.accepting || scope.cancel.is_cancelled() {
                return Err(error("parent invocation has ended"));
            }
            if let Some(entry) = state.calls.get(&call.call_id) {
                if entry.metadata != metadata {
                    return Err(error("nested call identity has different input"));
                }
                (entry.clone(), false)
            } else {
                let entry = Arc::new(Call {
                    context: context.clone(),
                    call: call.clone(),
                    metadata,
                    result: Mutex::new(None),
                    ready: Condvar::new(),
                });
                state.calls.insert(call.call_id.clone(), entry.clone());
                state.active += 1;
                let mut active = self.calls.lock().unwrap_or_else(|p| p.into_inner());
                active.retain(|_, call| call.strong_count() > 0);
                active.insert(context.operation_id.clone(), Arc::downgrade(&entry));
                (entry, true)
            }
        };
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(owned));
        if fresh {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                (scope.invoke)(context, call)
            }))
            .unwrap_or_else(|_| Err(error("nested invocation stopped without a receipt")));
            *entry.result.lock().unwrap_or_else(|p| p.into_inner()) = Some(result.map(Arc::new));
            entry.ready.notify_all();
            let mut state = scope.state.lock().unwrap_or_else(|p| p.into_inner());
            state.active -= 1;
            scope.drained.notify_all();
        }
        let mut result = entry
            .result
            .lock()
            .map_err(|_| error("invocation result unavailable"))?;
        while result.is_none() {
            result = entry
                .ready
                .wait(result)
                .map_err(|_| error("invocation result unavailable"))?;
        }
        let receipt = result.as_ref().expect("settled invocation").clone()?;
        drop(result);
        Ok(NestedToolReceipt {
            operation_id: entry.context.operation_id.clone(),
            error: receipt.completion.error(),
            completion: receipt.completion.clone(),
        })
    }
    pub(crate) fn metadata(
        &self,
        context: &ToolExecutionContext,
    ) -> Option<crate::catalog::tool_content::ToolCallMetadata> {
        let entry = self
            .calls
            .lock()
            .ok()?
            .get(&context.operation_id)?
            .upgrade()?;
        (entry.context == *context).then(|| entry.metadata.clone())
    }
    /// A live cheap read has no durable Operation. Its actual scoped call remains inspectable
    /// during domain authorization; it disappears with the invoking callback.
    pub(crate) fn call(&self, context: &ToolExecutionContext) -> Option<Arc<ToolCall>> {
        let entry = self
            .calls
            .lock()
            .ok()?
            .get(&context.operation_id)?
            .upgrade()?;
        (entry.context == *context).then(|| entry.call.clone())
    }
}

pub(crate) type BindCall = dyn Fn(
        &ToolCall,
        &FrozenToolContext,
        &CancellationToken,
    ) -> Result<Box<dyn PreparedToolCall>, ExecutionError>
    + Send
    + Sync;
/// Retain the same frozen directory; adapters with no mutable directory keep their original
/// immutable instance. The closure erases only the generic type, never the selection authority.
pub(crate) fn directory<T: ToolExecutor + ?Sized>(
    selected: Option<Arc<dyn ToolExecutor>>,
    original: Arc<T>,
) -> Arc<BindCall> {
    Arc::new(move |call, context, cancel| match &selected {
        Some(directory) => directory.clone().bind_call(call, context, cancel),
        None => original.clone().bind_call(call, context, cancel),
    })
}

#[derive(Clone)]
pub(crate) struct NestedExecutionScope {
    pub frozen: Arc<FrozenToolContext>,
    pub directory: Arc<BindCall>,
    pub run_cancel: CancellationToken,
}
