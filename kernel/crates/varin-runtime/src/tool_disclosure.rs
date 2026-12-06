//! A stable model interface over the original executable directory. Disclosure is conversation
//! data; it never adds declarations to the provider's tools or grants execution authority.
use crate::execution::{ExecutionError, ModelFailure, ToolSchema};
use serde_json::json;

pub const DESCRIBE: &str = "tool_describe";
pub const INVOKE: &str = "tool_invoke";
/// Read both current calls and retained historical gateway calls for presentation.
pub fn invoked_name(arguments: &serde_json::Value) -> Option<&str> {
    arguments["name"].as_str().or_else(|| arguments["reference"]["name"].as_str())
}
pub const GROUPS: &[(&str, &str)] = &[
    ("files", "File reading, editing and recovery"),
    ("execution", "Processes, terminal interaction and managed scripts"),
    ("collaboration", "Agents, conversation history, code exchange and follow-ups"),
    ("documents", "Web search, page/document reading and retained material collections"),
    ("media", "Images and interactive content"),
    (
        "research",
        "Scholarly search and publication relationships",
    ),
    (
        "desktop",
        "Desktop observation, input and control assignments",
    ),
    ("browser", "Browser resources, devices and connected pages; observation, input and file transfer"),
    ("office", "DOCX/XLSX/PPTX files, rendering and conversion; connected Office applications"),
    (
        "environment",
        "Desktop setup, software installation and service forwarding",
    ),
    ("settings", "Read and change application settings"),
    (
        "development",
        "Inspect Varin contracts and develop extensions",
    ),
    ("extensions", "Other installed extension capabilities"),
    ("mcp", "Configured MCP services and already declared tools; mcp_discover explores selected servers"),
];

pub fn schemas() -> Vec<ToolSchema> {
    definitions().to_vec()
}

fn definitions() -> &'static [ToolSchema] {
    static DEFINITIONS: std::sync::OnceLock<Vec<ToolSchema>> = std::sync::OnceLock::new();
    DEFINITIONS.get_or_init(build_schemas)
}

fn build_schemas() -> Vec<ToolSchema> {
    [
        (DESCRIBE, "Look up a tool's parameters and documentation, including tools that are not in your tool list. Pass name or names for known tools, query to search, or namespace to browse a group. Multi-operation tools return their operations; pass operation for one operation's parameters, or detail:'full' for the complete contract (follow next to page, or path for a JSON pointer such as /examples). In scripts, call tools with tools.invoke({name, arguments}) and read result.completion.kind, result.completion.content.data and parts. MCP servers use mcp_discover and mcp_call.".into(),
         json!({"type":"object","additionalProperties":false,"properties":{"namespace":{"type":"string","minLength":1},"name":{"type":"string","minLength":1},
             "names":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"string","minLength":1}},
             "query":{"type":"string","minLength":1},"detail":{"type":"string","enum":["summary","full"]},
             "operation":{"type":"string","minLength":1},"path":{"type":"string"},"cursor":{"type":"string","minLength":1,"description":"Use alone; continues the same frozen directory and query."}}})),
        (INVOKE, "Call a tool that is not in your tool list. name is the tool; arguments holds that tool's own parameters directly. Look up the parameters with tool_describe first. The call runs with the same permissions as any other tool.".into(),
         json!({"type":"object","additionalProperties":false,"required":["name","arguments"],"properties":{
             "name":{"type":"string","minLength":1},
             "arguments":{"type":"object"}}})),
    ].into_iter().map(|(name, description, schema)| ToolSchema {
        name: name.into(), version: "1".into(), description, schema,
        requirements: None, output_schema: None, metadata: None,
    }).collect()
}

pub fn is_gateway(tool: &ToolSchema) -> bool {
    // Saved request descriptions can predate a wording change. Recognition follows the
    // callable contract while serialization preserves the original frozen description.
    definitions().iter().any(|owned| owned.name == tool.name
        && owned.version == tool.version && owned.schema == tool.schema
        && owned.requirements == tool.requirements && owned.metadata == tool.metadata
        && owned.output_schema == tool.output_schema)
}

pub fn enabled(tools: &[ToolSchema]) -> bool {
    // A retained gateway with a stale contract must not expose every deferred function.
    // Its actual invocation still requires is_gateway and the original directory's exact pin.
    definitions().iter().all(|owned| tools.iter().any(|tool| tool.name == owned.name))
}

/// Included in every provider declaration list; deferred tools require the registered gateway.
pub fn is_always_declared(name: &str) -> bool {
    // The MCP owner already selects direct tools and its discovery/call entrypoints.
    // Deferred server tools stay behind mcp_call and are absent from this directory.
    name.starts_with("mcp_") || matches!(
        name,
        DESCRIBE
            | INVOKE
            | "work_locations"
            | "file_read"
            | "file_list"
            | "file_search"
            | "file_write"
            | "recovery_points"
            | "file_restore"
            | "file_edit"
            | "code_retrieval"
            | "retrieval_control"
            | "process_spawn"
            | "process_read"
            | "process_write"
            | "process_inspect"
            | "process_resize"
            | "process_stop"
            | "wait_process"
            | "script_open"
            | "script_run"
            | "script_close"
            | "dispatch"
            | "child_status"
            | "child_cancel"
            | "child_report"
            | "wait_child"
            | "threads"
            | "read_thread"
            | "send"
            | "agent_rename"
            | "submit_code"
            | "update"
            | "ask_user"
            | "question_status"
            | "todo"
            | "memory"
            | "matters"
            | "goal_report"
            | "follow_up"
            | "websearch"
            | "webfetch"
            | "image_generate"
            | "image_edit"
            | "render_ui"
            | "resource_read"
    )
}

/// None preserves tool-free auxiliary jobs and callers without the native disclosure interface.
pub fn model_tools(tools: &[ToolSchema]) -> Option<Vec<ToolSchema>> {
    model_tools_for(tools, None)
}

/// The exact direct set belongs to the prepared request; the full directory still owns execution.
pub fn model_tools_for(tools: &[ToolSchema], direct: Option<&[String]>) -> Option<Vec<ToolSchema>> {
    if !enabled(tools) {
        return None;
    }
    let mut visible = tools
        .iter()
        .filter(|tool| is_declared_for(tool, direct))
        .cloned()
        .collect::<Vec<_>>();
    visible.sort_by(|a, b| a.name.cmp(&b.name));
    Some(visible)
}

pub fn is_declared(tool: &ToolSchema) -> bool {
    is_always_declared(&tool.name)
        || tool.metadata.as_ref().is_some_and(|metadata| metadata.always_declared)
}

pub fn is_declared_for(tool: &ToolSchema, direct: Option<&[String]>) -> bool {
    direct.map_or_else(|| is_declared(tool), |names| names.contains(&tool.name))
}

pub fn deferred_roster(tools: &[ToolSchema], direct: Option<&[String]>) -> Option<String> {
    if !enabled(tools) { return None; }
    let mut groups = std::collections::BTreeMap::<&str, Vec<&str>>::new();
    for tool in tools {
        if !is_declared_for(tool, direct) {
            if let Some(group) = namespace(&tool.name).filter(|group| *group != "mcp") {
                groups.entry(group).or_default().push(&tool.name);
            }
        }
    }
    if groups.is_empty() { return None; }
    let mut text = r#"More tools are available through tool_invoke. They are not in your tool list, so calling them directly fails; call tool_invoke({"name": "<tool>", "arguments": {<its parameters>}}). tool_describe gives a tool's parameters."#.to_owned();
    for (group, purpose) in GROUPS {
        if let Some(names) = groups.get_mut(group) {
            names.sort_unstable();
            text.push_str(&format!("\n- {group} ({purpose}): {}", names.join(", ")));
        }
    }
    Some(text)
}

pub(crate) fn tool_identity_diagnostic(code: &str) -> Option<&'static str> {
    match code {
        "duplicate_tool_call_id" => Some("The model response contains more than one tool call with the same call ID."),
        "duplicate_responses_stream_tool_call" => Some("Separate Responses output_item.done items used the same tool call ID."),
        "duplicate_responses_terminal_tool_call" => Some("The final Responses output contains more than one item with the same tool call ID."),
        "conflicting_responses_tool_call" => Some("The final Responses output and its earlier output_item.done event disagree about a tool call."),
        _ => None,
    }
}

pub(crate) fn correction(failure: &ModelFailure, tools: &[ToolSchema], direct: Option<&[String]>) -> Option<String> {
    let name = failure.tool_name.as_deref().and_then(diagnostic_tool_name);
    let deferred_call = |name: &str| format!(
        r#"{name} is available through tool_invoke({{"name": "{name}", "arguments": {{…}}}})."#);
    let invalid_arguments = "A tool call needs one JSON object matching the tool's parameters.";
    let discovery = if enabled(tools) { "tool_describe with a query finds the tool for a job." }
        else { "The tools you can call are in your tool list." };
    let unavailable = |name: Option<&str>| name.map_or_else(
        || format!("That tool is unavailable in this conversation. {discovery}"),
        |name| format!("There is no tool named {name} in this conversation. {discovery}"));
    let schema_source = if enabled(tools) { "your tool list or tool_describe" } else { "your tool list" };
    let advice = match failure.code.as_str() {
        "tool_not_declared" => deferred_call(name.as_deref()?),
        "unknown_tool_schema" => unavailable(name.as_deref()),
        "stale_tool_schema" => match name {
            Some(name) => format!("The call to {name} used an outdated schema. Its current parameters are in {schema_source}."),
            None => format!("A call used an outdated schema. Current parameters are in {schema_source}."),
        },
        "provider_tool_rejected" => {
            let advice = match name {
                Some(name) if enabled(tools) && tools.iter().any(|tool| tool.name == name && !is_declared_for(tool, direct)) => deferred_call(&name),
                Some(name) if !tools.iter().any(|tool| tool.name == name) => unavailable(Some(&name)),
                _ => invalid_arguments.to_owned(),
            };
            return Some(format!("The model service did not accept the response you gave at this point, and none of its tool calls ran. {advice}"));
        },
        "invalid_tool_arguments" => invalid_arguments.to_owned(),
        "invalid_tool_call" => "The tool call was incomplete or malformed.".to_owned(),
        code => tool_identity_diagnostic(code)?.to_owned(),
    };
    Some(format!("The response you gave at this point was not accepted, and none of its tool calls ran. {advice}"))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Presentation { #[default] General, Code, Research, Office, Bot }

impl Presentation {
    pub fn from_focus(focus: &str) -> Self {
        match focus {
            "code" => Self::Code, "research" => Self::Research, "office" => Self::Office,
            _ => Self::General,
        }
    }
}

/// Presentation selects declarations from the executable directory; it never grants a tool.
pub fn direct_tools(tools: &[ToolSchema], presentation: Presentation) -> Option<Vec<String>> {
    if !enabled(tools) { return None; }
    let mut names = tools.iter().filter(|tool| {
        let name = tool.name.as_str();
        if name.starts_with("mcp_") || is_gateway(tool) { return true; }
        match presentation {
            Presentation::Bot => matches!(name,
                "dispatch" | "send" | "threads" | "read_thread" | "child_status" | "child_report"
                | "wait_child" | "child_cancel" | "agent_rename" | "matters" | "follow_up" | "memory"
                | "ask_user" | "question_status" | "todo" | "goal_report" | "organization"
                | "bot_group_read" | "bot_group_write" | "work_locations" | "file_read" | "file_list"
                | "file_search" | "file_write" | "file_edit" | "recovery_points" | "file_restore"
                | "document_read" | "websearch" | "webfetch" | "resource_read"
                | "render_ui" | "image_generate" | "image_edit"),
            _ if tool.metadata.as_ref().is_some_and(|metadata| metadata.always_declared) => true,
            Presentation::Research => matches!(name,
                "websearch" | "webfetch" | "document_read" | "materials" | "resource_read" | "research_search"
                | "work_locations" | "file_list" | "file_search" | "file_read" | "file_write" | "file_edit" | "code_retrieval" | "retrieval_control"
                | "process_spawn" | "process_read" | "process_write" | "process_inspect" | "process_stop" | "wait_process"
                | "script_open" | "script_run" | "script_close" | "dispatch" | "send" | "threads" | "read_thread"
                | "child_status" | "child_report" | "wait_child" | "child_cancel" | "ask_user" | "question_status"
                | "todo" | "memory" | "render_ui" | "goal_report"),
            Presentation::Code => is_always_declared(name),
            _ => (is_always_declared(name) && !matches!(name, "process_resize" | "script_open" | "script_run" | "script_close")
                && !(presentation == Presentation::Office && matches!(name, "threads" | "read_thread" | "file_restore" | "recovery_points" | "follow_up")))
                || name == "document_read"
                || presentation == Presentation::Office && (name.starts_with("browser_") || matches!(name, "office_write" | "office_export" | "office_environment") || matches!(name,
                    "script_open" | "script_run" | "script_close" | "materials"
                    | "computer_list" | "computer_apps" | "computer_observe" | "computer_query" | "computer_await" | "computer_act" | "computer_control"
                    | "computer_cancel" | "computer_release" | "computer_request" | "computer_access"
                    | "computer_grant" | "computer_deny" | "computer_wait" | "computer_open" | "computer_environment"
                    | "computer_browser" | "computer_browser_read" | "computer_office" | "computer_office_read")),
        }
    }).map(|tool| tool.name.clone()).collect::<Vec<_>>();
    names.sort();
    Some(names)
}

/// Groups represent tools commonly used together after their first discovery.
pub fn promotion_group(name: &str) -> Option<&'static str> {
    Some(match name {
        "browser_resources" | "browser_tabs" | "browser_open" | "browser_read" | "browser_act" | "browser_files"
        | "computer_browser" | "computer_browser_read" => "browser",
        "office_write" | "office_export" | "office_environment" | "computer_office" | "computer_office_read" => "office",
        "computer_list" | "computer_apps" | "computer_environment" | "computer_observe" | "computer_query"
        | "computer_await" | "computer_act" | "computer_open" | "computer_put" | "computer_artifact" | "computer_evidence" => "desktop-work",
        "computer_request" | "computer_access" | "computer_grant" | "computer_deny" | "computer_wait"
        | "computer_control" | "computer_release" | "computer_cancel" => "desktop-access",
        "script_open" | "script_run" | "script_close" => "scripts",
        "environment_forward" | "environment_forwards" | "environment_forward_get"
        | "environment_forward_close" | "environment_forward_wait" => "forwarding",
        _ => return None,
    })
}

pub(crate) fn with_promoted(
    tools: &[ToolSchema], base: Option<Vec<String>>, groups: &[String],
) -> Option<Vec<String>> {
    let mut direct = base?;
    for tool in tools {
        if promotion_group(&tool.name).is_some_and(|group| groups.iter().any(|selected| selected == group)) {
            direct.push(tool.name.clone());
        }
    }
    direct.sort_unstable();
    direct.dedup();
    Some(direct)
}

pub(crate) fn valid_presentation(tools: &[ToolSchema], presentation: Presentation, direct: &[String]) -> bool {
    let base = direct_tools(tools, presentation);
    let groups = direct.iter()
        .filter(|name| base.as_ref().is_none_or(|base| !base.contains(name)))
        .filter_map(|name| promotion_group(name))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    with_promoted(tools, base, &groups).as_deref() == Some(direct)
}

/// Actual interface relationships, used only to make adjacent available tools
/// discoverable. These are not an execution order or additional prerequisites.
pub fn related(name: &str) -> &'static [&'static str] {
    match name {
        "code_retrieval" | "retrieval_control" => &["code_retrieval", "retrieval_control"],
        "browser_resources" | "browser_tabs" | "browser_open" | "browser_read" | "browser_act" | "browser_files" =>
            &["browser_resources", "browser_tabs", "browser_open", "browser_read", "browser_act", "browser_files", "document_read"],
        "office_read" | "office_write" | "office_render" | "office_export" | "office_environment" =>
            &["document_read", "office_write", "office_export", "office_environment", "file_restore"],
        "computer_browser" | "computer_browser_read" | "computer_office" | "computer_office_read" =>
            &["computer_list", "computer_environment", "computer_control", "computer_request", "computer_access", "computer_observe", "computer_release"],
        "computer_observe" | "computer_query" | "computer_await" | "computer_act" | "computer_open" =>
            &["computer_list", "computer_observe", "computer_query", "computer_await", "computer_act", "computer_control", "computer_request", "computer_release"],
        "research_search" => &["websearch", "webfetch", "document_read", "materials"],
        "document_read" | "materials" => &["document_read", "materials", "office_write", "office_export", "office_environment"],
        "file_write" | "file_edit" => &["file_read", "deliver_file"],
        "dispatch" => &["child_status", "child_report", "wait_child", "child_cancel", "send", "threads", "read_thread", "agent_rename"],
        "process_spawn" | "process_read" | "process_write" => &["process_inspect", "process_read", "process_write", "process_stop", "wait_process"],
        "file_restore" | "recovery_points" => &["file_read", "file_restore", "recovery_points"],
        _ => &[],
    }
}

/// The same admission rule is used by protocol decoders and the executor, including brokered adapters.
pub fn model_tool<'a>(tools: &'a [ToolSchema], name: &str) -> Result<&'a ToolSchema, ExecutionError> {
    model_tool_for(tools, None, name)
}

pub fn model_tool_for<'a>(tools: &'a [ToolSchema], direct: Option<&[String]>, name: &str) -> Result<&'a ToolSchema, ExecutionError> {
    let tool = tools.iter().find(|tool| tool.name == name).ok_or_else(|| call_error(
        "unknown_tool_schema", name, "This tool is not available to the current request. Use tool_describe to inspect the available directory; tool_invoke cannot enable an unavailable tool."))?;
    if enabled(tools) && !is_declared_for(tool, direct) {
        return Err(call_error("tool_not_declared", name,
            "This tool was not registered directly. Use tool_invoke with name and arguments; consult tool_describe for parameter details. No tool was executed."));
    }
    Ok(tool)
}

pub fn call_error(code: &str, name: &str, message: &str) -> ExecutionError {
    let mut error = ExecutionError::new(code, message);
    error.tool_name = diagnostic_tool_name(name);
    error
}

/// Diagnostics may name an identifier, but never copy arguments or arbitrary provider response text.
pub fn diagnostic_tool_name(name: &str) -> Option<String> {
    (!name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "_-.:/".contains(c)))
        .then(|| name.to_owned())
}

pub fn deferred_namespace(tool: &ToolSchema) -> Option<&'static str> {
    if is_declared(tool) { None } else { namespace(&tool.name) }
}

pub fn is_quick_retrieval_tool(name: &str) -> bool {
    matches!(name, "code_retrieval" | "retrieval_control")
}

fn selected_tools<'a>(
    tools: &'a [ToolSchema], has_goal: bool, allowed: Option<&'a [String]>, hide_retrieval: bool,
) -> impl Iterator<Item = &'a ToolSchema> + Clone {
    let disclosure = enabled(tools);
    tools.iter().filter(move |tool| {
        !(hide_retrieval && is_quick_retrieval_tool(&tool.name))
            && (!disclosure || (tool.name != "goal_report" || has_goal)
                && (is_gateway(tool) || allowed.is_none_or(|names| names.contains(&tool.name))))
    })
}

pub fn request_tools(tools: &[ToolSchema], has_goal: bool, allowed: Option<&[String]>) -> Vec<ToolSchema> {
    selected_tools(tools, has_goal, allowed, false).cloned().collect()
}

/// The executable request directory used for model disclosure, delegation and replay validation.
pub fn launch_request_tools<'a>(
    tools: &'a [ToolSchema],
    has_goal: bool,
    launch: Option<&'a crate::catalog::launch_content::LaunchSelectionMetadata>,
) -> impl Iterator<Item = &'a ToolSchema> + Clone {
    selected_tools(tools, has_goal, launch.and_then(|selection| selection.agent.as_ref()?.tools.as_deref()),
        launch.is_some_and(|selection| selection.quick_retrieval_unavailable))
}

/// This is an explicit API classification, not keyword matching of user requests.
pub fn namespace(name: &str) -> Option<&'static str> {
    if matches!(name, DESCRIBE | INVOKE) { return None; }
    if name.starts_with("mcp_") { return Some("mcp"); }
    Some(match name {
        "work_locations" | "file_read" | "file_write" | "file_edit" | "file_search" | "file_list" | "file_restore" | "recovery_points" | "deliver_file" => "files",
        "process_spawn" | "process_read" | "process_write" | "process_inspect" | "process_stop" | "process_resize" | "wait_process"
        | "script_open" | "script_run" | "script_close" => "execution",
        "dispatch" | "child_status" | "child_report" | "child_cancel" | "wait_child" | "threads" | "read_thread"
        | "send" | "agent_rename" | "submit_code" | "update" | "follow_up"
        | "ask_user" | "question_status" | "todo" | "memory" | "matters" | "goal_report" => "collaboration",
        "websearch" | "webfetch" | "document_read" | "materials" | "resource_read" => "documents",
        "image_generate" | "image_edit" | "render_ui" => "media",
        "code_retrieval" | "retrieval_control" => "files",
        "research_search" => "research",
        name if name.starts_with("browser_") => "browser",
        name if name.starts_with("office_") => "office",
        "computer_browser" | "computer_browser_read" => "browser",
        "computer_office" | "computer_office_read" => "office",
        "computer_prepare"
        | "computer_install"
        | "computer_desktop_lifecycle"
        | "environment_forward"
        | "environment_forwards"
        | "environment_forward_get"
        | "environment_forward_close"
        | "environment_forward_wait" => "environment",
        "computer_request"
        | "computer_access"
        | "computer_grant"
        | "computer_deny"
        | "computer_wait"
        | "computer_list"
        | "computer_artifact"
        | "computer_apps"
        | "computer_control"
        | "computer_observe"
        | "computer_query"
        | "computer_await"
        | "computer_act"
        | "computer_open"
        | "computer_put"
        | "computer_evidence"
        | "computer_environment"
        | "computer_cancel"
        | "computer_release" => "desktop",
        "settings_search" | "settings_read" | "settings_update" | "settings_action" => "settings",
        "runtime_contract" | "extension_package" => "development",
        _ => "extensions",
    })
}
