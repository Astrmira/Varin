//! Protocol facts are tested through fragmented transport, not duplicated state machines.
use super::*;

#[test]
fn chat_done_returns_before_the_server_closes_the_body() {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/model", listener.local_addr().unwrap());
    let (release, hold_open) = std::sync::mpsc::channel();
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        assert!(socket.read(&mut [0; 8192]).unwrap() > 0);
        let frames = concat!(
            "data: {\"id\":\"response\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Done.\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n",
            "data: unexpected trailer\n\n",
        );
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{frames}\r\n", frames.len()).unwrap();
        // Deliberately omit the HTTP terminator until generation has returned.
        hold_open.recv().unwrap();
    });
    let provider = chat::ChatProvider::new(Connection::new(
        endpoint, Arc::new(Credentials(AtomicUsize::new(0))),
        Arc::new(ReqwestTransport::new(|| reqwest::Client::builder().no_proxy().read_timeout(std::time::Duration::from_secs(2)))),
    ));
    let (result, events) = generate(&provider, chat::FAMILY);
    release.send(()).unwrap();
    server.join().unwrap();
    assert_eq!(result.unwrap(), FinishReason::Stop);
    assert!(events.iter().any(|event| matches!(event, ProviderEvent::ItemCompleted { item }
        if matches!(&item.content, Content::Text { text } if text == "Done."))));
}

#[test]
fn chat_sparse_chunks_and_truncated_calls_share_one_exchange() {
    let provider = chat::ChatProvider::new(chat_connection(vec![
        json!({"id":"response", "choices":[{"index":0,"delta":{"role":null,"content":"Kept.","tool_calls":null}}]}),
        json!({"id":"response", "choices":[{"index":0,"delta":{"role":"","tool_calls":[
            {"index":0,"type":null,"id":"","function":{"name":"read","arguments":null}},
            {"index":1,"type":"custom","function":{"name":"read","arguments":"{}"}},
            {"index":2,"type":"function","id":"partial","function":{"name":"read","arguments":"{\"path\":"}}
        ]}}]}),
        json!({"id":"response", "choices":[{"index":0,"finish_reason":"length","delta":{"tool_calls":[
            {"index":0,"type":"","id":"from-provider","function":{"arguments":"{}"}}
        ]}}]}),
    ], true));
    let (finish, events) = generate(&provider, chat::FAMILY);
    let reason = finish.unwrap();
    assert_eq!(reason, FinishReason::Length);
    let request = view(chat::FAMILY);
    let snapshot = RequestSnapshot { serialized: provider.serialize(&request, None).unwrap(), view: request };
    let mut items = events.iter().filter_map(|event| match event {
        ProviderEvent::ItemCompleted { item } => Some(item.clone()),
        _ => None,
    }).collect::<Vec<_>>();
    let batch = crate::execution::validate_model_items(&mut items, &snapshot, &events, reason).unwrap();
    assert_eq!(batch.calls.len(), 3);
    assert_eq!(batch.calls[0].call_id, "from-provider");
    assert!(!batch.calls[0].schema_version.is_empty());
    assert_eq!(batch.rejected[0].completion.error().unwrap().code, "unsupported_tool_type");
    assert_eq!(batch.rejected[1].completion.error().unwrap().code, "incomplete_tool_call");
    let mut replay = snapshot.view.clone();
    replay.history.extend(items.iter().map(|item| crate::execution::model_history_item(&snapshot.view.request_id, item).into()));
    let messages = provider.serialize(&replay, None).unwrap().to_value()["messages"].clone();
    let assistant = messages.as_array().unwrap().last().unwrap();
    assert_eq!(assistant["content"], "Kept.");
    assert_eq!(assistant["tool_calls"][2]["function"]["arguments"], "{\"path\":");

    let other = anthropic::AnthropicProvider::new(connection(vec![], 1), 100);
    replay.binding.provider_family = anthropic::FAMILY.into();
    replay.history.extend(batch.calls.iter().map(|call| {
        let result = batch.rejected.iter().find(|result| result.call_id == call.call_id).cloned().unwrap_or_else(|| ToolResult {
            request_id: snapshot.view.request_id.clone(), call_id: call.call_id.clone(),
            completion: ToolCompletion::Result { outcome: crate::Outcome::Succeeded,
                effect: crate::Effect::None, content: json!({}).into() },
        });
        Arc::new(ConversationItem {
            id: format!("result-{}", result.call_id), opaque: None, resource_activation: None,
            provenance: Provenance::ToolData { call_id: result.call_id.clone() }, content: Content::ToolResult { result },
        })
    }));
    let wire = other.serialize(&replay, None).unwrap().to_value();
    let messages = wire["messages"].as_array().unwrap();
    let assistant = &messages[messages.len()-2]["content"];
    let partial = assistant.as_array().unwrap().iter().find(|block| block["id"] == "partial").unwrap();
    assert_eq!(partial["input"], json!({}));
    let results = messages.last().unwrap()["content"].as_array().unwrap();
    let partial = results.iter().find(|block| block["tool_use_id"] == "partial").unwrap();
    let outcome: Value = serde_json::from_str(partial["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(outcome["error"]["details"]["argumentPreview"], "{\"path\":");

    let (other, _) = bedrock_fixture(Vec::new());
    replay.binding.provider_family = bedrock::FAMILY.into();
    let wire = other.serialize(&replay, None).unwrap().to_value();
    let messages = wire["messages"].as_array().unwrap();
    let assistant = messages[messages.len()-2]["content"].as_array().unwrap();
    let partial = assistant.iter().find(|block| block["toolUse"]["toolUseId"] == "partial").unwrap();
    assert_eq!(partial["toolUse"]["input"], json!({}));
    let results = messages.last().unwrap()["content"].as_array().unwrap();
    let partial = results.iter().find(|block| block["toolResult"]["toolUseId"] == "partial").unwrap();
    let outcome: Value = serde_json::from_str(partial["toolResult"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(outcome["error"]["details"]["argumentPreview"], "{\"path\":");
    assert!(batch.rejected[1].completion.error().unwrap().details.is_none());
}

#[test]
fn google_default_finish_is_nonterminal_for_both_families() {
    for family in [google::FAMILY, google::VERTEX_FAMILY] {
        for sentinel in ["", "FINISH_REASON_UNSPECIFIED"] {
            let partial = json!({"candidates":[{"index":0,"finishReason":sentinel,
                "content":{"role":"model","parts":[{"text":"hello"}]}}]});
            for terminal in [false, true] {
                let mut input = vec![partial.clone()];
                if terminal {
                    input.push(json!({"candidates":[{"index":0,"finishReason":"STOP"}]}));
                    input.push(json!({"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1}}));
                }
                let provider = if family == google::FAMILY {
                    google::GoogleProvider::new(connection(input, 1))
                } else {
                    google::GoogleProvider::vertex(connection(input, 1))
                }.unwrap();
                let (result, events) = generate(&provider, family);
                assert!(events.iter().any(|e| matches!(e, ProviderEvent::TextDelta { text, .. } if text == "hello")));
                if terminal {
                    assert_eq!(result.unwrap(), FinishReason::Stop);
                    assert!(events.iter().any(|e| matches!(e, ProviderEvent::Usage { receipt } if receipt.output_tokens == Some(1))));
                } else {
                    assert_eq!(result.unwrap_err().code, "stream_interrupted");
                    assert!(!events.iter().any(|e| matches!(e, ProviderEvent::ItemCompleted { .. })));
                }
            }
        }
    }
}

#[test]
fn bedrock_message_stop_does_not_complete_an_open_tool_block() {
    // Remove one whole independently checksummed frame, preserving valid framing
    // and complete tool JSON. The adapter, rather than CRC/JSON parsing, must reject it.
    let fixture = include_bytes!("../../../tests/fixtures/bedrock-converse.bin");
    let mut bytes = Vec::new();
    let mut offset = 0;
    let mut removed = 0;
    while offset < fixture.len() {
        let total = u32::from_be_bytes(fixture[offset..offset + 4].try_into().unwrap()) as usize;
        let headers = u32::from_be_bytes(fixture[offset + 4..offset + 8].try_into().unwrap()) as usize;
        let frame = &fixture[offset..offset + total];
        let payload: Value = serde_json::from_slice(&frame[12 + headers..total - 4]).unwrap();
        if frame[12..12 + headers].windows(b"contentBlockStop".len()).any(|w| w == b"contentBlockStop")
            && payload["contentBlockIndex"] == 1
        {
            removed += 1;
        } else {
            bytes.extend_from_slice(frame);
        }
        offset += total;
    }
    assert_eq!(removed, 1);
    let (provider, _) = bedrock_fixture(bytes.clone());
    let (result, events) = generate(&provider, bedrock::FAMILY);
    assert_eq!(result.unwrap(), FinishReason::ToolCalls);
    assert!(events.iter().any(|e| matches!(e, ProviderEvent::ToolCallRejected { error, .. } if error.code == "incomplete_tool_call")));
    assert!(events.iter().any(|e| matches!(e, ProviderEvent::Usage { receipt }
        if receipt.measurement == UsageMeasurement::Actual
            && receipt.input_tokens == Some(10) && receipt.output_tokens == Some(4)
            && receipt.raw.as_ref() == Some(&json!({"inputTokens":10,"outputTokens":4,"cacheReadInputTokens":2})))));
    assert!(events.iter().any(|e| matches!(e, ProviderEvent::ToolArgumentsDelta { .. })));
    assert!(events.iter().any(|e| matches!(e, ProviderEvent::ItemCompleted { item } if matches!(&item.content, Content::ToolCall { call } if call.schema_version.is_empty()))));

    // Deferring the semantic failure must not mask transport/framing errors or
    // permit another message after the valid terminal event.
    let (provider, _) = bedrock_fixture(bytes[..bytes.len() - 1].to_vec());
    assert_eq!(generate(&provider, bedrock::FAMILY).0.unwrap_err().code, "stream_interrupted");
    let mut corrupt = bytes.clone();
    *corrupt.last_mut().unwrap() ^= 1;
    let (provider, _) = bedrock_fixture(corrupt);
    assert_eq!(generate(&provider, bedrock::FAMILY).0.unwrap_err().code, "invalid_eventstream");
    let first_frame_size = u32::from_be_bytes(fixture[..4].try_into().unwrap()) as usize;
    bytes.extend_from_slice(&fixture[..first_frame_size]);
    let (provider, _) = bedrock_fixture(bytes);
    let (result, events) = generate(&provider, bedrock::FAMILY);
    assert_eq!(result.unwrap_err().code, "invalid_bedrock_event");
    assert!(events.iter().any(|e| matches!(e, ProviderEvent::Usage { receipt } if receipt.output_tokens == Some(4))));
}

fn pi_provider(events: Vec<Value>) -> pi_messages::PiMessagesProvider {
    pi_messages::PiMessagesProvider {
        connection: connection(events, 1),
        max_output_tokens: None,
        reasoning: None,
        cache_retention: None,
    }
}
fn pi_call_start(index: u64, id: &str) -> Value {
    json!({"type":"toolcall_start","contentIndex":index,"id":id,"toolName":"read"})
}
fn pi_call_end(index: u64, id: &str) -> Value {
    json!({"type":"toolcall_end","contentIndex":index,"toolCall":{"type":"toolCall","id":id,"name":"read","arguments":{"path":"x"}}})
}

#[test]
fn pi_tool_progress_precedes_arguments_and_preserves_terminal_receipt() {
    let provider = pi_provider(vec![
        json!({"type":"start"}), pi_call_start(0, "call"),
        json!({"type":"toolcall_delta","contentIndex":0,"delta":"{\"path\":\"x\"}"}),
        pi_call_end(0, "call"),
        json!({"type":"done","reason":"toolUse","responseModel":"routed-model","usage":{"input":4,"output":2}}),
    ]);
    let (result, events) = generate(&provider, pi_messages::FAMILY);
    assert_eq!(result.unwrap(), FinishReason::ToolCalls);
    let started = events.iter().position(|e| matches!(e, ProviderEvent::ToolCallStarted { call_id, name, request_id } if call_id == "call" && name == "read" && request_id == &view(pi_messages::FAMILY).request_id)).unwrap();
    let delta = events.iter().position(|e| matches!(e, ProviderEvent::ToolArgumentsDelta { call_id, .. } if call_id == "call")).unwrap();
    let completed = events.iter().position(|e| matches!(e, ProviderEvent::ItemCompleted { item } if matches!(item.content, Content::ToolCall { .. }))).unwrap();
    assert!(started < delta && delta < completed);
    assert!(events.iter().any(|e| matches!(e, ProviderEvent::Usage { receipt } if receipt.measurement == UsageMeasurement::Actual && receipt.output_tokens == Some(2) && receipt.raw.as_ref().unwrap()["responseModel"] == "routed-model")));
}

#[test]
fn pi_missing_usage_is_not_an_actual_measurement() {
    for terminal in [json!({"type":"done","reason":"stop"}), json!({"type":"error","reason":"error"})] {
        let provider = pi_provider(vec![json!({"type":"start"}), terminal]);
        let (_, events) = generate(&provider, pi_messages::FAMILY);
        assert!(events.iter().any(|e| matches!(e, ProviderEvent::Usage { receipt } if receipt.measurement == UsageMeasurement::Missing && receipt.input_tokens.is_none() && receipt.output_tokens.is_none())));
    }
}

#[test]
fn pi_rejects_reopened_indices_duplicate_calls_and_wrong_end_type() {
    let mut wrong_type = pi_call_end(0, "call");
    wrong_type["toolCall"]["type"] = json!("text");
    for (body, expected) in [
        (vec![pi_call_start(0, "call"), pi_call_end(0, "call"), pi_call_start(0, "other")], Some("invalid_pi_messages_event")),
        (vec![pi_call_start(0, "call"), pi_call_end(0, "call"), pi_call_start(1, "call")], Some("duplicate_tool_call_id")),
        (vec![pi_call_start(0, "call"), pi_call_start(1, "call")], Some("duplicate_tool_call_id")),
        (vec![pi_call_start(0, "call"), wrong_type], None),
    ] {
        let mut input = vec![json!({"type":"start"})];
        input.extend(body);
        input.push(json!({"type":"done","reason":"toolUse"}));
        let (result, events) = generate(&pi_provider(input), pi_messages::FAMILY);
        if let Some(code) = expected {
            assert_eq!(result.unwrap_err().code, code);
        } else {
            assert_eq!(result.unwrap(), FinishReason::ToolCalls);
            assert!(events.iter().any(|event| matches!(event, ProviderEvent::ToolCallRejected { error, .. }
                if error.code == "unsupported_tool_type")));
        }
    }
}
