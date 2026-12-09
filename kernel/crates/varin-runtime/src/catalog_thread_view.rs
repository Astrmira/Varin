//! One coherent Catalog view for a conversation. No Host-side RPC fan-out.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

/// Assistant item identities encode the UTF-8 byte length of the original request id.
pub(super) fn model_request_id(item: &HistoryItem) -> Option<String> {
    if item.source != HistorySource::Assistant {
        return None;
    }
    crate::execution::model_request_from_history_id(item.content.get("id")?.as_str()?).map(str::to_owned)
}
fn effectful(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some("dispatched" | "partial" | "confirmed" | "unknown")
    )
}

impl Catalog {
    pub fn thread_view(
        &self,
        thread_id: &str,
        branch_id: &str,
        history_limit: u32,
        after_head_id: Option<&str>,
    ) -> Result<Value> {
        self.thread_view_cancellable(thread_id, branch_id, history_limit, after_head_id, false, &|| {
            false
        })
    }

    /// Cancellation retires obsolete hydration work, not just the eventual response.
    /// The caller continues to own the request/transaction until this method returns.
    pub fn thread_view_cancellable(
        &self,
        thread_id: &str,
        branch_id: &str,
        history_limit: u32,
        after_head_id: Option<&str>,
        refresh_history_presentations: bool,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        let _publication = self.content.begin_read();
        let transaction = self.db.is_autocommit().then(|| self.db.unchecked_transaction()).transpose()?;
        let result = self.thread_view_in_snapshot(thread_id, branch_id, history_limit, after_head_id, refresh_history_presentations, cancelled);
        if let Some(transaction) = transaction {
            transaction.rollback()?;
            self.assert_read_epoch()?;
        }
        result
    }

    fn thread_view_in_snapshot(
        &self,
        thread_id: &str,
        branch_id: &str,
        history_limit: u32,
        after_head_id: Option<&str>,
        refresh_history_presentations: bool,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        let check = || {
            if cancelled() {
                Err(RuntimeError::DispatchCancelled)
            } else {
                Ok(())
            }
        };
        check()?;
        self.assert_read_epoch()?;
        let event_cursor = self.event_cursor()?;
        let thread = self.inspect_thread(thread_id)?;
        let branch = thread["branches"]
            .as_array()
            .and_then(|branches| {
                branches
                    .iter()
                    .find(|branch| branch["branch_id"].as_str() == Some(branch_id))
            })
            .ok_or_else(|| {
                RuntimeError::Invalid("Branch does not belong to the selected thread".into())
            })?;
        if history_limit == 0 {
            return Err(RuntimeError::Invalid(
                "History page size must be positive".into(),
            ));
        }
        let head = branch["head"].as_str().map(str::to_owned);
        let mut cursor = head.clone();
        let mut history = Vec::new();
        // The full current window supplies Operation receipts even when the history body is a delta.
        while history.len() < history_limit as usize {
            check()?;
            let Some(id) = cursor else {
                break;
            };
            let item: HistoryItem = record(&self.db, "history", &id)?;
            cursor = item.parent.clone();
            history.push(item);
        }
        history.reverse();
        let previous = cursor
            .as_ref()
            .and_then(|_| history.first())
            .map(|item| item.id.clone());
        let delta_start = after_head_id.and_then(|after| {
            if head.as_deref() == Some(after) {
                Some(history.len())
            } else if let Some(index) = history.iter().position(|item| item.id == after) {
                Some(index + 1)
            } else if cursor.as_deref() == Some(after) {
                Some(0)
            } else {
                None
            }
        });
        let start = delta_start.unwrap_or(0);
        let mut requests = BTreeSet::new();
        let mut retained_requests = Vec::new();
        let mut references = BTreeMap::<String, bool>::new();
        let mut bodies = Vec::with_capacity(history.len() - start);
        for (i, item) in history.into_iter().enumerate() {
            check()?;
            let (index, loaded) = self.content.history_view_references(&item, cancelled)?;
            if let Some((id, observer)) = index.operation {
                references.insert(id, observer);
            }
            if item.source == HistorySource::Assistant {
                if let Some(request) = index.request {
                    if i >= start || refresh_history_presentations {
                        if i < start {
                            retained_requests.push((item.id.clone(), request.clone()));
                        }
                        requests.insert(request);
                    }
                }
            }
            if i >= start {
                bodies.push(loaded.map_or_else(
                    || self.content.load_stored_history_item(item, cancelled), Ok,
                )?);
            }
        }
        let presentations = self
            .capture_model_presentations(&requests.into_iter().collect::<Vec<_>>(), false)?
            .load(cancelled)?
            .into_iter()
            .map(|view| (view.request_id.clone(), view))
            .collect::<BTreeMap<_, _>>();
        let history_presentations = retained_requests
            .into_iter()
            .filter_map(|(item, request)| presentations.get(&request).map(|view| (item, view)))
            .collect::<BTreeMap<_, _>>();
        let mut operations = self
            .active_thread_operations(thread_id, Some(branch_id))?
            .into_iter()
            .map(|operation| (operation.id.clone(), operation))
            .collect::<BTreeMap<_, _>>();
        let latest_run_id = branch.pointer("/latest_run/id").and_then(Value::as_str);
        for operation in self.extension_effect_operations(branch_id, latest_run_id)? {
            operations.entry(operation.id.clone()).or_insert(operation);
        }
        for (id, observer) in references {
            check()?;
            if operations.contains_key(&id) {
                continue;
            }
            let operation: Option<Operation> = optional_record(&self.db, "operations", &id)?;
            let Some(operation) = operation else {
                if observer {
                    continue;
                }
                return Err(RuntimeError::NotFound(id));
            };
            if observer
                && (operation.mcp_resource_subscription.is_none()
                    || !effectful(&serde_json::to_value(&operation.effect)?))
            {
                continue;
            }
            let run = self.run(&operation.run_id)?;
            if run.thread_id == thread_id && run.branch_id == branch_id {
                operations.insert(id, operation);
            }
        }
        let history = bodies
            .into_iter()
            .map(|item| {
                check()?;
                let request_id = model_request_id(&item);
                let mut value = serde_json::to_value(item)?;
                if let Some(presentation) = request_id.and_then(|id| presentations.get(&id)) {
                    value["modelRequest"] = serde_json::to_value(presentation)?;
                }
                Ok(value)
            })
            .collect::<Result<Vec<_>>>()?;
        let inputs = self
            .capture_queued_inputs(branch_id)?
            .into_iter()
            .map(|read| {
                check()?;
                read.load()
            })
            .collect::<Result<Vec<_>>>()?;
        let checkpoint = self
            .capture_active_checkpoint(branch_id)?
            .map(|read| {
                check()?;
                read.load()
            })
            .transpose()?;
        let jobs = self
            .capture_context_jobs(branch_id)?
            .into_iter()
            .map(|read| {
                check()?;
                let job = read.load()?;
                let run = self.run(&job.receipt.run_id)?;
                Ok(json!({"job":job,"run":run}))
            })
            .collect::<Result<Vec<_>>>()?;
        check()?;
        let followups = self
            .followups(thread_id)?
            .into_iter()
            .filter(|item| item.branch_id == branch_id)
            .collect::<Vec<_>>();
        let goals = self
            .capture_goals(thread_id)?
            .into_iter()
            .map(|read| {
                check()?;
                read.load()
            })
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .filter(|item| item.branch_id == branch_id)
            .collect::<Vec<_>>();
        let mut directory = self
            .capture_family_read(thread_id, None, None)?
            .list_page_in(
                &self.db,
                false,
                family::FamilyListQuery {
                    parent_thread_id: Some(thread_id.into()),
                    parent_branch_id: Some(branch_id.into()),
                    scope: Some("current".into()),
                    archived: Some("include".into()),
                    ..Default::default()
                },
                true,
                cancelled,
            )?;
        let mut children = Vec::new();
        let mut child_executions = Vec::new();
        let mut child_activity = serde_json::Map::new();
        let mut visible_children = BTreeSet::new();
        for member in &directory.members {
            check()?;
            if member.parent_thread_id.as_deref() != Some(thread_id) {
                continue;
            }
            let (Some(operation_id), Some(execution_id)) =
                (&member.operation_id, &member.latest_execution_id)
            else {
                continue;
            };
            let child = self.child_task(operation_id)?;
            if child.parent_branch_id != branch_id {
                continue;
            }
            let execution = self.delegated_execution(execution_id)?;
            if execution.state() == "ready" {
                if let Some(receipt) = &execution.receipt {
                    let run = self.run(&receipt.run_id)?;
                    let launch = self
                        .capture_launch(&run.id)?
                        .map(|read| {
                            check()?;
                            read.load()
                        })
                        .transpose()?;
                    let activity = if let Some(launch) = launch
                        .as_ref()
                        .filter(|launch| launch.preparation_failure.is_some())
                    {
                        json!({"state":"preparation_failed", "reason":launch.preparation_failure_detail.as_ref().or(launch.preparation_failure.as_ref())})
                    } else if run
                        .waiting_on
                        .as_deref()
                        .is_some_and(|wait| wait.starts_with("preparation:"))
                    {
                        json!({"state":"preparing"})
                    } else if matches!(
                        run.state,
                        RunState::Completed | RunState::Failed | RunState::Cancelled
                    ) {
                        json!({"state":"settling"})
                    } else if run.state == RunState::Waiting
                        && launch.as_ref().is_some_and(|launch| launch.pause.is_some())
                    {
                        json!({"state":"waiting"})
                    } else {
                        json!({"state":"running"})
                    };
                    child_activity.insert(execution.execution_id.clone(), activity);
                }
            }
            visible_children.insert(child.child_thread_id.clone());
            check()?;
            children.push(self.capture_child_read(child).load()?);
            check()?;
            child_executions.push(self.capture_delegated_execution(execution)?.load()?);
        }
        directory
            .members
            .retain(|member| visible_children.contains(&member.thread_id));
        let mut delegated_executions = Vec::new();
        if let Some(child) = self.child_task_for_thread(thread_id)? {
            if child.child_branch_id == branch_id {
                for execution in self.delegated_executions(Some(&child.operation_id))? {
                    check()?;
                    delegated_executions.push(self.capture_delegated_execution(execution)?.load()?);
                }
            }
        }
        check()?;
        let active_run = branch["active_run_id"]
            .as_str()
            .map(|id| self.run(id))
            .transpose()?;
        let latest_run = branch
            .get("latest_run")
            .filter(|value| !value.is_null())
            .map(|value| serde_json::from_value::<Run>(value.clone()))
            .transpose()?;
        let shown_run = active_run.as_ref().or(latest_run.as_ref());
        let model_activity = active_run.as_ref()
            .map(|run| super::generation::read_model_activity(&self.db, run, self.epoch))
            .transpose()?.flatten();
        let run_failure = shown_run
            .filter(|run| run.state == RunState::Failed)
            .map(|run| {
                check()?;
                self.run_failure(&run.id)
            })
            .transpose()?
            .flatten();
        let launch = shown_run
            .map(|run| self.capture_launch(&run.id))
            .transpose()?
            .flatten()
            .map(|read| {
                check()?;
                read.load()
            })
            .transpose()?;
        let model_selection = shown_run
            .map(|run| {
                check()?;
                self.model_selections(&run.id)
                    .and_then(|value| Ok(serde_json::to_value(value)?))
            })
            .transpose()?
            .unwrap_or_else(|| json!({"desired":null,"active":null}));
        let policy_selection = shown_run
            .filter(|_| launch.is_some())
            .map(|run| {
                check()?;
                self.policy_selections(&run.id)?.load()
            })
            .transpose()?;
        let mut history_page = json!({"head":head,"previous":previous});
        if delta_start.is_some() {
            history_page["afterHeadId"] = json!(after_head_id);
        }
        let operations = operations
            .into_values()
            .map(|operation| {
                check()?;
                self.capture_operation_read(operation).load()
            })
            .collect::<Result<Vec<_>>>()?;
        check()?;
        let harness_review = active_run.as_ref().map(|run| self.harness_review_required(run)).transpose()?.unwrap_or(false);
        Ok(
            json!({"identity":{"runtime":"agent","threadId":thread_id,"branchId":branch_id},
            "eventCursor":event_cursor,"thread":thread,"history":history,"historyPage":history_page,"historyPresentations":history_presentations,
            "inputs":inputs,"operations":operations,
            "context":{"checkpoint":checkpoint,"jobs":jobs},"followups":followups,"goals":goals,
            "children":children,"childExecutions":child_executions,"childDirectory":directory,"childActivity":child_activity,
            "delegatedExecutions":delegated_executions,"activeRun":active_run,"harnessReview":harness_review,"modelActivity":model_activity,"runFailure":run_failure,
            "launch":launch,"modelSelection":model_selection,"policySelection":policy_selection}),
        )
    }
}
