//! Thread identity and history for sessions executed by a Host harness.
use super::*;
use crate::execution::{
    Content, ConversationItem, ExecutionError, ExecutionRecord, ExecutionReport,
    OpaqueProviderItem, Provenance, ToolCall, ToolCompletion, ToolResult,
};
use crate::output::{IncomingMedia, OutputBody, OutputPart, OutputSource, ResolvedMedia, StoredMedia};
use serde::Deserialize;
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessKind {
    Codex,
    Claude,
    Pi,
    Acp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessSession {
    pub namespace: String,
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessLaunch {
    pub command: String,
    pub args: Vec<String>,
    pub configuration_identity: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessBinding {
    pub configuration_id: String,
    pub profile_id: String,
    pub harness: HarnessKind,
    pub cwd: String,
    pub source: Option<launches::SourceSelection>,
    pub session: Option<HarnessSession>,
    pub capabilities: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub history_incomplete: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub legacy_media_checked: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub draft: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<super::dispatch::ExternalChildBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepared_launch: Option<HarnessLaunch>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessThreadImport {
    pub thread_id: String,
    pub branch_id: String,
    pub principal_id: Option<String>,
    pub title: String,
    pub binding: HarnessBinding,
    pub turns: Vec<HarnessImportedTurn>,
    pub organization: Option<organization::Placement>,
    #[serde(default)]
    pub rejoin_deleted: bool,
    #[serde(default)]
    pub complete_history: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessDraft {
    pub thread_id: String,
    pub branch_id: String,
    pub principal_id: Option<String>,
    pub title: String,
    pub binding: HarnessBinding,
    pub organization: Option<organization::Placement>,
    pub key: String,
}

pub(super) const VISIBLE: &str = "NOT EXISTS (
    SELECT 1 FROM thread_harness_bindings hb WHERE hb.thread_id=t.id
      AND json_extract(hb.body,'$.draft')=1
      AND NOT EXISTS(SELECT 1 FROM input_queue i WHERE i.branch_id=hb.branch_id)
      AND NOT EXISTS(SELECT 1 FROM branches b WHERE b.id=hb.branch_id AND b.head IS NOT NULL)
)";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessImportedTurn {
    pub native_id: String,
    pub state: RunState,
    pub configuration: Value,
    pub entries: Vec<HarnessEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum HarnessEntry {
    User {
        input: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
    },
    Assistant {
        item_id: String,
        text: String,
        phase: Option<HarnessReplyPhase>,
        #[serde(default)]
        media: Vec<IncomingMedia>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<super::attachments::Attachment>,
    },
    Reasoning {
        item_id: String,
        text: String,
    },
    Tool {
        name: String,
        call_id: String,
        arguments: Value,
        result: Value,
        outcome: Outcome,
        text: Option<String>,
        #[serde(default)]
        media: Vec<IncomingMedia>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<super::attachments::Attachment>,
    },
    Notice {
        text: String,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessReplyPhase {
    Commentary,
    FinalAnswer,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessAppend {
    pub run_id: String,
    pub epoch: u64,
    pub entries: Vec<HarnessEntry>,
    pub metrics: Option<HarnessTurnMetrics>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessRecoveryTarget {
    pub native_id: String,
    pub session: HarnessSession,
    pub epoch: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessTurnMetrics {
    started_at_ms: u64,
    elapsed_ms: u64,
    context_tokens: Option<u64>,
    complete_input_tokens: Option<u64>,
    usage: inference::InferenceUsage,
}

pub struct HarnessImportPreparation {
    import: HarnessThreadImport,
    content: crate::content::ContentStore,
    _publication: crate::content::ContentPublication,
}

pub struct PreparedHarnessImport {
    command: HarnessThreadImport,
    turns: Vec<PreparedTurn>,
    _publication: crate::content::ContentPublication,
}

pub struct HarnessAppendPreparation {
    command: HarnessAppend,
    content: crate::content::ContentStore,
    _publication: crate::content::ContentPublication,
}

pub struct PreparedHarnessAppend {
    command: HarnessAppend,
    entries: Vec<PreparedEntry>,
    observations: Vec<(String, usize)>,
    _publication: crate::content::ContentPublication,
}

struct PreparedTurn {
    id: String,
    native_id: String,
    state: RunState,
    configuration: Value,
    entries: Vec<PreparedEntry>,
}

struct PreparedEntry {
    id: String,
    source: HistorySource,
    body: Value,
    observed_image_item: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessThreadReceipt {
    pub thread_id: String,
    pub branch_id: String,
    pub head: Option<String>,
    pub created: bool,
}

pub struct HarnessRunRead {
    run: Run,
    binding: HarnessBinding,
    inputs: Vec<HistoryItem>,
    content: crate::content::ContentStore,
    _publication: crate::content::ContentPublication,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HarnessRunInput {
    pub run_id: String,
    pub thread_id: String,
    pub branch_id: String,
    pub epoch: u64,
    pub binding: HarnessBinding,
    pub configuration: Value,
    pub inputs: Vec<HistoryItem>,
}

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS thread_harness_bindings (
            thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
            branch_id TEXT NOT NULL UNIQUE REFERENCES branches(id),
            principal TEXT NOT NULL,
            namespace TEXT,
            session_id TEXT,
            body TEXT NOT NULL,
            UNIQUE(principal,namespace,session_id)
        );
        CREATE TABLE IF NOT EXISTS harness_run_sessions (
            run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL REFERENCES thread_harness_bindings(thread_id) ON DELETE CASCADE,
            native_id TEXT,
            dispatched_epoch INTEGER NOT NULL,
            metrics TEXT,
            UNIQUE(thread_id,native_id)
        );
        CREATE TABLE IF NOT EXISTS harness_run_observations (
            run_id TEXT NOT NULL REFERENCES harness_run_sessions(run_id) ON DELETE CASCADE,
            ordinal INTEGER NOT NULL,
            digest TEXT NOT NULL,
            PRIMARY KEY(run_id,ordinal)
        );",
    )?;
    Ok(())
}

impl Catalog {
    pub fn create_harness_draft(&mut self, mut draft: HarnessDraft) -> Result<HarnessThreadReceipt> {
        let intent = json!({"kind":"harness.draft","threadId":draft.thread_id,
            "configurationId":draft.binding.configuration_id,"cwd":draft.binding.cwd,
            "source":draft.binding.source,"title":draft.title,"organization":draft.organization});
        let key = format!("harness-draft:{}", draft.thread_id);
        let tx = self.db.transaction()?;
        let previous: Option<(String, String)> = tx.query_row(
            "SELECT intent,receipt FROM commands WHERE id=?1", [&key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        if let Some((saved_intent, receipt)) = previous {
            if serde_json::from_str::<Value>(&saved_intent)? != intent {
                return Err(RuntimeError::Conflict("The harness draft creation request changed".into()));
            }
            threads::require_available(&tx, &draft.thread_id)?;
            return Ok(serde_json::from_str(&receipt)?);
        }
        if draft.key.trim().is_empty() || draft.binding.session.is_some() {
            return Err(RuntimeError::Invalid("A harness draft needs a creation key and an unopened session".into()));
        }
        if let Some(source) = &draft.binding.source { source.validate()?; }
        identity::create_public(&tx, &draft.thread_id, &draft.branch_id, None,
            draft.principal_id.as_deref(), self.epoch, false)?;
        threads::name(&tx, &draft.thread_id, &draft.title)?;
        if let Some(placement) = &draft.organization {
            organization::admit(&tx, draft.principal_id.as_deref(),
                &organization::ConversationRef::Native { id: draft.thread_id.clone() },
                Some(placement), None, &key)?;
        }
        draft.binding.draft = true;
        insert_binding(&tx, &draft.thread_id, &draft.branch_id, draft.principal_id.as_deref(), &draft.binding)?;
        if let Some(source) = draft.binding.source {
            branch_workspace::write(&tx, &draft.branch_id, 1, None, &Some(source))?;
        }
        let receipt = HarnessThreadReceipt { thread_id: draft.thread_id, branch_id: draft.branch_id,
            head: None, created: true };
        tx.execute("INSERT INTO commands(id,intent,receipt) VALUES(?1,?2,?3)",
            params![key, encode(&intent)?, encode(&receipt)?])?;
        tx.commit()?;
        Ok(receipt)
    }

    pub fn read_harness_draft(&self, thread_id: &str, principal: Option<&str>) -> Result<Value> {
        read_draft(&self.db, thread_id, principal)
    }

    pub fn bind_harness_draft(&mut self, thread_id: &str, principal: Option<&str>,
        session: HarnessSession, capabilities: Value, cwd: String) -> Result<()> {
        let tx = self.db.transaction()?;
        read_draft(&tx, thread_id, principal)?;
        let mut binding = binding(&tx, thread_id)?.ok_or_else(|| RuntimeError::NotFound("Harness draft".into()))?;
        write_session(&tx, thread_id, &mut binding, session, capabilities, cwd)?;
        tx.commit()?;
        Ok(())
    }

    pub fn discard_harness_draft(&mut self, thread_id: &str, principal: Option<&str>) -> Result<()> {
        let tx = self.db.transaction()?;
        read_draft(&tx, thread_id, principal)?;
        threads::delete_tree_in(&tx, &self.message_time, thread_id, sql_number(threads::now_ms()?)?)?;
        tx.commit()?;
        Ok(())
    }

    pub fn harness_binding(&self, thread_id: &str) -> Result<Option<HarnessBinding>> {
        binding(&self.db, thread_id)
    }

    pub fn can_release_harness_workspace(&self, thread_id: &str) -> Result<bool> {
        let (ready, _) = self.deleted_thread_retirement_candidates()?;
        let ready = self.source_retirement_threads(&ready.into_iter().map(|(thread, _)| thread).collect::<Vec<_>>())?;
        if !ready.contains(thread_id) { return Ok(false); }
        let Some(binding) = binding(&self.db, thread_id)? else { return Ok(false); };
        let Some(workspace) = binding.private_workspace_id else { return Ok(false); };
        let mut query = self.db.prepare("SELECT thread_id FROM thread_harness_bindings
            WHERE thread_id!=?1 AND (json_extract(body,'$.source.workspace_id')=?2
               OR (json_extract(body,'$.cwd')=?3 AND coalesce(json_extract(body,'$.source.resource_owner.kind'),'local')='local' AND ?4))")?;
        for owner in query.query_map(params![thread_id,workspace,binding.cwd,binding.source.as_ref().is_none_or(|s|s.resource_owner.is_local())],
            |row| row.get::<_,String>(0))? {
            if !ready.contains(&owner?) { return Ok(false); }
        }
        Ok(true)
    }

    pub fn finish_harness_retirement(&mut self, thread_id: &str, workspace_released: bool) -> Result<()> {
        let tx = self.db.transaction()?;
        let deleted: bool = tx.query_row(
            "SELECT deleted_at_ms IS NOT NULL FROM threads WHERE id=?1", [thread_id], |row| row.get(0),
        )?;
        if !deleted {
            return Err(RuntimeError::Conflict("Only deleted Threads release harness resources".into()));
        }
        if let Some(mut binding) = binding(&tx, thread_id)? {
            if binding.transport.as_ref().is_some_and(|transport| transport["state"] != "closed") {
                return Err(RuntimeError::Conflict("Original harness transport has not stopped".into()));
            }
            binding.transport = None;
            if workspace_released { binding.private_workspace_id = None; }
            binding.material_owner = None;
            tx.execute("UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
                params![thread_id,encode(&binding)?])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn claim_harness_terminal(&mut self, thread_id: &str, session_id: &str) -> Result<bool> {
        let tx = self.db.transaction()?;
        threads::require_available(&tx, thread_id)?;
        let mut binding = binding(&tx, thread_id)?
            .ok_or_else(|| RuntimeError::NotFound("Harness Thread".into()))?;
        let branch_id: String = tx.query_row("SELECT branch_id FROM thread_harness_bindings WHERE thread_id=?1",
            [thread_id], |row| row.get(0))?;
        super::navigation::require_no_harness_edit(&tx, &branch_id)?;
        if binding.terminal_session_id.as_deref() == Some(session_id) {
            return Ok(false);
        }
        let running: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM branches b WHERE b.thread_id=?1
             AND (b.active_run IS NOT NULL OR EXISTS(SELECT 1 FROM input_queue i
                WHERE i.branch_id=b.id AND i.state='queued' AND i.activation='activating')))",
            [thread_id],
            |row| row.get(0),
        )?;
        if running || binding.terminal_session_id.is_some() || binding.session.is_none() {
            return Err(RuntimeError::Conflict("The harness session is busy".into()));
        }
        binding.terminal_session_id = Some(session_id.into());
        tx.execute(
            "UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
            params![thread_id, encode(&binding)?],
        )?;
        event(&tx, thread_id, 0, "harness.terminal_claimed", Value::Null)?;
        tx.commit()?;
        Ok(true)
    }

    pub fn release_harness_terminal(&mut self, thread_id: &str, session_id: &str) -> Result<()> {
        let tx = self.db.transaction()?;
        let mut binding = binding(&tx, thread_id)?
            .ok_or_else(|| RuntimeError::NotFound("Harness Thread".into()))?;
        if binding.terminal_session_id.as_deref() != Some(session_id) {
            return Ok(());
        }
        binding.terminal_session_id = None;
        tx.execute(
            "UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
            params![thread_id, encode(&binding)?],
        )?;
        event(&tx, thread_id, 0, "harness.terminal_released", Value::Null)?;
        tx.commit()?;
        Ok(())
    }

    pub fn prepare_harness_transport(&mut self, thread_id: &str) -> Result<Value> {
        let mut binding = self
            .harness_binding(thread_id)?
            .ok_or_else(|| RuntimeError::NotFound("Harness Thread".into()))?;
        let source = binding
            .source
            .as_ref()
            .filter(|source| source.resource_owner.host_id().is_some())
            .ok_or_else(|| {
                RuntimeError::Invalid("The harness Thread has no managed source".into())
            })?;
        if let Some(receipt) = binding
            .transport
            .as_ref()
            .filter(|receipt| receipt["state"] != "closed")
        {
            if receipt["source"] != serde_json::to_value(source)? {
                return Err(RuntimeError::Conflict(
                    "Harness transport source changed".into(),
                ));
            }
            return Ok(receipt.clone());
        }
        let id = format!("external-process:{}", Uuid::new_v4());
        let receipt = json!({"id":id,"processId":id,"conversationId":thread_id,"source":source,
            "configurationId":binding.configuration_id,"harness":binding.harness,"state":"pending"});
        binding.transport = Some(receipt.clone());
        self.db.execute(
            "UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
            params![thread_id, encode(&binding)?],
        )?;
        Ok(receipt)
    }

    pub fn settle_harness_transport(
        &mut self,
        thread_id: &str,
        transport_id: &str,
        owner: Option<(&str, &str, &str)>,
    ) -> Result<()> {
        let mut binding = self
            .harness_binding(thread_id)?
            .ok_or_else(|| RuntimeError::NotFound("Harness Thread".into()))?;
        let receipt = binding
            .transport
            .as_mut()
            .filter(|receipt| receipt["id"] == transport_id)
            .ok_or_else(|| RuntimeError::Conflict("Harness transport generation changed".into()))?;
        if let Some((authority, epoch, configuration)) = owner {
            if receipt["state"] == "closed"
                || (receipt["state"] == "bound"
                    && (receipt["authorityId"] != authority
                        || receipt["resourceEpoch"] != epoch
                        || receipt["configurationIdentity"] != configuration))
            {
                return Err(RuntimeError::Conflict(
                    "Harness transport identity changed".into(),
                ));
            }
            receipt["authorityId"] = json!(authority);
            receipt["resourceEpoch"] = json!(epoch);
            receipt["configurationIdentity"] = json!(configuration);
            receipt["state"] = json!("bound");
        } else {
            receipt["state"] = json!("closed");
        }
        self.db.execute(
            "UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
            params![thread_id, encode(&binding)?],
        )?;
        Ok(())
    }

    pub fn harness_run_can_prepare(&self, run: &Run) -> Result<bool> {
        if !super::policy_control::run_startable(&self.db, run)? {
            return Ok(false);
        }
        Ok(!self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM harness_run_sessions WHERE run_id=?1)",
            [&run.id],
            |row| row.get::<_, bool>(0),
        )?)
    }

    pub fn pending_harness_launches(&self) -> Result<Vec<String>> {
        let mut query = self.db.prepare(
            "SELECT r.body FROM thread_harness_bindings h
             JOIN branches b ON b.thread_id=h.thread_id
             JOIN runs r ON r.id=b.active_run
             WHERE NOT EXISTS(SELECT 1 FROM harness_run_sessions s WHERE s.run_id=r.id)",
        )?;
        let mut rows = query.query([])?;
        let mut runs = Vec::new();
        while let Some(row) = rows.next()? {
            let run: Run = serde_json::from_str(&row.get::<_, String>(0)?)?;
            if super::policy_control::run_startable(&self.db, &run)? {
                runs.push(run.id);
            }
        }
        Ok(runs)
    }

    pub fn prepare_harness_import(&self, import: HarnessThreadImport) -> HarnessImportPreparation {
        HarnessImportPreparation {
            import,
            content: self.content.clone(),
            _publication: self.content.begin_read(),
        }
    }

    pub fn import_harness_thread(
        &mut self,
        prepared: PreparedHarnessImport,
    ) -> Result<HarnessThreadReceipt> {
        let spec = &prepared.command;
        let tx = self.db.transaction()?;
        if let Some(session) = &spec.binding.session {
            let original = tx
                .query_row(
                    "SELECT binding.thread_id,binding.branch_id,b.head,t.deleted_at_ms,b.active_run
                 FROM thread_harness_bindings binding JOIN branches b ON b.id=binding.branch_id
                 JOIN threads t ON t.id=binding.thread_id
                 WHERE binding.principal=?1 AND binding.namespace=?2 AND binding.session_id=?3",
                    params![
                        spec.principal_id.as_deref().unwrap_or(""),
                        session.namespace,
                        session.session_id
                    ],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, Option<String>>(2)?,
                            row.get::<_, Option<i64>>(3)?,
                            row.get::<_, Option<String>>(4)?,
                        ))
                    },
                )
                .optional()?;
            if let Some((thread_id, branch_id, mut head, deleted, active)) = original {
                if deleted.is_some() && !spec.rejoin_deleted {
                    return Err(RuntimeError::Conflict(
                        "The original harness session was removed from Varin".into(),
                    ));
                }
                if deleted.is_some() {
                    tx.execute("UPDATE thread_harness_bindings SET namespace=NULL,session_id=NULL WHERE thread_id=?1", [&thread_id])?;
                } else {
                    if active.is_none() && (!prepared.turns.is_empty() || spec.complete_history) {
                        super::navigation::require_no_harness_edit(&tx, &branch_id)?;
                        let mut history_binding =
                            binding(&tx, &thread_id)?.expect("looked up harness Thread binding");
                        let last = history_anchor(&tx, &thread_id, head.as_deref())?;
                        let mut turns = prepared.turns;
                        if spec.complete_history && legacy_media_pending(&tx, &thread_id, &history_binding)? {
                            restore_imported_images(&tx, &self.content, &thread_id, &branch_id, &turns)?;
                            history_binding.legacy_media_checked = true;
                            tx.execute("UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
                                params![thread_id, encode(&history_binding)?])?;
                        }
                        if history_binding.history_incomplete {
                            let first: Option<String> = tx
                                .query_row(
                                    "SELECT native_id FROM harness_run_sessions WHERE thread_id=?1
                             AND native_id IS NOT NULL ORDER BY rowid LIMIT 1",
                                    [&thread_id],
                                    |row| row.get(0),
                                )
                                .optional()?;
                            if let Some(index) = first.as_ref().and_then(|first| {
                                turns.iter().position(|turn| &turn.native_id == first)
                            }) {
                                let older = turns.drain(..index).collect::<Vec<_>>();
                                if !older.is_empty() {
                                    let original: String = tx.query_row(
                                    "SELECT id FROM history WHERE thread_id=?1 AND parent IS NULL",
                                    [&thread_id], |row| row.get(0),
                                )?;
                                    let prefix = import_turns(
                                        &tx,
                                        &thread_id,
                                        &branch_id,
                                        spec.principal_id.as_deref(),
                                        self.epoch,
                                        None,
                                        older,
                                    )?;
                                    let mut root: HistoryItem = record(&tx, "history", &original)?;
                                    root.parent = prefix;
                                    tx.execute(
                                        "UPDATE history SET parent=?2,body=?3 WHERE id=?1",
                                        params![original, root.parent, encode(&root)?],
                                    )?;
                                    tx.execute(
                                        "UPDATE branches SET head=?2 WHERE id=?1",
                                        params![branch_id, head],
                                    )?;
                                }
                                history_binding.history_incomplete = false;
                                tx.execute(
                                    "UPDATE thread_harness_bindings SET body=?2 WHERE thread_id=?1",
                                    params![thread_id, encode(&history_binding)?],
                                )?;
                            }
                        }
                        let suffix = match last {
                            None => Some(0),
                            Some(Some(last)) => turns
                                .iter()
                                .position(|turn| turn.native_id == last)
                                .map(|i| i + 1),
                            // A dispatched Run whose native receipt is unknown may be present
                            // in this history. The append is safe only once it is identified.
                            Some(None) => None,
                        };
                        if let Some(start) = suffix {
                            head = import_turns(
                                &tx,
                                &thread_id,
                                &branch_id,
                                spec.principal_id.as_deref(),
                                self.epoch,
                                head,
                                turns.into_iter().skip(start),
                            )?;
                        }
                    }
                    tx.commit()?;
                    return Ok(HarnessThreadReceipt {
                        thread_id,
                        branch_id,
                        head,
                        created: false,
                    });
                }
            }
        }
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1)",
            [&spec.thread_id],
            |row| row.get(0),
        )?;
        if exists {
            return Err(RuntimeError::Conflict(
                "The Thread identity is already in use".into(),
            ));
        }
        identity::create_public(
            &tx,
            &spec.thread_id,
            &spec.branch_id,
            None,
            spec.principal_id.as_deref(),
            self.epoch,
            false,
        )?;
        threads::name(&tx, &spec.thread_id, &spec.title)?;
        if let Some(placement) = &spec.organization {
            organization::admit(&tx, spec.principal_id.as_deref(),
                &organization::ConversationRef::Native { id: spec.thread_id.clone() }, Some(placement), None,
                &format!("harness-import:{}", spec.thread_id))?;
        }
        tx.execute(
            "INSERT INTO thread_harness_bindings(thread_id,branch_id,principal,namespace,session_id,body) VALUES (?1,?2,?3,?4,?5,?6)",
            params![spec.thread_id, spec.branch_id, spec.principal_id.as_deref().unwrap_or(""),
                spec.binding.session.as_ref().map(|session| &session.namespace),
                spec.binding.session.as_ref().map(|session| &session.session_id), encode(&spec.binding)?],
        )?;
        let head = import_turns(
            &tx,
            &spec.thread_id,
            &spec.branch_id,
            spec.principal_id.as_deref(),
            self.epoch,
            None,
            prepared.turns,
        )?;
        if let Some(source) = &spec.binding.source {
            branch_workspace::write(
                &tx,
                &spec.branch_id,
                1,
                head.as_deref(),
                &Some(source.clone()),
            )?;
        }
        tx.commit()?;
        Ok(HarnessThreadReceipt {
            thread_id: spec.thread_id.clone(),
            branch_id: spec.branch_id.clone(),
            head,
            created: true,
        })
    }

    pub fn harness_refresh_anchor(&self, thread_id: &str) -> Result<Value> {
        let Some(binding) = self.harness_binding(thread_id)? else {
            return Ok(Value::Null);
        };
        let (branch_id, head, active): (String, Option<String>, Option<String>) = self.db.query_row(
            "SELECT id,head,active_run FROM branches WHERE thread_id=?1",
            [thread_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        if active.is_some() || binding.terminal_session_id.is_some() || super::navigation::harness_edit_pending(&self.db, &branch_id)? {
            return Ok(Value::Null);
        }
        let anchor = if binding.history_incomplete {
            None
        } else {
            history_anchor(&self.db, thread_id, head.as_deref())?.flatten()
        };
        if legacy_media_pending(&self.db, thread_id, &binding)? {
            Ok(json!({"anchor":anchor,"restoreImages":true}))
        } else {
            Ok(json!({"anchor":anchor}))
        }
    }

    pub fn harness_session_threads(
        &self,
        namespace: &str,
        session_ids: &[String],
        principal: Option<&str>,
    ) -> Result<Value> {
        let mut query = self.db.prepare(
            &format!("SELECT h.thread_id,t.deleted_at_ms
             FROM thread_harness_bindings h JOIN threads t ON t.id=h.thread_id
             WHERE h.principal=?1 AND h.namespace=?2 AND h.session_id=?3 AND {}", VISIBLE),
        )?;
        let mut results = serde_json::Map::new();
        for session in session_ids {
            let row = query
                .query_row(
                    params![principal.unwrap_or(""), namespace, session],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?)),
                )
                .optional()?;
            if let Some((id, deleted)) = row {
                results.insert(
                    session.clone(),
                    if deleted.is_some() {
                        json!({"previouslyDeleted":true})
                    } else {
                        json!({"conversationId":id})
                    },
                );
            }
        }
        Ok(Value::Object(results))
    }

    pub fn prepare_harness_append(&self, command: HarnessAppend) -> HarnessAppendPreparation {
        HarnessAppendPreparation {
            command,
            content: self.content.clone(),
            _publication: self.content.begin_read(),
        }
    }

    pub fn capture_harness_run(
        &mut self,
        run_id: &str,
        epoch: u64,
    ) -> Result<Option<HarnessRunRead>> {
        let mut run = self.run(run_id)?;
        fence(&run, epoch)?;
        let binding = self
            .harness_binding(&run.thread_id)?
            .ok_or_else(|| RuntimeError::NotFound("Harness Thread binding".into()))?;
        if binding.terminal_session_id.is_some() {
            return Err(RuntimeError::Conflict(
                "Exit the original Agent terminal before sending".into(),
            ));
        }
        if run.cancel_requested {
            return Ok(None);
        }
        let dispatched: bool = self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM harness_run_sessions WHERE run_id=?1)",
            [run_id],
            |row| row.get(0),
        )?;
        if dispatched {
            return Err(RuntimeError::Conflict("Review the original harness session before continuing a Run with an unknown result".into()));
        }
        if run.state == RunState::Waiting {
            run = self.transition_run(run_id, epoch, run.revision, RunState::Runnable)?;
        }
        let (head, active): (Option<String>, Option<String>) = self.db.query_row(
            "SELECT head,active_run FROM branches WHERE id=?1",
            [&run.branch_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if run.state != RunState::Runnable || active.as_deref() != Some(run_id) {
            return Err(RuntimeError::Conflict(
                "The harness Run is no longer ready to execute".into(),
            ));
        }
        let head = head
            .ok_or_else(|| RuntimeError::Invalid("A harness Run needs an admitted input".into()))?;
        let mut next = Some(head.clone());
        let mut inputs = Vec::new();
        while let Some(id) = next {
            let item: HistoryItem = record(&self.db, "history", &id)?;
            if item.run_id != run_id {
                break;
            }
            next = item.parent.clone();
            inputs.push(item);
        }
        inputs.reverse();
        Ok(Some(HarnessRunRead {
            run,
            binding,
            inputs,
            content: self.content.clone(),
            _publication: self.content.begin_read(),
        }))
    }

    /// The original Host calls this immediately before sending input to the native session.
    pub fn dispatch_harness_run(&mut self, run_id: &str, epoch: u64) -> Result<()> {
        let tx = self.db.transaction()?;
        let run: Run = record(&tx, "runs", run_id)?;
        fence(&run, epoch)?;
        if run.cancel_requested {
            return Err(RuntimeError::DispatchCancelled);
        }
        if binding(&tx, &run.thread_id)?.is_none() || run.state != RunState::Runnable {
            return Err(RuntimeError::Conflict(
                "The harness Run is not awaiting dispatch".into(),
            ));
        }
        branch_owner(&tx, &run)?;
        tx.execute(
            "INSERT INTO harness_run_sessions(run_id,thread_id,dispatched_epoch) VALUES(?1,?2,?3)",
            params![run.id, run.thread_id, sql_number(epoch)?],
        )?;
        transition_run_in(
            &tx,
            &self.message_time,
            run_id,
            epoch,
            run.revision,
            RunState::Generating,
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn bind_harness_session(
        &mut self,
        run_id: &str,
        epoch: u64,
        session: HarnessSession,
        capabilities: Value,
        cwd: String,
    ) -> Result<()> {
        let tx = self.db.transaction()?;
        let run: Run = record(&tx, "runs", run_id)?;
        fence(&run, epoch)?;
        branch_owner(&tx, &run)?;
        if run.cancel_requested {
            return Err(RuntimeError::DispatchCancelled);
        }
        let mut binding = binding(&tx, &run.thread_id)?
            .ok_or_else(|| RuntimeError::NotFound("Harness Thread binding".into()))?;
        write_session(&tx, &run.thread_id, &mut binding, session, capabilities, cwd)?;
        event(
            &tx,
            &run.id,
            run.revision,
            "harness.session_bound",
            Value::Null,
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn bind_harness_turn(&mut self, run_id: &str, epoch: u64, native_id: &str) -> Result<()> {
        let run = self.run(run_id)?;
        fence(&run, epoch)?;
        branch_owner(&self.db, &run)?;
        if native_id.is_empty() || self.db.execute(
            "UPDATE harness_run_sessions SET native_id=?2 WHERE run_id=?1 AND dispatched_epoch=?3 AND (native_id IS NULL OR native_id=?2)",
            params![run_id, native_id, sql_number(epoch)?],
        )? != 1 {
            return Err(RuntimeError::Conflict("The native turn identity does not match the dispatched Run".into()));
        }
        Ok(())
    }

    pub fn finish_harness_run(
        &mut self,
        run_id: &str,
        epoch: u64,
        error: Option<ExecutionError>,
    ) -> Result<ExecutionReport> {
        let run = self.run(run_id)?;
        fence(&run, epoch)?;
        branch_owner(&self.db, &run)?;
        let state = if run.cancel_requested {
            RunState::Cancelled
        } else if error.is_some() {
            RunState::Failed
        } else {
            RunState::Completed
        };
        let failure = error.filter(|_| state == RunState::Failed);
        if let Some(failure) = &failure {
            self.commit_execution(
                run_id,
                epoch,
                &ExecutionRecord::ExecutionFailed {
                    failure: failure.clone(),
                },
            )?;
        } else {
            self.transition_run(run_id, epoch, run.revision, state)?;
        }
        Ok(ExecutionReport {
            state,
            history: Vec::new(),
            policy_state: Value::Null,
            model_steps: 0,
            waiting_on: None,
            failure,
        })
    }

    pub fn append_harness_history(&mut self, prepared: PreparedHarnessAppend) -> Result<String> {
        let tx = self.db.transaction()?;
        let run: Run = record(&tx, "runs", &prepared.command.run_id)?;
        fence(&run, prepared.command.epoch)?;
        let (head, active): (Option<String>, Option<String>) = tx.query_row(
            "SELECT b.head,b.active_run FROM branches b JOIN thread_harness_bindings h ON h.branch_id=b.id WHERE b.id=?1",
            [&run.branch_id], |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if active.as_deref() != Some(&run.id) || head.is_none() {
            return Err(RuntimeError::Conflict(
                "Harness Run lost its history or branch".into(),
            ));
        }
        let dispatched: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM harness_run_sessions WHERE run_id=?1 AND dispatched_epoch=?2)",
            params![run.id, sql_number(run.epoch)?], |row| row.get(0),
        )?;
        if !dispatched || run.state.terminal() {
            return Err(RuntimeError::Conflict(
                "Harness observations require the original in-flight Run".into(),
            ));
        }
        if let Some(metrics) = &prepared.command.metrics {
            tx.execute(
                "UPDATE harness_run_sessions SET metrics=?2 WHERE run_id=?1",
                params![run.id, encode(metrics)?],
            )?;
            if let Some(binding) = binding(&tx, &run.thread_id)? {
                usage_ledger::record_harness_usage(&tx, &run, metrics.started_at_ms.saturating_add(metrics.elapsed_ms),
                    json!(binding.harness), json!({"scope":"turn","input": metrics.usage.input_tokens, "output": metrics.usage.output_tokens,
                        "inputIncludesCache":metrics.usage.input_tokens.zip(metrics.complete_input_tokens).map(|(input,total)| input==total),
                        "cachedInput": metrics.usage.cached_input_tokens, "cacheCreated": metrics.usage.cache_write_tokens}))?;
            }
        }
        save_observations(&tx, &run.id, &prepared.observations)?;
        let next =
            append(&tx, &run, head, prepared.entries)?.expect("append starts at an existing input");
        tx.commit()?;
        Ok(next)
    }

    pub fn harness_recovery_target(&self, run_id: &str) -> Result<Option<HarnessRecoveryTarget>> {
        let run = self.run(run_id)?;
        recovery_target(&self.db, &run)
    }

    pub(super) fn harness_review_required(&self, run: &Run) -> Result<bool> {
        if !recovery_wait(&self.db, run)? {
            return Ok(false);
        }
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM harness_run_sessions WHERE run_id=?1)",
            [&run.id],
            |row| row.get(0),
        )?)
    }

    pub fn reconcile_harness_run(
        &mut self,
        prepared: PreparedHarnessAppend,
        target: HarnessRecoveryTarget,
        state: RunState,
    ) -> Result<bool> {
        if !state.terminal() {
            return Ok(false);
        }
        let tx = self.db.transaction()?;
        let run: Run = record(&tx, "runs", &prepared.command.run_id)?;
        let Some(current) = recovery_target(&tx, &run)? else {
            return Ok(false);
        };
        if current.epoch != target.epoch
            || current.epoch != prepared.command.epoch
            || current.native_id != target.native_id
            || current.session != target.session
        {
            return Ok(false);
        }
        let saved = tx
            .prepare(
                "SELECT digest FROM harness_run_observations WHERE run_id=?1 ORDER BY ordinal",
            )?
            .query_map([&run.id], |row| row.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if saved.is_empty() {
            // A previous build or a migrated Run may already have saved history
            // without observation receipts. Its suffix cannot be inferred.
            let has_output: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM history WHERE run_id=?1 AND json_extract(body,'$.source')<>'user')",
                [&run.id], |row| row.get(0),
            )?;
            if has_output {
                return Ok(false);
            }
        }
        if saved.len() > prepared.observations.len()
            || !saved
                .iter()
                .zip(&prepared.observations)
                .all(|(digest, (current, _))| digest == current)
        {
            return Ok(false);
        }
        let offset = saved
            .iter()
            .zip(&prepared.observations)
            .map(|(_, (_, count))| *count)
            .sum::<usize>();
        let head = tx.query_row(
            "SELECT head FROM branches WHERE id=?1",
            [&run.branch_id],
            |row| row.get(0),
        )?;
        append(
            &tx,
            &run,
            head,
            prepared.entries.into_iter().skip(offset).collect(),
        )?;
        save_observations(&tx, &run.id, &prepared.observations[saved.len()..])?;
        let next = if run.cancel_requested {
            RunState::Cancelled
        } else {
            state
        };
        let ready = if next == RunState::Completed {
            transition_run_in(
                &tx,
                &self.message_time,
                &run.id,
                run.epoch,
                run.revision,
                RunState::Runnable,
            )?
        } else {
            run
        };
        transition_run_in(
            &tx,
            &self.message_time,
            &ready.id,
            ready.epoch,
            ready.revision,
            next,
        )?;
        tx.commit()?;
        Ok(true)
    }
}

fn save_observations(
    db: &Connection,
    run_id: &str,
    observations: &[(String, usize)],
) -> Result<()> {
    if observations.is_empty() {
        return Ok(());
    }
    let first: i64 = db.query_row(
        "SELECT coalesce(max(ordinal)+1,0) FROM harness_run_observations WHERE run_id=?1",
        [run_id],
        |row| row.get(0),
    )?;
    let mut insert =
        db.prepare("INSERT INTO harness_run_observations(run_id,ordinal,digest) VALUES(?1,?2,?3)")?;
    for (offset, (digest, _)) in observations.iter().enumerate() {
        insert.execute(params![run_id, first + offset as i64, digest])?;
    }
    Ok(())
}

pub(super) fn history_lineage_anchor(db: &Connection, head: Option<&str>) -> Result<Option<Option<String>>> {
    Ok(db
        .query_row(
            "WITH RECURSIVE lineage(parent,observed,native_id) AS (
            SELECT h.parent,s.run_id,s.native_id FROM history h
            LEFT JOIN harness_run_sessions s ON s.run_id=h.run_id WHERE h.id=?1
            UNION ALL
            SELECT h.parent,s.run_id,s.native_id FROM lineage l
            JOIN history h ON h.id=l.parent LEFT JOIN harness_run_sessions s ON s.run_id=h.run_id
            WHERE l.observed IS NULL
         )
         SELECT native_id FROM lineage WHERE observed IS NOT NULL LIMIT 1",
            [head],
            |row| row.get(0),
        )
        .optional()?)
}

fn history_anchor(
    db: &Connection,
    thread_id: &str,
    head: Option<&str>,
) -> Result<Option<Option<String>>> {
    if head.is_none() {
        return Ok(None);
    }
    let anchor = history_lineage_anchor(db, head)?;
    if anchor.is_some() {
        return Ok(anchor);
    }
    db.query_row(
        "SELECT native_id FROM harness_run_sessions WHERE thread_id=?1 ORDER BY rowid DESC LIMIT 1",
        [thread_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(Into::into)
}

fn legacy_media_pending(db: &Connection, thread_id: &str, binding: &HarnessBinding) -> Result<bool> {
    if binding.legacy_media_checked || binding.material_owner.is_none() {
        return Ok(false);
    }
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM harness_run_sessions WHERE thread_id=?1 AND run_id GLOB 'external-history:*')",
        [thread_id], |row| row.get(0),
    )?)
}

/// Legacy imports used the original harness item ID as the suffix of the history ID.
/// Restore only the observed message in that exact Run, keeping its position and references.
fn restore_imported_images(
    tx: &Transaction<'_>, store: &crate::content::ContentStore, thread_id: &str, branch_id: &str,
    turns: &[PreparedTurn],
) -> Result<()> {
    let mut read = tx.prepare(
        "SELECT h.body FROM harness_run_sessions s JOIN history h ON h.run_id=s.run_id
         WHERE s.thread_id=?1 AND s.native_id=?2 AND s.run_id GLOB 'external-history:*'
           AND h.id=s.run_id || ':' || ?3",
    )?;
    let mut restored = Vec::new();
    for turn in turns {
        for entry in &turn.entries {
            let Some(observed_id) = &entry.observed_image_item else { continue; };
            let raw: Option<String> = read.query_row(params![thread_id, turn.native_id, observed_id], |row| row.get(0)).optional()?;
            let Some(raw) = raw else { continue; };
            let mut history: HistoryItem = serde_json::from_str(&raw)?;
            if history.source != HistorySource::User { continue; }
            let (mut previous, _) = store.load_stored_history_payload(&history.content, &|| false)?;
            if previous["attachments"].as_array().is_some_and(|media| !media.is_empty()) { continue; }
            let (mut observed, _) = store.load_stored_history_payload(&entry.body, &|| false)?;
            let mut media: Vec<StoredMedia> = serde_json::from_value(observed["attachments"].take())?;
            for image in &mut media {
                image.source = OutputSource::Conversation {
                    provenance: Provenance::UserInstruction { input_id: history.id.clone() },
                };
            }
            previous["text"] = observed["text"].take();
            previous["attachments"] = serde_json::to_value(media)?;
            history.content = store.save_stored_user_history(&previous)?;
            tx.execute("UPDATE history SET body=?2 WHERE id=?1", params![history.id, encode(&history)?])?;
            restored.push(history.id);
        }
    }
    if !restored.is_empty() {
        event(tx, branch_id, 0, "history.replaced", json!({"ids":restored}))?;
    }
    Ok(())
}

fn recovery_wait(db: &Connection, run: &Run) -> Result<bool> {
    let Some(wait_id) = run
        .waiting_on
        .as_ref()
        .filter(|_| run.state == RunState::Waiting)
    else {
        return Ok(false);
    };
    let wait: Wait = record(db, "waits", wait_id)?;
    Ok(wait.run_id == run.id
        && !wait.cancelled
        && matches!(
            wait.kind.as_str(),
            "recovery.reconciled" | "execution.reconciled"
        ))
}
fn recovery_target(db: &Connection, run: &Run) -> Result<Option<HarnessRecoveryTarget>> {
    if !recovery_wait(db, run)? {
        return Ok(None);
    }
    branch_owner(db, run)?;
    let native_id: Option<String> = db
        .query_row(
            "SELECT native_id FROM harness_run_sessions WHERE run_id=?1",
            [&run.id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let session = binding(db, &run.thread_id)?.and_then(|binding| binding.session);
    Ok(native_id
        .zip(session)
        .map(|(native_id, session)| HarnessRecoveryTarget {
            native_id,
            session,
            epoch: run.epoch,
        }))
}

fn import_turns(
    tx: &Transaction<'_>,
    thread_id: &str,
    branch_id: &str,
    principal: Option<&str>,
    epoch: u64,
    mut head: Option<String>,
    turns: impl IntoIterator<Item = PreparedTurn>,
) -> Result<Option<String>> {
    for turn in turns {
        let run = Run {
            id: turn.id,
            principal_id: principal.map(str::to_owned),
            thread_id: thread_id.to_owned(),
            branch_id: branch_id.to_owned(),
            epoch,
            state: turn.state,
            revision: 1,
            configuration: turn.configuration,
            waiting_on: None,
            cancel_requested: false,
        };
        tx.execute(
            "INSERT INTO runs(id,branch_id,body) VALUES(?1,?2,?3)",
            params![run.id, run.branch_id, encode(&run)?],
        )?;
        tx.execute(
            "INSERT INTO harness_run_sessions(run_id,thread_id,native_id,dispatched_epoch) VALUES(?1,?2,?3,?4)",
            params![run.id, run.thread_id, turn.native_id, sql_number(run.epoch)?],
        )?;
        model_references::admit_native(tx, &run)?;
        head = append(tx, &run, head, turn.entries)?;
    }
    Ok(head)
}

fn branch_owner(db: &Connection, run: &Run) -> Result<()> {
    let active: Option<String> = db.query_row(
        "SELECT active_run FROM branches WHERE id=?1",
        [&run.branch_id],
        |row| row.get(0),
    )?;
    if active.as_deref() != Some(&run.id) {
        return Err(RuntimeError::Conflict(
            "The harness Run lost its branch".into(),
        ));
    }
    Ok(())
}

pub(super) fn require_dispatched(db: &Connection, run: &Run) -> Result<()> {
    branch_owner(db, run)?;
    let dispatched: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM harness_run_sessions WHERE run_id=?1 AND dispatched_epoch=?2)",
        params![run.id, sql_number(run.epoch)?],
        |row| row.get(0),
    )?;
    if run.cancel_requested || run.state.terminal() || !dispatched {
        return Err(RuntimeError::DispatchCancelled);
    }
    Ok(())
}

pub(super) fn require_steering_target(
    db: &Connection,
    run: &Run,
    native_id: Option<&str>,
) -> Result<()> {
    require_dispatched(db, run)?;
    if let Some(native_id) = native_id {
        let current: Option<String> = db.query_row(
            "SELECT native_id FROM harness_run_sessions WHERE run_id=?1",
            [&run.id],
            |row| row.get(0),
        )?;
        if current.as_deref() != Some(native_id) {
            return Err(RuntimeError::Conflict(
                "The harness turn has changed".into(),
            ));
        }
    }
    Ok(())
}

impl HarnessRunRead {
    pub fn load(self) -> Result<HarnessRunInput> {
        let inputs = self
            .inputs
            .into_iter()
            .map(|mut item| {
                (item.content, item.provider) = self.content.load_history_payload(&item.content)?;
                if item.source != HistorySource::User {
                    let items = execution_persistence::history_input_items(
                        &item.id,
                        item.source,
                        &item.content,
                    )?;
                    item.content =
                        harness_input(items.iter().map(AsRef::as_ref))?;
                } else if item.content.get("provenance").is_some() {
                    let value = serde_json::from_value(item.content)?;
                    item.content =
                        harness_input(std::iter::once(&value))?;
                } else if let Some(text) = item.content.as_str() {
                    item.content = json!({"text":text});
                }
                Ok(item)
            })
            .collect::<Result<_>>()?;
        Ok(HarnessRunInput {
            run_id: self.run.id,
            thread_id: self.run.thread_id,
            branch_id: self.run.branch_id,
            epoch: self.run.epoch,
            binding: self.binding,
            configuration: self.run.configuration,
            inputs,
        })
    }
}

fn read_draft(db: &Connection, thread_id: &str, principal: Option<&str>) -> Result<Value> {
    let row: Option<(String, String, String, bool)> = db.query_row(
        "SELECT h.body,h.branch_id,t.title,
           EXISTS(SELECT 1 FROM input_queue i WHERE i.branch_id=h.branch_id) OR b.head IS NOT NULL
         FROM thread_harness_bindings h JOIN threads t ON t.id=h.thread_id
         JOIN branches b ON b.id=h.branch_id
         WHERE t.id=?1 AND t.principal_id IS ?2 AND t.deleted_at_ms IS NULL",
        params![thread_id, principal], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).optional()?;
    let Some((body, branch_id, title, submitted)) = row else {
        return Err(RuntimeError::NotFound("Harness draft".into()));
    };
    let binding: HarnessBinding = serde_json::from_str(&body)?;
    if !binding.draft || submitted {
        return Err(RuntimeError::Conflict("The Thread has already been submitted".into()));
    }
    Ok(json!({"binding":binding,"branchId":branch_id,"title":title}))
}

fn write_session(db: &Connection, thread_id: &str, binding: &mut HarnessBinding,
    session: HarnessSession, capabilities: Value, cwd: String) -> Result<()> {
    if session.namespace.is_empty() || session.session_id.is_empty() {
        return Err(RuntimeError::Invalid("A harness session needs its store and identity".into()));
    }
    if binding.session.as_ref().is_some_and(|original| original != &session) {
        return Err(RuntimeError::Conflict("The harness opened a different native session".into()));
    }
    binding.capabilities = Some(capabilities);
    binding.cwd = cwd;
    binding.session = Some(session);
    let session = binding.session.as_ref().unwrap();
    db.execute("UPDATE thread_harness_bindings SET namespace=?2,session_id=?3,body=?4 WHERE thread_id=?1",
        params![thread_id, session.namespace, session.session_id, encode(binding)?])?;
    Ok(())
}

pub(super) fn settle_message_edit(db: &Connection, thread_id: &str, original: &HarnessSession,
    replacement: Option<super::navigation::HarnessEditReplacement>) -> Result<()> {
    let mut current = binding(db, thread_id)?.ok_or_else(|| RuntimeError::NotFound(thread_id.into()))?;
    if current.session.as_ref() != Some(original) || current.terminal_session_id.is_some() {
        return Err(RuntimeError::Conflict("The original Agent session changed while editing".into()));
    }
    if let Some(replacement) = replacement {
        current.session = replacement.session;
        current.history_incomplete = false;
        current.legacy_media_checked = true;
        // Forks can assign new IDs to the same retained turns. Keep their Run
        // and history references while advancing the native continuation anchors.
        let mut rebind = db.prepare("UPDATE harness_run_sessions SET native_id=?3 WHERE thread_id=?1 AND native_id=?2")?;
        for (previous, next) in replacement.turns {
            rebind.execute(params![thread_id, previous, next])?;
        }
        db.execute("UPDATE thread_harness_bindings SET namespace=?2,session_id=?3,body=?4 WHERE thread_id=?1",
            params![thread_id, current.session.as_ref().map(|s| &s.namespace),
                current.session.as_ref().map(|s| &s.session_id), encode(&current)?])?;
    }
    Ok(())
}

pub(super) fn binding(db: &Connection, thread_id: &str) -> Result<Option<HarnessBinding>> {
    let body = db
        .query_row(
            "SELECT body FROM thread_harness_bindings WHERE thread_id=?1",
            [thread_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    body.map(|body| serde_json::from_str(&body).map_err(Into::into))
        .transpose()
}

pub(super) fn insert_binding(
    db: &Connection,
    thread_id: &str,
    branch_id: &str,
    principal: Option<&str>,
    binding: &HarnessBinding,
) -> Result<()> {
    db.execute(
        "INSERT INTO thread_harness_bindings(thread_id,branch_id,principal,namespace,session_id,body)
         VALUES(?1,?2,?3,?4,?5,?6)",
        params![thread_id, branch_id, principal.unwrap_or(""), binding.session.as_ref().map(|v| &v.namespace),
            binding.session.as_ref().map(|v| &v.session_id), encode(binding)?],
    )?;
    Ok(())
}

impl HarnessImportPreparation {
    pub fn load(mut self) -> Result<PreparedHarnessImport> {
        let spec = &self.import;
        if spec.thread_id.trim().is_empty()
            || spec.branch_id.trim().is_empty()
            || spec.title.trim().is_empty()
            || spec.binding.configuration_id.trim().is_empty()
            || spec.binding.cwd.trim().is_empty()
        {
            return Err(RuntimeError::Invalid("Harness Threads require an identity, harness configuration, title and working directory".into()));
        }
        if let Some(source) = &spec.binding.source {
            source.validate()?;
        }
        if spec
            .binding
            .session
            .as_ref()
            .is_some_and(|session| session.namespace.is_empty() || session.session_id.is_empty())
        {
            return Err(RuntimeError::Invalid(
                "A native session requires both namespace and identity".into(),
            ));
        }
        if !spec.turns.is_empty() && spec.binding.session.is_none() {
            return Err(RuntimeError::Invalid(
                "Imported history requires its native session binding".into(),
            ));
        }
        let mut native_ids = BTreeSet::new();
        let mut turns = Vec::with_capacity(spec.turns.len());
        for turn in std::mem::take(&mut self.import.turns) {
            if !turn.state.terminal()
                || turn.native_id.is_empty()
                || !native_ids.insert(turn.native_id.clone())
            {
                return Err(RuntimeError::Invalid(
                    "Imported turns must have distinct native identities and final states".into(),
                ));
            }
            let run_id = id();
            let entries = prepare_entries(&self.content, &run_id, turn.entries, None)?;
            turns.push(PreparedTurn {
                id: run_id,
                native_id: turn.native_id,
                state: turn.state,
                configuration: turn.configuration,
                entries,
            });
        }
        Ok(PreparedHarnessImport {
            command: self.import,
            turns,
            _publication: self._publication,
        })
    }
}

impl HarnessAppendPreparation {
    pub fn load(mut self) -> Result<PreparedHarnessAppend> {
        let mut observations = Vec::new();
        let entries = prepare_entries(
            &self.content,
            &self.command.run_id,
            std::mem::take(&mut self.command.entries),
            Some(&mut observations),
        )?;
        Ok(PreparedHarnessAppend {
            command: self.command,
            entries,
            observations,
            _publication: self._publication,
        })
    }
}

fn prepare_entries(
    store: &crate::content::ContentStore,
    run_id: &str,
    entries: Vec<HarnessEntry>,
    mut observations: Option<&mut Vec<(String, usize)>>,
) -> Result<Vec<PreparedEntry>> {
    let mut prepared = Vec::with_capacity(entries.len());
    let envelope = |entry_id, provenance, content, opaque| ConversationItem {
        id: entry_id,
        provenance,
        content,
        opaque,
        resource_activation: None,
    };
    let save =
        |prepared: &mut Vec<PreparedEntry>, source, mut item: ConversationItem| -> Result<()> {
            let entry_id = id();
            if item.id.is_empty() {
                item.id.clone_from(&entry_id);
            }
            let body = store.save_conversation(&item, &None)?;
            prepared.push(PreparedEntry {
                id: entry_id,
                source,
                body,
                observed_image_item: None,
            });
            Ok(())
        };
    for entry in entries {
        let fingerprint = if observations.is_some() {
            use sha2::{Digest, Sha256};
            Some(hex::encode(Sha256::digest(serde_json::to_vec(&entry)?)))
        } else {
            None
        };
        let prior_len = prepared.len();
        match entry {
            HarnessEntry::User { input, item_id } => {
                let entry_id = id();
                let body = store.save_user_history(&entry_id, &input)?;
                let observed_image_item = item_id.filter(|_| input["attachments"].as_array().is_some_and(|media| !media.is_empty()));
                prepared.push(PreparedEntry {
                    id: entry_id,
                    source: HistorySource::User,
                    body,
                    observed_image_item,
                });
            }
            HarnessEntry::Assistant {
                item_id,
                text,
                phase,
                media,
                attachments,
            } => {
                let opaque = phase.map(|phase| OpaqueProviderItem {
                    family: "harness".into(),
                    adapter_version: "1".into(),
                    connection_identity: String::new(),
                    value: json!({"phase":phase}),
                });
                let content = if media.is_empty() && attachments.is_empty() {
                    Content::Text { text }
                } else {
                    Content::Output {
                        output: output(
                            text,
                            Value::Null,
                            media,
                            attachments,
                            Provenance::Assistant,
                        ),
                    }
                };
                save(
                    &mut prepared,
                    HistorySource::Assistant,
                    envelope(
                        crate::execution::model_history_id(&request_id(run_id, &item_id), &item_id),
                        Provenance::Assistant,
                        content,
                        opaque,
                    ),
                )?;
            }
            HarnessEntry::Reasoning { item_id, text } => save(
                &mut prepared,
                HistorySource::Assistant,
                envelope(
                    crate::execution::model_history_id(&request_id(run_id, &item_id), &item_id),
                    Provenance::Assistant,
                    Content::ReasoningSummary { text },
                    None,
                ),
            )?,
            HarnessEntry::Notice { text } => save(
                &mut prepared,
                HistorySource::Environment,
                envelope(
                    String::new(),
                    Provenance::ExternalData {
                        source: "harness".into(),
                    },
                    Content::Text { text },
                    None,
                ),
            )?,
            HarnessEntry::Tool {
                name,
                call_id,
                arguments,
                result,
                outcome,
                text,
                media,
                attachments,
            } => {
                let request_id = request_id(run_id, &call_id);
                let envelope_id = crate::execution::model_history_id(&request_id, &call_id);
                let call = ToolCall {
                    name,
                    call_id: call_id.clone(),
                    arguments,
                    schema_version: String::new(),
                };
                save(
                    &mut prepared,
                    HistorySource::Assistant,
                    envelope(
                        envelope_id,
                        Provenance::Assistant,
                        Content::ToolCall { call },
                        None,
                    ),
                )?;
                let provenance = Provenance::ToolData {
                    call_id: call_id.clone(),
                };
                let completion = ToolCompletion::Result {
                    outcome,
                    effect: Effect::Unknown,
                    content: output(
                        text.unwrap_or_default(),
                        result,
                        media,
                        attachments,
                        provenance.clone(),
                    ),
                };
                save(
                    &mut prepared,
                    HistorySource::Tool,
                    envelope(
                        String::new(),
                        provenance,
                        Content::ToolResult {
                            result: ToolResult {
                                request_id,
                                call_id,
                                completion,
                            },
                        },
                        None,
                    ),
                )?;
            }
        }
        if let (Some(observations), Some(fingerprint)) = (observations.as_deref_mut(), fingerprint)
        {
            observations.push((fingerprint, prepared.len() - prior_len));
        }
    }
    Ok(prepared)
}

pub fn request_id(run_id: &str, item_id: &str) -> String {
    format!("harness/{run_id}/{item_id}")
}

pub(super) fn model_presentation(
    db: &Connection,
    request: &str,
) -> Result<Option<usage::ModelPresentation>> {
    let Some((run_id, item_id)) = request
        .strip_prefix("harness/")
        .and_then(|request| request.split_once('/'))
    else {
        return Ok(None);
    };
    let run: Run = record(db, "runs", run_id)?;
    let executor = binding(db, &run.thread_id)?
        .ok_or_else(|| RuntimeError::NotFound("Harness Thread binding".into()))?;
    let metrics = db
        .query_row(
            "SELECT metrics FROM harness_run_sessions WHERE run_id=?1",
            [run_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .map(|body| serde_json::from_str::<HarnessTurnMetrics>(&body))
        .transpose()?;
    let generation = metrics
        .as_ref()
        .map(|metrics| crate::generation_metrics::GenerationMetrics {
            started_at_ms: metrics.started_at_ms,
            elapsed_ms: metrics.elapsed_ms,
            first_output_ms: None,
            last_output_ms: None,
            output_tokens: metrics.usage.output_tokens.unwrap_or_default(),
            measurement: crate::execution::UsageMeasurement::Missing,
            recent_tokens: 0,
            recent_ms: 0,
            finished: run.state.terminal(),
        });
    Ok(Some(usage::ModelPresentation {
        request_id: request.into(),
        provider_family: serde_json::to_value(executor.harness)?
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        model_id: run.configuration["model"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        model_display_name: None,
        thinking_level: run.configuration["thinking"].as_str().map(str::to_owned),
        context_tokens: metrics.as_ref().and_then(|metrics| metrics.context_tokens),
        complete_input_tokens: metrics
            .as_ref()
            .and_then(|metrics| metrics.complete_input_tokens),
        usage: if item_id.is_empty() {
            metrics.map(|metrics| metrics.usage).unwrap_or_default()
        } else {
            Default::default()
        },
        context: None,
        generation,
        mcp_tools: vec![],
    }))
}

fn output(
    text: String,
    data: Value,
    media: Vec<IncomingMedia>,
    attachments: Vec<super::attachments::Attachment>,
    provenance: Provenance,
) -> OutputBody {
    let mut body = OutputBody {
        data,
        ..OutputBody::text(text)
    };
    body.parts
        .extend(media.into_iter().map(|image| OutputPart::Media {
            media: ResolvedMedia {
                media_type: image.media_type,
                data_base64: image.data_base64,
                source: OutputSource::Conversation {
                    provenance: provenance.clone(),
                },
            },
        }));
    body.parts.extend(
        attachments
            .into_iter()
            .map(|attachment| OutputPart::Attachment { attachment }),
    );
    body
}

fn append(
    tx: &Transaction<'_>,
    run: &Run,
    mut parent: Option<String>,
    entries: Vec<PreparedEntry>,
) -> Result<Option<String>> {
    for entry in entries {
        let item = HistoryItem {
            run_id: run.id.clone(),
            thread_id: run.thread_id.clone(),
            id: entry.id,
            parent,
            source: entry.source,
            content: entry.body,
            provider: None,
            delivered_time: None,
        };
        tx.execute(
            "INSERT INTO history(id,thread_id,parent,body,run_id) VALUES(?1,?2,?3,?4,?5)",
            params![
                item.id,
                item.thread_id,
                item.parent,
                encode(&item)?,
                item.run_id
            ],
        )?;
        event(
            tx,
            &run.branch_id,
            0,
            "history.appended",
            json!({"id":item.id}),
        )?;
        parent = Some(item.id);
    }
    tx.execute(
        "UPDATE branches SET head=?2 WHERE id=?1",
        params![run.branch_id, parent],
    )?;
    Ok(parent)
}

pub(super) fn append_migrated_item(
    tx: &Transaction<'_>,
    store: &crate::content::ContentStore,
    run: &Run,
    head: Option<String>,
    original_id: &str,
    entry: HarnessEntry,
) -> Result<Option<String>> {
    let mut prepared = prepare_entries(store, &run.id, vec![entry], None)?;
    if let Some(first) = prepared.first_mut() {
        first.id = original_id.to_owned();
    }
    append(tx, run, head, prepared)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::inputs::EnqueueInput;
    use crate::supervisor::RunSupervisor;

    struct TestDirectory(std::path::PathBuf);
    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn imported_harness_thread_uses_native_history_queue_and_permission() {
        let dir = TestDirectory(std::env::temp_dir().join(format!("varin-harness-{}", id())));
        let mut catalog = Catalog::open(&dir.0).unwrap();
        let import = |thread_id: &str| HarnessThreadImport {
            rejoin_deleted: false,
            complete_history: true,
            organization: None,
            thread_id: thread_id.into(),
            branch_id: format!("{thread_id}:main"),
            principal_id: None,
            title: "Original session".into(),
            binding: HarnessBinding {
                configuration_id: "codex".into(),
                profile_id: "codex".into(),
                harness: HarnessKind::Codex,
                cwd: dir.0.display().to_string(),
                source: None,
                capabilities: None,
                terminal_session_id: None,
                transport: None,
                private_workspace_id: None,
                history_incomplete: false,
                legacy_media_checked: false,
                draft: false,
                material_owner: None,
                delegation: None,
                prepared_launch: None,
                session: Some(HarnessSession {
                    namespace: "local-codex".into(),
                    session_id: "session-a".into(),
                }),
            },
            turns: vec![HarnessImportedTurn {
                native_id: "native-turn-a".into(),
                state: RunState::Completed,
                configuration: json!({"model":"test-model"}),
                entries: vec![
                    HarnessEntry::User {
                        input: json!({"text":"Read main.rs"}),
                        item_id: None,
                    },
                    HarnessEntry::Tool {
                        name: "file_read".into(),
                        call_id: "read-a".into(),
                        arguments: json!({"path":"main.rs"}),
                        result: json!({"path":"main.rs"}),
                        outcome: Outcome::Succeeded,
                        text: Some("source".into()),
                        media: vec![],
                        attachments: vec![],
                    },
                    HarnessEntry::Assistant {
                        item_id: "reply-a".into(),
                        text: "First answer".into(),
                        phase: Some(HarnessReplyPhase::FinalAnswer),
                        media: vec![],
                        attachments: vec![],
                    },
                ],
            }],
        };
        let prepared = catalog
            .prepare_harness_import(import("thread-a"))
            .load()
            .unwrap();
        let imported = catalog.import_harness_thread(prepared).unwrap();
        let prepared = catalog
            .prepare_harness_import(import("thread-duplicate"))
            .load()
            .unwrap();
        let duplicate = catalog.import_harness_thread(prepared).unwrap();
        assert_eq!(duplicate.thread_id, imported.thread_id);
        assert!(!duplicate.created);
        let history = catalog.history(&imported.branch_id).unwrap();
        assert_eq!(
            history.iter().map(|item| item.source).collect::<Vec<_>>(),
            [
                HistorySource::User,
                HistorySource::Assistant,
                HistorySource::Tool,
                HistorySource::Assistant
            ]
        );
        assert_eq!(history[3].parent.as_deref(), Some(history[2].id.as_str()));
        assert!(catalog.inspect_thread("thread-duplicate").is_err());
        assert_eq!(
            catalog
                .thread_view(&imported.thread_id, &imported.branch_id, 30, None)
                .unwrap()["history"][3]["modelRequest"]["modelId"],
            "test-model"
        );

        let enqueue = |key: &str| EnqueueInput {
            key: key.into(),
            thread_id: imported.thread_id.clone(),
            branch_id: imported.branch_id.clone(),
            mode: InputMode::NextRun,
            input: json!({"text":key}),
            configuration: Some(json!({"thinking":"high"})),
        };
        let queued = catalog
            .prepare_enqueue(enqueue("second"))
            .unwrap()
            .load()
            .unwrap();
        let current = catalog.admit_queued_input(queued).unwrap().receipt;
        let queued = catalog
            .prepare_enqueue(enqueue("third"))
            .unwrap()
            .load()
            .unwrap();
        let successor = catalog.admit_queued_input(queued).unwrap().receipt;
        let runtime = RunSupervisor::new(catalog);
        let handle = runtime
            .start_harness(&current.run_id, |context| {
                let mut catalog = context.catalog.lock().unwrap();
                let run_id = &context.run_id;
                let epoch = context.epoch;
                let input = catalog
                    .capture_harness_run(run_id, epoch)
                    .unwrap()
                    .unwrap()
                    .load()
                    .unwrap();
                assert_eq!(input.inputs[0].content["text"], "second");
                assert_eq!(input.configuration["thinking"], "high");
                catalog.dispatch_harness_run(run_id, epoch).unwrap();
                assert!(catalog.dispatch_harness_run(run_id, epoch).is_err());
                assert!(catalog.capture_harness_run(run_id, epoch).is_err());
                catalog
                    .open_harness_permission(
                        run_id,
                        epoch,
                        "approval-operation",
                        "approval",
                        json!({"name":"file_edit","arguments":{"path":"main.rs"}}),
                        json!({"reason":"Edit main.rs","options":[
                            {"id":"once","label":"Allow once","decision":"allow_once"},
                            {"id":"session","label":"Allow for this session","decision":"allow_always"}
                        ]}),
                    )
                    .unwrap();
                assert!(catalog.decide_permission_option("approval-operation", "approval", "allow_once", None, Some("session")).is_err());
                let decision = catalog
                    .decide_permission_option("approval-operation", "approval", "allow_always", None, Some("session"))
                    .unwrap();
                assert_eq!(decision.phase, OperationPhase::Waiting);
                assert_eq!(catalog
                    .settle_harness_permission(run_id, epoch, "approval-operation", "approval")
                    .unwrap().as_deref(), Some("session"));
                assert!(catalog
                    .settle_harness_permission(run_id, epoch, "approval-operation", "approval")
                    .unwrap().is_none());
                catalog
                    .open_harness_question(
                        run_id,
                        epoch,
                        "question-operation",
                        json!({
                            "questions": [{"id":"details","question":"What should change?"}],
                        }),
                    )
                    .unwrap();
                assert!(catalog
                    .question_has_driver_owner("question-operation")
                    .unwrap());
                catalog.answer_question("question-operation", json!([{
                "questionId":"details","selectedOptionIds":[],"text":"Only change the heading",
            }])).unwrap();
                let question = catalog
                    .capture_question_status(run_id, "question-operation")
                    .unwrap()
                    .load()
                    .unwrap();
                assert_eq!(
                    question.value["answers"][0]["text"],
                    "Only change the heading"
                );
                let observation = catalog
                    .prepare_harness_append(HarnessAppend {
                        run_id: run_id.clone(),
                        epoch,
                        entries: vec![HarnessEntry::Assistant {
                            item_id: "reply-b".into(),
                            text: "Second answer".into(),
                            phase: None,
                            media: vec![],
                            attachments: vec![],
                        }],
                        metrics: Some(HarnessTurnMetrics {
                            started_at_ms: 1000,
                            elapsed_ms: 5000,
                            context_tokens: Some(300),
                            complete_input_tokens: Some(160),
                            usage: inference::InferenceUsage {
                                measurement: crate::execution::UsageMeasurement::Actual,
                                input_tokens: Some(120),
                                output_tokens: Some(42),
                                cached_input_tokens: Some(40),
                                ..Default::default()
                            },
                        }),
                    })
                    .load()
                    .unwrap();
                catalog.append_harness_history(observation).unwrap();
                let metrics = catalog
                    .capture_model_presentations(&[request_id(run_id, "")], false)
                    .unwrap()
                    .load(&|| false)
                    .unwrap();
                assert_eq!(metrics[0].usage.output_tokens, Some(42));
                assert_eq!(metrics[0].context_tokens, Some(300));
                Ok(catalog.finish_harness_run(run_id, epoch, None).unwrap())
            })
            .unwrap();
        assert_eq!(handle.wait().unwrap().state, RunState::Completed);
        let owner = runtime.catalog();
        let catalog = owner.lock().unwrap();
        let history = catalog.history(&imported.branch_id).unwrap();
        assert_eq!(history.last().unwrap().run_id, successor.run_id);
        // Native queue promotion records the successor input on the same lineage.
        assert_eq!(history.last().unwrap().content["text"], "third");
    }
}

pub(crate) fn harness_input<'a>(items: impl IntoIterator<Item = &'a ConversationItem>) -> Result<Value> {
    let mut texts = vec![];
    let mut files = vec![];
    let mut images = vec![];
    for item in items { match &item.content {
        Content::Output { output } => {
            if !output.model_data().is_null() { texts.push(serde_json::to_string(output.model_data())?); }
            for part in &output.parts { match part {
                crate::output::OutputPart::Text { text } => texts.push(text.clone()),
                crate::output::OutputPart::Attachment { attachment } => files.push(attachment),
                crate::output::OutputPart::Media { media } => {
                    if !media.media_type.starts_with("image/") { return Err(RuntimeError::Invalid("external harness cannot accept this event media type".into())); }
                    images.push(media);
                }
            }}
        }
        Content::Text { text } => texts.push(text.clone()),
        Content::Media { media } => {
            if !media.media_type.starts_with("image/") { return Err(RuntimeError::Invalid("external harness cannot accept this event media type".into())); }
            images.push(media);
        }
        _ => return Err(RuntimeError::Invalid("external event input requires its original text and material".into())),
    }}
    Ok(json!({"text":texts.join("\n\n"),"fileAttachments":files,"attachments":images}))
}
