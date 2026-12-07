//! Child availability projects actual owning declarations, never a second tool registry.
use crate::tools::ToolKind;
use varin_runtime::catalog::dispatch::ChildCapabilityDescriptor;
#[cfg(test)]
use varin_runtime::catalog::dispatch::ChildSourceRequirement;
use varin_runtime::execution::ToolSchema;

fn definitions() -> Vec<crate::run_tools::BuiltinSchema> {
    crate::run_tools::builtin_definitions(&ToolKind::all().collect(), true, false, false)
        .into_iter()
        .filter(|definition| definition.child.is_some())
        .collect()
}
pub(crate) fn schemas() -> Vec<ToolSchema> {
    definitions()
        .into_iter()
        .map(|definition| definition.schema)
        .collect()
}
pub(crate) fn descriptors() -> Vec<ChildCapabilityDescriptor> {
    definitions()
        .into_iter()
        .map(|definition| {
            let (source_requirement, mut default_presets) =
                definition.child.expect("child declaration");
            use varin_runtime::catalog::dispatch::ChildPresetDefault::{Worker, Verifier, ResearchPeer};
            if default_presets.contains(&Worker) { default_presets.extend([Verifier, ResearchPeer]); }
            ChildCapabilityDescriptor {
                process: definition
                    .schema
                    .requirements
                    .as_ref()
                    .is_some_and(|r| r.process),
                name: definition.schema.name,
                version: definition.schema.version,
                source_requirement,
                default_presets,
            }
        })
        .collect()
}
#[cfg(test)]
pub(crate) fn select(names: &[String]) -> Result<Vec<ToolSchema>, varin_runtime::RuntimeError> {
    let available = schemas();
    names
        .iter()
        .map(|name| {
            available
                .iter()
                .find(|tool| &tool.name == name)
                .cloned()
                .ok_or_else(|| {
                    varin_runtime::RuntimeError::Invalid(format!(
                        "unsupported child capability: {name}"
                    ))
                })
        })
        .collect()
}
/// Compatibility of an already admitted native declaration with its trusted current
/// builtin owner. Callers must select that owner from the native registry first;
/// this is never a name-based fallback for Host/MCP contributions. The original
/// schema remains the granted and model-visible contract at every later admission.
pub(crate) fn supports_frozen_builtin(original: &ToolSchema, current: &ToolSchema) -> bool {
    original.name == current.name && (original.version == current.version
        || (original.version == "1" && current.version == "2"
            && ToolKind::all().any(|kind| kind.name() == original.name))
        || (original.name == varin_runtime::catalog::followups::TOOL
            && original.version == "10"
            && current.version == "11")
        || (original.name == varin_runtime::catalog::collaboration::DISPATCH_TOOL
             && matches!(original.version.as_str(), "9" | "10" | "11" | "12")
             && current.version == varin_runtime::catalog::dispatch::WORKBENCH_DISPATCH_VERSION))
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ChildFileRoute { Existing, Project, Deferred }
pub(crate) fn select_frozen(
    selected: &varin_runtime::catalog::dispatch::ChildDispatchSelection,
    names: &[String],
    route: ChildFileRoute,
) -> Result<Vec<ToolSchema>, varin_runtime::RuntimeError> {
    let has_host_binding = |name: &str| selected.extension_bindings.iter().any(|binding| binding.tool.name == name)
        || selected.mcp_binding.iter().any(|binding| binding.tools.iter().any(|tool| tool.name == name));
    let available = schemas();
    names
        .iter()
        .map(|name| {
            if let Some(tool) = selected.host_tool(name) {
                return Ok(tool.clone());
            }
            if has_host_binding(name) {
                return Err(varin_runtime::RuntimeError::Invalid(format!("frozen Host capability changed: {name}")));
            }
            let unsupported = || varin_runtime::RuntimeError::Invalid(format!("unsupported child capability: {name}"));
            let current = available.iter().find(|tool| &tool.name == name).ok_or_else(unsupported)?;
            let original = selected.frozen.allowed_delegation.iter().find(|tool| &tool.name == name);
            let mut legacy;
            let current = if current.version == "9" && matches!(name.as_str(), "file_write" | "file_edit")
                && selected.catalog.native_capabilities.iter().any(|cap| cap.name == *name && matches!(cap.version.as_str(), "2" | "5")) {
                legacy = current.clone();
                let version = selected.catalog.native_capabilities.iter().find(|cap| cap.name == *name).expect("selected file capability").version.as_str();
                crate::tools::file_schema_for_version(&mut legacy, version);
                &legacy
            } else { current };
            let catalogued = || selected.catalog.native_capabilities.iter()
                .any(|capability| capability.name == current.name && capability.version == current.version);
            if route == ChildFileRoute::Deferred && varin_runtime::catalog::dispatch::lazy_child_file_tool(name) {
                if original.is_some_and(|tool| crate::work_locations::wraps_lazy_native(tool, current)) && catalogued() {
                    return Ok(crate::work_locations::child_schema(current.clone()));
                }
                return Err(unsupported());
            }
            // The delegation lists the parent's actual tools. A Bot's memory stays with the Bot,
            // and the Agent receiving the work gets ordinary notes.
            if let Some(ordinary) = original.and_then(crate::memory::delegated_schema) {
                return Ok(ordinary);
            }
            let granted = match original {
                // A project binds a concrete source. Dormant process tools kept the
                // native version but dropped its source requirement for their router.
                Some(tool) if (route == ChildFileRoute::Project || selected.frozen.source.is_some() || current.name == "file_read") && catalogued()
                    && crate::work_locations::wraps_lazy_native(tool, current) => Some(current),
                Some(tool) if supports_frozen_builtin(tool, current) => Some(tool),
                // Keep the actual v3 declaration frozen in the parent. A child can inherit
                // only the wrapped ordinary reader already present in its own frozen catalog.
                Some(tool) if crate::work_locations::wraps_native(tool, current) && catalogued() => Some(current),
                Some(tool) if catalogued() && (current.name == "file_read" || route == ChildFileRoute::Project)
                    && tool.same_execution_contract(&crate::work_locations::child_schema(current.clone())) => Some(current),
                // Configured profiles and explicit isolated writes can select a native
                // capability absent from the parent's directory, never replace a stale one.
                None if catalogued() => Some(current),
                _ => None,
            };
            granted.cloned().ok_or_else(unsupported)
        })
        .collect()
}
/// Main-only capabilities stay with their declaring owner. Host/extension tools
/// retain their original frozen declarations rather than a second native allowlist.
pub(crate) fn delegated(parent: &[ToolSchema]) -> Vec<ToolSchema> {
    let main_only = crate::run_tools::builtin_definitions(
        &ToolKind::all().collect(), true, true, true,
    ).into_iter().filter(|definition| definition.child.is_none())
        .map(|definition| definition.schema.name).collect::<std::collections::BTreeSet<_>>();
    parent
        .iter()
        .filter(|tool| !crate::work_locations::is_control(&tool.name) && !main_only.contains(&tool.name)
            && !crate::agent_runtime::managed_process_commands::dormant_script_tool(tool))
        .cloned()
        .collect()
}

/// Reuses the original launch/model authority at a closed execution boundary. Only small
/// metadata is read or published under Catalog; schemas and profile bodies stay on the worker.
pub(crate) struct BindingPreparation {
    pub inner: std::sync::Arc<dyn varin_runtime::execution::ContextPreparation>,
    pub catalog: std::sync::Arc<std::sync::Mutex<varin_runtime::Catalog>>,
}
impl varin_runtime::execution::ContextPreparation for BindingPreparation {
    fn prepare_binding(
        &self,
        run_id: &str,
        epoch: u64,
        binding: &mut varin_runtime::execution::RequestBinding,
        cancel: &varin_runtime::execution::CancellationToken,
    ) -> Result<
        varin_runtime::execution::ConversationHistory,
        varin_runtime::execution::ExecutionError,
    > {
        use sha2::{Digest, Sha256};
        use varin_runtime::execution::*;
        let error = |e: String| ExecutionError::new("child_delegation", e);
        let mut context = self.inner.prepare_binding(run_id, epoch, binding, cancel)?;
        if cancel.is_cancelled() {
            return Err(error("Run cancelled".into()));
        }
        let (run, launch) = {
            let owner = self.catalog.lock().map_err(|e| error(e.to_string()))?;
            let run = owner.run(run_id).map_err(|e| error(e.to_string()))?;
            let launch = owner
                .launch_metadata(run_id)
                .map_err(|e| error(e.to_string()))?;
            (run, launch)
        };
        if run.epoch != epoch {
            return Err(error("Run owner changed".into()));
        }
        if run.cancel_requested {
            // Tree cancellation commits before the worker notification. Carry that
            // original durable intent to Engine's cancellation boundary as well.
            cancel.cancel();
            return Err(error("Run cancelled".into()));
        }
        let Some(launch) = launch else {
            binding.child_dispatch = None;
            return Ok(context);
        };
        let has_child_catalog = launch.selection.child_dispatch_ref.is_some();
        let presentation = launch.tool_presentation();
        let model = varin_runtime::catalog::dispatch::ChildModelBinding {
            configuration: serde_json::from_value(run.configuration)
                .map_err(|e| error(e.to_string()))?,
            credential_scope: launch.selection.credential_scope,
        };
        if !model.matches(binding).map_err(|e| error(e.to_string()))? {
            return Err(error("Actual model differs from launch authority".into()));
        }
        let prepared = self
            .catalog
            .lock()
            .map_err(|e| error(e.to_string()))?
            .capture_child_dispatch_directory(run_id, model, binding.tool_schema_generation)
            .map_err(|e| error(e.to_string()))?;
        let prepared = prepared.load_from_directory(|selection, directory| {
            use varin_runtime::tool_disclosure::{direct_tools, launch_request_tools};
            let goal_granted = binding.tools.iter().any(|tool| tool.name == "goal_report");
            let visible = launch_request_tools(directory, goal_granted, Some(selection));
            if !visible.clone().map(|tool| &tool.name).eq(binding.tools.iter().map(|tool| &tool.name)) {
                binding.tools = visible.cloned().collect();
                if binding.direct_tools.is_some() {
                    binding.direct_tools = direct_tools(&binding.tools, presentation);
                }
            }
            delegated(&binding.tools)
        }).map_err(|e| error(e.to_string()))?;
        if cancel.is_cancelled() {
            return Err(error("Run cancelled".into()));
        }
        binding.child_dispatch = {
            let mut owner = self.catalog.lock().map_err(|e| error(e.to_string()))?;
            owner.bind_child_dispatch(run_id, prepared).map_err(|e| {
                // Close the race with a cancellation committed while the frozen
                // bodies were loaded. A stale epoch or unrelated error is not a stop.
                if owner.run(run_id).is_ok_and(|run| run.epoch == epoch && run.cancel_requested) {
                    cancel.cancel();
                }
                error(e.to_string())
            })?
        };
        if let Some(reference) = binding.child_dispatch.as_ref().filter(|_|has_child_catalog) {
            let read=self.catalog.lock().map_err(|e|error(e.to_string()))?.capture_child_dispatch(reference);
            let selected=read.load().map_err(|e|error(e.to_string()))?;
            let modern = workbench_dispatch(&binding.tools);
            let view=discovery(&selected, modern);
            let available=|id:&str|view["presets"].as_array().is_some_and(|presets|presets.iter().any(|preset|preset["id"]==id && preset["unavailable"].is_null()));
            let (is_root, is_bot_dispatched_main) = {
                let owner = self.catalog.lock().map_err(|e| error(e.to_string()))?;
                let root = owner.child_task_for_thread(&run.thread_id).map_err(|e| error(e.to_string()))?.is_none();
                let bot_main = owner.parent_direct_bot_for_thread(&run.thread_id).map_err(|e| error(e.to_string()))?.is_some();
                (root, bot_main)
            };
            let mut text=String::new();
            if !launch.bot_conversation && binding.tools.iter().any(|tool|tool.name=="dispatch") {
                text.push_str("Dispatching suits parts of the work that can proceed independently or in parallel, and explorations or long runs whose intermediate output this conversation does not need; their reports come back here. Work that is short, or that depends on what is already in this conversation, is usually quicker to do yourself.");
                if available("verifier") {
                    text.push_str("\nA verification Agent checks work it did not write, which is how it catches what the author overlooked, and it can run while implementation continues. While one is verifying, implementers can leave writing and running tests to it.");
                }
            }
            if (!is_root || is_bot_dispatched_main || view["presets"].as_array().is_some_and(|presets|presets.iter().any(|preset|preset["unavailable"].is_null())))
                && binding.tools.iter().any(|tool|tool.name=="send") && !launch.bot_conversation {
                if !text.is_empty() { text.push('\n'); }
                text.push_str(if binding.tools.iter().any(|tool|tool.name=="submit_code") {
                    "You can communicate directly with related Agents, inspect one another's work, exchange code changes, and coordinate dependencies."
                } else { "You can communicate directly with related Agents, inspect one another's work, and coordinate dependencies." });
            }
            if !text.is_empty() {
                let identity=hex::encode(Sha256::digest(text.as_bytes()));
                context.push(ConversationItem{id:format!("collaboration:{identity}"),resource_activation:None,provenance:Provenance::SystemInstruction{source:"agent_collaboration".into()},content:Content::Text{text},opaque:None}.into());
            }
        }
        if binding.tools.iter().any(|tool| tool.name == "dispatch") {
            let disclosure_enabled = varin_runtime::tool_disclosure::enabled(&binding.tools);
            let text = if let Some(reference) = binding
                .child_dispatch
                .as_ref()
                .filter(|_| has_child_catalog)
            {
                let read = self
                    .catalog
                    .lock()
                    .map_err(|e| error(e.to_string()))?
                    .capture_child_dispatch(reference);
                let selected = read.load().map_err(|e| error(e.to_string()))?;
                let modern = workbench_dispatch(&binding.tools);
                if disclosure_enabled {
                    dispatch_roster(&selected, launch.bot_conversation, modern)
                } else {
                    Some(discovery(&selected, modern).to_string())
                }
            } else if !disclosure_enabled {
                Some(
                    "Child dispatch unavailable: no configuration snapshot was selected for this Run."
                        .into(),
                )
            } else {
                None
            };
            if let Some(text) = text {
                // This is fixed request context, not a per-Run history event. Its original frozen
                // authority and complete content determine identity; equal bindings keep the prefix.
                let identity = hex::encode(Sha256::digest(
                    serde_json::to_vec(&serde_json::json!({
                        "child_dispatch": binding.child_dispatch, "text": text,
                    }))
                    .map_err(|e| error(e.to_string()))?,
                ));
                context.push(ConversationItem {
                    id: format!("child-dispatch:sha256-{identity}"),
                    resource_activation: None,
                    provenance: Provenance::SystemInstruction {
                        source: "child_dispatch_configuration".into(),
                    },
                    content: Content::Text { text },
                    opaque: None,
                }.into());
            }
        }
        Ok(context)
    }
    fn prepare(
        &self,
        run_id: &str,
        epoch: u64,
        cancel: &varin_runtime::execution::CancellationToken,
    ) -> Result<(), varin_runtime::execution::ExecutionError> {
        self.inner.prepare(run_id, epoch, cancel)
    }
    fn prepare_request(
        &self,
        epoch: u64,
        view: &varin_runtime::execution::RequestView,
        serialized: &varin_runtime::execution::RequestBody,
        budget_protocol: Option<varin_runtime::context_capacity::RequestBudgetProtocol>,
        preview: &dyn Fn(varin_runtime::execution::ContextProjection) -> Result<varin_runtime::context_capacity::InputEstimate, varin_runtime::execution::ExecutionError>,
        cancel: &varin_runtime::execution::CancellationToken,
    ) -> Result<
        varin_runtime::execution::ContextRequestPreparation,
        varin_runtime::execution::ExecutionError,
    > {
        self.inner
            .prepare_request(epoch, view, serialized, budget_protocol, preview, cancel)
    }
}

/// The dispatch targets this conversation can choose, as context text. A Bot starts main Agents,
/// so its roster names work focuses and custom Agents; role presets belong to the Agents that run
/// the work. Both list the configured external harnesses.
fn dispatch_roster(
    selected: &varin_runtime::catalog::dispatch::ChildDispatchSelection,
    bot_conversation: bool,
    workbench: bool,
) -> Option<String> {
    let view = discovery(selected, workbench);
    let presets = view["presets"].as_array().map(Vec::as_slice).unwrap_or_default();
    let available = |preset: &&serde_json::Value| preset["unavailable"].is_null();
    let entry = |preset: &serde_json::Value, note: &str| {
        let id = preset["id"].as_str().unwrap_or_default();
        match preset["description"].as_str().filter(|text| !text.is_empty()) {
            Some(description) => format!("- `{id}`{note}: {description}"),
            None => format!("- `{id}`{note} ({})", preset["name"].as_str().unwrap_or(id)),
        }
    };
    let mut lines = Vec::new();
    if bot_conversation {
        lines.push("Agents you can dispatch. A Varin Agent is chosen by workFocus, without a preset:".to_owned());
        for (focus, summary) in [
            ("general", "everyday tasks, planning, files and web reading"),
            ("code", "software work: code search and edits, terminal, scripts and tests"),
            ("research", "literature and web search, document reading, material collections and synthesis"),
            ("office", "reading, writing and formatting DOCX, XLSX and PPTX"),
        ] {
            lines.push(format!("- `{focus}`: {summary}"));
        }
        let custom: Vec<_> = presets.iter().filter(available)
            .filter(|preset| preset["id"].as_str().is_some_and(|id| id.starts_with("custom:")))
            .map(|preset| entry(preset, "")).collect();
        if !custom.is_empty() {
            lines.push("Custom Agents, chosen by preset:".to_owned());
            lines.extend(custom);
        }
    } else {
        let current = selected.frozen.work_focus.as_deref().unwrap_or("general");
        let roles: Vec<_> = presets.iter().filter(available).map(|preset| {
            let focuses: Vec<_> = preset["work_focus"].as_array().into_iter().flatten().filter_map(|focus| focus.as_str()).collect();
            let note = if focuses.is_empty() || focuses.contains(&current) { String::new() }
                else { format!(" (with workFocus {})", focuses.join(" or ")) };
            entry(preset, &note)
        }).collect();
        if !roles.is_empty() {
            lines.push("Presets you can pass to dispatch; each adds a role, and without one the Agent has no role instructions:".to_owned());
            lines.extend(roles);
        }
    }
    let executors: Vec<_> = selected.catalog.executors.iter().filter(|choice| choice.availability == "enabled").map(|choice| {
        let host = match &choice.binding.resource_owner {
            Some(varin_runtime::catalog::launches::SourceResourceOwner::ManagedHost { host_id, .. }) => format!(", host `{host_id}`"),
            _ => String::new(),
        };
        format!("- `{}` ({}, {}{host})", choice.reference, choice.name, choice.binding.harness)
    }).collect();
    if !executors.is_empty() {
        lines.push("External harnesses, chosen by executor. Each uses its own configured model and tools:".to_owned());
        lines.extend(executors);
    }
    (!lines.is_empty()).then(|| lines.join("\n"))
}

pub(crate) fn workbench_dispatch(tools: &[ToolSchema]) -> bool {
    tools.iter().any(|tool| tool.name == "dispatch"
        && tool.version == varin_runtime::catalog::dispatch::WORKBENCH_DISPATCH_VERSION)
}

pub(crate) fn discovery(
    selected: &varin_runtime::catalog::dispatch::ChildDispatchSelection,
    workbench: bool,
) -> serde_json::Value {
    use serde_json::json;

    if workbench {
        let presets = selected.catalog.presets.iter().filter(|preset| preset.id != "code_retrieval")
            .map(|preset| {
                let unavailable = preset.unavailable.clone().or_else(|| {
                    preset.inherit_base.as_ref().filter(|base| *base != &selected.frozen.parent_model)
                        .map(|_| varin_runtime::catalog::dispatch::ChildCapabilityFailure {
                            code: "inheritance_basis_changed".into(), capabilities: Vec::new(),
                        })
                });
                json!({"id":preset.id,"name":preset.name,"description":preset.description,
                    "backend":preset.external.as_ref().map(|external| &external.harness),
                    "work_focus":preset.work_focus,"unavailable":unavailable})
            }).collect::<Vec<_>>();
        return json!({"kind":"child_dispatch_configuration","catalog_identity":selected.catalog.identity,
            "normal":"Varin dispatch opens an independent Workbench conversation with the same Host permissions as a user-opened conversation. Choose workFocus or a preset for its tools and role.",
            "source":"Choose a project for its default directory and grouping, a directory with sourcePath, or another Agent's file state with sourceAgent. Without a selection the Workbench default is used.",
            "work_modes":{"shared":"default: works in the selected directory's actual files",
                "read_only":"workspace reads only, with no workspace changes, commands or scripts; descendants inherit this mode",
                "isolated_write":"works on an independent copy; requires a selected project, directory or source Agent and returns changes through code exchange"},
            "presets":presets});
    }
    let unsupported = |tools: &[String]| {
        tools
            .iter()
            .filter(|name| select_frozen(selected, std::slice::from_ref(*name), ChildFileRoute::Existing).is_err())
            .cloned()
            .collect::<Vec<_>>()
    };
    let normal = selected
        .frozen
        .allowed_delegation
        .iter()
        .map(|tool| tool.name.clone())
        .collect::<Vec<_>>();
    let source_required = selected.unavailable_source_tools(&normal);
    let deferred_file_tools = selected.frozen.lazy_work_location.as_ref().map(|_| {
        normal.iter().filter(|name| varin_runtime::catalog::dispatch::lazy_child_file_tool(name)
            && select_frozen(selected, std::slice::from_ref(*name), ChildFileRoute::Deferred).is_ok())
            .cloned().collect::<Vec<_>>()
    });
    let normal_failure = selected.catalog.normal_unavailable.clone().or_else(|| {
        let unknown = normal.iter().filter(|name| {
            if deferred_file_tools.is_some() && varin_runtime::catalog::dispatch::lazy_child_file_tool(name) {
                select_frozen(selected, std::slice::from_ref(*name), ChildFileRoute::Deferred).is_err()
            } else {
                !source_required.contains(name)
                    && select_frozen(selected, std::slice::from_ref(*name), ChildFileRoute::Existing).is_err()
            }
        }).cloned().collect::<Vec<_>>();
        (!unknown.is_empty()).then(
            || varin_runtime::catalog::dispatch::ChildCapabilityFailure {
                code: "unsupported".into(),
                capabilities: unknown,
            },
        )
    });
    // The quick retrieval profile belongs to its tool and cannot be selected via dispatch.
    let presets = selected.catalog.presets.iter().filter(|preset| preset.id != "code_retrieval").map(|preset| {
        if let Some(external)=&preset.external {
            return json!({"id":preset.id,"name":preset.name,"description":preset.description,"backend":external.harness,
                "tools_source":"external_harness","work_modes":["shared","isolated_write"],"work_focus":preset.work_focus,"unavailable":preset.unavailable,
                "selection":"Uses its own configured model, tools and modes. Omit tools and workFocus. Its conversationId accepts send; each request returns an operationId for child_status, child_report and wait_child."});
        }
        let tools = selected.preset_tools(preset);
        let failure = preset.unavailable.clone().or_else(|| {
            let unknown = unsupported(&tools);
            if !unknown.is_empty() { Some(varin_runtime::catalog::dispatch::ChildCapabilityFailure { code: "unsupported".into(), capabilities: unknown }) }
            else if !selected.unavailable_source_tools(&tools).is_empty() { Some(varin_runtime::catalog::dispatch::ChildCapabilityFailure { code: "source_required".into(), capabilities: selected.unavailable_source_tools(&tools) }) }
            else if preset.inherit_base.as_ref().is_some_and(|base| base != &selected.frozen.parent_model) { Some(varin_runtime::catalog::dispatch::ChildCapabilityFailure { code: "inheritance_basis_changed".into(), capabilities: Vec::new() }) } else { None }
        });
        json!({"id":preset.id,"name":preset.name,"description":preset.description,"tools":tools,"tools_source":preset.tools_source,"work_focus":preset.work_focus,"unavailable":failure})
    }).collect::<Vec<_>>();
    json!({"kind":"child_dispatch_configuration","catalog_identity":selected.catalog.identity,"normal":{"allowed_delegation":normal,"unavailable":selected.catalog.normal_unavailable,"default_unavailable":normal_failure,"selection":"Omit tools to delegate the available capabilities. An explicit list must be supported by the selected source."},"presets":presets,
        "work_focus":{"default":selected.frozen.work_focus.as_deref().unwrap_or("general"),"available":varin_runtime::catalog::launches::WORK_FOCUS_IDS,
            "selection":"dispatch.workFocus selects native tool disclosure and the target scope for presets. Omit to inherit the caller's focus. A preset's empty work_focus list means all focuses. This does not expand tool permissions or change workMode."},
        "work_modes":{"shared":"default: works in the selected source's actual files; permitted changes apply there immediately","isolated_write":"works on an independent copy of the selected source; changes return through the code exchange","read_only":"reads the selected source without file-changing tools"},
        "deferred_file_tools":deferred_file_tools,
        "source_notice":if deferred_file_tools.is_some() {
            "A Varin dispatch with no selected project or other source can use these file tools in this Run's saved default folder. Shared is the default; read_only excludes writes. Commands and other source-dependent tools need a selected source."
        } else {
            "Select a file source when the child needs source-dependent tools. A process cwd is not an OS sandbox. Model final reports and process lifetime are independent."
        }})
}

#[cfg(test)]
#[path = "child_capabilities_review.rs"]
mod tests;
