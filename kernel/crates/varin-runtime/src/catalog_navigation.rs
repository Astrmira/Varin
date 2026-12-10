//! Explicit history-head navigation. Original Runs and effects remain immutable facts.
use super::*;
use serde::Deserialize;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationCommand {
    pub key: String,
    pub thread_id: String,
    pub branch_id: String,
    pub expected_head_id: Option<String>,
    pub target_head_id: Option<String>,
    /// Only the exact original receipt may authorize returning to a removed descendant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo_of: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NavigationReceipt {
    pub key: String,
    pub thread_id: String,
    pub branch_id: String,
    pub previous_head_id: Option<String>,
    pub head_id: Option<String>,
    pub already_applied: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationSelection {
    pub expected_head_id: Option<String>,
    pub target_head_id: Option<String>,
    pub removed_entry_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor_entry: Option<history_views::HistoryReference>,
}
pub struct NavigationRead {
    thread: String,
    head: Option<String>,
    entry: String,
    reader: super::reads::CatalogReadSource,
    content: crate::content::ContentStore,
    check_tool_pairing: bool,
    _publication: crate::content::ContentPublication,
}
pub struct NavigationPreparation {
    command: NavigationCommand,
    epoch: u64,
    reader: super::reads::CatalogReadSource,
    content: crate::content::ContentStore,
    checkpoint: Option<context::CheckpointRead>,
    previous: Option<NavigationReceipt>,
    check_tool_pairing: bool,
    _publication: crate::content::ContentPublication,
}
pub struct PreparedNavigation {
    command: NavigationCommand,
    epoch: u64,
    checkpoint: Option<(context::CheckpointMetadata, Value)>,
    previous: Option<NavigationReceipt>,
    _publication: crate::content::ContentPublication,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageEdit {
    pub key: String,
    pub thread_id: String,
    pub branch_id: String,
    pub entry_id: String,
    pub expected_head_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessEdit {
    pub entry_id: String,
    pub navigation: NavigationCommand,
    pub session: super::harness_threads::HarnessSession,
    pub before_turn_id: String,
    pub latest_turn_id: String,
    pub kept_turn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessEditReplacement {
    pub session: Option<super::harness_threads::HarnessSession>,
    pub turns: std::collections::BTreeMap<String, String>,
}

pub enum HarnessEditStart {
    Ready(Value),
    Check(HarnessEditRead),
}

pub struct HarnessEditRead {
    input: MessageEdit,
    session: super::harness_threads::HarnessSession,
    reader: super::reads::CatalogReadSource,
}

fn edit_key(branch: &str) -> String {
    format!("harness-message-edit:{branch}")
}

fn pending_edit(db: &Connection, branch: &str) -> Result<Option<HarnessEdit>> {
    let saved: Option<String> = db.query_row("SELECT receipt FROM commands WHERE id=?1",
        [edit_key(branch)], |row| row.get(0)).optional()?;
    saved.map(|value| serde_json::from_str(&value).map_err(Into::into)).transpose()
}

pub(super) fn require_no_harness_edit(db: &Connection, branch: &str) -> Result<()> {
    if harness_edit_pending(db, branch)? {
        return Err(RuntimeError::Conflict("Finish editing the selected message before sending another input".into()));
    }
    Ok(())
}

pub(super) fn harness_edit_pending(db: &Connection, branch: &str) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM commands WHERE id=?1)",
        [edit_key(branch)], |row| row.get(0))?)
}

pub(super) fn require_edit_head(db: &Connection, thread: &str, branch: &str, key: &str) -> Result<()> {
    let (_, edit) = receipt(db, branch, key)?
        .ok_or_else(|| RuntimeError::NotFound("message edit receipt".into()))?;
    if edit.thread_id != thread || idle(db, thread, branch)? != edit.head_id {
        return Err(RuntimeError::Conflict("The conversation changed before the edited message could be sent".into()));
    }
    Ok(())
}

fn lineage_turn(db: &Connection, head: Option<&str>) -> Result<Option<String>> {
    super::harness_threads::history_lineage_anchor(db, head)?
        .map(|id| id.ok_or_else(|| RuntimeError::Conflict("Confirm the original Agent turn before editing this message".into())))
        .transpose()
}

fn harness_edit_entry(db: &Connection, input: &MessageEdit) -> Result<(Option<String>, String)> {
    let selected: Option<(Option<String>, Option<String>)> = db
        .query_row(
            "SELECT h.parent,s.native_id FROM history h
             LEFT JOIN harness_run_sessions s ON s.run_id=h.run_id
             WHERE h.id=?1 AND h.thread_id=?2 AND json_extract(h.body,'$.source')='user'",
            params![input.entry_id, input.thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (target, before) = selected.ok_or_else(|| {
        RuntimeError::Conflict("The conversation changed. Open the message again to edit it".into())
    })?;
    let before = before.ok_or_else(|| {
        RuntimeError::Conflict("This message has no confirmed Agent turn".into())
    })?;
    Ok((target, before))
}

fn command_key(branch: &str, key: &str) -> String {
    format!("navigation:{}:{branch}:{key}", branch.len())
}
fn intent(command: &NavigationCommand) -> Result<Value> {
    Ok(serde_json::to_value(command)?)
}
fn receipt(db: &Connection, branch: &str, key: &str) -> Result<Option<(Value, NavigationReceipt)>> {
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT intent,receipt FROM commands WHERE id=?1",
            [command_key(branch, key)],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    row.map(|(intent, result)| {
        Ok((
            serde_json::from_str(&intent)?,
            serde_json::from_str(&result)?,
        ))
    })
    .transpose()
}
fn existing(db: &Connection, command: &NavigationCommand) -> Result<Option<NavigationReceipt>> {
    if let Some((original, mut result)) = receipt(db, &command.branch_id, &command.key)? {
        if original != crate::content::ContentStore::reference(&intent(command)?)? {
            return Err(RuntimeError::Conflict(
                "navigation key has different input".into(),
            ));
        }
        // A subsequent legal head change does not erase the original successful operation.
        result.already_applied = true;
        return Ok(Some(result));
    }
    Ok(None)
}
pub(super) fn idle(db: &Connection, thread: &str, branch: &str) -> Result<Option<String>> {
    context_jobs::require_regular_branch(db, branch)?;
    let (owner, head, active): (String, Option<String>, Option<String>) = db
        .query_row(
            "SELECT thread_id,head,active_run FROM branches WHERE id=?1",
            [branch],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .ok_or_else(|| RuntimeError::NotFound(branch.into()))?;
    if owner != thread {
        return Err(RuntimeError::Conflict(
            "navigation branch belongs to another Thread".into(),
        ));
    }
    if active.is_some() {
        return Err(RuntimeError::Conflict(
            "stop the branch's foreground Run before navigating its history".into(),
        ));
    }
    let activating: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM input_queue WHERE branch_id=?1 AND state='queued' AND activation='activating')", [branch], |r| r.get(0))?;
    if activating {
        return Err(RuntimeError::Conflict(
            "a branch input is being committed".into(),
        ));
    }
    Ok(head)
}
fn removed_entries(
    db: &Connection,
    thread: &str,
    mut head: Option<String>,
    stop: Option<&str>,
) -> Result<Vec<String>> {
    let mut parent = db.prepare("SELECT parent FROM history WHERE id=?1 AND thread_id=?2")?;
    let mut removed = Vec::new();
    while head.as_deref() != stop {
        let id = head.ok_or_else(|| {
            RuntimeError::Conflict("navigation target is not on the selected ancestry".into())
        })?;
        head = parent.query_row(params![id, thread], |row| row.get(0))?;
        removed.push(id);
    }
    Ok(removed)
}
/// A tool batch starts in one model response. Its outputs are appended together
/// after admitting the request; only this exchange can straddle the chosen cut.
/// The catalog already records call ids on assistant entries and writes tool
/// results under the original request/call tuple, including on older databases.
fn validate_cut(
    db: &Connection,
    content: &crate::content::ContentStore,
    thread: &str,
    head: Option<&str>,
) -> Result<()> {
    use crate::execution::{HistoryPairing, HistoryPart, model_request_from_history_id};
    let mut cursor = head.map(str::to_owned);
    let mut request = None;
    let mut tail = Vec::new();
    while let Some(id) = cursor {
        if let Some(request_id) = request.as_deref() {
            if model_request_from_history_id(&id) != Some(request_id) {
                break;
            }
        }
        let item: HistoryItem = record(db, "history", &id)?;
        if item.thread_id != thread {
            return Err(RuntimeError::Conflict("history owner changed".into()));
        }
        if item.source == HistorySource::Assistant {
            if let Some(request_id) = model_request_from_history_id(&id) {
                request = Some(request_id.to_owned());
            }
        }
        cursor = item.parent.clone();
        tail.push(item);
    }
    let result_prefix = request.as_ref().map(|id| format!("{id}:result:"));
    let mut pairing = HistoryPairing::default();
    let invalid = |err: crate::execution::ExecutionError| RuntimeError::Invalid(err.to_string());
    for item in tail.into_iter().rev() {
        let result_id = result_prefix
            .as_deref()
            .and_then(|prefix| item.id.strip_prefix(prefix));
        let part = match (item.source, result_id) {
            (HistorySource::User, _) => HistoryPart::Other,
            (HistorySource::Assistant, _)
                if model_request_from_history_id(&item.id).is_some()
                    && item.content.get("history_text").is_some() =>
            {
                item.content["history_call_id"]
                    .as_str()
                    .map_or(HistoryPart::Assistant, HistoryPart::Call)
            }
            (HistorySource::Tool, Some(call_id)) => HistoryPart::Result(call_id),
            _ => {
                let item = content.load_stored_history_item(item, &|| false)?;
                if item.source == HistorySource::Environment
                    && item.content["kind"] == "calendar_input"
                {
                    pairing.observe(HistoryPart::Other).map_err(invalid)?;
                } else {
                    // Stored media holders are sufficient; pairing never needs their bytes.
                    let original: crate::execution::ConversationItem<Value> =
                        serde_json::from_value(item.content)?;
                    pairing
                        .observe(HistoryPart::from_content(
                            &original.content,
                            &original.provenance,
                        ))
                        .map_err(invalid)?;
                }
                continue;
            }
        };
        pairing.observe(part).map_err(invalid)?;
    }
    pairing.finish().map_err(invalid)
}
impl Catalog {
    fn resume_harness_edit(&mut self, edit: &MessageEdit) -> Result<Option<Value>> {
        if let Some(receipt) = self.navigation_receipt(&edit.thread_id, &edit.branch_id, &edit.key)? {
            return Ok(Some(json!({ "receipt": receipt })));
        }
        if let Some(mut pending) = pending_edit(&self.db, &edit.branch_id)? {
            if pending.entry_id == edit.entry_id && pending.navigation.expected_head_id == edit.expected_head_id {
                if pending.navigation.key != edit.key {
                    pending.navigation.key.clone_from(&edit.key);
                    self.db.execute("UPDATE commands SET receipt=?2 WHERE id=?1",
                        params![edit_key(&edit.branch_id), encode(&pending)?])?;
                }
                return Ok(Some(json!({ "edit": pending, "resuming": true })));
            }
            return Err(RuntimeError::Conflict("Finish editing the previous message before editing another".into()));
        }
        Ok(None)
    }

    fn editable_harness_session(&self, edit: &MessageEdit) -> Result<super::harness_threads::HarnessSession> {
        threads::require_available(&self.db, &edit.thread_id)?;
        if idle(&self.db, &edit.thread_id, &edit.branch_id)? != edit.expected_head_id {
            return Err(RuntimeError::Conflict("The conversation changed. Open the message again to edit it".into()));
        }
        let binding = self.harness_binding(&edit.thread_id)?.ok_or_else(|| RuntimeError::NotFound(edit.thread_id.clone()))?;
        let queued: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM input_queue WHERE branch_id=?1 AND state='queued')",
            [&edit.branch_id], |row| row.get(0))?;
        if binding.terminal_session_id.is_some() || queued {
            return Err(RuntimeError::Conflict("Close the Agent terminal and settle queued messages before editing history".into()));
        }
        binding.session.ok_or_else(|| RuntimeError::Conflict("The original Agent session is unavailable".into()))
    }

    pub fn prepare_harness_edit(&mut self, input: MessageEdit) -> Result<HarnessEditStart> {
        if let Some(ready) = self.resume_harness_edit(&input)? {
            return Ok(HarnessEditStart::Ready(ready));
        }
        let session = self.editable_harness_session(&input)?;
        Ok(HarnessEditStart::Check(HarnessEditRead { input, session, reader: self.read_source() }))
    }

    pub fn begin_harness_edit(&mut self, input: MessageEdit, edit: HarnessEdit) -> Result<Value> {
        if let Some(ready) = self.resume_harness_edit(&input)? {
            return Ok(ready);
        }
        if self.editable_harness_session(&input)? != edit.session {
            return Err(RuntimeError::Conflict("The original Agent session changed while editing".into()));
        }
        // A native history backfill can attach older entries without changing the head.
        let (target, before) = harness_edit_entry(&self.db, &input)?;
        if target != edit.navigation.target_head_id || before != edit.before_turn_id {
            return Err(RuntimeError::Conflict("The selected history boundary changed while editing".into()));
        }
        self.db.execute("INSERT INTO commands(id,intent,receipt) VALUES(?1,?2,?3)",
            params![edit_key(&edit.navigation.branch_id), encode(&Value::Null)?, encode(&edit)?])?;
        Ok(json!({ "edit": edit }))
    }

    pub fn harness_edit(&self, thread: &str, branch: &str, key: &str) -> Result<HarnessEdit> {
        pending_edit(&self.db, branch)?
            .filter(|edit| edit.navigation.thread_id == thread && edit.navigation.key == key)
            .ok_or_else(|| RuntimeError::NotFound("prepared message edit".into()))
    }

    pub fn release_harness_edit(&mut self, thread: &str, branch: &str, key: &str) -> Result<()> {
        self.harness_edit(thread, branch, key)?;
        self.db.execute("DELETE FROM commands WHERE id=?1", [edit_key(branch)])?;
        Ok(())
    }

    pub fn capture_navigation(
        &self,
        thread: &str,
        branch: &str,
        entry: &str,
    ) -> Result<NavigationRead> {
        let head = idle(&self.db, thread, branch)?;
        Ok(NavigationRead {
            thread: thread.into(),
            head,
            entry: entry.into(),
            reader: self.read_source(),
            content: self.content.clone(),
            check_tool_pairing: self.harness_binding(thread)?.is_none(),
            _publication: self.content.begin_publication(),
        })
    }
    pub fn latest_navigation_receipt(
        &self,
        thread: &str,
        branch: &str,
    ) -> Result<Option<NavigationReceipt>> {
        if self.branch_thread_id(branch)? != thread {
            return Err(RuntimeError::Conflict(
                "navigation branch belongs to another Thread".into(),
            ));
        }
        let value: Option<String> = self.db.query_row("SELECT data FROM events WHERE subject=?1 AND kind='branch.navigated' ORDER BY cursor DESC LIMIT 1", [branch], |row| row.get(0)).optional()?;
        value
            .map(|value| serde_json::from_str(&value).map_err(Into::into))
            .transpose()
    }
    pub fn navigation_receipt(
        &self,
        thread: &str,
        branch: &str,
        key: &str,
    ) -> Result<Option<NavigationReceipt>> {
        if self.branch_thread_id(branch)? != thread {
            return Err(RuntimeError::Conflict(
                "navigation branch belongs to another Thread".into(),
            ));
        }
        Ok(receipt(&self.db, branch, key)?.map(|(_, mut value)| {
            value.already_applied = true;
            value
        }))
    }
    pub fn prepare_navigation(&self, command: NavigationCommand) -> Result<NavigationPreparation> {
        self.prepare_navigation_inner(command, true)
    }

    pub fn prepare_harness_edit_navigation(&self, edit: &HarnessEdit) -> Result<NavigationPreparation> {
        self.prepare_navigation_inner(edit.navigation.clone(), false)
    }

    fn prepare_navigation_inner(&self, command: NavigationCommand, check_tool_pairing: bool) -> Result<NavigationPreparation> {
        if command.key.is_empty() {
            return Err(RuntimeError::Invalid("navigation key is required".into()));
        }
        if self.branch_thread_id(&command.branch_id)? != command.thread_id {
            return Err(RuntimeError::Conflict(
                "navigation branch belongs to another Thread".into(),
            ));
        }
        let previous = existing(&self.db, &command)?;
        if previous.is_none()
            && idle(&self.db, &command.thread_id, &command.branch_id)? != command.expected_head_id
        {
            return Err(RuntimeError::Conflict(
                "navigation expected head changed".into(),
            ));
        }
        Ok(NavigationPreparation {
            checkpoint: if previous.is_none() {
                self.capture_active_checkpoint(&command.branch_id)?
            } else {
                None
            },
            command,
            previous,
            epoch: self.epoch,
            reader: self.read_source(),
            content: self.content.clone(),
            check_tool_pairing,
            _publication: self.content.begin_publication(),
        })
    }
    pub fn commit_navigation(&mut self, prepared: PreparedNavigation) -> Result<NavigationReceipt> {
        self.commit_navigation_with_edit(prepared, None)
    }

    pub fn commit_harness_edit(&mut self, prepared: PreparedNavigation, edit: HarnessEdit,
        replacement: Option<HarnessEditReplacement>) -> Result<NavigationReceipt> {
        self.commit_navigation_with_edit(prepared, Some((edit, replacement)))
    }

    fn commit_navigation_with_edit(&mut self, prepared: PreparedNavigation, edit: Option<(HarnessEdit,
        Option<HarnessEditReplacement>)>) -> Result<NavigationReceipt> {
        let PreparedNavigation {
            command,
            epoch,
            checkpoint,
            previous,
            _publication,
        } = prepared;
        if epoch != self.epoch {
            return Err(RuntimeError::Conflict(
                "navigation preparation belongs to an old owner".into(),
            ));
        }
        if let Some(result) = existing(&self.db, &command)? {
            return Ok(result);
        }
        if previous.is_some() {
            return Err(RuntimeError::Conflict(
                "navigation receipt disappeared".into(),
            ));
        }
        let tx = self.db.transaction()?;
        if let Some((edit, replacement)) = edit {
            if edit.navigation != command || pending_edit(&tx, &command.branch_id)?
                .is_none_or(|pending| pending.navigation != command)
            {
                return Err(RuntimeError::Conflict("The prepared message edit changed".into()));
            }
            super::harness_threads::settle_message_edit(&tx, &command.thread_id, &edit.session, replacement)?;
            tx.execute("DELETE FROM commands WHERE id=?1", [edit_key(&command.branch_id)])?;
        } else {
            require_no_harness_edit(&tx, &command.branch_id)?;
            if super::harness_threads::binding(&tx, &command.thread_id)?.is_some() {
                return Err(RuntimeError::Conflict("Use Edit message to change an external Agent's history".into()));
            }
        }
        if idle(&tx, &command.thread_id, &command.branch_id)? != command.expected_head_id {
            return Err(RuntimeError::Conflict(
                "navigation expected head changed".into(),
            ));
        }
        if let Some((checkpoint, reference)) = checkpoint {
            context::publish_metadata(&tx, &checkpoint, &reference)?;
        } else {
            let has_context: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM active_contexts WHERE branch_id=?1)",
                [&command.branch_id],
                |r| r.get(0),
            )?;
            if has_context {
                return Err(RuntimeError::Conflict(
                    "navigation context changed during preparation".into(),
                ));
            }
        }
        let changed = tx.execute(
            "UPDATE branches SET head=?2 WHERE id=?1 AND head IS ?3 AND active_run IS NULL",
            params![
                command.branch_id,
                command.target_head_id,
                command.expected_head_id
            ],
        )?;
        if changed != 1 {
            return Err(RuntimeError::Conflict("navigation branch changed".into()));
        }
        if command.expected_head_id != command.target_head_id
            && super::harness_threads::binding(&tx, &command.thread_id)?.is_none() {
            branch_workspace::inherit_at(&tx, &command.branch_id, &command.branch_id, command.target_head_id.as_deref())?;
        }
        let result = NavigationReceipt {
            key: command.key.clone(),
            thread_id: command.thread_id.clone(),
            branch_id: command.branch_id.clone(),
            previous_head_id: command.expected_head_id.clone(),
            head_id: command.target_head_id.clone(),
            already_applied: false,
        };
        event(
            &tx,
            &command.branch_id,
            1,
            "branch.navigated",
            serde_json::to_value(&result)?,
        )?;
        super::bot_work_events::navigation(&tx, &result)?;
        tx.execute(
            "INSERT INTO commands(id,intent,receipt) VALUES(?1,?2,?3)",
            params![
                command_key(&command.branch_id, &command.key),
                encode(&crate::content::ContentStore::reference(
                    &intent(&command)?
                )?)?,
                encode(&result)?
            ],
        )?;
        tx.commit()?;
        Ok(result)
    }
}
impl HarnessEditRead {
    pub fn load(self) -> Result<(MessageEdit, HarnessEdit)> {
        let Self { input, session, reader } = self;
        let edit = reader.snapshot(|db| {
            let (target, before_turn_id) = harness_edit_entry(db, &input)?;
            // The reader walks only history links. A confirmed harness turn
            // supplies the cut without opening native model tool payloads.
            let visible: bool = db.query_row(
                "WITH RECURSIVE ancestry(id,parent) AS (
                     SELECT id,parent FROM history WHERE id=?1 AND thread_id=?3
                     UNION ALL
                     SELECT h.id,h.parent FROM ancestry a JOIN history h ON h.id=a.parent
                     WHERE a.id<>?2 AND h.thread_id=?3
                 ) SELECT EXISTS(SELECT 1 FROM ancestry WHERE id=?2)",
                params![input.expected_head_id, input.entry_id, input.thread_id],
                |row| row.get(0),
            )?;
            if !visible {
                return Err(RuntimeError::Conflict(
                    "The selected message is no longer on this conversation branch".into(),
                ));
            }
            let kept_turn_id = lineage_turn(db, target.as_deref())?;
            if kept_turn_id.as_deref() == Some(&before_turn_id) {
                return Err(RuntimeError::Conflict("Edit the first message of this Agent turn".into()));
            }
            let latest_turn_id = lineage_turn(db, input.expected_head_id.as_deref())?
                .ok_or_else(|| RuntimeError::Conflict("This conversation has no confirmed Agent turn".into()))?;
            Ok(HarnessEdit {
                entry_id: input.entry_id.clone(),
                navigation: NavigationCommand {
                    key: input.key.clone(),
                    thread_id: input.thread_id.clone(),
                    branch_id: input.branch_id.clone(),
                    expected_head_id: input.expected_head_id.clone(),
                    target_head_id: target,
                    undo_of: None,
                },
                session,
                before_turn_id,
                kept_turn_id,
                latest_turn_id,
            })
        })?;
        Ok((input, edit))
    }
}
impl NavigationRead {
    pub fn load(self) -> Result<NavigationSelection> {
        let db = self.reader.checkout()?;
        let mut removed = removed_entries(&db, &self.thread, self.head.clone(), Some(&self.entry))?;
        let selected: HistoryItem = record(&db, "history", &self.entry)?;
        if selected.thread_id != self.thread {
            return Err(RuntimeError::Conflict(
                "selected history owner differs".into(),
            ));
        }
        let before = selected.source == HistorySource::User;
        let target = if before {
            selected.parent.clone()
        } else {
            Some(selected.id.clone())
        };
        if before {
            removed.push(selected.id.clone());
        }
        if self.check_tool_pairing {
            validate_cut(&db, &self.content, &self.thread, target.as_deref())?;
        }
        let editor_entry = before
            .then(|| history_views::HistoryReference::try_from(selected))
            .transpose()?;
        self.reader.checkout()?;
        Ok(NavigationSelection {
            expected_head_id: self.head,
            target_head_id: target,
            removed_entry_ids: removed,
            editor_entry,
        })
    }
}
impl NavigationPreparation {
    pub fn load(self) -> Result<PreparedNavigation> {
        let Self {
            command,
            epoch,
            reader,
            content,
            checkpoint,
            previous,
            check_tool_pairing,
            _publication,
        } = self;
        if previous.is_some() {
            return Ok(PreparedNavigation {
                command,
                epoch,
                checkpoint: None,
                previous,
                _publication,
            });
        }
        let db = reader.checkout()?;
        content.save(&intent(&command)?)?;
        let removed = if let Some(undo) = &command.undo_of {
            let (_, original) = receipt(&db, &command.branch_id, undo)?
                .ok_or_else(|| RuntimeError::NotFound("original navigation receipt".into()))?;
            if original.head_id != command.expected_head_id
                || original.previous_head_id != command.target_head_id
            {
                return Err(RuntimeError::Conflict(
                    "undo no longer matches the original navigation".into(),
                ));
            }
            Vec::new()
        } else if check_tool_pairing || checkpoint.is_some() {
            removed_entries(
                &db,
                &command.thread_id,
                command.expected_head_id.clone(),
                command.target_head_id.as_deref(),
            )?
        } else {
            Vec::new()
        };
        if check_tool_pairing {
            validate_cut(&db, &content, &command.thread_id, command.target_head_id.as_deref())?;
        }
        let checkpoint = checkpoint
            .map(|read| -> Result<_> {
                let mut value = read.load()?;
                value.proposal.expected_revision = value.revision;
                value.revision += 1;
                value.id = format!(
                    "navigation-context:{}",
                    command_key(&command.branch_id, &command.key)
                );
                value.proposal.key = value.id.clone();
                if value
                    .proposal
                    .through_id
                    .as_ref()
                    .is_some_and(|id| removed.contains(id))
                {
                    value.proposal.through_id = None;
                    value.proposal.summary.clear();
                    value.retained = None;
                    value.resource_activations.clear();
                    if let Some(snapshot) = value.bot_memory_snapshot.take() {
                        if value.proposal.memory_checkpoint.as_deref()
                            == Some(snapshot.identity()?.as_str())
                        {
                            value.proposal.memory_checkpoint = None;
                        }
                    }
                }
                // A new context revision also fences already-prepared summarization candidates.
                let reference = value.save(&content)?;
                Ok((context::CheckpointMetadata::from(&value), reference))
            })
            .transpose()?;
        reader.checkout()?;
        Ok(PreparedNavigation {
            command,
            epoch,
            checkpoint,
            previous,
            _publication,
        })
    }
}
