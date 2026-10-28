use super::*;
use pretty_assertions::assert_eq;

#[test]
fn quota_wait_has_a_static_banner_and_frozen_working_clock() {
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let mut row = StatusIndicatorWidget::new(
        AppEventSender::new(tx),
        FrameRequester::test_dummy(),
        /*animations_enabled*/ true,
        Default::default(),
    );
    row.update_header("Reading files".to_string());
    let mut timer = StatusTimer::default();
    timer.reset(Duration::from_secs(42));
    let paused_at = timer.last_resume_at;
    timer.set_usage_limit_waiting(true, paused_at);
    timer.display_started_at = Some(paused_at - Duration::from_secs(10));
    let status = StatusIndicator {
        row: &row,
        timer: &timer,
    };
    let lines = status.lines(/*width*/ 80);
    let rendered = lines
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    insta::assert_snapshot!(rendered, @r"
    Paused — waiting for usage reset (42s • esc to interrupt)
      Resumes automatically · c retry · → subagents
    ");
    assert_eq!(
        timer.elapsed_at(paused_at + Duration::from_secs(3600)),
        Duration::from_secs(42)
    );
    assert_eq!(lines[0].spans[0].style, "".yellow().bold().style);
    for width in [0, 1, 24, 40] {
        assert!(
            status
                .lines(width)
                .iter()
                .all(|line| line.width() <= usize::from(width))
        );
    }
    timer.set_usage_limit_waiting(false, paused_at + Duration::from_secs(3600));
    let status = StatusIndicator {
        row: &row,
        timer: &timer,
    };
    assert!(
        status.lines(/*width*/ 80)[0]
            .to_string()
            .contains("Reading files")
    );
}
