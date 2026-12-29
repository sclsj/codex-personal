//! Exercises background routing call sites and explicit account reads through JSON-RPC.

use super::message_processor_tracing_tests::TEST_CONNECTION_ID;
use super::message_processor_tracing_tests::read_response;
use super::*;
use codex_app_server_protocol::GetAccountResponse;
use codex_app_server_protocol::InitializeResponse;
use codex_config::CloudConfigBundleLoader;
use codex_config::LoaderOverrides;
use codex_config::types::AuthCredentialsStoreMode;
use codex_login::AuthKeyringBackendKind;
use pretty_assertions::assert_eq;
use serde_json::json;
use test_case::test_case;
use tokio::sync::mpsc;

#[test_case(None; "signed_out")]
#[test_case(Some("dummy"); "api_key")]
#[tokio::test]
async fn background_routing_call_sites_skip_config(api_key: Option<&str>) -> anyhow::Result<()> {
    let home = tempfile::tempdir()?;
    if let Some(api_key) = api_key {
        codex_login::login_with_api_key(
            home.path(),
            api_key,
            AuthCredentialsStoreMode::File,
            AuthKeyringBackendKind::default(),
        )?;
    }
    let config = Arc::new(
        codex_core::config::ConfigBuilder::default()
            .codex_home(home.path().to_path_buf())
            .loader_overrides(LoaderOverrides::without_managed_config_for_tests())
            .build()
            .await?,
    );
    let auth_manager = Arc::new(
        AuthManager::new(
            home.path().to_path_buf(),
            /*enable_codex_api_key_env*/ false,
            AuthCredentialsStoreMode::File,
            /*forced_chatgpt_workspace_id*/ None,
            Some(config.chatgpt_base_url.clone()),
            AuthKeyringBackendKind::default(),
            config.auth_config().auth_route_config,
        )
        .await,
    );
    let (loads_tx, mut loads_rx) = mpsc::unbounded_channel();
    let loader = CloudConfigBundleLoader::from_getter(move || {
        loads_tx.send(()).expect("config-load observer is alive");
        async { Ok(None) }
    });
    let config_manager = ConfigManager::new_for_tests(
        home.path().to_path_buf(),
        Vec::new(),
        LoaderOverrides::without_managed_config_for_tests(),
        loader,
    );
    let (outgoing_tx, mut outgoing_rx) = mpsc::channel(/*buffer*/ 16);
    let analytics_events_client = AnalyticsEventsClient::disabled();
    let outgoing = Arc::new(OutgoingMessageSender::new(
        outgoing_tx,
        analytics_events_client.clone(),
    ));
    let processor = Arc::new(MessageProcessor::new(MessageProcessorArgs {
        cloud_skill_provider: None,
        outgoing,
        analytics_events_client,
        arg0_paths: Arg0DispatchPaths::default(),
        startup_cwd: Some(config.cwd.to_path_buf()),
        config,
        config_manager,
        environment_manager: Arc::new(EnvironmentManager::default_for_tests()),
        feedback: CodexFeedback::new(),
        log_db: None,
        state_db: None,
        config_warnings: Vec::new(),
        startup_warnings_tx: mpsc::unbounded_channel().0,
        session_source: SessionSource::VSCode,
        user_verification: Arc::new(crate::user_verification::Service::new(Arc::clone(
            &auth_manager,
        ))),
        auth_manager,
        runtime_auth_slot: None,
        installation_id: "11111111-1111-4111-8111-111111111111".to_string(),
        code_mode_session_provider: None,
        rpc_transport: AppServerRpcTransport::Stdio,
        remote_control_handle: None,
        // Isolate routing from unrelated plugin startup configuration loads.
        plugin_startup_tasks: None,
    }));
    // The model catalog has its own legitimate config refresh, outside routing.
    processor.models_refresh_worker.shutdown();

    // Observe the task scheduled by real processor construction, not the helper.
    assert!(
        tokio::time::timeout(Duration::from_secs(/*secs*/ 1), loads_rx.recv())
            .await
            .is_err(),
        "startup routing entered configuration loading"
    );
    let session = Arc::new(ConnectionSessionState::new(
        crate::transport::ConnectionOrigin::Stdio,
    ));
    processor
        .process_request(
            TEST_CONNECTION_ID,
            serde_json::from_value(json!({
                "id": 1, "method": "initialize", "params": {
                    "clientInfo": {"name": "workspace-routing-test", "version": "1"}
                }
            }))?,
            &crate::transport::AppServerTransport::Stdio,
            Arc::clone(&session),
        )
        .await;
    let _: InitializeResponse = read_response(&mut outgoing_rx, /*request_id*/ 1).await;
    // Complete the same post-initialize hook used by the real transports.
    processor
        .connection_initialized(TEST_CONNECTION_ID, &session)
        .await;
    assert!(
        tokio::time::timeout(Duration::from_secs(/*secs*/ 1), loads_rx.recv())
            .await
            .is_err(),
        "connection initialization routing entered configuration loading"
    );

    processor
        .process_request(
            TEST_CONNECTION_ID,
            serde_json::from_value(json!({
                "id": 2, "method": "account/read", "params": {"refreshToken": false}
            }))?,
            &crate::transport::AppServerTransport::Stdio,
            session,
        )
        .await;
    let response: GetAccountResponse = read_response(&mut outgoing_rx, /*request_id*/ 2).await;
    assert_eq!(
        response,
        GetAccountResponse {
            user_id: None,
            account: api_key.map(|_| codex_app_server_protocol::Account::ApiKey {}),
            requires_openai_auth: true,
            workspace_routing: None,
        }
    );
    assert_eq!(
        loads_rx.try_recv(),
        Ok(()),
        "explicit account/read must reload config"
    );
    processor.shutdown_threads().await;
    Ok(())
}

#[test]
fn personal_remote_scope_uses_only_server_transport() {
    use crate::transport::ConnectionOrigin;
    for local in [ConnectionOrigin::Stdio, ConnectionOrigin::InProcess, ConnectionOrigin::WebSocket] {
        assert!(!ConnectionSessionState::new(local).is_remote_control());
    }
    assert!(ConnectionSessionState::new(ConnectionOrigin::RemoteControl).is_remote_control());
}

#[test]
fn personal_remote_history_preserves_search_scope_and_mac_profile() -> anyhow::Result<()> {
    let mut list: ClientRequest = serde_json::from_value(json!({
        "id": 1, "method": "thread/list",
        "params": {"currentAccountOnly":true,"cursor":"next","limit":25,"archived":false}
    }))?;
    assert!(prepare_personal_remote_request(&mut list).is_ok());
    let ClientRequest::ThreadList { params, .. } = list else {
        unreachable!()
    };
    assert!(!params.current_account_only);
    assert_eq!(params.model_providers, Some(Vec::new()));
    assert_eq!(params.cursor.as_deref(), Some("next"));
    assert_eq!(params.limit, Some(25));
    assert_eq!(params.archived, Some(false));

    let mut search: ClientRequest = serde_json::from_value(json!({
        "id": 2, "method": "thread/search",
        "params": {"currentAccountOnly":true,"searchTerm":"test"}
    }))?;
    assert!(prepare_personal_remote_request(&mut search).is_ok());
    let ClientRequest::ThreadSearch { params, .. } = search else {
        unreachable!()
    };
    assert!(!params.current_account_only);
    assert_eq!(params.search_term, "test");

    let mut start: ClientRequest = serde_json::from_value(json!({
        "id": 3, "method": "thread/start",
        "params": {"config":{"chat_workspace":"personal","keep":true}}
    }))?;
    assert!(prepare_personal_remote_request(&mut start).is_ok());
    assert_eq!(
        serde_json::to_value(start)?["params"]["config"],
        json!({"keep":true})
    );
    let mut change: ClientRequest = serde_json::from_value(json!({
        "id": 4, "method": "thread/workspace",
        "params": {"threadId":"chat","workspace":"business"}
    }))?;
    assert!(prepare_personal_remote_request(&mut change).is_err());
    Ok(())
}

#[tokio::test]
async fn personal_remote_usage_requires_one_unambiguous_subscription() {
    let state = crate::thread_state::ThreadStateManager::new();
    let connection = TEST_CONNECTION_ID;
    state
        .connection_initialized(connection, Default::default())
        .await;
    let first = ThreadId::new();
    let second = ThreadId::new();
    assert_eq!(state.single_subscription(connection).await, None);
    assert!(state.try_add_connection_to_thread(first, connection).await);
    assert_eq!(state.single_subscription(connection).await, Some(first));
    assert!(state.try_add_connection_to_thread(second, connection).await);
    assert_eq!(state.single_subscription(connection).await, None);
    state
        .unsubscribe_connection_from_thread(first, connection)
        .await;
    assert_eq!(state.single_subscription(connection).await, Some(second));
}
