//! Cloud-hosted configuration data for Codex.
//!
//! This crate owns transport, caching, and refresh behavior for cloud-delivered
//! config data. Parsing and composition remain in `codex-config`.

#[cfg(not(feature = "personal-use"))]
mod backend;
#[cfg(not(feature = "personal-use"))]
mod bundle_loader;
#[cfg(not(feature = "personal-use"))]
mod cache;
#[cfg(not(feature = "personal-use"))]
mod chatgpt;
#[cfg(not(feature = "personal-use"))]
mod config_server;
#[cfg(not(feature = "personal-use"))]
mod config_source;
#[cfg(not(feature = "personal-use"))]
mod metrics;
#[cfg(not(feature = "personal-use"))]
mod service;
#[cfg(not(feature = "personal-use"))]
mod validation;

#[cfg(feature = "personal-use")]
#[path = "personal_use.rs"]
mod bundle_loader;

pub use bundle_loader::chatgpt_config_bundle_loader;
pub use bundle_loader::chatgpt_config_bundle_loader_for_storage;
pub use bundle_loader::chatgpt_config_bundle_loader_for_storage_without_cache;

#[cfg(feature = "personal-use")]
pub use bundle_loader::config_server_auth_manager;
#[cfg(feature = "personal-use")]
pub use bundle_loader::config_server_bundle_loader;
pub use bundle_loader::ensure_config_server_login;
pub use bundle_loader::managed_config_auth_manager;
pub use bundle_loader::managed_config_bundle_loader;
pub use bundle_loader::managed_config_bundle_loader_for_auth;
pub use bundle_loader::managed_config_bundle_loader_for_storage;
#[cfg(not(feature = "personal-use"))]
pub use config_server::config_server_auth_manager;
#[cfg(not(feature = "personal-use"))]
pub use config_server::config_server_bundle_loader;
