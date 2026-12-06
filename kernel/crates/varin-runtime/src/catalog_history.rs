//! Bounded immutable-history views. Bodies remain in the existing content store.
use super::*;
use serde::Deserialize;
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryReference {
    pub run_id: String,
    pub id: String,
    pub thread_id: String,
    pub parent: Option<String>,
    pub source: HistorySource,
    pub content_ref: String,
}
impl TryFrom<HistoryItem> for HistoryReference {
    type Error = RuntimeError;
    fn try_from(item: HistoryItem) -> Result<Self> {
        let content_ref = item
            .content
            .get("content_object")
            .and_then(Value::as_str)
            .ok_or_else(|| RuntimeError::Invalid("history content reference missing".into()))?
            .to_string();
        Ok(Self {
            run_id: item.run_id,
            id: item.id,
            thread_id: item.thread_id,
            parent: item.parent,
            source: item.source,
            content_ref,
        })
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryPage {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub boundary_reset: bool,
    pub head: Option<String>,
    pub items: Vec<HistoryReference>,
    pub previous: Option<String>,
}
pub struct HistoryBodyRead {
    reader: super::reads::CatalogReadSource,
    content: crate::content::ContentStore,
    reference: Value,
    _publication: crate::content::ContentPublication,
}
impl HistoryBodyRead {
    pub fn chunk(self, index: usize) -> Result<crate::content::ContentChunk> {
        let chunk = self.content.load_chunk(&self.reference, index)?;
        self.reader.checkout()?;
        Ok(chunk)
    }
}
impl Catalog {
    /// Synchronous fixture convenience. Public commands capture under Catalog, then load on a reader.
    pub fn history_page(
        &self,
        branch_id: &str,
        head_id: Option<&str>,
        before_id: Option<&str>,
        limit: u32,
    ) -> Result<HistoryPage> {
        self.history_page_since(branch_id, head_id, before_id, None, limit, &|| false)
    }
    pub fn capture_history_page(&self, branch_id: &str) -> Result<HistoryPageRead> {
        let publication = self.content.begin_read();
        Ok(HistoryPageRead {
            head: self.head(branch_id)?,
            reader: self.read_source(),
            _publication: publication,
        })
    }

    pub fn history_body_reader(&self, item_id: &str) -> Result<HistoryBodyRead> {
        let publication = self.content.begin_read();
        let item: HistoryItem = record(&self.db, "history", item_id)?;
        Ok(HistoryBodyRead {
            reader: self.read_source(),
            content: self.content.clone(),
            _publication: publication,
            reference: item.content,
        })
    }
    /// Use the caller's WAL snapshot and reader connection. A standalone caller
    /// owns that snapshot and checks the epoch before and after releasing it.
    pub fn history_page_since(
        &self,
        branch_id: &str,
        head_id: Option<&str>,
        before_id: Option<&str>,
        after_id: Option<&str>,
        limit: u32,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<HistoryPage> {
        let _publication = self.content.begin_read();
        let tx = self
            .db
            .is_autocommit()
            .then(|| self.db.unchecked_transaction())
            .transpose()?;
        let result = self.assert_read_epoch().and_then(|_| {
            query_history_page(
                &self.db, self.head(branch_id)?, head_id, before_id, after_id, limit, cancelled,
            )
        });
        if let Some(tx) = tx {
            tx.rollback()?;
            self.assert_read_epoch()?;
        }
        result
    }

    /// Only use within read_snapshot: the outer owner performs the post-release check.
    pub fn history_chunk_in_snapshot(&self, item_id: &str, index: usize) -> Result<crate::content::ContentChunk> {
        if self.db.is_autocommit() {
            return self.history_body_reader(item_id)?.chunk(index);
        }
        let item: HistoryItem = record(&self.db, "history", item_id)?;
        self.content.load_chunk(&item.content, index)
    }

    pub fn active_thread_operations(
        &self,
        thread_id: &str,
        branch_id: Option<&str>,
    ) -> Result<Vec<Operation>> {
        // The attention predicate is an indexed superset. Keep this view's original narrower
        // predicate too: a terminal unknown effect alone is not an active operation here.
        let mut statement=self.db.prepare_cached(&format!("SELECT o.body FROM operations o JOIN runs r ON r.id=o.run_id JOIN branches b ON b.id=r.branch_id WHERE b.thread_id=?1 AND (?2 IS NULL OR b.id=?2) AND {} AND (json_extract(o.body,'$.phase')!='terminal' OR json_extract(o.body,'$.outcome')='indeterminate' OR (json_extract(o.body,'$.mcp_resource_subscription') IS NOT NULL AND (json_extract(o.body,'$.cancel_requested')=0 OR json_extract(o.body,'$.mcp_resource_subscription.localReleased')=0))) ORDER BY o.id", super::attention::OPEN_OPERATION))?;
        let rows =
            statement.query_map(params![thread_id, branch_id], |row| row.get::<_, String>(0))?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }
}

pub struct HistoryPageRead {
    head: Option<String>,
    reader: super::reads::CatalogReadSource,
    _publication: crate::content::ContentPublication,
}
impl HistoryPageRead {
    pub fn load(
        self,
        head_id: Option<&str>,
        before_id: Option<&str>,
        limit: u32,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<HistoryPage> {
        self.load_since(head_id, before_id, None, limit, cancelled)
    }

    pub fn load_since(
        self,
        head_id: Option<&str>,
        before_id: Option<&str>,
        after_id: Option<&str>,
        limit: u32,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<HistoryPage> {
        if cancelled() {
            return Err(RuntimeError::DispatchCancelled);
        }
        self.reader.snapshot(|db| {
            query_history_page(db, self.head, head_id, before_id, after_id, limit, cancelled)
        })
    }
}
const HISTORY_PARENT_QUERY: &str = "SELECT parent FROM history WHERE id=?1";

fn history_parent(statement: &mut rusqlite::Statement<'_>, key: &str) -> Result<Option<String>> {
    statement.query_row([key], |row| row.get(0)).optional()?
        .ok_or_else(|| RuntimeError::NotFound(key.into()))
}

fn query_history_page(
    db: &Connection,
    current: Option<String>,
    head_id: Option<&str>,
    before_id: Option<&str>,
    after_id: Option<&str>,
    limit: u32,
    cancelled: &dyn Fn() -> bool,
) -> Result<HistoryPage> {
    if limit == 0 || limit > 256 {
        return Err(RuntimeError::Invalid(
            "history page size must be between 1 and 256".into(),
        ));
    }
    let mut cursor = current.clone();
    // Ancestry is an original Catalog relation. Traverse it without repeatedly decoding
    // unrelated history metadata; only the returned page needs complete references.
    let mut parents = db.prepare_cached(HISTORY_PARENT_QUERY)?;
    if let Some(anchor) = head_id {
        while cursor.as_deref() != Some(anchor) {
            if cancelled() {
                return Err(RuntimeError::DispatchCancelled);
            }
            let key = cursor.ok_or_else(|| {
                RuntimeError::Conflict("history anchor is no longer on this branch".into())
            })?;
            cursor = history_parent(&mut parents, &key)?;
        }
    }
    let head = cursor.clone();
    if let Some(before) = before_id {
        loop {
            if cancelled() {
                return Err(RuntimeError::DispatchCancelled);
            }
            let key = cursor.ok_or_else(|| {
                RuntimeError::Conflict("history cursor is not on the anchored view".into())
            })?;
            if after_id == Some(key.as_str()) {
                return Err(RuntimeError::Conflict("history cursor precedes the selected incremental boundary".into()));
            }
            cursor = history_parent(&mut parents, &key)?;
            if key == before {
                break;
            }
        }
    }
    let mut items = Vec::new();
    let mut reached_after = after_id.is_none();
    let mut references = db.prepare_cached("SELECT body FROM history WHERE id=?1")?;
    while items.len() < (limit as usize) {
        if cancelled() {
            return Err(RuntimeError::DispatchCancelled);
        }
        let Some(key) = cursor else {
            break;
        };
        if after_id == Some(key.as_str()) { reached_after = true; cursor = None; break; }
        let raw: String = references.query_row([&key], |row| row.get(0)).optional()?
            .ok_or_else(|| RuntimeError::NotFound(key.clone()))?;
        let item: HistoryItem = serde_json::from_str(&raw)?;
        cursor = item.parent.clone();
        items.push(HistoryReference::try_from(item)?);
    }
    items.reverse();
    let boundary_reset = cursor.is_none() && !reached_after;
    let previous = if cursor.is_some() && cursor.as_deref() != after_id {
        items.first().map(|item| item.id.clone())
    } else {
        None
    };
    if cancelled() {
        return Err(RuntimeError::DispatchCancelled);
    }
    Ok(HistoryPage {
        boundary_reset,
        head,
        items,
        previous,
    })
}

/// A typed Bot provenance read; the branch is a visibility witness, not source identity.
pub struct BotHistoryRead {
    reader: super::reads::CatalogReadSource,
    content: crate::content::ContentStore,
    bot_id: String,
    principal: Option<Option<String>>,
    thread_id: String,
    branch_id: String,
    head_id: String,
    item_id: String,
    _publication: crate::content::ContentPublication,
}
impl Catalog {
    pub fn capture_bot_history(&self, bot_id: &str, thread_id: &str, branch_id: &str, head_id: &str, item_id: &str) -> Result<BotHistoryRead> {
        self.capture_bot_history_scoped(bot_id,thread_id,branch_id,head_id,item_id,None)
    }
    pub fn capture_bot_history_scoped(&self, bot_id: &str, thread_id: &str, branch_id: &str, head_id: &str, item_id: &str, principal: Option<Option<String>>) -> Result<BotHistoryRead> {
        let publication = self.content.begin_read();
        if let Some(principal)=&principal { if !self.db.query_row("SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND principal_id IS ?2)", params![thread_id,principal], |r|r.get::<_,bool>(0))? { return Err(RuntimeError::Conflict("History source is outside this principal".into())); } }
        if (self.bot_for_thread(thread_id)?.as_deref() != Some(bot_id)
            && !super::bot_work::linked(&self.db, &super::bot_work::entry(&self.db, bot_id)?, thread_id, Some(branch_id), false, true)?) || self.branch_thread_id(branch_id)? != thread_id {
            return Err(RuntimeError::Conflict("History source is outside this Bot".into()));
        }
        Ok(BotHistoryRead { reader: self.read_source(), content: self.content.clone(),
            principal, bot_id: bot_id.into(), thread_id: thread_id.into(), branch_id: branch_id.into(), head_id: head_id.into(), item_id: item_id.into(),
            _publication: publication })
    }
}
impl BotHistoryRead {
    pub fn load(self, cancelled: &dyn Fn() -> bool) -> Result<HistoryItem> {
        let id = self.item_id.clone();
        self.load_many(&[id], cancelled)?.pop().ok_or_else(|| RuntimeError::Invalid("Bot history item missing".into()))
    }
    pub fn load_many(self, ids: &[String], cancelled: &dyn Fn() -> bool) -> Result<Vec<HistoryItem>> {
        use std::collections::{BTreeSet, BTreeMap};
        let mut remaining: BTreeSet<_> = ids.iter().map(String::as_str).collect();
        let mut items = BTreeMap::new();
        let db = self.reader.checkout()?;
        db.execute_batch("BEGIN")?;
        if let Some(principal)=&self.principal { if !db.query_row("SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND principal_id IS ?2)", params![self.thread_id,principal], |r|r.get::<_,bool>(0))? { return Err(RuntimeError::Conflict("History source principal changed".into())); } }
        if super::bot::thread_bot(&db, &self.thread_id)?.as_deref() != Some(&self.bot_id)
            && !super::bot_work::linked(&db, &super::bot_work::entry(&db, &self.bot_id)?, &self.thread_id, Some(&self.branch_id), false, true)? {
            return Err(RuntimeError::Conflict("History source Bot changed".into()));
        }
        let (thread, mut cursor): (String, Option<String>) = db.query_row("SELECT thread_id,head FROM branches WHERE id=?1", [&self.branch_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        if thread != self.thread_id { return Err(RuntimeError::Conflict("History witness belongs to another Thread".into())); }
        let mut witnessed = false;
        let mut parents = db.prepare_cached(HISTORY_PARENT_QUERY)?;
        while !remaining.is_empty() {
            if cancelled() {
                return Err(RuntimeError::DispatchCancelled);
            }
            let key = cursor.ok_or_else(|| {
                RuntimeError::Conflict("History item is not an ancestor of the selected head".into())
            })?;
            if key == self.head_id {
                witnessed = true;
            }
            if witnessed && remaining.remove(key.as_str()) {
                let item: HistoryItem = record(&db, "history", &key)?;
                if item.thread_id != self.thread_id {
                    return Err(RuntimeError::Conflict("History item owner changed".into()));
                }
                items.insert(key.clone(), self.content.hydrate_history(item)?);
            }
            cursor = history_parent(&mut parents, &key)?;
        }
        drop(parents);
        if cancelled() { return Err(RuntimeError::DispatchCancelled); }
        let current = self.reader.checkout()?;
        if super::bot::thread_bot(&current, &self.thread_id)?.as_deref() != Some(&self.bot_id)
            && !super::bot_work::linked(&current, &super::bot_work::entry(&current, &self.bot_id)?, &self.thread_id, Some(&self.branch_id), false, true)? {
            return Err(RuntimeError::Conflict("History source Bot changed".into()));
        }
        Ok(ids.iter().filter_map(|id| items.get(id).cloned()).collect())
    }
}
