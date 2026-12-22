//! Shared transport for API reads, login and non-idempotent writes.
use super::*;
use network::{network_epoch, Snapshot};
use std::collections::HashSet;
use std::sync::LazyLock;
use tokio::sync::watch;

#[cfg(test)]
mod tests;

type DomainResult = Result<Vec<String>, String>;
type DomainReceiver = watch::Receiver<Option<(Instant, DomainResult)>>;

#[derive(Default)]
struct Refresh {
    current: Mutex<Option<(u64, DomainReceiver)>>,
}

impl Refresh {
    async fn get(
        &self,
        epoch: u64,
        manual: bool,
        fetch: impl Future<Output = DomainResult> + Send + 'static,
    ) -> DomainResult {
        let mut rx = {
            let mut current = self.current.lock().unwrap();
            let reuse = current.as_ref().is_some_and(|(version, rx)| {
                *version == epoch
                    && match &*rx.borrow() {
                        None => rx.has_changed().is_ok(),
                        Some((at, result)) => !manual && at.elapsed() < cooldown(result.is_ok()),
                    }
            });
            if !reuse {
                let (tx, rx) = watch::channel(None);
                *current = Some((epoch, rx));
                // The shortest caller's remaining budget must not cancel other waiters.
                tokio::spawn(async move {
                    let result = tokio::time::timeout(Duration::from_secs(12), fetch)
                        .await
                        .unwrap_or_else(|_| Err("domain refresh timed out".into()));
                    tx.send_replace(Some((Instant::now(), result)));
                });
            }
            current.as_ref().unwrap().1.clone()
        };
        let ready = rx
            .wait_for(Option::is_some)
            .await
            .map_err(|_| "domain refresh interrupted")?;
        ready.as_ref().unwrap().1.clone()
    }
}

fn cooldown(success: bool) -> Duration {
    Duration::from_secs(if success { 300 } else { 20 })
}

static REFRESH: LazyLock<Refresh> = LazyLock::new(Refresh::default);

pub(super) async fn refresh_domains(manual: bool) -> DomainResult {
    let mut snapshot = Snapshot::new();
    let epoch = snapshot.epoch;
    REFRESH
        .get(epoch, manual, async move {
            let list = snapshot
                .run_with_cancel(None, fetch_api_domain_list())
                .await
                .map_err(|_| "network changed")??;
            let current = network_epoch().borrow();
            if *current != epoch {
                return Err("network changed".into());
            }
            update_api_domain_cache(list.clone())?;
            Ok(list)
        })
        .await
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum RequestKind {
    Read,
    Login,
    Mutation,
}

impl RequestKind {
    fn budget(self) -> Duration {
        Duration::from_secs(if self == Self::Read { 18 } else { 20 })
    }
}

type Cookies = HashMap<String, String>;
enum Failure {
    Connect(String),
    Response(String),
    Business(String),
}
use Failure::*;

fn signed(builder: reqwest::RequestBuilder, template: bool) -> (reqwest::RequestBuilder, i64) {
    let ts = (now_unix_ms() / 1000) as i64;
    let (secret, agent) = if template {
        (std::env::var("JM_APP_TOKEN_SECRET_2").unwrap_or_else(|_| JM_APP_TOKEN_SECRET_2_DEFAULT.into()),
          "Mozilla/5.0 (Linux; Android 7.1.2; DT1901A Build/N2G47O; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/86.0.4240.198 Mobile Safari/537.36")
    } else {
        (std::env::var("JM_APP_TOKEN_SECRET").unwrap_or_else(|_| JM_APP_TOKEN_SECRET_DEFAULT.into()),
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36")
    };
    let mut builder = builder
        .header("tokenparam", format!("{ts},{JM_HEADER_VER}"))
        .header("token", md5_hex(&format!("{ts}{secret}")))
        .header("user-agent", agent)
        .header("accept-encoding", "identity");
    if !template {
        builder = builder.header("version", JM_APP_VERSION);
    }
    (builder, ts)
}

async fn exchange<T>(
    kind: RequestKind,
    request: reqwest::RequestBuilder,
    decode: impl FnOnce(&[u8], Cookies) -> Result<T, Failure>,
) -> Result<T, Failure> {
    let resp = request.send().await.map_err(|err| {
        let msg = format!("request failed: {}", format_reqwest_error(&err));
        if err.is_connect() {
            Connect(msg)
        } else {
            Response(msg)
        }
    })?;
    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(Business(api_error(status, 401, "unauthorized")));
    }
    if should_retry_status(status) || status.is_redirection() {
        return Err(Response(format!("HTTP {status}")));
    }
    let cookies = if kind == RequestKind::Login {
        resp.cookies()
            .map(|c| (c.name().to_owned(), c.value().to_owned()))
            .collect()
    } else {
        Cookies::new()
    };
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| Response(format!("failed reading response body: {e}")))?;
    if status != reqwest::StatusCode::OK {
        if let Ok(env) = serde_json::from_slice::<ApiEnvelope>(&bytes) {
            if env.code != 200 {
                return Err(business_error(status, env));
            }
        }
        return Err(Response(format!("HTTP {status}")));
    }
    decode(&bytes, cookies)
}

fn business_error(status: reqwest::StatusCode, env: ApiEnvelope) -> Failure {
    let msg = if !env.error_msg.is_empty() {
        env.error_msg
    } else if !env.message.is_empty() {
        env.message
    } else {
        format!("request failed, code={}, http_status={status}", env.code)
    };
    Business(api_error(status, env.code, msg))
}

fn envelope(bytes: &[u8]) -> Result<ApiEnvelope, Failure> {
    let env: ApiEnvelope = serde_json::from_slice(bytes)
        .map_err(|e| Response(format!("invalid json response: {e}")))?;
    if env.code != 200 {
        return Err(business_error(reqwest::StatusCode::OK, env));
    }
    Ok(env)
}

pub(super) fn payload(env: ApiEnvelope, ts: i64) -> Result<serde_json::Value, String> {
    let data = env.data.as_str().ok_or("unexpected API data type")?;
    let text = decode_resp_data(data, ts)?;
    serde_json::from_str(&text).map_err(|e| format!("parse decrypted json failed: {e}"))
}

pub(super) async fn request_api<T>(
    kind: RequestKind,
    operation: &str,
    build: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    handle: impl Fn(ApiEnvelope, i64, Cookies) -> Result<(T, bool), String>,
) -> Result<T, String> {
    routed(kind, operation, false, build, |bytes, ts, cookies| {
        handle(envelope(bytes)?, ts, cookies).map_err(Response)
    })
    .await
}

pub(super) async fn scramble_id(id: &str) -> Result<i64, String> {
    routed(
        RequestKind::Read,
        "chapter_scramble",
        true,
        |client, base| {
            client.get(format!(
                "{base}/chapter_view_template/?id={id}&mode=vertical&page=0&app_img_shunt=NaN"
            ))
        },
        |body, _, _| {
            parse_scramble_id(&String::from_utf8_lossy(body))
                .map(|id| (id, true))
                .ok_or_else(|| Response("missing scramble_id".into()))
        },
    )
    .await
}

async fn routed<T>(
    kind: RequestKind,
    operation: &str,
    template: bool,
    build: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    decode: impl Fn(&[u8], i64, Cookies) -> Result<(T, bool), Failure>,
) -> Result<T, String> {
    let deadline = Instant::now() + kind.budget();
    let mut switched = false;
    let mut last = "request timed out".to_owned();
    let mut empty = None;
    let mut snapshot = Snapshot::new();
    'network: loop {
        let epoch = snapshot.epoch;
        let mut tried = HashSet::new();
        for pass in 0..3 {
            if Instant::now() >= deadline {
                break;
            }
            let candidates = match pass {
                0 => api_base_candidates(),
                1 => {
                    if empty.is_some() {
                        break;
                    }
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    let refresh = tokio::time::timeout(remaining, refresh_domains(false));
                    if kind == RequestKind::Read {
                        if snapshot.run_with_cancel(None, refresh).await.is_err() {
                            if switched {
                                return Err("network changed".into());
                            }
                            switched = true;
                            snapshot = Snapshot::new();
                            continue 'network;
                        }
                    } else {
                        let _ = refresh.await;
                    }
                    api_base_candidates()
                }
                _ => JM_API_BASE_LIST_DEFAULT
                    .iter()
                    .filter_map(|b| normalize_api_base_root(b))
                    .collect(),
            };
            for (index, base) in candidates.into_iter().enumerate() {
                if !tried.insert(base.clone()) {
                    continue;
                }
                let pool = if kind == RequestKind::Read {
                    Pool::Read
                } else {
                    Pool::Post
                };
                let client = pool.client()?;
                let started = Instant::now();
                if started >= deadline {
                    break 'network;
                }
                let (request, ts) = signed(build(&client, &base), template);
                let timeout = (deadline - started).min(Duration::from_secs(8));
                let work = exchange(kind, request.timeout(timeout), |bytes, cookies| {
                    decode(bytes, ts, cookies)
                });
                let result = if kind == RequestKind::Read {
                    match snapshot.run_with_cancel(None, work).await {
                        Ok(result) => result,
                        Err(_) if !switched => {
                            switched = true;
                            snapshot = Snapshot::new();
                            continue 'network;
                        }
                        Err(_) => return Err("network changed".into()),
                    }
                } else {
                    work.await
                };
                let ok = result.is_ok();
                if !matches!(&result, Ok((_, false)) | Err(Business(_)))
                    && route_health::record(
                        epoch,
                        &base,
                        started,
                        ok,
                        false,
                        pass == 0 && index == 0,
                    )
                {
                    start_probe(epoch, &base);
                }
                match result {
                    Ok((value, true)) => {
                        let current = network_epoch().borrow();
                        if *current == epoch {
                            remember_api_base(&base);
                        }
                        return Ok(value);
                    }
                    Ok((value, false)) => {
                        empty.get_or_insert(value);
                    }
                    Err(Business(msg)) => return Err(msg),
                    Err(Response(msg)) if kind == RequestKind::Mutation => {
                        return Err(format!(
                            "SUBMIT_UNKNOWN: 提交结果未知，请刷新核对后再操作（{msg}）"
                        ))
                    }
                    Err(Response(msg) | Connect(msg)) => {
                        logl!("[tauri][api] {operation} base={base} err={msg}");
                        last = msg;
                    }
                }
            }
        }
        break;
    }
    if let Some(value) = empty {
        return Ok(value);
    }
    Err(format!("ROUTE_UNREACHABLE: {last}"))
}

fn start_probe(epoch: u64, primary: &str) {
    static PROBING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let Ok(guard) = PROBING.try_lock() else {
        return;
    };
    let candidates: Vec<_> = get_api_bases()
        .into_iter()
        .filter(|s| s != primary)
        .collect();
    tokio::spawn(async move {
        let _guard = guard;
        let mut snapshot = Snapshot::new();
        if snapshot.epoch != epoch {
            return;
        }
        let probe = async {
            let mut jobs = tokio::task::JoinSet::new();
            for base in candidates {
                if jobs.len() == 2 {
                    jobs.join_next().await;
                }
                jobs.spawn(async move {
                    let Ok(client) = Pool::Read.client() else {
                        return;
                    };
                    let started = Instant::now();
                    let (builder, ts) = signed(client.get(format!("{base}/latest/?page=0")), false);
                    let ok = exchange(
                        RequestKind::Read,
                        builder.timeout(Duration::from_secs(4)),
                        |bytes, _| payload(envelope(bytes)?, ts).map_err(Response),
                    )
                    .await
                    .is_ok();
                    route_health::record(epoch, &base, started, ok, true, false);
                });
            }
            while jobs.join_next().await.is_some() {}
        };
        let _ = snapshot
            .run_with_cancel(None, tokio::time::timeout(Duration::from_secs(5), probe))
            .await;
    });
}
