//! Passive, in-memory measurements. Only configured API roots can be candidates.
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(30 * 60);
const UNKNOWN_MS: u64 = 1500;

struct Sample {
    updated: Instant,
    latency_ms: Option<u64>,
    // 0..1000, with a larger weight on recent results.
    failure_rate: u64,
}

#[derive(Default)]
struct History(HashMap<String, Sample>);

impl History {
    fn record(&mut self, base: &str, ms: u64, ok: bool) {
        self.0.retain(|_, entry| entry.updated.elapsed() < TTL);
        let entry = self.0.entry(base.to_owned()).or_insert(Sample {
            updated: Instant::now(),
            latency_ms: None,
            failure_rate: 0,
        });
        entry.updated = Instant::now();
        entry.failure_rate = (entry.failure_rate * 3 + if ok { 0 } else { 1000 }) / 4;
        if ok {
            let ms = ms.min(60000);
            entry.latency_ms = Some(entry.latency_ms.map_or(ms, |old| (old * 3 + ms) / 4));
        }
    }

    fn sort(&self, roots: &mut [String], manual: Option<&str>) {
        // Stable sort preserves the most recently successful line on ties.
        roots.sort_by_key(|base| {
            let cost = self.0.get(base).filter(|e| e.updated.elapsed() < TTL)
                .map(|e| e.latency_ms.unwrap_or(UNKNOWN_MS) + e.failure_rate * 8)
                .unwrap_or(UNKNOWN_MS);
            (Some(base.as_str()) != manual, cost / 50)
        });
    }
}

static ROUTES: LazyLock<Mutex<History>> = LazyLock::new(|| Mutex::new(History::default()));

pub fn record(base: &str, started: Instant, ok: bool) {
    if let Ok(mut history) = ROUTES.lock() {
        history.record(base, started.elapsed().as_millis() as u64, ok);
    }
}

pub fn sort(roots: &mut [String], manual: Option<&str>) {
    if let Ok(history) = ROUTES.lock() {
        history.sort(roots, manual);
    }
}

pub fn reset() {
    if let Ok(mut history) = ROUTES.lock() {
        history.0.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_fast_reliable_routes_but_preserves_manual_priority() {
        let mut history = History::default();
        let mut roots = ["slow".to_string(), "fast".to_string(), "new".to_string()];
        history.record("slow", 480, true);
        history.record("fast", 82, true);
        history.sort(&mut roots, None);
        assert_eq!(roots[0], "fast");
        history.record("fast", 4, false);
        history.sort(&mut roots, None);
        assert_eq!(roots[0], "slow");
        history.sort(&mut roots, Some("fast"));
        assert_eq!(roots[0], "fast");
        assert_eq!(roots[1], "slow");
        for _ in 0..10 { history.record("fast", 80, true); }
        history.sort(&mut roots, None);
        assert_eq!(roots[0], "fast");
    }

    #[test]
    fn expired_or_removed_domains_do_not_change_current_order() {
        let mut history = History::default();
        let mut roots = ["a".to_string(), "b".to_string()];
        history.record("b", 10, true);
        history.record("outside", 1, true);
        history.0.get_mut("b").unwrap().updated -= TTL;
        history.sort(&mut roots, Some("outside"));
        assert_eq!(roots, ["a", "b"]);
    }
}
