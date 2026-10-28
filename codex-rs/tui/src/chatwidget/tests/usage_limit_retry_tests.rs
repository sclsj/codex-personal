use super::helpers::drain_insert_history_transcript;
use super::*;

#[tokio::test]
async fn c_retries_a_waiting_turn_without_submitting_text_and_preserves_drafts() {
    let (mut chat, mut events, mut ops) = make_chatwidget_manual(None).await;
    chat.on_task_started();
    chat.on_warning(format!(
        "You've hit your usage limit. Try again at 12:29 AM.\n{}",
        codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT
    ));
    let paused = chat.bottom_pane.status_elapsed().unwrap();
    chat.bottom_pane.hide_status_indicator();
    chat.set_usage_limit_waiting(true);
    assert_eq!(chat.bottom_pane.status_elapsed(), Some(paused));
    let warning = drain_insert_history_transcript(&mut events);
    insta::assert_snapshot!(
        "usage_limit_wait_warning",
        warning
            .iter()
            .map(|cell| lines_to_single_string(cell))
            .collect::<Vec<_>>()
            .join("\n")
    );
    chat.handle_key_event(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::NONE));
    assert_eq!(ops.try_recv().unwrap(), Op::RetryUsageLimit);
    assert_eq!(chat.composer_text_with_pending(), "");
    assert!(ops.try_recv().is_err());
    chat.insert_str("draft");
    chat.handle_key_event(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::NONE));
    assert!(ops.try_recv().is_err());
    chat.on_warning(codex_protocol::protocol::USAGE_LIMIT_RETRY_NOTICE);
    assert!(!chat.usage_limit_waiting);
    chat.on_warning(codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT);
    chat.on_interrupted_turn(TurnAbortReason::Interrupted);
    assert!(!chat.usage_limit_waiting);
}

#[tokio::test]
async fn user_applied_banked_reset_wakes_wait_without_new_turn() {
    use codex_app_server_protocol::ConsumeAccountRateLimitResetCreditOutcome;
    use codex_app_server_protocol::ConsumeAccountRateLimitResetCreditResponse;
    let (mut chat, _events, mut ops) = make_chatwidget_manual(None).await;
    chat.on_task_started();
    chat.on_warning(codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT);
    let request_id = chat.show_rate_limit_reset_consuming_popup();
    assert!(chat.finish_rate_limit_reset_consume(
        request_id,
        "reset-attempt".into(),
        None,
        Ok(ConsumeAccountRateLimitResetCreditResponse {
            outcome: ConsumeAccountRateLimitResetCreditOutcome::Reset,
        })
    ));
    assert_eq!(ops.try_recv().unwrap(), Op::RetryUsageLimit);
    assert!(ops.try_recv().is_err());
}
