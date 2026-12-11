use super::*;
use tokio::{io::AsyncWriteExt, sync::mpsc};

const UUID: &str = "5a9c8b32-0ca3-4f75-bb1e-e7b4bd14c516";
const MUSIC: &str = "pairingCode=one&theme=m&dialLaunch=watch&topic=music";
const MUSIC_URL: &str = "https://www.youtube.com/tv?topic=music&theme=m&dialLaunch=watch#/";

async fn receiver(
    page: DialPage,
    dispatch: impl Fn(&LaunchDelivery) -> Result<(), String> + Send + Sync + 'static,
) -> DialServer {
    DialServer::listen(UUID, "<TV> & friends", page, dispatch, false)
        .await
        .unwrap()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

fn application(server: &DialServer) -> String {
    format!("http://127.0.0.1:{}{APPLICATION}", server.port())
}

fn ready_page() -> DialPage {
    let page = DialPage::default();
    page.commit(Some(1), "https://www.youtube.com/tv");
    page.page_ready(1);
    page
}

async fn recording_receiver(
    page: DialPage,
) -> (DialServer, mpsc::UnboundedReceiver<LaunchDelivery>) {
    let (send, receive) = mpsc::unbounded_channel();
    let server = receiver(page, move |delivery| {
        send.send(LaunchDelivery {
            document: delivery.document,
            id: delivery.id.clone(),
            parameters: delivery.parameters.clone(),
            confirm_only: delivery.confirm_only,
        })
        .map_err(|error| error.to_string())
    })
    .await;
    (server, receive)
}

fn post(app: &str, body: &'static str) -> JoinHandle<StatusCode> {
    let app = app.to_owned();
    tokio::spawn(async move { client().post(app).body(body).send().await.unwrap().status() })
}

async fn delivered(calls: &mut mpsc::UnboundedReceiver<LaunchDelivery>) -> LaunchDelivery {
    time::timeout(Duration::from_secs(2), calls.recv())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn phone_reads_identity_and_live_state_and_launches_with_the_bound_port() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&calls);
    let page = DialPage::default();
    let server = receiver(page.clone(), {
        let page = page.clone();
        move |delivery| {
            record.lock().unwrap().push(delivery.parameters.clone());
            page.pair_result(delivery.document, &delivery.id, true);
            Ok(())
        }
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
    page.commit(Some(1), "https://www.youtube.com/tv");
    page.page_ready(1);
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
        &["pairingCode=hello+world"]
    );
    server.stop().await;
    assert!(client.get(&app).send().await.is_err());
}

#[tokio::test]
async fn discovery_and_launch_accept_native_and_youtube_origins() {
    let page = DialPage::default();
    page.commit(Some(1), "https://www.youtube.com/tv");
    page.page_ready(1);
    let server = receiver(page, |_| Ok(())).await;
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
async fn launch_receipts_require_the_matching_document_and_code_and_dedupe_retries() {
    let page = ready_page();
    let (server, mut calls) = recording_receiver(page.clone()).await;
    let app = application(&server);
    let first = post(&app, "pairingCode=one");
    let delivery = delivered(&mut calls).await;
    page.pair_result(0, &delivery.id, true);
    page.pair_result(1, "other", true);
    assert!(!first.is_finished());
    page.pair_result(1, &delivery.id, true);
    assert_eq!(first.await.unwrap(), StatusCode::CREATED);
    assert_eq!(
        post(&app, "pairingCode=one").await.unwrap(),
        StatusCode::CREATED
    );
    assert!(calls.try_recv().is_err());

    let second = post(&app, "pairingCode=two&theme=cl");
    let delivery = delivered(&mut calls).await;
    page.pair_result(1, &delivery.id, false);
    assert_eq!(second.await.unwrap(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(page.is_running());
    assert_eq!(
        post(&app, "pairingCode=three&theme=other").await.unwrap(),
        StatusCode::BAD_REQUEST
    );
    assert!(calls.try_recv().is_err());
    server.stop().await;
}

#[tokio::test]
async fn concurrent_launches_wait_for_the_selected_theme_and_original_registration() {
    let page = ready_page();
    let (server, mut calls) = recording_receiver(page.clone()).await;
    let app = application(&server);
    let first = post(&app, MUSIC);
    let delivery = delivered(&mut calls).await;
    assert!(!delivery.confirm_only);
    page.navigate();
    let second = post(&app, "pairingCode=two&theme=m");
    assert!(!page.is_running());
    page.commit(Some(2), MUSIC_URL);
    page.page_ready(1);
    assert!(calls.try_recv().is_err());
    page.page_ready(2);
    let registration = delivered(&mut calls).await;
    assert!(registration.confirm_only);
    assert_eq!(registration.document, 2);
    assert_eq!(registration.id, delivery.id);
    assert_eq!(registration.parameters, MUSIC);
    page.pair_result(1, &delivery.id, true);
    assert!(calls.try_recv().is_err());
    page.pair_result(2, &delivery.id, true);
    assert_eq!(first.await.unwrap(), StatusCode::CREATED);
    let delivery = delivered(&mut calls).await;
    assert_eq!(delivery.document, 2);
    assert!(!delivery.confirm_only);
    page.pair_result(2, &delivery.id, true);
    assert_eq!(second.await.unwrap(), StatusCode::CREATED);
    server.stop().await;
}

#[tokio::test]
async fn redirected_theme_launch_does_not_send_a_code_to_a_different_document() {
    let page = ready_page();
    let (server, mut calls) = recording_receiver(page.clone()).await;
    let app = application(&server);
    let first = post(&app, MUSIC);
    delivered(&mut calls).await;
    page.navigate();
    page.commit(None, "https://accounts.google.com/");
    assert_eq!(first.await.unwrap(), StatusCode::SERVICE_UNAVAILABLE);
    page.commit(Some(2), MUSIC_URL);
    page.page_ready(2);
    assert!(calls.try_recv().is_err());
    let resubmitted = post(&app, MUSIC);
    let delivery = delivered(&mut calls).await;
    assert!(!delivery.confirm_only);
    page.pair_result(2, &delivery.id, true);
    assert_eq!(resubmitted.await.unwrap(), StatusCode::CREATED);
    server.stop().await;
}

#[tokio::test]
async fn disconnect_during_navigation_discards_the_pending_receipt() {
    let page = ready_page();
    let (server, mut calls) = recording_receiver(page.clone()).await;
    let app = application(&server);
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, server.port()))
        .await
        .unwrap();
    stream
        .write_all(
            format!(
        "POST {APPLICATION} HTTP/1.1\r\nHost: localhost\r\nContent-Length: {}\r\n\r\n{MUSIC}",
        MUSIC.len()
    )
            .as_bytes(),
        )
        .await
        .unwrap();
    delivered(&mut calls).await;
    page.navigate();
    drop(stream);
    time::timeout(Duration::from_secs(2), async {
        while page.0.lock().unwrap().handoff.is_some() {
            time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    page.commit(Some(2), MUSIC_URL);
    page.page_ready(2);
    assert!(calls.try_recv().is_err());

    let second = post(&app, "pairingCode=two&theme=m");
    let pending = delivered(&mut calls).await;
    page.pair_result(2, &pending.id, true);
    assert_eq!(second.await.unwrap(), StatusCode::CREATED);

    // Shutdown also completes a waiting launch without a synthetic receipt.
    let stopped =
        tokio::spawn(async move { client().post(app).body("pairingCode=three").send().await });
    delivered(&mut calls).await;
    server.stop().await;
    let response = stopped.await.unwrap();
    assert!(response.is_err() || response.unwrap().status() == StatusCode::SERVICE_UNAVAILABLE);
    assert!(page.0.lock().unwrap().handoff.is_none());
}
