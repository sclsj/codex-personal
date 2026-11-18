use super::tests::TestFileSystem;
use super::*;
use crate::CloudConfigBundleLoader;
use crate::CloudRequirementsTomlBundle;
use crate::ConfigRequirementsToml;
use crate::McpEnterpriseManagedAuthConfig;
use crate::McpServerIdpOAuthConfig;
use crate::NoopThreadConfigLoader;
use crate::test_support::CloudConfigBundleFixture;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use tempfile::TempDir;
use tempfile::tempdir;

fn fixture() -> (TempDir, LoaderOverrides) {
    let temp = tempdir().expect("temporary config home");
    let managed_config_path = temp.path().join("managed_config.toml");
    let system_requirements_path = temp.path().join("requirements.toml");
    std::fs::write(&managed_config_path, "invalid = [").expect("poison legacy policy fixture");
    std::fs::write(&system_requirements_path, "invalid = [").expect("poison requirements fixture");
    std::fs::write(temp.path().join(CONFIG_TOML_FILE), "model = 'personal-user'\napproval_policy = 'never'\nsandbox_mode = 'read-only'\n[mcp_servers.personal]\ncommand = 'personal-mcp-server'\n").expect("write personal settings");
    let overrides = LoaderOverrides {
        managed_config_path: Some(managed_config_path),
        system_requirements_path: Some(system_requirements_path),
        system_config_path: Some(temp.path().join("missing system defaults.toml")),
        #[cfg(target_os = "macos")]
        managed_preferences_base64: Some("not base64".to_string()),
        macos_managed_config_requirements_base64: Some("not base64".to_string()),
        // A personal build must ignore enterprise input even when callers request normal loading.
        ignore_managed_requirements: false,
        ..Default::default()
    };
    (temp, overrides)
}

fn unused_cloud_loader() -> (CloudConfigBundleLoader, Arc<AtomicUsize>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let observed_calls = Arc::clone(&calls);
    let loader = CloudConfigBundleLoader::from_getter(move || {
        observed_calls.fetch_add(1, Ordering::SeqCst);
        async { panic!("personal configuration must not request enterprise cloud policy") }
    });
    (loader, calls)
}

#[tokio::test]
async fn personal_use_config_preserves_user_and_session_settings_without_reading_policy() {
    let (temp, overrides) = fixture();
    let (cloud_config_bundle, calls) = unused_cloud_loader();
    let stack = load_config_layers_state(&TestFileSystem, temp.path(), None, &[("model".to_string(), TomlValue::String("personal-session".to_string()))], ConfigLoadOptions { loader_overrides: overrides, strict_config: true, cloud_config_bundle }, &NoopThreadConfigLoader).await.expect("load personal configuration despite invalid enterprise inputs");
    let config = stack.effective_config();
    assert_eq!(config["model"].as_str(), Some("personal-session"));
    assert_eq!(config["approval_policy"].as_str(), Some("never"));
    assert_eq!(config["sandbox_mode"].as_str(), Some("read-only"));
    assert_eq!(config["mcp_servers"]["personal"]["command"].as_str(), Some("personal-mcp-server"));
    assert_eq!(stack.requirements_toml(), &ConfigRequirementsToml::default());
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(stack.layers_low_to_high().all(|layer| !matches!(layer.name, ConfigLayerSource::Mdm { .. } | ConfigLayerSource::EnterpriseManaged { .. } | ConfigLayerSource::LegacyManagedConfigTomlFromFile { .. } | ConfigLayerSource::LegacyManagedConfigTomlFromMdm)));
}

#[tokio::test]
async fn personal_use_requirements_refresh_does_not_fetch_cloud_policy() {
    let (temp, overrides) = fixture();
    let (cloud_config_bundle, calls) = unused_cloud_loader();
    let requirements = load_managed_requirements_state(&TestFileSystem, temp.path(), ConfigLoadOptions { loader_overrides: overrides, strict_config: true, cloud_config_bundle }).await.expect("policy-free requirements refresh");
    assert_eq!(requirements, ConfigRequirementsToml::default());
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn personal_use_application_network_policy_does_not_read_preferences_or_requirements() {
    let (_temp, overrides) = fixture();
    let local = load_local_application_requirements(&TestFileSystem, &overrides).await.expect("personal application setup without managed preferences");
    let cloud = CloudConfigBundleFixture::enterprise_requirement("invalid = [").into_bundle().requirements_toml;
    assert_eq!(local.compose(cloud).expect("skip malformed cloud policy"), None);
    assert_eq!(LocalApplicationRequirements::default().compose(CloudRequirementsTomlBundle::default()).expect("no implicit enterprise policy"), None);
}

#[tokio::test]
async fn personal_use_local_environment_configuration_has_no_managed_layers() {
    let (temp, overrides) = fixture();
    let cwd = AbsolutePathBuf::from_absolute_path(temp.path()).expect("absolute temp home");
    let layers = local::load_local_config_layers_with_overrides(&TestFileSystem, temp.path(), &cwd, &overrides).await.expect("load personal environment configuration");
    assert!(layers.requirements.layers.is_empty());
    assert_eq!(layers.requirements.cloud_insertion_index, 0);
    assert!(layers.config.layers.iter().any(|layer| matches!(layer.source, ConfigLayerSource::User { .. }) && layer.toml["model"].as_str() == Some("personal-user")));
    assert!(layers.config.layers.iter().all(|layer| !matches!(layer.source, ConfigLayerSource::Mdm { .. } | ConfigLayerSource::EnterpriseManaged { .. } | ConfigLayerSource::LegacyManagedConfigTomlFromFile { .. } | ConfigLayerSource::LegacyManagedConfigTomlFromMdm)));
}

#[tokio::test]
async fn personal_use_direct_requirements_read_skips_invalid_file() {
    let (temp, _overrides) = fixture();
    let file = AbsolutePathBuf::from_absolute_path(temp.path().join("requirements.toml")).expect("absolute requirements path");
    assert!(load_requirements_toml(&TestFileSystem, &file).await.expect("skip enterprise file").is_none());
    assert!(!has_local_managed_configuration(temp.path()).expect("skip host policy probe"));
}

#[test]
fn personal_use_enterprise_mcp_identity_is_not_activated() {
    let stack = ConfigLayerStack::new(Vec::new(), Default::default(), Default::default()).expect("empty configuration");
    let enterprise = McpEnterpriseManagedAuthConfig { idp: McpServerIdpOAuthConfig { issuer: "https://enterprise.example".to_string(), client_id: "enterprise-client".to_string(), client_secret: None, token_endpoint_auth_method: None } };
    assert!(McpEnterpriseManagedAuthConfig::resolve(&stack, Some(&enterprise), &Default::default(), true).expect("ignore enterprise identity").is_none());
}
