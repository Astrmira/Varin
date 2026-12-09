//! Executable tool contributions over the existing composition owner. The declaration owns the
//! external schema and the actual endpoint; all consumers use this same selected directory.
use super::{
    BindingId, BindingSpec, CallLease, CompositionPlan, CompositionRegistry, ModelStepPins,
    PreparedPlan,
};
use crate::execution::*;
use crate::execution_capacity::{AdmissionControlGuard, ExecutionClass};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct ToolDeclaration {
    pub schema: ToolSchema,
    /// Implementation/configuration identity supplied by its existing resource or extension owner.
    pub content_version: String,
    pub implementation: Arc<dyn ToolExecutor>,
}
impl ToolDeclaration {
    pub fn new(schema: ToolSchema, implementation: Arc<dyn ToolExecutor>) -> Self {
        Self {
            content_version: schema.version.clone(),
            schema,
            implementation,
        }
    }
}
struct Endpoint {
    executor: Arc<dyn ToolExecutor>,
}
/// A ready scope-local tool set. Installation and slow preparation remain with capability owners.
pub struct ToolDirectory {
    registry: Arc<Mutex<CompositionRegistry<Endpoint>>>,
    plan: Arc<CompositionPlan<Endpoint>>,
    schemas: Vec<ToolSchema>,
    indexes: HashMap<String, usize>,
}
impl ToolDirectory {
    pub fn assemble(declarations: Vec<ToolDeclaration>) -> Result<Self, ExecutionError> {
        let mut registry = CompositionRegistry::new();
        let (plan, schemas) = publish(&mut registry, 0, declarations)?;
        let indexes = schemas
            .iter()
            .enumerate()
            .map(|(index, schema)| (schema.name.clone(), index))
            .collect();
        Ok(Self {
            registry: Arc::new(Mutex::new(registry)),
            plan,
            schemas,
            indexes,
        })
    }
    /// Publication preserves old request pins. Failed candidates leave the active generation intact.
    pub fn replace(
        &self,
        expected_revision: u64,
        declarations: Vec<ToolDeclaration>,
    ) -> Result<Self, ExecutionError> {
        self.prepare_replacement(expected_revision, declarations)?
            .publish()
    }
    pub fn prepare_replacement(
        &self,
        expected_revision: u64,
        declarations: Vec<ToolDeclaration>,
    ) -> Result<PreparedToolDirectory, ExecutionError> {
        let (plan, schemas) = prepare(
            &mut *self.registry.lock().map_err(failed)?,
            expected_revision,
            declarations,
        )?;
        Ok(PreparedToolDirectory {
            registry: self.registry.clone(),
            plan,
            schemas,
        })
    }
    pub fn revision(&self) -> u64 {
        self.plan.revision()
    }
    pub fn schemas(&self) -> &[ToolSchema] {
        &self.schemas
    }
    pub fn binding_id(&self, name: &str) -> Result<BindingId, ExecutionError> {
        self.plan
            .bind(name)
            .map(|handle| handle.id())
            .map_err(failed)
    }
    pub fn revoke(&self, id: BindingId) -> Result<bool, ExecutionError> {
        Ok(self.registry.lock().map_err(failed)?.revoke(id))
    }
    fn pins(&self, schemas: &[ToolSchema]) -> Result<FrozenDirectory, ExecutionError> {
        for schema in schemas {
            if self
                .indexes
                .get(&schema.name)
                .is_none_or(|index| !self.schemas[*index].same_execution_contract(schema))
            {
                return Err(ExecutionError::new(
                    "stale_tool_schema",
                    "request schema differs from its selected capability",
                ));
            }
        }
        let pins = self
            .plan
            .pin_model_step(schemas.iter().map(|schema| schema.name.as_str()))
            .map_err(failed)?;
        Ok(FrozenDirectory {
            pins,
            schemas: schemas.to_vec(),
        })
    }
}
pub struct PreparedToolDirectory {
    registry: Arc<Mutex<CompositionRegistry<Endpoint>>>,
    plan: PreparedPlan<Endpoint>,
    schemas: Vec<ToolSchema>,
}
impl PreparedToolDirectory {
    pub fn schemas(&self) -> &[ToolSchema] {
        &self.schemas
    }
    pub fn validate(&self) -> Result<(), ExecutionError> {
        self.registry
            .lock()
            .map_err(failed)?
            .validate_candidate(&self.plan)
            .map_err(failed)
    }
    pub fn publish(self) -> Result<ToolDirectory, ExecutionError> {
        let plan = self
            .registry
            .lock()
            .map_err(failed)?
            .publish(self.plan)
            .map_err(failed)?;
        let indexes = self
            .schemas
            .iter()
            .enumerate()
            .map(|(index, schema)| (schema.name.clone(), index))
            .collect();
        Ok(ToolDirectory {
            registry: self.registry,
            plan,
            schemas: self.schemas,
            indexes,
        })
    }
}
fn publish(
    registry: &mut CompositionRegistry<Endpoint>,
    revision: u64,
    declarations: Vec<ToolDeclaration>,
) -> Result<(Arc<CompositionPlan<Endpoint>>, Vec<ToolSchema>), ExecutionError> {
    let (candidate, schemas) = prepare(registry, revision, declarations)?;
    Ok((registry.publish(candidate).map_err(failed)?, schemas))
}
fn prepare(
    registry: &mut CompositionRegistry<Endpoint>,
    revision: u64,
    mut declarations: Vec<ToolDeclaration>,
) -> Result<(PreparedPlan<Endpoint>, Vec<ToolSchema>), ExecutionError> {
    declarations.sort_by(|left, right| left.schema.name.cmp(&right.schema.name));
    let mut schemas = Vec::with_capacity(declarations.len());
    let mut specs = Vec::with_capacity(declarations.len());
    for declaration in declarations {
        let schema = declaration.schema;
        if schema.name.is_empty() || schema.version.is_empty() {
            return Err(ExecutionError::new(
                "invalid_tool_declaration",
                "tool name and schema version are required",
            ));
        }
        let serialized = serde_json::to_value(&schema).map_err(failed)?;
        let endpoint = registry
            .active()
            .bind(&schema.name)
            .ok()
            .filter(|handle| {
                handle.content_version() == declaration.content_version
                    && handle.schema() == &serialized
                    && Arc::ptr_eq(
                        &handle.0.implementation.executor,
                        &declaration.implementation,
                    )
            })
            .map(|handle| handle.0.implementation.clone())
            .unwrap_or_else(|| {
                Arc::new(Endpoint {
                    executor: declaration.implementation,
                })
            });
        specs.push(BindingSpec {
            capability: schema.name.clone(),
            content_version: declaration.content_version,
            schema: serialized,
            implementation: endpoint,
        });
        schemas.push(schema);
    }
    let candidate = registry.prepare(revision, specs).map_err(failed)?;
    Ok((candidate, schemas))
}
struct FrozenDirectory {
    pins: ModelStepPins<Endpoint>,
    schemas: Vec<ToolSchema>,
}
struct SelectedCall {
    lease: CallLease<Endpoint>,
    invocation: Box<dyn PreparedToolCall>,
    _revocation: AdmissionControlGuard,
}
fn selected(
    lease: CallLease<Endpoint>,
    call: &ToolCall,
    context: &FrozenToolContext,
    schemas: &[ToolSchema],
    cancel: &CancellationToken,
) -> Result<Box<dyn PreparedToolCall>, ExecutionError> {
    if !schemas.iter().any(|schema| {
        schema.name == call.name
            && schema.version == call.schema_version
            && context.tools.iter().any(|original| original.name == schema.name && original.version == schema.version)
    }) {
        return Err(ExecutionError::new(
            "stale_tool_schema",
            "tool is absent from the frozen directory",
        ));
    }
    let revocation = lease.watch_revocation(cancel);
    let invocation = lease
        .implementation()
        .map_err(failed)?
        .executor
        .clone()
        .bind_call(call, context, cancel)?;
    Ok(Box::new(SelectedCall {
        lease,
        invocation,
        _revocation: revocation,
    }))
}
impl PreparedToolCall for SelectedCall {
    fn resource_source(&self) -> Option<&crate::catalog::launches::SourceSelection> { self.invocation.resource_source() }
    fn requires_operation(&self) -> bool { self.invocation.requires_operation() }
    fn receipt_persisted(&self, context: &ToolExecutionContext) {
        self.invocation.receipt_persisted(context);
    }

    fn managed_process(&self) -> Option<crate::catalog::managed_process::ManagedProcessKind> {
        self.invocation.managed_process()
    }
    fn executor_owner(&self) -> crate::ExecutorOwner {
        self.invocation.executor_owner()
    }
    fn plan(&self, cancel: &CancellationToken) -> Result<ToolPreparation, ExecutionError> {
        self.lease.validate().map_err(failed)?;
        self.invocation.plan(cancel)
    }
    fn prepare(&self, cancel: &CancellationToken) -> Result<ToolContract, ExecutionError> {
        self.lease.validate().map_err(failed)?;
        self.invocation.prepare(cancel)
    }
    fn execution_class(&self, contract: &ToolContract) -> ExecutionClass {
        self.invocation.execution_class(contract)
    }
    fn supports_policy_read(&self, contract: &ToolContract) -> bool {
        self.lease.validate().is_ok() && self.invocation.supports_policy_read(contract)
    }
    fn watch_admission(
        &self,
        context: &ToolExecutionContext,
        contract: &ToolContract,
        cancel: &CancellationToken,
    ) -> Result<Option<AdmissionControlGuard>, ExecutionError> {
        self.lease.validate().map_err(failed)?;
        self.invocation.watch_admission(context, contract, cancel)
    }
    fn authorize(
        &self,
        context: &ToolExecutionContext,
        contract: &ToolContract,
        cancel: &CancellationToken,
    ) -> Result<(), ExecutionError> {
        self.lease.validate().map_err(failed)?;
        self.invocation.authorize(context, contract, cancel)
    }
    fn execute(
        &self,
        context: &ToolExecutionContext,
        contract: &ToolContract,
        cancel: &CancellationToken,
    ) -> ToolExecutionReceipt {
        if let Err(error) = self.lease.validate() {
            return ToolExecutionReceipt::not_dispatched(error.to_string());
        }
        self.invocation.execute(context, contract, cancel)
    }
}
fn failed(error: impl std::fmt::Display) -> ExecutionError {
    ExecutionError::new("tool_binding_invalid", error.to_string())
}

// The engine uses bind_call once. These result methods also serve direct users of the same
// directory; no wrapper chain or secondary name routing is involved.
macro_rules! directory_executor {
    ($ty:ty, $bind:expr, $freeze:expr) => {
        impl ToolExecutor for $ty {
            fn freeze(
                &self,
                schemas: &[ToolSchema],
            ) -> Result<Option<Arc<dyn ToolExecutor>>, ExecutionError> {
                ($freeze)(self, schemas)
            }
            fn bind_call(
                self: Arc<Self>,
                call: &ToolCall,
                context: &FrozenToolContext,
                cancel: &CancellationToken,
            ) -> Result<Box<dyn PreparedToolCall>, ExecutionError> {
                ($bind)(&self, call, context, cancel)
            }
            fn plan(
                &self,
                call: &ToolCall,
                context: &FrozenToolContext,
                cancel: &CancellationToken,
            ) -> Result<ToolPreparation, ExecutionError> {
                ($bind)(self, call, context, cancel)?.plan(cancel)
            }
            fn prepare(
                &self,
                call: &ToolCall,
                context: &FrozenToolContext,
                cancel: &CancellationToken,
            ) -> Result<ToolContract, ExecutionError> {
                ($bind)(self, call, context, cancel)?.prepare(cancel)
            }
            fn authorize(
                &self,
                _: &ToolExecutionContext,
                _: &ToolCall,
                _: &ToolContract,
                _: &CancellationToken,
            ) -> Result<(), ExecutionError> {
                Err(ExecutionError::new(
                    "prepared_call_required",
                    "bind the directory invocation before authorization",
                ))
            }
            fn execute(
                &self,
                _: &ToolExecutionContext,
                _: &ToolCall,
                _: &ToolContract,
                _: &CancellationToken,
            ) -> ToolCompletion {
                ToolCompletion::NotDispatched {
                    reason: "bind the directory invocation before dispatch".into(),
                    error: None,
                }
            }
        }
    };
}
directory_executor!(
    ToolDirectory,
    |directory: &ToolDirectory,
     call: &ToolCall,
     context: &FrozenToolContext,
     cancel: &CancellationToken| selected(
        directory
            .plan
            .bind(&call.name)
            .map_err(failed)?
            .begin_call()
            .map_err(failed)?,
        call,
        context,
        &directory.schemas,
        cancel
    ),
    |directory: &ToolDirectory, schemas: &[ToolSchema]| Ok(Some(
        Arc::new(directory.pins(schemas)?) as Arc<dyn ToolExecutor>
    ))
);
directory_executor!(
    FrozenDirectory,
    |directory: &FrozenDirectory,
     call: &ToolCall,
     context: &FrozenToolContext,
     cancel: &CancellationToken| selected(
        directory.pins.begin_call(&call.name).map_err(failed)?,
        call,
        context,
        &directory.schemas,
        cancel
    ),
    |_: &FrozenDirectory, _: &[ToolSchema]| Ok(None)
);
