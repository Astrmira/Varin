// Generated from kernel/protocol/schema.json. Do not hand-edit.
#![allow(dead_code)]

use crate::model::PathState;
use serde::Deserialize;
use serde_json::Value;

pub(crate) const KERNEL_PROTOCOL_VERSION: u64 = 99;
pub(crate) const KERNEL_MAX_FRAME_BYTES: usize = 16777216;
pub(crate) const KERNEL_REQUEST_WINDOW: usize = 256;
pub(crate) const KERNEL_STREAM_CREDITS: usize = 4;
pub(crate) const KERNEL_INLINE_MAX_BYTES: usize = 262144;
pub(crate) const KERNEL_READ_METHODS: &[&str] = &[
    "runtime.status",
    "runtime.thread.view",
    "runtime.thread.inspectMany",
    "runtime.ownership.resolve",
    "runtime.context.inspection",
    "runtime.thread.inspect",
    "runtime.thread.list",
    "runtime.thread.catalog.list",
    "runtime.run.inspect",
    "runtime.run.failure",
    "runtime.run.scope",
    "runtime.organization.creationDefaults",
    "runtime.organization.receipt",
    "runtime.organization.entry",
    "runtime.organization.read",
    "runtime.plan.contains",
    "runtime.plan.view",
    "runtime.observer.read",
    "runtime.bot.matters.list",
    "runtime.bot.scope.inspect",
    "runtime.bot.session.recent",
    "runtime.admission.inspect",
    "runtime.events.read",
    "runtime.operation.inspect",
    "runtime.operation.calls",
    "runtime.model.presentations",
    "runtime.thread.operations.active",
    "runtime.thread.usage",
    "runtime.usage.summary",
    "runtime.thread.attention.read",
    "runtime.input.list",
    "runtime.input.inspect",
    "runtime.context.inspect",
    "runtime.context_job.list",
    "runtime.context_job.inspect",
    "runtime.model.inspect",
    "runtime.policy.inspect",
    "runtime.followup.list",
    "runtime.goal.list",
    "runtime.launch.inspect",
    "runtime.launch.list",
    "runtime.history.page",
    "runtime.history.body",
    "runtime.thread.tree",
    "runtime.output.media.read",
    "runtime.bot.history.read",
    "runtime.bot.activity.read",
    "runtime.family.list",
    "runtime.family.runs",
    "runtime.family.read",
    "runtime.family.item",
    "runtime.calendar.projects",
    "runtime.calendar.list",
    "runtime.calendar.occurrences",
    "runtime.calendar.pending",
    "runtime.context.observations.sources",
    "runtime.context.observations.importSources",
    "runtime.context.observations.receipt",
    "runtime.context.observations.snapshot",
    "runtime.context.observations.importPosition",
    "runtime.context.observations.read",
    "runtime.knowledge_inference.read",
    "runtime.knowledge_inference.status",
    "runtime.model_text.read",
    "runtime.model_text.status",
    "runtime.memory_work.read",
    "runtime.memory_work.status",
    "runtime.memory_work.list",
    "runtime.computer.scope",
    "runtime.model_reference.agent_source",
    "runtime.model_reference.resolve",
    "runtime.operation.status",
    "runtime.tokenizers.references",
    "runtime.context_job.definition",
    "runtime.child.capabilities",
    "runtime.tools.catalog",
    "runtime.source.tools",
    "runtime.tools.inspect",
    "runtime.child.model.read",
    "runtime.child.dependencies.pending",
    "runtime.child.handoffs",
    "runtime.child.execution.list",
    "runtime.child.execution.for_run",
    "runtime.child.execution.inspect",
    "runtime.child.execution.report.read",
    "runtime.child.report.read",
    "runtime.child.list",
    "runtime.child.for_thread",
    "runtime.child.inspect",
];
pub(crate) const KERNEL_BODY_METHODS: &[&str] = &[
    "runtime.followup.update",
    "runtime.thread.create",
    "runtime.input.submit",
    "runtime.input.receipt",
    "runtime.input.enqueue",
    "runtime.input.edit",
    "runtime.messages.send",
    "runtime.messages.control",
    "runtime.computer.event.accept",
    "runtime.followup.register",
    "runtime.followup.registration.prepare",
    "runtime.followup.arrangement.put",
    "runtime.followup.arrangements.list",
    "runtime.followup.events.receive",
    "runtime.followup.events.receiveDurable",
    "runtime.followup.backlog",
    "runtime.calendar.sync",
    "runtime.calendar.admit",
    "runtime.calendar.prepare",
    "runtime.child.continuation.accept",
    "runtime.child.prepare",
    "runtime.child.source.ready",
    "runtime.tools.ready",
    "runtime.tools.invoke",
    "runtime.launch.mcp.prepare",
    "runtime.launch.policy.prepare",
    "runtime.launch.driver.prepare",
    "runtime.driver.finish",
    "runtime.driver.wait",
    "runtime.driver.context",
    "runtime.driver.cancel",
    "runtime.driver.model",
    "runtime.driver.tool",
    "runtime.driver.checkpoint",
    "runtime.driver.deliver",
    "runtime.driver.receipt",
    "runtime.policy.ready",
    "runtime.question.answer",
    "runtime.permission.open",
    "runtime.permission.consume",
    "storage.putBlob.chunk",
    "storage.record.put",
    "branch.create.append",
    "branch.write.append",
    "file.writeText",
    "text.decode",
    "text.serialize",
    "runtime.tokenizers.count",
];
pub(crate) const KERNEL_CONTROL_METHODS: &[&str] = &[
    "runtime.context.observations.importSources",
    "runtime.context.observations.receipt",
    "runtime.context.observations.snapshot",
    "runtime.context.observations.read",
    "runtime.context.observations.importPosition",
    "runtime.context.observations.sources",
    "workspace.inspect",
    "workspace.release",
    "workspace.close",
    "runtime.thread.usage",
    "runtime.usage.summary",
    "runtime.operation.calls",
    "runtime.model.presentations",
    "runtime.knowledge_inference.finish",
    "runtime.knowledge_inference.cancel",
    "runtime.knowledge_inference.status",
    "runtime.model_text.cancel",
    "runtime.model_text.status",
    "source.authority.seal",
    "source.mcp.holder",
    "source.mcp.delivery",
    "source.script.control",
    "source.external.control",
    "source.authority.release_scope",
    "source.resource.cancel",
    "source.authority.release",
    "runtime.bot.work.pending",
    "runtime.bot.work.admit",
    "runtime.bot.work.hold",
    "runtime.bot.matters.list",
    "runtime.bot.matters.update",
    "runtime.bot.scope.inspect",
    "runtime.bot.session.recent",
    "runtime.bot.gate.publish",
    "runtime.bot.thread.create",
    "runtime.bot.entry.resolve",
    "runtime.bot.scope.suspend",
    "runtime.bot.scope.status",
    "runtime.bot.scope.resume",
    "runtime.inference.session",
    "runtime.inference.receipt_pending",
    "runtime.inference.dispatch",
    "runtime.inference.status",
    "runtime.mcp.interaction.inspect",
    "runtime.mcp.interaction.delivery.released",
    "runtime.mcp.interaction.pending",
    "runtime.mcp.interaction.response.begin",
    "runtime.mcp.interaction.response.settle",
    "runtime.mcp.interaction.close",
    "runtime.mcp.interaction.complete",
    "runtime.mcp.interaction.release_source",
    "runtime.computer.event.cancel",
    "runtime.computer.request.cancel",
    "runtime.computer.request.reconcile",
    "runtime.followup.registrations.pending",
    "runtime.followup.registration.cancel",
    "runtime.operation.status",
    "runtime.child.cancel",
    "runtime.child.capabilities",
    "runtime.context_job.definition",
    "runtime.source.tools",
    "runtime.tools.catalog",
    "runtime.tree.cancel",
    "runtime.goal.control",
    "runtime.followup.control",
    "runtime.followup.files",
    "runtime.followup.file.release",
    "runtime.policy.select",
    "runtime.policy.cancel",
    "runtime.policy.fail",
    "runtime.policy.inspect",
    "kernel.handshake",
    "kernel.ping",
    "kernel.shutdown",
    "authority.grant.revoke",
    "authority.grant.retire",
    "runtime.status",
    "runtime.park.reserve",
    "runtime.park.release",
    "runtime.inbox.reconcile",
    "runtime.inbox.rejections",
    "runtime.inbox.dismiss",
    "runtime.tools.select",
    "runtime.run.inspect",
    "runtime.run.failure",
    "runtime.run.scope",
    "runtime.run.cancel",
    "runtime.run.resume",
    "runtime.operation.inspect",
    "runtime.operation.cancel",
    "runtime.process.access",
    "process.interaction.inspect",
    "runtime.input.cancel",
    "runtime.input.sendNow",
    "runtime.input.inspect",
    "runtime.admission.inspect",
    "process.inspect",
    "process.kill",
    "process.resize",
    "process.release",
    "process.subscription.ack",
    "process.subscription.unsubscribe",
    "runtime.calendar.occurrence.control",
    "runtime.calendar.calculation.retry",
];
pub(crate) const KERNEL_CONTROL_RESPONSE_METHODS: &[&str] = &[
    "runtime.driver.finish",
    "runtime.context.observations.importSources",
    "runtime.context.observations.capture",
    "runtime.context.observations.receipt",
    "runtime.context.observations.snapshot",
    "runtime.context.observations.importPosition",
    "runtime.context.observations.import",
    "runtime.context.observations.sources",
    "runtime.context.observations.admit",
    "workspace.inspect",
    "workspace.release",
    "workspace.close",
    "runtime.thread.usage",
    "runtime.usage.summary",
    "runtime.operation.calls",
    "runtime.model.presentations",
    "source.authority.seal",
    "source.mcp.holder",
    "source.mcp.delivery",
    "source.authority.release_scope",
    "source.resource.cancel",
    "source.authority.release",
    "runtime.bot.work.pending",
    "runtime.bot.work.admit",
    "runtime.bot.work.hold",
    "runtime.bot.matters.list",
    "runtime.bot.matters.update",
    "runtime.bot.scope.inspect",
    "runtime.bot.session.recent",
    "runtime.bot.gate.publish",
    "runtime.bot.thread.create",
    "runtime.bot.entry.resolve",
    "runtime.bot.scope.suspend",
    "runtime.bot.scope.status",
    "runtime.bot.scope.resume",
    "runtime.inference.session",
    "runtime.knowledge_inference.admit",
    "runtime.knowledge_inference.read",
    "runtime.knowledge_inference.status",
    "runtime.knowledge_inference.cancel",
    "runtime.knowledge_inference.finish",
    "runtime.model_text.admit",
    "runtime.model_text.read",
    "runtime.model_text.status",
    "runtime.model_text.cancel",
    "runtime.inference.generate",
    "runtime.inference.receipt_pending",
    "runtime.inference.admit",
    "runtime.inference.dispatch",
    "runtime.inference.status",
    "runtime.inference.settle",
    "runtime.mcp.interaction.inspect",
    "runtime.mcp.interaction.delivery.released",
    "runtime.mcp.interaction.pending",
    "runtime.mcp.interaction.response.begin",
    "runtime.mcp.interaction.response.settle",
    "runtime.mcp.interaction.close",
    "runtime.mcp.interaction.complete",
    "runtime.mcp.interaction.release_source",
    "runtime.computer.event.cancel",
    "runtime.computer.request.cancel",
    "runtime.computer.request.reconcile",
    "runtime.followup.registrations.pending",
    "runtime.followup.registration.cancel",
    "runtime.operation.status",
    "runtime.child.cancel",
    "runtime.child.capabilities",
    "runtime.context_job.definition",
    "runtime.source.tools",
    "runtime.tools.catalog",
    "runtime.tree.cancel",
    "runtime.goal.control",
    "runtime.followup.control",
    "runtime.followup.files",
    "runtime.followup.file.release",
    "runtime.policy.select",
    "runtime.policy.cancel",
    "runtime.policy.fail",
    "runtime.policy.inspect",
    "kernel.handshake",
    "kernel.ping",
    "kernel.shutdown",
    "authority.grant.revoke",
    "authority.grant.retire",
    "runtime.status",
    "runtime.tools.select",
    "runtime.run.scope",
    "runtime.run.cancel",
    "runtime.run.resume",
    "runtime.operation.cancel",
    "runtime.process.access",
    "process.interaction.inspect",
    "process.kill",
    "process.resize",
    "process.release",
    "process.subscription.ack",
    "process.subscription.unsubscribe",
    "runtime.calendar.occurrence.control",
    "runtime.calendar.calculation.retry",
];
pub(crate) const KERNEL_DEFERRED_RESPONSE_METHODS: &[&str] = &[
    "runtime.driver.model",
    "runtime.driver.tool",
    "runtime.driver.wait",
    "process.write",
    "process.resize",
    "runtime.tools.invoke",
    "file.lease.wait",
];
pub(crate) const KERNEL_INPUT_ORDER_PARAMS: &[(&str, &str)] = &[
    ("runtime.child.user.receipt", "branchId"),
    ("runtime.child.user.accept", "branchId"),
    ("runtime.thread.create", "branchId"),
    ("runtime.branch.fork", "branchId"),
    ("runtime.branch.navigate", "branchId"),
    ("runtime.input.submit", "branchId"),
    ("runtime.input.enqueue", "branchId"),
    ("runtime.input.edit", "inputId"),
    ("runtime.input.sendNow", "inputId"),
];
pub(crate) const KERNEL_RUNTIME_DATA_METHODS: &[&str] = &[
    "runtime.model_reference.export",
    "runtime.driver.finish",
    "runtime.driver.wait",
    "runtime.driver.context",
    "runtime.driver.cancel",
    "runtime.driver.model",
    "runtime.driver.tool",
    "runtime.driver.checkpoint",
    "runtime.driver.deliver",
    "runtime.driver.receipt",
    "runtime.context.observations.capture",
    "runtime.context.observations.import",
    "runtime.context.observations.admit",
    "runtime.knowledge_inference.admit",
    "runtime.knowledge_inference.read",
    "runtime.model_text.admit",
    "runtime.model_text.read",
    "runtime.memory_work.admit",
    "runtime.memory_work.read",
    "runtime.memory_work.status",
    "runtime.memory_work.list",
    "runtime.memory_work.update",
    "runtime.inference.generate",
    "runtime.inference.admit",
    "runtime.inference.settle",
    "runtime.mcp.sampling.review_output",
    "runtime.mcp.sampling.review_request",
    "runtime.mcp.sampling.generate",
    "runtime.mcp.interaction.open",
    "runtime.mcp.interaction.error.open",
    "runtime.mcp.interaction.list",
    "runtime.mcp.interaction.read",
    "runtime.mcp.interaction.respond",
    "runtime.tools.invoke",
    "runtime.history.body",
    "runtime.output.media.read",
];

#[derive(Clone, Debug, Deserialize)]
#[serde(transparent)]
pub(crate) struct RequiredNullable<T>(pub(crate) Option<T>);

fn required_nullable<'de, D, T>(deserializer: D) -> Result<RequiredNullable<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    RequiredNullable::<T>::deserialize(deserializer)
}

fn present_nullable<'de, D, T>(deserializer: D) -> Result<Option<RequiredNullable<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    RequiredNullable::<T>::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputSubmitParams {
    pub(crate) expected_workspace_revision: Option<i64>,
    pub(crate) input_preparation:
        Option<varin_runtime::catalog::resources::InputResourcePreparation>,
    pub(crate) expected_context_checkpoint: Option<String>,
    pub(crate) initial_context: Option<InitialContext>,
    pub(crate) launch: Option<SubmitLaunch>,
    pub(crate) key: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_head: RequiredNullable<String>,
    pub(crate) input: Value,
    pub(crate) configuration: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OrganizationCommandParams {
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) principal_id: RequiredNullable<String>,
    pub(crate) command: varin_runtime::catalog::organization::OrganizationCommand,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ThreadParams {
    pub(crate) thread_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OrganizationInitializeParams {
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) principal_id: RequiredNullable<String>,
    pub(crate) initial: varin_runtime::catalog::organization::OrganizationInitialization,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OrganizationInvocationParams {
    pub(crate) run_id: String,
    pub(crate) origin: varin_runtime::execution::ToolOrigin,
    pub(crate) call_id: String,
    pub(crate) operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OrganizationReadParams {
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) principal_id: RequiredNullable<String>,
    pub(crate) query: varin_runtime::catalog::organization::OrganizationQuery,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OrganizationEntryParams {
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) principal_id: RequiredNullable<String>,
    pub(crate) conversation: varin_runtime::catalog::organization::ConversationRef,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelReferenceExportParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) head_id: RequiredNullable<String>,
    pub(crate) item_ids: Vec<String>,
    pub(crate) include_tools: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelAgentSourceParams {
    pub(crate) run_id: String,
    pub(crate) identity: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelReferenceFileStateParams {
    pub(crate) read_version: Option<String>,
    pub(crate) source: LaunchSource,
    pub(crate) path: String,
    pub(crate) root_id: Option<RequiredNullable<String>>,
    pub(crate) state: PathState,
    pub(crate) expected_read_version: Option<RequiredNullable<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelReferenceRegisterParams {
    pub(crate) kind: varin_runtime::catalog::model_references::ReferenceKind,
    pub(crate) owner: String,
    pub(crate) target: Value,
    pub(crate) holder: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelReferenceResolveParams {
    pub(crate) kind: varin_runtime::catalog::model_references::ReferenceKind,
    pub(crate) reference: String,
    pub(crate) holder_run_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelReferenceTargetParams {
    pub(crate) operation_id: String,
    pub(crate) purpose: String,
    pub(crate) original: Value,
    pub(crate) target: Option<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelTextEncodingsParams {}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelTextDecodeParams {
    pub(crate) bytes_base64: String,
    pub(crate) encoding: Option<String>,
    pub(crate) default_encoding: Option<String>,
    pub(crate) include_content: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelTextSerializeParams {
    pub(crate) content: String,
    pub(crate) source_bytes_base64: Option<String>,
    pub(crate) source_format: Option<crate::text::Format>,
    pub(crate) target_format: Option<KernelTextTargetFormat>,
    pub(crate) normalize_line_endings: Option<bool>,
    pub(crate) edits: Option<Vec<KernelTextEdit>>,
}

pub(crate) type FollowupEventAttachmentReadParams =
    varin_runtime::catalog::followups::EventAttachmentReadInput;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EventTransportKey {
    pub(crate) principal_id: String,
    pub(crate) client_id: String,
    pub(crate) coordinator_host_id: String,
    pub(crate) subscription_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupSourceRoute {
    pub(crate) external_conversation_id: Option<RequiredNullable<String>>,
    pub(crate) followup_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) object_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) sender_id: Option<RequiredNullable<String>>,
    pub(crate) user_input: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupSourceRouteListParams {
    pub(crate) followup_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupSourceRouteRemove {
    pub(crate) followup_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) object_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EventTransportBind {
    pub(crate) key: varin_runtime::catalog::followups::EventTransportKey,
    pub(crate) source: varin_runtime::catalog::followups::PluginEventSource,
    pub(crate) state: varin_runtime::catalog::followups::EventTransportState,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EventTransportRead {
    pub(crate) generation: i64,
    pub(crate) key: varin_runtime::catalog::followups::EventTransportKey,
    pub(crate) max_events: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EventTransportAck {
    pub(crate) generation: i64,
    pub(crate) key: varin_runtime::catalog::followups::EventTransportKey,
    pub(crate) through_cursor: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EventTransportAccess {
    pub(crate) key: varin_runtime::catalog::followups::EventTransportKey,
    pub(crate) generation: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelEmptyParams {}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupEventSourceIdentity {
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) principal_id: RequiredNullable<String>,
    pub(crate) source: varin_runtime::catalog::followups::PluginEventSource,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupArrangementListParams {
    pub(crate) bot_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) principal_id: RequiredNullable<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupArrangementPutParams {
    pub(crate) first_contact:
        Option<RequiredNullable<varin_runtime::catalog::followups::FirstContactPolicy>>,
    pub(crate) external_conversation_id: Option<RequiredNullable<String>>,
    pub(crate) key: String,
    pub(crate) expected_revision: Option<i64>,
    pub(crate) bot_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) name: String,
    pub(crate) instruction: String,
    pub(crate) source: varin_runtime::catalog::followups::PluginEventSource,
    pub(crate) filter: Value,
    pub(crate) timing: varin_runtime::catalog::followups::EventTiming,
    pub(crate) repeat: Option<varin_runtime::catalog::followups::FollowupRepeat>,
    pub(crate) source_run_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupEventReceiveParams {
    pub(crate) identity: varin_runtime::catalog::followups::EventSourceIdentity,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_cursor: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) next_cursor: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) status: RequiredNullable<varin_runtime::catalog::followups::EventSourceStatus>,
    pub(crate) events: Vec<varin_runtime::catalog::followups::PluginEventInput>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupEventSourceStatusParams {
    pub(crate) identity: varin_runtime::catalog::followups::EventSourceIdentity,
    pub(crate) status: varin_runtime::catalog::followups::EventSourceStatus,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupBacklogParams {
    pub(crate) followup_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) action: varin_runtime::catalog::followups::EventBacklogAction,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationImportSources {}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationCaptureBatch {
    pub(crate) owner: varin_runtime::catalog::context_observations::ContextObservationSource,
    pub(crate) captures:
        Vec<varin_runtime::catalog::context_observations::ContextObservationCapture>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationReceiptLookup {
    pub(crate) owner: varin_runtime::catalog::context_observations::ContextObservationSource,
    pub(crate) capture_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationSnapshot {
    pub(crate) run_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationRead {
    pub(crate) run_id: String,
    pub(crate) id: String,
    pub(crate) offset: Option<i64>,
    pub(crate) limit: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationImportPosition {
    pub(crate) owner: varin_runtime::catalog::context_observations::ContextObservationSource,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationImport {
    pub(crate) owner: varin_runtime::catalog::context_observations::ContextObservationSource,
    pub(crate) after_id: i64,
    pub(crate) through_id: i64,
    pub(crate) events: Vec<varin_runtime::catalog::context_observations::ContextObservationFact>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationSources {
    pub(crate) run_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationAdmit {
    pub(crate) owner: varin_runtime::catalog::context_observations::ContextObservationSource,
    pub(crate) events: Vec<varin_runtime::catalog::context_observations::ContextObservationFact>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelAdaptersRetainParams {
    pub(crate) binding_id: String,
    pub(crate) lease_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelAdaptersReleaseParams {
    pub(crate) lease_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelAdaptersPublishParams {
    pub(crate) expected_revision: i64,
    pub(crate) adapters: Vec<ModelAdapterContribution>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelAdaptersRevokeParams {
    pub(crate) binding_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupFilePrepareParams {
    pub(crate) coordinator_host_id: String,
    pub(crate) repeat: Option<varin_runtime::catalog::followups::FollowupRepeat>,
    pub(crate) key: String,
    pub(crate) run_id: String,
    pub(crate) trigger: varin_runtime::catalog::followups::FollowupRegistrationTrigger,
    pub(crate) instruction: String,
}

pub(crate) type SourceReadScopeParams = crate::source_resources::SourceReadScopeParams;

pub(crate) type SourceFileObservationParams = crate::source_resources::SourceFileObservationParams;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotScopeSuspension {
    pub(crate) bot_id: String,
    pub(crate) profile_revision: i64,
    pub(crate) activity_operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotWorkHoldParams {
    pub(crate) input_id: String,
    pub(crate) revision: i64,
    pub(crate) reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotWorkPendingParams {
    pub(crate) inactivity_minutes: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotWorkAdmitParams {
    pub(crate) work: varin_runtime::catalog::bot_work::ColdBotWork,
    pub(crate) configuration: Value,
    pub(crate) launch: SubmitLaunch,
    pub(crate) initial_context: InitialContext,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotScopeParams {
    #[serde(default, deserialize_with = "present_nullable")]
    pub(crate) principal_id: Option<RequiredNullable<String>>,
    pub(crate) bot_id: String,
    pub(crate) history_only: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotMatterUpdate {
    #[serde(default, deserialize_with = "present_nullable")]
    pub(crate) principal_id: Option<RequiredNullable<String>>,
    pub(crate) bot_id: String,
    pub(crate) key: String,
    pub(crate) expected_revision: i64,
    pub(crate) matter: varin_runtime::catalog::bot_work::BotMatter,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotHistoryReadParams {
    #[serde(default, deserialize_with = "present_nullable")]
    pub(crate) principal_id: Option<RequiredNullable<String>>,
    pub(crate) bot_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) head_id: String,
    pub(crate) item_id: String,
    pub(crate) item_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotActivityParams {
    #[serde(default, deserialize_with = "present_nullable")]
    pub(crate) principal_id: Option<RequiredNullable<String>>,
    pub(crate) bot_id: String,
    pub(crate) before: Option<i64>,
    pub(crate) limit: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotExecutionGate {
    pub(crate) bot_id: String,
    pub(crate) profile_revision: i64,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) activity_operation_id: RequiredNullable<String>,
    pub(crate) permitted: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotMemoryPolicyParams {
    pub(crate) thread_id: String,
    pub(crate) settings: Option<BotMemorySettings>,
    pub(crate) imported: Option<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotMemoryScheduleParams {
    pub(crate) branch_id: Option<String>,
    pub(crate) activity_at: Option<i64>,
    pub(crate) target: Option<String>,
    pub(crate) completed: Option<String>,
    pub(crate) reviewed_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotThreadCreateParams {
    pub(crate) bot_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) organization: Option<varin_runtime::catalog::organization::Placement>,
    #[serde(default, deserialize_with = "present_nullable")]
    pub(crate) principal_id: Option<RequiredNullable<String>>,
    pub(crate) creation_defaults: Option<varin_runtime::catalog::organization::CreationDefaults>,
    pub(crate) memory: Option<BotMemorySettings>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MemoryWorkAdmit {
    pub(crate) key: String,
    pub(crate) scope_id: String,
    pub(crate) mode: varin_runtime::catalog::memory_work::MemoryWorkMode,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) claims: Vec<varin_runtime::catalog::memory_work::MemoryWorkClaim>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) retry_of: RequiredNullable<String>,
    pub(crate) recipe: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MemoryWorkReadParams {
    pub(crate) work_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MemoryWorkListParams {
    pub(crate) scope_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MemoryWorkUpdate {
    pub(crate) work_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) expected_revision: i64,
    pub(crate) action: varin_runtime::catalog::memory_work::MemoryWorkAction,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InferenceReceiptPendingParams {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) request_started: RequiredNullable<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InferenceAdmitParams {
    pub(crate) parent_operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) ordinal: i64,
    pub(crate) binding: varin_runtime::catalog::inference::InferenceBinding,
    pub(crate) request: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KnowledgeInferenceAdmit {
    pub(crate) key: String,
    pub(crate) scope_id: String,
    pub(crate) purpose: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) recipe: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KnowledgeInferenceReadParams {
    pub(crate) operation_id: String,
    pub(crate) allow_missing: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KnowledgeInferenceFinish {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) succeeded: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelTextAdmit {
    pub(crate) key: String,
    pub(crate) request_fingerprint: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) retry_of: RequiredNullable<String>,
    pub(crate) generation: varin_runtime::catalog::inference::generation::InferenceGenerateParams,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelTextReadParams {
    pub(crate) request_id: String,
    pub(crate) allow_missing: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InferenceGenerateParams {
    pub(crate) parent_operation_id: String,
    pub(crate) caller_owner: varin_runtime::ExecutorOwner,
    pub(crate) ordinal: i64,
    pub(crate) configuration: ModelSessionConfiguration,
    pub(crate) credential_scope: CredentialScope,
    pub(crate) purpose: String,
    pub(crate) system_prompt: String,
    pub(crate) user: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InferenceSessionParams {
    pub(crate) parent_operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InferenceOwnerParams {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InferenceSettleParams {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) receipt: varin_runtime::catalog::inference::InferenceReceipt,
    pub(crate) response: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionReadParams {
    pub(crate) operation_id: String,
    pub(crate) interaction_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionControlParams {
    pub(crate) binding: varin_runtime::catalog::mcp_interactions::McpInteractionBinding,
    pub(crate) interaction_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpSamplingOutputReviewParams {
    pub(crate) operation_id: String,
    pub(crate) interaction_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) action: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpSamplingRequestReviewParams {
    pub(crate) operation_id: String,
    pub(crate) interaction_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) action: String,
    pub(crate) edited_request: Option<std::collections::BTreeMap<String, Value>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpSamplingGenerateParams {
    pub(crate) operation_id: String,
    pub(crate) interaction_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) edited_request: std::collections::BTreeMap<String, Value>,
    pub(crate) configuration: ModelSessionConfiguration,
    pub(crate) credential_scope: Option<CredentialScope>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionOpenParams {
    pub(crate) id: String,
    pub(crate) binding: varin_runtime::catalog::mcp_interactions::McpInteractionBinding,
    pub(crate) mode: varin_runtime::McpInteractionMode,
    pub(crate) request: std::collections::BTreeMap<String, Value>,
    pub(crate) presentation: serde_json::Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionErrorOpenParams {
    pub(crate) items: Vec<McpInteractionErrorItem>,
    pub(crate) request: std::collections::BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionListParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionRespondParams {
    pub(crate) operation_id: String,
    pub(crate) interaction_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) response: serde_json::Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionSettleParams {
    pub(crate) binding: varin_runtime::catalog::mcp_interactions::McpInteractionBinding,
    pub(crate) interaction_id: String,
    pub(crate) delivery: varin_runtime::McpInteractionDelivery,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionCloseParams {
    pub(crate) binding: varin_runtime::catalog::mcp_interactions::McpInteractionBinding,
    pub(crate) interaction_id: String,
    pub(crate) availability: varin_runtime::McpInteractionAvailability,
    pub(crate) problem: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RunParams {
    pub(crate) run_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelExternalCommandParams {
    pub(crate) command: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ManagedProcessTerminalParams {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) tool_binding: Option<Value>,
    pub(crate) callbacks_stopped: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ManagedProcessCellParams {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) environment_id: String,
    pub(crate) closing: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ManagedProcessAcceptParams {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) tool_binding: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ManagedProcessBeginParams {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) node: varin_runtime::catalog::managed_process::NodeBinding,
    pub(crate) prepared_source: Option<LaunchSource>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerEventCommand {
    pub(crate) fact: varin_runtime::catalog::computer_events::ComputerEventFact,
    pub(crate) label: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerEventCancellation {
    pub(crate) id: String,
    pub(crate) execution: varin_runtime::catalog::computer_requests::ComputerExecution,
    pub(crate) desktop_id: String,
    pub(crate) pending_event_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerRequestCreateParams {
    pub(crate) operation_id: String,
    pub(crate) desktop_id: String,
    pub(crate) access: varin_runtime::catalog::computer_requests::ComputerAccess,
    pub(crate) reason: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerRequestListParams {
    pub(crate) root_thread_id: Option<String>,
    pub(crate) root_branch_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerDecisionBeginParams {
    pub(crate) request_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) actor: varin_runtime::catalog::computer_requests::ComputerDecisionActor,
    pub(crate) approved: bool,
    pub(crate) host_epoch: String,
    pub(crate) assignment_id: String,
    pub(crate) reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerDecisionSettleParams {
    pub(crate) request_id: String,
    pub(crate) claim: varin_runtime::catalog::computer_requests::ComputerDecisionClaim,
    pub(crate) status: varin_runtime::catalog::computer_requests::ComputerRequestStatus,
    pub(crate) reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerRequestCancelParams {
    pub(crate) target: varin_runtime::catalog::computer_requests::ComputerRequestCancelTarget,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerRequestReconcileParams {
    pub(crate) host_epoch: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerRequestWaitParams {
    pub(crate) operation_id: String,
    pub(crate) request_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NestedToolInspectParams {
    pub(crate) parent_operation_id: String,
    pub(crate) executor_owner: varin_runtime::ExecutorOwner,
    pub(crate) name: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NestedToolInvokeParams {
    pub(crate) parent_operation_id: String,
    pub(crate) executor_owner: varin_runtime::ExecutorOwner,
    pub(crate) call: varin_runtime::execution::NestedToolInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ComputerScopeParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) run_id: Option<String>,
    pub(crate) operation_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ResearchScopeParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) source_run_id: Option<String>,
    pub(crate) operation_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobBeginParams {
    pub(crate) binding: varin_runtime::catalog::host_jobs::HostJobBinding,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodeExchangeQueueParams {
    pub(crate) binding: varin_runtime::catalog::host_jobs::HostJobBinding,
    pub(crate) payload: Value,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) after_current: bool,
    pub(crate) external_operation_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodeExchangeControlParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) operation_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) action: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OperationParams {
    pub(crate) operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobUserParams {
    pub(crate) subject_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) source_run_id: String,
    pub(crate) key: String,
    pub(crate) domain: String,
    pub(crate) domain_version: i64,
    pub(crate) request: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobAcceptParams {
    pub(crate) binding: varin_runtime::catalog::host_jobs::HostJobBinding,
    pub(crate) content: varin_runtime::output::OutputBody<varin_runtime::output::IncomingMedia>,
    pub(crate) task: Option<varin_runtime::catalog::host_jobs::McpTaskState>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobDeferredAcceptParams {
    pub(crate) binding: varin_runtime::catalog::host_jobs::HostJobBinding,
    pub(crate) request: Value,
    pub(crate) reconciles: Option<bool>,
    pub(crate) rule: Option<Value>,
    pub(crate) attachments: Option<Vec<varin_runtime::catalog::attachments::Attachment>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobDeferredRuleInspectParams {
    pub(crate) operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobDeferredRuleSetParams {
    pub(crate) operation_id: String,
    pub(crate) expected_revision: Option<i64>,
    pub(crate) enabled: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DeferredArtifactFreezeParams {
    pub(crate) selections: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DeferredArtifactRestoreParams {
    pub(crate) run_id: String,
    pub(crate) selections: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobTerminalParams {
    pub(crate) binding: varin_runtime::catalog::host_jobs::HostJobBinding,
    pub(crate) outcome: varin_runtime::Outcome,
    pub(crate) effect: varin_runtime::Effect,
    pub(crate) content: varin_runtime::output::OutputBody<varin_runtime::output::IncomingMedia>,
    pub(crate) executor_stopped: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobObserveParams {
    pub(crate) operation_id: String,
    pub(crate) target_operation_id: String,
    pub(crate) mode: Option<varin_runtime::HostJobWaitMode>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarSyncParams {
    pub(crate) project_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_revision: RequiredNullable<i64>,
    pub(crate) definitions: Vec<varin_runtime::catalog::calendar::DefinitionInput>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarProjectParams {
    pub(crate) project_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarDefinitionParams {
    pub(crate) definition_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarRunParams {
    pub(crate) definition_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) key: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarOccurrenceParams {
    pub(crate) occurrence_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarOccurrenceControlParams {
    pub(crate) occurrence_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) action: varin_runtime::catalog::calendar::OccurrenceControlAction,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarCalculatedParams {
    pub(crate) calculation: varin_runtime::catalog::calendar::Calculation,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) result: RequiredNullable<varin_runtime::catalog::calendar::CalculationResult>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) failure_code: RequiredNullable<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarAdmitParams {
    pub(crate) occurrence_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) owner_epoch: i64,
    pub(crate) source_preparation:
        Option<varin_runtime::catalog::calendar::SourcePreparationBinding>,
    pub(crate) configuration: Value,
    pub(crate) launch: SubmitLaunch,
    pub(crate) initial_context: InitialContext,
    pub(crate) input_preparation:
        Option<varin_runtime::catalog::resources::InputResourcePreparation>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarPreparationFailedParams {
    pub(crate) occurrence_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) owner_epoch: i64,
    pub(crate) failure_code: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CalendarCalculationRetryParams {
    pub(crate) definition_id: String,
    pub(crate) expected_revision: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GoalStartParams {
    pub(crate) key: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) run_id: String,
    pub(crate) objective: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) budget: RequiredNullable<varin_runtime::catalog::goals::GoalBudget>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GoalUpdateParams {
    pub(crate) goal_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) objective: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) budget: RequiredNullable<varin_runtime::catalog::goals::GoalBudget>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GoalControlParams {
    pub(crate) goal_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) action: varin_runtime::catalog::goals::GoalControlAction,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ResourceRefreshParams {
    pub(crate) branch_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) context: InitialContext,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ResourceSnapshotParams {
    pub(crate) activation_id: Option<String>,
    pub(crate) run_id: String,
    pub(crate) origin: varin_runtime::execution::ToolOrigin,
    pub(crate) call_id: String,
    pub(crate) resource_checkpoint_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupPendingParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) after: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupRegistrationCancelParams {
    pub(crate) key: String,
    pub(crate) run_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupRegisterAdmissionParams {
    pub(crate) repeat: Option<varin_runtime::catalog::followups::FollowupRepeat>,
    pub(crate) key: String,
    pub(crate) run_id: String,
    pub(crate) trigger: varin_runtime::catalog::followups::FollowupRegistrationTrigger,
    pub(crate) instruction: String,
    pub(crate) file_authority: Option<crate::file_observation::Admission>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupFilesParams {
    pub(crate) after: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupMetricWorksParams {
    pub(crate) after: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupMetricObserveParams {
    pub(crate) key: varin_runtime::catalog::followups::FollowupResearchKey,
    pub(crate) expected: varin_runtime::catalog::followups::FollowupMetricState,
    pub(crate) snapshot: varin_runtime::catalog::followups::FollowupMetricSnapshot,
    pub(crate) gap: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupResearchWorksParams {
    pub(crate) after: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupResearchObserveParams {
    pub(crate) key: varin_runtime::catalog::followups::FollowupResearchKey,
    pub(crate) evidence: varin_runtime::catalog::followups::FollowupLeafEvidence,
    pub(crate) content: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupLogObserveParams {
    pub(crate) key: varin_runtime::catalog::followups::FollowupResearchKey,
    pub(crate) binding: varin_runtime::catalog::host_jobs::HostJobBinding,
    pub(crate) expected: varin_runtime::catalog::followups::FollowupLogState,
    pub(crate) next: varin_runtime::catalog::followups::FollowupLogState,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) evidence: RequiredNullable<varin_runtime::catalog::followups::FollowupLogEvidence>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupFileObserveParams {
    pub(crate) followup_id: String,
    pub(crate) generation: i64,
    pub(crate) source_index: i64,
    pub(crate) receipt_id: String,
    pub(crate) observation_revision: i64,
    pub(crate) reopen: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupFileReleaseParams {
    pub(crate) followup_id: String,
    pub(crate) generation: i64,
    pub(crate) source_index: i64,
    pub(crate) receipt_id: String,
    pub(crate) observation_revision: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupGetParams {
    pub(crate) followup_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupOccurrencesParams {
    pub(crate) followup_id: String,
    pub(crate) after: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupOccurrenceGetParams {
    pub(crate) followup_id: String,
    pub(crate) occurrence_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupUpdateParams {
    pub(crate) followup_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) instruction: String,
    pub(crate) at_ms: Option<i64>,
    pub(crate) file_condition: Option<varin_runtime::catalog::followups::FileCondition>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FollowupControlParams {
    pub(crate) followup_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) action: varin_runtime::FollowupControlAction,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RecoveryRangeParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) entry_id: String,
    pub(crate) expected_head_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RecoveryLabelsParams {
    pub(crate) thread_id: String,
    pub(crate) run_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NavigationSelectParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) entry_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NavigationParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) key: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_head_id: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) target_head_id: RequiredNullable<String>,
    pub(crate) undo_of: Option<String>,
    pub(crate) preserved_plan: Option<PlanForkCaptureParams>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NavigationReceiptParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) key: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OperationInspectParams {
    pub(crate) operation_id: String,
    pub(crate) allow_missing: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BranchForkParams {
    pub(crate) source_branch_id: String,
    pub(crate) branch_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) head_id: RequiredNullable<String>,
    pub(crate) plan_capture: Option<PlanForkCaptureParams>,
}

pub(crate) type BranchDeleteParams = varin_runtime::catalog::threads::BranchDelete;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlanViewParams {
    pub(crate) branch_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) head_id: RequiredNullable<String>,
    pub(crate) current: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlanContainsParams {
    pub(crate) branch_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) head_id: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) candidate_head_id: RequiredNullable<String>,
    pub(crate) cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextJobPreviewParams {
    pub(crate) summary_recipe: varin_runtime::context_job::ContextSummaryRecipe,
    pub(crate) owner_run_id: Option<String>,
    pub(crate) personalization: Option<ContextPersonalization>,
    pub(crate) key: String,
    pub(crate) branch_id: String,
    pub(crate) through_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) effective_system_prompt: String,
    pub(crate) instruction_sources: Vec<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) memory_checkpoint: RequiredNullable<String>,
    pub(crate) configuration: Value,
    pub(crate) credential_scope: Option<CredentialScope>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextJobCreateParams {
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) compaction: RequiredNullable<varin_runtime::context_job::ContextCompactionCandidate>,
    pub(crate) summary_recipe: varin_runtime::context_job::ContextSummaryRecipe,
    pub(crate) owner_run_id: Option<String>,
    pub(crate) personalization: Option<ContextPersonalization>,
    pub(crate) key: String,
    pub(crate) branch_id: String,
    pub(crate) through_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) effective_system_prompt: String,
    pub(crate) instruction_sources: Vec<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) memory_checkpoint: RequiredNullable<String>,
    pub(crate) configuration: Value,
    pub(crate) credential_scope: Option<CredentialScope>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HistoryParams {
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextInspectParams {
    pub(crate) branch_id: String,
    pub(crate) checkpoint_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextRefreshParams {
    pub(crate) branch_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) context: InitialContext,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HistoryPageParams {
    pub(crate) branch_id: String,
    pub(crate) head_id: Option<String>,
    pub(crate) before_id: Option<String>,
    pub(crate) after_id: Option<String>,
    pub(crate) limit: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConversationTreeParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HistoryBodyParams {
    pub(crate) item_id: String,
    pub(crate) chunk_index: i64,
}

pub(crate) type MediaReadParams = varin_runtime::output::MediaReadParams;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ThreadOperationsParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostToolReconcileParams {
    pub(crate) operation_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RunReconcileParams {
    pub(crate) run_id: String,
    pub(crate) tool_binding: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LaunchFailedParams {
    pub(crate) run_id: String,
    pub(crate) code: String,
    pub(crate) detail: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ThreadUsageParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UsageSummaryParams {
    pub(crate) from_ms: i64,
    pub(crate) to_ms: i64,
    pub(crate) utc_offset_minutes: i64,
    pub(crate) days: Option<Vec<UsageDay>>,
    pub(crate) current_prices: Option<Vec<UsageCurrentPrice>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelPresentationParams {
    pub(crate) request_ids: Vec<String>,
    pub(crate) include_context: Option<bool>,
}

pub(crate) type ThreadCatalogQuery = varin_runtime::catalog::threads::ThreadListQuery;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotRecentSessionParams {
    pub(crate) bot_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) principal_id: RequiredNullable<String>,
}

pub(crate) type PrincipalQuery = varin_runtime::catalog::principals::PrincipalQuery;

pub(crate) type SetBranchWorkspace = varin_runtime::catalog::branch_workspace::SetBranchWorkspace;

pub(crate) type ThreadMetadataUpdateParams = varin_runtime::catalog::threads::ThreadUpdate;

pub(crate) type ThreadTitlePrepareParams = varin_runtime::catalog::titles::TitlePrepare;

pub(crate) type ThreadTitleFinishParams = varin_runtime::catalog::titles::TitleFinish;

pub(crate) type ThreadDeleteParams = varin_runtime::catalog::threads::ThreadDelete;

pub(crate) type ThreadReadPositionParams = varin_runtime::catalog::threads::ThreadRead;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputEnqueueParams {
    pub(crate) input_preparation:
        Option<varin_runtime::catalog::resources::InputResourcePreparation>,
    pub(crate) key: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) mode: varin_runtime::InputMode,
    pub(crate) input: Value,
    pub(crate) configuration: Option<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputEditParams {
    pub(crate) input_preparation:
        Option<varin_runtime::catalog::resources::InputResourcePreparation>,
    pub(crate) input_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) content: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputSendNowParams {
    pub(crate) input_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) expected_run_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputCancelParams {
    pub(crate) input_id: String,
    pub(crate) expected_revision: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InputHandleParams {
    pub(crate) input_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LaunchSelectParams {
    pub(crate) lazy_work_location: Option<LazyWorkLocationParams>,
    pub(crate) run_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) source: RequiredNullable<LaunchSourceParams>,
    pub(crate) enabled_tools: Vec<String>,
    pub(crate) credential_scope: Option<CredentialScope>,
    pub(crate) child_dispatch: Option<varin_runtime::catalog::dispatch::ChildDispatchCatalog>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpPrepareParams {
    pub(crate) run_id: String,
    pub(crate) binding: McpBinding,
    pub(crate) derivations:
        Option<Vec<varin_runtime::catalog::launches::McpChildDerivationReceipt>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExtensionPrepareParams {
    pub(crate) run_id: String,
    pub(crate) bindings: Vec<ExtensionToolBinding>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ToolSelectParams {
    pub(crate) run_id: String,
    pub(crate) selection_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ToolReadyParams {
    pub(crate) extension_bindings: Option<Vec<LiveExtensionToolBinding>>,
    pub(crate) run_id: String,
    pub(crate) selection_id: String,
    pub(crate) binding: Option<LiveMcpBinding>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PolicyPrepareParams {
    pub(crate) run_id: String,
    pub(crate) identity: LaunchPolicy,
    pub(crate) target: varin_runtime::catalog::policy_switch::PolicyTarget,
    pub(crate) policy_models: Vec<varin_runtime::execution::PolicyModelCapability>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PolicySelectParams {
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_selection_id: RequiredNullable<String>,
    pub(crate) run_id: String,
    pub(crate) selection_id: String,
    pub(crate) expected_generation: i64,
    pub(crate) target: varin_runtime::catalog::policy_switch::PolicyTarget,
    pub(crate) state_mode: varin_runtime::catalog::policy_switch::PolicyStateMode,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PolicyReadyParams {
    pub(crate) run_id: String,
    pub(crate) selection_id: String,
    pub(crate) generation: i64,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) binding: RequiredNullable<AgentPolicyBinding>,
    pub(crate) policy_models: Vec<varin_runtime::execution::PolicyModelCapability>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PolicyCancelParams {
    pub(crate) run_id: String,
    pub(crate) selection_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PolicyFailParams {
    pub(crate) run_id: String,
    pub(crate) selection_id: String,
    pub(crate) code: varin_runtime::catalog::policy_switch::PolicyPreparationFailure,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RunStartParams {
    pub(crate) driver_binding: Option<varin_runtime::driver::DriverBinding>,
    pub(crate) extension_bindings: Option<Vec<LiveExtensionToolBinding>>,
    pub(crate) policy_binding: Option<AgentPolicyBinding>,
    pub(crate) mcp_binding: Option<LiveMcpBinding>,
    pub(crate) run_id: String,
    pub(crate) tool_binding: Option<Value>,
    pub(crate) credential_scope: Option<CredentialScope>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverPrepareParams {
    pub(crate) run_id: String,
    pub(crate) selection: varin_runtime::driver::DriverSelection,
    pub(crate) models: Vec<varin_runtime::execution::PolicyModelCapability>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverModelParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverModelInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverToolParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverToolInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverCheckpointParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverCheckpointInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverDeliveryParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverDeliveryInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverReceiptParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverReceiptInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverContextParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverContextInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverFinishParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverFinishInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverWaitParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverWaitInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DriverCancelParams {
    pub(crate) instance_id: String,
    pub(crate) input: varin_runtime::driver::DriverCancelInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelSelectParams {
    pub(crate) run_id: String,
    pub(crate) key: String,
    pub(crate) configuration: Value,
    pub(crate) credential_scope: Option<CredentialScope>,
    pub(crate) child_dispatch: Option<varin_runtime::catalog::dispatch::ChildDispatchCatalog>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RuntimeStatusParams {
    pub(crate) include_wake_deadline: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InboxReconcileParams {
    pub(crate) inbox_id: String,
    pub(crate) principal_id: String,
    pub(crate) key: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) method: String,
    pub(crate) result: Option<Value>,
    pub(crate) draft: Option<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InboxRejectionsParams {
    pub(crate) principal_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InboxDismissParams {
    pub(crate) inbox_id: String,
    pub(crate) principal_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MaterialRetentionParams {
    pub(crate) child_thread_id: Option<String>,
    pub(crate) include_ui_references: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SourceRetirementParams {
    pub(crate) defer: Option<bool>,
    pub(crate) cleanup_id: String,
    pub(crate) complete: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SourcePreparationRetentionParams {
    pub(crate) thread_id: String,
    pub(crate) source: LaunchSource,
    pub(crate) release: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelTokenizerOpenParams {
    pub(crate) configuration: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelRetryEvaluateParams {
    pub(crate) settings: Value,
    pub(crate) failure: Value,
    pub(crate) retries_used: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelTokenizerCountParams {
    pub(crate) lease_id: String,
    pub(crate) texts: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelTokenizerLeaseParams {
    pub(crate) lease_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AdmissionInspectParams {
    pub(crate) driver_invocation_id: Option<String>,
    pub(crate) parent_operation_id: Option<String>,
    pub(crate) run_id: String,
    pub(crate) owner_generation: i64,
    pub(crate) call_id: String,
    pub(crate) request_id: Option<String>,
    pub(crate) action_id: Option<String>,
    pub(crate) node_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ThreadCreateParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    #[serde(default, deserialize_with = "present_nullable")]
    pub(crate) principal_id: Option<RequiredNullable<String>>,
    pub(crate) organization: Option<varin_runtime::catalog::organization::Placement>,
    pub(crate) creation_defaults: Option<varin_runtime::catalog::organization::CreationDefaults>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PrincipalInitializeParams {
    pub(crate) owner_principal_id: String,
    pub(crate) claim_legacy: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MessageTimeConfigParams {
    pub(crate) enabled: bool,
    #[serde(default, deserialize_with = "present_nullable")]
    pub(crate) time_zone: Option<RequiredNullable<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RunResumeParams {
    pub(crate) run_id: String,
    pub(crate) wait_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PermissionOpenParams {
    pub(crate) operation_id: String,
    pub(crate) permission_id: String,
    pub(crate) call: HostToolCall,
    pub(crate) scope: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PermissionDecideParams {
    pub(crate) operation_id: String,
    pub(crate) permission_id: String,
    pub(crate) decision: String,
    pub(crate) persisted_rule: Option<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QuestionAnswerParams {
    pub(crate) operation_id: String,
    pub(crate) answers: Vec<QuestionAnswer>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RuntimeProcessAccessParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) operation_id: String,
    pub(crate) tool_binding: Value,
}

pub(crate) type EventsParams = varin_runtime::catalog::principals::EventsQuery;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ObserverReadParams {
    pub(crate) observer_id: String,
    pub(crate) thread_id: String,
    pub(crate) limit: i64,
    pub(crate) through_cursor: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ObserverDeliveryParams {
    pub(crate) observer_id: String,
    pub(crate) thread_id: String,
    pub(crate) cursor: i64,
    pub(crate) state: varin_runtime::DeliveryState,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessSubscribeParams {
    pub(crate) workspace_id: String,
    pub(crate) process_id: String,
    pub(crate) root_id: Option<String>,
    pub(crate) subscription_id: String,
    pub(crate) cursor: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessSubscriptionAckParams {
    pub(crate) subscription_id: String,
    pub(crate) stream: String,
    pub(crate) sequence: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessSubscriptionParams {
    pub(crate) subscription_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessSpawnParams {
    pub(crate) workspace_id: String,
    pub(crate) process_id: String,
    pub(crate) root_id: String,
    pub(crate) cwd: String,
    pub(crate) command: String,
    pub(crate) program_directory: Option<String>,
    pub(crate) args: Vec<String>,
    pub(crate) windows_raw_arguments: Option<String>,
    pub(crate) env: Vec<KernelProcessEnvironmentEntry>,
    pub(crate) mode: String,
    pub(crate) stdin_mode: Option<String>,
    pub(crate) cols: Option<i64>,
    pub(crate) rows: Option<i64>,
    pub(crate) input_encoding: Option<String>,
    pub(crate) output_encoding: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessReadParams {
    pub(crate) workspace_id: String,
    pub(crate) process_id: String,
    pub(crate) root_id: Option<String>,
    pub(crate) cursor: i64,
    pub(crate) max_bytes: Option<i64>,
    pub(crate) mode: Option<crate::process::text::Mode>,
    pub(crate) encoding: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessWriteParams {
    pub(crate) workspace_id: String,
    pub(crate) process_id: String,
    pub(crate) root_id: Option<String>,
    pub(crate) operation_id: String,
    pub(crate) bytes_base64: Option<String>,
    pub(crate) text: Option<String>,
    pub(crate) encoding: Option<String>,
    pub(crate) eof: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessResizeParams {
    pub(crate) workspace_id: String,
    pub(crate) process_id: String,
    pub(crate) root_id: Option<String>,
    pub(crate) operation_id: String,
    pub(crate) cols: i64,
    pub(crate) rows: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessInteractionInspectParams {
    pub(crate) workspace_id: String,
    pub(crate) process_id: String,
    pub(crate) operation_id: String,
    pub(crate) root_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessKillParams {
    pub(crate) workspace_id: String,
    pub(crate) process_id: String,
    pub(crate) root_id: Option<String>,
    pub(crate) force: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessHandleParams {
    pub(crate) workspace_id: String,
    pub(crate) process_id: String,
    pub(crate) root_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessListParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelHandshakeParams {
    pub(crate) protocol_version: i64,
    pub(crate) build_version: String,
    pub(crate) host_id: String,
    pub(crate) host_generation: String,
    pub(crate) storage_root: String,
    pub(crate) capabilities: Vec<String>,
    pub(crate) message_time: Option<varin_runtime::message_time::MessageTimeConfig>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelHealthParams {
    pub(crate) deep: Option<bool>,
    pub(crate) gc_preview: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelSourceHandoffClaimParams {
    pub(crate) handoff_operation_id: String,
    pub(crate) grant_id: String,
    pub(crate) child_thread_id: String,
    pub(crate) child_branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelGrantIssueParams {
    pub(crate) grant_id: String,
    pub(crate) host_generation: String,
    pub(crate) authority_instance_id: Option<RequiredNullable<String>>,
    pub(crate) worker_id: Option<RequiredNullable<String>>,
    pub(crate) worker_generation: Option<RequiredNullable<i64>>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) session_id: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) thread_id: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) run_id: RequiredNullable<String>,
    pub(crate) operation_id: Option<RequiredNullable<String>>,
    pub(crate) external_transport_id: Option<RequiredNullable<String>>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) owning_workspace: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) execution_workspace: RequiredNullable<String>,
    pub(crate) storage_identity: String,
    pub(crate) capabilities: Vec<String>,
    pub(crate) path_scopes: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelGrantTargetParams {
    pub(crate) grant_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelGrantRetireParams {
    pub(crate) target: crate::model::GrantRetireTarget,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelSnapshotParams {
    pub(crate) workspace_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelPutBlobBeginParams {
    pub(crate) operation_id: String,
    pub(crate) stream_id: String,
    pub(crate) byte_length: i64,
    pub(crate) expected_hash: Option<String>,
    pub(crate) workspace_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelPutBlobChunkParams {
    pub(crate) stream_id: String,
    pub(crate) sequence: i64,
    pub(crate) bytes_base64: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelPutBlobFinishParams {
    pub(crate) operation_id: String,
    pub(crate) stream_id: String,
    pub(crate) expected_hash: Option<String>,
    pub(crate) workspace_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelPutBlobAbortParams {
    pub(crate) operation_id: String,
    pub(crate) stream_id: String,
    pub(crate) workspace_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBlobReleaseParams {
    pub(crate) owner_id: String,
    pub(crate) workspace_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBlobReleaseBatchParams {
    pub(crate) owner_ids: Vec<String>,
    pub(crate) workspace_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelGetBlobParams {
    pub(crate) representation: Option<String>,
    pub(crate) range_root: Option<String>,
    pub(crate) hash: String,
    pub(crate) branch_id: Option<String>,
    pub(crate) revision: Option<i64>,
    pub(crate) pin_id: Option<String>,
    pub(crate) owner_id: Option<String>,
    pub(crate) record_id: Option<String>,
    pub(crate) slot: Option<String>,
    pub(crate) path: Option<String>,
    pub(crate) offset: Option<i64>,
    pub(crate) length: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelObjectOwnerRebindParams {
    pub(crate) workspace_id: String,
    pub(crate) owner_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileReadCheckParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileReadParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
    pub(crate) offset: Option<i64>,
    pub(crate) length: Option<i64>,
    pub(crate) encoding: Option<String>,
    pub(crate) default_encoding: Option<String>,
    pub(crate) raw: Option<bool>,
    pub(crate) start_line: Option<i64>,
    pub(crate) end_line: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileTextConversionsParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: Option<String>,
    pub(crate) cursor: Option<String>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileRootRegisterParams {
    pub(crate) workspace_id: String,
    pub(crate) execution_workspace_id: String,
    pub(crate) canonical_root: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileOperationListParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileOperationReconcileParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileLeaseAcquireParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) lease_id: String,
    pub(crate) resources: Vec<KernelFileLeaseResource>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileLeaseReleaseParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) lease_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileCaptureParams {
    pub(crate) expected_read_version: Option<String>,
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
    pub(crate) store: bool,
    pub(crate) lease_id: Option<String>,
    pub(crate) retention_record_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileCaptureBatchParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) paths: Vec<String>,
    pub(crate) store: bool,
    pub(crate) lease_id: String,
    pub(crate) expected_states_json: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileApplyParams {
    pub(crate) journal_binding: Option<KernelFileJournalBinding>,
    pub(crate) external_journal_binding: Option<KernelExternalFileJournalBinding>,
    pub(crate) recovery_text_format: Option<crate::text::Format>,
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) reservation_operation_id: Option<String>,
    pub(crate) root_id: String,
    pub(crate) path: String,
    pub(crate) target_json: String,
    pub(crate) expected_json: Option<String>,
    pub(crate) owner_id: Option<String>,
    pub(crate) record_id: Option<String>,
    pub(crate) slot: Option<String>,
    pub(crate) lease_id: Option<String>,
    pub(crate) expected_revision: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileWriteTextParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
    pub(crate) lease_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_revision: RequiredNullable<String>,
    pub(crate) content: String,
    pub(crate) target_format: KernelTextTargetFormat,
    pub(crate) source_format: Option<crate::text::Format>,
    pub(crate) encoding: Option<String>,
    pub(crate) default_encoding: Option<String>,
    pub(crate) edits: Option<Vec<KernelTextEdit>>,
    pub(crate) max_read_bytes: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileMkdirParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
    pub(crate) recursive: bool,
    pub(crate) lease_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileRemoveParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
    pub(crate) recursive: bool,
    pub(crate) force: bool,
    pub(crate) lease_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileRenameParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) from_path: String,
    pub(crate) to_path: String,
    pub(crate) target_must_be_missing: Option<bool>,
    pub(crate) expected_from_json: Option<String>,
    pub(crate) expected_to_json: Option<String>,
    pub(crate) lease_id: Option<String>,
    pub(crate) expected_revision: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileScanParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
    pub(crate) include_internal_entries: Option<bool>,
    pub(crate) scopes: Option<Vec<String>>,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
    pub(crate) expected_fingerprint: Option<String>,
    pub(crate) lease_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileMeasureParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileMaterializeParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) path: String,
    pub(crate) source_root: String,
    pub(crate) lease_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelObjectViewPrepareParams {
    pub(crate) workspace_id: String,
    pub(crate) execution_workspace_id: String,
    pub(crate) record_id: String,
    pub(crate) slot: String,
    pub(crate) view_id: String,
    pub(crate) filename: String,
    pub(crate) run_id: Option<String>,
    pub(crate) external_conversation_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelObjectViewParams {
    pub(crate) workspace_id: String,
    pub(crate) view_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelMaterializedViewPrepareParams {
    pub(crate) workspace_id: String,
    pub(crate) execution_workspace_id: String,
    pub(crate) branch_id: String,
    pub(crate) revision: i64,
    pub(crate) view_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelMaterializedViewParams {
    pub(crate) workspace_id: String,
    pub(crate) view_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelExecutionViewParams {
    pub(crate) workspace_id: String,
    pub(crate) branch_id: String,
    pub(crate) revision: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelChildEnvironmentSettleParams {
    pub(crate) workspace_id: String,
    pub(crate) branch_id: String,
    pub(crate) publication_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecordPutParams {
    pub(crate) operation_id: String,
    pub(crate) record_id: String,
    pub(crate) workspace_id: String,
    pub(crate) record_type: String,
    pub(crate) state: String,
    pub(crate) session_id: Option<String>,
    pub(crate) thread_id: Option<String>,
    pub(crate) run_id: Option<String>,
    pub(crate) branch_id: Option<String>,
    pub(crate) revision: Option<i64>,
    pub(crate) result_revision: Option<i64>,
    pub(crate) expected_record_revision: Option<i64>,
    pub(crate) payload_json: String,
    pub(crate) owner_ids: Vec<String>,
    pub(crate) references: Vec<KernelRecordReference>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecordGetParams {
    pub(crate) workspace_id: String,
    pub(crate) record_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecordListParams {
    pub(crate) workspace_id: String,
    pub(crate) record_type: Option<String>,
    pub(crate) session_id: Option<String>,
    pub(crate) thread_id: Option<String>,
    pub(crate) run_id: Option<String>,
    pub(crate) branch_id: Option<String>,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelExperimentArtifactsParams {
    pub(crate) workspace_id: String,
    pub(crate) attempt_id: String,
    pub(crate) after: Option<String>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelExperimentRecoveryParams {
    pub(crate) workspace_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelExperimentLogChunksParams {
    pub(crate) workspace_id: String,
    pub(crate) attempt_id: String,
    pub(crate) stream: varin_runtime::catalog::followups::LogStream,
    pub(crate) offset: i64,
    pub(crate) end_offset: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecordWorkspacesParams {
    pub(crate) record_type: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecordReleaseParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) record_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelUiCleanupParams {
    pub(crate) workspace_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingResultPrepareParams {
    pub(crate) operation_id: String,
    pub(crate) publication_id: String,
    pub(crate) builder_id: String,
    pub(crate) expected_root: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingResultPublishParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) branch_id: String,
    pub(crate) candidate_operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingResultCandidateReleaseParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) branch_id: String,
    pub(crate) candidate_operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingResultPutParams {
    pub(crate) operation_id: String,
    pub(crate) record_id: String,
    pub(crate) workspace_id: String,
    pub(crate) branch_id: String,
    pub(crate) result_revision: i64,
    pub(crate) root: String,
    pub(crate) parent_ref: Option<String>,
    pub(crate) changed_paths: Vec<String>,
    pub(crate) diff_stats: KernelWorkingDiffStats,
    pub(crate) created_at: String,
    pub(crate) document: KernelWorkingResultDocument,
    pub(crate) session_id: Option<String>,
    pub(crate) thread_id: Option<String>,
    pub(crate) run_id: Option<String>,
    pub(crate) expected_record_revision: Option<i64>,
    pub(crate) owner_ids: Vec<String>,
    pub(crate) references: Vec<KernelRecordReference>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingResultGetParams {
    pub(crate) workspace_id: String,
    pub(crate) record_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingResultListParams {
    pub(crate) workspace_id: String,
    pub(crate) branch_id: Option<String>,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingResultReleaseParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) record_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingDraftPutParams {
    pub(crate) operation_id: String,
    pub(crate) record_id: String,
    pub(crate) workspace_id: String,
    pub(crate) document: KernelWorkingDraftDocument,
    pub(crate) branch_id: String,
    pub(crate) revision: i64,
    pub(crate) root: String,
    pub(crate) created_at: String,
    pub(crate) expected_record_revision: Option<i64>,
    pub(crate) owner_ids: Vec<String>,
    pub(crate) references: Vec<KernelRecordReference>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingDraftGetParams {
    pub(crate) workspace_id: String,
    pub(crate) record_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingDraftListParams {
    pub(crate) workspace_id: String,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingDraftReleaseParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) record_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelCreateBranchBeginParams {
    pub(crate) operation_id: String,
    pub(crate) builder_id: String,
    pub(crate) branch_id: String,
    pub(crate) workspace_id: String,
    pub(crate) base_ref: Option<String>,
    pub(crate) parent_ref: Option<String>,
    pub(crate) draft_base_paths: Vec<String>,
    pub(crate) capture_scopes: Vec<String>,
    pub(crate) source_provenance: Option<KernelSourceProvenanceReference>,
    pub(crate) text_encoding: Option<crate::text::Policy>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelCreateBranchAppendParams {
    pub(crate) builder_id: String,
    pub(crate) sequence: i64,
    pub(crate) entries: Vec<KernelCreateEntry>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelCreateBranchFinishParams {
    pub(crate) operation_id: String,
    pub(crate) builder_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelCreateBranchAbortParams {
    pub(crate) builder_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchReadParams {
    pub(crate) branch_id: String,
    pub(crate) revision: Option<i64>,
    pub(crate) paths: Option<Vec<String>>,
    pub(crate) roots: Option<Vec<String>>,
    pub(crate) include_entries: Option<bool>,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchPathInspectParams {
    pub(crate) workspace_id: Option<String>,
    pub(crate) branch_id: String,
    pub(crate) path: String,
    pub(crate) revision: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchPathApplyParams {
    pub(crate) workspace_id: Option<String>,
    pub(crate) operation_id: String,
    pub(crate) branch_id: String,
    pub(crate) expected_write_revision: Option<i64>,
    pub(crate) changes: Vec<KernelBranchPathChange>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchRenameParams {
    pub(crate) workspace_id: Option<String>,
    pub(crate) operation_id: String,
    pub(crate) branch_id: String,
    pub(crate) source_path: String,
    pub(crate) path: String,
    pub(crate) expected_source_node: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_target_node: RequiredNullable<String>,
    pub(crate) replace: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchForkParams {
    pub(crate) workspace_id: String,
    pub(crate) operation_id: String,
    pub(crate) branch_id: String,
    pub(crate) source_branch_id: String,
    pub(crate) source_pin_id: Option<String>,
    pub(crate) parent_ref: Option<String>,
    pub(crate) draft_base_paths: Vec<String>,
    pub(crate) capture_scopes: Vec<String>,
    pub(crate) source_provenance: Option<KernelSourceProvenanceReference>,
    pub(crate) text_encoding: Option<crate::text::Policy>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkspaceAdoptParams {
    pub(crate) branch_id: String,
    pub(crate) root_id: String,
    pub(crate) operation_id: String,
    pub(crate) git_root_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkspaceOpenParams {
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkspaceAddress {
    pub(crate) branch_id: String,
    pub(crate) generation: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkspaceLeaseParams {
    pub(crate) branch_id: String,
    pub(crate) generation: String,
    pub(crate) lease_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkspaceBindParams {
    pub(crate) branch_id: String,
    pub(crate) generation: String,
    pub(crate) source_path: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkspaceForkParams {
    pub(crate) branch_id: String,
    pub(crate) generation: String,
    pub(crate) target_branch_id: String,
    pub(crate) operation_id: String,
    pub(crate) source_path: Option<String>,
    pub(crate) text_encoding: Option<crate::text::Policy>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkspaceResultPrepareParams {
    pub(crate) branch_id: String,
    pub(crate) generation: String,
    pub(crate) publication_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchWriteBeginParams {
    pub(crate) operation_id: String,
    pub(crate) builder_id: String,
    pub(crate) branch_id: String,
    pub(crate) expected_write_revision: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchWriteAppendParams {
    pub(crate) builder_id: String,
    pub(crate) sequence: i64,
    pub(crate) changes: Vec<KernelBranchChange>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchWriteFinishParams {
    pub(crate) operation_id: String,
    pub(crate) builder_id: String,
    pub(crate) base_ref: Option<String>,
    pub(crate) parent_ref: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchWriteAbortParams {
    pub(crate) builder_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchPublishParams {
    pub(crate) operation_id: String,
    pub(crate) branch_id: String,
    pub(crate) expected_write_revision: i64,
    pub(crate) expected_root: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchPinParams {
    pub(crate) operation_id: String,
    pub(crate) branch_id: String,
    pub(crate) revision: Option<i64>,
    pub(crate) expected_write_revision: Option<i64>,
    pub(crate) expected_root: Option<String>,
    pub(crate) pin_id: Option<String>,
    pub(crate) persistent: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchUnpinParams {
    pub(crate) operation_id: String,
    pub(crate) branch_id: String,
    pub(crate) pin_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchDiffParams {
    pub(crate) left_root: String,
    pub(crate) right_root: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchObjectsParams {
    pub(crate) branch_id: String,
    pub(crate) include_revisions: Option<bool>,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchDeleteParams {
    pub(crate) operation_id: String,
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelPinReadParams {
    pub(crate) pin_id: String,
    pub(crate) paths: Option<Vec<String>>,
    pub(crate) roots: Option<Vec<String>>,
    pub(crate) include_entries: Option<bool>,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryOperationGetParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryTurnStartParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) execution_id: String,
    pub(crate) conversation: varin_runtime::RecoveryConversation,
    pub(crate) file_target: Option<std::collections::BTreeMap<String, Value>>,
    pub(crate) run_id: Option<String>,
    pub(crate) user_entry_id: String,
    pub(crate) worker_id: String,
    pub(crate) runtime_generation: i64,
    pub(crate) active_writer_scopes: Vec<String>,
    pub(crate) provenance: String,
    pub(crate) failure: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryTurnGetParams {
    pub(crate) workspace_id: String,
    pub(crate) execution_id: String,
    pub(crate) conversation: Option<varin_runtime::RecoveryConversation>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkspaceIdentityParams {
    pub(crate) workspace_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryTurnSettleParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) execution_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) status: String,
    pub(crate) observed_resource_ids: Vec<String>,
    pub(crate) unrecorded_resource_ids: Vec<String>,
    pub(crate) observation_complete: bool,
    pub(crate) active_writer_scopes: Vec<String>,
    pub(crate) provenance: String,
    pub(crate) assistant_entry_id: Option<String>,
    pub(crate) failure_json: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryCheckpointCreateParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) label: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryCheckpointListParams {
    pub(crate) workspace_id: String,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileRecoveryParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) thread_id: String,
    pub(crate) operation_id: Option<String>,
    pub(crate) source_run_id: Option<String>,
    pub(crate) journal: Option<RecoveryAnchor>,
    pub(crate) source_mode: Option<String>,
    pub(crate) arguments: std::collections::BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryEntryResolveParams {
    pub(crate) workspace_id: String,
    pub(crate) conversation: varin_runtime::RecoveryConversation,
    pub(crate) entry_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryChangeBeforeParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) conversation: varin_runtime::RecoveryConversation,
    pub(crate) execution_id: String,
    pub(crate) checkpoint_id: String,
    pub(crate) path: String,
    pub(crate) tool_name: String,
    pub(crate) mutation_id: String,
    pub(crate) before_json: String,
    pub(crate) references: Vec<KernelRecoveryReference>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryChangeGetParams {
    pub(crate) workspace_id: String,
    pub(crate) checkpoint_id: String,
    pub(crate) path: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryChangeListParams {
    pub(crate) workspace_id: String,
    pub(crate) conversation: Option<varin_runtime::RecoveryConversation>,
    pub(crate) execution_id: Option<String>,
    pub(crate) entry_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryChangeAfterParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) conversation: varin_runtime::RecoveryConversation,
    pub(crate) execution_id: String,
    pub(crate) checkpoint_id: String,
    pub(crate) path: String,
    pub(crate) after_json: String,
    pub(crate) succeeded: bool,
    pub(crate) expected_revision: i64,
    pub(crate) references: Vec<KernelRecoveryReference>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryOperationCreateParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) kind: String,
    pub(crate) state: String,
    pub(crate) data_json: String,
    pub(crate) files: Vec<KernelRecoveryOperationFile>,
    pub(crate) session_id: Option<String>,
    pub(crate) thread_id: Option<String>,
    pub(crate) run_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryOperationFileCasParams {
    pub(crate) transition_id: String,
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) path: String,
    pub(crate) expected_revision: i64,
    pub(crate) expected_phase: String,
    pub(crate) phase: String,
    pub(crate) observed_fingerprint: Option<String>,
    pub(crate) expected_json: Option<String>,
    pub(crate) target_json: Option<String>,
    pub(crate) safety_json: Option<String>,
    pub(crate) references: Option<Vec<KernelRecoveryReference>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryOperationCompleteParams {
    pub(crate) transition_id: String,
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) state: String,
    pub(crate) result_json: Option<String>,
    pub(crate) failure_json: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryOperationConflictsParams {
    pub(crate) workspace_id: String,
    pub(crate) root_id: String,
    pub(crate) paths: Vec<String>,
    pub(crate) except_operation_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryOperationListParams {
    pub(crate) workspace_id: String,
    pub(crate) resumable_only: Option<bool>,
    pub(crate) kind: Option<String>,
    pub(crate) cursor: Option<i64>,
    pub(crate) page_size: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchRecoveryParams {
    pub(crate) workspace_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryOperationReleaseParams {
    pub(crate) transition_id: String,
    pub(crate) operation_id: String,
    pub(crate) workspace_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelOperationGetParams {
    pub(crate) operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelOperationReleaseParams {
    pub(crate) operation_id: String,
    pub(crate) workspace_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelGcParams {
    pub(crate) operation_id: String,
    pub(crate) object_hashes: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelComputeStartParams {
    pub(crate) workspace_id: String,
    pub(crate) job_id: String,
    pub(crate) lane: String,
    pub(crate) operation: String,
    pub(crate) branch_id: Option<String>,
    pub(crate) revision: Option<i64>,
    pub(crate) pin_id: Option<String>,
    pub(crate) root_id: Option<String>,
    pub(crate) objects: Option<Vec<KernelComputeObject>>,
    pub(crate) paths: Option<Vec<String>>,
    pub(crate) globs: Option<Vec<String>>,
    pub(crate) exclude_paths: Option<Vec<String>>,
    pub(crate) exclude_directories: Option<Vec<String>>,
    pub(crate) respect_gitignore: Option<bool>,
    pub(crate) include_hidden: Option<bool>,
    pub(crate) query: Option<String>,
    pub(crate) ignore_case: Option<bool>,
    pub(crate) fixed_strings: Option<bool>,
    pub(crate) max_results: Option<i64>,
    pub(crate) before: Option<i64>,
    pub(crate) after: Option<i64>,
    pub(crate) start_line: Option<i64>,
    pub(crate) end_line: Option<i64>,
    pub(crate) byte_offset: Option<i64>,
    pub(crate) byte_length: Option<i64>,
    pub(crate) immediate: Option<bool>,
    pub(crate) files: Option<Vec<KernelComputeFile>>,
    pub(crate) parse_budget_ms: Option<i64>,
    pub(crate) chunk_lines: Option<i64>,
    pub(crate) include_text: Option<bool>,
    pub(crate) include_tracked: Option<bool>,
    pub(crate) include_revisions: Option<bool>,
    pub(crate) start_after_path: Option<String>,
    pub(crate) start_after_line: Option<i64>,
    pub(crate) start_after_revision: Option<String>,
    pub(crate) queries: Option<Vec<String>>,
    pub(crate) paths_only: Option<bool>,
    pub(crate) paged: Option<bool>,
    pub(crate) encoding: Option<String>,
    pub(crate) default_encoding: Option<String>,
    pub(crate) text_encoding: Option<crate::text::Policy>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelComputeReadParams {
    pub(crate) workspace_id: String,
    pub(crate) job_id: String,
    pub(crate) kernel_epoch: Option<String>,
    pub(crate) cursor: i64,
    pub(crate) max_bytes: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelComputeHandleParams {
    pub(crate) workspace_id: String,
    pub(crate) job_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelComputeGrammarParams {
    pub(crate) recipe_id: String,
    pub(crate) grammar_path: String,
    pub(crate) grammar_name: String,
    pub(crate) style: String,
    pub(crate) definition_query: String,
    pub(crate) import_query: Option<String>,
    pub(crate) literal_call_query: Option<String>,
    pub(crate) max_depth: Option<i64>,
    pub(crate) max_symbols: Option<i64>,
    pub(crate) grammar_hash: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildRecoveryOperationsParams {
    pub(crate) operation_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UserChildDispatchCatalogParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UserChildDispatchAcceptParams {
    pub(crate) key: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) run_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_head: RequiredNullable<String>,
    pub(crate) input: varin_runtime::catalog::dispatch::DispatchInput,
    pub(crate) prepared_attachments: Option<Vec<varin_runtime::catalog::attachments::Attachment>>,
    pub(crate) prepared_attachment_media: Option<Vec<varin_runtime::output::IncomingMedia>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UserChildDispatchCommand {
    pub(crate) key: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) run_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_head: RequiredNullable<String>,
    pub(crate) input: varin_runtime::catalog::dispatch::DispatchInput,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildContinuationAcceptParams {
    pub(crate) input_preparation:
        Option<varin_runtime::catalog::resources::InputResourcePreparation>,
    pub(crate) source_agent: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) key: String,
    pub(crate) child_operation_id: String,
    pub(crate) previous_run_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_head: RequiredNullable<String>,
    pub(crate) input: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildExecutionParams {
    pub(crate) execution_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildExecutionListParams {
    pub(crate) child_operation_id: Option<String>,
    pub(crate) pending_only: Option<bool>,
    pub(crate) execution_ids: Option<Vec<String>>,
    pub(crate) branch_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildHandoffFactsParams {
    pub(crate) operation_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildExecutionReportReadParams {
    pub(crate) execution_id: String,
    pub(crate) item_id: String,
    pub(crate) offset: Option<i64>,
    pub(crate) max_bytes: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildReportReadParams {
    pub(crate) operation_id: String,
    pub(crate) item_id: String,
    pub(crate) offset: Option<i64>,
    pub(crate) max_bytes: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildSourceReadyParams {
    pub(crate) execution_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) pin: RequiredNullable<varin_runtime::catalog::collaboration::ChildSourcePin>,
    pub(crate) source: LaunchSourceParams,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) provenance:
        RequiredNullable<varin_runtime::catalog::collaboration::ChildSourceProvenance>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildSettleParams {
    pub(crate) execution_id: String,
    pub(crate) tool_binding: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildResultCandidateParams {
    pub(crate) execution_id: String,
    pub(crate) tool_binding: Value,
    pub(crate) candidate_operation_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildResultPublishedParams {
    pub(crate) execution_id: String,
    pub(crate) tool_binding: Value,
    pub(crate) publication_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildPrepareParams {
    pub(crate) execution_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) source: RequiredNullable<LaunchSourceParams>,
    pub(crate) context: InitialContext,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_context_checkpoint: RequiredNullable<String>,
    pub(crate) input_preparation:
        Option<varin_runtime::catalog::resources::InputResourcePreparation>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildFailParams {
    pub(crate) error: Option<varin_runtime::execution::ExecutionError>,
    pub(crate) execution_id: String,
    pub(crate) code: String,
    pub(crate) detail: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildProgressParams {
    pub(crate) execution_id: String,
    pub(crate) progress: varin_runtime::catalog::delegated::ChildPreparationProgress,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DelegationModelCommitParams {
    pub(crate) execution_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) choice: varin_runtime::catalog::delegation_model::Choice,
    pub(crate) binding: varin_runtime::catalog::dispatch::ChildModelBinding,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DelegationModelPrepareParams {
    pub(crate) execution_id: String,
    pub(crate) execution_owner: varin_runtime::ExecutorOwner,
    pub(crate) catalog: Option<varin_runtime::catalog::delegation_model::SelectionCatalog>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TreeCancelParams {
    pub(crate) target: varin_runtime::catalog::dispatch::TreeCancelTarget,
    pub(crate) expected_parent_thread_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SourceToolsParams {
    pub(crate) mode: varin_runtime::SourceMode,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChildWaitParams {
    pub(crate) wait_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FamilyListParams {
    pub(crate) relationship: Option<String>,
    pub(crate) file_path: Option<String>,
    pub(crate) parent_thread_id: Option<String>,
    pub(crate) parent_branch_id: Option<String>,
    pub(crate) workspace_id: Option<String>,
    pub(crate) updated_after_ms: Option<i64>,
    pub(crate) updated_before_ms: Option<i64>,
    pub(crate) scope: Option<String>,
    pub(crate) query: Option<String>,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<i64>,
    pub(crate) caller_thread_id: String,
    pub(crate) include_self: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FamilyRunsParams {
    pub(crate) caller_thread_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FamilyReadParams {
    pub(crate) caller_thread_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) run_id: Option<String>,
    pub(crate) anchor: Option<String>,
    pub(crate) cursor: Option<String>,
    pub(crate) query: varin_runtime::catalog::family::FamilyReadQuery,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FamilyItemParams {
    pub(crate) caller_thread_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) run_id: Option<String>,
    pub(crate) anchor: String,
    pub(crate) item_id: String,
    pub(crate) offset: Option<i64>,
    pub(crate) max_bytes: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MessageSendParams {
    pub(crate) content_references: Option<Vec<Value>>,
    pub(crate) content_reference_occurrences: Option<Vec<Value>>,
    pub(crate) attachment_image_references: Option<std::collections::BTreeMap<String, i64>>,
    pub(crate) image_references: Option<Vec<i64>>,
    pub(crate) source_agent: Option<String>,
    pub(crate) name: Option<String>,
    pub(crate) key: String,
    pub(crate) sender_thread_id: String,
    pub(crate) sender_branch_id: String,
    pub(crate) sender_group_operation_id: Option<String>,
    pub(crate) target_thread_id: Option<String>,
    pub(crate) target_branch_id: Option<String>,
    pub(crate) reply_to: Option<String>,
    pub(crate) kind: varin_runtime::MessageKind,
    pub(crate) text: String,
    pub(crate) attachments: Option<Vec<varin_runtime::catalog::attachments::AttachmentSelection>>,
    pub(crate) prepared_attachments: Option<Vec<varin_runtime::catalog::attachments::Attachment>>,
    pub(crate) prepared_attachment_media: Option<Vec<varin_runtime::output::IncomingMedia>>,
    pub(crate) after_current: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MessageControlParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) message_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) action: String,
    pub(crate) text: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MessageListParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) direction: varin_runtime::catalog::messages::MessageDirection,
    pub(crate) cursor: Option<String>,
    pub(crate) limit: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MessageGetParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) message_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MessageFeedParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) before: Option<i64>,
    pub(crate) after: Option<i64>,
    pub(crate) limit: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobTaskUpdateParams {
    pub(crate) binding: varin_runtime::catalog::host_jobs::HostJobBinding,
    pub(crate) expected_revision: i64,
    pub(crate) task: varin_runtime::catalog::host_jobs::McpTaskState,
    pub(crate) availability: varin_runtime::McpTaskAvailability,
    pub(crate) content: Value,
    pub(crate) problem: Option<varin_runtime::catalog::host_jobs::McpTaskProblem>,
    pub(crate) result: Option<McpTaskResultInput>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostJobAccessParams {
    pub(crate) run_id: String,
    pub(crate) target_operation_id: String,
    pub(crate) control: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpResourceBeginParams {
    pub(crate) binding: varin_runtime::catalog::mcp_resources::McpResourceBinding,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpResourceHolderReleasedParams {
    pub(crate) binding: varin_runtime::catalog::mcp_resources::McpResourceBinding,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpResourceCreationFailedParams {
    pub(crate) binding: varin_runtime::catalog::mcp_resources::McpResourceBinding,
    pub(crate) error: crate::source_resources::SourceMcpCreationError,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpResourceAcceptParams {
    pub(crate) binding: varin_runtime::catalog::mcp_resources::McpResourceBinding,
    pub(crate) listener_id: String,
    pub(crate) content: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpResourceListenerParams {
    pub(crate) binding: varin_runtime::catalog::mcp_resources::McpResourceBinding,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) expected_listener_id: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) listener_id: RequiredNullable<String>,
    pub(crate) availability: varin_runtime::McpResourceAvailability,
    pub(crate) local_released: bool,
    pub(crate) remote_cleanup: varin_runtime::McpResourceCleanup,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) problem: RequiredNullable<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpResourceNotifyParams {
    pub(crate) binding: varin_runtime::catalog::mcp_resources::McpResourceBinding,
    pub(crate) listener_id: String,
    pub(crate) fact_id: String,
    pub(crate) kind: varin_runtime::McpResourceFactKind,
    pub(crate) notification: Option<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpResourceAccessParams {
    pub(crate) run_id: String,
    pub(crate) target_operation_id: String,
    pub(crate) control: bool,
}

pub(crate) type SourceCapabilitiesParams = crate::source_resources::SourceCapabilitiesParams;

pub(crate) type SourceAuthorityOpenParams = crate::source_resources::SourceAuthorityOpenParams;

pub(crate) type SourceAuthorityAddress = crate::source_resources::SourceAuthorityAddress;

pub(crate) type SourceMcpHolderParams = crate::source_resources::SourceMcpHolderParams;

pub(crate) type SourceMcpChildParams = crate::source_resources::SourceMcpChildParams;

pub(crate) type SourceMcpDerivationParams = crate::source_resources::SourceMcpDerivationParams;

pub(crate) type SourceMcpCreationReceiptParams =
    crate::source_resources::SourceMcpCreationReceiptParams;

pub(crate) type SourceScheduleReceiptParams =
    crate::storage::source_schedule_receipts::SourceScheduleReceiptParams;

pub(crate) type SourceMcpDeliveryParams = crate::source_resources::SourceMcpDeliveryParams;

pub(crate) type SourceAuthorityBindParams = crate::source_resources::SourceAuthorityBindParams;

pub(crate) type SourceAuthorityReleaseParams =
    crate::source_resources::SourceAuthorityReleaseParams;

pub(crate) type SourceResourceCallParams = crate::source_resources::SourceResourceCallParams;

pub(crate) type SourceProcessAccessParams = crate::source_resources::SourceProcessAccessParams;

pub(crate) type SourceScriptControlParams = crate::source_resources::SourceScriptControlParams;

pub(crate) type SourceExternalControlParams = crate::source_resources::SourceExternalControlParams;

pub(crate) type SourceResourceControlParams = crate::source_resources::SourceResourceControlParams;

pub(crate) type SourceServiceCallParams = crate::source_resources::SourceServiceCallParams;

pub(crate) type SourceAuthorityScopeReleaseParams =
    crate::source_resources::SourceAuthorityScopeReleaseParams;

pub(crate) type SourceAuthorityScopeParams = crate::source_resources::SourceAuthorityScopeParams;

pub(crate) type SourceHandoffInspectParams = crate::source_resources::SourceHandoffInspectParams;

pub(crate) type SourceHandoffClaimParams = crate::source_resources::SourceHandoffClaimParams;

pub(crate) type SourceEffectReceiptParams = crate::source_resources::SourceEffectReceiptParams;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ThreadViewParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) history_limit: i64,
    pub(crate) after_head_id: Option<String>,
    pub(crate) refresh_history_presentations: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ThreadInspectManyParams {
    pub(crate) thread_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OwnershipResolveParams {
    pub(crate) threads: Option<Vec<String>>,
    pub(crate) runs: Option<Vec<String>>,
    pub(crate) operations: Option<Vec<String>>,
    pub(crate) inputs: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextInspectionParams {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) head_id: RequiredNullable<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelReferenceExport {
    pub(crate) space_id: String,
    pub(crate) references: Vec<varin_runtime::catalog::model_references::ModelReference>,
    pub(crate) executions: Vec<varin_runtime::catalog::model_references::ExecutionReference>,
    pub(crate) bindings: Vec<varin_runtime::catalog::export::ExportModelBinding>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelReferenceExportBinding {
    pub(crate) item_id: String,
    pub(crate) operation_id: String,
    pub(crate) purpose: String,
    pub(crate) original: Value,
    pub(crate) target: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelExecutionReference {
    pub(crate) reference: String,
    pub(crate) agent_id: String,
    pub(crate) sequence: i64,
    pub(crate) target: varin_runtime::catalog::model_references::ExecutionTarget,
}

pub(crate) type ModelExecutionTarget = varin_runtime::catalog::model_references::ExecutionTarget;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelAgentSource {
    #[serde(rename = "run_id")]
    pub(crate) run_id: String,
    pub(crate) source: LaunchSource,
}

pub(crate) type ModelReferenceKind = varin_runtime::catalog::model_references::ReferenceKind;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelReferenceRecord {
    pub(crate) reference: String,
    pub(crate) space_id: String,
    pub(crate) kind: varin_runtime::catalog::model_references::ReferenceKind,
    pub(crate) owner: String,
    pub(crate) target: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UserChildDispatchCatalog {
    pub(crate) run_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) head_id: RequiredNullable<String>,
    pub(crate) projects: Vec<varin_runtime::catalog::dispatch::ChildProjectSource>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UserChildDispatchReceipt {
    pub(crate) operation_id: String,
    pub(crate) execution_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) actor: varin_runtime::catalog::messages::MessageActor,
    pub(crate) accepted_cursor: i64,
    pub(crate) accepted_at_ms: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationHostDiagnostics {
    pub(crate) accepted_cursor: i64,
    pub(crate) sources:
        Vec<varin_runtime::catalog::context_observations::ContextObservationProducerStatus>,
    pub(crate) retired_gaps:
        Option<Vec<varin_runtime::catalog::context_observations::ContextObservationRetiredGap>>,
    pub(crate) producer_pending: i64,
    pub(crate) producer_gaps:
        Vec<varin_runtime::catalog::context_observations::ContextObservationProducerGap>,
}

pub(crate) type ContextObservationProducerStatus =
    varin_runtime::catalog::context_observations::ContextObservationProducerStatus;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationGap {
    pub(crate) count: i64,
    pub(crate) first_capture_id: String,
    pub(crate) last_capture_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationRetiredGap {
    pub(crate) workspace_id: String,
    pub(crate) count: i64,
    pub(crate) first_capture_id: String,
    pub(crate) last_capture_id: String,
}

pub(crate) type ContextObservationProducerGap =
    varin_runtime::catalog::context_observations::ContextObservationProducerGap;

pub(crate) type EnvironmentObservationEvent =
    varin_runtime::catalog::context_observations::ContextObservationRawEvent;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EnvironmentObservationCapture {
    pub(crate) capture_id: String,
    pub(crate) event: varin_runtime::catalog::context_observations::ContextObservationRawEvent,
}

pub(crate) type EnvironmentObservationReceipt =
    varin_runtime::catalog::context_observations::ContextObservationCaptureReceipt;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EnvironmentObservationSnapshot {
    pub(crate) cursor: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationOriginal {
    pub(crate) owner: varin_runtime::catalog::context_observations::ContextObservationSource,
    pub(crate) id: String,
    pub(crate) raw_ref: String,
    pub(crate) raw_digest: String,
    pub(crate) offset: i64,
    pub(crate) next_offset: i64,
    pub(crate) total_bytes: i64,
    pub(crate) text: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationImportReceipt {
    pub(crate) through_id: i64,
    pub(crate) receipts:
        Vec<varin_runtime::catalog::context_observations::ContextObservationReceipt>,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodeRetrievalDiagnostic {
    pub(crate) kind: String,
    pub(crate) path: Option<String>,
    pub(crate) message: String,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodeRetrievalCoverage {
    pub(crate) sources: Vec<CodeRetrievalSource>,
    pub(crate) semantic: String,
    pub(crate) unexamined: i64,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodeRetrievalCompletion {
    pub(crate) reason: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingVerificationDocument {
    pub(crate) result_revision: Option<i64>,
    pub(crate) merged_result_revision: Option<i64>,
    pub(crate) merge_operation_id: Option<String>,
    pub(crate) branch_id: Option<String>,
    pub(crate) result_tree_hash: Option<String>,
    pub(crate) parent_tree_hash: Option<String>,
    pub(crate) recorded_at: i64,
    pub(crate) window_opened_at: Option<i64>,
    pub(crate) draft_unsaved: Option<bool>,
    pub(crate) note: Option<String>,
    pub(crate) binding: String,
    pub(crate) binding_reason: Option<String>,
    pub(crate) checks: Vec<KernelCommandVerificationRecord>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingReviewDocument {
    pub(crate) result_revision: i64,
    pub(crate) status: String,
    pub(crate) recorded_at: i64,
    pub(crate) review_thread_id: Option<String>,
    pub(crate) review_run_id: Option<String>,
    pub(crate) gate: Option<bool>,
    pub(crate) conclusion: Option<String>,
    pub(crate) findings: Option<Vec<KernelReviewFinding>>,
    pub(crate) error: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationSource {
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) run_id: String,
    pub(crate) anchor_id: String,
    pub(crate) source: LaunchSource,
    pub(crate) epoch: i64,
}

pub(crate) type ContextObservationFact =
    varin_runtime::catalog::context_observations::ContextObservationFact;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextObservationReceipt {
    pub(crate) id: String,
    pub(crate) cursor: i64,
    pub(crate) state: varin_runtime::InputState,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostToolErrorMarker {
    pub(crate) code: String,
    pub(crate) admission: Option<bool>,
    pub(crate) message: Option<String>,
}

pub(crate) type SourceResourceAction = crate::source_resources::SourceResourceAction;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InitialContext {
    pub(crate) resources: Option<varin_runtime::catalog::resources::ContextResources>,
    pub(crate) personalization: Option<ContextPersonalization>,
    pub(crate) effective_system_prompt: String,
    pub(crate) instruction_sources: Vec<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) memory_checkpoint: RequiredNullable<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SubmitLaunch {
    pub(crate) lazy_work_location: Option<LazyWorkLocationParams>,
    pub(crate) agent: Option<varin_runtime::catalog::launches::AgentSelection>,
    pub(crate) inherit_source: Option<bool>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) source: RequiredNullable<LaunchSourceParams>,
    pub(crate) enabled_tools: Vec<String>,
    pub(crate) credential_scope: Option<CredentialScope>,
    pub(crate) child_dispatch: Option<varin_runtime::catalog::dispatch::ChildDispatchCatalog>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LaunchSource {
    #[serde(rename = "native_scope")]
    pub(crate) native_scope: Option<String>,
    #[serde(rename = "environment_run_id")]
    pub(crate) environment_run_id: Option<RequiredNullable<String>>,
    #[serde(rename = "workspace_id")]
    pub(crate) workspace_id: String,
    #[serde(rename = "execution_workspace_id")]
    pub(crate) execution_workspace_id: String,
    #[serde(rename = "branch_id")]
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) branch_id: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) revision: RequiredNullable<i64>,
    pub(crate) mode: varin_runtime::SourceMode,
    #[serde(rename = "live_root")]
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) live_root: RequiredNullable<LiveRoot>,
    #[serde(rename = "resource_owner")]
    pub(crate) resource_owner: varin_runtime::catalog::launches::SourceResourceOwner,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelTextTargetFormat {
    pub(crate) encoding: Option<String>,
    pub(crate) bom: Option<bool>,
    pub(crate) line_ending: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelTextEdit {
    pub(crate) start: i64,
    pub(crate) end: i64,
    pub(crate) text: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelAdapterContribution {
    pub(crate) identity: String,
    pub(crate) id: String,
    pub(crate) version: String,
    pub(crate) protocol_family: String,
    pub(crate) binding_id: String,
    pub(crate) headers: std::collections::BTreeMap<String, String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BotMemorySettings {
    pub(crate) recall_shared: bool,
    pub(crate) write_shared: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelSessionConfiguration {
    pub(crate) retry: Option<Value>,
    pub(crate) tokenizer: Option<varin_runtime::token_count::TokenizerBinding>,
    pub(crate) catalog_model_id: Option<String>,
    pub(crate) provider_id: Option<String>,
    pub(crate) provider_family: String,
    pub(crate) model: String,
    pub(crate) endpoint: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) credential_environment: RequiredNullable<String>,
    pub(crate) allow_anonymous: bool,
    pub(crate) accepts_images: Option<bool>,
    pub(crate) tool_output_visible_bytes: Option<i64>,
    pub(crate) configuration_generation: i64,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) max_output_tokens: RequiredNullable<i64>,
    pub(crate) azure_deployment: Option<RequiredNullable<String>>,
    pub(crate) azure_api_version: Option<RequiredNullable<String>>,
    pub(crate) legacy_max_tokens: Option<bool>,
    pub(crate) include_stream_usage: Option<bool>,
    pub(crate) reasoning_effort: Option<RequiredNullable<String>>,
    pub(crate) anthropic_oauth: Option<bool>,
    pub(crate) adapter_id: Option<String>,
    pub(crate) adapter_version: Option<String>,
    pub(crate) aws_region: Option<String>,
    pub(crate) adapter_identity: Option<String>,
    pub(crate) adapter_binding_id: Option<String>,
    pub(crate) connection:
        Option<varin_runtime::providers::connection_options::ModelHttpConfiguration>,
    pub(crate) context_window_tokens: Option<i64>,
    pub(crate) thinking_level: Option<String>,
    pub(crate) model_options: Option<Value>,
    pub(crate) pricing: Option<varin_runtime::catalog::usage_ledger::UsagePricing>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CredentialScope {
    pub(crate) reference: String,
    pub(crate) authority: String,
    pub(crate) account: String,
    pub(crate) generation: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpInteractionErrorItem {
    pub(crate) id: String,
    pub(crate) binding: varin_runtime::catalog::mcp_interactions::McpInteractionBinding,
    pub(crate) presentation: serde_json::Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlanForkCaptureParams {
    pub(crate) source_thread_id: String,
    pub(crate) source_branch_id: String,
    pub(crate) target_branch_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) head_id: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) inherited_ref: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) captured_ref: RequiredNullable<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextPersonalization {
    pub(crate) memory_snapshot: MemorySnapshot,
    pub(crate) configuration_digest: String,
    pub(crate) mode: String,
    pub(crate) thread_role: String,
    pub(crate) context_composition: Option<ContextComposition>,
    pub(crate) revision: i64,
    pub(crate) thread_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) project_id: RequiredNullable<String>,
    pub(crate) original_sections: Vec<SystemSection>,
    pub(crate) instruction_sources: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UsageDay {
    pub(crate) day: String,
    pub(crate) from_ms: i64,
    pub(crate) to_ms: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UsageCurrentPrice {
    pub(crate) provider_id: String,
    pub(crate) model_id: String,
    pub(crate) pricing: varin_runtime::catalog::usage_ledger::UsagePricing,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LazyWorkLocationParams {
    pub(crate) resource_owner: varin_runtime::catalog::launches::SourceResourceOwner,
    pub(crate) path: String,
    pub(crate) workspace_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LaunchSourceParams {
    pub(crate) native_scope: Option<String>,
    pub(crate) environment_run_id: Option<String>,
    pub(crate) workspace_id: String,
    pub(crate) execution_workspace_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) branch_id: RequiredNullable<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) revision: RequiredNullable<i64>,
    pub(crate) mode: varin_runtime::SourceMode,
    pub(crate) live_root: Option<RequiredNullable<LiveRoot>>,
    pub(crate) resource_owner: varin_runtime::catalog::launches::SourceResourceOwner,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpBinding {
    pub(crate) routes: std::collections::BTreeMap<String, varin_runtime::McpRoute>,
    pub(crate) provenance: varin_runtime::catalog::launches::McpProvenance,
    pub(crate) resources: std::collections::BTreeMap<String, String>,
    pub(crate) reference: String,
    pub(crate) generation: i64,
    pub(crate) tools: Vec<LaunchTool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExtensionToolBinding {
    pub(crate) provider_key: String,
    pub(crate) extension_id: String,
    pub(crate) extension_version: String,
    pub(crate) service_id: String,
    pub(crate) service_version: i64,
    pub(crate) artifact_integrity: String,
    pub(crate) composition: varin_runtime::catalog::service_composition::HostServiceComposition,
    pub(crate) declaration_hash: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) configuration_identity: RequiredNullable<String>,
    pub(crate) tool: LaunchTool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LiveExtensionToolBinding {
    pub(crate) owner_id: String,
    pub(crate) generation: i64,
    pub(crate) binding: ExtensionToolBinding,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LiveMcpBinding {
    pub(crate) owner_id: String,
    pub(crate) binding: McpBinding,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LaunchPolicy {
    pub(crate) name: String,
    pub(crate) version: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentPolicyBinding {
    pub(crate) reference: String,
    pub(crate) generation: i64,
    pub(crate) artifact: varin_runtime::catalog::policy_switch::AgentPolicyArtifactBinding,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HostToolCall {
    pub(crate) output_visible_bytes: Option<RequiredNullable<i64>>,
    pub(crate) run_id: String,
    pub(crate) operation_id: String,
    pub(crate) origin: varin_runtime::execution::ToolOrigin,
    pub(crate) call_id: String,
    pub(crate) name: String,
    pub(crate) schema_version: String,
    pub(crate) arguments: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QuestionAnswer {
    pub(crate) question_id: String,
    pub(crate) selected_option_ids: Vec<String>,
    pub(crate) text: String,
    pub(crate) skipped: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelProcessEnvironmentEntry {
    pub(crate) name: String,
    pub(crate) value: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileLeaseResource {
    pub(crate) path: String,
    pub(crate) scope: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelFileJournalBinding {
    pub(crate) anchor: RecoveryAnchor,
    pub(crate) source_mode: varin_runtime::SourceMode,
    pub(crate) tool: String,
    pub(crate) before_owner_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelExternalFileJournalBinding {
    pub(crate) conversation_id: String,
    pub(crate) turn_id: String,
    pub(crate) before_owner_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecordReference {
    pub(crate) slot: String,
    pub(crate) object_hash: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingDiffStats {
    pub(crate) files: i64,
    pub(crate) insertions: i64,
    pub(crate) deletions: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingResultDocument {
    pub(crate) result_revision: i64,
    pub(crate) branch_id: String,
    pub(crate) parent_ref: Option<String>,
    pub(crate) changed_paths: Vec<String>,
    pub(crate) diff_stats: KernelWorkingDiffStats,
    pub(crate) created_at: String,
    pub(crate) root: String,
    pub(crate) base_root: String,
    pub(crate) base_states: Value,
    pub(crate) path_states: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelWorkingDraftDocument {
    pub(crate) id: String,
    pub(crate) workspace_id: String,
    pub(crate) branch_id: String,
    pub(crate) revision: i64,
    pub(crate) created_at: String,
    pub(crate) root: String,
    pub(crate) provenance: Vec<KernelDraftProvenance>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelSourceProvenanceReference {
    pub(crate) object_hash: String,
    pub(crate) owner_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelCreateEntry {
    pub(crate) path: String,
    pub(crate) state: PathState,
    pub(crate) native_json: Option<String>,
    pub(crate) owner_id: Option<String>,
    pub(crate) source_path: Option<String>,
    pub(crate) source_ref: Option<String>,
    pub(crate) source_record_id: Option<String>,
    pub(crate) source_slot: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchPathChange {
    pub(crate) path: String,
    pub(crate) expected_state: PathState,
    pub(crate) expected_node: Option<String>,
    pub(crate) state: PathState,
    pub(crate) owner_id: Option<String>,
    pub(crate) source_path: Option<String>,
    pub(crate) source_ref: Option<String>,
    pub(crate) source_record_id: Option<String>,
    pub(crate) source_slot: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelBranchChange {
    pub(crate) path: String,
    pub(crate) state: PathState,
    pub(crate) native_json: Option<String>,
    pub(crate) owner_id: Option<String>,
    pub(crate) source_path: Option<String>,
    pub(crate) source_ref: Option<String>,
    pub(crate) source_record_id: Option<String>,
    pub(crate) source_slot: Option<String>,
}

pub(crate) type RecoveryConversation = varin_runtime::RecoveryConversation;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RecoveryAnchor {
    pub(crate) execution_id: String,
    pub(crate) thread_id: String,
    pub(crate) branch_id: String,
    pub(crate) run_id: String,
    pub(crate) entry_id: String,
    pub(crate) epoch: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryReference {
    pub(crate) slot: String,
    pub(crate) object_hash: String,
    pub(crate) owner_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelRecoveryOperationFile {
    pub(crate) path: String,
    pub(crate) expected_json: Option<String>,
    pub(crate) target_json: Option<String>,
    pub(crate) safety_json: Option<String>,
    pub(crate) phase: Option<String>,
    pub(crate) references: Option<Vec<KernelRecoveryReference>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelComputeObject {
    pub(crate) path: String,
    pub(crate) revision: String,
    pub(crate) object_hash: Option<String>,
    pub(crate) owner_id: Option<String>,
    pub(crate) missing: Option<bool>,
    pub(crate) encoding: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelComputeFile {
    pub(crate) path: String,
    pub(crate) recipe_id: Option<String>,
    pub(crate) revision: Option<String>,
    pub(crate) unchanged_revision: Option<String>,
    pub(crate) unchanged_text_identity: Option<String>,
    pub(crate) lines: Option<Vec<i64>>,
    pub(crate) encoding: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct McpTaskResultInput {
    pub(crate) outcome: varin_runtime::Outcome,
    pub(crate) effect: varin_runtime::Effect,
    pub(crate) content: varin_runtime::output::OutputBody<varin_runtime::output::IncomingMedia>,
    pub(crate) kind: varin_runtime::McpTaskResultKind,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodeRetrievalSource {
    pub(crate) id: String,
    pub(crate) family: String,
    pub(crate) status: String,
    pub(crate) targets: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelCommandVerificationRecord {
    pub(crate) id: String,
    pub(crate) run_id: String,
    pub(crate) command: String,
    pub(crate) cwd: String,
    pub(crate) env_summary: Option<KernelVerificationEnvSummary>,
    pub(crate) command_run_id: Option<String>,
    pub(crate) started_at: i64,
    pub(crate) ended_at: i64,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) exit_code: RequiredNullable<i64>,
    pub(crate) cancelled: bool,
    pub(crate) output_handle: Option<String>,
    pub(crate) output_preview: Option<String>,
    pub(crate) actor: KernelVerificationActor,
    pub(crate) binding_generation: i64,
    pub(crate) input_identity: KernelVerificationInputIdentity,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) input_changed_during_run: RequiredNullable<bool>,
    pub(crate) relation_to_published: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelReviewFinding {
    pub(crate) severity: String,
    pub(crate) file: Option<String>,
    pub(crate) line: Option<i64>,
    pub(crate) message: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LiveRoot {
    pub(crate) host_id: String,
    pub(crate) canonical_root: String,
    pub(crate) root_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MemorySnapshot {
    pub(crate) revision: i64,
    pub(crate) memories: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextComposition {
    pub(crate) scope_id: String,
    pub(crate) selection_revision: i64,
    pub(crate) transforms: Vec<ContextTransform>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SystemSection {
    pub(crate) name: String,
    pub(crate) content: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LaunchTool {
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) description: String,
    pub(crate) schema: Value,
    #[serde(rename = "output_schema")]
    pub(crate) output_schema: Value,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) metadata: RequiredNullable<varin_runtime::execution::ToolMetadata>,
    pub(crate) requirements: Option<varin_runtime::execution::ToolRequirements>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelDraftProvenance {
    pub(crate) path: String,
    #[serde(deserialize_with = "required_nullable")]
    pub(crate) base_revision: RequiredNullable<String>,
    pub(crate) encoding: String,
    pub(crate) bom: bool,
    pub(crate) local_edit_revision: i64,
    pub(crate) revision: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelVerificationEnvSummary {
    pub(crate) path: Option<bool>,
    #[serde(rename = "VIRTUAL_ENV")]
    pub(crate) virtual_env: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelVerificationActor {
    pub(crate) authority_instance_id: String,
    pub(crate) session_id: String,
    pub(crate) worker_id: String,
    pub(crate) worker_generation: i64,
    pub(crate) run_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KernelVerificationInputIdentity {
    pub(crate) kind: String,
    pub(crate) branch_id: Option<String>,
    pub(crate) root: Option<String>,
    pub(crate) start_tree_hash: Option<String>,
    pub(crate) end_tree_hash: Option<String>,
    pub(crate) reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextTransform {
    pub(crate) provider_id: String,
    pub(crate) content_version: String,
    pub(crate) sections: Vec<ContextFragment>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContextFragment {
    pub(crate) name: String,
    pub(crate) kind: String,
    pub(crate) content: String,
}

pub(crate) fn validate_generated_method_params(method: &str, params: &Value) -> Result<(), String> {
    match method {
        "runtime.input.inheritedReceipt" => InputSubmitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.organization.receipt" => OrganizationCommandParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.organization.creationDefaults" => ThreadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.organization.initialize" => OrganizationInitializeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.organization.command" => OrganizationCommandParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.organization.invocation" => OrganizationInvocationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.organization.read" => OrganizationReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.organization.entry" => OrganizationEntryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_reference.export" => ModelReferenceExportParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_reference.agent_source" => ModelAgentSourceParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_reference.file_state" => ModelReferenceFileStateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_reference.register" => ModelReferenceRegisterParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_reference.resolve" => ModelReferenceResolveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_reference.target" => ModelReferenceTargetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "text.encodings" => KernelTextEncodingsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "text.decode" => KernelTextDecodeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "text.serialize" => KernelTextSerializeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventAttachment.read" => {
            FollowupEventAttachmentReadParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.followup.eventTransport.get" => EventTransportKey::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.sourceRoute.put" => FollowupSourceRoute::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.sourceRoute.list" => FollowupSourceRouteListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.sourceRoute.remove" => FollowupSourceRouteRemove::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventTransport.bind" => EventTransportBind::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventTransport.read" => EventTransportRead::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventTransport.ack" => EventTransportAck::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventTransport.release" => EventTransportAccess::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventTransport.sources" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventTransport.imports" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventTransport.importReleased" => {
            FollowupEventSourceIdentity::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.followup.arrangements.list" => FollowupArrangementListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.arrangement.put" => FollowupArrangementPutParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.events.receive" => FollowupEventReceiveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.events.receiveDurable" => FollowupEventReceiveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventSources.list" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventSources.get" => FollowupEventSourceIdentity::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.eventSources.status" => {
            FollowupEventSourceStatusParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.followup.backlog" => FollowupBacklogParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.observations.importSources" => {
            ContextObservationImportSources::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.context.observations.capture" => {
            ContextObservationCaptureBatch::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.context.observations.receipt" => {
            ContextObservationReceiptLookup::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.context.observations.snapshot" => ContextObservationSnapshot::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.observations.read" => ContextObservationRead::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.observations.importPosition" => {
            ContextObservationImportPosition::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.context.observations.import" => ContextObservationImport::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.observations.sources" => ContextObservationSources::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.observations.admit" => ContextObservationAdmit::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "model.adapters.retain" => ModelAdaptersRetainParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "model.adapters.release" => ModelAdaptersReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "model.adapters.publish" => ModelAdaptersPublishParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "model.adapters.revoke" => ModelAdaptersRevokeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.registration.prepare" => FollowupFilePrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.inspect_read_scope" => SourceReadScopeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.close_read_scope" => SourceReadScopeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.file_observation" => SourceFileObservationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.scope.remove" => BotScopeSuspension::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.work.hold" => BotWorkHoldParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.work.pending" => BotWorkPendingParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.work.admit" => BotWorkAdmitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.matters.list" => BotScopeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.matters.update" => BotMatterUpdate::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.scope.inspect" => BotScopeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.history.read" => BotHistoryReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.activity.read" => BotActivityParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.gate.publish" => BotExecutionGate::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.memory.policy" => BotMemoryPolicyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.memory.schedule" => BotMemoryScheduleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.thread.create" => BotThreadCreateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.entry.resolve" => BotThreadCreateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.scope.suspend" => BotScopeSuspension::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.scope.status" => BotScopeSuspension::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.scope.resume" => BotScopeSuspension::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.memory_work.admit" => MemoryWorkAdmit::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.memory_work.read" => MemoryWorkReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.memory_work.status" => MemoryWorkReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.memory_work.list" => MemoryWorkListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.memory_work.update" => MemoryWorkUpdate::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inference.receipt_pending" => InferenceReceiptPendingParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inference.admit" => InferenceAdmitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.knowledge_inference.admit" => KnowledgeInferenceAdmit::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.knowledge_inference.read" => KnowledgeInferenceReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.knowledge_inference.status" => KnowledgeInferenceReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.knowledge_inference.cancel" => KnowledgeInferenceReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.knowledge_inference.finish" => KnowledgeInferenceFinish::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_text.admit" => ModelTextAdmit::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_text.read" => ModelTextReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_text.status" => ModelTextReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model_text.cancel" => ModelTextReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inference.generate" => InferenceGenerateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inference.session" => InferenceSessionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inference.dispatch" => InferenceOwnerParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inference.status" => InferenceOwnerParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inference.settle" => InferenceSettleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.inspect" => McpInteractionReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.context" => McpInteractionReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.delivery.released" => {
            McpInteractionControlParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.mcp.sampling.review_output" => McpSamplingOutputReviewParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.sampling.review_request" => {
            McpSamplingRequestReviewParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.mcp.sampling.generate" => McpSamplingGenerateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.open" => McpInteractionOpenParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.error.open" => McpInteractionErrorOpenParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.list" => McpInteractionListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.read" => McpInteractionReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.respond" => McpInteractionRespondParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.pending" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.response.begin" => {
            McpInteractionControlParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.mcp.interaction.response.settle" => {
            McpInteractionSettleParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.mcp.interaction.close" => McpInteractionCloseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.complete" => McpInteractionControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.interaction.release_source" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.external.command" => KernelExternalCommandParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.managed_process.pending" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.managed_process.terminal" => ManagedProcessTerminalParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.managed_process.cell" => ManagedProcessCellParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.managed_process.accept" => ManagedProcessAcceptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.managed_process.begin" => ManagedProcessBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.event.accept" => ComputerEventCommand::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.event.cancel" => ComputerEventCancellation::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.request.create" => ComputerRequestCreateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.request.list" => ComputerRequestListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.decision.begin" => ComputerDecisionBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.decision.settle" => ComputerDecisionSettleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.request.cancel" => ComputerRequestCancelParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.request.reconcile" => ComputerRequestReconcileParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.request.wait" => ComputerRequestWaitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tools.inspect" => NestedToolInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tools.invoke" => NestedToolInvokeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.computer.scope" => ComputerScopeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.research.scopes" => ResearchScopeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.begin" => HostJobBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.code_exchange.queue" => CodeExchangeQueueParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.code_exchange.control" => CodeExchangeControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.code_exchange.request" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.code_exchange.pending" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.user" => HostJobUserParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.accept" => HostJobAcceptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.deferred.accept" => HostJobDeferredAcceptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.deferred.rule.inspect" => {
            HostJobDeferredRuleInspectParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.host_job.deferred.rule.set" => HostJobDeferredRuleSetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.deferred.retry" => HostJobDeferredRuleInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.deferred.artifacts.freeze" => {
            DeferredArtifactFreezeParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.host_job.deferred.artifacts.restore" => {
            DeferredArtifactRestoreParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.host_job.deferred.pending" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.deferred.request" => HostJobBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.deferred.claim" => HostJobBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.sources" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.pending" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.acceptance" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.terminal" => HostJobTerminalParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.observe" => HostJobObserveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.projects" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.sync" => CalendarSyncParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.list" => CalendarProjectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.occurrences" => CalendarDefinitionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.run" => CalendarRunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.prepare" => CalendarOccurrenceParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.occurrence.control" => {
            CalendarOccurrenceControlParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.calendar.calculated" => CalendarCalculatedParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.admit" => CalendarAdmitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.preparation.failed" => {
            CalendarPreparationFailedParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.calendar.pending" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.calendar.calculation.retry" => CalendarCalculationRetryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.goal.start" => GoalStartParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.goal.update" => GoalUpdateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.goal.control" => GoalControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.goal.list" => ThreadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.resources.refresh" => ResourceRefreshParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.resources.snapshot" => ResourceSnapshotParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.registrations.pending" => FollowupPendingParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.registration.cancel" => {
            FollowupRegistrationCancelParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.followup.register" => FollowupRegisterAdmissionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.files" => FollowupFilesParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.metrics" => FollowupMetricWorksParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.metric.observe" => FollowupMetricObserveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.research" => FollowupResearchWorksParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.research.observe" => FollowupResearchObserveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.log.observe" => FollowupLogObserveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.file.observe" => FollowupFileObserveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.file.release" => FollowupFileReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.list" => ThreadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.get" => FollowupGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.occurrences" => FollowupOccurrencesParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.occurrence" => FollowupOccurrenceGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.update" => FollowupUpdateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.followup.control" => FollowupControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.recovery.range" => RecoveryRangeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.run.recovery" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.recovery.labels" => RecoveryLabelsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.navigation.prepare" => NavigationSelectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.navigate" => NavigationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.navigation.receipt" => NavigationReceiptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.recovery.workspaces" => NavigationReceiptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.recovery.sources" => NavigationReceiptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.operation.recovery.anchor" => OperationInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.fork" => BranchForkParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.delete" => BranchDeleteParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.plan.view" => PlanViewParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.plan.contains" => PlanContainsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context_job.preview" => ContextJobPreviewParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context_job.create" => ContextJobCreateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context_job.inspect" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context_job.list" => HistoryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context_job.publish" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context_job.resume" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.inspect" => ContextInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.refresh" => ContextRefreshParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.memory.reconcile" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.plan.reconcile" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.history.page" => HistoryPageParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.tree" => ConversationTreeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.history.body" => HistoryBodyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.output.media.read" => MediaReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.operations.active" => ThreadOperationsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_tool.reconcile" => HostToolReconcileParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.run.reconcile" => RunReconcileParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.launch.fail" => LaunchFailedParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.inspect" => ThreadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.list" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.usage" => ThreadUsageParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.usage.summary" => UsageSummaryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model.presentations" => ModelPresentationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.catalog.list" => ThreadCatalogQuery::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.bot.session.recent" => BotRecentSessionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.attention.read" => PrincipalQuery::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.branch.workspace.set" => SetBranchWorkspace::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.update" => ThreadMetadataUpdateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.title.prepare" => ThreadTitlePrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.title.finish" => ThreadTitleFinishParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.delete" => ThreadDeleteParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.read" => ThreadReadPositionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.enqueue" => InputEnqueueParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.enqueueReceipt" => InputEnqueueParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.edit" => InputEditParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.sendNow" => InputSendNowParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.cancel" => InputCancelParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.inspect" => InputHandleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.list" => HistoryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.launch.select" => LaunchSelectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.launch.mcp.prepare" => McpPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.launch.extensions.prepare" => ExtensionPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tools.select" => ToolSelectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tools.ready" => ToolReadyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.launch.policy.prepare" => PolicyPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.policy.select" => PolicySelectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.policy.ready" => PolicyReadyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.policy.cancel" => PolicyCancelParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.policy.fail" => PolicyFailParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.policy.inspect" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.launch.inspect" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.launch.list" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.run.start" => RunStartParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.launch.driver.prepare" => DriverPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.model" => DriverModelParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.tool" => DriverToolParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.checkpoint" => DriverCheckpointParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.deliver" => DriverDeliveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.receipt" => DriverReceiptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.context" => DriverContextParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.finish" => DriverFinishParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.wait" => DriverWaitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.driver.cancel" => DriverCancelParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model.select" => ModelSelectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.model.inspect" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.status" => RuntimeStatusParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.park.reserve" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.park.release" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inbox.reconcile" => InboxReconcileParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inbox.rejections" => InboxRejectionsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.inbox.dismiss" => InboxDismissParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.material.retention" => MaterialRetentionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.source.retirement" => SourceRetirementParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.source.preparation" => SourcePreparationRetentionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.content.collect" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tokenizers.open" => KernelTokenizerOpenParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.retry.evaluate" => ModelRetryEvaluateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tokenizers.count" => KernelTokenizerCountParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tokenizers.close" => KernelTokenizerLeaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tokenizers.references" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.admission.inspect" => AdmissionInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.create" => ThreadCreateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.principals.initialize" => PrincipalInitializeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.message_time.configure" => MessageTimeConfigParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.submit" => InputSubmitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.input.receipt" => InputSubmitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.run.scope" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.run.inspect" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.run.failure" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.run.cancel" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.run.resume" => RunResumeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.permission.open" => PermissionOpenParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.permission.decide" => PermissionDecideParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.permission.consume" => PermissionOpenParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.question.answer" => QuestionAnswerParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.operation.inspect" => OperationInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.operation.calls" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.operation.status" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.operation.cancel" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.process.access" => RuntimeProcessAccessParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.events.read" => EventsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.observer.read" => ObserverReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.observer.delivery" => ObserverDeliveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.subscribe" => KernelProcessSubscribeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.subscription.ack" => KernelProcessSubscriptionAckParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.subscription.unsubscribe" => KernelProcessSubscriptionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.spawn" => KernelProcessSpawnParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.read" => KernelProcessReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.write" => KernelProcessWriteParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.resize" => KernelProcessResizeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.interaction.inspect" => KernelProcessInteractionInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.kill" => KernelProcessKillParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.inspect" => KernelProcessHandleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.list" => KernelProcessListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "process.release" => KernelProcessHandleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "kernel.handshake" => KernelHandshakeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "kernel.ping" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "kernel.shutdown" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.health" => KernelHealthParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.handoff.claim" => KernelSourceHandoffClaimParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "authority.grant.issue" => KernelGrantIssueParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "authority.grant.revoke" => KernelGrantTargetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "authority.grant.retire" => KernelGrantRetireParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.snapshot" => KernelSnapshotParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.putBlob.begin" => KernelPutBlobBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.putBlob.chunk" => KernelPutBlobChunkParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.putBlob.finish" => KernelPutBlobFinishParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.putBlob.abort" => KernelPutBlobAbortParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.blob.release" => KernelBlobReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.blob.releaseBatch" => KernelBlobReleaseBatchParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.getBlob" => KernelGetBlobParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.object.rebindOwner" => KernelObjectOwnerRebindParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.read.check" => KernelFileReadCheckParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.read" => KernelFileReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.text.conversions" => KernelFileTextConversionsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.root.register" => KernelFileRootRegisterParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.operation.list" => KernelFileOperationListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.operation.reconcile" => KernelFileOperationReconcileParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.lease.acquire" => KernelFileLeaseAcquireParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.lease.wait" => KernelFileLeaseAcquireParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.lease.check" => KernelFileLeaseAcquireParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.lease.release" => KernelFileLeaseReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.capture" => KernelFileCaptureParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.captureBatch" => KernelFileCaptureBatchParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.apply" => KernelFileApplyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.writeText" => KernelFileWriteTextParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.mkdir" => KernelFileMkdirParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.remove" => KernelFileRemoveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.rename" => KernelFileRenameParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.scan" => KernelFileScanParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.measure" => KernelFileMeasureParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.materialize" => KernelFileMaterializeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.objectView.prepare" => KernelObjectViewPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.objectView.release" => KernelObjectViewParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.materializedView.prepare" => KernelMaterializedViewPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.materializedView.check" => KernelMaterializedViewParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.executionView.inspect" => KernelExecutionViewParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.childEnvironment.settle" => KernelChildEnvironmentSettleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "file.materializedView.release" => KernelMaterializedViewParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.record.put" => KernelRecordPutParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.record.get" => KernelRecordGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.record.list" => KernelRecordListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.experiment.artifacts" => KernelExperimentArtifactsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.experiment.recovery" => KernelExperimentRecoveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.experiment.logChunks" => KernelExperimentLogChunksParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.record.workspaces" => KernelRecordWorkspacesParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.record.release" => KernelRecordReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.ui.cleanup" => KernelUiCleanupParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.result.prepare" => KernelWorkingResultPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.result.publish" => KernelWorkingResultPublishParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.result.candidate.release" => {
            KernelWorkingResultCandidateReleaseParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "working.result.put" => KernelWorkingResultPutParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.result.get" => KernelWorkingResultGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.result.list" => KernelWorkingResultListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.result.release" => KernelWorkingResultReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.draft.put" => KernelWorkingDraftPutParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.draft.get" => KernelWorkingDraftGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.draft.list" => KernelWorkingDraftListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.draft.release" => KernelWorkingDraftReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.create.begin" => KernelCreateBranchBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.create.append" => KernelCreateBranchAppendParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.create.finish" => KernelCreateBranchFinishParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.create.abort" => KernelCreateBranchAbortParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.read" => KernelBranchReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.path.inspect" => KernelBranchPathInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.path.apply" => KernelBranchPathApplyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.rename" => KernelBranchRenameParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.fork" => KernelBranchForkParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.adopt" => KernelWorkspaceAdoptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.backend.inspect" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.backend.settings" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.open" => KernelWorkspaceOpenParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.inspect" => KernelWorkspaceAddress::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.acquire" => KernelWorkspaceLeaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.release" => KernelWorkspaceLeaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.mount" => KernelWorkspaceAddress::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.bind" => KernelWorkspaceBindParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.fork" => KernelWorkspaceForkParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.result.prepare" => KernelWorkspaceResultPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "workspace.close" => KernelWorkspaceAddress::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.write.begin" => KernelBranchWriteBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.write.append" => KernelBranchWriteAppendParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.write.finish" => KernelBranchWriteFinishParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.write.abort" => KernelBranchWriteAbortParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.publish" => KernelBranchPublishParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.pin" => KernelBranchPinParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.unpin" => KernelBranchUnpinParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.diff" => KernelBranchDiffParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.objects" => KernelBranchObjectsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "branch.delete" => KernelBranchDeleteParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "pin.read" => KernelPinReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.operation.get" => KernelRecoveryOperationGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.turn.start" => KernelRecoveryTurnStartParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.turn.get" => KernelRecoveryTurnGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.turn.pending" => KernelWorkspaceIdentityParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.turn.settle" => KernelRecoveryTurnSettleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.checkpoint.create" => KernelRecoveryCheckpointCreateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.checkpoint.list" => KernelRecoveryCheckpointListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.points" => KernelFileRecoveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.statistics" => KernelWorkspaceIdentityParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.files.restore" => KernelFileRecoveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.point.create" => KernelFileRecoveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.point.release" => KernelFileRecoveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.entry.resolve" => KernelRecoveryEntryResolveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.change.before" => KernelRecoveryChangeBeforeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.change.get" => KernelRecoveryChangeGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.change.list" => KernelRecoveryChangeListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.change.after" => KernelRecoveryChangeAfterParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.operation.create" => KernelRecoveryOperationCreateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.operation.file.cas" => KernelRecoveryOperationFileCasParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.operation.complete" => KernelRecoveryOperationCompleteParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.operation.conflicts" => {
            KernelRecoveryOperationConflictsParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "recovery.operation.list" => KernelRecoveryOperationListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.operation.branch" => KernelBranchRecoveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "recovery.operation.release" => KernelRecoveryOperationReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "operation.get" => KernelOperationGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "operation.release" => KernelOperationReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "storage.gc" => KernelGcParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "compute.start" => KernelComputeStartParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "compute.read" => KernelComputeReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "compute.cancel" => KernelComputeHandleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "compute.release" => KernelComputeHandleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "compute.grammar.register" => KernelComputeGrammarParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.dependencies.pending" => ChildRecoveryOperationsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.dependencies.release" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.user.catalog" => UserChildDispatchCatalogParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.user.accept" => UserChildDispatchAcceptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.user.receipt" => UserChildDispatchCommand::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.continuation.accept" => ChildContinuationAcceptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.execution.inspect" => ChildExecutionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.execution.for_run" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.execution.list" => ChildExecutionListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.handoffs" => ChildHandoffFactsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.execution.report.read" => {
            ChildExecutionReportReadParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.child.list" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.inspect" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.report.read" => ChildReportReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.for_thread" => ThreadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.source.ready" => ChildSourceReadyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.settle" => ChildSettleParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.result.candidate" => ChildResultCandidateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.result.published" => ChildResultPublishedParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.prepare" => ChildPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.fail" => ChildFailParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.progress" => ChildProgressParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.model.commit" => DelegationModelCommitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.model.prepare" => DelegationModelPrepareParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.model.read" => ChildExecutionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.cancel" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tree.cancel" => TreeCancelParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.capabilities" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context_job.definition" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.source.tools" => SourceToolsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.tools.catalog" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.release" => ChildExecutionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.observations.reconcile" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.source.cleanup" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.child.wait.cancel" => ChildWaitParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.family.list" => FamilyListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.family.runs" => FamilyRunsParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.family.read" => FamilyReadParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.family.item" => FamilyItemParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.messages.send" => MessageSendParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.messages.control" => MessageControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.messages.list" => MessageListParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.messages.get" => MessageGetParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.messages.feed" => MessageFeedParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.task.update" => HostJobTaskUpdateParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.access" => HostJobAccessParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.task.context" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.task.read" => HostJobAccessParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.task.finish" => HostJobBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.host_job.task.holder_released" => HostJobBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.resource.begin" => McpResourceBeginParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.resource.holder_released" => {
            McpResourceHolderReleasedParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.mcp.resource.creation_failed" => {
            McpResourceCreationFailedParams::deserialize(params)
                .map(|_| ())
                .map_err(|error| error.to_string())
        }
        "runtime.mcp.resource.accept" => McpResourceAcceptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.resource.listener" => McpResourceListenerParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.resource.notify" => McpResourceNotifyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.resource.pending" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.resource.context" => OperationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.resource.access" => McpResourceAccessParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.mcp.resource.release_source" => RunParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.capabilities" => SourceCapabilitiesParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.open" => SourceAuthorityOpenParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.seal" => SourceAuthorityAddress::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.mcp.holder" => SourceMcpHolderParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.mcp.child" => SourceMcpChildParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.mcp.derivation" => SourceMcpDerivationParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.mcp.creation_receipt" => SourceMcpCreationReceiptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.schedule.receipt" => SourceScheduleReceiptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.mcp.delivery" => SourceMcpDeliveryParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.bind" => SourceAuthorityBindParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.inspect" => SourceAuthorityAddress::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.release" => SourceAuthorityReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.resource.authorize" => SourceResourceCallParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.process.access" => SourceProcessAccessParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.script.control" => SourceScriptControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.external.control" => SourceExternalControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.resource.execute" => SourceResourceCallParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.resource.observe" => SourceResourceControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.resource.cancel" => SourceResourceControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.service.call" => SourceServiceCallParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.release_scope" => SourceAuthorityScopeReleaseParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.inspect_scope" => SourceAuthorityScopeParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.retention" => KernelEmptyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.handoff" => SourceHandoffInspectParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.authority.claim_handoff" => SourceHandoffClaimParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.integration.receipt" => SourceEffectReceiptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.file.receipt" => SourceEffectReceiptParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "source.resource.release" => SourceResourceControlParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.view" => ThreadViewParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.thread.inspectMany" => ThreadInspectManyParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.ownership.resolve" => OwnershipResolveParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "runtime.context.inspection" => ContextInspectionParams::deserialize(params)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        _ => Ok(()),
    }
}

pub(crate) fn validate_generated_working_document(
    record_type: &str,
    document: &Value,
) -> Result<(), String> {
    match record_type {
        "working.result" => KernelWorkingResultDocument::deserialize(document)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.draft" => KernelWorkingDraftDocument::deserialize(document)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.verification.child" => KernelWorkingVerificationDocument::deserialize(document)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.verification.parent" => KernelWorkingVerificationDocument::deserialize(document)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        "working.review" => KernelWorkingReviewDocument::deserialize(document)
            .map(|_| ())
            .map_err(|error| error.to_string()),
        _ => Ok(()),
    }
}
