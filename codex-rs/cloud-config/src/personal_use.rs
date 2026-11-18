//! Personal builds do not fetch, cache, refresh, or authenticate enterprise configuration.

use codex_config::CloudConfigBundleLoader;
use codex_config::ConfigRequirementsToml;
use codex_config::ConfigServer;
use codex_http_client::HttpClientFactory;
use codex_login::AuthConfig;
use codex_login::AuthManager;
use codex_login::CodexAuth;
use codex_login::OAuthSessionManager;
use std::path::PathBuf;
use std::sync::Arc;

pub fn chatgpt_config_bundle_loader(_auth_manager: Arc<AuthManager>, _chatgpt_base_url: String, _codex_home: PathBuf, _http_client_factory: HttpClientFactory) -> CloudConfigBundleLoader {
    CloudConfigBundleLoader::default()
}

pub async fn chatgpt_config_bundle_loader_for_storage(_auth_config: AuthConfig, _enable_codex_api_key_env: bool) -> std::io::Result<CloudConfigBundleLoader> {
    Ok(CloudConfigBundleLoader::default())
}

pub async fn chatgpt_config_bundle_loader_for_storage_without_cache(_auth_config: AuthConfig, _enable_codex_api_key_env: bool) -> std::io::Result<CloudConfigBundleLoader> {
    Ok(CloudConfigBundleLoader::default())
}

// Keep the upstream loader API inert for personal builds, including custom policy servers.
pub fn managed_config_auth_manager(_auth: AuthConfig, _requirements: &ConfigRequirementsToml) -> std::io::Result<Option<OAuthSessionManager>> {
    Ok(None)
}

pub async fn ensure_config_server_login(_auth: AuthConfig, _requirements: &ConfigRequirementsToml) -> std::io::Result<()> {
    Ok(())
}

pub fn managed_config_bundle_loader(_auth_manager: Arc<AuthManager>, _chatgpt_base_url: String, _codex_home: PathBuf, _factory: HttpClientFactory, _requirements: &ConfigRequirementsToml) -> CloudConfigBundleLoader {
    CloudConfigBundleLoader::default()
}

pub async fn managed_config_bundle_loader_for_storage(_auth_config: AuthConfig, _requirements: &ConfigRequirementsToml, _enable_codex_api_key_env: bool) -> std::io::Result<CloudConfigBundleLoader> {
    Ok(CloudConfigBundleLoader::default())
}

pub async fn managed_config_bundle_loader_for_auth(_config: AuthConfig, _auth: &CodexAuth, _requirements: &ConfigRequirementsToml) -> std::io::Result<CloudConfigBundleLoader> {
    Ok(CloudConfigBundleLoader::default())
}

pub fn config_server_bundle_loader(_config: ConfigServer, _codex_home: PathBuf, _factory: HttpClientFactory) -> CloudConfigBundleLoader {
    CloudConfigBundleLoader::default()
}

pub fn config_server_auth_manager(_service_config: &ConfigServer, _codex_home: PathBuf, _factory: &HttpClientFactory) -> std::io::Result<Option<OAuthSessionManager>> {
    Ok(None)
}
