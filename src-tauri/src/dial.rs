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

const REGISTRATION_TIMEOUT: Duration = Duration::from_secs(8);
const THEME_TIMEOUT: Duration = Duration::from_secs(20);
const RECEIPT_LIFETIME: Duration = Duration::from_secs(30);
const RECEIPT_LIMIT: usize = 32;

struct PairingLaunch {
    parameters: String,
}

impl PairingLaunch {
    fn parse(parameters: &str) -> Option<Self> {
        let pairs = form_urlencoded::parse(parameters.as_bytes());
        let first = |name| pairs.clone().find(|(key, _)| key == name).map(|(_, v)| v);
        let theme = first("theme");
        if theme
            .as_deref()
            .is_some_and(|theme| !matches!(theme, "cl" | "m"))
        {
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

        let mut parameters = form_urlencoded::Serializer::new(String::new());
        parameters.append_pair(key, &code);
        if let Some(theme) = &theme {
            parameters.append_pair("theme", theme);
        }
        for key in ["dialLaunch", "topic"] {
            if let Some(value) = first(key) {
                parameters.append_pair(key, &value);
            }
        }
        let parameters = parameters.finish();
        Some(Self { parameters })
    }

    fn matches_document(&self, url: &str) -> bool {
        let Ok(url) = url::Url::parse(url) else {
            return false;
        };
        if url.scheme() != "https"
            || url.host_str() != Some("www.youtube.com")
            || url.path() != "/tv"
            || url.port().is_some()
        {
            return false;
        }
        let mut target: Vec<_> = url.query_pairs().collect();
        let mut launch: Vec<_> = form_urlencoded::parse(self.parameters.as_bytes()).collect();
        target.sort_unstable();
        launch.sort_unstable();
        if target == launch {
            return true;
        }

        // Google redirects one-time launch data out of the URL. The new
        // document still registers the code. Its separate receipt proves that
        // side effect even though the committed URL only holds the theme.
        launch.retain(|(key, _)| !matches!(key.as_ref(), "pairingCode" | "reversePairingCode"));
        target == launch
    }
}

#[derive(Clone, Copy)]
enum LaunchStage {
    Dispatched(Instant),
    Navigating(Instant),
    Registering { document: u32, deadline: Instant },
    Registered,
    Rejected,
}

struct Handoff {
    id: String,
    launch: PairingLaunch,
    stage: watch::Sender<LaunchStage>,
}

#[derive(Default)]
struct PageState {
    document: Option<u32>,
    ready: bool,
    loading: bool,
    handoff: Option<Handoff>,
    receipts: std::collections::VecDeque<(String, Instant)>,
}

/// The WebView reports main-frame navigation and document readiness here.
#[derive(Clone, Default)]
pub struct DialPage(Arc<Mutex<PageState>>);

impl DialPage {
    pub fn navigate(&self) {
        let mut page = self.0.lock().unwrap();
        page.loading = true;
        let now = Instant::now();
        if let Some(handoff) = &page.handoff {
            let stage = *handoff.stage.borrow();
            match stage {
                LaunchStage::Dispatched(deadline) if now < deadline => {
                    handoff
                        .stage
                        .send_replace(LaunchStage::Navigating(now + THEME_TIMEOUT));
                    return;
                }
                LaunchStage::Navigating(deadline) if now < deadline => return,
                _ => {}
            }
        }
        page.handoff = None;
    }

    pub fn cancel_navigation(&self) {
        let mut page = self.0.lock().unwrap();
        if page.loading {
            page.loading = false;
            page.handoff = None;
        }
    }

    pub fn commit(&self, document: Option<u32>, url: &str) {
        let mut page = self.0.lock().unwrap();
        page.document = document;
        page.ready = false;
        page.loading = false;
        page.receipts.clear();
        // Only a committed main-frame destination can release a retained code.
        if page.handoff.as_ref().is_some_and(|handoff| {
            document.is_none()
                || !handoff.launch.matches_document(url)
                || !matches!(*handoff.stage.borrow(), LaunchStage::Navigating(_))
        }) {
            eprintln!("DIAL launch document changed before registration could be confirmed");
            page.handoff = None;
        }
    }

    pub fn offline(&self) {
        let mut page = self.0.lock().unwrap();
        page.document = None;
        page.ready = false;
        page.loading = false;
        page.handoff = None;
        page.receipts.clear();
    }

    pub fn document(&self) -> Option<u32> {
        self.0.lock().unwrap().document
    }

    pub(crate) fn ready_document(&self) -> Option<u32> {
        let page = self.0.lock().unwrap();
        if page.ready && !page.loading {
            page.document
        } else {
            None
        }
    }

    pub fn page_ready(&self, document: u32) -> bool {
        let mut page = self.0.lock().unwrap();
        if page.document != Some(document) || page.loading {
            return false;
        }
        page.ready = true;
        let now = Instant::now();
        if let Some(handoff) = &page.handoff {
            if matches!(*handoff.stage.borrow(), LaunchStage::Navigating(deadline) if now < deadline)
            {
                handoff.stage.send_replace(LaunchStage::Registering {
                    document,
                    deadline: now + REGISTRATION_TIMEOUT,
                });
            }
        }
        true
    }

    pub fn pair_result(&self, document: u32, id: &str, registered: bool) -> bool {
        let mut page = self.0.lock().unwrap();
        if page.document != Some(document) {
            return false;
        }
        let now = Instant::now();
        let Some(handoff) = page.handoff.as_ref().filter(|handoff| {
            handoff.id == id && matches!(*handoff.stage.borrow(),
                LaunchStage::Dispatched(deadline) | LaunchStage::Registering { deadline, .. } if now < deadline)
        }) else { return false; };
        handoff.stage.send_replace(if registered {
            LaunchStage::Registered
        } else {
            LaunchStage::Rejected
        });
        if registered {
            let parameters = handoff.launch.parameters.clone();
            if page.receipts.len() == RECEIPT_LIMIT {
                page.receipts.pop_front();
            }
            page.receipts
                .push_back((parameters, now + RECEIPT_LIFETIME));
        }
        page.handoff = None;
        true
    }

    pub fn is_running(&self) -> bool {
        let page = self.0.lock().unwrap();
        page.ready && !page.loading
    }

    /// The caller serializes launches, including their upstream result. Publish
    /// the receipt before the command enters WebKit.
    fn reserve(&self, launch: PairingLaunch) -> Option<Reservation<'_>> {
        let mut page = self.0.lock().unwrap();
        let document = page.document.filter(|_| page.ready && !page.loading)?;
        let now = Instant::now();
        page.receipts.retain(|(_, expires)| now < *expires);
        if page
            .receipts
            .iter()
            .any(|(parameters, _)| parameters == &launch.parameters)
        {
            return Some(Reservation::Registered);
        }
        let id = uuid::Uuid::new_v4().to_string();
        let delivery = LaunchDelivery {
            document,
            id: id.clone(),
            parameters: launch.parameters.clone(),
            confirm_only: false,
        };
        let (stage, updates) = watch::channel(LaunchStage::Dispatched(now + REGISTRATION_TIMEOUT));
        page.handoff = Some(Handoff { id, launch, stage });
        Some(Reservation::Pending(PendingPost {
            page: self,
            delivery,
            updates,
        }))
    }
}

pub struct LaunchDelivery {
    pub document: u32,
    pub id: String,
    pub parameters: String,
    pub confirm_only: bool,
}

enum Reservation<'a> {
    Registered,
    Pending(PendingPost<'a>),
}

struct PendingPost<'a> {
    page: &'a DialPage,
    delivery: LaunchDelivery,
    updates: watch::Receiver<LaunchStage>,
}

impl PendingPost<'_> {
    async fn wait(mut self, receiver: &Receiver) -> bool {
        let send = |delivery: &LaunchDelivery| {
            if receiver.shutdown.has_changed().is_err() {
                return false;
            }
            if let Err(error) = (receiver.dispatch)(delivery) {
                eprintln!("DIAL page command: {error}");
                return false;
            }
            true
        };
        if !send(&self.delivery) {
            return false;
        }
        loop {
            let stage = *self.updates.borrow_and_update();
            let deadline = match stage {
                LaunchStage::Registered => return receiver.shutdown.has_changed().is_ok(),
                LaunchStage::Rejected => return false,
                LaunchStage::Dispatched(deadline) | LaunchStage::Navigating(deadline) => deadline,
                LaunchStage::Registering { document, deadline } => {
                    if Instant::now() >= deadline {
                        return false;
                    }
                    if !self.delivery.confirm_only {
                        self.delivery.document = document;
                        self.delivery.confirm_only = true;
                        if !send(&self.delivery) {
                            return false;
                        }
                    }
                    deadline
                }
            };
            if !matches!(
                time::timeout_at(deadline, self.updates.changed()).await,
                Ok(Ok(()))
            ) {
                return false;
            }
        }
    }
}

// A closed HTTP connection discards its pending receipt. An already-delivered
// startup request can still reach Google, and its reply cannot complete a later POST.
impl Drop for PendingPost<'_> {
    fn drop(&mut self) {
        let mut page = self.page.0.lock().unwrap();
        if page
            .handoff
            .as_ref()
            .is_some_and(|handoff| handoff.id == self.delivery.id)
        {
            page.handoff = None;
        }
    }
}

struct Receiver {
    shutdown: watch::Receiver<()>,
    description: String,
    page: DialPage,
    dispatch: Box<dyn Fn(&LaunchDelivery) -> Result<(), String> + Send + Sync>,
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
        page: DialPage,
        dispatch: impl Fn(&LaunchDelivery) -> Result<(), String> + Send + Sync + 'static,
    ) -> io::Result<Self> {
        Self::listen(uuid, name, page, dispatch, true).await
    }

    async fn listen(
        uuid: &str,
        name: &str,
        page: DialPage,
        dispatch: impl Fn(&LaunchDelivery) -> Result<(), String> + Send + Sync + 'static,
        advertise: bool,
    ) -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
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
        let task = tokio::spawn(async move {
            let discovery = async {
                if advertise {
                    discover(&uuid, port, stopping.clone()).await;
                }
            };
            tokio::join!(serve_http(listener, receiver, stopping.clone()), discovery);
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
    async fn launch(&self, parameters: &str) -> StatusCode {
        let launch = if parameters.is_empty() {
            None
        } else if let Some(launch) = PairingLaunch::parse(parameters) {
            Some(launch)
        } else {
            return StatusCode::BAD_REQUEST;
        };
        let Ok(_order) = time::timeout(REQUEST_TIMEOUT, self.launch.lock()).await else {
            return StatusCode::SERVICE_UNAVAILABLE;
        };
        let accepted = if self.shutdown.has_changed().is_err() {
            false
        } else if let Some(launch) = launch {
            match self.page.reserve(launch) {
                Some(Reservation::Registered) => true,
                Some(Reservation::Pending(pending)) => pending.wait(self).await,
                None => false,
            }
        } else {
            self.page.is_running()
        };
        if accepted {
            StatusCode::CREATED
        } else {
            eprintln!("DIAL launch unavailable: no confirmed registration or ready page");
            StatusCode::SERVICE_UNAVAILABLE
        }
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
                        let status = self.launch(form.strip_prefix('?').unwrap_or(&form)).await;
                        if status == StatusCode::CREATED {
                            reply =
                                reply.header(header::LOCATION, format!("{base}{APPLICATION}/run"));
                        }
                        status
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

fn local_address() -> io::Result<Option<Ipv4Addr>> {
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

async fn discover(uuid: &str, port: u16, mut shutdown: watch::Receiver<()>) {
    let mut advert: Option<Advertisement> = None;
    let mut refresh = time::interval(Duration::from_secs(15));
    let mut broadcast = time::interval(Duration::from_secs(10));
    let mut packet = [0; 8193];
    loop {
        tokio::select! {
            biased;
            _ = shutdown.changed() => break,
            _ = refresh.tick() => {
                let address = match local_address() {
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
