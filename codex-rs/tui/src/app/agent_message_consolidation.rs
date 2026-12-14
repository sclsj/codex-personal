//! Transcript consolidation for finalized streaming agent messages.
//!
//! During streaming, the chat widget emits transient `AgentMessageCell`s so it
//! can animate stable lines into scrollback while keeping the active mutable
//! tail in the bottom pane. Once the answer finishes, the app replaces that
//! trailing run with a single source-backed `AgentMarkdownCell`. This makes the
//! transcript the canonical owner of the raw markdown source used for future
//! resize re-renders. The retained view preserves its displayed revision before that
//! replacement, then repaints without replaying terminal scrollback.

use std::ops::Range;
use std::sync::Arc;

use color_eyre::eyre::Result;

use super::App;
use super::resize_reflow::trailing_run_start;
use crate::app_event::ConsolidationScrollbackReflow;
use crate::history_cell;
use crate::history_cell::HistoryCell;
use crate::pager_overlay::Overlay;
use crate::terminal_hyperlinks::HyperlinkLine;
use crate::tui;

impl App {
    pub(super) fn handle_consolidate_agent_message(
        &mut self,
        tui: &mut tui::Tui,
        source: history_cell::AgentMarkdownCell,
        scrollback_reflow: ConsolidationScrollbackReflow,
        deferred_history_cell: Option<Box<dyn HistoryCell>>,
    ) -> Result<()> {
        // Verify the printed prefix before queuing the last delta. A long final
        // delta could otherwise scroll a still-correctable mistake off screen.
        let corrected = scrollback_reflow == ConsolidationScrollbackReflow::Required
            && self.correct_native_stream_prefix(tui, &source)?;
        let deferred_history_cell = if corrected {
            None
        } else {
            deferred_history_cell
        };
        // Some finalize paths must preserve a last provisional stream cell long
        // enough for queue ordering, then fold it into the canonical
        // source-backed cell during consolidation.
        if let Some(cell) = deferred_history_cell {
            let cell: Arc<dyn HistoryCell> = cell.into();
            if let Some(Overlay::Transcript(t)) = &mut self.overlay {
                t.insert_cell(cell.clone());
            }
            if !tui.is_owned_screen() {
                self.native_history.defer(&cell);
            }
            self.transcript_cells.push(cell);
        }

        // Walk backward to find the contiguous run of streaming AgentMessageCells that
        // belong to the just-finalized stream.
        let end = self.transcript_cells.len();
        tracing::debug!(
            "ConsolidateAgentMessage: transcript_cells.len()={end}, source_len={}",
            source.copy_source().map_or(/*default*/ 0, str::len)
        );
        let start = trailing_run_start::<history_cell::AgentMessageCell>(&self.transcript_cells);
        let reflow = if corrected {
            ConsolidationScrollbackReflow::IfResizeReflowRan
        } else {
            scrollback_reflow
        };
        self.replace_agent_message(tui, start..end, source, reflow)
    }

    /// Replace only the divergent suffix of a partially printed assistant reply.
    /// Unprinted fragments still belong to the journal and must not be counted
    /// as terminal rows. A fully deferred message consolidates normally.
    fn correct_native_stream_prefix(
        &mut self,
        tui: &mut tui::Tui,
        source: &history_cell::AgentMarkdownCell,
    ) -> Result<bool> {
        if tui.is_owned_screen()
            || self.initial_history_replay_buffer.is_some()
            || self.native_history.source_replay_pending
            || crate::native_scrollback::reflow_mode()
                == crate::native_scrollback::ReflowMode::Replay
        {
            return Ok(false);
        }
        let start = trailing_run_start::<history_cell::AgentMessageCell>(&self.transcript_cells);
        let size = tui.terminal.size()?;
        let width = self.chat_widget.history_wrap_width(size.width);
        let mode = self.chat_widget.history_render_mode();
        let printed: Vec<_> = self.transcript_cells[start..]
            .iter()
            .take_while(|cell| !self.native_history.contains(cell))
            .flat_map(|cell| cell.display_hyperlink_lines_for_mode(width, mode))
            .collect();
        if printed.is_empty() {
            return Ok(false);
        }
        let mut completed = source.display_hyperlink_lines_for_mode(width, mode);
        let shared = printed
            .iter()
            .zip(&completed)
            .take_while(|(before, after)| before == after)
            .count();
        if shared == printed.len() {
            return Ok(false);
        }

        let wrap = self.history_line_wrap_policy();
        let (_, changed_rows) = crate::insert_history::wrap_history_hyperlink_lines(
            &printed[shared..],
            usize::from(size.width.max(1)),
            wrap,
        );
        let can_rewind = self.overlay.is_none()
            && !tui.is_alt_screen_active()
            && size == tui.terminal.last_known_screen_size;
        if can_rewind {
            tui.flush_history_before_visible_reflow()?;
        }
        if can_rewind
            && tui
                .terminal
                .retract_visible_history_rows(changed_rows, size)?
        {
            completed.drain(..shared);
        } else {
            // Off-screen scrollback belongs to the terminal. Explicitly supersede
            // the old text instead of silently skipping the corrected opening.
            completed.insert(
                0,
                HyperlinkLine::new(ratatui::text::Line::from(
                    "Correction to the preceding response",
                )),
            );
        }
        self.native_history.retain(&self.transcript_cells[..start]);
        self.last_rendered_history_tail = None;
        if self.overlay.is_some() {
            self.deferred_history_lines.extend(completed);
        } else {
            tui.insert_history_hyperlink_lines_with_wrap_policy(completed, wrap);
        }
        Ok(true)
    }

    pub(super) fn replace_agent_message(
        &mut self,
        tui: &mut tui::Tui,
        range: Range<usize>,
        source: history_cell::AgentMarkdownCell,
        scrollback_reflow: ConsolidationScrollbackReflow,
    ) -> Result<()> {
        let Range { start, end } = range;
        if start < end {
            tracing::debug!(
                "ConsolidateAgentMessage: replacing cells [{start}..{end}] with AgentMarkdownCell"
            );
            let consolidated: Arc<dyn HistoryCell> = Arc::new(source);
            self.native_history
                .consolidate(&self.transcript_cells[start..end], &consolidated);
            if tui.is_owned_screen() {
                self.transcript_view.replace_group(
                    &self.transcript_cells,
                    start..end,
                    &consolidated,
                );
            } else {
                self.transcript_view.replace_range(
                    &self.transcript_cells,
                    start..end,
                    &consolidated,
                );
            }
            self.transcript_cells
                .splice(start..end, std::iter::once(consolidated.clone()));

            if let Some(Overlay::Transcript(t)) = &mut self.overlay {
                t.regroup_cells(start..end, consolidated.clone());
                tui.frame_requester().schedule_frame();
            }

            self.finish_agent_message_consolidation(tui, scrollback_reflow)?;
        } else {
            tracing::debug!(
                "ConsolidateAgentMessage: no cells to consolidate(start={start}, end={end})",
            );
            self.maybe_finish_stream_reflow(tui)?;
        }

        Ok(())
    }

    fn finish_agent_message_consolidation(
        &mut self,
        tui: &mut tui::Tui,
        scrollback_reflow: ConsolidationScrollbackReflow,
    ) -> Result<()> {
        if tui.is_owned_screen() {
            self.transcript_reflow.clear_pending_reflow();
            self.transcript_reflow.clear_stream_flags();
            tui.frame_requester().schedule_frame();
            return Ok(());
        }
        match scrollback_reflow {
            ConsolidationScrollbackReflow::IfResizeReflowRan => {
                self.maybe_finish_stream_reflow(tui)?;
            }
            ConsolidationScrollbackReflow::Required => {
                self.finish_required_stream_reflow(tui)?;
            }
        }

        Ok(())
    }
}
