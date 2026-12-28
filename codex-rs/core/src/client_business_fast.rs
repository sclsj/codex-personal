//! Temporary routing preference for managed Plus / Business workspace switching.
//! Never store a promotional tier in turn settings, thread history, or user config.

use super::ModelClient;
use chrono::DateTime;
use chrono::Datelike;
use chrono::Utc;
use codex_login::CodexAuth;
use codex_protocol::account::PlanType;
use codex_protocol::config_types::SERVICE_TIER_DEFAULT_REQUEST_VALUE;
use codex_protocol::config_types::ServiceTier;
use std::path::PathBuf;

impl ModelClient {
    pub(crate) fn with_business_fast_opt_out(mut self, path: Option<PathBuf>) -> Self {
        self.business_fast_opt_out = path;
        self
    }

    /// Use the credentials selected for this attempt, including a retry of an old turn.
    pub(super) async fn workspace_service_tier(
        &self,
        auth: Option<&CodexAuth>,
        configured: Option<String>,
    ) -> Option<String> {
        let (Some(path), Some(auth)) = (&self.business_fast_opt_out, auth) else {
            return configured;
        };
        if !promotion_active(Utc::now())
            || !self.uses_codex_backend(Some(auth))
            || (auth.managed_account_session_id().is_none()
                && !(auth.is_personal_access_token_auth()
                    && self.auth_manager().is_some_and(|manager| manager.has_chat_workspace())))
        {
            return configured;
        }
        let Some(plan) = auth.account_plan_type() else {
            return configured;
        };
        if !matches!(plan, PlanType::Business | PlanType::Team | PlanType::Plus)
            || !matches!(tokio::fs::try_exists(path).await, Ok(false))
        {
            return configured;
        }
        promotional_tier(plan, configured)
    }
}

// Shanghai stays at UTC+8. The cutoff is independent of the machine's time zone.
fn promotion_active(now: DateTime<Utc>) -> bool {
    let shanghai = now + chrono::Duration::hours(8);
    shanghai.year() == 2026 && shanghai.month() == 12
}

fn promotional_tier(plan: PlanType, configured: Option<String>) -> Option<String> {
    let fast = ServiceTier::Fast.request_value();
    if let Some(tier) = configured.as_deref()
        && tier != SERVICE_TIER_DEFAULT_REQUEST_VALUE
        && tier != fast
    {
        // An explicit Flex or other specialized service tier still takes precedence.
        return configured;
    }
    match plan {
        PlanType::Business | PlanType::Team => Some(fast.to_owned()),
        PlanType::Plus => None,
        _ => configured,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    #[test]
    fn cutoff_is_the_first_instant_of_january_in_shanghai() {
        for (timestamp, active) in [
            ("2026-11-30T15:59:59Z", false),
            ("2026-11-30T16:00:00Z", true),
            ("2026-12-31T15:59:59.999Z", true),
            ("2026-12-31T16:00:00Z", false),
            ("2027-12-15T00:00:00Z", false),
        ] {
            assert_eq!(promotion_active(timestamp.parse().unwrap()), active);
        }
    }

    #[test]
    fn only_managed_business_tiers_receive_priority() {
        for plan in [PlanType::Team, PlanType::Business] {
            assert_eq!(promotional_tier(plan, None).as_deref(), Some("priority"));
            assert_eq!(
                promotional_tier(plan, Some("default".into())).as_deref(),
                Some("priority")
            );
            assert_eq!(
                promotional_tier(plan, Some("flex".into())).as_deref(),
                Some("flex")
            );
        }
        assert_eq!(promotional_tier(PlanType::Plus, Some("priority".into())), None);
        for plan in [
            PlanType::Plus,
            PlanType::Unknown,
            PlanType::SelfServeBusinessUsageBased,
            PlanType::Enterprise,
            PlanType::Edu,
        ] {
            assert_eq!(promotional_tier(plan, None), None);
        }
    }
}
