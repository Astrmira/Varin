use super::*;

#[test]
fn retry_after_reopen_does_not_deliver_the_message_twice() {
    let root = std::env::temp_dir().join(format!("varin-message-retry-{}", id()));
    let mut catalog = Catalog::open(&root).unwrap();
    catalog.create_thread("sender", "sender:main").unwrap();
    catalog.create_thread("recipient", "recipient:main").unwrap();
    let prepare = |catalog: &Catalog| {
        let message = serde_json::from_value(json!({
            "kind": "inform", "targetThreadId": "recipient", "text": "Original message",
        })).unwrap();
        catalog.prepare_user_message("message-key".into(), "sender".into(), "sender:main".into(), message)
            .unwrap().load().unwrap()
    };
    let accepted = catalog.admit_message(prepare(&catalog)).unwrap();
    drop(catalog);

    let mut reopened = Catalog::open(&root).unwrap();
    let retry = reopened.admit_message(prepare(&reopened)).unwrap();
    assert!(!retry.accepted);
    assert_eq!(retry.receipt, accepted.receipt);
    let message = reopened.capture_message("recipient", "recipient:main", &accepted.receipt.identity.message_id)
        .unwrap().load().unwrap();
    assert_eq!(message.text, "Original message");
    let inbox = reopened.capture_message_list(
        "recipient".into(), "recipient:main".into(), MessageDirection::Incoming, None, None,
    ).unwrap().load(&|| false).unwrap();
    assert_eq!(inbox.messages.len(), 1);
    drop(reopened);
    std::fs::remove_dir_all(root).unwrap();
}
