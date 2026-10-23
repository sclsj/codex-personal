//! Native scrollback cannot be selectively erased by a portable terminal escape.
//! Repaint only our visible rows by default, leaving terminal-owned history intact.

/// ED0 at the origin is treated as a saved full-screen clear by tmux and some
/// terminals. Erase each owned row instead, without creating a scrollback copy.
pub(crate) fn clear_visible_rows<W: std::io::Write>(
    writer: &mut W,
    start: u16,
    end: u16,
) -> std::io::Result<()> {
    if start >= end {
        return Ok(());
    }
    crossterm::queue!(
        writer,
        crossterm::style::SetAttribute(crossterm::style::Attribute::Reset)
    )?;
    for row in start..end {
        crossterm::queue!(
            writer,
            crossterm::cursor::MoveTo(0, row),
            crossterm::terminal::Clear(crossterm::terminal::ClearType::CurrentLine)
        )?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum ReflowMode {
    #[default]
    Visible,
    Append,
    Replay,
}

impl ReflowMode {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "visible" => Some(Self::Visible),
            "append" => Some(Self::Append),
            "replay" => Some(Self::Replay),
            _ => None,
        }
    }
}

pub(crate) fn reflow_mode() -> ReflowMode {
    std::env::var("CODEX_SCROLLBACK_REFLOW")
        .ok()
        .as_deref()
        .and_then(ReflowMode::parse)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_are_explicit_and_unknown_values_are_not_destructive() {
        assert_eq!(ReflowMode::default(), ReflowMode::Visible);
        assert_eq!(ReflowMode::parse("visible"), Some(ReflowMode::Visible));
        assert_eq!(ReflowMode::parse("append"), Some(ReflowMode::Append));
        assert_eq!(ReflowMode::parse("replay"), Some(ReflowMode::Replay));
        assert_eq!(ReflowMode::parse("purge"), None);
    }

    #[test]
    fn native_erasing_uses_only_the_owned_rows_and_no_screen_clear() {
        let mut output = Vec::new();
        clear_visible_rows(&mut output, 2, 5).unwrap();
        let output = String::from_utf8(output).unwrap();
        assert_eq!(
            output,
            "\x1b[0m\x1b[3;1H\x1b[2K\x1b[4;1H\x1b[2K\x1b[5;1H\x1b[2K"
        );
        assert!(!output.contains('J'));
        assert!(!output.contains('\n'));
        assert!(!output.contains('\r'));
    }

    #[test]
    fn empty_or_unclaimed_row_ranges_do_not_emit_erases() {
        let mut output = Vec::new();
        clear_visible_rows(&mut output, 0, 0).unwrap();
        clear_visible_rows(&mut output, 5, 3).unwrap();
        assert!(output.is_empty());
    }
}
