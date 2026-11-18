//! Personal builds do not fetch, cache, refresh, or authenticate enterprise configuration.

use codex_config::CloudConfigBundleLoader;
use codex_http_client::HttpClientFactory;
use codex_login::AuthConfig;
use codex_login::AuthManager;
use std::path::PathBuf;
use std::sync::Arc;

pub fn cloud_config_bundle_loader(_auth_manager: Arc<AuthManager>, _chatgpt_base_url: String, _codex_home: PathBuf, _http_client_factory: HttpClientFactory) -> CloudConfigBundleLoader {
    CloudConfigBundleLoader::default()
}

pub async fn cloud_config_bundle_loader_for_storage(_auth_config: AuthConfig, _enable_codex_api_key_env: bool) -> std::io::Result<CloudConfigBundleLoader> {
    Ok(CloudConfigBundleLoader::default())
}

pub async fn cloud_config_bundle_loader_for_storage_without_cache(_auth_config: AuthConfig, _enable_codex_api_key_env: bool) -> std::io::Result<CloudConfigBundleLoader> {
    Ok(CloudConfigBundleLoader::default())
}
