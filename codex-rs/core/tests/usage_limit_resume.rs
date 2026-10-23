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

#[test_case::test_case(false, false, "codex"; "scheduled_reset")]
#[test_case::test_case(true, false, "codex"; "manual_retry")]
#[test_case::test_case(false, true, "codex"; "external_reset")]
#[test_case::test_case(false, true, "premium"; "premium_external_reset")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn usage_limit_retries_original_turn(
    manual: bool,
    external: bool,
    limit_id: &str,
) -> Result<()> {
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
    let limited = ResponseTemplate::new(429)
        .insert_header("x-codex-active-limit", limit_id)
        .set_body_json(json!({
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn manual_retry_wakes_only_the_loaded_waiting_subtree() -> Result<()> {
    use codex_features::Feature;
    use core_test_support::responses::ev_assistant_message;
    use core_test_support::responses::ev_completed;
    use core_test_support::responses::mount_response_sequence;
    use core_test_support::wait_for_event;
    use wiremock::ResponseTemplate;

    skip_if_no_network!(Ok(()));
    let server = start_mock_server().await;
    let limited = ResponseTemplate::new(429).set_body_json(json!({
        "error": {"type": "usage_limit_reached", "plan_type": "plus",
            "resets_at": chrono::Utc::now().timestamp() + 3600}
    }));
    let resumed = ResponseTemplate::new(200)
        .insert_header("content-type", "text/event-stream")
        .set_body_string(sse(vec![
            ev_response_created("resp-resumed"),
            ev_assistant_message("msg-resumed", "resumed"),
            ev_completed("resp-resumed"),
        ]));
    let requests = mount_response_sequence(
        &server,
        vec![
            limited.clone(),
            limited.clone(),
            limited.clone(),
            limited,
            resumed.clone(),
            resumed.clone(),
            resumed,
        ],
    )
    .await;
    let mut builder = test_codex().with_config(|config| {
        config
            .features
            .enable(Feature::AutoResumeUsageLimits)
            .unwrap();
    });
    let test = builder.build_with_auto_env(&server).await?;
    let root = test.session_configured.thread_id;
    let mut child_options = test.start_thread_options().await;
    child_options.session_source = Some(codex_protocol::protocol::SessionSource::SubAgent(
        codex_protocol::protocol::SubAgentSource::ThreadSpawn {
            parent_thread_id: root,
            depth: 1,
            agent_path: None,
            agent_nickname: None,
            agent_role: None,
        },
    ));
    let child = test.thread_manager.start_thread(child_options).await?;
    let mut grandchild_options = test.start_thread_options().await;
    grandchild_options.session_source = Some(codex_protocol::protocol::SessionSource::SubAgent(
        codex_protocol::protocol::SubAgentSource::ThreadSpawn {
            parent_thread_id: child.thread_id,
            depth: 2,
            agent_path: None,
            agent_nickname: None,
            agent_role: None,
        },
    ));
    let grandchild = test.thread_manager.start_thread(grandchild_options).await?;
    let unrelated = test
        .thread_manager
        .start_thread(test.start_thread_options().await)
        .await?;
    let mut idle_options = test.start_thread_options().await;
    idle_options.session_source = Some(codex_protocol::protocol::SessionSource::SubAgent(
        codex_protocol::protocol::SubAgentSource::ThreadSpawn {
            parent_thread_id: root,
            depth: 1,
            agent_path: None,
            agent_nickname: None,
            agent_role: None,
        },
    ));
    let idle = test.thread_manager.start_thread(idle_options).await?;
    let threads = [
        &test.codex,
        &child.thread,
        &grandchild.thread,
        &unrelated.thread,
    ];
    let mut turns = Vec::new();
    for (index, thread) in threads.iter().enumerate() {
        let submitted = thread
            .start_or_steer_turn(TurnInputRequest::user_input(vec![UserInput::Text {
                text: format!("task-{index}"),
                text_elements: Vec::new(),
            }]))
            .await?;
        let codex_protocol::turn_input::TurnInputSubmission::Started { turn_id, .. } = submitted
        else {
            anyhow::bail!("test turn did not start");
        };
        wait_for_event(thread, |event| {
            matches!(event, EventMsg::Warning(warning)
                if warning.message.ends_with(codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT))
        })
        .await;
        turns.push(turn_id);
    }
    assert!(
        !test
            .thread_manager
            .retry_usage_limit_tree(root, "stale-turn")
            .await?
    );
    assert_eq!(requests.requests().len(), 4);
    assert!(
        test.thread_manager
            .retry_usage_limit_tree(root, &turns[0])
            .await?
    );
    for thread in threads.iter().take(3) {
        wait_for_event(thread, |event| matches!(event, EventMsg::TurnComplete(_))).await;
    }
    assert!(
        unrelated
            .thread
            .current_turn_model(&turns[3])
            .await
            .is_some()
    );
    assert!(idle.thread.current_turn_model(&turns[0]).await.is_none());
    assert!(
        !test
            .thread_manager
            .retry_usage_limit_tree(root, &turns[0])
            .await?
    );
    let requests = requests.requests();
    assert_eq!(requests.len(), 7);
    // Input grouping also proves no retry inserts a new user message.
    let mut inputs = std::collections::HashMap::new();
    for request in &requests {
        *inputs
            .entry(serde_json::to_string(&request.input())?)
            .or_insert(0) += 1;
    }
    let mut counts = inputs.values().copied().collect::<Vec<_>>();
    counts.sort_unstable();
    assert_eq!(counts, vec![1, 2, 2, 2]);
    test.thread_manager
        .shutdown_all_threads_bounded(std::time::Duration::from_secs(10))
        .await;
    Ok(())
}
