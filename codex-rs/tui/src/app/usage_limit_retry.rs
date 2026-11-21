//! Let the main conversation retry children even while its own turn awaits their work.

use super::*;

impl App {
    pub(super) fn primary_agent_wait_header(&self) -> Option<&'static str> {
        let primary = self.primary_thread_id?;
        if self.current_displayed_thread_id() != Some(primary) {
            return None;
        }
        let store = self.thread_event_channels.get(&primary)?.store.try_lock().ok()?;
        if store.agent_waits.is_empty() {
            return None;
        }
        let paused = self.thread_event_channels.iter().any(|(id, channel)| {
            let Some(agent) = self.agent_navigation.get(id) else { return false };
            if *id == primary || agent.is_closed || !channel.store.try_lock().is_ok_and(|child| child.usage_limit_waiting) {
                return false;
            }
            store.agent_waits.values().any(|targets| {
                if targets.is_empty() {
                    agent.agent_path.is_some() || self.agent_navigation.is_parent_owned(*id)
                } else {
                    targets.contains(&id.to_string())
                }
            })
        });
        Some(if paused { "Agent paused — waiting for usage reset" } else { "Waiting for agents" })
    }

    pub(super) fn restore_usage_limit_wait_state(&mut self) {
        let Some(thread_id) = self.current_displayed_thread_id() else {
            return;
        };
        let waiting = self
            .thread_event_channels
            .get(&thread_id)
            .and_then(|channel| channel.store.try_lock().ok())
            .map(|store| store.usage_limit_waiting);
        if let Some(waiting) = waiting {
            self.chat_widget.set_usage_limit_waiting(waiting);
        }
    }

    pub(super) async fn retry_waiting_subagents_on_key(&mut self, key_event: KeyEvent) -> bool {
        let Some(primary) = self.primary_thread_id else {
            return false;
        };
        if self.overlay.is_some()
            || self.current_displayed_thread_id() != Some(primary)
            || !self.chat_widget.is_agent_turn_running()
            || !self.chat_widget.usage_limit_retry_key_available(key_event)
        {
            return false;
        }
        for (thread_id, _) in self.agent_navigation.ordered_threads() {
            if thread_id == primary {
                continue;
            }
            if let Some(channel) = self.thread_event_channels.get(&thread_id)
                && channel.store.lock().await.usage_limit_waiting
            {
                self.chat_widget.submit_op(AppCommand::RetryUsageLimit);
                return true;
            }
        }
        false
    }
}
