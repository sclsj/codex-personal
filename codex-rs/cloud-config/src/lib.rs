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
mod metrics;
#[cfg(not(feature = "personal-use"))]
mod service;
#[cfg(not(feature = "personal-use"))]
mod validation;

#[cfg(feature = "personal-use")]
#[path = "personal_use.rs"]
mod bundle_loader;

pub use bundle_loader::cloud_config_bundle_loader;
pub use bundle_loader::cloud_config_bundle_loader_for_storage;
pub use bundle_loader::cloud_config_bundle_loader_for_storage_without_cache;
