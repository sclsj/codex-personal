use super::*;
use pretty_assertions::assert_eq;

#[test]
fn quota_and_modal_pauses_do_not_resume_each_other() {
    for quota_finishes_first in [false, true] {
        let start = Instant::now();
        let mut timer = StatusTimer {
            last_resume_at: start,
            ..Default::default()
        };
        timer.set_usage_limit_waiting(true, start + Duration::from_secs(5));
        timer.set_usage_limit_waiting(true, start + Duration::from_secs(6));
        timer.pause_at(start + Duration::from_secs(7));
        if quota_finishes_first {
            timer.set_usage_limit_waiting(false, start + Duration::from_secs(10));
        } else {
            timer.resume_at(start + Duration::from_secs(10));
        }
        assert_eq!(
            timer.elapsed_at(start + Duration::from_secs(11)),
            Duration::from_secs(5)
        );
        if quota_finishes_first {
            timer.resume_at(start + Duration::from_secs(12));
        } else {
            timer.set_usage_limit_waiting(false, start + Duration::from_secs(12));
        }
        assert_eq!(
            timer.elapsed_at(start + Duration::from_secs(15)),
            Duration::from_secs(8)
        );
    }
}

#[test]
fn quota_wait_is_excluded_from_the_compaction_clock() {
    let start = Instant::now();
    let mut timer = StatusTimer {
        display_started_at: Some(start),
        last_resume_at: start,
        ..Default::default()
    };
    timer.set_usage_limit_waiting(true, start + Duration::from_secs(5));
    timer.set_usage_limit_waiting(false, start + Duration::from_secs(65));
    assert_eq!(
        timer.display_started_at,
        Some(start + Duration::from_secs(60))
    );
    assert_eq!(
        timer.elapsed_at(start + Duration::from_secs(70)),
        Duration::from_secs(10)
    );
}

#[test]
fn pauses_and_resumes_without_counting_wait_time() {
    let baseline = Instant::now();
    let mut timer = StatusTimer {
        last_resume_at: baseline,
        ..StatusTimer::default()
    };
    timer.pause_at(baseline + Duration::from_secs(5));
    timer.pause_at(baseline + Duration::from_secs(8));
    assert_eq!(
        timer.elapsed_at(baseline + Duration::from_secs(10)),
        Duration::from_secs(5)
    );
    timer.resume_at(baseline + Duration::from_secs(10));
    timer.resume_at(baseline + Duration::from_secs(12));
    assert_eq!(
        timer.elapsed_at(baseline + Duration::from_secs(13)),
        Duration::from_secs(8)
    );
    timer.reset(Duration::from_secs(24));
    assert_eq!(
        timer.elapsed_at(timer.last_resume_at),
        Duration::from_secs(24)
    );
    timer.pause_at(timer.last_resume_at);
    timer.reset(Duration::ZERO);
    assert_eq!(
        timer.elapsed_at(timer.last_resume_at + Duration::from_secs(/*secs*/ 120)),
        Duration::ZERO
    );
}
