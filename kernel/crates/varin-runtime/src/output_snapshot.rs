//! A borrowed storage projection of the original immutable request. Only media references are
//! constructed; text, tool JSON, provenance, opaque payloads and the frozen wire body stay borrowed.
//! These private serializers emit the existing RequestSnapshot shape, not another stored format.
use super::*;
use crate::execution::{Content, ConversationItem, RequestBinding, RequestOrigin, RequestSnapshot};

#[derive(Serialize)]
struct Snapshot<'a> {
    view: View<'a>,
    serialized: &'a crate::request_body::RequestBody,
}
#[derive(Serialize)]
struct View<'a> {
    request_id: &'a str,
    run_id: &'a str,
    origin: &'a RequestOrigin,
    binding: &'a RequestBinding,
    history: Vec<Item<'a>>,
}
#[derive(Serialize)]
struct Item<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    resource_activation: &'a Option<crate::catalog::resources::ResourceActivation>,
    id: &'a str,
    provenance: &'a Provenance,
    content: ContentView<'a>,
    opaque: &'a Option<crate::execution::OpaqueProviderItem>,
}
#[derive(Serialize)]
#[serde(untagged)]
enum ContentView<'a> {
    Original(&'a Content),
    Stored(StoredContent<'a>),
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum StoredContent<'a> {
    Media { media: StoredMedia },
    Output { output: Output<'a> },
    ToolResult { result: ToolResult<'a> },
}
#[derive(Serialize)]
struct Output<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    model_data: &'a Option<Value>,
    data: &'a Value,
    parts: Vec<Part<'a>>,
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Part<'a> {
    Attachment { attachment: &'a crate::catalog::attachments::Attachment },
    Text { text: &'a str },
    Media { media: StoredMedia },
}
#[derive(Serialize)]
struct ToolResult<'a> {
    request_id: &'a str,
    call_id: &'a str,
    completion: Completion<'a>,
}
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Completion<'a> {
    Result {
        outcome: &'a crate::Outcome,
        effect: &'a crate::Effect,
        content: Output<'a>,
    },
    JobAccepted {
        operation_id: &'a str,
        phase: &'a str,
        effect: &'a crate::Effect,
        lifetime: &'a crate::Lifetime,
        #[serde(skip_serializing_if = "Option::is_none")]
        content: Option<Output<'a>>,
    },
}

struct Projection<'a> {
    store: &'a crate::content::ContentStore,
    dependencies: Vec<String>,
}
impl Projection<'_> {
    fn media(
        &mut self,
        media: &ResolvedMedia,
    ) -> Result<StoredMedia, crate::catalog::RuntimeError> {
        let bytes = media_bytes(&media.media_type, &media.data_base64)?;
        let content_ref: ContentRef = serde_json::from_value(self.store.save_bytes(&bytes)?)?;
        self.dependencies.push(content_ref.content_object.clone());
        Ok(StoredMedia {
            media_type: media.media_type.clone(),
            source: media.source.clone(),
            content_ref,
        })
    }
    fn output<'a>(
        &mut self,
        output: &'a OutputBody,
    ) -> Result<Output<'a>, crate::catalog::RuntimeError> {
        Ok(Output {
            model_data: &output.model_data,
            data: &output.data,
            parts: output
                .parts
                .iter()
                .map(|part| {
                    Ok(match part {
                        OutputPart::Text { text } => Part::Text { text },
                        OutputPart::Attachment { attachment } => Part::Attachment { attachment },
                        OutputPart::Media { media } => Part::Media {
                            media: self.media(media)?,
                        },
                    })
                })
                .collect::<Result<_, crate::catalog::RuntimeError>>()?,
        })
    }
    fn item<'a>(
        &mut self,
        item: &'a ConversationItem,
    ) -> Result<Item<'a>, crate::catalog::RuntimeError> {
        use crate::execution::ToolCompletion as C;
        let content = match &item.content {
            Content::Media { media } => ContentView::Stored(StoredContent::Media {
                media: self.media(media)?,
            }),
            Content::Output { output } => ContentView::Stored(StoredContent::Output {
                output: self.output(output)?,
            }),
            Content::ToolResult { result } => match &result.completion {
                C::NotDispatched { .. } => ContentView::Original(&item.content),
                completion => ContentView::Stored(StoredContent::ToolResult {
                    result: ToolResult {
                        request_id: &result.request_id,
                        call_id: &result.call_id,
                        completion: match completion {
                            C::Result {
                                outcome,
                                effect,
                                content,
                            } => Completion::Result {
                                outcome,
                                effect,
                                content: self.output(content)?,
                            },
                            C::JobAccepted {
                                operation_id,
                                phase,
                                effect,
                                lifetime,
                                content,
                            } => Completion::JobAccepted {
                                operation_id,
                                phase,
                                effect,
                                lifetime,
                                content: content
                                    .as_ref()
                                    .map(|content| self.output(content))
                                    .transpose()?,
                            },
                            C::NotDispatched { .. } => {
                                unreachable!("handled without media projection")
                            }
                        },
                    },
                }),
            },
            _ => ContentView::Original(&item.content),
        };
        Ok(Item {
            resource_activation: &item.resource_activation,
            id: &item.id,
            provenance: &item.provenance,
            content,
            opaque: &item.opaque,
        })
    }
}

pub(super) fn save(
    store: &crate::content::ContentStore,
    snapshot: &RequestSnapshot,
) -> Result<Value, crate::catalog::RuntimeError> {
    let mut projection = Projection {
        store,
        dependencies: Vec::new(),
    };
    let view = &snapshot.view;
    let stored = Snapshot {
        view: View {
            request_id: &view.request_id,
            run_id: &view.run_id,
            origin: &view.origin,
            binding: &view.binding,
            history: view
                .history
                .iter()
                .map(|item| projection.item(item))
                .collect::<Result<_, _>>()?,
        },
        serialized: &snapshot.serialized,
    };
    let mut reference = store.save_with_dependencies(&stored, projection.dependencies)?;
    // Original request metadata permits dispatch preparation without loading unrelated
    // history, provider payloads or attachment binaries. It is not a second history copy.
    reference["dispatch"] = serde_json::json!({"requestId":view.request_id,"runId":view.run_id,"childDispatch":view.binding.child_dispatch});
    Ok(reference)
}
