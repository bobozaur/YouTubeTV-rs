use std::{
    env, fmt, fs,
    future::Future,
    io::{self, ErrorKind},
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    str::FromStr,
    sync::Arc,
    time::Duration,
};

use serde::{de::IntoDeserializer, Deserialize, Serialize};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::oneshot,
    task::{JoinHandle, JoinSet},
    time::timeout,
};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    Show,
    Hide,
    Play,
    Pause,
    TvOn,
    TvOff,
    Status,
    Quit,
}

impl Action {
    pub const USAGE: &'static str = "show|hide|play|pause|tv-on|tv-off|status|quit";

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Show => "show",
            Self::Hide => "hide",
            Self::Play => "play",
            Self::Pause => "pause",
            Self::TvOn => "tv-on",
            Self::TvOff => "tv-off",
            Self::Status => "status",
            Self::Quit => "quit",
        }
    }

    fn deadline(self, ordinary_seconds: u64) -> Duration {
        Duration::from_secs(match self {
            Self::TvOn | Self::TvOff => 65,
            _ => ordinary_seconds,
        })
    }
}

impl FromStr for Action {
    type Err = &'static str;

    fn from_str(action: &str) -> Result<Self, Self::Err> {
        let input: serde::de::value::StrDeserializer<'_, serde::de::value::Error> =
            action.into_deserializer();
        Self::deserialize(input).map_err(|_| "Unknown action")
    }
}

#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Reply {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ready: Option<bool>,
}

impl Reply {
    pub fn success(ready: bool) -> Self {
        Self {
            ok: true,
            error: None,
            ready: Some(ready),
        }
    }

    pub fn failure(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(error.into()),
            ready: None,
        }
    }
}

fn user_id() -> u32 {
    // SAFETY: getuid reads the calling process's real UID and takes no pointers.
    unsafe { libc::getuid() }
}

pub fn socket_path() -> io::Result<PathBuf> {
    let uid = user_id();
    let runtime = env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(format!("/run/user/{uid}")));
    let owned_directory = |directory: &Path| {
        fs::symlink_metadata(directory).is_ok_and(|info| info.is_dir() && info.uid() == uid)
    };
    if owned_directory(&runtime) {
        return Ok(runtime.join("youtube-tv.sock"));
    }

    let directory = env::home_dir()
        .ok_or_else(|| io::Error::other("Private control directory is unavailable"))?
        .join(".cache/YouTubeTV-runtime");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&directory)?;
    if !owned_directory(&directory) {
        return Err(io::Error::other("Private control directory is unavailable"));
    }
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))?;
    Ok(directory.join("control.sock"))
}

struct SocketPath {
    path: PathBuf,
    device: u64,
    inode: u64,
}

impl SocketPath {
    fn owned(path: &Path) -> io::Result<Self> {
        let info = fs::symlink_metadata(path)?;
        if !info.file_type().is_socket() || info.uid() != user_id() {
            return Err(io::Error::new(
                ErrorKind::AlreadyExists,
                "Control path is occupied by another file",
            ));
        }
        Ok(Self {
            path: path.to_owned(),
            device: info.dev(),
            inode: info.ino(),
        })
    }

    fn remove(&self) -> io::Result<()> {
        match Self::owned(&self.path) {
            Ok(current) if (self.device, self.inode) == (current.device, current.inode) => {
                fs::remove_file(&self.path)
            }
            Ok(_) => Ok(()),
            Err(error)
                if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::AlreadyExists) =>
            {
                Ok(())
            }
            Err(error) => Err(error),
        }
    }
}

struct BoundSocket(SocketPath);

impl Drop for BoundSocket {
    fn drop(&mut self) {
        let _ = self.0.remove();
    }
}

pub struct ControlServer {
    shutdown: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

impl ControlServer {
    pub async fn start<F, Fut>(handler: F) -> io::Result<Self>
    where
        F: Fn(Action) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Reply> + Send + 'static,
    {
        Self::start_at(&socket_path()?, handler).await
    }

    async fn start_at<F, Fut>(path: &Path, handler: F) -> io::Result<Self>
    where
        F: Fn(Action) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Reply> + Send + 'static,
    {
        // Serialize the stale check, unlink and bind across concurrent starts.
        // Lock the existing user directory so a failed start leaves no lock file.
        let directory = fs::File::open(path.parent().unwrap_or_else(|| Path::new(".")))?;
        directory.try_lock().map_err(io::Error::from)?;
        let listener = match UnixListener::bind(path) {
            Ok(listener) => listener,
            Err(error) if error.kind() == ErrorKind::AddrInUse => {
                let stale = SocketPath::owned(path)?;
                // A failed probe must identify a stale endpoint, not a busy listener.
                match timeout(Duration::from_secs(1), UnixStream::connect(path)).await {
                    Ok(Err(probe)) if probe.kind() == ErrorKind::ConnectionRefused => {
                        stale.remove()?;
                        UnixListener::bind(path)?
                    }
                    _ => return Err(error),
                }
            }
            Err(error) => return Err(error),
        };
        let socket = BoundSocket(SocketPath::owned(path)?);
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        drop(directory);

        let (shutdown, mut stopping) = oneshot::channel();
        let handler = Arc::new(handler);
        let task = tokio::spawn(async move {
            let mut clients = JoinSet::new();
            loop {
                tokio::select! {
                    _ = &mut stopping => break,
                    Some(_) = clients.join_next(), if !clients.is_empty() => {}
                    connection = listener.accept() => {
                        let Ok((stream, _)) = connection else {
                            break;
                        };
                        let handler = Arc::clone(&handler);
                        clients.spawn(async move {
                            let _ = serve(stream, &*handler).await;
                        });
                    }
                }
            }
            clients.shutdown().await;
            drop(socket);
            drop(listener);
        });
        Ok(Self {
            shutdown: Some(shutdown),
            task,
        })
    }

    pub async fn stop(mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        let _ = self.task.await;
    }
}

async fn read_frame(stream: &mut UnixStream, limit: u64) -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    BufReader::new(stream.take(limit + 1))
        .read_until(b'\n', &mut line)
        .await?;
    if line.len() as u64 > limit {
        return Err(io::Error::new(ErrorKind::InvalidData, "Frame is too large"));
    }
    if line.pop() != Some(b'\n') {
        return Err(ErrorKind::UnexpectedEof.into());
    }
    Ok(line)
}

async fn serve<F, Fut>(mut stream: UnixStream, handler: &F) -> io::Result<()>
where
    F: Fn(Action) -> Fut,
    Fut: Future<Output = Reply>,
{
    let line = timeout(Duration::from_secs(10), read_frame(&mut stream, 1024)).await??;
    let action = std::str::from_utf8(&line)
        .map_err(|_| "Unknown action")
        .and_then(Action::from_str);
    let deadline = action
        .as_ref()
        .map_or(Duration::from_secs(30), |action| action.deadline(30));
    timeout(deadline, async {
        let reply = match action {
            Ok(action) => handler(action).await,
            Err(error) => Reply::failure(error),
        };
        let mut frame = serde_json::to_vec(&reply)?;
        frame.push(b'\n');
        stream.write_all(&frame).await?;
        stream.shutdown().await
    })
    .await?
}

#[derive(Debug)]
pub enum ControlError {
    SocketPath(io::Error),
    Unavailable,
    Timeout,
    Closed,
    InvalidResponse,
}

impl fmt::Display for ControlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SocketPath(error) => error.fmt(f),
            Self::Unavailable => f.write_str("Receiver control is unavailable"),
            Self::Timeout => f.write_str("Receiver action timed out"),
            Self::Closed => f.write_str("Receiver closed without a reply"),
            Self::InvalidResponse => f.write_str("Invalid receiver response"),
        }
    }
}

impl std::error::Error for ControlError {}

pub async fn request(action: Action) -> Result<Reply, ControlError> {
    request_at(action, &socket_path().map_err(ControlError::SocketPath)?).await
}

async fn request_at(action: Action, path: &Path) -> Result<Reply, ControlError> {
    timeout(action.deadline(15), async {
        let mut stream = UnixStream::connect(path)
            .await
            .map_err(|_| ControlError::Unavailable)?;
        stream
            .write_all(format!("{}\n", action.as_str()).as_bytes())
            .await
            .map_err(|_| ControlError::Unavailable)?;
        let frame = read_frame(&mut stream, 4096)
            .await
            .map_err(|error| match error.kind() {
                ErrorKind::UnexpectedEof => ControlError::Closed,
                ErrorKind::InvalidData => ControlError::InvalidResponse,
                _ => ControlError::Unavailable,
            })?;
        serde_json::from_slice(&frame).map_err(|_| ControlError::InvalidResponse)
    })
    .await
    .map_err(|_| ControlError::Timeout)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{future, os::unix::net::UnixListener as StdUnixListener};

    #[tokio::test]
    async fn control_round_trip_and_private_socket() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("control.sock");
        let server = ControlServer::start_at(&path, |action| async move {
            assert_eq!(action, Action::TvOff);
            Reply::success(false)
        })
        .await?;
        assert_eq!(fs::metadata(&path)?.permissions().mode() & 0o777, 0o600);
        assert_eq!(
            request_at(Action::TvOff, &path).await.unwrap(),
            Reply::success(false)
        );

        let mut unknown = UnixStream::connect(&path).await?;
        unknown.write_all(b"unsupported\n").await?;
        assert_eq!(
            serde_json::from_slice::<Reply>(&read_frame(&mut unknown, 4096).await?)?,
            Reply::failure("Unknown action")
        );

        server.stop().await;
        assert!(!path.exists());
        assert!(matches!(
            request_at(Action::Status, &path).await,
            Err(ControlError::Unavailable)
        ));
        Ok(())
    }

    #[tokio::test]
    async fn regular_file_is_preserved_and_live_socket_is_never_replaced() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("control.sock");
        let handler = |_| future::ready(Reply::success(true));
        fs::write(&path, "keep")?;
        assert!(ControlServer::start_at(&path, handler).await.is_err());
        assert_eq!(fs::read_to_string(&path)?, "keep");
        fs::remove_file(&path)?;

        drop(StdUnixListener::bind(&path)?);
        let server = ControlServer::start_at(&path, handler).await?;
        let inode = fs::metadata(&path)?.ino();
        assert!(ControlServer::start_at(&path, handler).await.is_err());
        assert_eq!(fs::metadata(&path)?.ino(), inode);
        assert!(request_at(Action::Status, &path).await.unwrap().ok);
        server.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn shutdown_cancels_idle_clients_and_in_flight_actions() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("control.sock");
        let (entered, invoked) = oneshot::channel();
        let entered = std::sync::Mutex::new(Some(entered));
        let server = ControlServer::start_at(&path, move |_| {
            let _ = entered.lock().unwrap().take().unwrap().send(());
            future::pending::<Reply>()
        })
        .await?;
        let mut idle = UnixStream::connect(&path).await?;
        let mut active = UnixStream::connect(&path).await?;
        active.write_all(b"status\n").await?;
        invoked.await.unwrap();

        timeout(Duration::from_secs(2), server.stop()).await?;
        assert!(!path.exists());
        let mut data = Vec::new();
        assert_eq!(
            timeout(Duration::from_secs(2), idle.read_to_end(&mut data)).await??,
            0
        );
        assert_eq!(
            timeout(Duration::from_secs(2), active.read_to_end(&mut data)).await??,
            0
        );
        Ok(())
    }

    #[test]
    fn only_tv_power_actions_get_the_extended_timeout() {
        for action in Action::USAGE.split('|') {
            let parsed: Action = action.parse().unwrap();
            assert_eq!(parsed.as_str(), action);
            let seconds = if action == "tv-on" || action == "tv-off" {
                65
            } else {
                15
            };
            assert_eq!(parsed.deadline(15), Duration::from_secs(seconds));
        }
    }
}
