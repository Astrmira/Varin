//! Content-free creation evidence outlives execution/history retirement. The Thread
//! remains the sole principal owner; these receipts never authorize new execution.
use super::*;

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE thread_creations(
        thread_id TEXT PRIMARY KEY REFERENCES threads(id),
        initial_branch_id TEXT,
        domain TEXT CHECK(domain IN ('public','summary','child','memory','calendar')),
        bot_id TEXT,
        identity_known INTEGER NOT NULL CHECK(identity_known IN (0,1)),
        CHECK(identity_known=0 OR (initial_branch_id IS NOT NULL AND domain IS NOT NULL)),
        CHECK(bot_id IS NULL OR domain='public' OR identity_known=0)
    );",
    )?;
    Ok(())
}

pub(super) fn record(
    tx: &Transaction<'_>,
    thread: &str,
    branch: &str,
    domain: &str,
    bot: Option<&str>,
) -> Result<()> {
    tx.execute("INSERT INTO thread_creations(thread_id,initial_branch_id,domain,bot_id,identity_known) VALUES(?1,?2,?3,?4,1)", params![thread,branch,domain,bot])?;
    Ok(())
}


pub(super) fn check_format(db: &Connection) -> Result<()> {
    db.prepare(
        "SELECT thread_id,initial_branch_id,domain,bot_id,identity_known FROM thread_creations",
    )?;
    let invalid: bool = db.query_row("SELECT
        EXISTS(SELECT 1 FROM threads t LEFT JOIN thread_creations c ON c.thread_id=t.id WHERE c.thread_id IS NULL)
        OR EXISTS(SELECT 1 FROM thread_creations c LEFT JOIN threads t ON t.id=c.thread_id
            LEFT JOIN branches b ON b.id=c.initial_branch_id LEFT JOIN bot_thread_bindings bot ON bot.thread_id=c.thread_id
            WHERE t.id IS NULL OR c.identity_known NOT IN (0,1)
            OR (c.initial_branch_id IS NOT NULL AND (b.id IS NULL OR b.thread_id!=c.thread_id))
            OR (c.identity_known=1 AND (c.initial_branch_id IS NULL OR c.domain IS NULL OR c.domain NOT IN ('public','summary','child','memory','calendar') OR c.bot_id IS NOT bot.bot_id))
            OR (c.bot_id IS NOT NULL AND c.bot_id IS NOT bot.bot_id))", [], |r| r.get(0))?;
    if invalid {
        return Err(RuntimeError::Invalid(
            "Thread creation identity is inconsistent; data was preserved".into(),
        ));
    }
    Ok(())
}


/// Validate even historical replay against the current sole principal owner and the
/// original direct Bot/branch/domain. Returning a receipt does not un-delete a Thread.
pub(super) fn validate_public(
    db: &Connection,
    thread: &str,
    branch: &str,
    bot: Option<&str>,
    principal: Option<&str>,
) -> Result<()> {
    if principals::thread(db, thread)?.as_deref() != principal {
        return Err(RuntimeError::Conflict("Thread principal changed".into()));
    }
    let (initial, domain, bound, known): (Option<String>,Option<String>,Option<String>,bool) = db.query_row(
        "SELECT initial_branch_id,domain,bot_id,identity_known FROM thread_creations WHERE thread_id=?1", [thread], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
    if bound.as_deref().is_some_and(|bound| Some(bound) != bot) {
        return Err(RuntimeError::Conflict("Thread Bot binding changed".into()));
    }
    if initial.as_deref().is_some_and(|initial| initial != branch) {
        return Err(RuntimeError::Conflict(
            "thread was created with another initial branch".into(),
        ));
    }
    let direct: Option<String> = db
        .query_row(
            "SELECT bot_id FROM bot_thread_bindings WHERE thread_id=?1",
            [thread],
            |r| r.get(0),
        )
        .optional()?;
    if direct != bound {
        return Err(RuntimeError::Conflict(
            "Thread creation and Bot binding disagree".into(),
        ));
    }
    let branch_owner: Option<String> = db
        .query_row(
            "SELECT thread_id FROM branches WHERE id=?1",
            [branch],
            |r| r.get(0),
        )
        .optional()?;
    if branch_owner.as_deref() != Some(thread) {
        return Err(RuntimeError::Conflict(
            "Thread initial branch has another owner".into(),
        ));
    }
    if !known {
        return Err(RuntimeError::IdentityUnavailable(thread.into()));
    }
    if domain.as_deref() != Some("public") || bound.as_deref() != bot {
        return Err(RuntimeError::Conflict(
            "Thread creation domain or Bot binding changed".into(),
        ));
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
) -> Result<()> {
    if let Some(principal) = principal {
        principals::validate(principal)?;
    }
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1)",
        [thread],
        |r| r.get(0),
    )?;
    if exists {
        return validate_public(tx, thread, branch, bot, principal);
    }
    if let Some(bot) = bot {
        if !bot::permitted(tx, bot, epoch)? {
            return Err(RuntimeError::RequestActivationHeld);
        }
    }
    threads::insert(tx, thread, branch, "public", bot)?;
    principals::assign_new(tx, thread, principal)?;
    if let Some(bot) = bot {
        tx.execute(
            "INSERT INTO bot_thread_bindings(thread_id,bot_id) VALUES(?1,?2)",
            params![thread, bot],
        )?;
    }
    tx.execute(
        "INSERT INTO branches(id,thread_id,head) VALUES(?1,?2,NULL)",
        params![branch, thread],
    )?;
    event(tx, thread, 1, "thread.created", json!({"branch_id":branch}))?;
    Ok(())
}

#[cfg(test)]
#[path = "catalog_identity_tests.rs"]
mod tests;
