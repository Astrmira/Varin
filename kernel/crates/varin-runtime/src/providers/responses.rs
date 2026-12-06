use super::*;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
pub const FAMILY: &str = "openai-responses";

pub struct ResponsesProvider {
    family: &'static str,
    pub connection: Connection,
    pub max_output_tokens: Option<u64>,
    /// Compatible endpoints can explicitly reject the optional strict-mode field.
    pub supports_strict_mode: Option<bool>,
    /// Provider-native reasoning settings, fixed when the adapter generation is constructed.
    pub reasoning: Option<Value>,
}
impl ResponsesProvider {
    pub fn new(connection: Connection) -> Self {
        Self {
            family: FAMILY,
            connection,
            max_output_tokens: None,
            supports_strict_mode: None,
            reasoning: None,
        }
    }
    pub(super) fn for_family(connection: Connection, family: &'static str) -> Self {
        let mut provider = Self::new(connection);
        provider.family = family;
        provider
    }
}
fn response_parts(parts: Vec<ProviderPart<'_>>) -> Result<Vec<Value>, ExecutionError> {
    let mut blocks = Vec::new();
    for part in parts {
        match part {
            ProviderPart::Text { text } => {
                let mut block = json!({"type":"input_text"});
                block["text"] = Value::String(text.into_owned());
                blocks.push(block);
            }
            ProviderPart::Media { media } => {
                require_media_type(
                    media,
                    &["image/png", "image/jpeg", "image/webp", "image/gif"],
                    FAMILY,
                )?;
                let mut block = json!({"type":"input_image"});
                block["image_url"] = Value::String(inline_image(media));
                blocks.push(block);
            }
        }
    }
    Ok(blocks)
}
fn serialize_item(projected: ProjectedHistoryItem<'_>) -> Result<Value, ExecutionError> {
    let item = projected.item;
    if let Some(original) = projected.opaque {
        if original.adapter_version != "1" {
            return Err(ExecutionError::new(
                "opaque_version",
                "unsupported Responses continuation version",
            ));
        }
        return Ok(original.value.clone());
    }
    let role = match &item.provenance {
        p if p.is_system() => "system",
        p if p.is_assistant() => "assistant",
        _ => "user",
    };
    Ok(match &item.content {
        Content::Text { text } | Content::ReasoningSummary { text } => {
            json!({"role":role,"content":text})
        }
        Content::ToolCall { call } => {
            json!({"type":"function_call","call_id":call.call_id,"name":call.name,"arguments":arguments_text(&call.arguments)})
        }
        Content::ToolResult { result } => {
            json!({"type":"function_call_output","call_id":result.call_id,"output":response_parts(completion_parts(&result.completion))?})
        }
        Content::Media { media } => {
            json!({"role":"user","content":response_parts(vec![ProviderPart::Media{media}])?})
        }
        Content::Output { output } => {
            json!({"role":evidence_role(&item.provenance,role),"content":response_parts(evidence_parts(output,&item.provenance))?})
        }
        Content::ProviderOnly => {
            return Err(ExecutionError::new(
                "missing_opaque",
                "provider-only content requires continuation data",
            ))
        }
    })
}
impl ResponsesProvider {
    pub(super) fn serialize_history<'a>(
        &self,
        view: &RequestView,
        history: impl IntoIterator<Item = ProjectedHistoryItem<'a>>,
        mut reuse: Option<&mut RequestCompileReuse>,
    ) -> Result<RequestBody, ExecutionError> {
        // Validation and the owning wrapper's lease check run even for a fully reusable prefix.
        validate_view(view, self.family)?;
        let previous = reuse
            .as_mut()
            .map(|reuse| std::mem::take(&mut reuse.responses))
            .unwrap_or_default();
        let mut input = Vec::new();
        for projected in history {
            let source = projected.item;
            let key = Arc::as_ptr(source) as usize;
            let fragment = match previous.get(&key) {
                Some((original, fragment)) if Arc::ptr_eq(original, source) => fragment.clone(),
                _ => crate::request_body::FrozenJson::new(serialize_item(projected)?),
            };
            if let Some(reuse) = reuse.as_mut() {
                reuse
                    .responses
                    .insert(key, (source.clone(), fragment.clone()));
            }
            input.push(fragment);
        }
        let tools = if let Some(tools) = reuse
            .as_ref()
            .and_then(|reuse| reuse.responses_tools.as_ref())
        {
            tools.clone()
        } else {
            let tools = view.binding.tools.iter().map(|t| {
                let mut tool = json!({"type":"function","name":t.name,"description":t.description,"parameters":tool_schema::openai_parameters(t)?});
                if self.supports_strict_mode != Some(false) {
                    tool["strict"] = json!(false);
                }
                Ok(crate::request_body::FrozenJson::new(tool))
            }).collect::<Result<Vec<_>, ExecutionError>>()?;
            if let Some(reuse) = reuse.as_mut() {
                reuse.responses_tools = Some(tools.clone());
            }
            tools
        };
        let mut body = RequestBody::from(
            json!({"model":view.binding.model,"stream":true,"store":false,"include":["reasoning.encrypted_content"]}),
        );
        body.insert_fragments("input", input);
        body.insert_fragments("tools", tools);
        if let Some(max) = self.max_output_tokens {
            body.insert("max_output_tokens", json!(max));
        }
        if let Some(reasoning) = &self.reasoning {
            body.insert("reasoning", reasoning.clone());
        }
        Ok(body)
    }
}
impl ModelProvider for ResponsesProvider {
    fn request_budget_protocol(&self) -> Option<crate::context_capacity::RequestBudgetProtocol> {
        Some(crate::context_capacity::RequestBudgetProtocol {
            transcript: &["input"],
            coalesced_content: None,
            complete_input_tokens: inclusive_input_tokens,
        })
    }

    fn serialize(
        &self,
        view: &RequestView,
        mut reuse: Option<&mut RequestCompileReuse>,
    ) -> Result<RequestBody, ExecutionError> {
        let input = model_input(view, &self.connection, reuse.as_deref_mut());
        let view = input.as_ref();
        self.serialize_history(
            view,
            project_history(
                &view.history,
                self.family,
                &view.binding.connection_identity,
            ),
            reuse,
        )
    }
    fn generate(
        &self,
        request: &RequestSnapshot,
        cancel: &CancellationToken,
        emit: &mut dyn FnMut(ProviderEvent) -> Result<(), ExecutionError>,
    ) -> Result<FinishReason, ModelFailure> {
        self.generate_headers(request, cancel, emit, &[])
    }
}
impl ResponsesProvider {
    pub(super) fn generate_headers(
        &self,
        request: &RequestSnapshot,
        cancel: &CancellationToken,
        emit: &mut dyn FnMut(ProviderEvent) -> Result<(), ExecutionError>,
        headers: &[(&str, &str)],
    ) -> Result<FinishReason, ModelFailure> {
        if request.view.binding.provider_family != self.family {
            return Err(failure("provider_family_mismatch", "wrong adapter family"));
        }
        let mut state = StreamState::default();
        self.connection
            .run(request, cancel, headers, &mut |event| {
                state.event(event, &request.view, emit)
            })?;
        state.finished.ok_or_else(|| {
            failure(
                "stream_interrupted",
                "Responses stream ended before terminal response",
            )
        })
    }
}
#[derive(Default)]
struct StreamState {
    ambiguous_call: Option<ModelFailure>,
    finished: Option<FinishReason>,
    completed: BTreeMap<String, Value>,
    incomplete: BTreeMap<String, Value>,
    calls: BTreeMap<String, String>,
    tool_slots: BTreeMap<String, usize>,
    /// Keep the original order while waiting for the final version of each call.
    pending: Vec<ProviderItem>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ItemStage {
    Stream,
    CompletedResponse,
    IncompleteResponse,
}

fn same_function_fields(original: &Value, replacement: &Value) -> bool {
    let original = original.as_object().expect("function call item");
    let replacement = replacement.as_object().expect("function call item");
    // Parsed arguments are checked separately. Both statuses have already been
    // validated as completed (some compatible services omit that field).
    let comparable = |key: &str| !matches!(key, "id" | "arguments" | "status");
    original.iter().filter(|(key, _)| comparable(key))
        .all(|(key, value)| replacement.get(key) == Some(value))
        && replacement.keys().filter(|key| comparable(key)).all(|key| original.contains_key(key))
}

fn replay_function_call(mut raw: Value, call_id: &str, name: &str, arguments: &Value) -> Value {
    raw["call_id"] = json!(call_id);
    raw["name"] = json!(name);
    if raw.get("status").is_some() { raw["status"] = json!("completed"); }
    if !raw["arguments"].is_string() {
        raw["arguments"] = json!(arguments_text(arguments));
    }
    raw
}

fn tool_call_failure(code: &str, name: &str) -> ModelFailure {
    let error = crate::tool_disclosure::call_error(
        code,
        name,
        crate::tool_disclosure::tool_identity_diagnostic(code).expect("Responses tool identity diagnostic"),
    );
    ModelFailure::from(error).exchange()
}

impl StreamState {
    fn item(
        &mut self,
        raw: Value,
        stage: ItemStage,
        view: &RequestView,
        emit: &mut dyn FnMut(ProviderEvent) -> Result<(), ExecutionError>,
    ) -> Result<(), ModelFailure> {
        let id = required(&raw, "id")?.to_owned();
        let tool = raw["type"] == "function_call";
        let unfinished_tool = tool && identifier(raw.get("status")).is_some_and(|status| status != "completed");
        if let Some(previous) = self.incomplete.get(&id) {
            if previous != &raw {
                return Err(failure("conflicting_provider_item", "provider changed an already finished item"));
            }
        }
        if let Some(previous) = self.completed.get(&id) {
            if previous == &raw {
                return Ok(());
            }
            if stage == ItemStage::CompletedResponse && previous["type"] == "function_call" {
                if raw["type"] != "function_call" || previous["call_id"] != raw["call_id"] {
                    return Err(tool_call_failure("conflicting_responses_tool_call", required(previous, "name")?));
                }
            } else {
                return Err(failure(
                    "conflicting_provider_item",
                    "provider changed an already completed item",
                ));
            }
        }
        let status = raw.get("status").and_then(Value::as_str);
        if status == Some("incomplete") && stage == ItemStage::Stream {
            // A done item can be truncated. Wait for the terminal response (and its
            // usage) before deciding whether it is valid incomplete text or a failure.
            self.incomplete.insert(id, raw);
            return Ok(());
        }
        if status.is_some_and(|status| status != "completed")
            && !tool
            && !(stage == ItemStage::IncompleteResponse && status == Some("incomplete") && raw["type"] == "message") {
            return Err(failure(
                "incomplete_provider_item",
                "provider did not complete an output item",
            ));
        }
        self.incomplete.remove(&id);
        let content = match required(&raw, "type")? {
            "function_call" => {
                let name = identifier(raw.get("name")).unwrap_or("invalid_tool_call");
                let call_id = call_id(raw.get("call_id"), &format!("{}:{id}", view.request_id));
                let raw_arguments = present(raw.get("arguments"));
                let arguments = raw_arguments.and_then(Value::as_str).map(json_arguments)
                    .unwrap_or_else(|| raw_arguments.cloned().unwrap_or(Value::Null));
                if let Some(&slot) = self.tool_slots.get(&call_id) {
                    match stage {
                        ItemStage::Stream => return Err(tool_call_failure("duplicate_responses_stream_tool_call", name)),
                        ItemStage::IncompleteResponse | ItemStage::CompletedResponse => {}
                    }
                    let previous = &mut self.pending[slot];
                    let Content::ToolCall { call } = &previous.content else { unreachable!("tool slot") };
                    let original = self.completed.get(&previous.id).expect("original Responses item");
                    if call.name != name || call.arguments != arguments || !same_function_fields(original, &raw) {
                        return Err(tool_call_failure("conflicting_responses_tool_call", &call.name));
                    }
                    // A terminal restatement can have a new item ID. Retain the
                    // terminal item verbatim for the next Responses request.
                    self.completed.insert(id.clone(), raw.clone());
                    previous.id = id;
                    previous.opaque = opaque(view, replay_function_call(raw.clone(), &call_id, name, &arguments));
                    return Ok(());
                }
                if unfinished_tool {
                    let message = if stage == ItemStage::IncompleteResponse {
                        "The response ended before completing this call. Split large inputs into smaller calls."
                    } else { "Complete the tool call before ending the response." };
                    reject_call(emit, &call_id, name, "incomplete_tool_call", message)?;
                } else if identifier(raw.get("name")).is_none() {
                    reject_call(emit, &call_id, name, "invalid_tool_call", "Give the function a name from the current tool list.")?;
                } else if raw_arguments.is_some_and(|value| !value.is_string()) {
                    reject_call(emit, &call_id, name, "invalid_tool_arguments", "Send arguments as a string containing one JSON object.")?;
                }
                self.tool_slots.insert(call_id.clone(), self.pending.len());
                Content::ToolCall {
                    call: ToolCall {
                        call_id,
                        name: name.into(),
                        schema_version: String::new(),
                        arguments,
                    },
                }
            }
            "message" => {
                let blocks = raw
                    .get("content")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        failure("invalid_provider_item", "message has no content blocks")
                    })?;
                let text = blocks
                    .iter()
                    .filter_map(|b| match b["type"].as_str() {
                        Some("output_text") => b["text"].as_str(),
                        Some("refusal") => b["refusal"].as_str(),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("");
                Content::Text { text }
            }
            "reasoning" => Content::ProviderOnly,
            _ => Content::ProviderOnly,
        };
        self.completed.insert(id.clone(), raw.clone());
        let replay = match &content {
            Content::ToolCall { call } => replay_function_call(raw, &call.call_id, &call.name, &call.arguments),
            _ => raw,
        };
        let item = ProviderItem { id, content, opaque: opaque(view, replay) };
        if self.tool_slots.is_empty() {
            emit_event(emit, ProviderEvent::ItemCompleted { item })
        } else {
            self.pending.push(item);
            Ok(())
        }
    }
    fn event(
        &mut self,
        event: Value,
        view: &RequestView,
        emit: &mut dyn FnMut(ProviderEvent) -> Result<(), ExecutionError>,
    ) -> Result<bool, ModelFailure> {
        match required(&event, "type")? {
            "response.output_item.added" => {
                let item = &event["item"];
                if item["type"] == "function_call" {
                    let id = required(item, "id")?;
                    let call_id = call_id(item.get("call_id"), &format!("{}:{id}", view.request_id));
                    if let Some(name) = identifier(item.get("name")) {
                        emit_event(emit, ProviderEvent::ToolCallStarted {
                            call_id: call_id.clone(), name: name.into(), request_id: view.request_id.clone(),
                        })?;
                    }
                    self.calls.insert(id.into(), call_id);
                }
            }
            "response.output_text.delta" | "response.refusal.delta" => emit_event(
                emit,
                ProviderEvent::TextDelta {
                    item_id: required(&event, "item_id")?.into(),
                    text: event["delta"]
                        .as_str()
                        .ok_or_else(|| failure("invalid_provider_event", "text delta is missing"))?
                        .into(),
                },
            )?,
            "response.reasoning_summary_text.delta" => emit_event(emit, ProviderEvent::ReasoningDelta {
                item_id: format!("{}:summary:{}", required(&event, "item_id")?, event["summary_index"].as_u64().unwrap_or(0)),
                text: event["delta"].as_str().ok_or_else(|| failure("invalid_provider_event", "reasoning delta is missing"))?.into(),
            })?,
            "response.function_call_arguments.delta" => {
                let item_id = required(&event, "item_id")?;
                let call_id = self.calls.get(item_id).ok_or_else(|| {
                    failure("invalid_event_order", "tool delta precedes call identity")
                })?;
                emit_event(
                    emit,
                    ProviderEvent::ToolArgumentsDelta {
                        call_id: call_id.clone(),
                        delta: event["delta"]
                            .as_str()
                            .ok_or_else(|| {
                                failure("invalid_provider_event", "tool delta is missing")
                            })?
                            .into(),
                    },
                )?;
            }
            "response.output_item.done" => {
                if let Err(error) = self.item(event["item"].clone(), ItemStage::Stream, view, emit) {
                    if error.response_issue != Some(ResponseIssue::Exchange) { return Err(error); }
                    self.ambiguous_call.get_or_insert(error);
                }
            }
            "response.completed" | "response.incomplete" | "response.failed" => {
                let response = &event["response"];
                if let Some(usage) = response.get("usage").filter(|v| v.is_object()) {
                    emit_event(
                        emit,
                        ProviderEvent::Usage {
                            receipt: UsageReceipt {
                                measurement: UsageMeasurement::Actual,
                                input_tokens: usage["input_tokens"].as_u64(),
                                output_tokens: usage["output_tokens"].as_u64(),
                                cached_input_tokens: usage["input_tokens_details"]["cached_tokens"]
                                    .as_u64(),
                                // Newer Responses models bill cache writes separately. An
                                // omitted/invalid count on older or compatible endpoints stays
                                // unknown; it is not evidence that no cache write occurred.
                                cache_write_tokens: usage["input_tokens_details"]["cache_write_tokens"]
                                    .as_u64(),
                                reasoning_tokens: usage["output_tokens_details"]
                                    ["reasoning_tokens"]
                                    .as_u64(),
                                raw: Some(usage.clone()),
                                pricing_version: None,
                            },
                        },
                    )?;
                }
                if event["type"] == "response.failed" {
                    return Err(provider_failure(&response["error"], "provider_error"));
                }
                if let Some(failure) = self.ambiguous_call.take() { return Err(failure); }
                let incomplete = event["type"] == "response.incomplete";
                let stage = if incomplete { ItemStage::IncompleteResponse } else { ItemStage::CompletedResponse };
                if !incomplete && self.incomplete.values().any(|item| item["type"] != "function_call") {
                    return Err(failure("incomplete_provider_item", "completed response contains an incomplete item"));
                }
                if let Some(items) = response["output"].as_array() {
                    let mut seen_calls = BTreeSet::new();
                    for item in items {
                        if !incomplete && item["status"] == "incomplete" && item["type"] != "function_call" {
                            return Err(failure("incomplete_provider_item", "completed response contains an incomplete item"));
                        }
                        if item["type"] == "function_call" {
                            if let Some(call_id) = identifier(item.get("call_id")) {
                                if !seen_calls.insert(call_id) {
                                    return Err(tool_call_failure("duplicate_responses_terminal_tool_call", identifier(item.get("name")).unwrap_or("")));
                                }
                            }
                        }
                        self.item(item.clone(), stage, view, emit)?;
                    }
                }
                for item in self.incomplete.values().cloned().collect::<Vec<_>>() {
                    self.item(item, stage, view, emit)?;
                }
                self.finished = Some(if incomplete {
                    match response["incomplete_details"]["reason"].as_str() {
                        Some("max_output_tokens") => FinishReason::Length,
                        Some("content_filter") => FinishReason::ContentFilter,
                        _ => {
                            return Err(failure(
                                "incomplete_response",
                                "unrecognized incomplete response reason",
                            ).at_field("$.response.incomplete_details.reason", response["incomplete_details"].get("reason")));
                        }
                    }
                } else if !self.tool_slots.is_empty() {
                    FinishReason::ToolCalls
                } else {
                    FinishReason::Stop
                });
                for item in self.pending.drain(..) {
                    emit_event(emit, ProviderEvent::ItemCompleted { item })?;
                }
                return Ok(true);
            }
            "error" => return Err(provider_failure(&event, "provider_error")),
            // Protocol adds events over time. Only explicit terminal events establish completion.
            _ => {}
        }
        Ok(false)
    }
}
