//! Discovers routing for the selected ChatGPT workspace without crossing auth owners.
//! Discovery is coordinated per routing key; a cache miss never proves independence.
//! Credential refreshes invalidate the cache, but do not cancel same-owner discovery.
//! Model sessions retain their original bootstrap scope across configuration changes.

use super::*;
use codex_app_server_protocol::AccountRoutingOverride;
use codex_backend_client::AccountEntry;
use codex_config::ConfigLoadError;
use codex_http_client::NetworkPolicyDenied;
use codex_login::RefreshTokenError;
use codex_login::WorkspaceRouting;
use codex_login::WorkspaceRoutingRequest;
use codex_login::WorkspaceRoutingResolver;
use codex_login::auth::RefreshTokenFailedError;
use codex_model_provider::ProviderAccount;
use codex_model_provider::ProviderAccountError;
use codex_model_provider::ProviderAccountState;
use sha2::Digest;
use sha2::Sha256;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::Weak;
use tokio::sync::Semaphore;
use url::Url;

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct WorkspaceRoutingKey {
    auth_generation: u64,
    chatgpt_account_id: String,
    effective_chatgpt_base_url: String,
    required_chatgpt_base_url: Option<String>,
}

// Results live through same-key waiters, even if another key replaces the cache.
// Weak entries are pruned on the next read after those requests finish.
pub(super) type WorkspaceRoutingFetches = HashMap<WorkspaceRoutingKey, Weak<WorkspaceRoutingFetch>>;

// Keep profile discovery out of the global account cache. The inner lookup still checks the request's
// credential generation, selected account and effective/required bootstrap URLs on every use.
#[derive(Default)]
pub(super) struct ChatRoutes {
    entries: HashMap<[u8; 32], ChatRouteSlot>,
}
struct ChatRouteSlot {
    created: std::time::Instant,
    route: Arc<Mutex<Option<CachedWorkspaceRouting>>>,
    fetches: Arc<Mutex<WorkspaceRoutingFetches>>,
    usage: Arc<ChatUsageSlot>,
}

#[derive(Default)]
struct ChatUsageSlot {
    refresh: Mutex<()>,
    value: Mutex<Option<ChatUsage>>,
}

impl ChatUsageSlot {
    async fn current(&self, ttl: Duration, base_url: &str) -> Option<Option<(u8, u8)>> {
        let value = self.value.lock().await;
        let saved = value.as_ref()?;
        (saved.checked.elapsed() < ttl
            && saved.resets_at > chrono::Utc::now().timestamp()
            && saved.base_url == base_url)
            .then_some(saved.score)
    }
}

struct ChatUsage {
    checked: std::time::Instant,
    resets_at: i64,
    base_url: String,
    // None means verified exhaustion. Errors never populate the cache.
    score: Option<(u8, u8)>,
}

pub(super) struct WorkspaceRoutingFetch {
    discovery: Semaphore,
    routing: Mutex<Option<CachedWorkspaceRouting>>,
}

#[derive(Clone)]
pub(super) struct CachedWorkspaceRouting {
    key: WorkspaceRoutingKey,
    routing: WorkspaceRouting,
    name: Option<String>,
}

pub(super) struct AccountRead {
    account_state: ProviderAccountState,
    user_id: Option<String>,
    pub(super) workspace_routing: Option<WorkspaceRouting>,
    workspace_name: Option<String>,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(super) enum AccountReadError {
    #[error(transparent)]
    InvalidAccount(#[from] ProviderAccountError),
    #[error(transparent)]
    Routing(#[from] WorkspaceRoutingError),
}

/// Routing failures carry no account, URL, or backend data. Config failures retain
/// only a location or structured error category, never the raw config error.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(super) enum WorkspaceRoutingError {
    #[error("failed to load workspace requirements: {0}")]
    RequirementsLoad(String),
    #[error("workspace routing requires a ChatGPT account id")]
    MissingAccountId,
    #[error("workspace routing discovery cancelled")]
    DiscoveryCancelled,
    #[error("account changed during workspace routing discovery")]
    AccountChanged,
    #[error("workspace routing discovery unauthorized (401)")]
    DiscoveryUnauthorized,
    #[error(transparent)]
    RefreshTokenRejected(RefreshTokenFailedError),
    #[error("workspace routing discovery failed")]
    DiscoveryFailed,
    #[error("selected workspace missing from routing discovery")]
    MissingWorkspace,
    #[error("duplicate workspace in routing discovery")]
    DuplicateWorkspace,
    #[error("failed to reload workspace requirements: {0}")]
    RequirementsReload(String),
    #[error("configuration changed during workspace routing discovery; retry account/read")]
    ConfigurationChanged,
    #[error("invalid model provider URL")]
    InvalidProviderUrl,
    #[error("invalid ChatGPT backend URL")]
    InvalidBootstrapUrl,
    #[error("invalid session ChatGPT backend URL")]
    InvalidSessionBootstrapUrl,
    #[error("ChatGPT backend changed; start a new thread before sending more content")]
    SessionBackendChanged,
    #[error("workspace routing discovery cancelled during shutdown")]
    Shutdown,
    #[error("workspace routing discovery timed out")]
    DiscoveryTimeout,
    #[error("workspace routing discovery missing backend origin")]
    MissingBackendOrigin,
    #[error("workspace routing discovery has invalid account routing override")]
    InvalidRoutingOverride,
    #[error("workspace routing discovery must return an origin")]
    BackendIsNotOrigin,
    #[error("required ChatGPT backend conflicts with workspace routing")]
    BackendConflict,
    #[error("invalid workspace backend URL")]
    InvalidBackendUrl,
    #[error("workspace backend must use an HTTPS origin without credentials")]
    InvalidBackendOrigin,
}

fn workspace_config_load_reason(error: &io::Error) -> String {
    // Parser messages and cloud bundle errors can quote secrets, even without
    // their source snippets. Retain only structured diagnostics before these
    // errors reach JSON-RPC clients, login notifications, or tracing.
    let mut current = error
        .get_ref()
        .map(|source| source as &(dyn std::error::Error + 'static));
    while let Some(source) = current {
        if let Some(config) = source.downcast_ref::<ConfigLoadError>() {
            let config = config.config_error();
            let start = config.range.start;
            // Non-file diagnostics store a display name, which can contain
            // backend-supplied policy names and IDs, in this field.
            if !config.path.is_absolute() {
                return format!(
                    "invalid non-file configuration at line {}, column {}",
                    start.line, start.column
                );
            }
            return format!(
                "invalid configuration at {}:{}:{}",
                config.path.display(),
                start.line,
                start.column
            );
        }
        if let Some(cloud) = source.downcast_ref::<CloudConfigBundleLoadError>() {
            let reason = match cloud.code() {
                CloudConfigBundleLoadErrorCode::Timeout => "request timed out",
                CloudConfigBundleLoadErrorCode::Auth
                | CloudConfigBundleLoadErrorCode::RequestFailed => {
                    // Cloud loading currently erases the typed denial. Match
                    // only known safe policy messages, never forward raw text.
                    let message = cloud.to_string();
                    if let Some(policy) = [
                        NetworkPolicyDenied::Unavailable,
                        NetworkPolicyDenied::Destination,
                        NetworkPolicyDenied::Revoked,
                        NetworkPolicyDenied::UnsupportedTransport,
                    ]
                    .into_iter()
                    .find(|policy| policy.to_string() == message)
                    {
                        return policy.to_string();
                    }
                    if cloud.code() == CloudConfigBundleLoadErrorCode::Auth {
                        "authentication failed"
                    } else {
                        "request failed"
                    }
                }
                CloudConfigBundleLoadErrorCode::InvalidBundle => "invalid bundle",
                CloudConfigBundleLoadErrorCode::Internal => "internal error",
            };
            return match cloud.status_code() {
                Some(status) => format!("cloud config: {reason} (HTTP {status})"),
                None => format!("cloud config: {reason}"),
            };
        }
        if let Some(policy) = source.downcast_ref::<NetworkPolicyDenied>() {
            return policy.to_string();
        }
        current = source.source();
    }
    // Use the OS error or kind, never an untyped error's potentially secret message.
    match error.raw_os_error() {
        Some(code) => io::Error::from_raw_os_error(code).to_string(),
        None => error.kind().to_string(),
    }
}

impl AccountRequestProcessor {
    fn chat_login_key(&self, auth: &CodexAuth) -> io::Result<[u8; 32]> {
        let unavailable = || io::Error::other("Chat workspace login is unavailable");
        let selected = auth.get_account_id().ok_or_else(unavailable)?;
        let mut digest = Sha256::new();
        digest.update(self.auth_manager.auth_change_state_receiver().borrow().owner_generation.to_le_bytes());
        digest.update(selected.as_bytes());
        digest.update([0]);
        digest.update(auth.get_chatgpt_user_id().ok_or_else(unavailable)?.as_bytes());
        digest.update([0, u8::from(auth.is_personal_access_token_auth())]);
        digest.update(auth.get_token()?.as_bytes());
        Ok(digest.finalize().into())
    }

    async fn usage_slot(&self, auth: &CodexAuth) -> Option<Arc<ChatUsageSlot>> {
        let key = self.chat_login_key(auth).ok()?;
        let routes = self.chat_routes.lock().await;
        routes.entries.get(&key).map(|entry| Arc::clone(&entry.usage))
    }
}

impl WorkspaceRoutingResolver for AccountRequestProcessor {
    fn chat_exhausted(
        &self,
        manager: Arc<codex_login::AuthManager>,
    ) -> Pin<Box<dyn Future<Output = io::Result<bool>> + Send + '_>> {
        Box::pin(async move {
            let unavailable = || io::Error::other("Cannot verify current profile usage");
            let auth = manager.auth_cached().ok_or_else(unavailable)?;
            let account = auth.get_account_id().ok_or_else(unavailable)?;
            let user = auth.get_chatgpt_user_id().ok_or_else(unavailable)?;
            let config = self.config_manager.load_latest_config(None).await.map_err(|_| unavailable())?;
            let runtime = self.thread_manager.runtime_auth_for_workspace(&config, &manager)?;
            let client = BackendClient::from_auth_with_runtime(
                &config.chatgpt_base_url, &auth, manager.http_client_factory(), runtime.as_ref(), &Default::default(),
            ).await.map_err(|_| unavailable())?;
            let response = tokio::time::timeout(Duration::from_secs(8), client.get_rate_limits_with_reset_credits())
                .await.map_err(|_| unavailable())?.map_err(|_| unavailable())?;
            if response.account_id.as_ref() != Some(&account) || response.user_id.as_ref() != Some(&user) {
                return Ok(false);
            }
            let Some(limit) = response.rate_limits.iter().find(|s| s.limit_id.as_deref() == Some("codex")) else { return Ok(false) };
            let exhausted = manager.chat_workspace_accepts_plan(limit.plan_type) && (
                response.ordinary_usage_allowed == Some(false) || limit.rate_limit_reached_type.is_some()
                || limit.spend_control_reached == Some(true)
                || limit.individual_limit.as_ref().is_some_and(|v| v.remaining_percent <= 0)
                || [limit.primary.as_ref(), limit.secondary.as_ref()].into_iter().flatten()
                    .any(|w| w.used_percent.is_finite() && w.used_percent >= 100.0)
            );
            if exhausted && let Some(slot) = self.usage_slot(&auth).await {
                let _refresh = slot.refresh.lock().await;
                *slot.value.lock().await = None;
            }
            Ok(exhausted)
        })
    }

    fn chat_usage(
        &self,
        manager: Arc<codex_login::AuthManager>,
        allow_cached: bool,
    ) -> Pin<Box<dyn Future<Output = io::Result<(u8, u8)>> + Send + '_>> {
        Box::pin(async move {
            let unavailable = || io::Error::other("No verified included quota for this chat profile");
            let auth = manager.auth_cached().ok_or_else(unavailable)?;
            let account = auth.get_account_id().ok_or_else(unavailable)?;
            let user = auth.get_chatgpt_user_id().ok_or_else(unavailable)?;
            let config = self.config_manager.load_latest_config(None).await.map_err(|_| unavailable())?;
            // A refresh never blocks a valid cached read. Cold requests still
            // join the same per-login fetch and recheck expiry after waiting.
            let ttl = manager.chat_usage_ttl();
            let slot = if ttl.is_zero() { None } else { self.usage_slot(&auth).await };
            let _refresh = if let Some(slot) = &slot {
                if allow_cached && let Some(score) = slot.current(ttl, &config.chatgpt_base_url).await {
                    return score.ok_or_else(unavailable);
                }
                let guard = slot.refresh.lock().await;
                if allow_cached && let Some(score) = slot.current(ttl, &config.chatgpt_base_url).await {
                    return score.ok_or_else(unavailable);
                }
                Some(guard)
            } else {
                None
            };
            let result: io::Result<_> = async {
                let runtime = self.thread_manager.runtime_auth_for_workspace(&config, &manager)?;
                let client = BackendClient::from_auth_with_runtime(
                    &config.chatgpt_base_url,
                    &auth,
                    manager.http_client_factory(),
                    runtime.as_ref(),
                    &Default::default(),
                ).await.map_err(|_| unavailable())?;
                let (snapshot, eligible) = tokio::time::timeout(
                    Duration::from_secs(8),
                    client.chat_usage_with_eligibility(&account, &user),
                ).await.map_err(|_| unavailable())?.map_err(|_| unavailable())?;
                if !manager.chat_workspace_accepts_plan(snapshot.plan_type) {
                    return Err(unavailable());
                }
                let mut eligible = eligible && snapshot.spend_control_reached != Some(true)
                    && !snapshot.individual_limit.is_some_and(|limit| limit.remaining_percent <= 0);
                let mut usage = Vec::new();
                let mut resets_at = i64::MAX;
                for window in [snapshot.primary, snapshot.secondary].into_iter().flatten() {
                    if !(0.0..=100.0).contains(&window.used_percent) {
                        return Err(unavailable());
                    }
                    eligible &= window.used_percent < 100.0;
                    resets_at = resets_at.min(window.resets_at.unwrap_or_default());
                    usage.push(window.used_percent as u8);
                }
                usage.sort_unstable_by(|a, b| b.cmp(a));
                let peak = *usage.first().ok_or_else(unavailable)?;
                let score = eligible.then_some((peak, usage.get(1).copied().unwrap_or(0)));
                Ok((score, resets_at))
            }.await;
            if let Some(slot) = &slot {
                *slot.value.lock().await = match &result {
                    Ok((score, reset)) if *reset > chrono::Utc::now().timestamp() => Some(ChatUsage {
                        checked: std::time::Instant::now(),
                        resets_at: *reset,
                        base_url: config.chatgpt_base_url.clone(),
                        score: *score,
                    }),
                    _ => None,
                };
            }
            let (score, _) = result?;
            score.ok_or_else(unavailable)
        })
    }

    fn resolve_chat(
        &self,
        manager: Arc<codex_login::AuthManager>,
        request: Option<WorkspaceRoutingRequest>,
    ) -> Pin<Box<dyn Future<Output = io::Result<Option<WorkspaceRouting>>> + Send + '_>> {
        Box::pin(async move {
            let mut scoped = self.clone();
            scoped.auth_manager = manager;
            // A global cache entry with the same generation cannot validate a
            // different login. Never publish scoped discovery to global GUI state.
            scoped.workspace_routing = Arc::new(Mutex::new(None));
            scoped.workspace_routing_fetches = Arc::new(Mutex::new(HashMap::new()));
            let unavailable = || io::Error::other("Chat workspace login is unavailable");
            let auth = scoped.auth_manager.auth().await.ok_or_else(unavailable)?;
            let selected = auth.get_account_id().ok_or_else(unavailable)?;
            let ttl = scoped.auth_manager.chat_verification_ttl();
            let mut renew = None;
            if !ttl.is_zero() {
                let key = self.chat_login_key(&auth)?;
                let mut cache = self.chat_routes.lock().await;
                cache.entries.retain(|_, slot| slot.created.elapsed() < ttl);
                if cache.entries.len() >= 32 && !cache.entries.contains_key(&key) { cache.entries.clear(); }
                let slot = cache.entries.entry(key).or_insert_with(|| ChatRouteSlot {
                    created: std::time::Instant::now(), route: Arc::default(), fetches: Arc::default(),
                    usage: Arc::default(),
                });
                if request.is_none() && scoped.auth_manager.is_idle_profile_refresh() && slot.created.elapsed() >= Duration::from_secs(60) {
                    // Discover against private state. Foreground readers can still use the current proof until its original expiry.
                    renew = Some((key, Arc::clone(&slot.route)));
                } else {
                    scoped.workspace_routing = Arc::clone(&slot.route);
                    scoped.workspace_routing_fetches = Arc::clone(&slot.fetches);
                }
            }
            let account = scoped.read_account(request.as_ref()).await.map_err(io::Error::other)?;
            if request.is_none() && account.workspace_routing.as_ref()
                .is_none_or(|r| r.chatgpt_account_id != selected)
            {
                return Err(io::Error::other("Chat workspace membership validation failed"));
            }
            if let Some((key, old_route)) = renew
                && let Some(current) = scoped.auth_manager.auth_cached()
                && self.chat_login_key(&current)? == key
                && let Some(slot) = self.chat_routes.lock().await.entries.get_mut(&key)
                && Arc::ptr_eq(&old_route, &slot.route)
            {
                slot.route = Arc::clone(&scoped.workspace_routing);
                slot.fetches = Arc::clone(&scoped.workspace_routing_fetches);
                slot.created = std::time::Instant::now();
            }
            Ok(account.workspace_routing)
        })
    }

    fn resolve(
        &self,
        request: WorkspaceRoutingRequest,
    ) -> Pin<Box<dyn Future<Output = io::Result<Option<WorkspaceRouting>>> + Send + '_>> {
        Box::pin(async move {
            self.read_account(Some(&request))
                .await
                .map(|account| account.workspace_routing)
                .map_err(|error| match error {
                    AccountReadError::InvalidAccount(error) => io::Error::other(error),
                    AccountReadError::Routing(WorkspaceRoutingError::RefreshTokenRejected(
                        error,
                    )) => io::Error::new(io::ErrorKind::PermissionDenied, error),
                    AccountReadError::Routing(error) => io::Error::new(
                        if error == WorkspaceRoutingError::DiscoveryUnauthorized {
                            io::ErrorKind::PermissionDenied
                        } else {
                            io::ErrorKind::Other
                        },
                        error,
                    ),
                })
        })
    }
}

impl AccountRequestProcessor {
    pub(super) async fn read_account_for_background_workspace_routing(
        &self,
    ) -> Result<Option<AccountRead>, AccountReadError> {
        if !self
            .auth_manager
            .auth_cached()
            .as_ref()
            .is_some_and(CodexAuth::is_chatgpt_auth)
        {
            return Ok(None);
        }

        self.read_account(/*request*/ None).await.map(Some)
    }

    pub(crate) fn notify_workspace_routing_to_connection(&self, connection_id: ConnectionId) {
        let processor = self.clone();
        let auth_changes = self.auth_manager.auth_change_state_receiver();
        let owner_generation = auth_changes.borrow().owner_generation;
        tokio::spawn(async move {
            if auth_changes.borrow().owner_generation != owner_generation {
                return;
            }
            if let Ok(Some(response)) = processor
                .read_account_for_background_workspace_routing()
                .await
                && response.workspace_routing.is_some()
                && auth_changes.borrow().owner_generation == owner_generation
            {
                let notification = processor.current_account_updated_notification();
                processor
                    .outgoing
                    .send_account_notification(
                        Some(connection_id),
                        &auth_changes,
                        owner_generation,
                        AccountNotification::Updated(notification),
                    )
                    .await;
            }
        });
    }

    pub(crate) async fn get_account(
        &self,
        params: GetAccountParams,
    ) -> Result<Option<ClientResponsePayload>, JSONRPCErrorError> {
        self.refresh_token_if_requested(params.refresh_token).await;
        let read = self
            .read_account(/*request*/ None)
            .await
            .map_err(|error| match error {
                AccountReadError::InvalidAccount(error) => invalid_request(error.to_string()),
                AccountReadError::Routing(error) => internal_error(error.to_string()),
            })?;
        let mut account = read.account_state.account.map(Account::from);
        if let Some(Account::Chatgpt { workspace_name, .. }) = &mut account {
            *workspace_name = read.workspace_name;
        }
        Ok(Some(
            GetAccountResponse {
                account,
                user_id: read.user_id,
                requires_openai_auth: read.account_state.requires_openai_auth,
                workspace_routing: read.workspace_routing.map(|routing| {
                    codex_app_server_protocol::WorkspaceRouting {
                        chatgpt_account_id: routing.chatgpt_account_id,
                        backend_origin: routing.backend_origin,
                        account_routing_override: match routing.account_routing_override.as_str() {
                            "NO_CONSTRAINT" => AccountRoutingOverride::NoConstraint,
                            "us" => AccountRoutingOverride::Us,
                            "us_cr" => AccountRoutingOverride::UsCr,
                            _ => unreachable!("routing discovery validates the override"),
                        },
                    }
                }),
            }
            .into(),
        ))
    }

    pub(super) async fn read_account(
        &self,
        request: Option<&WorkspaceRoutingRequest>,
    ) -> Result<AccountRead, AccountReadError> {
        let mut auth_changes = self.auth_manager.auth_change_state_receiver();
        let auth_state = *auth_changes.borrow_and_update();
        let current_auth_changes = auth_changes.clone();
        let read = Box::pin(async {
            let load_config = async || {
                match request.and_then(|request| request.session.as_deref()) {
                    Some(session) => {
                        self.config_manager
                            .load_retained_session_config(&session.config_layer_stack, &session.cwd)
                            .await
                    }
                    None => {
                        self.config_manager
                            .load_latest_config(/*fallback_cwd*/ None)
                            .await
                    }
                }
            };
            let config = match load_config().await {
                Ok(config) => config,
                Err(_)
                    if !self
                        .auth_manager
                        .auth_cached()
                        .as_ref()
                        .is_some_and(CodexAuth::is_chatgpt_auth) =>
                {
                    self.config.as_ref().clone()
                }
                Err(error) => {
                    return Err(WorkspaceRoutingError::RequirementsLoad(
                        workspace_config_load_reason(&error),
                    )
                    .into());
                }
            };
            let auth = self.auth_manager.auth_cached();
            let provider = create_model_provider(
                config.model_provider.clone(),
                Some(self.auth_manager.clone()),
            );
            let account_state = provider
                .account_state()
                .map_err(AccountReadError::InvalidAccount)?;
            let user_id = auth
                .as_ref()
                .filter(|_| {
                    matches!(
                        &account_state.account,
                        Some(ProviderAccount::Chatgpt { .. })
                    )
                })
                .and_then(CodexAuth::get_chatgpt_user_id);
            let mut workspace_routing = if let Some((auth, account_id)) = auth
                .as_ref()
                .filter(|auth| {
                    auth.is_chatgpt_auth()
                        && (request.is_some()
                            || matches!(
                                account_state.account,
                                Some(ProviderAccount::Chatgpt { .. })
                            ))
                })
                .and_then(|auth| auth.get_account_id().map(|account_id| (auth, account_id)))
            {
                if account_id.is_empty() {
                    return Err(WorkspaceRoutingError::MissingAccountId.into());
                }
                let required_chatgpt_base_url = config
                    .config_layer_stack
                    .requirements_toml()
                    .chatgpt_base_url
                    .clone();
                let key = WorkspaceRoutingKey {
                    auth_generation: auth_state.generation,
                    chatgpt_account_id: account_id.clone(),
                    effective_chatgpt_base_url: config.chatgpt_base_url.clone(),
                    required_chatgpt_base_url: required_chatgpt_base_url.clone(),
                };
                let fetch = {
                    let mut fetches = self.workspace_routing_fetches.lock().await;
                    fetches.retain(|_, fetch| fetch.strong_count() > 0);
                    if let Some(fetch) = fetches.get(&key).and_then(Weak::upgrade) {
                        fetch
                    } else {
                        let fetch = Arc::new(WorkspaceRoutingFetch {
                            discovery: Semaphore::new(/*permits*/ 1),
                            routing: Mutex::new(/*t*/ None),
                        });
                        fetches.insert(key.clone(), Arc::downgrade(&fetch));
                        fetch
                    }
                };
                let _permit = fetch
                    .discovery
                    .acquire()
                    .await
                    .map_err(|_| WorkspaceRoutingError::DiscoveryCancelled)?;
                let fetched = fetch.routing.lock().await.clone();
                let cached = match fetched {
                    Some(routing) => Some(routing),
                    None => self
                        .workspace_routing
                        .lock()
                        .await
                        .as_ref()
                        .filter(|cached| cached.key == key)
                        .cloned(),
                };
                let routing = if let Some(cached) = cached {
                    cached
                } else {
                    let runtime = if self.auth_manager.has_chat_workspace() {
                        self.thread_manager.runtime_auth_for_workspace(&config, &self.auth_manager)
                    } else {
                        self.thread_manager.runtime_auth_for_config(&config)
                    }.map_err(|_| WorkspaceRoutingError::DiscoveryFailed)?;
                    let mut recovery = self.auth_manager.unauthorized_recovery();
                    let mut discovery_auth = auth.clone();
                    let mut discovery_generation = auth_state.generation;
                    let response = loop {
                        let client = BackendClient::from_auth_with_runtime(
                            &config.chatgpt_base_url,
                            &discovery_auth,
                            config.http_client_factory(),
                            runtime.as_ref(),
                            /*headers*/ &Default::default(),
                        )
                        .await
                        .map_err(|_| WorkspaceRoutingError::DiscoveryFailed)?;
                        match client.get_accounts_check().await {
                            Ok(response) => break response,
                            Err(error) => {
                                let unauthorized = error.is_unauthorized();
                                if unauthorized && recovery.has_next() {
                                    let result = recovery.next().await;
                                    let refreshed = *current_auth_changes.borrow();
                                    if refreshed.owner_generation != auth_state.owner_generation {
                                        return Err(WorkspaceRoutingError::AccountChanged.into());
                                    }
                                    if let Err(error) = result
                                        && refreshed.generation == discovery_generation
                                    {
                                        let cached_failure = self
                                            .auth_manager
                                            .refresh_failure_for_auth(&discovery_auth);
                                        if let RefreshTokenError::Permanent(failed) = error
                                            && !self.auth_manager.has_external_auth()
                                            && cached_failure.as_ref() == Some(&failed)
                                        {
                                            return Err(
                                                WorkspaceRoutingError::RefreshTokenRejected(failed)
                                                    .into(),
                                            );
                                        }
                                        return Err(
                                            WorkspaceRoutingError::DiscoveryUnauthorized.into()
                                        );
                                    }
                                    discovery_generation = refreshed.generation;
                                    discovery_auth = self
                                        .auth_manager
                                        .auth_cached()
                                        .ok_or(WorkspaceRoutingError::AccountChanged)?;
                                    continue;
                                }
                                return Err(if unauthorized {
                                    WorkspaceRoutingError::DiscoveryUnauthorized
                                } else {
                                    WorkspaceRoutingError::DiscoveryFailed
                                }
                                .into());
                            }
                        }
                    };
                    let mut accounts = response
                        .accounts
                        .into_iter()
                        .filter(|account| account.id == account_id);
                    let mut entry = accounts
                        .next()
                        .ok_or(WorkspaceRoutingError::MissingWorkspace)?;
                    if accounts.next().is_some() {
                        return Err(WorkspaceRoutingError::DuplicateWorkspace.into());
                    }
                    if self.auth_manager.has_chat_workspace()
                        && (entry.is_deactivated
                            || entry.is_fedramp_compliant_workspace
                            || entry.can_access_with_session != Some(true)
                            || !self.auth_manager.chat_workspace_accepts_plan(entry.plan_type))
                    {
                        return Err(WorkspaceRoutingError::MissingWorkspace.into());
                    }
                    let latest_config = load_config().await.map_err(|error| {
                        WorkspaceRoutingError::RequirementsReload(workspace_config_load_reason(
                            &error,
                        ))
                    })?;
                    if latest_config.chatgpt_base_url != config.chatgpt_base_url
                        || latest_config.model_provider != config.model_provider
                        || latest_config
                            .config_layer_stack
                            .requirements_toml()
                            .chatgpt_base_url
                            != required_chatgpt_base_url
                    {
                        return Err(WorkspaceRoutingError::ConfigurationChanged.into());
                    }
                    let name = entry.name.take();
                    let routing = resolve_routing(
                        entry,
                        required_chatgpt_base_url.as_deref(),
                        &config.chatgpt_base_url,
                    )?;
                    let mut cached = self.workspace_routing.lock().await;
                    if current_auth_changes.borrow().owner_generation != auth_state.owner_generation
                    {
                        return Err(WorkspaceRoutingError::AccountChanged.into());
                    }
                    let routing = CachedWorkspaceRouting {
                        key: WorkspaceRoutingKey {
                            auth_generation: discovery_generation,
                            ..key
                        },
                        routing,
                        name,
                    };
                    // Same-owner refresh can complete a newer discovery first.
                    if current_auth_changes.borrow().generation == discovery_generation {
                        *cached = Some(routing.clone());
                    }
                    routing
                };
                *fetch.routing.lock().await = Some(routing.clone());
                Some(routing)
            } else {
                *self.workspace_routing.lock().await = None;
                None
            };
            if let Some(request) = request.filter(|_| workspace_routing.is_some()) {
                let origin = Url::parse(&request.provider_base_url)
                    .map_err(|_| WorkspaceRoutingError::InvalidProviderUrl)?
                    .origin();
                let bootstrap_origin = Url::parse(&config.chatgpt_base_url)
                    .map_err(|_| WorkspaceRoutingError::InvalidBootstrapUrl)?
                    .origin();
                let session_bootstrap_origin = Url::parse(&request.chatgpt_base_url)
                    .map_err(|_| WorkspaceRoutingError::InvalidSessionBootstrapUrl)?
                    .origin();
                let selected_backend = workspace_routing.as_ref().is_some_and(|routing| {
                    routing.routing.backend_origin == origin.ascii_serialization()
                });
                let workspace_bound = request.previously_routed
                    || request.provider_base_url == codex_model_provider::CHATGPT_CODEX_BASE_URL
                    || origin == session_bootstrap_origin
                    || (session_bootstrap_origin == bootstrap_origin && selected_backend);
                if !workspace_bound {
                    workspace_routing = None;
                } else if session_bootstrap_origin != bootstrap_origin {
                    return Err(WorkspaceRoutingError::SessionBackendChanged.into());
                }
            }
            let (workspace_routing, workspace_name) = workspace_routing
                .map(|workspace| (Some(workspace.routing), workspace.name))
                .unwrap_or_default();
            Ok(AccountRead {
                account_state,
                user_id,
                workspace_routing,
                workspace_name,
            })
        });
        let result = tokio::select! {
            biased;
            _ = self.workspace_routing_shutdown.cancelled() => {
                return Err(WorkspaceRoutingError::Shutdown.into());
            }
            _ = auth_changes.wait_for(|state| state.owner_generation != auth_state.owner_generation) => {
                return Err(WorkspaceRoutingError::AccountChanged.into());
            }
            result = tokio::time::timeout(Duration::from_secs(/*secs*/ 15), read) => {
                result.map_err(|_| WorkspaceRoutingError::DiscoveryTimeout)?
            }
        };
        if auth_changes.borrow().owner_generation != auth_state.owner_generation {
            return Err(WorkspaceRoutingError::AccountChanged.into());
        }
        result
    }
}

fn resolve_routing(
    entry: AccountEntry,
    required_chatgpt_base_url: Option<&str>,
    effective_base_url: &str,
) -> Result<WorkspaceRouting, AccountReadError> {
    let backend = entry
        .workspace_backend_origin
        .ok_or(WorkspaceRoutingError::MissingBackendOrigin)?;
    let account_routing_override = match entry.account_routing_override.as_deref() {
        Some(value @ ("NO_CONSTRAINT" | "us" | "us_cr")) => value.to_owned(),
        _ => {
            return Err(WorkspaceRoutingError::InvalidRoutingOverride.into());
        }
    };
    let required = required_chatgpt_base_url
        .map(parse_backend_url)
        .transpose()?;
    let discovered = if backend == "NO_CONSTRAINT" {
        None
    } else {
        let url = parse_backend_url(&backend)?;
        if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
            return Err(WorkspaceRoutingError::BackendIsNotOrigin.into());
        }
        Some(url)
    };
    let origin = match (required, discovered) {
        (Some(required), Some(discovered)) => {
            if required.origin() != discovered.origin() {
                return Err(WorkspaceRoutingError::BackendConflict.into());
            }
            required.origin()
        }
        (Some(url), None) | (None, Some(url)) => url.origin(),
        (None, None) => parse_backend_url(effective_base_url)?.origin(),
    };
    Ok(WorkspaceRouting {
        chatgpt_account_id: entry.id,
        backend_origin: origin.ascii_serialization(),
        account_routing_override,
    })
}

fn parse_backend_url(value: &str) -> Result<Url, AccountReadError> {
    let url = Url::parse(value).map_err(|_| WorkspaceRoutingError::InvalidBackendUrl)?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || value.trim() != value
    {
        return Err(WorkspaceRoutingError::InvalidBackendOrigin.into());
    }
    Ok(url)
}

#[cfg(test)]
#[path = "workspace_routing_tests.rs"]
mod tests;
