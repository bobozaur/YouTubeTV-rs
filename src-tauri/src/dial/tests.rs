use super::*;
use tokio::io::AsyncWriteExt;

const UUID: &str = "a9511be9-7446-45f1-acd3-cf03b7af2931";
const FIRST: &str = "pairingCode=one&theme=m";
const CANONICAL: &str = "https://www.youtube.com/tv?theme=m";
const RECEIPT: &str = "https://www.youtube.com/tv?pairingCode=one&theme=m";

async fn receiver(
    page: DialPage,
    dispatch: impl Fn(String, bool) -> Result<(), String> + Send + Sync + 'static,
) -> DialServer {
    DialServer::start(
        UUID,
        "<TV> & friends",
        0,
        "missing-dial-test-interface",
        page,
        dispatch,
    )
    .await
    .unwrap()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap()
}

fn application(server: &DialServer) -> String {
    format!("http://127.0.0.1:{}{APPLICATION}", server.port())
}

#[tokio::test]
async fn phone_reads_identity_and_live_state_and_launches_with_the_bound_port() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&calls);
    let page = DialPage::default();
    let server = receiver(page.clone(), move |form, _| {
        record.lock().unwrap().push(form);
        Ok(())
    })
    .await;
    let base = format!("http://127.0.0.1:{}", server.port());
    let app = application(&server);
    let client = client();
    let description = client
        .get(format!("{base}/description.xml"))
        .header("host", "another.example")
        .send()
        .await
        .unwrap();
    assert_eq!(
        description.headers()["application-url"],
        format!("{base}/dial/apps/")
    );
    let xml = description.text().await.unwrap();
    assert!(xml.contains("&lt;TV&gt; &amp; friends"));
    assert!(xml.contains(UUID));
    for url in [&app, &format!("{base}/description.xml")] {
        let response = client.head(url).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.headers().contains_key("content-type"));
        assert!(response.bytes().await.unwrap().is_empty());
    }
    assert!(client
        .get(&app)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
        .contains("<state>stopped</state>"));
    assert_eq!(client.post(&app).send().await.unwrap().status(), 503);
    page.page_ready(true);
    assert!(client
        .get(&app)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
        .contains("<state>running</state><link"));
    let launch = client
        .post(&app)
        .body("?extra=%2f&pairingCode=hello%20world&extra=x")
        .send()
        .await
        .unwrap();
    assert_eq!(launch.status(), 201);
    assert_eq!(launch.headers()["location"], format!("{app}/run"));
    assert_eq!(
        client
            .delete(format!("{app}/run"))
            .send()
            .await
            .unwrap()
            .status(),
        405
    );
    assert_eq!(
        client
            .post(&app)
            .body("x".repeat(BODY_LIMIT + 1))
            .send()
            .await
            .unwrap()
            .status(),
        413
    );
    assert_eq!(
        calls.lock().unwrap().as_slice(),
        &["extra=%2F&pairingCode=hello+world&extra=x"]
    );
    server.stop().await;
    assert!(client.get(&app).send().await.is_err());
}

#[tokio::test]
async fn discovery_and_launch_accept_native_and_youtube_origins() {
    let page = DialPage::default();
    page.page_ready(true);
    let server = receiver(page, |_, _| Ok(())).await;
    let app = application(&server);
    let client = client();
    for origin in [
        "package:com.example.cast_client",
        "package:com.google.android.youtube",
        "https://youtube.com",
        "https://www.youtube.com:443",
        "https://cast.tv.youtube.com",
        "https://music.youtube.com",
    ] {
        for method in [Method::GET, Method::OPTIONS, Method::POST] {
            let response = client
                .request(method.clone(), &app)
                .header("origin", origin)
                .send()
                .await
                .unwrap();
            assert!(response.status().is_success(), "{method} {origin}");
            assert_eq!(response.headers()["access-control-allow-origin"], origin);
        }
    }
    for origin in [
        "https://www.youtube.com:8443",
        "http://www.youtube.com",
        "https://youtube.com/path",
        "https://youtube.com.example",
        "https://youtube.com@evil.example",
        "null",
        "package:",
        "package://com.example.app",
        "package:com.example app",
        "https://-test.youtube.com",
    ] {
        assert_eq!(
            client
                .post(&app)
                .header("origin", origin)
                .send()
                .await
                .unwrap()
                .status(),
            403,
            "{origin}"
        );
    }
    server.stop().await;
}

async fn navigating() -> DialPage {
    let page = DialPage::default();
    page.page_ready(true);
    assert!(page.prepare_launch(FIRST).await.is_ok());
    page.navigate(CANONICAL);
    assert!(page.is_running());
    page
}

async fn wait_for_waiter(page: &DialPage, cancelled: bool) {
    time::timeout(Duration::from_secs(3), async {
        while !page
            .0
            .lock()
            .unwrap()
            .handoff
            .as_ref()
            .is_some_and(|h| (h.stage.receiver_count() == 0) == cancelled)
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("handoff waiter did not reach expected state");
}

#[tokio::test]
async fn pending_and_pipelined_launches_are_cancelled_on_disconnect_or_shutdown() {
    for stopping in [false, true] {
        let page = navigating().await;
        let calls = Arc::new(Mutex::new(Vec::new()));
        let record = calls.clone();
        let server = receiver(page.clone(), move |form, _| {
            record.lock().unwrap().push(form);
            Ok(())
        })
        .await;
        let mut connection = TcpStream::connect((Ipv4Addr::LOCALHOST, server.port()))
            .await
            .unwrap();
        let mut pipeline = String::new();
        for code in ["deferred", "queued"] {
            let body = format!("pairingCode={code}");
            pipeline.push_str(&format!("POST {APPLICATION} HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{body}", body.len()));
        }
        connection.write_all(pipeline.as_bytes()).await.unwrap();
        wait_for_waiter(&page, false).await;
        if stopping {
            let stopped = server.stop();
            page.page_ready(true);
            stopped.await;
            assert!(calls.lock().unwrap().is_empty());
        } else {
            drop(connection);
            wait_for_waiter(&page, true).await;
            page.page_ready(true);
            page.pair_in_place(RECEIPT);
            assert_eq!(
                client()
                    .post(application(&server))
                    .body("pairingCode=healthy")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                201
            );
            assert_eq!(calls.lock().unwrap().as_slice(), &["pairingCode=healthy"]);
            server.stop().await;
        }
    }
}

#[tokio::test]
async fn launches_wait_for_the_original_handoff_and_recover_after_dispatch_failure() {
    let page = navigating().await;
    let calls = Arc::new(Mutex::new(Vec::new()));
    let record = calls.clone();
    let server = receiver(page.clone(), move |form, _| {
        let fail = form == "pairingCode=first";
        record.lock().unwrap().push(form);
        if fail {
            Err("page not available".into())
        } else {
            Ok(())
        }
    })
    .await;
    let client = client();
    let app = application(&server);
    let first = tokio::spawn(client.post(&app).body("pairingCode=first").send());
    wait_for_waiter(&page, false).await;
    let next = tokio::spawn(client.post(&app).body("pairingCode=second").send());
    page.redirect(CANONICAL);
    page.cancel_navigation("https://www.youtube.com/tv?pairingCode=one&theme=m");
    page.page_ready(true);
    page.pair_in_place(RECEIPT);
    assert_eq!(first.await.unwrap().unwrap().status(), 503);
    assert_eq!(next.await.unwrap().unwrap().status(), 201);
    assert_eq!(
        calls.lock().unwrap().as_slice(),
        &["pairingCode=first", "pairingCode=second"]
    );
    server.stop().await;
}

#[tokio::test]
async fn failed_redirect_cannot_release_a_queued_controller_into_a_later_page() {
    let page = navigating().await;
    let waiting = tokio::spawn({
        let page = page.clone();
        async move { page.prepare_launch("pairingCode=later").await }
    });
    wait_for_waiter(&page, false).await;
    page.redirect("https://www.youtube.com/tv?theme=cl");
    page.page_ready(true);
    assert!(waiting.await.unwrap().is_err());
}

#[test]
fn theme_navigation_accepts_only_the_validated_pairing_code_and_preserves_launch_options() {
    let value = "reversePairingCode=old&pairingCode=a+%26b%3D%23&pairingCode=other&theme=cl&topic=song&dialLaunch=watch&ignored=x";
    let launch = ThemeLaunch::from_parameters(value).unwrap();
    assert_eq!(
        launch.url,
        "https://www.youtube.com/tv?pairingCode=a+%26b%3D%23&theme=cl&dialLaunch=watch&topic=song"
    );
    let base = "https://www.youtube.com/tv?theme=cl&dialLaunch=watch&topic=song";
    assert_eq!(launch.canonical, base);
    assert!(
        ThemeLaunch::from_parameters("pairingCode=&reversePairingCode=x&theme=m")
            .unwrap()
            .url
            .contains("reversePairingCode=x")
    );
    for params in ["pairingCode=x", "theme=cl", "pairingCode=x&theme=OTHER"] {
        assert!(ThemeLaunch::from_parameters(params).is_none());
    }
}

#[tokio::test]
async fn expired_or_unexpected_navigation_does_not_keep_dial_running() {
    let page = navigating().await;
    page.0
        .lock()
        .unwrap()
        .handoff
        .as_ref()
        .unwrap()
        .stage
        .send_replace(LaunchStage::Navigating(Instant::now()));
    assert!(!page.is_running());
    assert!(page.prepare_launch("").await.is_err());
    page.page_ready(true);
    assert!(page.prepare_launch(FIRST).await.is_ok());
    page.0
        .lock()
        .unwrap()
        .handoff
        .as_ref()
        .unwrap()
        .stage
        .send_replace(LaunchStage::ExpectingNavigation(Instant::now()));
    page.navigate(CANONICAL);
    assert!(!page.is_running());
    page.page_ready(true);
    assert!(page.prepare_launch(FIRST).await.is_ok());
    page.navigate("https://www.youtube.com/tv?pairingCode=other&theme=m");
    assert!(!page.is_running());
}

#[test]
fn multicast_search_matches_the_advertised_service_and_wildcard() {
    for st in [SERVICE, "ssdp:all"] {
        assert!(searches_for_dial(
            format!("M-SEARCH * HTTP/1.1\r\nMAN: \"ssdp:discover\"\r\nst: {st}\r\n\r\n").as_bytes()
        ));
    }
    for packet in [
        "NOTIFY * HTTP/1.1\r\nST: ssdp:all\r\n",
        "M-SEARCH * HTTP/1.1\r\n\r\nST: ssdp:all\r\n",
        "M-SEARCH * HTTP/1.1\r\nST: upnp:rootdevice\r\n",
    ] {
        assert!(!searches_for_dial(packet.as_bytes()));
    }
}

#[tokio::test]
async fn immediate_second_post_waits_for_the_adapter_decision_and_matching_navigation() {
    let first_url = RECEIPT;
    for navigates in [true, false] {
        let page = DialPage::default();
        page.page_ready(true);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let record = calls.clone();
        let server = receiver(page.clone(), move |form, register_only| {
            record.lock().unwrap().push((form, register_only));
            Ok(())
        })
        .await;
        let client = client();
        let app = application(&server);
        let mut first = tokio::spawn(client.post(&app).body(FIRST).send());
        wait_for_waiter(&page, false).await;
        let second = tokio::spawn(client.post(&app).body("pairingCode=second").send());
        page.pair_in_place("https://www.youtube.com/tv?pairingCode=other&theme=m");
        page.page_ready(true);
        assert!(time::timeout(Duration::from_millis(20), &mut first)
            .await
            .is_err());
        assert_eq!(calls.lock().unwrap().as_slice(), &[(FIRST.into(), false)]);
        if navigates {
            page.navigate(CANONICAL);
            assert!(page.is_running());
            page.pair_in_place(first_url);
            page.redirect(CANONICAL);
            assert!(time::timeout(Duration::from_millis(20), &mut first)
                .await
                .is_err());
            assert_eq!(calls.lock().unwrap().as_slice(), &[(FIRST.into(), false)]);
            page.page_ready(true);
            page.page_ready(true);
            time::timeout(Duration::from_secs(2), async {
                while calls.lock().unwrap().len() < 2 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(time::timeout(Duration::from_millis(20), &mut first)
                .await
                .is_err());
            assert_eq!(
                calls.lock().unwrap().as_slice(),
                &[(FIRST.into(), false), (FIRST.into(), true)]
            );
            page.pair_in_place(first_url);
        } else {
            page.pair_in_place(first_url);
        }
        let response = first.await.unwrap().unwrap();
        assert_eq!(response.status(), 201);
        assert_eq!(response.headers()["location"], format!("{app}/run"));
        assert_eq!(second.await.unwrap().unwrap().status(), 201);
        let mut expected = vec![(FIRST.to_owned(), false)];
        if navigates {
            expected.push((FIRST.to_owned(), true));
        }
        expected.push(("pairingCode=second".to_owned(), false));
        assert_eq!(*calls.lock().unwrap(), expected);
        server.stop().await;
    }
}

#[tokio::test]
async fn missing_ack_has_a_bounded_wait_while_the_same_page_is_ready() {
    let page = DialPage::default();
    page.page_ready(true);
    assert!(page.prepare_launch(FIRST).await.is_ok());
    page.0
        .lock()
        .unwrap()
        .handoff
        .as_ref()
        .unwrap()
        .stage
        .send_replace(LaunchStage::ExpectingNavigation(Instant::now()));
    assert!(page.prepare_launch("pairingCode=second").await.is_ok());
}

#[tokio::test]
async fn first_themed_post_fails_unless_its_renderer_acknowledges() {
    for reason in [
        "decision-timeout",
        "interrupted",
        "unsupported-page",
        "redirect",
        "navigation-timeout",
    ] {
        let page = DialPage::default();
        page.page_ready(true);
        let server = receiver(page.clone(), |_, _| Ok(())).await;
        let app = application(&server);
        let client = client();
        let post = tokio::spawn(client.post(&app).body(FIRST).send());
        wait_for_waiter(&page, false).await;
        let url = CANONICAL;
        if reason != "decision-timeout" {
            page.navigate(url);
        }
        match reason {
            "decision-timeout" => {
                page.0
                    .lock()
                    .unwrap()
                    .handoff
                    .as_ref()
                    .unwrap()
                    .stage
                    .send_replace(LaunchStage::ExpectingNavigation(Instant::now()));
                page.pair_in_place(RECEIPT);
            }
            "interrupted" => page.cancel_navigation(url),
            "unsupported-page" => page.page_ready(false),
            "redirect" => page.redirect("https://www.youtube.com/tv?theme=cl"),
            _ => {
                page.0
                    .lock()
                    .unwrap()
                    .handoff
                    .as_ref()
                    .unwrap()
                    .stage
                    .send_replace(LaunchStage::Navigating(Instant::now()));
            }
        }
        let response = post.await.unwrap().unwrap();
        assert_eq!(response.status(), 503, "{reason}");
        assert!(!response.headers().contains_key("location"));
        page.page_ready(true);
        assert_eq!(
            client
                .post(&app)
                .body("pairingCode=next")
                .send()
                .await
                .unwrap()
                .status(),
            201,
            "{reason}"
        );
        server.stop().await;
    }
}

#[tokio::test]
async fn only_valid_themed_pairing_requires_a_receipt_and_synchronous_ack_is_kept() {
    let page = DialPage::default();
    page.page_ready(true);
    let adapter = page.clone();
    let server = receiver(page, move |form, _| {
        if form == "pairingCode=&reversePairingCode=reverse&theme=cl&topic=" {
            adapter.pair_in_place(
                "https://www.youtube.com/tv?reversePairingCode=reverse&theme=cl&topic=",
            );
        }
        Ok(())
    })
    .await;
    let app = application(&server);
    for form in [
        "",
        "theme=cl",
        "pairingCode=&theme=m",
        "pairingCode=x",
        "pairingCode=x&theme=",
        "pairingCode=x&theme=unsupported",
        "pairingCode=&reversePairingCode=reverse&theme=cl&topic=",
    ] {
        assert_eq!(
            client()
                .post(&app)
                .body(form)
                .send()
                .await
                .unwrap()
                .status(),
            201,
            "{form}"
        );
    }
    server.stop().await;
}

#[tokio::test]
async fn cancelled_first_controller_is_never_registered_on_later_document_ready() {
    for stopping in [false, true] {
        let page = DialPage::default();
        page.page_ready(true);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let record = calls.clone();
        let server = receiver(page.clone(), move |form, register_only| {
            record.lock().unwrap().push((form, register_only));
            Ok(())
        })
        .await;
        let mut connection = TcpStream::connect((Ipv4Addr::LOCALHOST, server.port()))
            .await
            .unwrap();
        let request = format!(
            "POST {APPLICATION} HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{FIRST}",
            FIRST.len()
        );
        connection.write_all(request.as_bytes()).await.unwrap();
        wait_for_waiter(&page, false).await;
        page.navigate(CANONICAL);
        if stopping {
            let stopped = server.stop();
            page.page_ready(true);
            stopped.await;
            assert!(page.0.lock().unwrap().handoff.is_none());
        } else {
            drop(connection);
            time::timeout(Duration::from_secs(2), async {
                while page.0.lock().unwrap().handoff.is_some() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            page.page_ready(true);
            page.pair_in_place(RECEIPT);
            server.stop().await;
        }
        assert_eq!(calls.lock().unwrap().as_slice(), &[(FIRST.into(), false)]);
    }
}

#[tokio::test]
async fn adapter_refusal_releases_only_the_matching_request_and_keeps_fifo_available() {
    for after_navigation in [false, true] {
        let page = DialPage::default();
        page.page_ready(true);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let record = calls.clone();
        let server = receiver(page.clone(), move |form, register_only| {
            record.lock().unwrap().push((form, register_only));
            Ok(())
        })
        .await;
        let app = application(&server);
        let first = tokio::spawn(client().post(&app).body(FIRST).send());
        wait_for_waiter(&page, false).await;
        let next = tokio::spawn(client().post(&app).body("pairingCode=second").send());
        time::timeout(Duration::from_secs(2), async {
            while !page
                .0
                .lock()
                .unwrap()
                .handoff
                .as_ref()
                .is_some_and(|h| h.stage.receiver_count() >= 2)
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        page.pair_failed("https://www.youtube.com/tv?pairingCode=other&theme=m");
        if after_navigation {
            page.navigate(CANONICAL);
            page.page_ready(true);
            time::timeout(Duration::from_secs(2), async {
                while calls.lock().unwrap().len() < 2 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }
        page.pair_failed(RECEIPT);
        assert_eq!(first.await.unwrap().unwrap().status(), 503);
        assert_eq!(next.await.unwrap().unwrap().status(), 201);
        server.stop().await;
    }
}
