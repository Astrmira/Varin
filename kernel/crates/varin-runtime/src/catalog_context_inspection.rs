//! Immutable ancestry summaries are cached by branch head; mutable usage receipts are not.
use super::*;
use std::cell::RefCell;

#[derive(Clone, Default)]
struct Summary {
    counts: [u64; 4],
    latest: Option<String>,
    context: Option<String>,
}
#[derive(Default)]
struct BranchCache {
    branch: String,
    head: Option<String>,
    summary: Summary,
    composition: Option<(String, Value)>,
}
/// Each WAL reader reuses its last inspection. Visiting historical conversations
/// cannot accumulate a permanent copy of every branch's latest composition.
#[derive(Default)]
pub(super) struct InspectionCache(RefCell<Option<BranchCache>>);

impl Catalog {
    pub fn context_inspection(&self, branch_id: &str, head_id: Option<&str>) -> Result<Value> {
        let _publication = self.content.begin_publication();
        let _transaction = self
            .db
            .is_autocommit()
            .then(|| self.db.unchecked_transaction())
            .transpose()?;
        let current_head = self.head(branch_id)?;
        // A cached cut is not authority over another branch. Validate the selected head against
        // today's immutable ancestry; the usual current-head case is constant time.
        let mut selected = current_head;
        if let Some(head) = head_id {
            while selected.as_deref() != Some(head) {
                let id = selected.ok_or_else(|| {
                    RuntimeError::Conflict("history anchor is no longer on this branch".into())
                })?;
                selected =
                    self.db
                        .query_row("SELECT parent FROM history WHERE id=?1", [&id], |r| {
                            r.get(0)
                        })?;
            }
        }
        let checkpoint_id: Option<String> = self
            .db
            .query_row(
                "SELECT checkpoint_id FROM active_contexts WHERE branch_id=?1",
                [branch_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(head_id) = head_id else {
            return Ok(
                json!({"head":null,"counts":{"total":0,"user":0,"assistant":0,"tool":0},
                "latestRequest":null,"contextRequest":null,"checkpointId":checkpoint_id}),
            );
        };
        let previous = self.context_inspections.0.take().filter(|entry| entry.branch == branch_id)
            .unwrap_or_default();
        let mut summary = Summary::default();
        let mut past_compaction = false;
        let mut ancestry = self.db.prepare_cached("WITH RECURSIVE lineage(id,parent,source) AS (
            SELECT id,parent,json_extract(body,'$.source') FROM history WHERE id=?1
            UNION ALL SELECT h.id,h.parent,json_extract(h.body,'$.source') FROM history h
                JOIN lineage ON h.id=lineage.parent WHERE lineage.id IS NOT ?2)
            SELECT id,source FROM lineage")?;
        let mut rows = ancestry.query(params![head_id, previous.head])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            if previous.head.as_ref() == Some(&id) {
                for (count, prior) in summary.counts.iter_mut().zip(previous.summary.counts) {
                    *count += prior;
                }
                if summary.latest.is_none() {
                    summary.latest = previous.summary.latest;
                    if !past_compaction { summary.context = previous.summary.context; }
                }
                break;
            }
            summary.counts[0] += 1;
            match row.get_ref(1)?.as_str().map_err(|e| RuntimeError::Invalid(e.to_string()))? {
                "user" => summary.counts[1] += 1,
                "assistant" => {
                    summary.counts[2] += 1;
                    if summary.latest.is_none() {
                        if !past_compaction { summary.context = Some(id.clone()); }
                        summary.latest = Some(id);
                    }
                }
                "tool" => summary.counts[3] += 1,
                "compaction" => past_compaction = true,
                _ => {}
            }
        }
        let latest_item = summary
            .latest
            .as_ref()
            .map(|id| {
                record::<HistoryItem>(&self.db, "history", id)
                    .and_then(|item| self.content.hydrate_history(item))
            })
            .transpose()?;
        let request_id = latest_item
            .as_ref()
            .and_then(super::thread_view::model_request_id);
        let known_composition = previous.composition.filter(|(id, _)| Some(id) == request_id.as_ref());
        let mut presentation = request_id
            .as_ref()
            .map(|id| {
                self.capture_model_presentations(&[id.clone()], known_composition.is_none())?
                    .load(&|| false)
                    .map(|views| views.into_iter().next())
            })
            .transpose()?
            .flatten()
            .map(serde_json::to_value)
            .transpose()?;
        if let (Some(value), Some((_, context))) = (&mut presentation, &known_composition) {
            value["context"] = context.clone();
        }
        let composition = request_id.zip(
            presentation
                .as_ref()
                .and_then(|value| value.get("context"))
                .cloned(),
        );
        self.context_inspections.0.replace(Some(BranchCache {
            branch: branch_id.into(), head: Some(head_id.into()), summary: summary.clone(), composition,
        }));
        let mut context = (summary.context == summary.latest)
            .then(|| presentation.clone())
            .flatten();
        if let Some(request_checkpoint) = context
            .as_ref()
            .and_then(|value| value.get("context"))
            .and_then(|value| value.get("checkpointId"))
        {
            if request_checkpoint != &json!(checkpoint_id) {
                context = None;
            }
        }
        let mut inspection = json!({"head":head_id,"counts":{"total":summary.counts[0],"user":summary.counts[1],"assistant":summary.counts[2],"tool":summary.counts[3]},
            "latestRequest":presentation,"contextRequest":context,"checkpointId":checkpoint_id});
        if let Some(usage) = harness_threads::recorded_context(&self.db, branch_id, head_id)? {
            inspection["harnessContextUsage"] = usage;
        }
        Ok(inspection)
    }
}
