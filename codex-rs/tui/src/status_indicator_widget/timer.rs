//! Pause-aware status time owned independently of the optional status row.
//! A phase can override the displayed clock without changing turn accounting.
//! Quota waits pause both clocks independently of modal approval pauses.

use std::time::Duration;
use std::time::Instant;

#[derive(Debug)]
pub(crate) struct StatusTimer {
    /// Optional wall-clock origin for the displayed phase, without resetting turn accounting.
    pub(crate) display_started_at: Option<Instant>,
    pub(super) elapsed_running: Duration,
    pub(super) last_resume_at: Instant,
    pub(super) is_paused: bool,
    pub(super) usage_limit_paused_at: Option<Instant>,
}

impl Default for StatusTimer {
    fn default() -> Self {
        Self {
            display_started_at: None,
            elapsed_running: Duration::ZERO,
            last_resume_at: Instant::now(),
            is_paused: false,
            usage_limit_paused_at: None,
        }
    }
}

impl StatusTimer {
    pub(crate) fn reset(&mut self, elapsed: Duration) {
        self.elapsed_running = elapsed;
        self.last_resume_at = Instant::now();
        // A turn can start while an MCP elicitation or approval is still open.
        // Reset elapsed time without changing the existing pause reasons.
    }

    pub(crate) fn pause_at(&mut self, now: Instant) {
        if !self.is_paused && self.usage_limit_paused_at.is_none() {
            self.elapsed_running += now.saturating_duration_since(self.last_resume_at);
        }
        self.is_paused = true;
    }

    pub(crate) fn resume_at(&mut self, now: Instant) {
        if self.is_paused {
            self.is_paused = false;
            if self.usage_limit_paused_at.is_none() {
                self.last_resume_at = now;
            }
        }
    }

    pub(crate) fn set_usage_limit_waiting(&mut self, waiting: bool, now: Instant) {
        if self.usage_limit_paused_at.is_some() == waiting {
            return;
        }
        if !self.is_paused {
            if waiting {
                self.elapsed_running += now.saturating_duration_since(self.last_resume_at);
            } else {
                self.last_resume_at = now;
            }
        }
        if waiting {
            self.usage_limit_paused_at = Some(now);
        } else if let Some(paused_at) = self.usage_limit_paused_at.take()
            && let Some(started_at) = self.display_started_at
        {
            // Compaction has its own displayed clock. Exclude the quota wait
            // from that phase too, including a phase that started while paused.
            self.display_started_at =
                Some(started_at + now.saturating_duration_since(paused_at.max(started_at)));
        }
    }

    pub(crate) fn usage_limit_waiting(&self) -> bool {
        self.usage_limit_paused_at.is_some()
    }

    pub(crate) fn elapsed_at(&self, now: Instant) -> Duration {
        self.elapsed_running
            + if self.is_paused || self.usage_limit_paused_at.is_some() {
                Duration::ZERO
            } else {
                now.saturating_duration_since(self.last_resume_at)
            }
    }
}

#[cfg(test)]
#[path = "timer_tests.rs"]
mod tests;
