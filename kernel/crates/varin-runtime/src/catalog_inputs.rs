//! Durable ingress held outside the active history until a legal model boundary.
use super::*;
use crate::execution::InputBatch;

#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
pub struct EnqueueInput {
    pub key: String,
    pub thread_id: String,
    pub branch_id: String,
    pub mode: InputMode,
    pub input: Value,
    pub configuration: Option<Value>,
}
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
pub struct QueuedInput {
    pub id: String,
    pub thread_id: String,
    pub branch_id: String,
    pub run_id: String,
    pub mode: InputMode,
    pub state: InputState,
    pub revision: u64,
    pub content: Value,
    pub cursor: u64,
}
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InputActivation {
    Activating,
    Passive,
}
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum InputOrigin {
    UserIngress,
    UserContinuation {
        predecessor: String,
        configuration: Value,
        activation: super::activation::IngressActivationFact,
    },
    WorkEvent {
        event_cursor: u64,
        activation: super::activation::IngressActivationFact,
    },
    ContextObservation {
        owner: super::context_observations::ContextObservationSource,
        item_digest: String,
    },
    McpResource {
        operation_id: String,
        fact_id: String,
        listener_id: String,
    },
    Followup {
        #[serde(default)]
        user_input: bool,
        followup_id: String,
        occurrence_id: String,
        generation: u64,
        activation: super::activation::IngressActivationFact,
        goal: Option<super::goals::FrozenGoal>,
    },
    Calendar {
        definition_id: String,
        occurrence_id: String,
        generation: u64,
        activation: super::activation::IngressActivationFact,
    },
    ComputerEvent {
        fact: super::computer_events::ComputerEventFact,
        activation: super::activation::IngressActivationFact,
    },
    ComputerRequest {
        request_id: String,
        requester: super::computer_requests::ComputerExecution,
        activation: super::activation::IngressActivationFact,
    },
    Message {
        identity: super::messages::MessageIdentity,
        command_key: String,
        activation: super::messages::IngressActivationFact,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        configuration: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        edited_intent: Option<Value>,
    },
}
impl InputOrigin {
    pub fn is_user_ingress(&self) -> bool {
        matches!(self, Self::UserIngress | Self::UserContinuation { .. })
    }
    pub(super) fn ingress_configuration(&self) -> Option<&Value> {
        match self {
            Self::UserContinuation { configuration, .. } => Some(configuration),
            Self::Message { configuration, .. } => configuration.as_ref(),
            _ => None,
        }
    }
    pub(super) fn history_source(&self) -> HistorySource {
        match self {
            Self::Followup {user_input:true,..}=>HistorySource::User,
            Self::ContextObservation { .. }
            | Self::WorkEvent { .. }
            | Self::McpResource { .. }
            | Self::Followup { .. }
            | Self::Calendar { .. }
            | Self::ComputerRequest { .. }
            | Self::ComputerEvent { .. } => HistorySource::Environment,
            Self::Message { identity, .. }
                if !matches!(identity.actor, super::messages::MessageActor::User) =>
            {
                HistorySource::Agent
            }
            _ => HistorySource::User,
        }
    }
}
/// Queue ownership is independent of its immutable user-content body.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
pub struct QueuedInputMetadata {
    pub id: String,
    pub thread_id: String,
    pub branch_id: String,
    pub run_id: Option<String>,
    pub mode: InputMode,
    pub state: InputState,
    pub revision: u64,
    pub cursor: u64,
    pub origin: InputOrigin,
    pub activation: InputActivation,
    pub delivered_cursor: Option<u64>,
}
impl QueuedInputMetadata {
    fn with_content(self, content: Value) -> Result<QueuedInput> {
        if !self.origin.is_user_ingress() {
            return Err(RuntimeError::Invalid(
                "message records use the read-only message API".into(),
            ));
        }
        let run_id = self.run_id.or_else(|| match self.origin {
            InputOrigin::UserContinuation { predecessor, .. } => Some(predecessor),
            _ => None,
        }).ok_or_else(|| RuntimeError::Invalid("user input Run is missing".into()))?;
        Ok(QueuedInput {
            id: self.id,
            thread_id: self.thread_id,
            branch_id: self.branch_id,
            run_id,
            mode: self.mode,
            state: self.state,
            revision: self.revision,
            cursor: self.cursor,
            content,
        })
    }
}
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
pub struct InputReceipt {
    pub input_id: String,
    pub run_id: String,
    pub mode: InputMode,
    pub cursor: u64,
}

/// Admission status is local control evidence, not part of the public durable receipt.
/// Repeated admission returns the original receipt without creating another input.
pub struct QueuedInputAdmission {
    pub receipt: InputReceipt,
    pub accepted: bool,
}
pub struct InputPromotion {
    pub read: QueuedInputRead,
    pub accepted: bool,
}

/// This additive user-content domain is installed atomically. Existing unrecognized tables,
/// partial domains and future versions are preserved and rejected, never replaced with empty data.
pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    let domains: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_domains')",
        [],
        |row| row.get(0),
    )?;
    let queued: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='input_queue')",
        [],
        |row| row.get(0),
    )?;
    if !domains {
        if queued {
            return Err(RuntimeError::Invalid(
                "unrecognized existing input queue domain".into(),
            ));
        }
        tx.execute_batch(
            "CREATE TABLE runtime_domains(name TEXT PRIMARY KEY,version INTEGER NOT NULL);",
        )?;
    }
    let version: Option<i64> = tx
        .query_row(
            "SELECT version FROM runtime_domains WHERE name='input_queue'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    match version {
        None => {
            if queued {
                return Err(RuntimeError::Invalid(
                    "input queue exists without its schema identity".into(),
                ));
            }
            tx.execute_batch("CREATE TABLE input_queue(id TEXT PRIMARY KEY,branch_id TEXT NOT NULL REFERENCES branches(id),run_id TEXT REFERENCES runs(id),mode TEXT NOT NULL,state TEXT NOT NULL,cursor INTEGER NOT NULL,origin TEXT NOT NULL,activation TEXT NOT NULL,sender_thread_id TEXT,sender_branch_id TEXT,body TEXT NOT NULL); CREATE INDEX input_queue_pending ON input_queue(branch_id,state,activation,cursor); CREATE INDEX input_queue_outgoing ON input_queue(sender_thread_id,sender_branch_id,cursor); INSERT INTO runtime_domains(name,version) VALUES('input_queue',8);")?;
        }
        Some(8) => check_format(tx)?,
        Some(version) => {
            return Err(RuntimeError::Invalid(format!(
                "unsupported input queue domain version {version}; data was preserved"
            )));
        }
    }
    Ok(())
}
pub(super) fn check_format(db: &Connection) -> Result<()> {
    let version: Option<i64> = db
        .query_row(
            "SELECT version FROM runtime_domains WHERE name='input_queue'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if version != Some(8) {
        return Err(RuntimeError::Invalid(
            "unsupported input queue format; data was preserved".into(),
        ));
    }
    let kind: Option<String> = db
        .query_row(
            "SELECT type FROM sqlite_master WHERE name='input_queue'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let columns: Vec<(String, String, i64, i64)> = {
        let mut statement = db.prepare("PRAGMA table_info(input_queue)")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get(1)?, row.get(2)?, row.get(3)?, row.get(5)?))
        })?;
        rows.collect::<std::result::Result<_, _>>()?
    };
    let expected = vec![
        ("id", "TEXT", 0, 1),
        ("branch_id", "TEXT", 1, 0),
        ("run_id", "TEXT", 0, 0),
        ("mode", "TEXT", 1, 0),
        ("state", "TEXT", 1, 0),
        ("cursor", "INTEGER", 1, 0),
        ("origin", "TEXT", 1, 0),
        ("activation", "TEXT", 1, 0),
        ("sender_thread_id", "TEXT", 0, 0),
        ("sender_branch_id", "TEXT", 0, 0),
        ("body", "TEXT", 1, 0),
    ]
    .into_iter()
    .map(|(n, t, nn, pk)| (n.to_string(), t.to_string(), nn, pk))
    .collect::<Vec<_>>();
    if kind.as_deref() != Some("table") || columns != expected {
        return Err(RuntimeError::Invalid(
            "input queue schema is malformed; data was preserved".into(),
        ));
    }
    db.prepare("SELECT input_id,body FROM input_history_content")?;
    db.prepare("SELECT id,intent,receipt FROM commands")?;
    Ok(())
}
pub(super) fn write_input(tx: &Transaction<'_>, input: &QueuedInputMetadata) -> Result<()> {
    tx.execute(
        "UPDATE input_queue SET state=?2,body=?3,run_id=?4,mode=?5 WHERE id=?1",
        params![
            input.id,
            encode(&input.state)?.trim_matches('"'),
            encode(input)?,
            input.run_id,
            encode(&input.mode)?.trim_matches('"')
        ],
    )?;
    Ok(())
}
impl Catalog {
    pub fn admit_queued_input(
        &mut self,
        prepared: PreparedQueueInput,
    ) -> Result<QueuedInputAdmission> {
        let PreparedQueueInput {
            navigation_key,
            attachments,
            title,
            identity: command,
            epoch,
            history: history_content,
            intent,
            checkpoint,
            _publication,
        } = prepared;
        if epoch != self.epoch {
            return Err(RuntimeError::Conflict(
                "queued input belongs to a previous owner".into(),
            ));
        }
        super::context_jobs::require_regular_branch(&self.db, &command.branch_id)?;
        let encoded = encode(&intent)?;
        let tx = self.db.transaction()?;
        let previous: Option<(String, String)> = tx
            .query_row(
                "SELECT intent,receipt FROM commands WHERE id=?1",
                [&command.key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((input, receipt)) = previous {
            if input != encoded {
                return Err(RuntimeError::Conflict(
                    "input key has different content or mode".into(),
                ));
            }
            return Ok(QueuedInputAdmission {
                receipt: serde_json::from_str(&receipt)?,
                accepted: false,
            });
        }
        super::inbox::require_unexpired(&tx, &command.key, &command.thread_id, &command.branch_id)?;
        super::threads::require_available(&tx, &command.thread_id)?;
        super::threads::require_public(&tx, &command.thread_id)?;
        let harness = super::harness_threads::binding(&tx, &command.thread_id)?;
        if harness.is_some() {
            super::navigation::require_no_harness_edit(&tx, &command.branch_id)?;
        }
        if let Some(key) = navigation_key {
            super::navigation::require_edit_head(&tx, &command.thread_id, &command.branch_id, &key)?;
        }
        if harness.as_ref().is_some_and(|binding| binding.terminal_session_id.is_some())
        {
            return Err(RuntimeError::Conflict("Exit the original Agent terminal before sending".into()));
        }
        super::threads::initialize_title(&tx, &command.thread_id, title.as_deref())?;
        if let Some(expected) = checkpoint {
            let active: Option<String> = tx
                .query_row(
                    "SELECT checkpoint_id FROM active_contexts WHERE branch_id=?1",
                    [&command.branch_id],
                    |row| row.get(0),
                )
                .optional()?;
            if active != expected {
                return Err(RuntimeError::Conflict(
                    "input resource context changed during preparation".into(),
                ));
            }
        }
        let delegated: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM child_tasks WHERE child_thread_id=?1)",
            [&command.thread_id],
            |row| row.get(0),
        )?;
        let (thread, active): (String, Option<String>) = tx.query_row(
            "SELECT thread_id,active_run FROM branches WHERE id=?1",
            [&command.branch_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if thread != command.thread_id {
            return Err(RuntimeError::Conflict(
                "input branch belongs to another Thread".into(),
            ));
        }
        let owner: Option<Run> = active
            .as_ref()
            .map(|id| record(&tx, "runs", id))
            .transpose()?;
        if owner
            .as_ref()
            .is_some_and(|run| run.cancel_requested || run.state.terminal())
        {
            return Err(RuntimeError::Conflict("active Run is closing".into()));
        }
        let queued_continuation = delegated && harness.is_some() && command.mode == InputMode::NextRun;
        if delegated && !queued_continuation {
            let run = owner
                .as_ref()
                .filter(|_| command.mode != InputMode::NextRun)
                .ok_or_else(|| {
                    RuntimeError::Invalid(
                        "delegated next Run requires an explicit continuation admission".into(),
                    )
                })?;
            let raw: Option<String> = tx
                .query_row(
                    "SELECT body FROM delegated_executions WHERE run_id=?1",
                    [&run.id],
                    |row| row.get(0),
                )
                .optional()?;
            let execution: delegated::DelegatedExecution = raw
                .map(|raw| serde_json::from_str(&raw))
                .transpose()?
                .ok_or_else(|| {
                    RuntimeError::Conflict(
                        "active delegated Run has no exact execution admission".into(),
                    )
                })?;
            if execution.cancel_requested || execution.report.is_some() {
                return Err(RuntimeError::Conflict(
                    "delegated execution is closing".into(),
                ));
            }
        }
        let predecessor: Option<Run> = if owner.is_some() {
            owner.clone()
        } else {
            let body: Option<String> = tx
                .query_row(
                    "SELECT body FROM runs WHERE branch_id=?1 ORDER BY rowid DESC LIMIT 1",
                    [&command.branch_id],
                    |r| r.get(0),
                )
                .optional()?;
            body.map(|body| serde_json::from_str(&body)).transpose()?
        };
        let immediate = owner.is_none() && !queued_continuation;
        let run_id = if queued_continuation {
            predecessor.as_ref().ok_or_else(|| RuntimeError::Conflict("The child has no previous Run".into()))?.id.clone()
        } else if command.mode == InputMode::NextRun || immediate {
            let desired: Option<super::models::RunModelSelection> = if command
                .configuration
                .is_none()
            {
                predecessor.as_ref().map(|previous|tx.query_row("SELECT body FROM model_selections WHERE run_id=?1 ORDER BY revision DESC LIMIT 1",[&previous.id],|row|row.get::<_,String>(0)).optional())
                    .transpose()?.flatten().map(|body|serde_json::from_str(&body)).transpose()?
            } else {
                None
            };
            let inherited_configuration = desired
                .as_ref()
                .map(|choice| serde_json::to_value(&choice.configuration))
                .transpose()?;
            let configuration = if harness.is_some() {
                command.configuration.clone().unwrap_or_else(|| json!({}))
            } else {
                command.configuration.clone().or(inherited_configuration)
                    .or_else(|| predecessor.as_ref().map(|run| run.configuration.clone()))
                    .ok_or_else(|| RuntimeError::Invalid("an idle branch requires an explicit launch configuration".into()))?
            };
            let next = Run {
                principal_id: super::principals::thread(&tx, &thread)?,
                id: id(),
                thread_id: thread,
                branch_id: command.branch_id.clone(),
                state: RunState::Accepted,
                revision: 1,
                epoch: self.epoch,
                configuration,
                cancel_requested: false,
                waiting_on: None,
            };
            // Queued Runs own their admission scope now, not when eventually promoted.
            tx.execute("INSERT INTO runs(id,branch_id,body,context_checkpoint_id) VALUES(?1,?2,?3,(SELECT checkpoint_id FROM active_contexts WHERE branch_id=?2))",params![next.id,next.branch_id,encode(&next)?])?;
            super::model_references::admit_native(&tx, &next)?;
            if let Some(previous) = predecessor.as_ref().filter(|previous| {
                super::usage_ledger::same_configuration(&previous.configuration, &next.configuration) || desired.is_some()
            }) {
                if let Some(mut launch) = optional_record::<super::launch_content::LaunchMetadata>(
                    &tx,
                    "run_launches",
                    &previous.id,
                )? {
                    if let Some(desired) = &desired {
                        let binding = &mut launch.selection;
                        binding.connection_identity =
                            if let Some(scope) = &desired.credential_scope {
                                crate::model_session::connection_identity_with_scope(
                                    &desired.configuration,
                                    scope,
                                )
                            } else {
                                crate::model_session::connection_identity(&desired.configuration)
                            }
                            .map_err(|error| RuntimeError::Invalid(error.to_string()))?;
                        binding.model = desired.configuration.model.clone();
                        binding.provider_family = desired.configuration.provider_family.clone();
                        binding.configuration_generation =
                            desired.configuration.configuration_generation;
                        binding.credential_scope = desired.credential_scope.clone();
                    }
                    if let Some(source) = launch
                        .selection
                        .source
                        .as_mut()
                        .filter(|source| source.mode == crate::SourceMode::Materialized)
                    {
                        if source.environment_run_id.is_none() {
                            source.environment_run_id = Some(previous.id.clone());
                        }
                    }
                    launch.run_id = next.id.clone();
                    launch.bot_conversation = super::bot::direct_bot(&tx, &next.thread_id)?.is_some();
                    launch.revision = 1;
                    launch.bound_epoch = None;
                    launch.requires_rebind = true;
                    launch.preparation_failure = None;
                    launch.preparation_failure_detail = None;
                    super::source_retention::assert_record_available(&tx,"run_launches",&serde_json::to_value(&launch)?)?;
                    tx.execute(
                        "INSERT INTO run_launches(id,body) VALUES(?1,?2)",
                        params![next.id, encode(&launch)?],
                    )?;
                    event(
                        &tx,
                        &next.id,
                        1,
                        "run.launch_selected",
                        json!({"inherited_from":previous.id}),
                    )?;
                }
            }
            next.id
        } else {
            let owner = owner.as_ref().expect("active owner");
            if command
                .configuration
                .as_ref()
                .is_some_and(|value| !super::usage_ledger::same_configuration(value, &owner.configuration))
            {
                return Err(RuntimeError::Invalid(
                    "current-Run input cannot silently change frozen configuration".into(),
                ));
            }
            owner.id.clone()
        };
        let input_id = command.input_id.clone();
        let cursor = event(
            &tx,
            &run_id,
            owner.as_ref().map_or(1, |run| run.revision),
            "input.queued",
            json!({"input_id":input_id,"mode":command.mode}),
        )?;
        let input = QueuedInputMetadata {
            id: input_id.clone(),
            thread_id: command.thread_id.clone(),
            branch_id: command.branch_id.clone(),
            run_id: (!queued_continuation).then(|| run_id.clone()),
            origin: if queued_continuation {
                InputOrigin::UserContinuation {
                    predecessor: run_id.clone(),
                    configuration: command.configuration.clone().unwrap_or_else(|| json!({})),
                    activation: super::activation::IngressActivationFact::Pending { execution_id: None },
                }
            } else {
                InputOrigin::UserIngress
            },
            activation: InputActivation::Activating,
            delivered_cursor: None,
            mode: command.mode,
            state: InputState::Queued,
            revision: 1,
            cursor,
        };
        tx.execute("INSERT INTO input_queue(id,branch_id,run_id,mode,state,cursor,origin,activation,body) VALUES(?1,?2,?3,?4,'queued',?5,?6,'activating',?7)",params![input.id,input.branch_id,input.run_id,encode(&input.mode)?.trim_matches('"'),sql_number(cursor)?,if queued_continuation { "user_continuation" } else { "user" },encode(&input)?])?;
        tx.execute(
            "INSERT INTO input_history_content(input_id,body) VALUES(?1,?2)",
            params![input.id, encode(&history_content)?],
        )?;
        super::attachments::publish(&tx, &super::attachments::AttachmentDelivery {
            source_thread_id:None, source_branch_id:None, holder_kind:"input".into(), holder_id:command.input_id.clone(), thread_id:command.thread_id.clone(), branch_id:command.branch_id.clone(), attachments, input_ref:None,
        })?;
        if immediate {
            let run: Run = record(&tx, "runs", &run_id)?;
            super::activation::bind_pending(&tx, &run)?;
            super::goals::bind_admission(&tx, &run)?;
            deliver(&tx, &run, &input, &self.message_time)?;
        tx.execute(
                "UPDATE branches SET active_run=?2 WHERE id=?1",
                params![command.branch_id, run_id],
            )?;
            event(
                &tx,
                &run_id,
                1,
                "run.accepted",
                json!({"input_id":input_id}),
            )?;
        }
        let receipt = InputReceipt {
            input_id,
            run_id,
            mode: command.mode,
            cursor,
        };
        if harness.as_ref().is_some_and(|binding| binding.draft) {
            tx.execute("UPDATE thread_harness_bindings SET body=json_remove(body,'$.draft') WHERE thread_id=?1",
                [&command.thread_id])?;
        }
        tx.execute(
            "INSERT INTO commands(id,intent,receipt) VALUES(?1,?2,?3)",
            params![command.key, encoded, encode(&receipt)?],
        )?;
        tx.commit()?;
        Ok(QueuedInputAdmission {
            receipt,
            accepted: true,
        })
    }
    /// Move the original accepted input into the current Run at its next input
    /// boundary. Its retained content is unchanged; the unstarted successor is
    /// retired in the same transaction, so it cannot deliver the message again.
    pub fn send_input_now(
        &mut self,
        id: &str,
        revision: u64,
        expected_run: &str,
    ) -> Result<InputPromotion> {
        let tx = self.db.transaction()?;
        let promoted = promote_user_input(&tx, id, revision, expected_run)?;
        tx.commit()?;
        Ok(InputPromotion { read: self.capture_queued_input(id)?, accepted: promoted.is_some() })
    }

    pub fn begin_harness_steer(
        &mut self,
        run_id: &str,
        epoch: u64,
        input_id: &str,
        revision: u64,
        native_id: Option<&str>,
    ) -> Result<String> {
        let tx = self.db.transaction()?;
        let run: Run = record(&tx, "runs", run_id)?;
        fence(&run, epoch)?;
        super::harness_threads::require_steering_target(&tx, &run, native_id)?;
        let input = promote_user_input(&tx, input_id, revision, run_id)?
            .ok_or_else(|| RuntimeError::Conflict("This input already belongs to a delivery".into()))?;
        let operation_id = format!("harness:steer:{input_id}");
        let operation = Operation {
            id: operation_id.clone(),
            run_id: run_id.into(),
            epoch,
            revision: 1,
            phase: OperationPhase::Running,
            outcome: None,
            effect: Effect::Unknown,
            cancel_requested: false,
            lifetime: Lifetime::Call,
            handed_off: false,
            executor: Some("harness.steer".into()),
            execution_owner: None,
            waiting_on: None,
            intent: json!({"input_id": input_id}),
            result: None,
            host_job: None,
            resource_source: None,
            mcp_resource_subscription: None,
            managed_process: None,
            external_receipt: None,
            call_completion: None,
        };
        tx.execute(
            "INSERT INTO operations(id,run_id,body) VALUES(?1,?2,?3)",
            params![operation_id, run_id, encode(&operation)?],
        )?;
        deliver(&tx, &run, &input, &self.message_time)?;
        event(
            &tx, &operation_id, operation.revision, "harness.steering_dispatched",
            json!({"input_id": input_id}),
        )?;
        tx.commit()?;
        Ok(operation_id)
    }

    pub fn settle_harness_steer(
        &mut self,
        run_id: &str,
        epoch: u64,
        operation_id: &str,
        result: HarnessSteerResult,
    ) -> Result<()> {
        let tx = self.db.transaction()?;
        let run: Run = record(&tx, "runs", run_id)?;
        fence(&run, epoch)?;
        let mut operation: Operation = record(&tx, "operations", operation_id)?;
        if operation.run_id != run_id
            || operation.epoch != epoch
            || operation.executor.as_deref() != Some("harness.steer")
            || operation.phase != OperationPhase::Running
        {
            return Err(RuntimeError::Conflict("The harness steer delivery belongs to another execution".into()));
        }
        let (outcome, effect, message) = match result {
            HarnessSteerResult::Accepted => (Outcome::Succeeded, Effect::Confirmed, None),
            HarnessSteerResult::Rejected { reason } => (Outcome::Failed, Effect::None, Some(reason)),
            HarnessSteerResult::Unknown { reason } => (Outcome::Indeterminate, Effect::Unknown, Some(reason)),
        };
        operation.phase = OperationPhase::Terminal;
        operation.outcome = Some(outcome);
        operation.effect = effect;
        operation.result = Some(OperationResultMetadata::Control {
            value: json!({"message": message}),
        });
        operation.revision += 1;
        put(&tx, "operations", operation_id, &operation)?;
        event(&tx, operation_id, operation.revision, "harness.steering_settled", json!({"outcome":outcome}))?;
        tx.commit()?;
        Ok(())
    }
    pub fn cancel_input(&mut self, id: &str, revision: u64) -> Result<QueuedInputRead> {
        let tx = self.db.transaction()?;
        let mut input: QueuedInputMetadata = record(&tx, "input_queue", id)?;
        if !input.origin.is_user_ingress() {
            return Err(RuntimeError::Invalid(
                "messages are immutable and cannot be cancelled as user input".into(),
            ));
        }
        if input.state == InputState::Cancelled {
            drop(tx);
            return self.capture_queued_input(id);
        }
        if input.state != InputState::Queued || input.revision != revision {
            return Err(RuntimeError::Conflict(
                "input has changed or was already delivered".into(),
            ));
        }
        if matches!(input.origin, InputOrigin::UserContinuation { .. }) {
            super::activation::cancel_row(&tx, &mut input)?;
        } else {
            input.state = InputState::Cancelled;
            input.revision += 1;
            write_input(&tx, &input)?;
        }
        if input.mode == InputMode::NextRun && !matches!(input.origin, InputOrigin::UserContinuation { .. }) {
            let mut run: Run = record(
                &tx,
                "runs",
                input
                    .run_id
                    .as_deref()
                    .ok_or_else(|| RuntimeError::Invalid("user input Run is missing".into()))?,
            )?;
            super::policy_switch::close_run_candidate(&tx, &run.id, run.revision + 1)?;
            run.state = RunState::Cancelled;
            run.cancel_requested = true;
            run.revision += 1;
            put(&tx, "runs", &run.id, &run)?;
        }
        event(&tx, id, input.revision, "input.cancelled", Value::Null)?;
        tx.commit()?;
        self.capture_queued_input(id)
    }
    pub fn admit_input_delivery(
        &mut self,
        prepared: PreparedInputDelivery,
    ) -> Result<Option<InputBatch>> {
        let PreparedInputDelivery {
            run: captured,
            head,
            selected: queued,
            items,
            projections,
            initial,
            replacements,
            _publication,
        } = prepared;
        if captured.epoch != self.epoch {
            return Err(RuntimeError::Conflict(
                "input delivery belongs to a previous owner".into(),
            ));
        }
        let tx = self.db.transaction()?;
        let run = bodies::validate_delivery(&tx, &captured.id, captured.epoch, head.as_deref())?;
        if super::observations::next(&tx, &run.id)?.is_some() {
            return Ok(Some(InputBatch::default()));
        }
        if !initial.is_empty() {
            let requested: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM model_steps WHERE run_id=?1)", [&run.id], |row| row.get(0))?;
            if requested { return Ok(None); }
            for item in &initial {
                let current: HistoryItem = record(&tx, "history", &item.id)?;
                if encode(&current)? != encode(item)? { return Ok(None); }
            }
        }
        let mut holds=ingress::HoldBatch::default();
        for input in &queued {
            let current: QueuedInputMetadata = record(&tx, "input_queue", &input.id)?;
            if current != *input
                || current.state != InputState::Queued
                || current.mode == InputMode::NextRun
                || current.branch_id != run.branch_id
                || (current.activation == InputActivation::Activating
                    && current.run_id.as_deref() != Some(run.id.as_str()))
            {
                return Ok(None);
            }
            if holds.hold(&tx,input,&run)?.is_some() {
                return Ok(None);
            }
        }
        let input_ids = queued
            .iter()
            .filter(|input| input.activation == InputActivation::Activating)
            .map(|input| input.id.clone())
            .collect::<Vec<_>>();
        let activating = !input_ids.is_empty();
        if activating {
            super::goals::detach_ended_for_input(&tx, &run.id)?;
        }
        let superseding = input_ids.last().cloned();
        for mut item in initial {
            if let Some(reference) = projections.get(&item.id) {
                item.content = reference.clone();
                put(&tx, "history", &item.id, &item)?;
            }
        }
        for input in queued {
            deliver_projected(&tx, &run, &input, projections.get(&input.id), &self.message_time)?;
        }
        if let Some(input_id) = superseding {
            let mut statement=tx.prepare("SELECT body FROM model_steps WHERE run_id=?1 AND state IN ('interrupted','failed','cancelled')")?;
            let rows = statement.query_map([&run.id], |row| row.get::<_, String>(0))?;
            let mut steps = Vec::new();
            for row in rows {
                steps.push(serde_json::from_str::<ModelStep>(&row?)?);
            }
            drop(statement);
            for mut step in steps {
                if step.superseded_by_input.is_none() {
                    step.superseded_by_input = Some(input_id.clone());
                    put(&tx, "model_steps", &step.id, &step)?;
                }
            }
        }
        tx.commit()?;
        Ok(Some(InputBatch {
            items,
            input_ids,
            activating,
            replacements,
        }))
    }
}
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum HarnessSteerResult {
    Accepted,
    Rejected { reason: String },
    Unknown { reason: String },
}

fn promote_user_input(tx: &Transaction<'_>, id: &str, revision: u64, expected_run: &str) -> Result<Option<QueuedInputMetadata>> {
    let mut input: QueuedInputMetadata = record(tx, "input_queue", id)?;
    if !input.origin.is_user_ingress() {
        return Err(RuntimeError::Invalid("only user inputs can be sent from the queue".into()));
    }
    super::threads::require_available(tx, &input.thread_id)?;
    super::threads::require_public(tx, &input.thread_id)?;
    // A delivery or the same promotion may win a retry. Neither requires a
    // second mutation, even when the response to the first click was lost.
    if input.state == InputState::Delivered
        || input.state == InputState::Queued
            && input.mode != InputMode::NextRun
            && input.run_id.as_deref() == Some(expected_run)
    {
        return Ok(None);
    }
    if input.state != InputState::Queued || input.revision != revision {
        return Err(RuntimeError::Conflict("input has changed or was already cancelled".into()));
    }
    let active: Option<String> = tx.query_row(
        "SELECT active_run FROM branches WHERE id=?1", [&input.branch_id], |row| row.get(0),
    )?;
    if active.as_deref() != Some(expected_run) {
        return Err(RuntimeError::Conflict("the current task has changed".into()));
    }
    let current: Run = record(tx, "runs", expected_run)?;
    if current.cancel_requested || current.state.terminal() {
        return Err(RuntimeError::Conflict("the current task is closing".into()));
    }
    if let InputOrigin::UserContinuation { activation, .. } = &input.origin {
        if !matches!(activation, super::activation::IngressActivationFact::Pending { execution_id: None }) {
            return Err(RuntimeError::Conflict("the queued continuation already belongs to an execution".into()));
        }
        super::activation::set_fact(&mut input, super::activation::IngressActivationFact::Bound {
            run_id: current.id.clone(),
            execution_id: None,
        });
        input.run_id = Some(current.id.clone());
        input.mode = InputMode::Interrupt;
        input.revision += 1;
        write_input(tx, &input)?;
        event(tx, id, input.revision, "input.promoted", json!({"run_id":current.id}))?;
        return Ok(Some(input));
    }
    let successor_id = input.run_id.as_deref()
        .ok_or_else(|| RuntimeError::Invalid("queued input Run is missing".into()))?;
    let mut successor: Run = record(tx, "runs", successor_id)?;
    if input.mode != InputMode::NextRun || successor.id == current.id
        || successor.state.terminal() || successor.cancel_requested
    {
        return Err(RuntimeError::Conflict("the queued task is closing".into()));
    }
    super::policy_switch::close_run_candidate(tx, &successor.id, successor.revision + 1)?;
    successor.state = RunState::Cancelled;
    successor.cancel_requested = true;
    successor.revision += 1;
    put(tx, "runs", &successor.id, &successor)?;
    input.run_id = Some(current.id.clone());
    input.mode = InputMode::Interrupt;
    input.revision += 1;
    write_input(tx, &input)?;
    event(tx, id, input.revision, "input.promoted", json!({"run_id":current.id,"previous_run_id":successor.id}))?;
    Ok(Some(input))
}

pub(super) fn deliver(
    tx: &Transaction<'_>, run: &Run, input: &QueuedInputMetadata, message_time: &crate::message_time::MessageTime,
) -> Result<()> {
    deliver_projected(tx, run, input, None, message_time)
}
fn deliver_projected(
    tx: &Transaction<'_>, run: &Run, input: &QueuedInputMetadata, projection: Option<&Value>,
    message_time: &crate::message_time::MessageTime,
) -> Result<()> {
    let reference: String = tx.query_row(
        "SELECT body FROM input_history_content WHERE input_id=?1",
        [&input.id],
        |row| row.get(0),
    )?;
    let history_content: Value = projection.cloned().map(Ok).unwrap_or_else(|| serde_json::from_str(&reference))?;
    let parent: Option<String> = tx.query_row(
        "SELECT head FROM branches WHERE id=?1",
        [&run.branch_id],
        |row| row.get(0),
    )?;
    let source = input.origin.history_source();
    let delivered_time = if source != HistorySource::User && input.mode == InputMode::NextRun {
        message_time.delivery_timestamp()?
    } else {
        None
    };
    let item = HistoryItem {
        run_id: run.id.clone(),
        id: input.id.clone(),
        thread_id: run.thread_id.clone(),
        parent,
        source,
        content: history_content,
        provider: None,
        delivered_time,
    };
    tx.execute(
        "INSERT INTO history(id,thread_id,parent,body,run_id) VALUES(?1,?2,?3,?4,?5)",
        params![item.id, item.thread_id, item.parent, encode(&item)?, run.id],
    )?;
    tx.execute(
        "UPDATE branches SET head=?2 WHERE id=?1",
        params![run.branch_id, item.id],
    )?;
    let mut input = input.clone();
    input.state = InputState::Delivered;
    input.run_id = Some(run.id.clone());
    input.revision += 1;
    let cursor = event(
        tx,
        &run.id,
        run.revision,
        if input.activation == InputActivation::Activating {
            "input.delivered"
        } else {
            "message.delivered"
        },
        json!({"input_id":input.id,"mode":input.mode}),
    )?;
    input.delivered_cursor = Some(cursor);
    write_input(tx, &input)?;
    ingress::delivered(tx, &input)?;
    if input.origin.history_source() == HistorySource::User { super::bot_work_events::user_input(tx, run, &input.id)?; }
    Ok(())
}
/// Called in the terminating Run's transaction, after releasing its branch execution owner.
pub(super) fn promote_next(tx: &Transaction<'_>, branch: &str, message_time: &crate::message_time::MessageTime) -> Result<Option<String>> {
    let active: Option<String> = tx.query_row(
        "SELECT active_run FROM branches WHERE id=?1",
        [branch],
        |row| row.get(0),
    )?;
    if active.is_some() {
        return Ok(None);
    }
    let passive = {
        let mut q = tx.prepare("SELECT body FROM input_queue WHERE branch_id=?1 AND origin='message' AND mode='next_run' AND state='queued' AND activation='passive'")?;
        let rows = q.query_map([branch], |r| r.get::<_, String>(0))?.collect::<std::result::Result<Vec<_>, _>>()?;
        rows
    };
    for raw in passive {
        let mut row: QueuedInputMetadata = serde_json::from_str(&raw)?;
        row.mode = InputMode::Boundary;
        row.revision += 1;
        write_input(tx, &row)?;
        event(tx, &row.id, row.revision, "message.queue_changed", json!({}))?;
    }
    loop {
        // Delegated requests acquire a Run through activation after source preparation.
        let raw:Option<String>=tx.query_row("SELECT body FROM input_queue WHERE branch_id=?1 AND mode='next_run' AND state='queued' AND run_id IS NOT NULL ORDER BY cursor LIMIT 1",[branch],|row|row.get(0)).optional()?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let mut input: QueuedInputMetadata = serde_json::from_str(&raw)?;
        let mut run: Run = record(
            tx,
            "runs",
            input
                .run_id
                .as_deref()
                .ok_or_else(|| RuntimeError::Invalid("queued Run is missing".into()))?,
        )?;
        if run.cancel_requested || run.state.terminal() {
            input.state = InputState::Cancelled;
            input.revision += 1;
            write_input(tx, &input)?;
            continue;
        }
        super::goals::bind_admission(tx, &run)?;
        super::activation::bind_pending(tx, &run)?;
        deliver(tx, &run, &input, message_time)?;
        run.revision += 1;
        put(tx, "runs", &run.id, &run)?;
        tx.execute(
            "UPDATE branches SET active_run=?2 WHERE id=?1",
            params![branch, run.id],
        )?;
        event(
            tx,
            &run.id,
            run.revision,
            "run.runnable",
            json!({"input_id":input.id}),
        )?;
        return Ok(Some(run.id));
    }
}

pub(super) fn has_boundary_inputs(db: &Connection, run_id: &str) -> Result<bool> {
    let run: Run = record(db, "runs", run_id)?;
    let mut q=db.prepare("SELECT body FROM input_queue WHERE branch_id=?2 AND state='queued' AND mode!='next_run' AND run_id=?1 AND activation='activating'")?;
    let rows = q.query_map(params![run_id,run.branch_id], |r| r.get::<_, String>(0))?;
    for raw in rows {
        let row: QueuedInputMetadata = serde_json::from_str(&raw?)?;
        if ingress::hold(db, &row, Some(&run))?.is_none() {
            return Ok(true);
        }
    }
    Ok(false)
}
pub(super) fn cancel_current(tx: &Transaction<'_>, run_id: &str) -> Result<()> {
    super::activation::cancel_run(tx, run_id)?;
    let inputs: Vec<QueuedInputMetadata> = {
        let mut statement = tx.prepare(
            "SELECT body FROM input_queue WHERE run_id=?1 AND state='queued' AND origin='user'",
        )?;
        let rows = statement.query_map([run_id], |row| row.get::<_, String>(0))?;
        let mut result = Vec::new();
        for row in rows {
            result.push(serde_json::from_str(&row?)?);
        }
        result
    };
    for mut input in inputs {
        input.state = InputState::Cancelled;
        input.revision += 1;
        write_input(tx, &input)?;
        event(
            tx,
            &input.id,
            input.revision,
            "input.cancelled",
            Value::Null,
        )?;
    }
    Ok(())
}
impl Catalog {
    pub fn is_queued_run(&self, run_id: &str) -> Result<bool> {
        Ok(self.db.query_row("SELECT EXISTS(SELECT 1 FROM input_queue WHERE run_id=?1 AND state='queued' AND mode='next_run')",[run_id],|row|row.get(0))?)
    }
}

#[path = "catalog_input_content.rs"]
mod bodies;
pub use bodies::{
    InputDeliveryPreparation, InputEditPreparation, PreparedInputDelivery, PreparedInputEdit,
    PreparedQueueInput, QueuePreparation, QueuedInputRead,
};
