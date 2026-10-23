use anyhow::Result;
use codex_core::TurnInputRequest;
use codex_protocol::protocol::EventMsg;
use codex_protocol::user_input::UserInput;
use core_test_support::responses::ev_response_created;
use core_test_support::responses::sse;
use core_test_support::responses::start_mock_server;
use core_test_support::skip_if_no_network;
use core_test_support::test_codex::test_codex;
use pretty_assertions::assert_eq;
use serde_json::json;

#[test_case::test_case(false, false; "scheduled_reset")]
#[test_case::test_case(true, false; "manual_retry")]
#[test_case::test_case(false, true; "external_reset")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn usage_limit_retries_original_turn(manual: bool, external: bool) -> Result<()> {
    use codex_features::Feature;
    use codex_protocol::protocol::Op;
    use core_test_support::responses::ev_assistant_message;
    use core_test_support::responses::ev_completed;
    use core_test_support::responses::mount_response_sequence;
    use wiremock::ResponseTemplate;
    skip_if_no_network!(Ok(()));
    let server = start_mock_server().await;
    let usage_url = server.uri();
    let mut builder = test_codex().with_config(move |config| {
        config.chatgpt_base_url = usage_url;
        config
            .features
            .enable(Feature::AutoResumeUsageLimits)
            .unwrap();
        config
            .features
            .disable(Feature::EnableRequestCompression)
            .unwrap();
    });
    if external {
        builder =
            builder.with_auth(codex_login::CodexAuth::create_dummy_chatgpt_auth_for_testing());
        wiremock::Mock::given(wiremock::matchers::method("GET"))
            .and(wiremock::matchers::path("/api/codex/usage"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "plan_type": "plus", "rate_limit": {
                    "allowed": true, "limit_reached": false,
                    "primary_window": {"used_percent": 0, "limit_window_seconds": 18000,
                        "reset_after_seconds": 18000, "reset_at": 2000000000}
                }
            })))
            .mount(&server)
            .await;
    }
    let resets_at = if manual || external {
        chrono::Utc::now().timestamp() + 3600
    } else {
        1
    };
    let limited = ResponseTemplate::new(429).set_body_json(json!({
        "error": {"type": "usage_limit_reached", "resets_at": resets_at, "plan_type": "plus"}
    }));
    let mut responses = vec![limited.clone()];
    if manual {
        responses.push(limited);
    }
    responses.push(
        ResponseTemplate::new(200)
            .insert_header("content-type", "text/event-stream")
            .set_body_string(sse(vec![
                ev_response_created("resp-resumed"),
                ev_assistant_message("msg-resumed", "resumed"),
                ev_completed("resp-resumed"),
            ])),
    );
    mount_response_sequence(&server, responses).await;
    let test = builder.build_with_auto_env(&server).await?;
    test.codex
        .start_or_steer_turn(TurnInputRequest::user_input(vec![UserInput::Text {
            text: "finish the task".into(),
            text_elements: Vec::new(),
        }]))
        .await?;
    let mut warnings = 0;
    let mut message = None;
    let mut turn_id = None;
    loop {
        let event = test.codex.next_event().await?;
        match event.msg {
            EventMsg::Warning(warning)
                if warning
                    .message
                    .ends_with(codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT) =>
            {
                warnings += 1;
                if let Some(id) = &turn_id {
                    assert_eq!(id, &event.id);
                }
                turn_id = Some(event.id.clone());
                if manual {
                    let (reply, result) = tokio::sync::oneshot::channel();
                    test.codex
                        .submit(Op::RetryUsageLimit {
                            turn_id: event.id,
                            reply,
                        })
                        .await?;
                    assert!(result.await?);
                }
            }
            EventMsg::Error(error) => anyhow::bail!("turn failed: {}", error.message),
            EventMsg::AgentMessage(agent) => message = Some(agent.message),
            EventMsg::TurnComplete(_) => break,
            _ => {}
        }
    }
    assert_eq!(warnings, if manual { 2 } else { 1 });
    assert_eq!(message.as_deref(), Some("resumed"));
    let requests = server.received_requests().await.unwrap();
    let requests = requests
        .iter()
        .filter(|r| r.url.path().ends_with("/responses"))
        .collect::<Vec<_>>();
    assert_eq!(requests.len(), if manual { 3 } else { 2 });
    // Every attempt retains the original user input, without an extra continue message.
    for pair in requests.windows(2) {
        let before: serde_json::Value = serde_json::from_slice(&pair[0].body)?;
        let after: serde_json::Value = serde_json::from_slice(&pair[1].body)?;
        assert_eq!(before["input"], after["input"]);
    }
    Ok(())
}
