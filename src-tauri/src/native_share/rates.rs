//! Pure rate rules for the native sender: what the shared encoder is told, and what a viewer on a
//! relayed route may be sent.

/// The rate the (single, shared) encoder must produce.
///
/// Every viewer has its own congestion controller and asks for the rate its path can carry. One
/// encoder serves them all, so the slowest viewer sets the pace; anything faster would be sent to
/// a viewer that cannot take it and fill its queue. Viewers that have not asked yet (`0`) do not
/// count. `None` when nobody has asked.
pub fn combine_targets(targets: &[u64], min: u64, max: u64) -> Option<u64> {
    targets
        .iter()
        .copied()
        .filter(|target| *target > 0)
        .min()
        .map(|target| target.clamp(min, max.max(min)))
}

/// The most one viewer's estimator may reach. A viewer reached through a TURN relay is held to the
/// server's relay cap (relayed traffic is billed and often rate limited); everyone else gets `max`.
pub fn viewer_cap(max: u64, relay_cap: Option<u64>, relay: bool, min: u64) -> u64 {
    match (relay, relay_cap) {
        (true, Some(cap)) => cap.clamp(min, max.max(min)),
        _ => max,
    }
}

/// How much unused link time a picture may spend at once, seconds. Bursts make the receiver buffer
/// more, so a bigger one is not better: 0.25 delayed the picture it was meant to improve.
const SAVED_SECONDS: f64 = 0.1;
/// While the savings are below half, frames get a little less than their share to rebuild them,
/// which also empties whatever queued up on the way.
const REBUILD_SHARE: f64 = 0.85;
/// The most the encoder is ever configured to, bits per second.
const MAX_ENCODER_BITRATE: f64 = 50_000_000.0;

/// Spreads the link over the pictures that really exist.
///
/// An encoder opened at 60 fps gives every frame a 60th of its bitrate. That suits a game, but a
/// document stands still and then changes all at once: that one picture would get the same small
/// slice, and stay blurred for seconds while the link sits idle. So the link time nobody used is
/// saved (up to a tenth of a second) and the first picture after a pause may spend it. Continuous
/// motion saves nothing and is paced exactly as the link allows.
pub struct Budget {
    saved_bits: f64,
}

impl Budget {
    /// Starts full: nothing has been sent yet.
    pub fn new(link: u32) -> Self {
        Self {
            saved_bits: f64::from(link) * SAVED_SECONDS,
        }
    }

    pub fn elapsed(&mut self, link: u32, seconds: f64) {
        let most = f64::from(link) * SAVED_SECONDS;
        self.saved_bits = (self.saved_bits + f64::from(link) * seconds).min(most);
    }

    pub fn spent(&mut self, bytes: usize) {
        self.saved_bits -= bytes as f64 * 8.0;
    }

    /// The bitrate to configure for the next frame. The encoder divides it by `fps`.
    pub fn bitrate(&self, link: u32, fps: u32, after_pause: bool) -> u32 {
        let link = f64::from(link);
        let bitrate = if after_pause {
            (self.saved_bits * f64::from(fps)).clamp(link, MAX_ENCODER_BITRATE.max(link))
        } else if self.saved_bits < link * SAVED_SECONDS / 2.0 {
            link * REBUILD_SHARE
        } else {
            link
        };
        bitrate as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: u64 = 500_000;
    const MAX: u64 = 10_000_000;

    #[test]
    fn the_slowest_viewer_sets_the_pace() {
        assert_eq!(
            combine_targets(&[8_000_000, 3_000_000, 6_000_000], MIN, MAX),
            Some(3_000_000)
        );
    }

    #[test]
    fn viewers_that_have_not_asked_yet_do_not_count() {
        assert_eq!(
            combine_targets(&[0, 4_000_000, 0], MIN, MAX),
            Some(4_000_000)
        );
        assert_eq!(combine_targets(&[0, 0], MIN, MAX), None);
        assert_eq!(combine_targets(&[], MIN, MAX), None);
    }

    #[test]
    fn the_result_stays_within_the_encoder_range() {
        assert_eq!(combine_targets(&[100_000], MIN, MAX), Some(MIN));
        assert_eq!(combine_targets(&[50_000_000], MIN, MAX), Some(MAX));
    }

    #[test]
    fn the_first_picture_after_a_pause_gets_the_link_time_nobody_used() {
        let link = 2_000_000;
        let mut budget = Budget::new(link);
        budget.spent(1_000_000); // far in debt
        budget.elapsed(link, 60.0); // a long pause
        let frame_bits = budget.bitrate(link, 60, true) / 60;
        // A tenth of a second of the link, not a 60th.
        assert!((195_000..=200_000).contains(&frame_bits), "{frame_bits}");
    }

    #[test]
    fn continuous_motion_stays_at_the_link() {
        let link = 6_000_000;
        let mut budget = Budget::new(link);
        for _ in 0..600 {
            budget.elapsed(link, 1.0 / 60.0);
            let bitrate = budget.bitrate(link, 60, false);
            assert!(bitrate <= link);
            budget.spent((bitrate / 60 / 8) as usize);
        }
        assert_eq!(budget.bitrate(link, 60, false), link);
    }

    #[test]
    fn what_a_picture_overspent_is_paid_back() {
        let link = 2_000_000;
        let mut budget = Budget::new(link);
        budget.spent(25_000); // everything saved
        assert_eq!(budget.bitrate(link, 60, false), 1_700_000);
        // With nothing saved, a pause flag alone grants nothing above the link.
        assert_eq!(budget.bitrate(link, 60, true), link);
        budget.elapsed(link, 0.08);
        assert_eq!(budget.bitrate(link, 60, false), link);
    }

    #[test]
    fn a_fast_link_does_not_ask_the_encoder_for_the_impossible() {
        let budget = Budget::new(24_000_000);
        assert_eq!(budget.bitrate(24_000_000, 60, true), 50_000_000);
    }

    #[test]
    fn relayed_viewers_are_held_to_the_relay_cap() {
        assert_eq!(viewer_cap(MAX, Some(4_000_000), true, MIN), 4_000_000);
        // Direct routes ignore it.
        assert_eq!(viewer_cap(MAX, Some(4_000_000), false, MIN), MAX);
        // No cap configured: nothing changes on a relay.
        assert_eq!(viewer_cap(MAX, None, true, MIN), MAX);
    }

    #[test]
    fn a_relay_cap_never_goes_below_the_floor_or_above_the_share_maximum() {
        assert_eq!(viewer_cap(MAX, Some(100_000), true, MIN), MIN);
        assert_eq!(viewer_cap(2_000_000, Some(9_000_000), true, MIN), 2_000_000);
    }
}
