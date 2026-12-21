use super::*;
use crate::session::tests::make_session_and_context;
use pretty_assertions::assert_eq;
use serde_json::json;

#[test]
fn recovery_requires_the_matching_bucket_and_available_windows() {
    let mut available: RateLimitSnapshot = serde_json::from_value(json!({
        "limit_id": "codex", "primary": {"used_percent": 2.0},
        "secondary": {"used_percent": 50.0}
    }))
    .unwrap();
    assert!(has_capacity(&available, "codex", Some(true)));
    assert!(!has_capacity(&available, "codex", Some(false)));
    assert!(!has_capacity(&available, "codex", None));
    assert!(!has_capacity(&available, "other_model", Some(true)));
    let mut exhausted = available.clone();
    exhausted.limit_id = Some("other_model".into());
    exhausted.secondary.as_mut().unwrap().used_percent = 100.0;
    assert!(!has_capacity(&exhausted, "other_model", None));
    // Backend permission wins over a rounded 100% ordinary usage display.
    available.primary.as_mut().unwrap().used_percent = 100.0;
    assert!(has_capacity(&available, "codex", Some(true)));
    exhausted.secondary.as_mut().unwrap().used_percent = f64::NAN;
    assert!(!has_capacity(&exhausted, "other_model", None));
    let mut sparse = available.clone();
    sparse.limit_id = Some("other_model".into());
    sparse.primary = None;
    sparse.secondary = None;
    assert!(!has_capacity(&sparse, "other_model", None));
    let mut blocked = available;
    blocked.spend_control_reached = Some(true);
    assert!(!has_capacity(&blocked, "codex", Some(true)));
}

#[tokio::test]
async fn refreshed_backend_permission_detects_external_resets() {
    use codex_login::{AuthManager, CodexAuth};
    use std::sync::Arc;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};
    for (limit_id, allowed, recovered) in [
        ("codex", false, false),
        ("codex", true, true),
        ("premium", false, false),
        ("premium", true, true),
        ("other_model", true, false),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/codex/usage"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "plan_type": "plus", "rate_limit": {
                    "allowed": allowed, "limit_reached": !allowed,
                    "primary_window": {"used_percent": 0, "limit_window_seconds": 18000,
                        "reset_after_seconds": 18000, "reset_at": 2000000000}
                }
            })))
            .expect(1)
            .mount(&server)
            .await;
        let (mut session, mut turn) = make_session_and_context().await;
        session.services.auth_manager =
            AuthManager::from_auth_for_testing(CodexAuth::create_dummy_chatgpt_auth_for_testing());
        Arc::make_mut(&mut turn.config).chatgpt_base_url = server.uri();
        assert_eq!(
            capacity_returned(&session, &turn, limit_id).await,
            recovered
        );
    }
}

#[test]
fn premium_fallback_requires_permission_and_defers_to_an_advertised_bucket() {
    let ordinary: RateLimitSnapshot = serde_json::from_value(json!({
        "limit_id": "codex", "primary": {"used_percent": 0.0},
        "secondary": {"used_percent": 0.0}, "spend_control_reached": false
    }))
    .unwrap();
    let mut snapshots = vec![ordinary.clone()];
    assert_eq!(
        recovery_snapshot(&snapshots, "premium", Some(true)),
        Some(&ordinary)
    );
    assert_eq!(recovery_snapshot(&snapshots, "premium", Some(false)), None);
    assert_eq!(recovery_snapshot(&snapshots, "premium", None), None);
    assert_eq!(
        recovery_snapshot(&snapshots, "other_model", Some(true)),
        None
    );
    snapshots[0].spend_control_reached = Some(true);
    assert_eq!(recovery_snapshot(&snapshots, "premium", Some(true)), None);

    snapshots[0] = ordinary;
    snapshots.push(
        serde_json::from_value(json!({
            "limit_id": "premium", "primary": {"used_percent": 100.0}
        }))
        .unwrap(),
    );
    assert_eq!(recovery_snapshot(&snapshots, "premium", Some(true)), None);
    snapshots[1].primary = None;
    assert_eq!(recovery_snapshot(&snapshots, "premium", Some(true)), None);
    snapshots[1].primary = Some(serde_json::from_value(json!({"used_percent": 10.0})).unwrap());
    assert_eq!(
        recovery_snapshot(&snapshots, "premium", Some(true)),
        Some(&snapshots[1])
    );
    assert_eq!(recovery_snapshot(&[], "premium", Some(true)), None);
}

#[tokio::test]
async fn manual_retry_is_scoped_to_waiting_turn_and_cancellation_removes_it() {
    let (session, turn) = make_session_and_context().await;
    let store = &session.services.thread_extension_data;
    store.insert(UsageLimitWait {
        turn_id: turn.sub_id.clone(),
        retry: Notify::new(),
        warning: USAGE_LIMIT_WAIT_HINT.to_string(),
    });
    let guard = WaitGuard(store);
    assert!(!retry_now(&session, "previous-turn"));
    let wait = store.get::<UsageLimitWait>().unwrap();
    assert!(retry_now(&session, &turn.sub_id));
    assert_eq!(
        tokio::time::timeout(Duration::from_millis(100), wait.retry.notified()).await,
        Ok(())
    );
    drop(guard);
    assert!(!retry_now(&session, &turn.sub_id));
}

#[tokio::test]
async fn repeated_expired_deadlines_wait_and_dropping_the_future_cancels_retry() {
    use codex_protocol::error::UsageLimitReachedError;
    let (session, turn) = make_session_and_context().await;
    let reset_at = Utc::now() - chrono::Duration::seconds(10);
    let mut previous_reset = Some(reset_at);
    let error = CodexErr::UsageLimitReached(UsageLimitReachedError {
        plan_type: None,
        resets_at: Some(reset_at),
        limit_window_minutes: None,
        rate_limits: None,
        promo_message: None,
        rate_limit_reached_type: None,
    });
    tokio::time::pause();
    let mut waiting = Box::pin(wait(
        &mut previous_reset,
        Some(session.services.auth_manager.workspace_epoch()),
        error,
        &session,
        &turn,
    ));
    assert!(futures::poll!(&mut waiting).is_pending());
    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(futures::poll!(&mut waiting).is_pending());
    assert!(retry_now(&session, &turn.sub_id));
    drop(waiting);
    assert!(!retry_now(&session, &turn.sub_id));
}

#[tokio::test]
async fn late_quota_error_retries_once_only_after_a_committed_switch() {
    let (session, turn) = make_session_and_context().await;
    let manager = &session.services.auth_manager;
    let epoch = manager.workspace_epoch();
    let reset_at = Utc::now() + chrono::Duration::hours(5);
    let error = || {
        CodexErr::UsageLimitReached(codex_protocol::error::UsageLimitReachedError {
            plan_type: None,
            resets_at: Some(reset_at),
            limit_window_minutes: Some(300),
            rate_limits: None,
            promo_message: None,
            rate_limit_reached_type: None,
        })
    };
    let mut previous_reset = None;
    manager.commit_workspace_switch();
    wait(&mut previous_reset, Some(epoch), error(), &session, &turn)
        .await
        .unwrap();
    let current = manager.workspace_epoch();
    let mut waiting = Box::pin(wait(
        &mut previous_reset,
        Some(current),
        error(),
        &session,
        &turn,
    ));
    assert!(futures::poll!(&mut waiting).is_pending());
    // A failed exchange releases request admission without publishing a switch.
    let gate = manager.workspace_switch_permit().await;
    let mut request = Box::pin(manager.workspace_request_permit());
    assert!(futures::poll!(&mut request).is_pending());
    drop(gate);
    drop(request.await);
    assert!(futures::poll!(&mut waiting).is_pending());
    manager.commit_workspace_switch();
    waiting.await.unwrap();
    assert!(!retry_now(&session, &turn.sub_id));
}
