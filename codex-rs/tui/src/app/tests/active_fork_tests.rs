use super::session_lifecycle_requests::recorded_params;
use super::session_lifecycle_requests::start_recording_app_server;
use super::*;
use app_test_support::create_fake_rollout;
use app_test_support::rollout_path;
use pretty_assertions::assert_eq;
use serde_json::json;

#[tokio::test]
async fn active_fork_omits_the_current_prompt_and_keeps_the_source_attached() -> Result<()> {
    for source_finished in [false, true] {
        let mut app = make_test_app().await;
        let home = tempdir()?;
        app.config.codex_home = home.path().to_path_buf().abs();
        app.config.sqlite = codex_state::SqliteConfig::new_for_testing(home.path().abs());
        let stamp = "2025-01-05T12-00-00";
        let source_id = create_fake_rollout(
            home.path(),
            stamp,
            "2025-01-05T12:00:00Z",
            "Previous prompt",
            Some(app.config.model_provider_id.as_str()),
            /*git_info*/ None,
        )
        .expect("create source rollout");
        let path = rollout_path(home.path(), stamp, &source_id);
        let mut history = std::fs::read_to_string(&path)?;
        let mut records = vec![
            json!({"type":"response_item", "payload": {
                "type":"message", "role":"assistant", "phase":"final_answer",
                "content":[{"type":"output_text","text":"Previous answer"}]}}),
            json!({"type":"event_msg", "payload": {
                "type":"agent_message", "message":"Previous answer", "phase":"final_answer"}}),
            json!({"type":"event_msg", "payload": {
                "type":"task_started", "turn_id":"active-turn"}}),
            json!({"type":"response_item", "payload": {
                "type":"message", "role":"user",
                "content":[{"type":"input_text","text":"Exclude current prompt"}]}}),
            json!({"type":"event_msg", "payload": {
                "type":"user_message", "message":"Exclude current prompt", "kind":"plain"}}),
            json!({"type":"response_item", "payload": {
                "type":"message", "role":"assistant",
                "content":[{"type":"output_text","text":"Exclude current output"}]}}),
            json!({"type":"event_msg", "payload": {
                "type":"agent_message", "message":"Exclude current output"}}),
        ];
        if source_finished {
            records.push(json!({"type":"event_msg", "payload": {
                "type":"task_complete", "turn_id":"active-turn",
                "last_agent_message":"Exclude current output"}}));
        }
        for mut record in records {
            record["timestamp"] = json!("2025-01-05T12:01:00Z");
            history.push_str(&record.to_string());
            history.push('\n');
        }
        std::fs::write(&path, history)?;
        let source_id = ThreadId::from_string(&source_id)?;
        let (mut server, requests, proxy) = start_recording_app_server(
            &app.config,
            /*blocked_thread_list*/ None,
            /*failed_thread_name*/ None,
        )
        .await?;
        let source = server
            .resume_thread(
                &app.local_settings,
                app.config.clone(),
                source_id,
                app.resume_model_settings(),
            )
            .await?;
        app.enqueue_primary_thread_session(source.session, source.turns)
            .await?;
        let child = ThreadId::new();
        app.upsert_agent_picker_thread(
            child, /*agent_nickname*/ None, /*agent_role*/ None, /*is_closed*/ false,
        );
        app.chat_widget.set_queue_autosend_suppressed(true);
        assert!(app.chat_widget.queue_user_message_with_options(
            "follow-up for source".into(),
            crate::bottom_pane::QueuedInputAction::Plain,
            Vec::new(),
        ));
        requests.lock().expect("request recorder").clear();
        let mut tui = crate::tui::test_support::make_test_tui()?;
        app.handle_event(
            &mut tui,
            &mut server,
            AppEvent::ForkCurrentSessionBeforeTurn {
                thread_id: source_id,
                turn_id: "active-turn".into(),
                name: None,
            },
        )
        .await?;
        let forks = recorded_params(&requests, "thread/fork");
        assert_eq!(forks.len(), 1);
        assert_eq!(forks[0]["beforeTurnId"], "active-turn");
        assert_eq!(forks[0]["deferGoalContinuation"], true);
        for method in ["turn/start", "turn/interrupt", "thread/unsubscribe"] {
            assert!(recorded_params(&requests, method).is_empty(), "{method}");
        }
        assert!(
            app.agents_overview
                .dispatched_requests
                .contains_key(&source_id)
        );
        assert!(app.agents_overview.dispatched_requests.contains_key(&child));
        let fork_id = app.chat_widget.thread_id().expect("fork thread");
        assert_ne!(fork_id, source_id);
        assert!(app.chat_widget.queued_user_message_texts().is_empty());
        assert!(app.agents_overview.input_states[&source_id].has_unsent_input());
        let fork = server.thread_read(fork_id, /*include_turns*/ true).await?;
        let fork_text = serde_json::to_string(&fork.turns)?;
        assert!(fork_text.contains("Previous prompt"));
        assert!(fork_text.contains("Previous answer"));
        assert!(!fork_text.contains("Exclude current prompt"));
        assert!(!fork_text.contains("Exclude current output"));
        let original = server
            .thread_read(source_id, /*include_turns*/ true)
            .await?;
        assert!(serde_json::to_string(&original.turns)?.contains("Exclude current prompt"));
        server.shutdown().await?;
        proxy.await??;
    }
    Ok(())
}

#[tokio::test]
async fn an_active_fork_request_cannot_apply_to_another_conversation() -> Result<()> {
    let mut app = make_test_app().await;
    let mut server = start_config_write_test_app_server(&app).await?;
    let mut tui = crate::tui::test_support::make_test_tui()?;
    let current = ThreadId::new();
    app.chat_widget
        .handle_thread_session(test_thread_session(current, app.config.cwd.to_path_buf()));
    app.handle_event(
        &mut tui,
        &mut server,
        AppEvent::ForkCurrentSessionBeforeTurn {
            thread_id: ThreadId::new(),
            turn_id: "active-turn".into(),
            name: None,
        },
    )
    .await?;
    assert_eq!(app.chat_widget.thread_id(), Some(current));
    assert!(!app.chat_widget.fork_in_progress);
    server.shutdown().await?;
    Ok(())
}
