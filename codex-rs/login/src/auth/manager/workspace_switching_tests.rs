#![cfg(test)]

//! Verifies workspace exchange persistence and failed-switch isolation.
//!
//! Auth environment readers share `codex_auth_env` with tests that override tokens.

use super::*;
use base64::Engine;
use pretty_assertions::assert_eq;
use tempfile::TempDir;
use wiremock::Mock;
use wiremock::MockServer;
use wiremock::ResponseTemplate;
use wiremock::matchers::body_json;
use wiremock::matchers::header;
use wiremock::matchers::method;
use wiremock::matchers::path;

fn token(workspace: &str, user: &str, plan: &str) -> String {
    let claims = json!({
        "exp": (Utc::now() + chrono::Duration::hours(/*hours*/ 1)).timestamp(),
        "email": "person@example.com",
        "https://api.openai.com/auth": {
            "chatgpt_account_id": workspace,
            "chatgpt_user_id": user,
            "chatgpt_plan_type": plan,
        },
    });
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string());
    format!("e30.{encoded}.signature")
}

async fn session(server: &MockServer) -> anyhow::Result<(TempDir, AuthManager, AuthDotJson)> {
    let home = tempfile::tempdir()?;
    let jwt = token("personal", "user-1", "plus");
    let snapshot = AuthDotJson {
        auth_mode: Some(AuthMode::Chatgpt),
        openai_api_key: None,
        tokens: Some(TokenData {
            id_token: parse_chatgpt_jwt_claims(&jwt)?,
            access_token: jwt,
            refresh_token: "retained-refresh-token".into(),
            account_id: Some("personal".into()),
            login_owner_id: Some("login-1".into()),
            oauth_provenance: None,
        }),
        last_refresh: Some(Utc::now()),
        agent_identity: None,
        personal_access_token: None,
        bedrock_api_key: None,
        bedrock_access_keys: None,
    };
    create_auth_storage(
        home.path().to_path_buf(),
        AuthCredentialsStoreMode::File,
        AuthKeyringBackendKind::default(),
    )
    .save(&snapshot)?;
    let manager = AuthManager::new(
        home.path().to_path_buf(),
        /*enable_codex_api_key_env*/ false,
        AuthCredentialsStoreMode::File,
        /*forced_chatgpt_workspace_id*/ None,
        Some(server.uri()),
        AuthKeyringBackendKind::default(),
        crate::test_support::transport_default_auth_route_config(),
    )
    .await;
    Ok((home, manager, snapshot))
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn workspace_switch_preserves_login_and_survives_reload() -> anyhow::Result<()> {
    let server = MockServer::start().await;
    let (home, manager, snapshot) = session(&server).await?;
    let access_token = token("business", "user-1", "business");
    Mock::given(method("POST"))
        .and(path("/accounts/switch-workspace-token"))
        .and(header(
            "authorization",
            format!("Bearer {}", snapshot.tokens.as_ref().unwrap().access_token),
        ))
        .and(body_json(json!({"workspace_id": "business"})))
        .respond_with(
            ResponseTemplate::new(/*s*/ 200).set_body_json(json!({"access_token": access_token})),
        )
        .expect(/*r*/ 1)
        .mount(&server)
        .await;
    let before = *manager.auth_change_state_receiver().borrow();
    manager.switch_workspace("login-1", "business").await?;
    enforce_login_restrictions(&AuthConfig {
        codex_home: home.path().to_path_buf(),
        auth_credentials_store_mode: AuthCredentialsStoreMode::File,
        keyring_backend_kind: AuthKeyringBackendKind::default(),
        forced_login_method: None,
        forced_chatgpt_workspace_id: Some(vec!["business".into()]),
        managed_auth_policy: ManagedAuthPolicy::default(),
        chatgpt_base_url: Some(server.uri()),
        auth_route_config: crate::test_support::transport_default_auth_route_config(),
    })
    .await?;
    manager.reload().await;
    let auth = manager.auth_cached().unwrap();
    let mut expected = snapshot.clone();
    let tokens = expected.tokens.as_mut().unwrap();
    tokens.access_token = access_token;
    tokens.account_id = Some("business".into());
    assert_eq!(auth.get_current_auth_json(), Some(expected));
    assert_eq!(
        (
            auth.get_account_id(),
            auth.get_chatgpt_user_id(),
            auth.account_plan_type()
        ),
        (
            Some("business".into()),
            Some("user-1".into()),
            Some(AccountPlanType::Business)
        ),
    );
    assert!(
        manager
            .auth_change_state_receiver()
            .borrow()
            .owner_generation
            > before.owner_generation
    );
    manager.switch_workspace("login-1", "business").await?;
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn workspace_switch_rejects_stale_agent_identity_and_rolls_back_conditionally()
-> anyhow::Result<()> {
    let server = MockServer::start().await;
    let (_home, manager, snapshot) = session(&server).await?;
    let original_auth = manager.auth_cached().unwrap();
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(/*s*/ 200)
                .set_body_json(json!({"access_token": token("business", "user-1", "business")})),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(body_json(json!({"workspace_id": "personal"})))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token": token("personal", "user-1", "plus")})),
        )
        .with_priority(1)
        .expect(1)
        .mount(&server)
        .await;
    let switched = manager.switch_workspace("login-1", "business").await?;
    let selected = manager.auth_cached().unwrap().get_current_auth_json();
    let error = original_auth
        .persist_managed_chatgpt_agent_identity_record(AgentIdentityAuthRecord {
            agent_runtime_id: "runtime-personal".into(),
            agent_private_key: "private-key-personal".into(),
            account_id: "personal".into(),
            chatgpt_user_id: "user-1".into(),
            email: None,
            plan_type: AccountPlanType::Plus,
            chatgpt_account_is_fedramp: false,
            task_id: None,
        })
        .unwrap_err();
    assert!(error.to_string().contains("Account changed"));
    manager.reload().await;
    assert_eq!(
        manager.auth_cached().unwrap().get_current_auth_json(),
        selected
    );
    manager.rollback_workspace_switch(switched).await?;
    assert_eq!(
        manager.auth_cached().unwrap().get_current_auth_json(),
        Some(snapshot)
    );
    let switched = manager.switch_workspace("login-1", "business").await?;
    manager.logout().await?;
    assert_eq!(
        manager
            .rollback_workspace_switch(switched)
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::Interrupted
    );
    assert!(manager.auth_cached().is_none());
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn workspace_switch_rejection_preserves_current_login() -> anyhow::Result<()> {
    for (status, response) in [
        (
            403,
            json!({"error": {"code": "invalid_workspace_selected"}}),
        ),
        (
            200,
            json!({"access_token": token("business", "another-user", "business")}),
        ),
        (
            200,
            json!({"access_token": token("wrong-workspace", "user-1", "business")}),
        ),
    ] {
        let server = MockServer::start().await;
        let (_home, manager, snapshot) = session(&server).await?;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(status).set_body_json(response))
            .expect(/*r*/ 1)
            .mount(&server)
            .await;
        assert!(
            manager
                .switch_workspace("login-1", "business")
                .await
                .is_err()
        );
        manager.reload().await;
        assert_eq!(
            manager.auth_cached().unwrap().get_current_auth_json(),
            Some(snapshot)
        );
    }
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn workspace_switch_obeys_workspace_policy() -> anyhow::Result<()> {
    let server = MockServer::start().await;
    let (_home, manager, snapshot) = session(&server).await?;
    manager.set_forced_chatgpt_workspace_id(Some(vec!["personal".into()]));
    assert_eq!(
        manager
            .switch_workspace("login-1", "business")
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::PermissionDenied
    );
    assert!(server.received_requests().await.unwrap().is_empty());
    assert_eq!(
        manager.auth_cached().unwrap().get_current_auth_json(),
        Some(snapshot)
    );
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn workspace_switch_does_not_restore_a_logged_out_session() -> anyhow::Result<()> {
    let server = MockServer::start().await;
    let (home, manager, _) = session(&server).await?;
    let received = Arc::new(tokio::sync::Notify::new());
    let notify = received.clone();
    Mock::given(method("POST"))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            ResponseTemplate::new(/*s*/ 200)
                .set_body_json(json!({"access_token": token("business", "user-1", "business")}))
                .set_delay(Duration::from_millis(/*millis*/ 100))
        })
        .expect(/*r*/ 1)
        .mount(&server)
        .await;
    let (switched, logged_out) =
        tokio::join!(manager.switch_workspace("login-1", "business"), async {
            received.notified().await;
            manager.logout().await
        },);
    logged_out?;
    assert_eq!(switched.unwrap_err().kind(), io::ErrorKind::Interrupted);
    assert!(manager.auth_cached().is_none());
    assert!(
        create_auth_storage(
            home.path().to_path_buf(),
            AuthCredentialsStoreMode::File,
            AuthKeyringBackendKind::default()
        )
        .load()?
        .is_none()
    );
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn workspace_switch_rejects_a_session_from_a_previous_login() -> anyhow::Result<()> {
    let server = MockServer::start().await;
    let (home, manager, mut snapshot) = session(&server).await?;
    let session_id = manager
        .auth_cached()
        .unwrap()
        .managed_account_session_id()
        .unwrap();
    let jwt = token("personal", "user-1", "plus");
    let tokens = snapshot.tokens.as_mut().unwrap();
    tokens.login_owner_id = Some("new-login".into());
    tokens.id_token = parse_chatgpt_jwt_claims(&jwt)?;
    tokens.access_token = jwt;
    save_auth(
        home.path(),
        &snapshot,
        AuthCredentialsStoreMode::File,
        AuthKeyringBackendKind::default(),
    )?;
    manager.reload().await;
    assert_eq!(
        manager
            .switch_workspace(&session_id, "business")
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidInput
    );
    assert!(server.received_requests().await.unwrap().is_empty());
    assert_eq!(
        manager.auth_cached().unwrap().get_current_auth_json(),
        Some(snapshot)
    );
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn workspace_sso_only_commits_for_the_requesting_login_and_workspace() -> anyhow::Result<()> {
    let backend = MockServer::start().await;
    let (_home, manager, original) = session(&backend).await?;
    let login = manager.auth_cached().unwrap().workspace_login(
        "login-1",
        "team".into(),
        /*connection*/ None,
    )?;
    let result = |workspace: &str, user: &str| -> anyhow::Result<AuthDotJson> {
        let mut updated = original.clone();
        let tokens = updated.tokens.as_mut().unwrap();
        tokens.access_token = token(workspace, user, "business");
        tokens.id_token = parse_chatgpt_jwt_claims(&tokens.access_token)?;
        tokens.account_id = Some(workspace.into());
        tokens.login_owner_id = Some("new-login".into());
        Ok(updated)
    };
    assert!(login.save(result("team", "different-user")?).is_err());
    assert!(login.save(result("other-workspace", "user-1")?).is_err());
    assert_eq!(login.storage.load_account_grant()?, Some(original.clone()));
    login.save(result("team", "user-1")?)?;
    let selected = login.storage.load_account_grant()?.unwrap().tokens.unwrap();
    assert_eq!(selected.account_id.as_deref(), Some("team"));
    assert_eq!(selected.login_owner_id.as_deref(), Some("login-1"));
    manager.logout().await?;
    assert!(login.save(result("team", "user-1")?).is_err());
    assert!(login.storage.load_account_grant()?.is_none());
    Ok(())
}

// Two independent browser grants for one user. Never copy a rotating refresh
// token between stores. Only the synthetic account service below receives it.
async fn workspace_grant(
    server: &MockServer,
    account: &str,
    plan: &str,
) -> anyhow::Result<(TempDir, Arc<AuthManager>)> {
    let (home, manager, mut snapshot) = session(server).await?;
    let tokens = snapshot.tokens.as_mut().unwrap();
    tokens.access_token = token(account, "user-1", plan);
    tokens.id_token = parse_chatgpt_jwt_claims(&tokens.access_token)?;
    tokens.account_id = Some(account.into());
    tokens.login_owner_id = Some(format!("login-{account}"));
    tokens.refresh_token = format!("{account}-0");
    tokens.oauth_provenance = Some(AccountOAuthProvenance {
        issuer: server.uri(),
        client_id: "codex-client".into(),
    });
    create_auth_storage(
        home.path().to_path_buf(),
        AuthCredentialsStoreMode::File,
        AuthKeyringBackendKind::default(),
    )
    .save(&snapshot)?;
    manager.set_forced_chatgpt_workspace_id(Some(vec![account.to_owned()]));
    manager.reload().await;
    Ok((home, Arc::new(manager)))
}

async fn rotation(server: &MockServer, account: &str, plan: &str, round: u32) {
    let access = format!("{}{round}", token(account, "user-1", plan));
    Mock::given(method("POST"))
        .and(path("/oauth/token"))
        .and(wiremock::matchers::body_partial_json(json!({
            "grant_type": "refresh_token",
            "refresh_token": format!("{account}-{}", round - 1),
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": access,
            "id_token": access,
            "refresh_token": format!("{account}-{round}"),
        })))
        .expect(1)
        .mount(server)
        .await;
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn concurrent_workspace_grants_rotate_independently_in_one_process() -> anyhow::Result<()> {
    let server = MockServer::start().await;
    let (_p, personal) = workspace_grant(&server, "personal", "plus").await?;
    let (_b, business) = workspace_grant(&server, "business", "business").await?;
    let owners = [personal.auth_owner(), business.auth_owner()];
    for round in 1..=3 {
        rotation(&server, "personal", "plus", round).await;
        rotation(&server, "business", "business", round).await;
        let p = personal.auth_cached().unwrap();
        let b = business.auth_cached().unwrap();
        // Two chats on each workspace reach the same token expiry. Each pair
        // must converge on one rotation, independently of the other pair.
        let (p1, b1, p2, b2) = tokio::join!(
            personal.refresh_token_if_unchanged(&p),
            business.refresh_token_if_unchanged(&b),
            personal.refresh_token_if_unchanged(&p),
            business.refresh_token_if_unchanged(&b),
        );
        p1?;
        b1?;
        p2?;
        b2?;
        for (manager, account, plan) in [
            (&personal, "personal", AccountPlanType::Plus),
            (&business, "business", AccountPlanType::Business),
        ] {
            manager.reload().await;
            let auth = manager.auth_cached().unwrap();
            assert_eq!(auth.get_account_id().as_deref(), Some(account));
            assert_eq!(auth.get_chatgpt_user_id().as_deref(), Some("user-1"));
            assert_eq!(auth.account_plan_type(), Some(plan));
            let tokens = auth.get_token_data()?;
            assert_eq!(tokens.refresh_token, format!("{account}-{round}"));
            assert_eq!(
                parse_chatgpt_jwt_claims(&tokens.access_token)?.chatgpt_account_id.as_deref(),
                Some(account)
            );
            assert_eq!(manager.workspace_epoch(), 0);
        }
        assert!(owners.iter().all(AuthOwner::is_current));
    }
    assert_eq!(server.received_requests().await.unwrap().len(), 6);
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn concurrent_workspace_grants_isolate_failed_refresh_and_logout() -> anyhow::Result<()> {
    let server = MockServer::start().await;
    let (_p, personal) = workspace_grant(&server, "personal", "plus").await?;
    let (_b, business) = workspace_grant(&server, "business", "business").await?;
    let before = personal.auth_cached().unwrap().get_token_data()?;
    let owner = business.auth_owner();
    Mock::given(method("POST"))
        .and(path("/oauth/token"))
        .and(wiremock::matchers::body_partial_json(json!({"refresh_token": "personal-0"})))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({
            "error": {"code": "refresh_token_invalidated"}
        })))
        .expect(1)
        .mount(&server)
        .await;
    rotation(&server, "business", "business", 1).await;
    let (failed, refreshed) = tokio::join!(personal.refresh_token(), business.refresh_token());
    assert!(failed.is_err());
    refreshed?;
    assert_eq!(personal.auth_cached().unwrap().get_token_data()?, before);
    personal.logout().await?;
    assert!(personal.auth_cached().is_none());
    rotation(&server, "business", "business", 2).await;
    business.refresh_token().await?;
    assert!(owner.is_current());
    assert_eq!(business.workspace_epoch(), 0);
    let auth = business.auth_cached().unwrap();
    assert_eq!(auth.get_account_id().as_deref(), Some("business"));
    assert_eq!(auth.get_token_data()?.refresh_token, "business-2");
    Ok(())
}

async fn chat_fixture(
    server: &MockServer,
) -> anyhow::Result<(TempDir, Arc<AuthManager>, AuthDotJson)> {
    let (home, manager, original) = session(server).await?;
    std::fs::write(home.path().join("chat-workspaces.json"), serde_json::to_vec(&json!({
        "enabled": true, "default": "personal", "personal": "personal", "business": "business"
    }))?)?;
    for (account, plan) in [("personal", "plus"), ("business", "business")] {
        let path = home.path().join("chat-workspaces").join(account);
        std::fs::create_dir_all(&path)?;
        let mut snapshot = original.clone();
        let tokens = snapshot.tokens.as_mut().unwrap();
        tokens.access_token = token(account, "user-1", plan);
        tokens.id_token = parse_chatgpt_jwt_claims(&tokens.access_token)?;
        tokens.account_id = Some(account.into());
        tokens.login_owner_id = Some(format!("login-{account}"));
        tokens.refresh_token = format!("{account}-0");
        tokens.oauth_provenance = Some(AccountOAuthProvenance {
            issuer: server.uri(),
            client_id: "codex-client".into(),
        });
        create_auth_storage(path, AuthCredentialsStoreMode::File, AuthKeyringBackendKind::default())
            .save(&snapshot)?;
    }
    Ok((home, Arc::new(manager), original))
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn chat_workspace_selection_persists_and_only_moves_one_root() -> anyhow::Result<()> {
    use codex_protocol::ThreadId;
    let server = MockServer::start().await;
    let (home, root, original) = chat_fixture(&server).await?;
    let id = ThreadId::new();
    let other = ThreadId::new();
    let a = root.for_chat_workspace(id, None, None, false).await?.unwrap();
    let b = root.for_chat_workspace(other, None, None, false).await?.unwrap();
    assert!(!a.select_chat_workspace(id, "personal").await?);
    assert!(a.select_chat_workspace(other, "business").await.is_err());
    assert!(a.select_chat_workspace(id, "../business").await.is_err());
    assert!(a.select_chat_workspace(id, "business").await?);
    assert_eq!(a.workspace_epoch(), 1);
    assert_eq!(b.workspace_epoch(), 0);
    assert_eq!(root.workspace_epoch(), 0);
    assert_eq!(root.auth_cached().unwrap().get_current_auth_json(), Some(original));
    assert_eq!(b.chat_workspace().as_deref(), Some("personal"));
    let reloaded = root.for_chat_workspace(id, None, None, false).await?.unwrap();
    assert_eq!(reloaded.auth_cached().unwrap().get_account_id().as_deref(), Some("business"));
    let fork_id = ThreadId::new();
    let fork = root.for_chat_workspace(fork_id, Some(id), None, false).await?.unwrap();
    assert_eq!(fork.chat_workspace().as_deref(), Some("business"));
    assert!(fork.select_chat_workspace(fork_id, "personal").await?);
    assert_eq!(a.chat_workspace().as_deref(), Some("business"));
    std::fs::remove_file(home.path().join("chat-workspaces.json"))?;
    assert!(root.for_chat_workspace(id, None, None, false).await.is_err());
    assert!(root.for_chat_workspace(ThreadId::new(), None, None, false).await?.is_none());
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn chat_workspace_refresh_rejects_mismatches_before_persistence() -> anyhow::Result<()> {
    use codex_protocol::ThreadId;
    let server = MockServer::start().await;
    let (home, root, _) = chat_fixture(&server).await?;
    let storage = create_auth_storage(
        home.path().join("chat-workspaces/personal"),
        AuthCredentialsStoreMode::File,
        AuthKeyringBackendKind::default(),
    );
    let before = storage.load()?;
    let valid = token("personal", "user-1", "plus");
    let wrong = token("business", "user-1", "business");
    for response in [
        json!({"access_token": wrong, "refresh_token":"rotated"}),
        json!({"access_token": wrong, "id_token": wrong}),
        json!({"access_token": valid, "id_token": wrong}),
        json!({"access_token": token("personal", "another-user", "plus")}),
        json!({"access_token": token("personal", "user-1", "business")}),
        json!({"access_token": valid, "id_token": token("personal", "user-1", "free")}),
        json!({"access_token": valid, "refresh_token": ""}),
        json!({"access_token": "malformed"}),
        json!({"refresh_token": "rotated"}),
    ] {
        server.reset().await;
        let chat = root.for_chat_workspace(ThreadId::new(), None, None, true).await?.unwrap();
        Mock::given(method("POST")).and(path("/oauth/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(response))
            .expect(1).mount(&server).await;
        assert!(matches!(chat.refresh_token().await, Err(RefreshTokenError::Permanent(_))));
        assert_eq!(storage.load()?, before);
        assert_eq!(chat.auth_cached().unwrap().get_current_auth_json(), before);
        assert_eq!(chat.workspace_epoch(), 0);
    }
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn chat_workspace_refresh_coalesces_across_roots_and_follows_moves() -> anyhow::Result<()> {
    use codex_protocol::ThreadId;
    let server = MockServer::start().await;
    let (_home, root, _) = chat_fixture(&server).await?;
    let id = ThreadId::new();
    let a = root.for_chat_workspace(id, None, None, false).await?.unwrap();
    let b = root.for_chat_workspace(ThreadId::new(), None, None, false).await?.unwrap();
    rotation(&server, "personal", "plus", 1).await;
    let (left, right) = tokio::join!(a.refresh_token(), b.refresh_token());
    left?;
    right?;
    for chat in [&a, &b] {
        assert_eq!(chat.auth_cached().unwrap().get_token_data()?.refresh_token, "personal-1");
    }
    a.select_chat_workspace(id, "business").await?;
    rotation(&server, "business", "business", 1).await;
    rotation(&server, "personal", "plus", 2).await;
    let (left, right) = tokio::join!(a.refresh_token(), b.refresh_token());
    left?;
    right?;
    assert_eq!(a.auth_cached().unwrap().get_token_data()?.refresh_token, "business-1");
    assert_eq!(b.auth_cached().unwrap().get_token_data()?.refresh_token, "personal-2");
    assert_eq!(server.received_requests().await.unwrap().len(), 3);
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn chat_business_profiles_bind_owner_and_independent_memberships() -> anyhow::Result<()> {
    use codex_protocol::ThreadId;

    let server = MockServer::start().await;
    let (home, root, original) = chat_fixture(&server).await?;
    let settings = home.path().join("chat-workspaces.json");
    let names = ["studio", "office", "east", "west"].map(str::to_string);
    for (name, account, user) in [
        ("studio", "business", "user-2"),
        ("office", "company", "user-3"),
        ("east", "east-workspace", "user-1"),
        ("west", "company", "user-4"),
    ] {
        let path = home.path().join("chat-workspaces").join(name);
        std::fs::create_dir_all(&path)?;
        let mut snapshot = original.clone();
        let tokens = snapshot.tokens.as_mut().unwrap();
        tokens.access_token = token(account, user, "business");
        tokens.id_token = parse_chatgpt_jwt_claims(&tokens.access_token)?;
        tokens.account_id = Some(account.into());
        tokens.login_owner_id = Some(format!("login-{name}"));
        tokens.refresh_token = format!("{name}-0");
        tokens.oauth_provenance = Some(AccountOAuthProvenance {
            issuer: server.uri(),
            client_id: "codex-client".into(),
        });
        create_auth_storage(path, AuthCredentialsStoreMode::File, AuthKeyringBackendKind::default())
            .save(&snapshot)?;
    }
    let preview = AuthManager::chat_workspace_setup(home.path(), &names, false, false, &crate::test_support::transport_default_auth_route_config()).await?;
    assert!(!preview.contains("refresh_token"));
    assert!(!preview.contains("studio-0"));
    let mut config: serde_json::Value = serde_json::from_str(&preview)?;
    assert_eq!(config["enabled"], false);
    assert_eq!(config["owner"], "user-1");
    config["enabled"] = json!(true);
    config["default"] = json!("studio");
    std::fs::write(&settings, serde_json::to_vec(&config)?)?;
    assert_eq!(AuthManager::chat_workspace_names(home.path()).await?.len(), 6);
    let id = ThreadId::new();
    let chat = root.for_chat_workspace(id, None, None, false).await?.unwrap();
    assert_eq!(chat.chat_workspace().as_deref(), Some("studio"));
    let peer = root.for_chat_workspace(ThreadId::new(), None, Some("business"), false).await?.unwrap();
    let other = root.for_chat_workspace(ThreadId::new(), None, Some("studio"), false).await?.unwrap();
    // Two users in the same workspace have distinct credentials. Chats using
    // a single membership coalesce their refresh into one request.
    rotation(&server, "business", "business", 1).await;
    Mock::given(method("POST")).and(path("/oauth/token"))
        .and(wiremock::matchers::body_partial_json(json!({"refresh_token": "studio-0"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": token("business", "user-2", "business"),
            "refresh_token": "studio-1",
        }))).expect(1).mount(&server).await;
    let (a, b, c) = tokio::join!(chat.refresh_token(), peer.refresh_token(), other.refresh_token());
    a?;
    b?;
    c?;
    assert_eq!(server.received_requests().await.unwrap().len(), 2);
    assert_eq!(peer.auth_cached().unwrap().get_token_data()?.refresh_token, "business-1");
    for manager in [&chat, &other] {
        assert_eq!(manager.auth_cached().unwrap().get_token_data()?.refresh_token, "studio-1");
    }
    assert!(chat.select_chat_workspace(id, "business").await?);
    assert_eq!(chat.auth_cached().unwrap().get_chatgpt_user_id().as_deref(), Some("user-1"));
    for name in &names {
        assert!(chat.select_chat_workspace(id, name).await?);
        let reloaded = root.for_chat_workspace(id, None, None, false).await?.unwrap();
        assert_eq!(reloaded.chat_workspace().as_ref(), Some(name));
    }
    let saved = std::fs::read(home.path().join(format!("chat-workspaces/threads/{id}.json")))?;
    for key in ["owner", "user", "account", "name"] {
        let mut invalid = config.clone();
        match key {
            "owner" => invalid["owner"] = json!("other-owner"),
            "name" => invalid["additional_business"][3]["name"] = json!("office"),
            _ => invalid["additional_business"][3][key] = json!("other-id"),
        }
        std::fs::write(&settings, serde_json::to_vec(&invalid)?)?;
        assert!(root.for_chat_workspace(id, None, None, false).await.is_err());
        assert!(chat.select_chat_workspace(id, "west").await.is_err());
        assert_eq!(chat.chat_workspace().as_deref(), Some("west"));
        assert_eq!(std::fs::read(home.path().join(format!("chat-workspaces/threads/{id}.json")))?, saved);
    }
    assert_eq!(root.auth_cached().unwrap().get_current_auth_json(), Some(original));
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn chat_business_profiles_reject_unsafe_or_ambiguous_assignments() -> anyhow::Result<()> {
    use codex_protocol::ThreadId;

    let server = MockServer::start().await;
    let (home, root, _) = chat_fixture(&server).await?;
    let settings = home.path().join("chat-workspaces.json");
    let mut config = json!({
        "enabled": true, "default": "personal", "owner": "user-1",
        "personal": "personal", "business": "business",
        "additional_business": [{"name": "extra", "account": "company", "user": "user-2"}]
    });
    for name in ["", "../test", "/tmp", "Work", "personal", "business", "threads", "a/b", "."] {
        config["additional_business"][0]["name"] = json!(name);
        std::fs::write(&settings, serde_json::to_vec(&config)?)?;
        assert!(AuthManager::chat_workspace_names(home.path()).await.is_err());
        assert!(AuthManager::chat_workspace_setup(home.path(), &[name.to_string()], false, false, &crate::test_support::transport_default_auth_route_config()).await.is_err());
    }
    config["additional_business"][0] = json!({"name": "copy", "account": "business", "user": "user-1"});
    std::fs::write(&settings, serde_json::to_vec(&config)?)?;
    assert!(root.for_chat_workspace(ThreadId::new(), None, None, false).await.is_err());
    config["additional_business"][0]["user"] = json!("user-2");
    config["owner"] = serde_json::Value::Null;
    std::fs::write(&settings, serde_json::to_vec(&config)?)?;
    assert!(root.for_chat_workspace(ThreadId::new(), None, None, false).await.is_err());
    assert!(server.received_requests().await.unwrap().is_empty());
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn chat_auto_selection_requires_verified_usage_and_preserves_manual_choices() -> anyhow::Result<()> {
    use codex_protocol::ThreadId;

    let server = MockServer::start().await;
    let (home, root, _) = chat_fixture(&server).await?;
    let settings = home.path().join("chat-workspaces.json");
    let mut config: serde_json::Value = serde_json::from_str(
        &AuthManager::chat_workspace_setup(home.path(), &[], true, false, &crate::test_support::transport_default_auth_route_config()).await?
    )?;
    assert_eq!(config["auto_select"], json!(["personal", "business"]));
    config["enabled"] = json!(true);
    std::fs::write(&settings, serde_json::to_vec(&config)?)?;
    // No discovery provider is installed in this fixture. Never substitute
    // the default for a failed automatic selection or leave a provisional pin.
    let id = ThreadId::new();
    assert!(root.for_new_chat_workspace(id, false).await.is_err());
    assert!(!home.path().join(format!("chat-workspaces/threads/{id}.json")).exists());
    let manual = root.for_chat_workspace(id, None, Some("business"), false).await?.unwrap();
    assert_eq!(manual.chat_workspace().as_deref(), Some("business"));
    let restored = root.for_chat_workspace(id, None, None, false).await?.unwrap();
    assert_eq!(restored.chat_workspace().as_deref(), Some("business"));
    for invalid in [json!(["personal", "personal"]), json!(["missing"])] {
        config["auto_select"] = invalid;
        std::fs::write(&settings, serde_json::to_vec(&config)?)?;
        assert!(AuthManager::chat_workspace_names(home.path()).await.is_err());
    }
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn chat_owner_rejects_ambiguous_credentials_before_network() -> anyhow::Result<()> {
    let server = MockServer::start().await;
    let (home, root, _) = chat_fixture(&server).await?;
    let route = crate::test_support::transport_default_auth_route_config();
    let preview = AuthManager::chat_workspace_setup(home.path(), &[], true, true, &route).await?;
    assert_eq!(serde_json::from_str::<serde_json::Value>(&preview)?["owner_profile"], "personal");
    let settings = home.path().join("chat-workspaces.json");
    let mut config = json!({
        "enabled": true, "owner": "user-1", "default": "personal",
        "personal": "personal", "owner_profile": "personal",
    });
    std::fs::write(&settings, serde_json::to_vec(&config)?)?;
    assert_eq!(AuthManager::chat_workspace_names(home.path()).await?, vec!["personal".to_string()]);
    let scoped = root.for_chat_workspace(codex_protocol::ThreadId::new(), None, None, false).await?.unwrap();
    assert!(scoped.logout().await.is_err());
    assert!(root.auth_cached().is_some());
    for (key, value) in [
        ("owner_profile", json!("business")),
        ("business", json!("business")),
        ("owner", serde_json::Value::Null),
        ("auto_select", json!(["business"])),
    ] {
        let mut invalid = config.clone();
        invalid[key] = value;
        std::fs::write(&settings, serde_json::to_vec(&invalid)?)?;
        assert!(AuthManager::chat_workspace_names(home.path()).await.is_err());
    }
    config["business"] = json!("business");
    config["owner_profile"] = serde_json::Value::Null;
    std::fs::write(&settings, serde_json::to_vec(&config)?)?;
    let file = home.path().join("chat-workspaces/personal/auth.json");
    let mut mixed: serde_json::Value = serde_json::from_slice(&std::fs::read(&file)?)?;
    mixed["personal_access_token"] = json!("at-fake");
    for data in [
        mixed,
        json!({"personal_access_token": "not-a-pat"}),
        json!({"personal_access_token": "at-fake", "OPENAI_API_KEY": "invalid"}),
    ] {
        std::fs::write(&file, serde_json::to_vec(&data)?)?;
        assert!(AuthManager::chat_workspace_setup(home.path(), &[], true, false, &route).await.is_err());
        assert!(root.for_chat_workspace(codex_protocol::ThreadId::new(), None, None, false).await.is_err());
    }
    assert!(server.received_requests().await.unwrap().is_empty());
    Ok(())
}

#[tokio::test]
#[serial(codex_auth_env)]
async fn chat_owner_is_the_only_rotator_and_validates_the_issuer_response() -> anyhow::Result<()> {
    use codex_protocol::ThreadId;

    let server = MockServer::start().await;
    let (home, root) = workspace_grant(&server, "business", "business").await?;
    let route = crate::test_support::transport_default_auth_route_config();
    let preview = AuthManager::chat_workspace_setup(home.path(), &[], false, true, &route).await?;
    let mut settings: serde_json::Value = serde_json::from_str(&preview)?;
    assert_eq!(settings["owner_profile"], "business");
    assert!(settings.get("personal").is_none());
    settings["enabled"] = json!(true);
    std::fs::write(home.path().join("chat-workspaces.json"), serde_json::to_vec(&settings)?)?;
    let left = root.for_chat_workspace(ThreadId::new(), None, None, true).await?.unwrap();
    let right = root.for_chat_workspace(ThreadId::new(), None, None, true).await?.unwrap();
    rotation(&server, "business", "business", 1).await;
    let expected = root.auth_cached().unwrap();
    let (a, b, c) = tokio::join!(
        left.refresh_token_if_unchanged(&expected),
        right.refresh_token_if_unchanged(&expected),
        root.refresh_token_if_unchanged(&expected),
    );
    a?;
    b?;
    c?;
    for manager in [&root, &left, &right] {
        assert_eq!(manager.auth_cached().unwrap().get_token_data()?.refresh_token, "business-1");
    }
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
    let unchanged = std::fs::read(home.path().join("auth.json"))?;
    Mock::given(method("POST")).and(path("/oauth/token"))
        .and(wiremock::matchers::body_partial_json(json!({"refresh_token": "business-1"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": token("business", "wrong-user", "team"),
            "refresh_token": "must-not-save",
        }))).expect(1).mount(&server).await;
    assert!(left.refresh_token().await.is_err());
    assert_eq!(std::fs::read(home.path().join("auth.json"))?, unchanged);
    assert!(!home.path().join("chat-workspaces/business/auth.json").exists());
    Ok(())
}
