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
        if version < 107 { restore_thread_identity_layout(&db); }
        if version < 104 {
            harness_migration::legacy::restore_legacy_layout(&db);
        } else {
            harness_migration::legacy::restore_tables(&db);
            if version < 105 { db.execute_batch("DROP TABLE extension_effect_rules").unwrap(); }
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
fn harness_upgrade_preserves_thread_history_and_queued_work_in_one_commit() {
    let fixture = Fixture::new();
    let mut catalog = Catalog::open(&fixture.0).unwrap();
    catalog.create_thread("schedule-origin", "schedule-origin:main").unwrap();
    let content = catalog.content.clone();
    harness_migration::legacy::restore_tables(&catalog.db);
    let draft = "external:unsent-draft";
    catalog.db.execute("INSERT INTO external_conversations(id,body) VALUES(?1,?2)", params![
        draft, encode(&json!({"id":draft,"configurationId":"codex","harness":"codex",
            "title":"Unsent draft","cwd":"/work","createdAt":100,"updatedAt":150,"deleted":false})).unwrap(),
    ]).unwrap();
    let deleted = "external:deleted-with-unscoped-session";
    catalog.db.execute("INSERT INTO external_conversations(id,body) VALUES(?1,?2)", params![
        deleted, encode(&json!({"id":deleted,"configurationId":"codex","harness":"codex",
            "title":"Deleted conversation","cwd":"/work","createdAt":100,"updatedAt":150,
            "deleted":true,"cleanupPending":false,"sessionId":"unscoped-session"})).unwrap(),
    ]).unwrap();
    let legacy = "external:upgrade-fixture";
    catalog.db.execute("INSERT INTO external_conversations(id,body) VALUES(?1,?2)", params![
        legacy, encode(&json!({"id":legacy,"configurationId":"codex","harness":"codex","title":"Saved work",
            "cwd":"/work","createdAt":100,"updatedAt":200,"pinned":true,"archived":true,"deleted":false,
            "sessionId":"source-session","nativeNamespace":"source-host","activityCursor":7,"readCursor":5})).unwrap(),
    ]).unwrap();
    for (turn, status) in [("saved-run","completed"), ("queued-run","queued")] {
        catalog.db.execute("INSERT INTO external_turns VALUES(?1,?2,?1,?3)", params![turn, legacy,
            encode(&json!({"id":turn,"conversationId":legacy,"status":status,
                "updatedAt":160,
                "usage":(status=="completed").then_some(json!({"scope":"turn","input":80,"output":20})),
                "nativeId":(status=="completed").then_some("original-turn")})).unwrap(),
        ]).unwrap();
    }
    let reply = content.save(&json!({"id":"reply","kind":"assistant","text":"Saved answer"})).unwrap();
    let input = content.save(&json!({"text":"Continue with this"})).unwrap();
    catalog.db.execute("INSERT INTO external_items(id,conversation_id,turn_id,native_id,body) VALUES('reply',?1,'saved-run','reply',?2)",
        params![legacy,encode(&reply).unwrap()]).unwrap();
    catalog.db.execute("INSERT INTO external_inputs(id,conversation_id,original_ref) VALUES('queued-run',?1,?2)",
        params![legacy,encode(&input).unwrap()]).unwrap();
    let file = attachments::Attachment { reference: "attachment:original-file".into(), filename: "notes.md".into(),
        mime_type: "text/markdown".into(), byte_length: 12, model_ref: None };
    let delivery = attachments::AttachmentDelivery {
        holder_kind: "external_turn".into(), holder_id: "saved-run".into(), thread_id: legacy.into(),
        branch_id: String::new(), source_thread_id: None, source_branch_id: None,
        attachments: vec![file.clone()], input_ref: None,
    };
    catalog.db.execute("INSERT INTO attachment_deliveries VALUES('external_turn','saved-run',?1,'',?2)",
        params![legacy, encode(&delivery).unwrap()]).unwrap();
    let saved_read = content.save(&json!({"conversationId":legacy,"items":[{
        "itemId":"reply","turnId":"saved-run","reference":reply
    }]})).unwrap();
    let reference = catalog.register_model_reference(model_references::ReferenceKind::Item, "external_history",
        &json!({"conversationId":legacy,"snapshotRef":saved_read,"query":{"kind":"item","itemId":"reply"},"position":0}),
        "saved-run").unwrap();
    let schedule = json!({"id":"schedule","repeat":"once","revision":1,"generation":1,
        "thread_id":"schedule-origin","branch_id":"schedule-origin:main","source_run_id":null,"principal_id":null,
        "external_conversation_id":legacy,"owner":{"kind":"bot","bot_id":"bot"},"name":"Saved schedule",
        "timing":{"kind":"immediate"},"event_after":0,"calendar_after":0,"goal_id":null,"actor":{"kind":"user"},
        "instruction_ref":null,"registered_at_ms":100,"observation_operation_id":null,"trigger":{"kind":"at","at_ms":120},
        "sources":[],"state":"active","wait":{"id":"schedule-wait","kind":"at","trigger_cursor":10,"after_cursor":9,"state":"observed"},
        "source":null,"scope":null});
    catalog.db.execute("INSERT INTO followups(id,thread_id,source_run_id,body) VALUES('schedule',?1,NULL,?2)",
        params!["schedule-origin",encode(&schedule).unwrap()]).unwrap();
    let occurrence = json!({"id":"occurrence","accepted_cursor":10,"generation":1,"trigger_cursor":10,
        "evidence":{"kind":"at","at_ms":120,"observed_at_ms":120},"input_id":null,"preparation_failed":false,"passive":false,
        "cancelled":false,"external_delivery":{"conversation_id":legacy,"turn_id":"saved-run"}});
    catalog.db.execute("INSERT INTO followup_occurrences VALUES('occurrence','schedule',10,NULL,?1)",
        [encode(&occurrence).unwrap()]).unwrap();
    catalog.db.execute("UPDATE external_turns SET body=json_set(body,'$.arrangementOccurrenceId','occurrence') WHERE id='saved-run'", []).unwrap();
    catalog.db.pragma_update(None, "user_version", 107).unwrap();
    drop(catalog);
    let mut raw = fixture.raw();
    assert!(apply_before_commit(&mut raw, 107, &content, |_| Err(RuntimeError::Invalid("fixture interruption".into()))).is_err());
    assert_eq!(inspect_catalog_format(&raw).unwrap(), 107);
    assert_eq!(legacy_tables(&raw), 8);
    assert_eq!(raw.query_row("SELECT count(*) FROM threads WHERE id=?1",[legacy],|row| row.get::<_,i64>(0)).unwrap(), 0);
    drop(raw);

    let migrated = Catalog::open(&fixture.0).unwrap();
    assert_eq!(legacy_tables(&migrated.db), 0);
    assert_eq!(inspect_catalog_format(&migrated.db).unwrap(), FORMAT);
    assert!(migrated.harness_binding(draft).unwrap().unwrap().draft);
    assert!(migrated.harness_binding(deleted).unwrap().unwrap().session.is_none());
    assert_eq!(migrated.db.query_row("SELECT deleted_at_ms FROM threads WHERE id=?1", [deleted],
        |row| row.get::<_, i64>(0)).unwrap(), 150);
    let metadata: (String, bool, bool, i64, i64) = migrated.db.query_row(
        "SELECT title,pinned,archived,activity_cursor,read_cursor FROM threads WHERE id=?1",
        [legacy], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?)),
    ).unwrap();
    assert_eq!(metadata, ("Saved work".into(), true, true, 7, 5));
    let binding = migrated.harness_binding(legacy).unwrap().unwrap();
    assert_eq!(binding.session.unwrap().session_id, "source-session");
    let history = migrated.history(&format!("{legacy}:main")).unwrap();
    assert_eq!(history[0].id, "reply");
    assert_eq!(migrated.attachment_delivery("input", "saved-run").unwrap().unwrap().attachments, vec![file]);
    let schedule = migrated.followup("schedule").unwrap();
    let delivery = schedule.occurrence.unwrap().delivery.unwrap();
    assert_eq!(delivery.input_id, "saved-run");
    assert_eq!(delivery.run_id.as_deref(), Some("saved-run"));
    assert_eq!(delivery.state, InputState::Delivered);
    let selected = migrated.resolve_model_reference(model_references::ReferenceKind::Item, &reference).unwrap();
    assert_eq!(selected.owner, "history");
    let arguments = migrated.model_history_read_arguments("saved-run", &selected.target).unwrap();
    let page = migrated.capture_family_read(legacy, Some(legacy), Some(&format!("{legacy}:main"))).unwrap()
        .item(family::ItemRequest { run_id: Some("saved-run".into()), anchor: arguments["anchor"].as_str().map(str::to_owned),
            item_id: "reply".into(), offset: None, max_bytes: None }, &|| false).unwrap();
    assert!(page.text.contains("Saved answer"));
    let usage = migrated.capture_usage_summary(&usage_ledger::UsageSummaryParams {
        from_ms: 0, to_ms: 200, utc_offset_minutes: 0, days: vec![], current_prices: vec![],
    }).unwrap().load(&|| false).unwrap();
    assert!(usage.external.iter().any(|row| row["turnId"] == "saved-run" && row["usage"]["input"] == 80));
    assert_eq!(migrated.run("queued-run").unwrap().state, RunState::Accepted);
    assert_eq!(migrated.capture_queued_input("queued-run").unwrap().load().unwrap().content["text"], "Continue with this");
}

#[test]
fn harness_sync_restores_an_image_in_migrated_history_without_adding_a_turn() {
    let fixture = Fixture::new();
    let catalog = Catalog::open(&fixture.0).unwrap();
    harness_migration::legacy::restore_tables(&catalog.db);
    let thread_id = "external:imported-session";
    let branch_id = format!("{thread_id}:main");
    let run_id = "external-history:original-turn";
    let message_id = format!("{run_id}:native-user");
    catalog.db.execute("INSERT INTO external_conversations VALUES(?1,?2)", params![thread_id,
        encode(&json!({"id":thread_id,"configurationId":"codex","harness":"codex","title":"Saved session",
            "cwd":"/work","createdAt":100,"updatedAt":200,"nativeHistoryBefore":null,
            "sessionId":"source-session","nativeNamespace":"source-host"})).unwrap()]).unwrap();
    catalog.db.execute("INSERT INTO external_turns VALUES (?1,?2,?1,?3)", params![run_id, thread_id,
        encode(&json!({"id":run_id,"conversationId":thread_id,"status":"completed","nativeId":"source-turn"})).unwrap()]).unwrap();
    let original = catalog.content.save(&json!({"id":message_id,"kind":"user","text":"Question\n[Image: desktop.png]"})).unwrap();
    catalog.db.execute("INSERT INTO external_items(id,conversation_id,turn_id,native_id,body) VALUES (?1,?2,?3,?4,?5)",
        params![message_id, thread_id, run_id, "native-user", encode(&original).unwrap()]).unwrap();
    catalog.db.pragma_update(None, "user_version", 107).unwrap();
    drop(catalog);

    let mut catalog = Catalog::open(&fixture.0).unwrap();
    assert_eq!(catalog.harness_refresh_anchor(thread_id).unwrap(), json!({"anchor":"source-turn","restoreImages":true}));
    let updated = catalog.prepare_harness_import(harness_threads::HarnessThreadImport {
        thread_id: thread_id.into(), branch_id: branch_id.clone(), principal_id: None, title: "Saved session".into(),
        binding: catalog.harness_binding(thread_id).unwrap().unwrap(), organization: None,
        complete_history: true, rejoin_deleted: false,
        turns: vec![harness_threads::HarnessImportedTurn {
            native_id: "source-turn".into(), state: RunState::Completed, configuration: json!({}),
            entries: vec![harness_threads::HarnessEntry::User { item_id: Some("native-user".into()), input: json!({
                "text":"Question","attachments":[{"media_type":"image/png","data_base64":"aW1hZ2U="}]
            }) }],
        }],
    }).load().unwrap();
    assert!(!catalog.import_harness_thread(updated).unwrap().created);
    let history = catalog.history(&branch_id).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].id, message_id);
    assert_eq!(history[0].run_id, run_id);
    assert_eq!(history[0].content["text"], "Question");
    assert_eq!(history[0].content["attachments"][0]["media_type"], "image/png");
    assert_eq!(history[0].content["attachments"][0]["source"]["provenance"]["input_id"], message_id);
    assert_eq!(catalog.harness_refresh_anchor(thread_id).unwrap(), json!({"anchor":"source-turn"}));
}

#[test]
fn harness_upgrade_transfers_an_unsettled_dispatch_and_its_wait_without_replaying_the_turn() {
    use crate::execution::{AdmittedTool, CompletionKind, ToolCall, ToolContract, ToolOrigin};
    let fixture = Fixture::with_history();
    let catalog = Catalog::open(&fixture.0).unwrap();
    let parent: String = catalog.db.query_row("SELECT id FROM runs", [], |row| row.get(0)).unwrap();
    let origin = ToolOrigin::ModelStep { request_id: "original-dispatch-request".into() };
    let operation_id = origin.operation_id("delegate");
    let content = catalog.content.clone();
    let invocation = tool_content::ToolIntent::write(&content, &origin, &AdmittedTool {
        call: ToolCall { call_id:"delegate".into(), name:"dispatch".into(), schema_version:"13".into(), arguments:json!({"task":"Saved assignment"}) },
        contract: ToolContract { name:"dispatch".into(), schema_version:"13".into(), read_only:false,
            completion:CompletionKind::Job, lifetime:Lifetime::Thread, resources:vec![] },
    }).unwrap();
    let operation = json!({"id":operation_id,"run_id":parent,"epoch":catalog.epoch(),"revision":2,"phase":"preparing","outcome":null,
        "effect":"none","cancel_requested":false,"lifetime":"thread","handed_off":true,"executor":"dispatch","execution_owner":{"kind":"kernel"},
        "waiting_on":null,"intent":invocation,"result":null,"external_receipt":null,"call_completion":null});
    catalog.db.execute("INSERT INTO operations(id,run_id,body) VALUES(?1,?2,?3)",params![operation_id,parent,encode(&operation).unwrap()]).unwrap();
    let thread = format!("external:child:{operation_id}");
    harness_migration::legacy::restore_tables(&catalog.db);
    let legacy = harness_migration::legacy::ExternalChild {
        project_source:Some(collaboration::ChildSource::Project {
            project: dispatch::ChildProjectSource { id: "original-project".into(), name: "Original project".into(), path: "/work".into(),
                resource_owner: launches::SourceResourceOwner::Local, selection: None },
            source_path: None,
        }), operation_id:operation_id.clone(), dispatch_operation_id:None, message_kind:None,
        parent_run_id:parent.clone(), parent_thread_id:"thread".into(), parent_branch_id:"main".into(), conversation_id:thread.clone(),
        name:"Saved delegate".into(), avatar:None, binding:dispatch::ExternalChildBinding { config:None, resource_owner:None, thinking:None,
            mode:None, configuration_id:"codex".into(), harness:"codex".into(), model:None,
            launch:dispatch::ExternalLaunch { command:"codex".into(),args:vec![] } },
        work_mode:dispatch::ChildWorkMode::IsolatedWrite, handoff:None, input_ref:content.save(&json!({"text":"Saved assignment"})).unwrap(),
        turn_id:Some("external-run".into()), state:"running".into(), cancel_requested:false, report:None, source:None,
        resources_released:false, receipt_published:false, revision:2, cursor:2, accepted_at_ms:100, finished_at_ms:None,
    };
    catalog.db.execute("INSERT INTO external_conversations(id,body) VALUES(?1,?2)",params![thread,
        encode(&json!({"id":thread,"configurationId":"codex","harness":"codex","title":"Saved delegate","cwd":"/work",
            "createdAt":100,"updatedAt":101,"deleted":false,"activeTurn":"external-run",
            "sessionId":"original-session","nativeNamespace":"original-store","parent":{"threadId":"thread"}})).unwrap(),
    ]).unwrap();
    catalog.db.execute("INSERT INTO external_turns VALUES('external-run',?1,'external-key',?2)",params![thread,
        encode(&json!({"id":"external-run","conversationId":thread,"status":"running","nativeId":"original-turn"})).unwrap(),
    ]).unwrap();
    catalog.db.execute("INSERT INTO external_children(id,body) VALUES(?1,?2)",params![operation_id,encode(&legacy).unwrap()]).unwrap();
    catalog.db.execute("INSERT INTO model_agents VALUES('external',?1,'OLDCHILD',1)",[&thread]).unwrap();
    catalog.db.execute("INSERT INTO model_executions VALUES('external',?1,1,'external_child',?2)",params![thread,operation_id]).unwrap();
    catalog.db.execute("INSERT INTO model_execution_aliases VALUES('external_child',?1,'external',?2,1)",params![operation_id,thread]).unwrap();
    let model_reference = "OLDCHILD/1";
    let wait = Wait { id:"saved-delegate-wait".into(),run_id:parent.clone(),kind:"external.child_settled".into(),subject:operation_id.clone(),
        after_cursor:2, deadline_at_ms:None, trigger_cursor:None,cancelled:false };
    catalog.db.execute("INSERT INTO waits(id,run_id,body) VALUES(?1,?2,?3)", params![wait.id,wait.run_id,encode(&wait).unwrap()]).unwrap();
    let mut message_ids = Vec::new();
    for (call_id, status, steering) in [("known", "queued", None), ("unknown", "interrupted", Some("unknown"))] {
        let message_operation = origin.operation_id(call_id);
        let message_turn = format!("request-{call_id}");
        let mut message = legacy.clone();
        message.operation_id = message_operation.clone();
        message.dispatch_operation_id = Some(operation_id.clone());
        message.message_kind = Some(MessageKind::Request);
        message.project_source = None;
        message.input_ref = content.save(&json!({"text":call_id})).unwrap();
        message.turn_id = Some(message_turn.clone());
        message.state = status.into();
        let turn = json!({"id":message_turn,"conversationId":thread,"status":status,
            "steering":steering.map(|state|json!({"state":state,"targetTurnId":"external-run"}))});
        let invocation = tool_content::ToolIntent::write(&content, &origin, &AdmittedTool {
            call: ToolCall { call_id: call_id.into(), name:"send".into(), schema_version:"10".into(),
                arguments:json!({"kind":"request","targetThreadId":thread,"text":call_id}) },
            contract: ToolContract { name:"send".into(), schema_version:"10".into(), read_only:false,
                completion:CompletionKind::Job, lifetime:Lifetime::Thread, resources:vec![] },
        }).unwrap();
        let mut operation = operation.clone();
        operation["id"] = json!(message_operation);
        operation["intent"] = json!(invocation);
        operation["executor"] = json!("send");
        if call_id == "known" {
            let wait_id = format!("child-wait:{message_operation}");
            operation["phase"] = json!("waiting");
            operation["waiting_on"] = json!(wait_id);
            let wait = Wait { id: wait_id, run_id: parent.clone(), subject: message_operation.clone(),
                kind: "external.child_settled".into(), after_cursor: legacy.cursor,
                deadline_at_ms: None, trigger_cursor: None, cancelled: false };
            catalog.db.execute("INSERT INTO waits(id,run_id,body) VALUES(?1,?2,?3)",
                params![wait.id,wait.run_id,encode(&wait).unwrap()]).unwrap();
        }
        catalog.db.execute("INSERT INTO operations(id,run_id,body) VALUES(?1,?2,?3)",params![message_operation, parent, encode(&operation).unwrap()]).unwrap();
        catalog.db.execute("INSERT INTO external_turns VALUES(?1,?2,?3,?4)",params![message_turn,thread,message_operation,encode(&turn).unwrap()]).unwrap();
        catalog.db.execute("INSERT INTO external_children(id,body) VALUES(?1,?2)",params![message_operation,encode(&message).unwrap()]).unwrap();
        message_ids.push(format!("external-message:{message_operation}"));
    }
    catalog.db.pragma_update(None,"user_version",107).unwrap();
    drop(catalog);

    let migrated = Catalog::open(&fixture.0).unwrap();
    assert_eq!(legacy_tables(&migrated.db), 0);
    let child = migrated.child_task(&operation_id).unwrap();
    assert_eq!(child.child_thread_id,thread);
    assert_eq!(child.receipt.unwrap().run_id,"external-run");
    assert!(child.launch.is_none());
    assert!(child.code_result.original_baseline_missing());
    assert_eq!(migrated.run("external-run").unwrap().state,RunState::Waiting);
    let review = migrated.harness_recovery_target("external-run").unwrap().unwrap();
    assert_eq!(review.native_id,"original-turn");
    assert_eq!(review.session.session_id,"original-session");
    let wait: Wait = record(&migrated.db,"waits",&wait.id).unwrap();
    assert_eq!(wait.kind,"operation.settled");
    assert!(matches!(migrated.resolve_execution_reference(&model_reference).unwrap().target,
        model_references::ExecutionTarget::Delegated { operation_id: target, .. } if target == operation_id));
    let known: inputs::QueuedInputMetadata = record(&migrated.db,"input_queue",&message_ids[0]).unwrap();
    assert_eq!(known.mode, InputMode::NextRun);
    assert!(matches!(activation::fact(&known).unwrap(), activation::IngressActivationFact::Pending { execution_id: None }));
    let unknown: inputs::QueuedInputMetadata = record(&migrated.db,"input_queue",&message_ids[1]).unwrap();
    assert!(matches!(activation::fact(&unknown).unwrap(), activation::IngressActivationFact::Failed { code, .. } if code=="check_original_harness_session"));
    let message = migrated.capture_message("thread", "main", &message_ids[0]).unwrap().load().unwrap();
    assert_eq!(message.text, "known");
    let reply = message.summary.reply_wait.unwrap();
    assert_eq!(reply.state, messages::reply_wait::ReplyWaitState::Waiting);
    assert!(migrated.run("request-known").is_err());
    assert!(migrated.run("request-unknown").is_err());
}

#[test]
fn direct_formats_upgrade_with_original_history_intact() {
    for version in [102, 103, 104, 106, 108] {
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
    harness_migration::legacy::restore_tables(&db);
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
    harness_migration::legacy::restore_tables(&db);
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

fn legacy_tables(db: &Connection) -> i64 {
    db.query_row("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name GLOB 'external_*'", [], |row| row.get(0)).unwrap()
}

#[test]
fn newer_catalog_with_legacy_tables_is_left_untouched() {
    let fixture = Fixture::with_history();
    let db = fixture.raw();
    harness_migration::legacy::restore_tables(&db);
    db.pragma_update(None, "user_version", FORMAT + 1).unwrap();
    drop(db);
    let path = fixture.0.join("conversation.sqlite");
    let prior = std::fs::read(&path).unwrap();
    assert!(matches!(Catalog::open(&fixture.0), Err(RuntimeError::Format(version)) if version == FORMAT + 1));
    assert_eq!(std::fs::read(&path).unwrap(), prior);
    assert_eq!(legacy_tables(&fixture.raw()), 8);
}
