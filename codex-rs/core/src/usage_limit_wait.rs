//! Wait inside the original request loop; never manufacture a new user turn.

use crate::session::session::Session;
use crate::session::turn_context::TurnContext;
use crate::thread_manager::ThreadManager;
use chrono::DateTime;
use chrono::Utc;
use codex_features::Feature;
use codex_protocol::ThreadId;
use codex_protocol::error::CodexErr;
use codex_protocol::error::CodexErrorDetails;
use codex_protocol::protocol::EventMsg;
use codex_protocol::protocol::RateLimitSnapshot;
use codex_protocol::protocol::USAGE_LIMIT_RETRY_NOTICE;
use codex_protocol::protocol::USAGE_LIMIT_WAIT_HINT;
use codex_protocol::protocol::WarningEvent;
use std::time::Duration;
use tokio::sync::Notify;

const POLL_INTERVAL: Duration = Duration::from_secs(30);
const POLL_TIMEOUT: Duration = Duration::from_secs(10);

struct UsageLimitWait {
    turn_id: String,
    retry: Notify,
    warning: String,
}

// Dropping the request future on interruption also removes its retry handle.
struct WaitGuard<'a>(&'a codex_extension_api::ExtensionData);

impl Drop for WaitGuard<'_> {
    fn drop(&mut self) {
        self.0.remove::<UsageLimitWait>();
    }
}

pub(crate) fn should_wait(err: &CodexErr, turn: &TurnContext) -> bool {
    turn.config.features.enabled(Feature::AutoResumeUsageLimits)
        && matches!(err.details(), CodexErrorDetails::UsageLimitReached(e) if e.resets_at.is_some())
}

pub(crate) fn retry_now(sess: &Session, turn_id: &str) -> bool {
    if let Some(wait) = sess.services.thread_extension_data.get::<UsageLimitWait>()
        && wait.turn_id == turn_id
    {
        wait.retry.notify_one();
        return true;
    }
    false
}

impl crate::codex_thread::CodexThread {
    /// A newly attached client missed the original warning. Only replay a live wait
    /// belonging to the same turn as the listener's resume snapshot.
    pub fn usage_limit_warning(&self, turn_id: &str) -> Option<String> {
        let wait = self
            .session
            .services
            .thread_extension_data
            .get::<UsageLimitWait>()?;
        (wait.turn_id == turn_id).then(|| wait.warning.clone())
    }
}

impl ThreadManager {
    /// Retry existing quota waits in the named turn's loaded agent subtree.
    /// Idle, unloaded, and unrelated agents receive no input and are not started.
    pub async fn retry_usage_limit_tree(
        &self,
        thread_id: ThreadId,
        turn_id: &str,
    ) -> Result<bool, CodexErr> {
        let root = self.get_thread(thread_id).await?;
        let mut threads = Vec::new();
        for id in self.list_agent_subtree_thread_ids(thread_id).await? {
            if let Ok(thread) = self.get_thread(id).await {
                threads.push(thread);
            }
        }

        // Resolve membership before taking this lock, then notify without awaiting.
        // A stale request must never wake the children of a newer parent turn.
        let active = root.session.active_turn.lock().await;
        let Some(task) = active.as_ref().and_then(|active| active.task.as_ref()) else {
            return Ok(false);
        };
        if task.turn_context.sub_id != turn_id || task.cancellation_token.is_cancelled() {
            return Ok(false);
        }

        let mut retried = false;
        for thread in threads {
            if let Some(wait) = thread
                .session
                .services
                .thread_extension_data
                .get::<UsageLimitWait>()
            {
                retried |= retry_now(&thread.session, &wait.turn_id);
            }
        }
        Ok(retried)
    }
}

/// Sparse, unknown, exhausted, or unrelated quota buckets cannot prove recovery.
fn has_capacity(
    snapshot: &RateLimitSnapshot,
    limit_id: &str,
    ordinary_allowed: Option<bool>,
) -> bool {
    snapshot.limit_id.as_deref().unwrap_or("codex") == limit_id
        && snapshot.rate_limit_reached_type.is_none()
        && snapshot.spend_control_reached != Some(true)
        && if limit_id == "codex" {
            ordinary_allowed == Some(true)
        } else {
            (snapshot.primary.is_some() || snapshot.secondary.is_some())
                && [&snapshot.primary, &snapshot.secondary]
                    .into_iter()
                    .flatten()
                    .all(|window| window.used_percent.is_finite() && window.used_percent < 100.0)
        }
}

fn recovery_snapshot<'a>(
    snapshots: &'a [RateLimitSnapshot],
    limit_id: &str,
    ordinary_allowed: Option<bool>,
) -> Option<&'a RateLimitSnapshot> {
    if let Some(snapshot) = snapshots
        .iter()
        .find(|snapshot| snapshot.limit_id.as_deref().unwrap_or("codex") == limit_id)
    {
        return has_capacity(snapshot, limit_id, ordinary_allowed).then_some(snapshot);
    }

    // Some usage errors name "premium" without exposing an independent premium
    // bucket in /usage. Explicit ordinary permission warrants a paced request
    // retry in that case; an advertised premium bucket still decides for itself.
    if limit_id == "premium" {
        return snapshots
            .iter()
            .find(|snapshot| has_capacity(snapshot, "codex", ordinary_allowed));
    }
    None
}

async fn capacity_returned(sess: &Session, turn: &TurnContext, limit_id: &str) -> bool {
    let _permit = sess.services.auth_manager.workspace_request_permit().await;
    let Some((auth, factory)) = sess
        .services
        .auth_manager
        .auth_with_http_client_factory()
        .await
    else {
        return false;
    };
    if !auth.uses_codex_backend() {
        return false;
    }
    let runtime = if turn.config.features.enabled(Feature::RuntimeAgentInstances) {
        let Some(runtime) = sess.services.runtime_auth.get() else {
            tracing::debug!("runtime authentication is not initialized; retaining usage-limit reset timer");
            return false;
        };
        Some((runtime.clone(), turn.config.runtime_auth_mode))
    } else {
        None
    };
    let client = match codex_backend_client::Client::from_auth_with_runtime(
        turn.config.chatgpt_base_url.clone(),
        &auth,
        factory,
        runtime.as_ref(),
        /*headers*/ &Default::default(),
    )
    .await
    {
        Ok(client) => client,
        Err(error) => {
            tracing::debug!(%error, "usage-limit recovery client setup failed; retaining reset timer");
            return false;
        }
    };
    match client.get_rate_limits_with_reset_credits().await {
        Ok(response) => {
            if let Some(snapshot) = recovery_snapshot(
                &response.rate_limits,
                limit_id,
                response.ordinary_usage_allowed,
            ) {
                sess.update_rate_limits(turn, snapshot.clone()).await;
                return true;
            }
            false
        }
        Err(error) => {
            tracing::debug!(%error, "usage-limit recovery check failed; retaining reset timer");
            false
        }
    }
}

pub(crate) async fn wait(
    previous_reset: &mut Option<DateTime<Utc>>,
    request_epoch: Option<u64>,
    err: CodexErr,
    sess: &Session,
    turn: &TurnContext,
) -> Result<(), CodexErr> {
    let CodexErrorDetails::UsageLimitReached(error) = err.details() else {
        return Err(err);
    };
    let Some(reset_at) = error.resets_at else {
        return Err(err);
    };
    let limit_id = error
        .rate_limits
        .as_ref()
        .and_then(|snapshot| snapshot.limit_id.as_deref())
        .unwrap_or("codex");
    let now = Utc::now();
    // A server that keeps returning an expired deadline must not cause a hot loop.
    let delay = if *previous_reset == Some(reset_at) && reset_at <= now {
        POLL_INTERVAL
    } else {
        reset_at
            .signed_duration_since(now)
            .to_std()
            .unwrap_or_default()
            .saturating_add(Duration::from_secs(1))
    };
    *previous_reset = Some(reset_at);
    let deadline = tokio::time::Instant::now() + delay;
    let store = &sess.services.thread_extension_data;
    store.insert(UsageLimitWait {
        turn_id: turn.sub_id.clone(),
        retry: Notify::new(),
        warning: format!("{err}\n{USAGE_LIMIT_WAIT_HINT}"),
    });
    let guard = WaitGuard(store);
    let wait = store
        .get::<UsageLimitWait>()
        .expect("registered usage-limit wait");
    sess.send_event(
        turn,
        EventMsg::Warning(WarningEvent {
            message: wait.warning.clone(),
        }),
    )
    .await;
    let poll = async {
        loop {
            tokio::time::sleep(POLL_INTERVAL).await;
            if tokio::time::timeout(POLL_TIMEOUT, capacity_returned(sess, turn, limit_id))
                .await
                .unwrap_or(false)
            {
                break;
            }
        }
    };
    tokio::select! {
        _ = tokio::time::sleep_until(deadline) => {},
        _ = wait.retry.notified() => {},
        // Compare against the request, not the start of this wait. A late 429 from the
        // previous workspace can arrive after the switch already committed.
        _ = sess.services.auth_manager.wait_for_workspace_switch(request_epoch.unwrap_or_default()),
            if request_epoch.is_some() => {},
        _ = poll => {},
    }
    drop(guard);
    sess.send_event(
        turn,
        EventMsg::Warning(WarningEvent {
            message: USAGE_LIMIT_RETRY_NOTICE.to_string(),
        }),
    )
    .await;
    Ok(())
}

#[cfg(test)]
#[path = "usage_limit_wait_tests.rs"]
mod tests;
