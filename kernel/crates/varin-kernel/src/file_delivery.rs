//! Explicit immutable file delivery to the calling conversation.
use crate::{attachment_tools, host_query::OwnerChannel};
use serde_json::json;
use std::sync::{Arc, Mutex};
use varin_runtime::catalog::attachments::AttachmentSelection;
use varin_runtime::composition::tools::ToolDeclaration;
use varin_runtime::execution::*;
use varin_runtime::output::{OutputBody, OutputPart};
use varin_runtime::{Catalog, Effect, Lifetime, Outcome};

pub(crate) const NAME: &str = "deliver_file";

pub(crate) fn schema() -> ToolSchema {
    let mut selector = attachment_tools::selector_schema()["items"].clone();
    for branch in selector["oneOf"].as_array_mut().expect("attachment selector branches") {
        branch["properties"]["location"] = json!({"type":"string","minLength":1,"description":"Optional location returned by work_locations."});
    }
    ToolSchema { name: NAME.into(), version: "2".into(), requirements: None,
        description: "Give the user a downloadable copy of a file in this chat. Pass the file ref from a read or write, or a path in the current workspace. The delivered version stays fixed. To link it in your reply, use the returned attachment ref as the Markdown destination, e.g. [Download report](file:123).".into(),
        schema: selector, output_schema: None, metadata: None }
}

pub(crate) fn declaration(
    catalog: Arc<Mutex<Catalog>>,
    bridge: Option<OwnerChannel>,
) -> ToolDeclaration {
    ToolDeclaration::new(schema(), Arc::new(Delivery { catalog, bridge }))
}
struct Delivery {
    catalog: Arc<Mutex<Catalog>>,
    bridge: Option<OwnerChannel>,
}

impl ToolExecutor for Delivery {
    fn plan(
        &self,
        call: &ToolCall,
        frozen: &FrozenToolContext,
        cancel: &CancellationToken,
    ) -> Result<ToolPreparation, ExecutionError> {
        self.prepare(call, frozen, cancel)
            .map(ToolPreparation::Ready)
    }
    fn prepare(
        &self,
        call: &ToolCall,
        frozen: &FrozenToolContext,
        _: &CancellationToken,
    ) -> Result<ToolContract, ExecutionError> {
        if call.name != NAME || call.schema_version != "2" || !frozen.selects(&schema()) {
            return Err(ExecutionError::new(
                "stale_tool_schema",
                "File delivery was not selected for this request",
            ));
        }
        AttachmentSelection::from_delivery(call.arguments.clone(), &call.schema_version).map_err(failure)?;
        Ok(ToolContract {
            name: call.name.clone(),
            schema_version: call.schema_version.clone(),
            read_only: false,
            completion: CompletionKind::Result,
            lifetime: Lifetime::Run,
            resources: vec![],
        })
    }
    fn authorize(
        &self,
        context: &ToolExecutionContext,
        call: &ToolCall,
        _: &ToolContract,
        _: &CancellationToken,
    ) -> Result<(), ExecutionError> {
        attachment_tools::authorize_invocation(&self.catalog, context, call).map(|_| ())
    }
    fn execute(
        &self,
        context: &ToolExecutionContext,
        call: &ToolCall,
        _: &ToolContract,
        cancel: &CancellationToken,
    ) -> ToolCompletion {
        let deliver = || {
            let run = self
                .catalog
                .lock()
                .map_err(failure)?
                .run(&context.run_id)
                .map_err(failure)?;
            let selected = AttachmentSelection::from_delivery(call.arguments.clone(), &call.schema_version).map_err(failure)?;
            let prepared = attachment_tools::prepare(
                self.bridge.as_ref(),
                &self.catalog,
                context,
                call,
                &run.thread_id,
                &run.branch_id,
                &[selected],
                cancel,
            )?;
            let parts = prepared
                .attachments
                .into_iter()
                .map(|attachment| OutputPart::Attachment { attachment })
                .collect();
            Ok(ToolCompletion::Result {
                outcome: Outcome::Succeeded,
                effect: Effect::Confirmed,
                content: OutputBody {
                    data: json!({"status":"delivered"}),
                    model_data: None,
                    parts,
                },
            })
        };
        deliver().unwrap_or_else(ToolCompletion::not_dispatched)
    }
}
fn failure(error: impl ToString) -> ExecutionError {
    ExecutionError::new("file_delivery", error.to_string())
}
