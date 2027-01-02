//! Per-root-chat selection with independent OAuth grants or personal access tokens. Only opaque identity information is saved alongside a chat.
use super::*;
use codex_protocol::ThreadId;
use serde::Serialize;
use sha2::Digest;
use sha2::Sha256;
use std::collections::HashSet;
use std::io;
use std::io::Write;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct NativeSettings {
    verification_cache_seconds: u64,
    usage_cache_seconds: u64,
    auto_failover: bool,
    remote_control_plus: Option<String>,
    personal_connectors: bool,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
struct AutoAssignment {
    thread: String,
    binding: String,
    current: String,
}

struct MoveGuard(PathBuf);
impl Drop for MoveGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.0);
    }
}


#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    enabled: bool,
    default: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    personal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    business: Option<String>,
    // The daemon can own the first profile. Only its manager may rotate that grant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner_profile: Option<String>,
    // The original pair is implicitly bound to the signed-in owner. Extra
    // accounts require an explicit owner so another login cannot inherit them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    additional_business: Vec<BusinessProfile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    auto_select: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct BusinessProfile {
    name: String,
    account: String,
    user: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Pin {
    workspace: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    use_owner: bool,
    account: String,
    user: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && !value.chars().any(|c| c.is_whitespace() || c.is_control())
}

// A profile name is a single directory component on a case-insensitive Mac.
fn validate_name(name: &str) -> io::Result<()> {
    if name.len() > 64
        || !name.starts_with(|c: char| c.is_ascii_lowercase())
        || !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
        || matches!(name, "personal" | "business" | "threads")
    {
        return Err(denied("Invalid or reserved Business profile name"));
    }
    Ok(())
}

impl Settings {
    // Match the desktop marker exactly, including field order for each profile.
    fn binding(&self) -> io::Result<String> {
        let mut items = Vec::new();
        for name in self.names() {
            let pin = self.resolve(name, self.owner.clone().unwrap_or_default())?;
            items.push(BusinessProfile { name: pin.workspace, account: pin.account, user: pin.user });
        }
        let data = serde_json::to_vec(&(&self.owner, &self.owner_profile, items, &self.auto_select))?;
        Ok(format!("{:x}", Sha256::digest(data)))
    }

    fn names(&self) -> impl Iterator<Item = &str> {
        self.personal.iter().map(|_| "personal")
            .chain(self.business.iter().map(|_| "business"))
            .chain(self.additional_business.iter().map(|p| p.name.as_str()))
    }

    fn validate(&self) -> io::Result<()> {
        let valid_pair = match (&self.personal, &self.business, self.owner_profile.as_deref()) {
            (Some(p), Some(b), None | Some("business")) => {
                valid_id(p) && valid_id(b) && p != b
                    && (self.owner_profile.is_none() || self.owner.is_some())
            }
            (Some(p), None, Some("personal")) => valid_id(p) && self.owner.is_some(),
            (None, Some(b), Some("business")) => valid_id(b) && self.owner.is_some(),
            _ => false,
        };
        if !valid_pair || self.owner.as_deref().is_some_and(|id| !valid_id(id))
            || (!self.additional_business.is_empty() && self.owner.is_none())
        {
            return Err(denied("Invalid workspace IDs or missing chat workspace owner"));
        }
        let mut names = HashSet::new();
        let mut identities = HashSet::new();
        if self.personal.is_some() {
            names.insert("personal");
        }
        if let Some(business) = &self.business {
            names.insert("business");
            if let Some(owner) = self.owner.as_deref() {
                identities.insert((business.as_str(), owner));
            }
        }
        for profile in &self.additional_business {
            validate_name(&profile.name)?;
            if !valid_id(&profile.account) || !valid_id(&profile.user)
                || Some(&profile.account) == self.personal.as_ref()
                || !names.insert(profile.name.as_str())
                || !identities.insert((profile.account.as_str(), profile.user.as_str()))
            {
                return Err(denied("Invalid or duplicate Business profile or identity"));
            }
        }
        let mut candidates = HashSet::new();
        for name in &self.auto_select {
            if !names.contains(name.as_str()) || !candidates.insert(name) {
                return Err(denied("Unknown or duplicate auto-select profile"));
            }
        }
        if !names.contains(self.default.as_str()) {
            return Err(denied("Unknown default chat workspace"));
        }
        Ok(())
    }

    fn resolve(&self, name: &str, owner: String) -> io::Result<Pin> {
        self.validate()?;
        if self.owner.as_ref().is_some_and(|id| id != &owner) {
            return Err(denied("Configured chat workspace owner does not match this login"));
        }
        let (account, user, owner) = match name {
            "personal" => (self.personal.as_ref().ok_or_else(|| denied("No Personal profile"))?, owner, None),
            "business" => (self.business.as_ref().ok_or_else(|| denied("No Business profile"))?, owner, None),
            _ => {
                let profile = self.additional_business.iter().find(|p| p.name == name)
                    .ok_or_else(|| denied("Unknown chat workspace profile"))?;
                (&profile.account, profile.user.clone(), Some(owner))
            }
        };
        Ok(Pin {
            workspace: name.to_owned(),
            use_owner: self.owner_profile.as_deref() == Some(name),
            account: account.clone(),
            user,
            owner,
        })
    }
}

pub(super) struct ChatScope {
    root: Weak<AuthManager>,
    pin: RwLock<Pin>,
    assignment: Option<PathBuf>,
    root_thread: ThreadId,
    refreshing_profile: bool,
    verification_ttl: Duration,
    usage_ttl: Duration,
    auto_failover: bool,
}

// Only the owner of a grant may rotate it. Different root chats have
// independent lifecycle locks but must serialize refresh on the same store.
type RotationLocks = Mutex<HashMap<PathBuf, Weak<tokio::sync::Mutex<()>>>>;
static ROTATIONS: OnceLock<RotationLocks> = OnceLock::new();

fn denied(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}

async fn read_optional<T: serde::de::DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    match tokio::fs::read(path).await {
        Ok(data) => serde_json::from_slice(&data)
            .map(Some)
            .map_err(|_| denied("Invalid chat workspace settings or assignment")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

// A scoped login must never fall back to ambient CODEX_ACCESS_TOKEN, ephemeral
// auth or a keyring. Hydrate the exact file that was checked, including on reload.
async fn load_chat_file(
    home: &Path,
    route: &AuthRouteConfig,
    cached: Option<&CodexAuth>,
) -> io::Result<CodexAuth> {
    let file = read_optional::<AuthDotJson>(&home.join("auth.json")).await?
        .ok_or_else(|| denied("Missing dedicated chat workspace login"))?;
    let valid = match file.resolved_mode() {
        AuthMode::PersonalAccessToken => file.tokens.is_none()
            && file.personal_access_token.as_deref().is_some_and(|value| {
                valid_id(value) && matches!(classify_codex_access_token(value), CodexAccessToken::PersonalAccessToken(_))
            }),
        AuthMode::Chatgpt => file.auth_mode == Some(AuthMode::Chatgpt)
            && file.tokens.is_some() && file.last_refresh.is_some() && file.personal_access_token.is_none(),
        _ => false,
    };
    if !valid || file.openai_api_key.is_some() || file.agent_identity.is_some()
        || file.bedrock_api_key.is_some() || file.bedrock_access_keys.is_some()
    {
        return Err(denied("Invalid or ambiguous chat workspace login"));
    }
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        CodexAuth::from_auth_dot_json(
            home, file, AuthCredentialsStoreMode::File, None,
            AuthKeyringBackendKind::default(), None, route, cached,
        ),
    ).await.map_err(|_| denied("Chat workspace authentication timed out"))?
        .map_err(|_| denied("Cannot verify chat workspace credentials"))
}

impl Pin {
    fn owner(&self) -> &str {
        self.owner.as_deref().unwrap_or(&self.user)
    }

    fn home(&self, root: &AuthManager) -> PathBuf {
        if self.use_owner {
            return root.codex_home.clone();
        }
        root.codex_home.join("chat-workspaces").join(&self.workspace)
    }

    async fn load(
        &self,
        root: &AuthManager,
        route: &AuthRouteConfig,
        cached: Option<&CodexAuth>,
    ) -> io::Result<CodexAuth> {
        if self.use_owner {
            let owner = root.auth_cached().ok_or_else(|| denied("Chat owner unavailable"))?;
            if matches!(&owner, CodexAuth::Chatgpt(_)) {
                // Never create a second OAuth storage backend for the daemon login.
                return Ok(owner);
            }
        }
        load_chat_file(&self.home(root), route, cached).await
    }

    fn accepts_plan(&self, plan: Option<AccountPlanType>) -> bool {
        matches!(
            (self.workspace == "personal", plan),
            (true, Some(AccountPlanType::Plus))
                | (false, Some(AccountPlanType::Business | AccountPlanType::Team))
        )
    }

    fn validate_claims(&self, raw: &str) -> io::Result<()> {
        let claims = parse_chatgpt_jwt_claims(raw)
            .map_err(|_| denied("Cannot verify the chat workspace credential"))?;
        if claims.chatgpt_account_id.as_ref() != Some(&self.account)
            || claims.chatgpt_user_id.as_ref() != Some(&self.user)
        {
            return Err(denied("Chat workspace credential belongs to another user or workspace"));
        }
        if claims.is_fedramp_account()
            || !self.accepts_plan(claims.chatgpt_plan_type.map(AccountPlanType::from))
        {
            return Err(denied("Chat workspace plan does not match the requested profile"));
        }
        Ok(())
    }

    fn validate(&self, auth: &CodexAuth) -> io::Result<()> {
        if let CodexAuth::PersonalAccessToken(token) = auth {
            if token.account_id() != self.account || token.chatgpt_user_id() != self.user
                || token.is_fedramp_account() || !self.accepts_plan(Some(token.plan_type()))
            {
                return Err(denied("Access token does not match the chat workspace, user or plan"));
            }
            return Ok(());
        }
        if !matches!(auth, CodexAuth::Chatgpt(_)) {
            return Err(denied("Chat workspace requires an independent managed login"));
        }
        // Use the unprojected grant. A workspace switch can retain an older ID token.
        let tokens = auth.get_current_auth_json().and_then(|a| a.tokens)
            .ok_or_else(|| denied("Missing chat workspace credentials"))?;
        self.validate_tokens(&tokens)
    }

    fn validate_tokens(&self, tokens: &TokenData) -> io::Result<()> {
        if tokens.account_id.as_ref() != Some(&self.account) || tokens.refresh_token.trim().is_empty() {
            return Err(denied("Missing or mismatched chat workspace grant"));
        }
        self.validate_claims(&tokens.access_token)?;
        self.validate_claims(&tokens.id_token.raw_jwt)
    }

    fn save(&self, assignment: Option<&Path>) -> io::Result<()> {
        let Some(path) = assignment else { return Ok(()) };
        let dir = path.parent().ok_or_else(|| denied("Invalid chat assignment path"))?;
        std::fs::create_dir_all(dir)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        tmp.write_all(&serde_json::to_vec(self)?)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path).map_err(|e| e.error)?;
        Ok(())
    }
}

impl ChatScope {
    fn root(&self) -> io::Result<Arc<AuthManager>> {
        self.root.upgrade().ok_or_else(|| denied("Chat workspace owner unavailable"))
    }

    fn pin(&self) -> io::Result<Pin> {
        self.pin.read().map(|p| p.clone()).map_err(|_| denied("Chat workspace lock unavailable"))
    }

    pub(super) fn home(&self) -> io::Result<PathBuf> {
        let root = self.root()?;
        Ok(self.pin()?.home(&root))
    }

    pub(super) async fn load_file(
        &self,
        route: &AuthRouteConfig,
        cached: Option<&CodexAuth>,
    ) -> io::Result<CodexAuth> {
        let pin = self.pin()?;
        let root = self.root()?;
        root.check_chat_owner(&pin)?;
        let auth = pin.load(&root, route, cached).await?;
        self.validate(&auth)?;
        Ok(auth)
    }

    pub(super) fn validate(&self, auth: &CodexAuth) -> io::Result<()> {
        let pin = self.pin()?;
        let root = self.root()?;
        root.check_chat_owner(&pin)?;
        pin.validate(auth)?;
        // Recheck on reload, too. A copied owner grant would allow two
        // independent refresh paths to consume the same rotating credential.
        let owner = root.auth_cached().ok_or_else(|| denied("Chat owner unavailable"))?;
        if pin.use_owner {
            if !same_login(Some(&owner), Some(auth)) {
                return Err(denied("Chat workspace owner login changed"));
            }
            return Ok(());
        }
        if auth.is_personal_access_token_auth() || owner.is_personal_access_token_auth() {
            // A PAT has no refresh grant to rotate or share.
            return Ok(());
        }
        let original = owner.get_token_data()?;
        let selected = auth.get_token_data()?;
        if original.refresh_token == selected.refresh_token
            || (original.login_owner_id.is_some() && original.login_owner_id == selected.login_owner_id)
        {
            return Err(denied("Sign in independently. Do not copy the daemon login."));
        }
        Ok(())
    }

    pub(super) fn grant_owner(&self) -> io::Result<Option<Arc<AuthManager>>> {
        if self.pin()?.use_owner {
            return self.root().map(Some);
        }
        Ok(None)
    }

    pub(super) fn validate_refresh(&self, refreshed: &RefreshResponse) -> io::Result<()> {
        let pin = self.pin()?;
        self.root()?.check_chat_owner(&pin)?;
        let access = refreshed.access_token.as_deref()
            .ok_or_else(|| denied("Workspace refresh did not return an access token"))?;
        if refreshed.refresh_token.as_deref().is_some_and(|value| value.trim().is_empty()) {
            return Err(denied("Workspace refresh returned an empty refresh token"));
        }
        pin.validate_claims(access)?;
        if let Some(id) = &refreshed.id_token {
            pin.validate_claims(id)?;
        }
        Ok(())
    }

    pub(super) async fn rotation(&self) -> io::Result<tokio::sync::OwnedMutexGuard<()>> {
        let home = self.home()?;
        let lock = {
            let mut locks = ROTATIONS.get_or_init(Mutex::default).lock()
                .map_err(|_| denied("Chat refresh lock unavailable"))?;
            locks.retain(|_, lock| lock.strong_count() != 0);
            let entry = locks.entry(home).or_default();
            if let Some(lock) = entry.upgrade() {
                lock
            } else {
                let lock = Arc::new(tokio::sync::Mutex::new(()));
                *entry = Arc::downgrade(&lock);
                lock
            }
        };
        Ok(lock.lock_owned().await)
    }
}

impl AuthManager {
    pub(super) fn chat_credential_home(&self) -> io::Result<PathBuf> {
        match &self.chat_scope {
            Some(scope) => scope.home(),
            None => Ok(self.codex_home.clone()),
        }
    }

    fn check_chat_owner(&self, pin: &Pin) -> io::Result<()> {
        let owner = self.auth_cached().ok_or_else(|| denied("Sign in to the chat workspace owner first"))?;
        if !matches!(&owner, CodexAuth::Chatgpt(_) | CodexAuth::PersonalAccessToken(_))
            || (pin.use_owner && owner.get_account_id().as_ref() != Some(&pin.account))
            || owner.get_chatgpt_user_id().as_deref() != Some(pin.owner())
            || !self.allowed_login_methods().contains(&ForcedLoginMethod::Chatgpt)
        {
            return Err(denied("Chat workspace owner changed or login is restricted"));
        }
        ensure_auth_workspace_allowed(self.effective_chatgpt_workspaces().as_deref(), &pin.account)
    }

    fn chat_assignment(&self, thread: ThreadId) -> PathBuf {
        self.codex_home.join("chat-workspaces").join("threads").join(format!("{thread}.json"))
    }

    /// Return local profile names only. No login or workspace discovery is performed.
    pub async fn chat_workspace_names(home: &Path) -> io::Result<Vec<String>> {
        let Some(settings) = read_optional::<Settings>(&home.join("chat-workspaces.json")).await? else {
            return Ok(Vec::new());
        };
        settings.validate()?;
        Ok(settings.names().map(str::to_owned).collect())
    }

    /// Preview a disabled configuration. PAT identity comes only from whoami.
    /// Never refresh a grant, persist a change, or print credential material.
    pub async fn chat_workspace_setup(
        home: &Path,
        names: &[String],
        auto_select: bool,
        current_owner: bool,
        route: &AuthRouteConfig,
    ) -> io::Result<String> {
        // A Business owner can add same-user Plus without expanding Auto.
        let (primary, names): (&[&str], _) = if !current_owner {
            (&["personal", "business"], names)
        } else if let [first, rest @ ..] = names && first == "personal" {
            (&["owner", "personal"], rest)
        } else {
            (&["owner"], names)
        };
        for name in names {
            validate_name(name)?;
        }
        let mut settings = Settings {
            enabled: false,
            default: String::new(),
            personal: None,
            business: None,
            owner_profile: None,
            owner: None,
            additional_business: Vec::new(),
            auto_select: Vec::new(),
        };
        let mut grants = HashSet::new();
        let mut logins = HashSet::new();
        for name in primary.iter().copied().chain(names.iter().map(String::as_str)) {
            let is_owner = current_owner && settings.owner.is_none();
            let path = if is_owner { home.to_owned() } else { home.join("chat-workspaces").join(name) };
            let auth = load_chat_file(&path, route, None).await?;
            let name = if is_owner {
                let alias = if auth.account_plan_type() == Some(AccountPlanType::Plus) {
                    "personal"
                } else {
                    "business"
                };
                settings.owner_profile = Some(alias.to_owned());
                alias
            } else {
                name
            };
            let pin = Pin {
                workspace: name.to_owned(),
                use_owner: is_owner,
                account: auth.get_account_id().unwrap_or_default(),
                user: auth.get_chatgpt_user_id().unwrap_or_default(),
                owner: None,
            };
            pin.validate(&auth)?;
            if let Some(tokens) = auth.get_current_auth_json().and_then(|a| a.tokens)
                && (!grants.insert(tokens.refresh_token)
                    || tokens.login_owner_id.is_some_and(|login| !logins.insert(login)))
            {
                return Err(denied("Sign in separately for every chat workspace"));
            }
            if settings.owner.is_none() {
                settings.default = name.to_owned();
                settings.owner = Some(pin.user.clone());
            }
            match name {
                "personal" => {
                    if settings.personal.is_some() || settings.owner.as_ref() != Some(&pin.user) {
                        return Err(denied("Personal requires the same user as the Business owner"));
                    }
                    settings.personal = Some(pin.account);
                }
                "business" => {
                    if settings.owner.as_ref() != Some(&pin.user) {
                        return Err(denied("Personal and the primary Business login must have the same user"));
                    }
                    settings.business = Some(pin.account);
                }
                _ => settings.additional_business.push(BusinessProfile {
                    name: pin.workspace, account: pin.account, user: pin.user,
                }),
            }
            if auto_select && !(current_owner && !is_owner && name == "personal") {
                settings.auto_select.push(name.to_owned());
            }
        }
        settings.validate()?;
        Ok(serde_json::to_string_pretty(&settings)?)
    }

    pub async fn chat_workspaces_enabled(&self) -> io::Result<bool> {
        Ok(read_optional::<Settings>(&self.codex_home.join("chat-workspaces.json"))
            .await?.is_some_and(|settings| settings.enabled))
    }

    pub fn has_chat_workspace(&self) -> bool {
        self.chat_scope.is_some()
    }

    pub fn chat_workspace_accepts_plan(&self, plan: Option<AccountPlanType>) -> bool {
        self.chat_scope.as_ref().and_then(|scope| scope.pin().ok())
            .is_some_and(|pin| pin.accepts_plan(plan))
    }

    pub fn chat_workspace(&self) -> Option<String> {
        self.chat_scope.as_ref()?.pin().ok().map(|p| p.workspace)
    }

    /// Return None for an ordinary installation. A previously pinned chat never
    /// silently resumes against the global account if its setup disappears.
    pub async fn for_chat_workspace(
        self: &Arc<Self>,
        thread: ThreadId,
        inherit: Option<ThreadId>,
        requested: Option<&str>,
        ephemeral: bool,
    ) -> io::Result<Option<Arc<Self>>> {
        self.load_chat_workspace(thread, inherit, requested, ephemeral, false).await
    }

    /// Speculative checks have no conversation, workspace assignment or prompt.
    /// Reopen credentials and apply the current allowlist again at actual send time.
    pub async fn prepare_chat_profiles(self: &Arc<Self>) -> io::Result<Option<Arc<Self>>> {
        let native = self.native_profile_settings().await?;
        if native.verification_cache_seconds == 0 || native.usage_cache_seconds == 0
            || self.has_external_auth() || self.has_chat_workspace()
        {
            return Ok(None);
        }
        let Some(settings) = read_optional::<Settings>(&self.codex_home.join("chat-workspaces.json")).await?
            .filter(|s| s.enabled && !s.auto_select.is_empty())
        else {
            return Ok(None);
        };
        let owner = self.auth_cached().and_then(|auth| auth.get_chatgpt_user_id())
            .filter(|id| valid_id(id)).ok_or_else(|| denied("Missing managed chat owner"))?;
        // A periodic refresh must not return the about-to-expire entry. Keep the
        // short, on-demand preparation policy for existing installations.
        // The daemon refreshes opted-in homes independently. Desktop hints only fill gaps between ticks.
        let reuse = native.usage_cache_seconds <= 15 || !self.idle_chat_profiles().await?.is_empty();
        let (candidate, _) = self.least_used_chat_workspace(ThreadId::new(), None, &settings, &owner, reuse, false).await?;
        Ok(Some(candidate))
    }

    /// Only fresh root chats may choose by usage. Resumes, inherited histories
    /// and explicit moves must never be reassigned by a quota comparison.
    pub async fn for_new_chat_workspace(
        self: &Arc<Self>,
        thread: ThreadId,
        ephemeral: bool,
    ) -> io::Result<Option<Arc<Self>>> {
        self.load_chat_workspace(thread, None, None, ephemeral, true).await
    }

    async fn load_chat_workspace(
        self: &Arc<Self>,
        thread: ThreadId,
        inherit: Option<ThreadId>,
        requested: Option<&str>,
        ephemeral: bool,
        fresh: bool,
    ) -> io::Result<Option<Arc<Self>>> {
        let path = self.chat_assignment(thread);
        let saved = read_optional::<Pin>(&self.chat_assignment(inherit.unwrap_or(thread))).await?;
        let settings = read_optional::<Settings>(&self.codex_home.join("chat-workspaces.json")).await?;
        let Some(settings) = settings.filter(|s| s.enabled) else {
            if requested.is_some() || saved.is_some() {
                return Err(denied("Per-chat workspaces are disabled"));
            }
            return Ok(None);
        };
        if self.has_external_auth() || self.has_chat_workspace() {
            return Err(denied("Unsupported per-chat workspace setup"));
        }
        let workspace = requested.or_else(|| saved.as_ref().map(|s| s.workspace.as_str()))
            .unwrap_or(&settings.default);
        let owner = self.auth_cached().and_then(|a| a.get_chatgpt_user_id())
            .filter(|u| valid_id(u)).ok_or_else(|| denied("Missing managed chat owner"))?;
        let assignment = (!ephemeral).then_some(path);
        let (manager, pin) = if fresh && saved.is_none() && !settings.auto_select.is_empty() {
            self.least_used_chat_workspace(thread, assignment.clone(), &settings, &owner, true, true).await?
        } else {
            let pin = settings.resolve(workspace, owner)?;
            if requested.is_none() && saved.as_ref().is_some_and(|old| old != &pin) {
                return Err(denied("Saved chat workspace no longer matches this login"));
            }
            let manager = self.open_chat_profile(thread, assignment.clone(), &pin).await?;
            (manager, pin)
        };
        // No candidate is persisted until it has passed validation and won.
        self.check_chat_owner(&pin)?;
        pin.save(assignment.as_deref())?;
        if fresh && saved.is_none() && !settings.auto_select.is_empty() && assignment.is_some()
            && manager.chat_scope.as_ref().is_some_and(|scope| scope.auto_failover)
        {
            self.store_auto_assignment(thread, &settings, &pin.workspace)?;
        }
        Ok(Some(manager))
    }

    async fn least_used_chat_workspace(
        self: &Arc<Self>,
        thread: ThreadId,
        assignment: Option<PathBuf>,
        settings: &Settings,
        owner: &str,
        allow_cached_usage: bool,
        foreground_start: bool,
    ) -> io::Result<(Arc<Self>, Pin)> {
        let resolver = self.workspace_routing_resolver.get().and_then(Weak::upgrade)
            .ok_or_else(|| denied("Automatic selection requires app-server workspace discovery"))?;
        let started = tokio::time::Instant::now();
        let mut deadline = started + Duration::from_secs(12);
        let mut checks = tokio::task::JoinSet::new();
        for (index, name) in settings.auto_select.iter().enumerate() {
            let pin = settings.resolve(name, owner.to_owned())?;
            let root = Arc::clone(self);
            let resolver = Arc::clone(&resolver);
            let path = assignment.clone();
            checks.spawn(async move {
                let manager = root.open_chat_profile(thread, path, &pin).await.ok()?;
                let (peak, other) = resolver.chat_usage(Arc::clone(&manager), allow_cached_usage).await.ok()?;
                Some(((peak, other, index), manager, pin))
            });
        }
        let mut eligible = Vec::new();
        // Give other verified accounts a short chance to beat the first score. Background preparation and quota failover still compare the complete set.
        while !checks.is_empty() {
            let next = if foreground_start {
                let Ok(next) = tokio::time::timeout_at(deadline, checks.join_next()).await else {
                    break;
                };
                next
            } else {
                checks.join_next().await
            };
            if let Some(Ok(Some(candidate))) = next {
                if eligible.is_empty() {
                    deadline = deadline.min(tokio::time::Instant::now() + Duration::from_millis(350));
                }
                eligible.push(candidate);
            }
        }
        if foreground_start && (started.elapsed() >= Duration::from_secs(1) || !checks.is_empty()) {
            tracing::warn!(elapsed_ms = started.elapsed().as_millis() as u64, verified = eligible.len(), pending = checks.len(), "Auto selection finished");
        }
        // Dropping the set cancels unfinished checks. Only the selected, verified manager can persist an assignment.
        drop(checks);
        let (_, manager, pin) = eligible.into_iter().min_by_key(|candidate| candidate.0)
            .ok_or_else(|| denied("No auto-select profile has verified available quota. Choose a workspace explicitly or retry later."))?;
        Ok((manager, pin))
    }

    async fn open_chat_profile(
        self: &Arc<Self>,
        thread: ThreadId,
        assignment: Option<PathBuf>,
        pin: &Pin,
    ) -> io::Result<Arc<Self>> {
        self.open_chat_profile_inner(thread, assignment, pin, false).await
    }

    pub async fn idle_chat_profiles(&self) -> io::Result<Vec<String>> {
        if self.has_external_auth() || self.has_chat_workspace()
            || read_optional::<bool>(&self.codex_home.join("chat-workspaces/Background refresh.json")).await? != Some(true)
        {
            return Ok(Vec::new());
        }
        let native = self.native_profile_settings().await?;
        if native.verification_cache_seconds < 110 || native.usage_cache_seconds < 60 {
            return Ok(Vec::new());
        }
        let Some(settings) = read_optional::<Settings>(&self.codex_home.join("chat-workspaces.json")).await?.filter(|s| s.enabled) else {
            return Ok(Vec::new());
        };
        settings.validate()?;
        Ok(settings.names().map(str::to_owned).collect())
    }

    // This path has no assignment and can never select, pin or switch a real conversation.
    pub async fn refresh_idle_profile(self: &Arc<Self>, name: &str) -> io::Result<(Arc<Self>, bool)> {
        let settings = read_optional::<Settings>(&self.codex_home.join("chat-workspaces.json")).await?
            .filter(|s| s.enabled && !self.has_external_auth() && !self.has_chat_workspace())
            .ok_or_else(|| denied("Chat profiles are unavailable"))?;
        let owner = self.auth_cached().and_then(|auth| auth.get_chatgpt_user_id())
            .filter(|id| valid_id(id)).ok_or_else(|| denied("Missing managed chat owner"))?;
        let pin = settings.resolve(name, owner)?;
        let manager = self.open_chat_profile_inner(ThreadId::new(), None, &pin, true).await?;
        Ok((manager, settings.auto_select.iter().any(|candidate| candidate == name)))
    }

    pub fn is_idle_profile_refresh(&self) -> bool {
        self.chat_scope.as_ref().is_some_and(|scope| scope.refreshing_profile)
    }

    async fn open_chat_profile_inner(
        self: &Arc<Self>,
        thread: ThreadId,
        assignment: Option<PathBuf>,
        pin: &Pin,
        refreshing_profile: bool,
    ) -> io::Result<Arc<Self>> {
        self.check_chat_owner(pin)?;
        let native = self.native_profile_settings().await?;
        let verification_ttl = Duration::from_secs(native.verification_cache_seconds.min(300));
        let cached = self.chat_pat_cache.lock().ok().and_then(|mut cache| {
            cache.retain(|_, (at, _)| at.elapsed() < verification_ttl);
            cache.get(&pin.workspace)
                .filter(|(at, _)| !refreshing_profile || at.elapsed() < Duration::from_secs(60))
                .map(|(_, auth)| auth.clone())
        });
        // Always read the file. The PAT loader reuses metadata only for the exact same bearer.
        let auth = Box::pin(pin.load(self, &self.auth_route_config, cached.as_ref())).await?;
        pin.validate(&auth)?;
        let mut manager = Self::from_loaded_auth_config(
            AuthConfig {
                codex_home: pin.home(self),
                auth_credentials_store_mode: AuthCredentialsStoreMode::File,
                keyring_backend_kind: AuthKeyringBackendKind::default(),
                forced_login_method: Some(ForcedLoginMethod::Chatgpt),
                chatgpt_base_url: self.chatgpt_base_url.clone(),
                forced_chatgpt_workspace_id: self.effective_chatgpt_workspaces(),
                managed_auth_policy: self.managed_auth_policy.clone(),
                auth_route_config: self.auth_route_config.clone(),
            },
            false,
            Some(vec![AuthMode::Chatgpt, AuthMode::PersonalAccessToken]),
            Some(auth),
        );
        // Retain the application's restrictions. Changing this chat must not
        // revoke the global controller's network permits or other chats' streams.
        manager.owns_network_policy = false;
        manager.chat_scope = Some(ChatScope {
            root: Arc::downgrade(self),
            pin: RwLock::new(pin.clone()),
            assignment,
            root_thread: thread,
            refreshing_profile,
            verification_ttl,
            usage_ttl: verification_ttl.min(Duration::from_secs(native.usage_cache_seconds.min(60))),
            auto_failover: native.auto_failover,
        });
        if let Some(resolver) = self.workspace_routing_resolver.get() {
            manager.set_workspace_routing_resolver(resolver.clone());
        }
        let manager = Arc::new(manager);
        manager.auth_cached().ok_or_else(|| denied("Missing or invalid chat workspace login"))?;
        if let Some(weak) = manager.workspace_routing_resolver.get() {
            let resolver = weak.upgrade().ok_or_else(|| denied("Workspace discovery unavailable"))?;
            resolver.resolve_chat(Arc::clone(&manager), None).await?;
        }
        let verified = manager.auth_cached().ok_or_else(|| denied("Workspace validation failed"))?;
        pin.validate(&verified)?;
        if !verification_ttl.is_zero() && verified.is_personal_access_token_auth()
            && !Self::auths_equal_for_refresh(cached.as_ref(), Some(&verified))
            && let Ok(mut cache) = self.chat_pat_cache.lock()
        {
            cache.insert(pin.workspace.clone(), (Instant::now(), verified));
        }
        Ok(manager)
    }

    async fn native_profile_settings(&self) -> io::Result<NativeSettings> {
        Ok(read_optional(&self.codex_home.join("chat-workspaces/Native settings.json")).await?.unwrap_or_default())
    }

    /// This is an explicit per-home preference, independent of the selected model.
    pub async fn personal_connector_login(
        self: &Arc<Self>,
        relay: Option<&Arc<Self>>,
    ) -> io::Result<Option<Arc<Self>>> {
        if !self.native_profile_settings().await?.personal_connectors {
            return Ok(None);
        }
        let settings = read_optional::<Settings>(&self.codex_home.join("chat-workspaces.json")).await?
            .filter(|s| s.enabled).ok_or_else(|| denied("Personal connectors require active profiles"))?;
        settings.validate()?;
        let account = settings.personal.ok_or_else(|| denied("Missing Personal profile"))?;
        if let Some(login) = relay
            && login.auth_cached().and_then(|auth| auth.get_account_id()).as_ref() == Some(&account)
        {
            return Ok(Some(Arc::clone(login)));
        }
        self.open_personal_login(account).await.map(Some)
    }

    /// Use a separate, same-user Plus grant for the relay or hosted connectors.
    /// Never exchange or duplicate the primary login, and never accept a different user's grant.
    pub async fn personal_remote_login(self: &Arc<Self>) -> io::Result<Option<Arc<Self>>> {
        let Some(account) = self.native_profile_settings().await?.remote_control_plus else {
            return Ok(None);
        };
        self.open_personal_login(account).await.map(Some)
    }

    async fn open_personal_login(self: &Arc<Self>, account: String) -> io::Result<Arc<Self>> {
        let root = self.auth_cached().ok_or_else(|| denied("Missing controller login"))?;
        let user = root.get_chatgpt_user_id().ok_or_else(|| denied("Missing controller user"))?;
        if self.has_external_auth() || self.has_chat_workspace() || !valid_id(&account) || !valid_id(&user)
            || !matches!(root, CodexAuth::Chatgpt(_)) || root.get_account_id().as_ref() == Some(&account)
        {
            return Err(denied("Separate Personal remote login required"));
        }
        let pin = Pin { workspace: "personal".to_owned(), use_owner: false, account, user, owner: None };
        // A scope with no assignment never creates a conversation, participates in Auto, or changes model selection.
        let remote = Box::pin(self.open_chat_profile(ThreadId::new(), None, &pin)).await?;
        if !matches!(remote.auth_cached(), Some(CodexAuth::Chatgpt(_))) {
            return Err(denied("Personal remote control requires an independent Plus login"));
        }
        Ok(remote)
    }

    pub fn chat_verification_ttl(&self) -> Duration {
        self.chat_scope.as_ref().map_or(Duration::ZERO, |scope| scope.verification_ttl)
    }

    pub fn chat_usage_ttl(&self) -> Duration {
        self.chat_scope.as_ref().map_or(Duration::ZERO, |scope| scope.usage_ttl)
    }

    pub fn supports_chat_failover(&self, thread: ThreadId) -> bool {
        self.chat_scope.as_ref().is_some_and(|s| s.auto_failover && s.root_thread == thread && s.assignment.is_some())
    }

    fn mode_file(&self, thread: ThreadId) -> PathBuf {
        self.codex_home.join("chat-workspaces/Auto assignments").join(format!("{thread}.json"))
    }

    fn store_auto_assignment(&self, thread: ThreadId, settings: &Settings, current: &str) -> io::Result<()> {
        let file = self.mode_file(thread);
        let parent = file.parent().ok_or_else(|| denied("Missing Auto directory"))?;
        std::fs::create_dir_all(parent)?;
        let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
        let mode = AutoAssignment { thread: thread.to_string(), binding: settings.binding()?, current: current.to_owned() };
        tmp.write_all(&serde_json::to_vec(&mode)?)?;
        tmp.as_file().sync_all()?;
        tmp.persist(file).map_err(|e| e.error)?;
        Ok(())
    }

    // Run only for loaded, opted-in roots. Missing or ambiguous quota evidence leaves the current turn untouched.
    pub async fn fail_over_chat(self: &Arc<Self>, thread: ThreadId) -> io::Result<bool> {
        if !self.supports_chat_failover(thread) { return Ok(false); }
        let scope = self.chat_scope.as_ref().ok_or_else(|| denied("Chat scope unavailable"))?;
        let root = scope.root()?;
        let mode_path = root.mode_file(thread);
        let Some(mode) = read_optional::<AutoAssignment>(&mode_path).await? else { return Ok(false) };
        let path = root.codex_home.join("chat-workspaces.json");
        let Some(mut settings) = read_optional::<Settings>(&path).await? else { return Ok(false) };
        settings.validate()?;
        let previous = scope.pin()?;
        let epoch = self.workspace_epoch();
        if !settings.enabled || settings.auto_select.is_empty() || mode.thread != thread.to_string()
            || mode.current != previous.workspace || mode.binding != settings.binding()?
            || !root.native_profile_settings().await?.auto_failover
        {
            return Ok(false);
        }
        root.check_chat_owner(&previous)?;
        let resolver = root.workspace_routing_resolver.get().and_then(Weak::upgrade)
            .ok_or_else(|| denied("Auto needs a routing resolver"))?;
        if !resolver.chat_exhausted(Arc::clone(self)).await? { return Ok(false); }
        settings.auto_select.retain(|n| *n != previous.workspace);
        let (target, next) = root.least_used_chat_workspace(thread, None, &settings, previous.owner(), false, false).await?;
        // Do not hold the writer permit over slow discovery. Recheck both the pin and policy before committing.
        let lock = mode_path.with_extension("busy");
        std::fs::create_dir(&lock)?;
        let _lease = MoveGuard(lock);
        let gate = self.workspace_switch_permit().await;
        let Some(latest) = read_optional::<Settings>(&path).await? else { return Ok(false) };
        latest.validate()?;
        if self.workspace_epoch() != epoch || scope.pin()? != previous || !latest.enabled
            || latest.binding()? != mode.binding || read_optional::<AutoAssignment>(&mode_path).await? != Some(mode)
            || read_optional::<Pin>(&root.chat_assignment(thread)).await?.as_ref() != Some(&previous)
            || !root.native_profile_settings().await?.auto_failover
        {
            return Ok(false);
        }
        let changed = self.publish_chat_profile(scope, &root, &previous, &target, gate).await?;
        if changed && root.store_auto_assignment(thread, &latest, &next.workspace).is_err() {
            tracing::warn!("failed to retain Auto mode after a verified profile change");
        }
        Ok(changed)
    }

    /// Validate the destination before publishing anything. No token exchange or
    /// changes to another chat's credential store occur on this path.
    pub async fn select_chat_workspace(
        self: &Arc<Self>,
        thread: ThreadId,
        requested: &str,
    ) -> io::Result<bool> {
        let scope = self.chat_scope.as_ref().ok_or_else(|| denied("Per-chat workspaces are disabled"))?;
        if scope.root_thread != thread {
            return Err(denied("Select the workspace on the root chat"));
        }
        let gate = self.workspace_switch_permit().await;
        let root = scope.root()?;
        let previous = scope.pin()?;
        root.check_chat_owner(&previous)?;
        let target = root.for_chat_workspace(thread, None, Some(requested), true).await?
            .ok_or_else(|| denied("Per-chat workspaces are disabled"))?;
        let changed = self.publish_chat_profile(scope, &root, &previous, &target, gate).await?;
        // A direct CLI pin also disables automatic moves. The desktop coordinates its own policy update under the same lease.
        let path = root.mode_file(thread);
        if scope.auto_failover && !path.with_extension("busy").exists() {
            let _ = std::fs::remove_file(path);
        }
        Ok(changed)
    }

    async fn publish_chat_profile(
        &self,
        scope: &ChatScope,
        root: &AuthManager,
        previous: &Pin,
        target: &AuthManager,
        mut gate: tokio::sync::OwnedRwLockWriteGuard<Option<(u64, u64)>>,
    ) -> io::Result<bool> {
        let _guard = self.refresh_lock.acquire().await.map_err(|_| denied("Chat refresh unavailable"))?;
        let next = target.chat_scope.as_ref()
            .ok_or_else(|| denied("Missing destination workspace"))?.pin()?;
        if next.owner() != previous.owner() || (next.workspace == previous.workspace && &next != previous) {
            return Err(denied("Chat owner or selected profile identity changed"));
        }
        let auth = target.auth_cached().ok_or_else(|| denied("Chat workspace unavailable"))?;
        next.validate(&auth)?;
        root.check_chat_owner(&next)?;
        if previous == &next && Self::auths_equal_for_refresh(
            self.auth_cached().as_ref(), Some(&auth),
        ) {
            return Ok(false);
        }
        let mut pin = scope.pin.write().map_err(|_| denied("Chat workspace lock unavailable"))?;
        let mut cached = self.inner.write().map_err(|_| denied("Chat credential cache unavailable"))?;
        next.save(scope.assignment.as_deref())?;
        let before = self.auth_change_state_tx.borrow().owner_generation;
        *pin = next;
        self.set_cached_auth_locked(&mut cached, Some(auth));
        let after = self.auth_change_state_tx.borrow().owner_generation;
        *gate = Some((before, after));
        self.commit_workspace_switch();
        Ok(true)
    }
}
