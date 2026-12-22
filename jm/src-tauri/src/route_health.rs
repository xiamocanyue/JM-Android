//! In-memory samples belong to one network. A probe never counts as a user request.
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(30 * 60);
const UNKNOWN_MS: u64 = 1500;
const HALF_LIFE: f64 = 120.0;

struct Sample {
    updated: Instant,
    latency: Option<u64>,
    penalty: f64,
    failed: bool,
    slow: u8,
}

impl Sample {
    fn penalty_at(&self, now: Instant) -> f64 {
        self.penalty * (-now.duration_since(self.updated).as_secs_f64() / HALF_LIFE).exp2()
    }
    fn cost(&self, now: Instant) -> u64 {
        self.latency.unwrap_or(UNKNOWN_MS) + self.penalty_at(now).round() as u64
    }
}

#[derive(Default)]
struct History {
    epoch: u64,
    samples: HashMap<String, Sample>,
    last_probe: Option<Instant>,
    probe_after_switch: bool,
}

impl History {
    fn record(&mut self, base: &str, ms: u64, ok: bool, probe: bool, now: Instant) {
        self.samples
            .retain(|_, s| now.duration_since(s.updated) < TTL);
        let s = self.samples.entry(base.to_owned()).or_insert(Sample {
            updated: now,
            latency: None,
            penalty: 0.0,
            failed: false,
            slow: 0,
        });
        let weight = if probe { 8 } else { 4 };
        let penalty = if ok { 0.0 } else { 8000.0 };
        let previous = s.penalty_at(now);
        s.penalty = previous + (penalty - previous) / weight as f64;
        s.updated = now;
        if ok {
            let ms = ms.min(60000);
            s.latency = Some(
                s.latency
                    .map_or(ms, |old| (old * (weight - 1) + ms) / weight),
            );
        }
        if !probe {
            s.failed = !ok;
            s.slow = if ok && ms > 2000 {
                s.slow.saturating_add(1)
            } else {
                0
            };
        }
    }

    fn sort(&self, roots: &mut [String], now: Instant) {
        let Some(first) = roots.first() else { return };
        let sample = |base: &String| {
            self.samples
                .get(base)
                .filter(|s| now.duration_since(s.updated) < TTL)
        };
        let stable =
            sample(first).filter(|s| !s.failed && s.latency.is_some() && s.penalty_at(now) < 500.0);
        let cost = |base: &String| sample(base).map_or(UNKNOWN_MS, |s| s.cost(now));
        // The caller places the most recently successful root first.
        let keep = stable.is_some_and(|s| {
            let current = s.cost(now);
            let best = roots.iter().map(cost).min().unwrap_or(current);
            best + 100 > current || best * 10 > current * 7
        });
        roots[usize::from(keep)..].sort_by_key(cost);
    }

    fn should_probe(&mut self, base: &str, ok: bool, now: Instant) -> bool {
        let urgent = self.probe_after_switch && !ok;
        self.probe_after_switch = false;
        let slow = self.samples.get(base).is_some_and(|s| s.slow >= 3);
        if !urgent
            && (!slow
                || self
                    .last_probe
                    .is_some_and(|t| now.duration_since(t) < Duration::from_secs(180)))
        {
            return false;
        }
        self.last_probe = Some(now);
        true
    }
}

static ROUTES: LazyLock<Mutex<History>> = LazyLock::new(|| Mutex::new(History::default()));

pub fn record(epoch: u64, base: &str, started: Instant, ok: bool, probe: bool, main: bool) -> bool {
    let mut h = ROUTES.lock().unwrap();
    if h.epoch != epoch {
        return false;
    }
    let now = Instant::now();
    h.record(
        base,
        now.duration_since(started).as_millis() as u64,
        ok,
        probe,
        now,
    );
    !probe && main && h.should_probe(base, ok, now)
}

pub fn sort(roots: &mut [String]) {
    ROUTES.lock().unwrap().sort(roots, Instant::now());
}

pub fn reset(epoch: u64) {
    *ROUTES.lock().unwrap() = History {
        epoch,
        probe_after_switch: true,
        ..History::default()
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decays_failures_and_gives_probes_less_weight() {
        let mut h = History::default();
        let now = Instant::now();
        h.record("a", 100, true, false, now);
        h.record("a", 1, false, false, now);
        assert_eq!(h.samples["a"].cost(now), 2100);
        assert_eq!(h.samples["a"].cost(now + Duration::from_secs(120)), 1100);
        h.record("a", 100, true, true, now);
        assert!(h.samples["a"].cost(now) > UNKNOWN_MS);
        h.record("b", 1, false, true, now);
        assert_eq!(h.samples["b"].cost(now), UNKNOWN_MS + 1000);
    }

    #[test]
    fn stable_until_significant_improvement_or_failure() {
        let mut h = History::default();
        let now = Instant::now();
        let mut roots = ["a".to_owned(), "b".to_owned()];
        h.record("a", 1000, true, false, now);
        h.record("b", 750, true, false, now);
        h.sort(&mut roots, now);
        assert_eq!(roots[0], "a");
        h.record("b", 450, true, false, now);
        h.sort(&mut roots, now);
        assert_eq!(roots[0], "b");
        h.record("b", 10, false, false, now);
        h.sort(&mut roots, now);
        assert_eq!(roots[0], "a");
        h.sort(&mut roots, now + TTL);
        assert_eq!(roots[0], "a");
    }

    #[test]
    fn only_consecutive_slow_business_calls_start_a_probe() {
        let mut h = History::default();
        let now = Instant::now();
        for ms in [3000, 150, 3000, 3000] {
            h.record("a", ms, true, false, now);
            assert!(!h.should_probe("a", true, now));
        }
        h.record("a", 2500, true, false, now);
        assert!(h.should_probe("a", true, now));
        assert!(!h.should_probe("a", true, now));
        assert!(h.should_probe("a", true, now + Duration::from_secs(181)));
    }
}
