use std::time::{Duration, Instant};

pub(super) const LIFETIME: Duration = Duration::from_secs(8);
const PAUSE_AFTER: u8 = 2;

#[derive(Default)]
pub(super) struct PrewarmPolicy {
    last_finished: Option<Instant>,
    expired_gaps: u8,
}

impl PrewarmPolicy {
    /// Count only time between steps. A slow action can still be part of a burst.
    pub(super) fn after_success(&mut self, started: Instant, finished: Instant) -> bool {
        let expired = self
            .last_finished
            .replace(finished)
            .is_some_and(|last| started.saturating_duration_since(last) >= LIFETIME);
        self.expired_gaps = if expired {
            (self.expired_gaps + 1).min(PAUSE_AFTER)
        } else {
            0
        };
        self.expired_gaps < PAUSE_AFTER
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ZERO: Duration = Duration::ZERO;

    fn timeline() -> impl FnMut(Duration, Duration) -> bool {
        let mut policy = PrewarmPolicy::default();
        let mut now = Instant::now();
        move |idle, work| {
            let started = now + idle;
            now = started + work;
            policy.after_success(started, now)
        }
    }

    #[test]
    fn only_consecutive_gaps_at_or_beyond_expiry_pause_prewarming() {
        let mut step = timeline();
        assert!(step(ZERO, ZERO));
        assert!(step(LIFETIME, ZERO));
        assert!(step(LIFETIME - Duration::from_nanos(1), ZERO));
        assert!(step(LIFETIME, ZERO));
        assert!(!step(LIFETIME, ZERO));
    }

    #[test]
    fn long_actions_do_not_count_as_idle_time() {
        let mut step = timeline();
        let slow = LIFETIME * 5;
        assert!(step(ZERO, slow));
        assert!(step(LIFETIME, slow));
        assert!(step(ZERO, slow));
        assert!(step(LIFETIME, slow));
    }

    #[test]
    fn sustained_idle_stays_paused_until_the_first_short_gap() {
        let mut step = timeline();
        assert!(step(ZERO, ZERO));
        assert!(step(LIFETIME * 2, ZERO));
        for _ in 0..300 {
            assert!(!step(LIFETIME * 2, ZERO));
        }
        assert!(step(Duration::from_millis(1), ZERO));
        assert!(step(LIFETIME, ZERO));
        assert!(!step(LIFETIME, ZERO));
    }
}
