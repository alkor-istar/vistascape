//! Cooperative progress and cancellation for the long kernel operations.
//!
//! Generation and the terrain tools are plain loops, so they report progress at
//! row granularity and check for cancellation in the same place. The worker
//! installs a sink that forwards the fraction to the main thread (throttled)
//! and answers `false` once the user cancels; native tests pass `()`.

/// Error string every cancelled operation returns.
pub const CANCELLED: &str = "cancelled";

/// Receives progress in `0..=1`; returning `false` aborts the operation.
pub trait ProgressSink {
    fn report(&mut self, fraction: f32) -> bool;
}

/// The no-op sink: never cancels, never reports.
impl ProgressSink for () {
    fn report(&mut self, _fraction: f32) -> bool {
        true
    }
}

/// Progress accounting for one operation: a fixed number of work units, one
/// `tick` per unit (a row of the current pass).
pub struct Progress<'a> {
    sink: &'a mut dyn ProgressSink,
    total: u32,
    done: u32,
}

impl<'a> Progress<'a> {
    pub fn new(sink: &'a mut dyn ProgressSink, total: u32) -> Self {
        Self {
            sink,
            total: total.max(1),
            done: 0,
        }
    }

    /// One work unit. Returns `Err(CANCELLED)` when the sink asks to stop.
    pub fn tick(&mut self) -> Result<(), String> {
        self.done += 1;
        let fraction = (self.done as f32 / self.total as f32).min(1.0);
        if self.sink.report(fraction) {
            Ok(())
        } else {
            Err(CANCELLED.to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Recorder {
        seen: Vec<f32>,
        cancel_at: Option<f32>,
    }

    impl ProgressSink for Recorder {
        fn report(&mut self, fraction: f32) -> bool {
            self.seen.push(fraction);
            self.cancel_at.is_none_or(|limit| fraction < limit)
        }
    }

    #[test]
    fn reports_a_monotone_fraction_ending_at_one() {
        let mut recorder = Recorder {
            seen: Vec::new(),
            cancel_at: None,
        };
        let mut progress = Progress::new(&mut recorder, 4);
        for _ in 0..4 {
            progress.tick().expect("not cancelled");
        }
        assert_eq!(recorder.seen, vec![0.25, 0.5, 0.75, 1.0]);
    }

    #[test]
    fn a_false_report_cancels() {
        let mut recorder = Recorder {
            seen: Vec::new(),
            cancel_at: Some(0.6),
        };
        let mut progress = Progress::new(&mut recorder, 2);
        assert!(progress.tick().is_ok());
        assert_eq!(progress.tick(), Err(CANCELLED.to_string()));
    }

    #[test]
    fn the_fraction_never_exceeds_one() {
        let mut recorder = Recorder {
            seen: Vec::new(),
            cancel_at: None,
        };
        let mut progress = Progress::new(&mut recorder, 1);
        for _ in 0..3 {
            progress.tick().expect("not cancelled");
        }
        assert_eq!(recorder.seen, vec![1.0, 1.0, 1.0]);
    }
}
