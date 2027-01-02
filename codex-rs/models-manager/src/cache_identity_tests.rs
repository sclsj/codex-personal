//! Coverage for cache identity validation and conditional freshness updates.

use super::*;
use pretty_assertions::assert_eq;

#[tokio::test]
async fn mismatched_and_legacy_cache_entries_fetch_the_current_catalog() {
    for identity in [None, Some("other-provider-or-account".to_string())] {
        let stale = remote_model("stale", "Stale", /*priority*/ 0);
        let current = remote_model("current", "Current", /*priority*/ 0);
        let cache = TestModelsCache::with_entry(ModelsCacheEntry {
            fetched_at: Utc::now(),
            etag: Some("old-etag".into()),
            client_version: Some(crate::client_version_to_whole()),
            identity,
            models: vec![stale],
        });
        let endpoint = TestModelsEndpoint::new(vec![vec![current.clone()]]);
        let manager = OpenAiModelsManager::new_with_cache(
            cache.clone(),
            endpoint.clone(),
            Some(AuthManager::from_auth_for_testing(
                CodexAuth::create_dummy_chatgpt_auth_for_testing(),
            )),
        );
        manager
            .ensure_initialized(DEFAULT_HTTP_CLIENT_FACTORY)
            .await;
        assert_eq!(
            manager
                .raw_model_catalog(RefreshStrategy::InMemory, DEFAULT_HTTP_CLIENT_FACTORY)
                .await
                .models,
            vec![current.clone()]
        );
        assert_eq!(endpoint.fetch_count(), 1);
    }
}

#[tokio::test]
async fn matching_etag_cannot_renew_a_different_identity_or_catalog() {
    let home = tempdir().unwrap();
    let cache = FileModelsCache::new(home.path().join(MODEL_CACHE_FILE), DEFAULT_MODEL_CACHE_TTL);
    let expected = ModelsCacheEntry {
        fetched_at: Utc::now() - chrono::Duration::hours(1),
        etag: Some("etag".into()),
        client_version: Some(crate::client_version_to_whole()),
        identity: Some("first-account".into()),
        models: vec![remote_model("model", "Model", /*priority*/ 0)],
    };
    for (key, etag, version) in [
        ("other-account", "etag", crate::client_version_to_whole()),
        (
            "first-account",
            "new-etag",
            crate::client_version_to_whole(),
        ),
        ("first-account", "etag", "other-version".into()),
    ] {
        let stored = ModelsCacheEntry {
            identity: Some(key.into()),
            etag: Some(etag.into()),
            client_version: Some(version),
            ..expected.clone()
        };
        cache.store(&stored).await.unwrap();
        cache
            .refresh_ttl(
                expected.client_version.as_deref().unwrap(),
                expected.identity.as_deref().unwrap(),
                expected.etag.as_deref().unwrap(),
            )
            .await
            .unwrap();
        let actual: ModelsCacheEntry = serde_json::from_slice(
            &tokio::fs::read(home.path().join(MODEL_CACHE_FILE))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(actual, stored);
    }
}

#[tokio::test]
async fn chat_profiles_do_not_evict_each_other_or_the_desktop_catalog() {
    let home = tempdir().unwrap();
    let default = ModelCatalogSettings::disk(home.path().to_path_buf());
    let mut first = default.clone();
    first.scope_chat_cache("first");
    let mut second = default.clone();
    second.scope_chat_cache("second");
    let mut child = first.clone();
    child.cache = child
        .cache
        .unwrap()
        .for_originator(ModelCatalogOriginator::Chat);
    child.scope_chat_cache("first");
    let version = crate::client_version_to_whole();
    let partitions = [default, first, second, child];
    for (index, settings) in partitions.iter().enumerate() {
        let entry = ModelsCacheEntry {
            fetched_at: Utc::now(),
            etag: None,
            client_version: Some(version.clone()),
            identity: Some(index.to_string()),
            models: Vec::new(),
        };
        settings
            .cache
            .as_ref()
            .unwrap()
            .store(&entry)
            .await
            .unwrap();
    }
    for (index, settings) in partitions.iter().enumerate() {
        let cache = settings.cache.as_ref().unwrap();
        let entry = cache.load(&version).await.unwrap().unwrap();
        assert_eq!(entry.identity, Some(index.to_string()));
        assert_eq!(cache.load("other-version").await.unwrap(), None);
    }
    let mut disabled = ModelCatalogSettings::default();
    disabled.scope_chat_cache("first");
    assert!(disabled.cache.is_none());
    let mut invalid = ModelCatalogSettings::disk(home.path().to_path_buf());
    invalid.scope_chat_cache("../other");
    assert!(invalid.cache.is_none());
}

#[tokio::test]
async fn personal_picker_and_profiles_bridge_short_idle_periods() {
    let home = tempdir().unwrap();
    let default = ModelCatalogSettings::disk(home.path().to_path_buf());
    let mut profile = default.clone();
    profile.scope_chat_cache("first");
    let version = crate::client_version_to_whole();
    let picker = default.clone().for_chat_picker();
    for (settings, minutes, usable) in [(&default, 10, false), (&profile, 10, true), (&profile, 72, true), (&profile, 91, false), (&picker, 6, true), (&picker, 91, false)] {
        let cache = settings.cache.as_ref().unwrap();
        let entry = ModelsCacheEntry {
            fetched_at: Utc::now() - chrono::Duration::minutes(minutes),
            etag: None,
            client_version: Some(version.clone()),
            identity: Some("first-account".into()),
            models: Vec::new(),
        };
        cache.store(&entry).await.unwrap();
        assert_eq!(cache.load(&version).await.unwrap().is_some(), usable);
        assert_eq!(cache.load("other-version").await.unwrap(), None);
    }
}

#[tokio::test]
async fn workspace_timeout_restores_tool_search_without_renewing_the_file_and_retries() {
    let home = tempdir().unwrap();
    let mut settings = ModelCatalogSettings::disk(home.path().to_owned());
    settings.scope_chat_cache("first");
    let mut model = remote_model("custom-model", "Custom", 0);
    model.supports_search_tool = true;
    model.context_window = Some(1_000_000);
    let endpoint = TestModelsEndpoint::with_command_auth(vec![Err(CodexErr::RequestTimeout), Ok(Vec::new())]);
    let entry = ModelsCacheEntry {
        fetched_at: Utc::now() - chrono::Duration::hours(2),
        etag: Some("previous".into()),
        client_version: Some(endpoint.client_version()),
        identity: endpoint.identity(),
        models: vec![model.clone()],
    };
    settings.cache.as_ref().unwrap().store(&entry).await.unwrap();
    let path = home.path().join("models_cache.workspace-first.json");
    let before = tokio::fs::read(&path).await.unwrap();
    let manager = OpenAiModelsManager::with_settings(settings, endpoint.clone(), None);
    let first = manager.raw_model_catalog(RefreshStrategy::OnlineIfUncached, DEFAULT_HTTP_CLIENT_FACTORY).await;
    assert!(first.models.contains(&model));
    assert!(manager.refreshed_model_catalog().is_none());
    assert_eq!(tokio::fs::read(&path).await.unwrap(), before);
    let next = manager.raw_model_catalog(RefreshStrategy::OnlineIfUncached, DEFAULT_HTTP_CLIENT_FACTORY).await;
    assert_eq!(endpoint.fetch_count(), 2);
    assert!(!next.models.contains(&model));
}

#[tokio::test]
async fn workspace_recovery_respects_age_identity_version_and_persistent_denials() {
    for (hours, identity, version, status) in [
        (25, true, true, 503),
        (2, false, true, 503),
        (2, true, false, 503),
        (2, true, true, 401),
        (2, true, true, 403),
        (2, true, true, 404),
        (2, true, true, 503),
    ] {
        let home = tempdir().unwrap();
        let mut settings = ModelCatalogSettings::disk(home.path().to_owned());
        settings.scope_chat_cache("first");
        let endpoint = TestModelsEndpoint::with_command_auth(vec![Err(catalog_http_error(status)), Err(CodexErr::RequestTimeout)]);
        let model = remote_model("workspace-only", "Workspace", 0);
        let entry = ModelsCacheEntry {
            fetched_at: Utc::now() - chrono::Duration::hours(hours),
            etag: None,
            client_version: if version { Some(endpoint.client_version()) } else { Some("other".into()) },
            identity: if identity { endpoint.identity() } else { Some("other".into()) },
            models: vec![model.clone()],
        };
        settings.cache.as_ref().unwrap().store(&entry).await.unwrap();
        for attempt in 0..2 {
            let manager = OpenAiModelsManager::with_settings(settings.clone(), endpoint.clone(), None);
            let catalog = manager.raw_model_catalog(RefreshStrategy::OnlineIfUncached, DEFAULT_HTTP_CLIENT_FACTORY).await;
            let expected = hours < 24 && identity && version && (status == 503 || status == 404 && attempt == 1);
            assert_eq!(catalog.models.contains(&model), expected);
        }
    }
}

#[tokio::test]
async fn live_workspace_changes_partition_both_read_policies_and_keep_originator() {
    let home = tempdir().unwrap();
    let mut settings = ModelCatalogSettings::disk(home.path().to_owned());
    settings.scope_chat_cache("first");
    settings.partition_by_originator(ModelCatalogOriginator::Chat);
    let version = crate::client_version_to_whole();
    for workspace in ["first", "second"] {
        let dest = settings.for_workspace(Some(workspace));
        let entry = ModelsCacheEntry {
            fetched_at: Utc::now(),
            etag: None,
            client_version: Some(version.clone()),
            identity: Some(workspace.to_owned()),
            models: vec![remote_model(workspace, workspace, 0)],
        };
        dest.cache.as_ref().unwrap().store(&entry).await.unwrap();
        assert!(!home.path().join(format!("models_cache.workspace-{workspace}.json")).exists());
    }
    for workspace in ["second", "first"] {
        let dest = settings.for_workspace(Some(workspace));
        for cache in [dest.cache.as_ref().unwrap(), dest.recovery_cache.as_ref().unwrap()] {
            let entry = cache.load(&version).await.unwrap().unwrap();
            assert_eq!(entry.identity.as_deref(), Some(workspace));
        }
    }
    assert!(settings.for_workspace(None).cache.is_none());
    assert!(settings.for_workspace(Some("../bad")).recovery_cache.is_none());
}

#[tokio::test]
async fn settings_lookup_after_account_change_reads_destination_without_network() {
    let home = tempdir().unwrap();
    let mut settings = ModelCatalogSettings::disk(home.path().to_owned());
    settings.scope_chat_cache("second");
    let endpoint = TestModelsEndpoint::new(Vec::new());
    let mut model = remote_model("destination-model", "Destination", 0);
    model.supports_search_tool = true;
    let entry = ModelsCacheEntry {
        fetched_at: Utc::now(),
        etag: None,
        client_version: Some(endpoint.client_version()),
        identity: endpoint.identity(),
        models: vec![model.clone()],
    };
    settings.cache.as_ref().unwrap().store(&entry).await.unwrap();
    let manager = OpenAiModelsManager::with_settings(settings, endpoint.clone(), None);
    manager.remote_models.write().await.entry.identity = Some("prior-account".into());
    let resolved = manager.get_model_info(&model.slug, &ModelsManagerConfig::default()).await;
    assert_eq!(resolved.origin, ModelOrigin::Provider);
    assert!(resolved.supports_search_tool);
    assert_eq!(endpoint.fetch_count(), 0);
}

#[tokio::test]
async fn idle_profile_check_refreshes_before_expiry_without_renewing_failures() {
    let home = tempdir().unwrap();
    let mut settings = ModelCatalogSettings::disk(home.path().to_owned());
    settings.scope_chat_cache("first");
    let model = remote_model("workspace-only", "Workspace", 0);
    let endpoint = TestModelsEndpoint::with_command_auth(vec![Err(CodexErr::RequestTimeout), Ok(vec![model.clone()])]);
    let mut entry = ModelsCacheEntry {
        fetched_at: Utc::now() - chrono::Duration::minutes(72),
        etag: None,
        client_version: Some(endpoint.client_version()),
        identity: endpoint.identity(),
        models: vec![model.clone()],
    };
    let cache = settings.cache.as_ref().unwrap();
    let manager = OpenAiModelsManager::with_settings(settings.clone(), endpoint.clone(), None);
    cache.store(&entry).await.unwrap();
    manager.refresh_idle_chat_catalog(DEFAULT_HTTP_CLIENT_FACTORY).await;
    assert_eq!(endpoint.fetch_count(), 0);
    entry.fetched_at = Utc::now() - chrono::Duration::minutes(76);
    cache.store(&entry).await.unwrap();
    manager.refresh_idle_chat_catalog(DEFAULT_HTTP_CLIENT_FACTORY).await;
    assert_eq!(endpoint.fetch_count(), 1);
    assert_eq!(cache.load(&endpoint.client_version()).await.unwrap(), Some(entry));
    manager.refresh_idle_chat_catalog(DEFAULT_HTTP_CLIENT_FACTORY).await;
    assert_eq!(endpoint.fetch_count(), 2);
    let renewed = cache.load(&endpoint.client_version()).await.unwrap().unwrap();
    assert!(renewed.fetched_at > Utc::now() - chrono::Duration::minutes(1));
    assert!(renewed.models.contains(&model));
    manager.refresh_idle_chat_catalog(DEFAULT_HTTP_CLIENT_FACTORY).await;
    assert_eq!(endpoint.fetch_count(), 2);
}
