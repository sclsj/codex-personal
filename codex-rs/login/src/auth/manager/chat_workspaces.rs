//! Optional, per-root-chat account selection. Workspace grants are independent
//! browser logins. Only opaque identity information is saved alongside a chat.
use super::*;
use codex_protocol::ThreadId;
use serde::Serialize;
use std::io;
use std::io::Write;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    enabled: bool,
    default: String,
    personal: String,
    business: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Pin {
    workspace: String,
    account: String,
    user: String,
}

pub(super) struct ChatScope {
    root: Weak<AuthManager>,
    pin: RwLock<Pin>,
    assignment: Option<PathBuf>,
    root_thread: ThreadId,
}

// Only the owner of a grant may rotate it. Different root chats have
// independent lifecycle locks but must serialize refresh on the same store.
static PERSONAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static BUSINESS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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
    fn home(&self, root: &AuthManager) -> PathBuf {
        root.codex_home.join("chat-workspaces").join(&self.workspace)
    }

    fn accepts_plan(&self, plan: Option<AccountPlanType>) -> bool {
        matches!(
            (self.workspace.as_str(), plan),
            ("personal", Some(AccountPlanType::Plus))
                | ("business", Some(AccountPlanType::Business | AccountPlanType::Team))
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
        if tokens.account_id.as_ref() != Some(&self.account) || tokens.refresh_token.is_empty() {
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

    pub(super) async fn rotation(&self) -> io::Result<tokio::sync::MutexGuard<'static, ()>> {
        let lock = if self.pin()?.workspace == "personal" { &PERSONAL } else { &BUSINESS };
        Ok(lock.lock().await)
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
            || owner.get_chatgpt_user_id().as_ref() != Some(&pin.user)
            || !self.allowed_login_methods().contains(&ForcedLoginMethod::Chatgpt)
        {
            return Err(denied("Chat workspace owner changed or login is restricted"));
        }
        ensure_auth_workspace_allowed(self.effective_chatgpt_workspaces().as_deref(), &pin.account)
    }

    fn chat_assignment(&self, thread: ThreadId) -> PathBuf {
        self.codex_home.join("chat-workspaces").join("threads").join(format!("{thread}.json"))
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
        let path = self.chat_assignment(thread);
        let saved = read_optional::<Pin>(&self.chat_assignment(inherit.unwrap_or(thread))).await?;
        let settings = read_optional::<Settings>(&self.codex_home.join("chat-workspaces.json")).await?;
        let Some(settings) = settings.filter(|s| s.enabled) else {
            if requested.is_some() || saved.is_some() {
                return Err(denied("Per-chat workspaces are disabled"));
            }
            return Ok(None);
        };
        if self.has_external_auth() || self.has_chat_workspace() || settings.personal.is_empty()
            || settings.business.is_empty() || settings.personal == settings.business
        {
            return Err(denied("Invalid or unsupported per-chat workspace setup"));
        }
        let workspace = requested.or_else(|| saved.as_ref().map(|s| s.workspace.as_str()))
            .unwrap_or(&settings.default);
        let account = match workspace {
            "personal" => settings.personal.clone(),
            "business" => settings.business.clone(),
            _ => return Err(denied("Expected personal or business")),
        };
        let user = self.auth_cached().and_then(|a| a.get_chatgpt_user_id())
            .filter(|u| !u.is_empty()).ok_or_else(|| denied("Missing managed chat owner"))?;
        let pin = Pin { workspace: workspace.to_owned(), account, user };
        self.check_chat_owner(&pin)?;
        if requested.is_none() && saved.as_ref().is_some_and(|old| old != &pin) {
            return Err(denied("Saved chat workspace no longer matches this login"));
        }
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
        let assignment = (!ephemeral).then_some(path);
        manager.chat_scope = Some(ChatScope {
            root: Arc::downgrade(self),
            pin: RwLock::new(pin.clone()),
            assignment: assignment.clone(),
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
        pin.save(assignment.as_deref())?;
        Ok(Some(manager))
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
        let target = root.for_chat_workspace(thread, None, Some(requested), true).await?
            .ok_or_else(|| denied("Per-chat workspaces are disabled"))?;
        let _guard = self.refresh_lock.acquire().await.map_err(|_| denied("Chat refresh unavailable"))?;
        let next = target.chat_scope.as_ref().unwrap().pin()?;
        let auth = target.auth_cached().ok_or_else(|| denied("Chat workspace unavailable"))?;
        next.validate(&auth)?;
        root.check_chat_owner(&next)?;
        if scope.pin()? == next && Self::auths_equal_for_refresh(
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
