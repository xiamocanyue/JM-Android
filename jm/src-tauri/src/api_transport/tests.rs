use super::*;
use crate::tests::HTTP_CLIENT_TEST_LOCK;
use network::Interrupted;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{sleep, timeout};

fn local_test(work: impl Future<Output = ()>) {
    let _guard = HTTP_CLIENT_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let proxy = config_state().lock().unwrap().socks_proxy.take();
    let original = get_api_bases();
    let index = JM_API_BASE_INDEX.swap(0, Ordering::Relaxed);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                reset_network();
                timeout(Duration::from_secs(6), work)
                    .await
                    .expect("local test timed out");
            })
    }));
    config_state().lock().unwrap().socks_proxy = proxy;
    *api_bases_state().lock().unwrap() = original;
    JM_API_BASE_INDEX.store(index, Ordering::Relaxed);
    reset_network();
    drop(_guard);
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

async fn listen() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    (listener, url)
}

async fn receive(listener: &TcpListener) -> (TcpStream, String, Vec<u8>) {
    let (stream, _) = listener.accept().await.unwrap();
    let mut reader = BufReader::new(stream);
    let mut first = String::new();
    reader.read_line(&mut first).await.unwrap();
    let mut length = 0;
    loop {
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        if let Some(value) = line.to_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse().unwrap();
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await.unwrap();
    (reader.into_inner(), first, body)
}

const SUCCESS: &[u8] =
    b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 12\r\n\r\n{\"code\":200}";

#[test]
fn write_stops_after_one_submission_for_ambiguous_responses() {
    local_test(async {
        for response in [
            "HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\n\r\n",
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: /new\r\nContent-Length: 0\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 36\r\n\r\n{\"code\":",
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n<html",
            "HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n{\"code\":200}",
            "",
        ] {
            let (listener, url) = listen().await;
            *api_bases_state().lock().unwrap() = vec![url.clone(), format!("{url}/second")];
            let count = Arc::new(AtomicUsize::new(0));
            let seen = count.clone();
            let server = tokio::spawn(async move {
                loop {
                    let (mut stream, line, body) = receive(&listener).await;
                    if line.starts_with("POST ") {
                        assert_eq!(body, b"aid=42");
                        seen.fetch_add(1, Ordering::SeqCst);
                    }
                    let _ = stream.write_all(response.as_bytes()).await;
                }
            });
            let err = api_favorite_toggle("42".into(), HashMap::new())
                .await
                .unwrap_err();
            assert!(err.starts_with("SUBMIT_UNKNOWN:"), "{err}");
            assert_eq!(count.load(Ordering::SeqCst), 1);
            server.abort();
        }
    });
}

#[test]
fn refused_connection_switches_before_post_and_does_not_retry_business_errors() {
    local_test(async {
        let (listener, url) = listen().await;
        let (closed, bad) = listen().await;
        drop(closed);
        *api_bases_state().lock().unwrap() = vec![bad, url.clone()];
        let server = tokio::spawn(async move {
            loop {
                let (mut stream, line, body) = receive(&listener).await;
                if line.starts_with("POST ") {
                    assert_eq!(body, b"aid=42");
                    stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"code\":5001,\"message\":\"comic not found\"}").await.unwrap();
                    return;
                }
            }
        });
        let attempts = AtomicUsize::new(0);
        let err = request_api(
            RequestKind::Mutation,
            "write",
            |client, base| {
                attempts.fetch_add(1, Ordering::SeqCst);
                client.post(base).body("aid=42")
            },
            |_, _, _| Ok(((), true)),
        )
        .await
        .unwrap_err();
        server.await.unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(err.contains("API_CODE=5001"), "{err}");
    });
}

#[test]
fn connect_timeout_and_socks_failure_are_distinct_from_response_timeout() {
    local_test(async {
        let (tls, url) = listen().await;
        let stall = tokio::spawn(async move {
            let (mut socket, _) = tls.accept().await.unwrap();
            let mut hello = [0; 1];
            socket.read_exact(&mut hello).await.unwrap();
            assert_eq!(hello[0], 22);
            sleep(Duration::from_secs(1)).await;
        });
        let client = client_builder(None)
            .unwrap()
            .connect_timeout(Duration::from_millis(300))
            .build()
            .unwrap();
        let err = client
            .post(url.replace("http:", "https:"))
            .send()
            .await
            .unwrap_err();
        assert!(err.is_timeout() && err.is_connect(), "{err:?}");
        stall.abort();

        let (socks, url) = listen().await;
        let reject = tokio::spawn(async move {
            let (mut socket, _) = socks.accept().await.unwrap();
            let mut greeting = [0; 3];
            socket.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting[0], 5);
            socket.write_all(&[5, 255]).await.unwrap();
        });
        let client = client_builder(Some(&url.replace("http:", "socks5:")))
            .unwrap()
            .build()
            .unwrap();
        let err = client
            .post("https://example.invalid/")
            .send()
            .await
            .unwrap_err();
        reject.await.unwrap();
        assert!(err.is_connect(), "{err:?}");

        let (listener, url) = listen().await;
        let server = tokio::spawn(async move {
            let (_stream, line, body) = receive(&listener).await;
            assert!(line.starts_with("POST "));
            assert_eq!(body, b"aid=42");
            sleep(Duration::from_millis(500)).await;
        });
        let req = Pool::Post
            .client()
            .unwrap()
            .post(url)
            .body("aid=42")
            .timeout(Duration::from_millis(250));
        assert!(matches!(
            exchange(RequestKind::Mutation, req, |_, _| Ok(())).await,
            Err(Response(_))
        ));
        server.await.unwrap();
    });
}

#[test]
fn switching_network_during_post_keeps_the_original_response() {
    local_test(async {
        let (listener, url) = listen().await;
        *api_bases_state().lock().unwrap() = vec![url.clone()];
        let server = tokio::spawn(async move {
            let (mut stream, line, _) = receive(&listener).await;
            assert!(line.starts_with("POST "));
            reset_network();
            stream.write_all(SUCCESS).await.unwrap();
            assert!(timeout(Duration::from_millis(100), listener.accept())
                .await
                .is_err());
        });
        request_api(
            RequestKind::Mutation,
            "test",
            |client, base| client.post(base).body("aid=42"),
            |_, _, _| Ok(((), true)),
        )
        .await
        .unwrap();
        server.await.unwrap();
    });
}

#[test]
fn network_change_interrupts_body_and_restarts_get_but_user_cancel_wins() {
    local_test(async {
        let (listener, url) = listen().await;
        let server = tokio::spawn(async move {
            let (mut stalled, _, _) = receive(&listener).await;
            stalled
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\npartial")
                .await
                .unwrap();
            sleep(Duration::from_millis(40)).await;
            reset_network();
            let (mut next, _, _) = receive(&listener).await;
            next.write_all(SUCCESS).await.unwrap();
        });
        let bytes = download_image(&url, None, false).await.unwrap();
        assert_eq!(&*bytes, br#"{"code":200}"#);
        server.await.unwrap();

        let mut snapshot = Snapshot::new();
        let token = CancelToken::default();
        token.cancel();
        reset_network();
        assert_eq!(
            snapshot.run_with_cancel(Some(&token), async {}).await,
            Err(Interrupted::Cancelled)
        );
        assert!(!route_health::record(
            snapshot.epoch,
            "old",
            Instant::now(),
            false,
            false,
            true
        ));
    });
}

#[test]
fn concurrent_domain_waiters_share_result_and_network_change_resets_cooldown() {
    local_test(async {
        let refresh = Arc::new(Refresh::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let mut jobs = Vec::new();
        for i in 0..8 {
            let refresh = refresh.clone();
            let calls = calls.clone();
            jobs.push(tokio::spawn(async move {
                refresh
                    .get(1, i == 0, async move {
                        calls.fetch_add(1, Ordering::Relaxed);
                        sleep(Duration::from_millis(25)).await;
                        Err("offline".into())
                    })
                    .await
            }));
        }
        for job in jobs {
            assert_eq!(job.await.unwrap().unwrap_err(), "offline");
        }
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        assert_eq!(
            refresh
                .get(1, false, async { Ok(vec![]) })
                .await
                .unwrap_err(),
            "offline"
        );
        assert_eq!(cooldown(false), Duration::from_secs(20));
        assert_eq!(cooldown(true), Duration::from_secs(300));
        assert!(refresh
            .get(2, false, async { Ok(vec!["fresh".into()]) })
            .await
            .is_ok());
    });
}

#[test]
fn all_connect_failures_use_backup_roots_once_and_report_unreachable() {
    local_test(async {
        let (listener, url) = listen().await;
        config_state().lock().unwrap().socks_proxy = Some(url.replace("http:", "socks5:"));
        *api_bases_state().lock().unwrap() = vec!["https://cached.invalid".into()];
        // Reject the handshake locally, before a host name or POST body is sent.
        let proxy = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut greeting = [0; 3];
                socket.read_exact(&mut greeting).await.unwrap();
                assert_eq!(greeting[0], 5);
                socket.write_all(&[5, 255]).await.unwrap();
            }
        });
        let epoch = Snapshot::new().epoch;
        REFRESH
            .get(epoch, true, async { Err("offline".into()) })
            .await
            .unwrap_err();
        let tried = Mutex::new(Vec::new());
        let err = request_api(
            RequestKind::Mutation,
            "test",
            |client, base| {
                tried.lock().unwrap().push(base.to_owned());
                client.post(base).body("aid=42")
            },
            |_, _, _| Ok(((), true)),
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("ROUTE_UNREACHABLE:"), "{err}");
        proxy.await.unwrap();
        assert_eq!(
            *tried.lock().unwrap(),
            [
                "https://cached.invalid",
                "https://www.cdngwc.cc",
                "https://www.cdnhth.club"
            ]
        );
    });
}

#[test]
fn read_restarts_once_after_switch_while_waiting_for_headers() {
    local_test(async {
        let (listener, url) = listen().await;
        *api_bases_state().lock().unwrap() = vec![url];
        let server = tokio::spawn(async move {
            let (_stalled, line, _) = receive(&listener).await;
            assert!(line.starts_with("GET "));
            reset_network();
            let (mut next, _, _) = receive(&listener).await;
            next.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nvar scramble_id = 12345;")
                .await
                .unwrap();
        });
        assert_eq!(api_chapter_scramble_id("42".into()).await.unwrap(), 12345);
        server.await.unwrap();
    });
}

#[test]
fn second_switch_ends_image_attempt_and_minor_event_keeps_epoch() {
    local_test(async {
        let epoch = Snapshot::new().epoch;
        api_network_reset(false).await;
        assert_eq!(Snapshot::new().epoch, epoch);
        let (listener, url) = listen().await;
        let server = tokio::spawn(async move {
            let (_first, _, _) = receive(&listener).await;
            reset_network();
            let (_second, _, _) = receive(&listener).await;
            reset_network();
            assert!(timeout(Duration::from_millis(120), listener.accept())
                .await
                .is_err());
        });
        assert!(
            matches!(download_image(&url, None, true).await, Err(msg) if msg == "network changed")
        );
        server.await.unwrap();
    });
}

#[test]
fn parses_only_valid_roots_and_preserves_proxy_credentials() {
    assert_eq!(
        normalize_proxy_url(" socks5://user:pass@localhost:1234 "),
        "socks5h://user:pass@localhost:1234"
    );
    assert_eq!(
        normalize_proxy_url("socks5h://localhost:1080"),
        "socks5h://localhost:1080"
    );
    assert_eq!(
        normalize_proxy_url("http://localhost:8888"),
        "http://localhost:8888"
    );
    assert_eq!(
        parse_api_domain_list("a.example,https://b.example/ a.example"),
        ["https://a.example", "https://b.example"]
    );
    for text in [
        "",
        "<html>bad.example</html>",
        "http://bad.example",
        "a.example/b",
        "u:p@a.example",
        "bad.line <html>",
    ] {
        assert!(parse_api_domain_list(text).is_empty(), "{text}");
    }
}
