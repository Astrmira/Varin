//! Protect isolated memory projections and remove invalidated recall from checkpoints.
use super::*;
use crate::execution::{Content, ConversationHistory, ToolCompletion};

pub(super) fn requires_rebuild(
    current: Option<&memory::MemoryState>,
    baseline: Option<&memory::MemoryState>,
) -> bool {
    let Some(current) = current.and_then(|state| state.bot_knowledge.as_ref()) else {
        return false;
    };
    let baseline = baseline.and_then(|state| state.bot_knowledge.as_ref());
    current.isolated && baseline.is_some_and(|old| !old.isolated)
        || baseline.is_some_and(|old| old.items.iter().any(|row| current.invalidations.iter()
            .any(|invalid| invalid["id"] == row["id"] && invalid["scope"] == row["scope"])))
}

pub(super) fn filter<M: Clone + Serialize>(
    state: Option<&memory::MemoryState>,
    history: &mut ConversationHistory<M>,
) -> Result<()> {
    let Some(knowledge) = state.and_then(|state| state.bot_knowledge.as_ref()) else {
        return Ok(());
    };
    if !knowledge.isolated && knowledge.redacted_through.is_none() {
        return Ok(());
    }
    let cut = knowledge.redacted_through.as_ref().and_then(|head| history.iter()
        .rposition(|item| item.id == *head || item.id.starts_with(&format!("{head}:part:"))));
    let memory_calls: std::collections::HashSet<_> = history.iter().filter_map(|item| match &item.content {
        Content::ToolCall { call } if call.name == "memory" => Some(call.call_id.clone()),
        _ => None,
    }).collect();
    let mut hidden = std::collections::HashSet::new();
    if knowledge.isolated {
        for item in history.iter() {
            let Content::ToolResult { result } = &item.content else { continue };
            let ToolCompletion::Result { content, .. } = &result.completion else { continue };
            if memory_calls.contains(&result.call_id) && contains_shared_memory(&serde_json::to_value(content)?) {
                hidden.insert(result.call_id.clone());
            }
        }
    }
    for (index, item) in history.iter_mut().enumerate() {
        let redact_opaque = item.opaque.is_some() && cut.is_some_and(|limit| index <= limit);
        let redact_content = knowledge.isolated && match &item.content {
            Content::ToolCall { call } => hidden.contains(&call.call_id),
            Content::ToolResult { result } => hidden.contains(&result.call_id),
            Content::Output { output } => contains_shared_memory(&output.data),
            _ => false,
        };
        if !redact_opaque && !redact_content {
            continue;
        }
        let item = std::sync::Arc::make_mut(item);
        if redact_opaque {
            item.opaque = None;
        }
        if !redact_content {
            continue;
        }
        match &mut item.content {
            Content::ToolCall { call } =>
                call.arguments = json!({"historicalPayload":"isolated_shared_memory"}),
            Content::ToolResult { result } => {
                if let ToolCompletion::Result { content, .. } = &mut result.completion {
                    *content = isolated_payload();
                }
            }
            Content::Output { output } =>
                *output = isolated_payload(),
            _ => (),
        }
    }
    if let Some(cut) = cut {
        let mut index = 0;
        history.retain(|item| {
            let keep = index > cut || !matches!(item.content, Content::ProviderOnly);
            index += 1;
            keep
        });
    }
    Ok(())
}

fn isolated_payload<M>() -> crate::output::OutputBody<M> {
    crate::output::OutputBody { model_data: None, data: json!({"kind":"isolated_shared_memory"}), parts: vec![] }
}

fn contains_shared_memory(value: &Value) -> bool {
    match value {
        Value::Object(object) =>
            (matches!(object.get("scope").and_then(Value::as_str), Some("bot" | "user")) && object.contains_key("id"))
                || object.values().any(contains_shared_memory),
        Value::Array(parts) => parts.iter().any(contains_shared_memory),
        _ => false,
    }
}

pub(super) fn load_state(
    db: &Connection,
    content: &crate::content::ContentStore,
    branch: &str,
) -> Result<Option<memory::MemoryState>> {
    let reference: Option<String> = db
        .query_row(
            "SELECT body FROM memory_states WHERE branch_id=?1",
            [branch],
            |row| row.get(0),
        )
        .optional()?;
    reference
        .map(|reference| {
            content
                .load(&serde_json::from_str::<Value>(&reference)?)
                .and_then(|value| serde_json::from_value(value).map_err(Into::into))
        })
        .transpose()
}

/// Reconstruct inherited originals when the memory projection needs a fresh summary.
/// The initial checkpoint owns those references even after several compactions.
pub(super) fn initial_background(
    db: &Connection,
    content: &crate::content::ContentStore,
    branch: &str,
) -> Result<ConversationHistory> {
    let mut items = expand_background(
        db,
        content,
        initial_retained(db, content, branch)?,
        &mut std::collections::HashSet::new(),
    )?;
    let mut seen = std::collections::HashSet::new();
    items.retain(|item| seen.insert(item.id.clone()));
    Ok(items)
}
fn initial_retained(
    db: &Connection,
    content: &crate::content::ContentStore,
    branch: &str,
) -> Result<ConversationHistory> {
    let reference: Option<String> = db.query_row("SELECT body FROM context_checkpoints WHERE branch_id=?1 AND through_id IS NULL ORDER BY revision LIMIT 1", [branch], |row| row.get(0)).optional()?;
    let Some(reference) = reference else {
        return Ok(Vec::new());
    };
    let checkpoint: context::ContextCheckpoint =
        serde_json::from_value(content.load(&serde_json::from_str::<Value>(&reference)?)?)?;
    checkpoint
        .retained
        .map(|retained| content.load_items(&retained.items, &|| false))
        .transpose()
        .map(Option::unwrap_or_default)
}

fn expand_background(
    db: &Connection,
    content: &crate::content::ContentStore,
    items: ConversationHistory,
    visited: &mut std::collections::HashSet<String>,
) -> Result<ConversationHistory> {
    let mut result = Vec::new();
    for item in items {
        let summary = match &item.provenance {
            crate::execution::Provenance::ExternalData { source } => {
                source.strip_prefix("conversation-summary:")
            }
            _ => None,
        };
        if let Some(id) = summary {
            if !visited.insert(id.to_owned()) {
                continue;
            }
            let reference: String = db.query_row(
                "SELECT body FROM context_checkpoints WHERE id=?1",
                [id],
                |row| row.get(0),
            )?;
            let checkpoint: context::ContextCheckpoint =
                serde_json::from_value(content.load(&serde_json::from_str::<Value>(&reference)?)?)?;
            let initial = initial_retained(db, content, &checkpoint.proposal.branch_id)?;
            result.extend(expand_background(db, content, initial, visited)?);
            let metadata = super::context_jobs::source_metadata_until(
                db,
                checkpoint.proposal.through_id.as_deref(),
                None,
            )?;
            for metadata in metadata {
                let original = content.hydrate_history(metadata)?;
                result.extend(super::execution_persistence::history_entry_items(&original)?);
            }
        } else {
            result.push(item);
        }
    }
    Ok(result)
}

/// Keep the model-facing original reader inside the conversation's recall scope.
pub(super) fn history_body(state: Option<&memory::MemoryState>, body: &mut Value) -> Result<()> {
    if !state.and_then(|state| state.bot_knowledge.as_ref()).is_some_and(|knowledge| knowledge.isolated) {
        return Ok(());
    }
    if let Ok(mut item) = serde_json::from_value::<crate::execution::ConversationItem<crate::output::StoredMedia>>(body.clone()) {
        match &mut item.content {
            Content::ToolResult { result } => {
                if let ToolCompletion::Result { content, .. } = &mut result.completion {
                    if contains_shared_memory(&serde_json::to_value(&*content)?) {
                        *content = isolated_payload();
                    }
                }
            }
            Content::Output { output } if contains_shared_memory(&output.data) => *output = isolated_payload(),
            _ => return Ok(()),
        }
        *body = serde_json::to_value(item)?;
    }
    Ok(())
}
