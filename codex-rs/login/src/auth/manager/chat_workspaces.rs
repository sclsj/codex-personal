//! Optional, per-root-chat account selection. Workspace grants are independent
//! browser logins. Only opaque identity information is saved alongside a chat.
use super::*;
use codex_protocol::ThreadId;
use serde::Serialize;
use std::collections::HashSet;
use std::io;
use std::io::Write;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    enabled: bool,
    default: String,
    personal: String,
    business: String,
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
    fn validate(&self) -> io::Result<()> {
        if !valid_id(&self.personal) || !valid_id(&self.business) || self.personal == self.business
            || self.owner.as_deref().is_some_and(|id| !valid_id(id))
            || (!self.additional_business.is_empty() && self.owner.is_none())
        {
            return Err(denied("Invalid workspace IDs or missing chat workspace owner"));
        }
        let mut names = HashSet::from(["personal", "business"]);
        let mut identities = HashSet::new();
        if let Some(owner) = self.owner.as_deref() {
            identities.insert((self.business.as_str(), owner));
        }
        for profile in &self.additional_business {
            validate_name(&profile.name)?;
            if !valid_id(&profile.account) || !valid_id(&profile.user)
                || profile.account == self.personal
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
            "personal" => (&self.personal, owner, None),
            "business" => (&self.business, owner, None),
            _ => {
                let profile = self.additional_business.iter().find(|p| p.name == name)
                    .ok_or_else(|| denied("Unknown chat workspace profile"))?;
                (&profile.account, profile.user.clone(), Some(owner))
            }
        };
        Ok(Pin { workspace: name.to_owned(), account: account.clone(), user, owner })
    }
}

pub(super) struct ChatScope {
    root: Weak<AuthManager>,
    pin: RwLock<Pin>,
    assignment: Option<PathBuf>,
    root_thread: ThreadId,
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

impl Pin {
    fn owner(&self) -> &str {
        self.owner.as_deref().unwrap_or(&self.user)
    }

    fn home(&self, root: &AuthManager) -> PathBuf {
        root.codex_home.join("chat-workspaces").join(&self.workspace)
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

    pub(super) fn validate(&self, auth: &CodexAuth) -> io::Result<()> {
        let pin = self.pin()?;
        let root = self.root()?;
        root.check_chat_owner(&pin)?;
        pin.validate(auth)?;
        // Recheck on reload, too. A copied owner grant would allow two
        // independent refresh paths to consume the same rotating credential.
        let original = root.auth_cached().ok_or_else(|| denied("Chat owner unavailable"))?.get_token_data()?;
        let selected = auth.get_token_data()?;
        if original.refresh_token == selected.refresh_token
            || (original.login_owner_id.is_some() && original.login_owner_id == selected.login_owner_id)
        {
            return Err(denied("Sign in independently. Do not copy the daemon login."));
        }
        Ok(())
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
        if !matches!(&owner, CodexAuth::Chatgpt(_))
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
        Ok(["personal".to_string(), "business".to_string()].into_iter()
            .chain(settings.additional_business.into_iter().map(|profile| profile.name))
            .collect())
    }

    /// Preview a disabled configuration from independent file logins. Never
    /// modify the running server, perform a refresh or print token material.
    pub async fn chat_workspace_setup(home: &Path, names: &[String], auto_select: bool) -> io::Result<String> {
        for name in names {
            validate_name(name)?;
        }
        let mut profiles = Vec::new();
        let mut grants = HashSet::new();
        let mut logins = HashSet::new();
        for name in ["personal", "business"].into_iter().chain(names.iter().map(String::as_str)) {
            let path = home.join("chat-workspaces").join(name).join("auth.json");
            let auth = read_optional::<AuthDotJson>(&path).await?
                .ok_or_else(|| denied("Missing dedicated chat workspace login"))?;
            if auth.auth_mode != Some(AuthMode::Chatgpt) || auth.last_refresh.is_none() {
                return Err(denied("Chat workspace requires a managed login"));
            }
            let tokens = auth.tokens.ok_or_else(|| denied("Missing chat workspace tokens"))?;
            let pin = Pin {
                workspace: name.to_owned(),
                account: tokens.account_id.clone().unwrap_or_default(),
                user: tokens.id_token.chatgpt_user_id.clone().unwrap_or_default(),
                owner: None,
            };
            pin.validate_tokens(&tokens)?;
            if !grants.insert(tokens.refresh_token)
                || tokens.login_owner_id.is_some_and(|login| !logins.insert(login))
            {
                return Err(denied("Sign in separately for every chat workspace"));
            }
            profiles.push(BusinessProfile { name: pin.workspace, account: pin.account, user: pin.user });
        }
        let mut profiles = profiles.into_iter();
        let personal = profiles.next().ok_or_else(|| denied("Missing Personal login"))?;
        let business = profiles.next().ok_or_else(|| denied("Missing Business login"))?;
        if personal.user != business.user {
            return Err(denied("Personal and the primary Business login must have the same user"));
        }
        let settings = Settings {
            enabled: false,
            default: personal.name,
            personal: personal.account,
            business: business.account,
            owner: Some(personal.user),
            additional_business: profiles.collect(),
            auto_select: if auto_select {
                ["personal".to_string(), "business".to_string()].into_iter()
                    .chain(names.iter().cloned()).collect()
            } else {
                Vec::new()
            },
        };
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
            self.least_used_chat_workspace(thread, assignment.clone(), &settings, &owner).await?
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
        Ok(Some(manager))
    }

    async fn least_used_chat_workspace(
        self: &Arc<Self>,
        thread: ThreadId,
        assignment: Option<PathBuf>,
        settings: &Settings,
        owner: &str,
    ) -> io::Result<(Arc<Self>, Pin)> {
        let resolver = self.workspace_routing_resolver.get().and_then(Weak::upgrade)
            .ok_or_else(|| denied("Automatic selection requires app-server workspace discovery"))?;
        let mut checks = tokio::task::JoinSet::new();
        for (index, name) in settings.auto_select.iter().enumerate() {
            let pin = settings.resolve(name, owner.to_owned())?;
            let root = Arc::clone(self);
            let resolver = Arc::clone(&resolver);
            let path = assignment.clone();
            checks.spawn(async move {
                let manager = root.open_chat_profile(thread, path, &pin).await.ok()?;
                let (peak, other) = resolver.chat_usage(Arc::clone(&manager)).await.ok()?;
                Some(((peak, other, index), manager, pin))
            });
        }
        let mut eligible = Vec::new();
        while let Some(result) = checks.join_next().await {
            if let Ok(Some(candidate)) = result {
                eligible.push(candidate);
            }
        }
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
        self.check_chat_owner(pin)?;
        let mut manager = Self::new_from_auth_config(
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
            Some(vec![AuthMode::Chatgpt]),
        ).await;
        // Retain the application's restrictions. Changing this chat must not
        // revoke the global controller's network permits or other chats' streams.
        manager.owns_network_policy = false;
        manager.chat_scope = Some(ChatScope {
            root: Arc::downgrade(self),
            pin: RwLock::new(pin.clone()),
            assignment,
            root_thread: thread,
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
        pin.validate(&manager.auth_cached().ok_or_else(|| denied("Workspace validation failed"))?)?;
        Ok(manager)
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
        let mut gate = self.workspace_switch_permit().await;
        let root = scope.root()?;
        let previous = scope.pin()?;
        root.check_chat_owner(&previous)?;
        let target = root.for_chat_workspace(thread, None, Some(requested), true).await?
            .ok_or_else(|| denied("Per-chat workspaces are disabled"))?;
        let _guard = self.refresh_lock.acquire().await.map_err(|_| denied("Chat refresh unavailable"))?;
        let next = target.chat_scope.as_ref()
            .ok_or_else(|| denied("Missing destination workspace"))?.pin()?;
        if next.owner() != previous.owner() || (next.workspace == previous.workspace && next != previous) {
            return Err(denied("Chat owner or selected profile identity changed"));
        }
        let auth = target.auth_cached().ok_or_else(|| denied("Chat workspace unavailable"))?;
        next.validate(&auth)?;
        root.check_chat_owner(&next)?;
        if previous == next && Self::auths_equal_for_refresh(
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
