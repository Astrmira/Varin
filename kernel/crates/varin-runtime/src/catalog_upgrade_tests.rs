use super::*;
use crate::test_submission::InputAdmission;

struct Fixture(std::path::PathBuf);

impl Fixture {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("varin-catalog-upgrade-{}", Uuid::new_v4())))
    }

    fn raw(&self) -> Connection {
        Connection::open(self.0.join("conversation.sqlite")).unwrap()
    }

    fn with_history() -> Self {
        let fixture = Self::new();
        let mut db = Catalog::open(&fixture.0).unwrap();
        db.create_thread("thread", "main").unwrap();
        db.submit(&SubmitInput {
            key: "original-input".into(),
            thread_id: "thread".into(),
            branch_id: "main".into(),
            expected_head: None,
            input: json!({"text":"Original history"}),
            configuration: json!({}),
        }).unwrap();
        fixture
    }

    fn restore_upgrade_boundary(&self, version: i64) {
        let db = self.raw();
        restore_thread_identity_layout(&db);
        if version < 104 {
            external::inputs::restore_legacy_layout(&db);
        } else if version < 105 {
            db.execute_batch("DROP TABLE extension_effect_rules").unwrap();
        }
        db.pragma_update(None, "user_version", version).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn original_history(db: &Connection) -> String {
    db.query_row("SELECT body FROM history", [], |row| row.get(0)).unwrap()
}

#[test]
fn direct_formats_upgrade_with_original_history_intact() {
    for version in [102, 103, 104, 106] {
        let fixture = Fixture::with_history();
        fixture.restore_upgrade_boundary(version);
        let expected = original_history(&fixture.raw());

        assert_eq!(format_preflight(&fixture.0).unwrap()["status"], "upgrade");
        let db = Catalog::open(&fixture.0).unwrap();
        assert_eq!(inspect_catalog_format(&db.db).unwrap(), FORMAT);
        assert_eq!(original_history(&db.db), expected);
        assert_eq!(db.history("main").unwrap().len(), 1);
    }
}

#[test]
fn version_105_removes_forgetting_filters_and_preserves_isolation_fences() {
    let fixture = Fixture::with_history();
    let content = crate::content::ContentStore::open(fixture.0.join("content")).unwrap();
    let db = fixture.raw();
    restore_thread_identity_layout(&db);
    db.execute_batch("CREATE TABLE bot_memory_schedule(branch_id TEXT); CREATE TABLE bot_memory_review(id INTEGER);").unwrap();
    db.pragma_update(None, "user_version", 105).unwrap();
    let mut state = json!({"revision":1,"memories":[],"noteRevisions":{},"botKnowledge":{
        "botId":"bot","threadId":"thread","redactedThrough":"forget-cut",
        "exclusions":[{"id":1,"scope":"bot","messageIds":["original"]}],"items":[],"invalidations":[],"corrections":[]
    }});
    let ref_body = encode(&content.save(&state).unwrap()).unwrap();
    db.execute("INSERT INTO memory_states VALUES('main',?1)", [&ref_body]).unwrap();
    state["botKnowledge"]["isolated"] = json!(true);
    state["botKnowledge"]["redactedThrough"] = json!("isolation-cut");
    let checkpoint = context::ContextCheckpoint {
        id: "checkpoint".into(),
        revision: 1,
        proposal: context::ContextProposal {
            key: "checkpoint".into(),
            branch_id: "main".into(),
            through_id: None,
            expected_revision: 0,
            summary: "Original summary".into(),
            effective_system_prompt: String::new(),
            instruction_sources: vec![],
            memory_checkpoint: None,
        },
        retained: None,
        bot_memory_snapshot: Some(memory::BotMemorySnapshotRef {
            bot_id: "bot".into(),
            thread_id: "thread".into(),
            revision: 1,
            state: content.save(&state).unwrap(),
        }),
        resource_activations: vec![],
        resources: None,
        personalization: None,
    };
    db.execute("INSERT INTO context_checkpoints(id, branch_id, revision, body) VALUES('checkpoint','main',1,?1)",
        [encode(&checkpoint.save(&content).unwrap()).unwrap()]).unwrap();
    db.execute("INSERT INTO active_contexts VALUES('main','checkpoint')", []).unwrap();
    let original = original_history(&db);
    drop(db);

    let catalog = Catalog::open(&fixture.0).unwrap();
    let body: String = catalog.db.query_row("SELECT body FROM memory_states WHERE branch_id='main'", [], |row| row.get(0)).unwrap();
    let cleaned = content.load(&serde_json::from_str(&body).unwrap()).unwrap();
    assert!(cleaned["botKnowledge"].get("exclusions").is_none());
    assert!(cleaned["botKnowledge"].get("redactedThrough").is_none());
    let snapshot = catalog.active_context("main").unwrap().unwrap().bot_memory_snapshot.unwrap();
    let bits = content.load(&snapshot.state).unwrap();
    assert!(bits["botKnowledge"].get("exclusions").is_none());
    assert_eq!(bits["botKnowledge"]["redactedThrough"], "isolation-cut");
    assert_eq!(original_history(&catalog.db), original);
    let obsolete: i64 = catalog.db.query_row("SELECT count(*) FROM sqlite_schema WHERE name IN ('bot_memory_schedule','bot_memory_review')",
        [], |row| row.get(0)).unwrap();
    assert_eq!(obsolete, 0);
}

#[test]
fn version_105_keeps_an_isolation_fence_after_shared_recall_reopens() {
    let fixture = Fixture::with_history();
    let content = crate::content::ContentStore::open(fixture.0.join("content")).unwrap();
    let db = fixture.raw();
    restore_thread_identity_layout(&db);
    let anchor: String = db.query_row("SELECT id FROM history", [], |row| row.get(0)).unwrap();
    let policy = json!({"initial":{"recallShared":true,"writeShared":true},"changes":[
        {"heads":{"main":anchor},"settings":{"recallShared":false,"writeShared":true}},
        {"heads":{"main":anchor},"settings":{"recallShared":true,"writeShared":true}}
    ]});
    db.execute("INSERT INTO bot_conversation_memory VALUES('thread',?1)", [encode(&policy).unwrap()]).unwrap();
    let state = json!({"revision":1,"memories":[],"noteRevisions":{},"botKnowledge":{
        "botId":"bot","threadId":"thread","redactedThrough":anchor,
        "exclusions":[{"id":1,"scope":"bot","messageIds":["original"]}],"items":[],"invalidations":[],"corrections":[]
    }});
    db.execute("INSERT INTO memory_states VALUES('main',?1)", [encode(&content.save(&state).unwrap()).unwrap()]).unwrap();
    db.pragma_update(None, "user_version", 105).unwrap();
    drop(db);

    let catalog = Catalog::open(&fixture.0).unwrap();
    let body: String = catalog.db.query_row("SELECT body FROM memory_states WHERE branch_id='main'", [], |row| row.get(0)).unwrap();
    let cleaned = content.load(&serde_json::from_str(&body).unwrap()).unwrap();
    assert!(cleaned["botKnowledge"].get("exclusions").is_none());
    assert_eq!(cleaned["botKnowledge"]["redactedThrough"], anchor);
}

#[test]
fn failed_upgrade_rolls_back_new_tables_and_can_be_retried() {
    let fixture = Fixture::with_history();
    fixture.restore_upgrade_boundary(102);
    let mut db = fixture.raw();
    let expected = original_history(&db);
    let content = crate::content::ContentStore::open(fixture.0.join("content")).unwrap();
    let injected = apply_before_commit(&mut db, 102, &content, |_| Err(RuntimeError::Invalid("fixture interruption".into())));
    assert!(injected.unwrap_err().to_string().contains("fixture interruption"));
    assert_eq!(inspect_catalog_format(&db).unwrap(), 102);
    let newer_tables: i64 = db.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE name IN ('external_inputs','extension_effect_rules')",
        [],
        |row| row.get(0),
    ).unwrap();
    assert_eq!(newer_tables, 0);
    assert_eq!(original_history(&db), expected);
    drop(db);

    let catalog = Catalog::open(&fixture.0).unwrap();
    assert_eq!(inspect_catalog_format(&catalog.db).unwrap(), FORMAT);
    assert_eq!(original_history(&catalog.db), expected);
}

#[test]
fn retired_catalog_reports_the_bridge_and_preserves_the_database() {
    let fixture = Fixture::new();
    std::fs::create_dir_all(&fixture.0).unwrap();
    fixture.raw().execute_batch(include_str!("../tests/fixtures/catalog-v78.sql")).unwrap();
    let path = fixture.0.join("conversation.sqlite");
    let before = std::fs::read(&path).unwrap();

    let status = format_preflight(&fixture.0).unwrap();
    assert_eq!(status["status"], "unsupported");
    assert_eq!(status["current"], 78);
    assert!(status["reason"].as_str().unwrap().contains("0.9.53"));
    assert!(matches!(Catalog::open(&fixture.0), Err(RuntimeError::CatalogRequiresBridge(78))));
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert!(!fixture.0.join("content").exists());
}

#[test]
fn missing_or_malformed_current_history_indexes_do_not_rewrite_original_history() {
    for update in [
        "json_remove(body,'$.content.history_text')",
        "json_set(body,'$.content.history_text',NULL)",
        "json_set(body,'$.content.history_text',7)",
        "json_set(body,'$.content.history_text',json('{}'))",
    ] {
        let fixture = Fixture::with_history();
        let raw = fixture.raw();
        raw.execute(&format!("UPDATE history SET body={update}"), []).unwrap();
        let expected = original_history(&raw);
        drop(raw);

        if update.contains("json('{}')") {
            let db = Catalog::open(&fixture.0).unwrap();
            assert!(db.history("main").is_err());
        } else {
            assert!(Catalog::open(&fixture.0).is_err());
        }
        assert_eq!(original_history(&fixture.raw()), expected);
    }
}
