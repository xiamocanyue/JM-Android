//! Network-scoped clients and cancellation. No timer runs while idle.
use super::*;
use tokio::sync::watch;

type ClientCache = Mutex<Option<(Option<String>, reqwest::Client)>>;
pub(super) static API_READ_CLIENT_CACHE: ClientCache = Mutex::new(None);
static API_NO_REDIRECT_CLIENT_CACHE: ClientCache = Mutex::new(None);
static IMAGE_CLIENT_CACHE: ClientCache = Mutex::new(None);
static LAST_IMAGE_RESET: Mutex<Option<Instant>> = Mutex::new(None);
static NETWORK_EPOCH_TX: OnceLock<watch::Sender<u64>> = OnceLock::new();

pub(super) fn network_epoch() -> &'static watch::Sender<u64> {
    NETWORK_EPOCH_TX.get_or_init(|| watch::channel(0).0)
}

pub(super) fn normalize_proxy_url(raw: &str) -> String {
    let raw = raw.trim();
    match raw.split_once("://") {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("socks5") => {
            format!("socks5h://{rest}")
        }
        _ => raw.to_owned(),
    }
}

pub(super) fn reset_network() {
    // A watch writer excludes new snapshots until the pools and scores are ready.
    network_epoch().send_modify(|epoch| {
        *epoch += 1;
        for cache in [
            &API_READ_CLIENT_CACHE,
            &API_NO_REDIRECT_CLIENT_CACHE,
            &IMAGE_CLIENT_CACHE,
        ] {
            *cache.lock().unwrap() = None;
        }
        *LAST_IMAGE_RESET.lock().unwrap() = None;
        route_health::reset(*epoch);
        // Domain refresh results and cooldowns are keyed by epoch.
    });
}

fn maybe_reset_image_client(epoch: u64) {
    let current = network_epoch().borrow();
    if *current != epoch {
        return;
    }
    let mut last = LAST_IMAGE_RESET.lock().unwrap();
    if last.is_none_or(|at| at.elapsed() >= Duration::from_secs(5)) {
        *IMAGE_CLIENT_CACHE.lock().unwrap() = None;
        *last = Some(Instant::now());
    }
}

fn read_redirect(attempt: reqwest::redirect::Attempt<'_>) -> reqwest::redirect::Action {
    let next = attempt.url();
    let previous = attempt.previous();
    if previous.len() <= 3
        && previous
            .first()
            .is_some_and(|first| first.scheme() == "https" && first.origin() == next.origin())
    {
        attempt.follow()
    } else {
        attempt.error("unexpected API redirect")
    }
}

pub(super) fn client_builder(proxy: Option<&str>) -> Result<reqwest::ClientBuilder, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .pool_idle_timeout(Duration::from_secs(20))
        .tcp_keepalive(Duration::from_secs(15))
        .pool_max_idle_per_host(8);
    if let Some(p) = proxy.filter(|p| !p.trim().is_empty()) {
        builder = builder.proxy(
            reqwest::Proxy::all(normalize_proxy_url(p))
                .map_err(|e| format!("invalid proxy url: {e}"))?,
        );
    }
    Ok(builder)
}

#[derive(Clone, Copy)]
pub(super) enum Pool {
    Read,
    Post,
    Image,
}

impl Pool {
    pub(super) fn client(self) -> Result<reqwest::Client, String> {
        let proxy = current_socks_proxy()
            .map(|s| normalize_proxy_url(&s))
            .filter(|s| !s.is_empty());
        let mut cache = match self {
            Self::Read => &API_READ_CLIENT_CACHE,
            Self::Post => &API_NO_REDIRECT_CLIENT_CACHE,
            Self::Image => &IMAGE_CLIENT_CACHE,
        }
        .lock()
        .map_err(|_| "http client cache lock poisoned".to_owned())?;
        if let Some((key, client)) = cache.as_ref() {
            if key == &proxy {
                return Ok(client.clone());
            }
        }
        let builder = client_builder(proxy.as_deref())?.timeout(Duration::from_secs(8));
        let builder = match self {
            Self::Read => builder.redirect(reqwest::redirect::Policy::custom(read_redirect)),
            Self::Post => builder
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never()),
            Self::Image => builder.timeout(Duration::from_secs(25)),
        };
        let client = builder
            .build()
            .map_err(|e| format!("create http client failed: {e}"))?;
        *cache = Some((proxy, client.clone()));
        Ok(client)
    }
}

// GitHub asset downloads may redirect to another host, unlike authenticated API reads.
pub(super) fn update_client() -> Result<reqwest::Client, String> {
    client_builder(current_socks_proxy().as_deref())?
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| e.to_string())
}

pub(super) struct Snapshot {
    pub epoch: u64,
    rx: watch::Receiver<u64>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Interrupted {
    Cancelled,
    NetworkChanged,
}

impl Snapshot {
    pub fn new() -> Self {
        let mut rx = network_epoch().subscribe();
        let epoch = *rx.borrow_and_update();
        Self { epoch, rx }
    }

    // Keep both notification futures alive across polls, even while reading the body.
    pub async fn run_with_cancel<T>(
        &mut self,
        token: Option<&CancelToken>,
        work: impl Future<Output = T>,
    ) -> Result<T, Interrupted> {
        let cancel = async {
            if let Some(token) = token {
                token.cancelled().await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        let mut cancel = std::pin::pin!(cancel);
        let mut changed = std::pin::pin!(self.rx.changed());
        let mut work = std::pin::pin!(work);
        std::future::poll_fn(|cx| {
            if cancel.as_mut().poll(cx).is_ready() {
                return std::task::Poll::Ready(Err(Interrupted::Cancelled));
            }
            if changed.as_mut().poll(cx).is_ready() {
                return std::task::Poll::Ready(Err(Interrupted::NetworkChanged));
            }
            work.as_mut().poll(cx).map(Ok)
        })
        .await
    }
}

pub(super) async fn download_image(
    url: &str,
    token: Option<&CancelToken>,
    cover: bool,
) -> Result<impl std::ops::Deref<Target = [u8]>, String> {
    let mut switched = false;
    let mut retried = false;
    loop {
        if token.is_some_and(CancelToken::is_cancelled) {
            return Err("cancelled".into());
        }
        let mut snapshot = Snapshot::new();
        let client = Pool::Image.client()?;
        let fetch = async {
            let mut request = client.get(url).header("accept-encoding", "identity");
            if cover {
                request = request.timeout(Duration::from_secs(10));
            }
            let resp = request.send().await?.error_for_status()?;
            let status = resp.status();
            resp.bytes().await.map(|bytes| (status, bytes))
        };
        match snapshot.run_with_cancel(token, fetch).await {
            Err(Interrupted::Cancelled) => return Err("cancelled".into()),
            Err(Interrupted::NetworkChanged) if !switched => switched = true,
            Err(Interrupted::NetworkChanged) => return Err("network changed".into()),
            Ok(Ok((status, data))) if status.is_success() => return Ok(data),
            Ok(Ok((status, _))) => return Err(format!("image http error: {status}")),
            Ok(Err(err)) => {
                if !err.is_status()
                    && (err.is_connect() || err.is_timeout() || err.is_body() || err.is_request())
                {
                    maybe_reset_image_client(snapshot.epoch);
                }
                if !cover && !retried && err.is_timeout() {
                    retried = true;
                    continue;
                }
                return Err(format_reqwest_error(&err));
            }
        }
    }
}
