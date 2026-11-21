use super::*;
use pretty_assertions::assert_eq;

fn usage_warning(thread_id: ThreadId, message: &str) -> ServerNotification {
    ServerNotification::Warning(WarningNotification {
        thread_id: Some(thread_id.to_string()),
        message: message.to_string(),
    })
}

#[test]
fn usage_wait_state_survives_buffer_eviction_and_clears_when_work_resumes() {
    let thread_id = ThreadId::new();
    let mut store = ThreadEventStore::new(/*capacity*/ 1);
    store.push_notification(turn_started_notification(thread_id, "turn-1"));
    store.push_notification(usage_warning(
        thread_id,
        codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT,
    ));
    store.push_notification(usage_warning(thread_id, "unrelated warning"));
    store.rebase_buffer_after_session_refresh();
    store.set_turns(vec![test_turn(
        "turn-1",
        TurnStatus::InProgress,
        Vec::new(),
    )]);
    assert!(store.usage_limit_waiting);
    store.push_notification(usage_warning(
        thread_id,
        codex_protocol::protocol::USAGE_LIMIT_RETRY_NOTICE,
    ));
    assert!(!store.usage_limit_waiting);
    store.push_notification(usage_warning(
        thread_id,
        codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT,
    ));
    store.push_notification(turn_started_notification(thread_id, "turn-2"));
    assert!(!store.usage_limit_waiting);
    store.push_notification(usage_warning(
        thread_id,
        codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT,
    ));
    store.push_notification(turn_completed_notification(
        thread_id,
        "turn-2",
        TurnStatus::Completed,
    ));
    assert!(!store.usage_limit_waiting);
}

#[tokio::test]
async fn main_window_retries_a_waiting_child_without_its_own_quota_warning() {
    let (mut app, _events, mut ops) = make_test_app_with_channels().await;
    let root = ThreadId::new();
    let child = ThreadId::new();
    app.primary_thread_id = Some(root);
    app.active_thread_id = Some(root);
    app.chat_widget
        .handle_thread_session(test_thread_session(root, app.config.cwd.to_path_buf()));
    app.handle_thread_event_now(ThreadBufferedEvent::Notification(Box::new(
        turn_started_notification(root, "parent-turn"),
    )));
    app.agent_navigation.upsert(
        child, /*agent_nickname*/ None, /*agent_role*/ None, /*is_closed*/ false,
    );
    let channel = app.ensure_thread_channel(child);
    {
        let mut store = channel.store.lock().await;
        store.push_notification(turn_started_notification(child, "child-turn"));
        store.push_notification(usage_warning(
            child,
            codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT,
        ));
    }
    while ops.try_recv().is_ok() {}
    let retry_key = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::NONE);
    assert!(app.retry_waiting_subagents_on_key(retry_key).await);
    assert_eq!(ops.try_recv().unwrap(), Op::RetryUsageLimit);
    assert!(ops.try_recv().is_err());
    assert_eq!(app.chat_widget.composer_text_with_pending(), "");

    app.active_thread_id = Some(child);
    assert!(!app.retry_waiting_subagents_on_key(retry_key).await);
    assert!(ops.try_recv().is_err());
    app.active_thread_id = Some(root);
    app.chat_widget.insert_str("draft");
    assert!(!app.retry_waiting_subagents_on_key(retry_key).await);
    assert_eq!(app.chat_widget.composer_text_with_pending(), "draft");
    assert!(ops.try_recv().is_err());
}

#[tokio::test]
async fn main_window_leaves_c_as_text_when_no_child_is_waiting() {
    let mut app = make_test_app().await;
    let root = ThreadId::new();
    app.primary_thread_id = Some(root);
    app.active_thread_id = Some(root);
    app.chat_widget
        .handle_thread_session(test_thread_session(root, app.config.cwd.to_path_buf()));
    app.handle_thread_event_now(ThreadBufferedEvent::Notification(Box::new(
        turn_started_notification(root, "parent-turn"),
    )));
    assert!(
        !app.retry_waiting_subagents_on_key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::NONE))
            .await
    );
    app.chat_widget
        .handle_key_event(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::NONE));
    // Flush the single-character paste buffer before reading the composer text.
    app.chat_widget
        .handle_key_event(KeyEvent::new(KeyCode::Left, KeyModifiers::NONE));
    assert_eq!(app.chat_widget.composer_text_with_pending(), "c");
}

#[tokio::test]
async fn parent_agent_wait_header_tracks_child_quota_and_wait_completion() {
    use codex_app_server_protocol::{CollabAgentTool, CollabAgentToolCallStatus, ItemCompletedNotification, ItemStartedNotification};
    let mut app = make_test_app().await;
    let root = ThreadId::new();
    let child = ThreadId::new();
    app.primary_thread_id = Some(root);
    app.active_thread_id = Some(root);
    app.agent_navigation.upsert(child, None, None, false);
    app.agent_navigation.set_agent_path(child, Some("/root/worker".into()));
    let parent = Arc::clone(&app.ensure_thread_channel(root).store);
    let worker = Arc::clone(&app.ensure_thread_channel(child).store);
    parent.lock().await.push_notification(turn_started_notification(root, "parent"));
    worker.lock().await.push_notification(turn_started_notification(child, "child"));
    worker.lock().await.push_notification(usage_warning(child, codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT));
    assert_eq!(app.primary_agent_wait_header(), None);

    let wait = |status| ThreadItemPayload::CollabAgentToolCall {
        id: "wait".into(),
        tool: CollabAgentTool::Wait,
        status,
        wait_outcome: None,
        sender_thread_id: root.to_string(),
        receiver_thread_ids: vec![],
        prompt: None,
        model: None,
        reasoning_effort: None,
        agents_states: HashMap::new(),
    };
    parent.lock().await.push_notification(ServerNotification::ItemStarted(ItemStartedNotification::new(root.to_string(), "parent".into(), wait(CollabAgentToolCallStatus::InProgress), 1)));
    assert_eq!(app.primary_agent_wait_header(), Some("Agent paused — waiting for usage reset"));
    worker.lock().await.push_notification(usage_warning(child, codex_protocol::protocol::USAGE_LIMIT_RETRY_NOTICE));
    assert_eq!(app.primary_agent_wait_header(), Some("Waiting for agents"));
    parent.lock().await.push_notification(ServerNotification::ItemCompleted(ItemCompletedNotification::new(root.to_string(), "parent".into(), wait(CollabAgentToolCallStatus::Completed), Some(1), 2)));
    assert_eq!(app.primary_agent_wait_header(), None);
}
