//! DIAL's HTTP presence and SSDP advertisement share the port of the bound listener.
//! Pairing requests are ordered independently of the Lounge controller lifecycle.

use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header,
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use socket2::{Domain, Socket, Type};
use std::{
    borrow::Cow,
    convert::Infallible,
    future::{pending, Future},
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};
use tokio::{
    io::Interest,
    net::{TcpListener, TcpStream, UdpSocket},
    sync::watch,
    task::{JoinHandle, JoinSet},
    time::{self, Instant},
};
use url::form_urlencoded;

const SERVICE: &str = "urn:dial-multiscreen-org:service:dial:1";
const GROUP: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 1900);
const APPLICATION: &str = "/dial/apps/YouTube";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const BODY_LIMIT: usize = 64 * 1024;

struct ThemeLaunch {
    url: String,
    canonical: String,
}

impl ThemeLaunch {
    fn from_parameters(parameters: &str) -> Option<Self> {
        let pairs = form_urlencoded::parse(parameters.as_bytes());
        let first = |name| pairs.clone().find(|(key, _)| key == name).map(|(_, v)| v);
        let theme = first("theme")?;
        if !matches!(theme.as_ref(), "cl" | "m") {
            return None;
        }
        let (key, code) = if let Some(code) = first("pairingCode").filter(|c| !c.is_empty()) {
            ("pairingCode", code)
        } else {
            (
                "reversePairingCode",
                first("reversePairingCode").filter(|c| !c.is_empty())?,
            )
        };
        let mut tail = form_urlencoded::Serializer::new(String::new());
        tail.append_pair("theme", &theme);
        for key in ["dialLaunch", "topic"] {
            if let Some(value) = first(key) {
                tail.append_pair(key, &value);
            }
        }
        let tail = tail.finish();
        let code_pair = form_urlencoded::Serializer::new(String::new())
            .append_pair(key, &code)
            .finish();
        let base = "https://www.youtube.com/tv?";
        Some(Self {
            url: format!("{base}{code_pair}&{tail}"),
            canonical: format!("{base}{tail}"),
        })
    }
}

#[derive(Clone, Copy)]
enum LaunchStage {
    ExpectingNavigation(Instant),
    Navigating(Instant),
    Registering(Instant),
    Ready,
    Rejected,
}

#[derive(PartialEq)]
enum HandoffResult {
    Ready,
    Available,
    Failed,
}

async fn wait_for_handoff(
    updates: &mut watch::Receiver<LaunchStage>,
    register: impl FnOnce() -> bool,
) -> HandoffResult {
    let mut register = Some(register);
    loop {
        let stage = *updates.borrow_and_update();
        let deadline = match stage {
            LaunchStage::Ready => return HandoffResult::Ready,
            LaunchStage::Rejected => return HandoffResult::Available,
            LaunchStage::Registering(until) => {
                if Instant::now() >= until || register.take().is_some_and(|send| !send()) {
                    return HandoffResult::Failed;
                }
                until
            }
            LaunchStage::ExpectingNavigation(until) | LaunchStage::Navigating(until) => until,
        };
        match time::timeout_at(deadline, updates.changed()).await {
            Ok(Ok(())) => continue,
            Err(_) if matches!(stage, LaunchStage::ExpectingNavigation(_)) => {
                return HandoffResult::Available
            }
            _ => return HandoffResult::Failed,
        }
    }
}

struct Handoff {
    launch: ThemeLaunch,
    stage: watch::Sender<LaunchStage>,
}

#[derive(Default)]
struct PageState {
    ready: bool,
    handoff: Option<Handoff>,
}

/// The WebView reports main-frame navigation and adapter readiness to this shared state.
#[derive(Clone, Default)]
pub struct DialPage(Arc<Mutex<PageState>>);

impl DialPage {
    pub fn navigate(&self, url: &str) {
        let mut page = self.0.lock().unwrap();
        let now = Instant::now();
        let was_ready = std::mem::take(&mut page.ready);
        if let Some(handoff) = &page.handoff {
            let expected = matches!(*handoff.stage.borrow(), LaunchStage::ExpectingNavigation(until) if now < until);
            if was_ready && expected && handoff.launch.canonical == url {
                handoff
                    .stage
                    .send_replace(LaunchStage::Navigating(now + Duration::from_secs(30)));
                return;
            }
        }
        page.handoff = None;
    }

    pub fn redirect(&self, url: &str) {
        let mut page = self.0.lock().unwrap();
        if page.handoff.as_ref().is_some_and(|h| {
            matches!(*h.stage.borrow(), LaunchStage::Navigating(_)) && h.launch.canonical != url
        }) {
            page.handoff = None;
        }
    }

    pub fn cancel_navigation(&self, url: &str) {
        let mut page = self.0.lock().unwrap();
        if page.handoff.as_ref().is_some_and(|h| {
            h.launch.canonical == url && matches!(*h.stage.borrow(), LaunchStage::Navigating(_))
        }) {
            page.handoff = None;
        }
    }

    pub fn clear_handoff(&self) {
        self.0.lock().unwrap().handoff = None;
    }

    /// The page adapter has handled this themed command without starting a navigation.
    pub fn pair_in_place(&self, url: &str) {
        self.pair_result(url, true);
    }

    pub fn pair_failed(&self, url: &str) {
        self.pair_result(url, false);
    }

    fn pair_result(&self, url: &str, registered: bool) {
        let mut page = self.0.lock().unwrap();
        if let Some(handoff) = &page.handoff {
            if handoff.launch.url == url
                && matches!(*handoff.stage.borrow(), LaunchStage::ExpectingNavigation(until) | LaunchStage::Registering(until) if Instant::now() < until)
            {
                handoff.stage.send_replace(if registered {
                    LaunchStage::Ready
                } else {
                    LaunchStage::Rejected
                });
                page.handoff = None;
            }
        }
    }

    pub fn page_ready(&self, supported: bool) {
        let mut page = self.0.lock().unwrap();
        page.ready = supported;
        if let Some(handoff) = &page.handoff {
            let stage = *handoff.stage.borrow();
            match stage {
                LaunchStage::Navigating(until) if supported && Instant::now() < until => {
                    handoff.stage.send_replace(LaunchStage::Registering(
                        Instant::now() + Duration::from_secs(5),
                    ));
                    return;
                }
                // Compatibility observations can upgrade an already-ready adapter before navigation.
                LaunchStage::ExpectingNavigation(_) | LaunchStage::Registering(_) if supported => {
                    return
                }
                _ => {}
            }
        }
        page.handoff = None;
    }

    pub fn is_running(&self) -> bool {
        let page = self.0.lock().unwrap();
        page.ready || page.handoff.as_ref().is_some_and(|h| {
            matches!(*h.stage.borrow(), LaunchStage::Navigating(until) if Instant::now() < until)
        })
    }

    /// Reserve this launch under the FIFO dispatch lock. Capture its receipt before the
    /// command enters WebKit, including when the page answers immediately.
    async fn prepare_launch(
        &self,
        parameters: &str,
    ) -> Result<Option<watch::Receiver<LaunchStage>>, ()> {
        let previous = self
            .0
            .lock()
            .unwrap()
            .handoff
            .as_ref()
            .map(|h| h.stage.subscribe());
        if let Some(mut previous) = previous {
            // An unanswered decision on the old, still-ready page need not strand later
            // controllers. Its own POST fails because it received no acknowledgement.
            if wait_for_handoff(&mut previous, || true).await == HandoffResult::Failed {
                return Err(());
            }
        }

        let mut page = self.0.lock().unwrap();
        if !page.ready {
            return Err(());
        }
        let Some(launch) = ThemeLaunch::from_parameters(parameters) else {
            page.handoff = None;
            return Ok(None);
        };
        let (stage, receipt) = watch::channel(LaunchStage::ExpectingNavigation(
            Instant::now() + Duration::from_secs(5),
        ));
        page.handoff = Some(Handoff { launch, stage });
        Ok(Some(receipt))
    }
}

// A closed HTTP connection discards its pending code, even when another caller is waiting
// for the same document. Its cleanup must never cancel a newer caller's reservation.
struct PendingPost<'a> {
    page: &'a DialPage,
    updates: watch::Receiver<LaunchStage>,
}

impl Drop for PendingPost<'_> {
    fn drop(&mut self) {
        let mut state = self.page.0.lock().unwrap();
        if state
            .handoff
            .as_ref()
            .is_some_and(|h| self.updates.same_channel(&h.stage.subscribe()))
        {
            state.handoff = None;
        }
    }
}

struct Receiver {
    shutdown: watch::Receiver<()>,
    description: String,
    page: DialPage,
    dispatch: Box<dyn Fn(String, bool) -> Result<(), String> + Send + Sync>,
    launch: tokio::sync::Mutex<()>,
}

pub struct DialServer {
    port: u16,
    shutdown: watch::Sender<()>,
    task: JoinHandle<()>,
}

impl DialServer {
    pub async fn start(
        uuid: &str,
        name: &str,
        port: u16,
        interface_name: &str,
        page: DialPage,
        dispatch: impl Fn(String, bool) -> Result<(), String> + Send + Sync + 'static,
    ) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await?;
        let port = listener.local_addr()?.port();
        let (shutdown, stopping) = watch::channel(());
        let receiver = Arc::new(Receiver {
            shutdown: stopping.clone(),
            description: format!("<?xml version=\"1.0\"?><root xmlns=\"urn:schemas-upnp-org:device-1-0\"><specVersion><major>1</major><minor>0</minor></specVersion><device><deviceType>urn:dial-multiscreen-org:device:dial:1</deviceType><friendlyName>{}</friendlyName><manufacturer>YouTubeTV contributors</manufacturer><modelName>YouTubeTV</modelName><UDN>uuid:{}</UDN></device></root>", xml_text(name), xml_text(uuid)),
            page,
            dispatch: Box::new(dispatch),
            launch: tokio::sync::Mutex::new(()),
        });
        let uuid = uuid.to_owned();
        let interface_name = interface_name.to_owned();
        let task = tokio::spawn(async move {
            tokio::join!(
                serve_http(listener, receiver, stopping.clone()),
                discover(&interface_name, &uuid, port, stopping),
            );
        });
        Ok(Self {
            port,
            shutdown,
            task,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn stop(self) -> impl Future<Output = ()> {
        drop(self.shutdown);
        async move {
            if let Err(error) = self.task.await {
                eprintln!("DIAL shutdown: {error}");
            }
        }
    }
}

fn xml_text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn allowed_origin(origin: &str) -> bool {
    let origin = origin.to_ascii_lowercase();
    if let Some(package) = origin.strip_prefix("package:") {
        return package.starts_with(|c: char| c.is_ascii_alphanumeric())
            && package
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    }
    let Some(host) = origin.strip_prefix("https://") else {
        return false;
    };
    let host = host.strip_suffix(":443").unwrap_or(host);
    host == "youtube.com"
        || host.strip_suffix(".youtube.com").is_some_and(|prefix| {
            prefix.split('.').all(|label| {
                label.starts_with(|c: char| c.is_ascii_alphanumeric())
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        })
}

async fn serve_http(
    listener: TcpListener,
    receiver: Arc<Receiver>,
    mut shutdown: watch::Receiver<()>,
) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = shutdown.changed() => break,
            Some(result) = connections.join_next() => {
                if let Err(error) = result { eprintln!("DIAL connection: {error}"); }
            }
            result = listener.accept(), if connections.len() < 128 => match result {
                Ok((socket, _)) => {
                    let receiver = Arc::clone(&receiver);
                    connections.spawn(async move {
                        if let Err(error) = serve_connection(socket, receiver).await {
                            eprintln!("DIAL connection: {error}");
                        }
                    });
                }
                Err(error) => {
                    eprintln!("DIAL accept: {error}");
                    time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }
    connections.shutdown().await;
}

async fn serve_connection(socket: TcpStream, receiver: Arc<Receiver>) -> io::Result<()> {
    // Reply using the address the controller actually reached, independent of Host or route changes.
    let local = socket.local_addr()?;
    let socket = socket.into_std()?;
    let close_events = TcpStream::from_std(socket.try_clone()?)?;
    let connection = TcpStream::from_std(socket)?;
    let http = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(REQUEST_TIMEOUT)
        .max_buf_size(16 * 1024)
        .serve_connection(
            TokioIo::new(connection),
            service_fn(|request| async {
                Ok::<_, Infallible>(receiver.handle(request, local).await)
            }),
        );
    tokio::select! {
        biased;
        // Linux reports peer hangup to priority waiters even with unread pipelined bytes.
        // Hyper alone stops polling for EOF while another request is buffered.
        _ = close_events.ready(Interest::PRIORITY) => {}
        _ = http => {}
    }
    Ok(())
}

impl Receiver {
    async fn launch(&self, parameters: String) -> bool {
        let receipt = {
            let _order = self.launch.lock().await;
            let Ok(receipt) = self.page.prepare_launch(&parameters).await else {
                return false;
            };
            let receipt = receipt.map(|updates| PendingPost {
                page: &self.page,
                updates,
            });
            if self.shutdown.has_changed().is_err() {
                return false;
            }
            if let Err(error) = (self.dispatch)(parameters.clone(), false) {
                eprintln!("DIAL page command: {error}");
                return false;
            }
            receipt
        };
        // A sender may poll Google before its DIAL response. Only the live HTTP request
        // releases its code for native registration once the selected document is ready.
        if let Some(mut receipt) = receipt {
            let register =
                || self.shutdown.has_changed().is_ok() && (self.dispatch)(parameters, true).is_ok();
            if wait_for_handoff(&mut receipt.updates, register).await != HandoffResult::Ready {
                return false;
            }
        }
        self.shutdown.has_changed().is_ok()
    }

    async fn handle(&self, request: Request<Incoming>, local: SocketAddr) -> Response<Full<Bytes>> {
        let mut reply = Response::builder();
        let mut origins = request.headers().get_all(header::ORIGIN).iter();
        if let Some(origin) = origins.next() {
            if origins.next().is_some() || !origin.to_str().is_ok_and(allowed_origin) {
                return reply
                    .status(StatusCode::FORBIDDEN)
                    .body(Full::default())
                    .unwrap();
            }
            reply = reply
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone())
                .header(header::VARY, "Origin");
        }
        reply = reply
            .header(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Application-URL, Location",
            )
            .header(header::CACHE_CONTROL, "no-store");
        let path = request.uri().path();
        let base = format!("http://{local}");
        let mut body = Bytes::new();
        let status = match (request.method(), path) {
            (&Method::OPTIONS, _) => {
                reply = reply
                    .header(
                        header::ACCESS_CONTROL_ALLOW_METHODS,
                        "GET, HEAD, POST, OPTIONS",
                    )
                    .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Content-Type");
                StatusCode::NO_CONTENT
            }
            (&Method::GET | &Method::HEAD, "/description.xml" | APPLICATION) => {
                let xml: Cow<'_, str> = if path == "/description.xml" {
                    reply = reply.header("Application-URL", format!("{base}/dial/apps/"));
                    Cow::Borrowed(&self.description)
                } else {
                    let state = if self.page.is_running() {
                        "<state>running</state><link rel=\"run\" href=\"run\"/>"
                    } else {
                        "<state>stopped</state>"
                    };
                    Cow::Owned(format!("<?xml version=\"1.0\"?><service xmlns=\"urn:dial-multiscreen-org:schemas:dial\" dialVer=\"1.7\"><name>YouTube</name><options allowStop=\"false\"/>{state}</service>"))
                };
                reply = reply
                    .header(header::CONTENT_TYPE, "application/xml; charset=utf-8")
                    .header(header::CONTENT_LENGTH, xml.len());
                if request.method() == Method::GET {
                    body = Bytes::from(xml.into_owned());
                }
                StatusCode::OK
            }
            (&Method::POST, APPLICATION) => {
                let result = time::timeout(
                    REQUEST_TIMEOUT,
                    Limited::new(request.into_body(), BODY_LIMIT).collect(),
                )
                .await;
                match result {
                    Err(_) => StatusCode::REQUEST_TIMEOUT,
                    Ok(Err(error)) if error.is::<LengthLimitError>() => {
                        StatusCode::PAYLOAD_TOO_LARGE
                    }
                    Ok(Err(_)) => StatusCode::BAD_REQUEST,
                    Ok(Ok(collected)) => {
                        let data = collected.to_bytes();
                        let form = String::from_utf8_lossy(&data);
                        let pairs = form_urlencoded::parse(
                            form.strip_prefix('?').unwrap_or(&form).as_bytes(),
                        );
                        let parameters = form_urlencoded::Serializer::new(String::new())
                            .extend_pairs(pairs)
                            .finish();
                        if self.launch(parameters).await {
                            reply =
                                reply.header(header::LOCATION, format!("{base}{APPLICATION}/run"));
                            StatusCode::CREATED
                        } else {
                            StatusCode::SERVICE_UNAVAILABLE
                        }
                    }
                }
            }
            (&Method::DELETE, path) if path.starts_with(APPLICATION) => {
                reply = reply.header(header::ALLOW, "GET, HEAD, POST, OPTIONS");
                StatusCode::METHOD_NOT_ALLOWED
            }
            _ => StatusCode::NOT_FOUND,
        };
        reply.status(status).body(Full::new(body)).unwrap()
    }
}

fn local_address(interface: &str) -> io::Result<Option<Ipv4Addr>> {
    if !interface.is_empty() {
        return Ok(if_addrs::get_if_addrs()?.into_iter().find_map(|address| {
            if address.name == interface && !address.is_loopback() {
                if let IpAddr::V4(ip) = address.ip() {
                    return Some(ip);
                }
            }
            None
        }));
    }
    // A connected UDP socket asks the kernel for its multicast route without sending a packet.
    let route = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
    route.connect(GROUP)?;
    match route.local_addr()?.ip() {
        IpAddr::V4(ip) if !ip.is_unspecified() && !ip.is_loopback() => Ok(Some(ip)),
        _ => Ok(None),
    }
}

struct Advertisement {
    socket: UdpSocket,
    address: Ipv4Addr,
    headers: String,
}

impl Advertisement {
    fn open(address: Ipv4Addr, uuid: &str, port: u16) -> io::Result<Self> {
        let socket = Socket::new(Domain::IPV4, Type::DGRAM, None)?;
        socket.set_reuse_address(true)?;
        socket.bind(&SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, GROUP.port()).into())?;
        // Linux otherwise delivers packets joined on other interfaces by unrelated SSDP services.
        socket.set_multicast_all_v4(false)?;
        socket.join_multicast_v4(GROUP.ip(), &address)?;
        socket.set_multicast_if_v4(&address)?;
        socket.set_multicast_ttl_v4(4)?;
        socket.set_nonblocking(true)?;
        let headers = format!("USN: uuid:{uuid}::{SERVICE}\r\nLOCATION: http://{address}:{port}/description.xml\r\nCACHE-CONTROL: max-age=1800\r\nSERVER: YouTubeTV/3 UPnP/1.1 DIAL/1.7\r\n");
        Ok(Self {
            socket: UdpSocket::from_std(socket.into())?,
            address,
            headers,
        })
    }

    async fn notify(&self, subtype: &str) {
        let packet = format!(
            "NOTIFY * HTTP/1.1\r\nHOST: {GROUP}\r\nNT: {SERVICE}\r\nNTS: ssdp:{subtype}\r\n{}\r\n",
            self.headers
        );
        if let Err(error) = self.socket.send_to(packet.as_bytes(), GROUP).await {
            eprintln!("DIAL SSDP notification: {error}");
        }
    }

    async fn respond(&self, sender: SocketAddr) -> io::Result<()> {
        let date = httpdate::fmt_http_date(SystemTime::now());
        let reply = format!(
            "HTTP/1.1 200 OK\r\nST: {SERVICE}\r\nEXT:\r\nDATE: {date}\r\n{}\r\n",
            self.headers
        );
        self.socket.send_to(reply.as_bytes(), sender).await?;
        Ok(())
    }
}

fn searches_for_dial(packet: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(packet) else {
        return false;
    };
    let mut lines = text.lines();
    if !lines
        .next()
        .is_some_and(|line| line.eq_ignore_ascii_case("M-SEARCH * HTTP/1.1"))
    {
        return false;
    }
    lines.take_while(|line| !line.is_empty()).any(|line| {
        line.split_once(':').is_some_and(|(key, value)| {
            key.eq_ignore_ascii_case("st")
                && [SERVICE, "ssdp:all"]
                    .iter()
                    .any(|st| value.trim().eq_ignore_ascii_case(st))
        })
    })
}

async fn discover(interface: &str, uuid: &str, port: u16, mut shutdown: watch::Receiver<()>) {
    let mut advert: Option<Advertisement> = None;
    let mut refresh = time::interval(Duration::from_secs(15));
    let mut broadcast = time::interval(Duration::from_secs(10));
    let mut packet = [0; 8193];
    loop {
        tokio::select! {
            biased;
            _ = shutdown.changed() => break,
            _ = refresh.tick() => {
                let address = match local_address(interface) {
                    Ok(address) => address,
                    Err(error) => { eprintln!("DIAL route: {error}"); None }
                };
                if address == advert.as_ref().map(|ad| ad.address) { continue; }
                if let Some(old) = advert.take() { old.notify("byebye").await; }
                if let Some(ip) = address {
                    match Advertisement::open(ip, uuid, port) {
                        Ok(new) => {
                            new.notify("byebye").await;
                            new.notify("alive").await;
                            advert = Some(new);
                            broadcast.reset();
                        }
                        Err(error) => eprintln!("DIAL multicast: {error}"),
                    }
                }
            }
            _ = broadcast.tick() => {
                if let Some(ad) = &advert { ad.notify("alive").await; }
            }
            datagram = async {
                match &advert {
                    Some(ad) => ad.socket.recv_from(&mut packet).await,
                    None => pending().await,
                }
            } => match datagram {
                Ok((length, sender)) if length < packet.len() && searches_for_dial(&packet[..length]) => {
                    if let Some(ad) = &advert {
                        if let Err(error) = ad.respond(sender).await { eprintln!("DIAL search response: {error}"); }
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    eprintln!("DIAL multicast receive: {error}");
                    advert = None;
                }
            }
        }
    }
    if let Some(ad) = advert {
        ad.notify("byebye").await;
    }
}

#[cfg(test)]
mod tests;
