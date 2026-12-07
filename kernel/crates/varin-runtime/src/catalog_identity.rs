//! Immutable Thread creation, kind and inherited Bot ownership.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadKind {
    Conversation,
    BotSession,
    BotGroup,
    Child,
    CodeRetrieval,
    Summary,
    Memory,
    Calendar,
    Unknown,
}
impl ThreadKind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Conversation => "conversation",
            Self::BotSession => "bot_session",
            Self::BotGroup => "bot_group",
            Self::Child => "child",
            Self::CodeRetrieval => "code_retrieval",
            Self::Summary => "summary",
            Self::Memory => "memory",
            Self::Calendar => "calendar",
            Self::Unknown => "unknown",
        }
    }
    pub(super) fn hidden(self) -> bool {
        matches!(self, Self::CodeRetrieval | Self::Summary | Self::Memory)
    }
}
pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE thread_creations(
            thread_id TEXT PRIMARY KEY REFERENCES threads(id),
            initial_branch_id TEXT,
            kind TEXT NOT NULL CHECK(kind IN ('conversation','bot_session','bot_group','child','code_retrieval','summary','memory','calendar','unknown')),
            owner_bot_id TEXT,
            owner_session_thread_id TEXT,
            CHECK(kind='unknown' OR initial_branch_id IS NOT NULL),
            CHECK(owner_session_thread_id IS NULL OR owner_bot_id IS NOT NULL)
        );
        CREATE INDEX thread_creations_owner ON thread_creations(owner_bot_id,kind);
        CREATE VIEW direct_bot_threads AS
            SELECT thread_id,owner_bot_id AS bot_id,kind,rowid AS creation_order FROM thread_creations
            WHERE kind IN ('bot_session','bot_group');",
    )?;
    Ok(())
}

pub(super) fn kind(db: &Connection, thread: &str) -> Result<ThreadKind> {
    let value: String = db.query_row("SELECT kind FROM thread_creations WHERE thread_id=?1", [thread], |r| r.get(0))
        .optional()?.ok_or_else(|| RuntimeError::NotFound(thread.into()))?;
    Ok(serde_json::from_value(Value::String(value))?)
}

pub(super) fn require_known(db: &Connection, thread: &str) -> Result<()> {
    if kind(db, thread)? == ThreadKind::Unknown {
        return Err(RuntimeError::Conflict("This conversation was created by an older version and its ownership is unavailable. Start a new conversation to continue.".into()));
    }
    Ok(())
}

pub(super) fn record(
    tx: &Transaction<'_>,
    thread: &str,
    branch: &str,
    kind: ThreadKind,
    inherited: Option<bot::ThreadOwner>,
) -> Result<()> {
    let owner = inherited.as_ref().map(|owner| owner.bot_id.as_str());
    let session = inherited.as_ref().and_then(|owner| owner.session_thread_id.as_deref());
    tx.execute("INSERT INTO thread_creations(thread_id,initial_branch_id,kind,owner_bot_id,owner_session_thread_id) VALUES(?1,?2,?3,?4,?5)",
        params![thread,branch,kind.as_str(),owner,session])?;
    Ok(())
}

pub(super) fn check_format(db: &Connection) -> Result<()> {
    db.prepare("SELECT initial_branch_id,kind,owner_bot_id,owner_session_thread_id FROM thread_creations")?;
    db.prepare("SELECT thread_id,bot_id,kind FROM direct_bot_threads")?;
    let invalid: bool = db.query_row("SELECT EXISTS(
        SELECT 1 FROM threads t LEFT JOIN thread_creations c ON c.thread_id=t.id
        LEFT JOIN branches b ON b.id=c.initial_branch_id WHERE c.thread_id IS NULL
          OR (c.initial_branch_id IS NOT NULL AND (b.id IS NULL OR b.thread_id!=t.id))
    )", [], |r| r.get(0))?;
    if invalid {
        return Err(RuntimeError::Invalid("Thread creation identity is inconsistent; data was preserved".into()));
    }
    Ok(())
}

fn public_kind(bot: Option<&str>, group: bool) -> ThreadKind {
    match (bot, group) {
        (Some(_), true) => ThreadKind::BotGroup,
        (Some(_), false) => ThreadKind::BotSession,
        (None, _) => ThreadKind::Conversation,
    }
}

/// Validate even historical replay against the current principal and the original
/// direct Bot, initial branch and kind. A receipt never un-deletes a conversation.
pub(super) fn validate_public(
    db: &Connection,
    thread: &str,
    branch: &str,
    bot: Option<&str>,
    principal: Option<&str>,
    group: bool,
) -> Result<()> {
    if principals::thread(db, thread)?.as_deref() != principal {
        return Err(RuntimeError::Conflict("Thread principal changed".into()));
    }
    let (initial, kind, bound): (Option<String>,String,Option<String>) = db.query_row(
        "SELECT initial_branch_id,kind,owner_bot_id FROM thread_creations WHERE thread_id=?1",
        [thread], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    if bound.as_deref().is_some_and(|bound| Some(bound) != bot) {
        return Err(RuntimeError::Conflict("Thread Bot binding changed".into()));
    }
    if initial.as_deref().is_some_and(|initial| initial != branch)
        || !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM branches WHERE id=?1 AND thread_id=?2)",
            params![branch,thread], |r|r.get::<_,bool>(0))? {
        return Err(RuntimeError::Conflict("Thread initial branch has another owner".into()));
    }
    if kind == ThreadKind::Unknown.as_str() {
        return Err(RuntimeError::IdentityUnavailable(thread.into()));
    }
    if kind != public_kind(bot, group).as_str() || bound.as_deref() != bot {
        return Err(RuntimeError::Conflict("Thread creation kind or Bot binding changed".into()));
    }
    Ok(())
}

pub(super) fn create_public(
    tx: &Transaction<'_>,
    thread: &str,
    branch: &str,
    bot: Option<&str>,
    principal: Option<&str>,
    epoch: u64,
    group: bool,
) -> Result<()> {
    if let Some(principal) = principal {
        principals::validate(principal)?;
    }
    let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1)",
        [thread], |r| r.get(0))?;
    if exists {
        return validate_public(tx, thread, branch, bot, principal, group);
    }
    if let Some(bot) = bot {
        if !bot::permitted(tx, bot, epoch)? {
            return Err(RuntimeError::RequestActivationHeld);
        }
    }
    threads::insert(tx, thread, branch, public_kind(bot, group),
        bot.map(|bot_id| bot::ThreadOwner { bot_id: bot_id.into(), session_thread_id: Some(thread.into()) }))?;
    principals::assign_new(tx, thread, principal)?;
    tx.execute("INSERT INTO branches(id,thread_id,head) VALUES(?1,?2,NULL)", params![branch, thread])?;
    event(tx, thread, 1, "thread.created", json!({"branch_id":branch}))?;
    Ok(())
}

#[cfg(test)]
#[path = "catalog_identity_tests.rs"]
mod tests;
