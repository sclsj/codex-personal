use super::*;
use pretty_assertions::assert_eq;

#[tokio::test]
async fn right_arrow_opens_subagents_without_taking_over_draft_editing() -> Result<()> {
    let (mut app, mut events, _ops) = make_test_app_with_channels().await;
    let mut server = start_config_write_test_app_server(&app).await?;
    let mut tui = crate::tui::test_support::make_test_tui()?;
    while events.try_recv().is_ok() {}
    let right = KeyEvent::new(KeyCode::Right, KeyModifiers::NONE);
    app.handle_tui_event(&mut tui, &mut server, TuiEvent::Key(right))
        .await?;
    assert!(
        std::iter::from_fn(|| events.try_recv().ok())
            .any(|event| matches!(event, AppEvent::OpenAgentPicker))
    );
    app.chat_widget.insert_str("draft");
    app.handle_tui_event(&mut tui, &mut server, TuiEvent::Key(right))
        .await?;
    assert_eq!(app.chat_widget.composer_text_with_pending(), "draft");
    assert!(
        !std::iter::from_fn(|| events.try_recv().ok())
            .any(|event| matches!(event, AppEvent::OpenAgentPicker))
    );
    server.shutdown().await?;
    Ok(())
}

#[tokio::test]
async fn picker_labels_distinguish_working_waiting_idle_and_closed_agents() {
    let mut app = make_test_app().await;
    let mut ids = Vec::new();
    for (name, running, closed) in [
        ("busy", true, false),
        ("blocked", true, false),
        ("idle", false, false),
        ("done", false, true),
    ] {
        let id = ThreadId::new();
        ids.push(id);
        app.agent_navigation
            .upsert(id, Some(name.into()), /*agent_role*/ None, closed);
        app.agent_navigation.set_running(id, running);
    }
    {
        let mut store = app.ensure_thread_channel(ids[1]).store.lock().await;
        store.set_active_turn_id("waiting-turn".into());
        store.usage_limit_waiting = true;
    }
    let items = app.agent_picker_selection_view_params(None).items;
    let rows = items
        .iter()
        .map(|item| {
            format!(
                "{}{}",
                item.name_prefix_spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>(),
                item.name
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    insta::assert_snapshot!(rows, @r"
    [Running] busy
    [Waiting for reset] blocked
    [Idle] idle
    [Closed] done
    ");
    assert_eq!(app.agent_navigation.ordered_thread_ids(), ids);
    assert_eq!(items[0].name_prefix_spans[0].style, "".green().bold().style);
    assert_eq!(
        items[1].name_prefix_spans[0].style,
        "".yellow().bold().style
    );
}

#[tokio::test]
async fn an_open_picker_updates_status_without_changing_its_selection() -> Result<()> {
    let mut app = make_test_app().await;
    let id = ThreadId::new();
    app.agent_navigation.upsert(
        id,
        Some("worker".into()),
        /*agent_role*/ None,
        /*is_closed*/ false,
    );
    let other = ThreadId::new();
    app.agent_navigation
        .upsert(other, Some("secondary".into()), None, false);
    assert!(!app.replace_agent_picker_view(None));
    assert!(app.agent_navigation.picker_row_ids.is_empty());
    let params = app.agent_picker_selection_view_params(None);
    app.chat_widget.show_selection_view(params);
    for c in "/worker".chars() {
        app.chat_widget
            .handle_key_event(KeyEvent::new(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.enqueue_thread_notification(id, turn_started_notification(id, "turn-1"))
        .await?;
    assert!(render_bottom_popup(&app.chat_widget, /*width*/ 80).contains("[Running]"));
    app.enqueue_thread_notification(
        id,
        ServerNotification::Warning(WarningNotification {
            thread_id: Some(id.to_string()),
            message: codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT.to_string(),
        }),
    )
    .await?;
    assert!(render_bottom_popup(&app.chat_widget, /*width*/ 80).contains("[Waiting for reset]"));
    assert_eq!(app.selected_agent_picker_thread_id(), Some(id));
    assert!(!render_bottom_popup(&app.chat_widget, 100).contains("secondary"));
    Ok(())
}
