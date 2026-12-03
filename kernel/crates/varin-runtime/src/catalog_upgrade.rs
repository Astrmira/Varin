//! One-time conversion at the Catalog open boundary.
use super::*;

pub(super) const OLDEST_DIRECT_FORMAT: i64 = 102;

pub(super) fn apply(db: &mut Connection, from: i64) -> Result<()> {
    apply_before_commit(db, from, |_| Ok(()))
}

fn apply_before_commit(
    db: &mut Connection,
    from: i64,
    before_commit: impl FnOnce(&Transaction<'_>) -> Result<()>,
) -> Result<()> {
    let result = (|| {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version = inspect_catalog_format(&tx)?;
        if version != from {
            return Err(RuntimeError::Conflict(
                "catalog generation changed before upgrade".into(),
            ));
        }

        // 103 changed the representation for new history references. Existing
        // immutable references keep their original body and are indexed on read.
        if version < 104 {
            external::inputs::upgrade(&tx)?;
        }
        if version < 105 {
            extension_effect_rules::initialize(&tx)?;
        }

        check_catalog_schema(&tx, FORMAT)?;
        tx.pragma_update(None, "user_version", FORMAT)?;
        event(
            &tx,
            "catalog",
            FORMAT as u64,
            "catalog.upgraded",
            json!({ "from": from, "to": FORMAT }),
        )?;
        before_commit(&tx)?;
        tx.commit()?;
        Ok(())
    })();
    result.map_err(|source| RuntimeError::Upgrade {
        from,
        to: FORMAT,
        source: Box::new(source),
    })
}

#[cfg(test)]
#[path = "catalog_upgrade_tests.rs"]
mod tests;
