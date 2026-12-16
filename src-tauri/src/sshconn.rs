

use bytes::Bytes;
use futures::future::{AbortHandle, Abortable};
use russh::client::{self, AuthResult, Handle, KeyboardInteractiveAuthResponse, Msg};
use russh::keys::{self, PrivateKeyWithHashAlg, ssh_key};
use russh::{ChannelMsg, ChannelWriteHalf, MethodKind};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::net::Shutdown;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::Duration;
use tauri::AppHandle;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::sync::{oneshot, watch};

use crate::{ssh::SshTarget, ssh_passwords};

pub struct SshSession {
    writer: ChannelWriteHalf<Msg>,
    tx: UnboundedSender<WriterMsg>,
    handle: Handle<PattyHandler>,
    metrics_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    program:Arc<crate::program_state::Run>,
}

enum WriterMsg {
    Data(Bytes),
    Resize(u32, u32),
    Close,
    ProgramReply(crate::program_state::Reply),
}

#[derive(Default)]
struct PendingInput {
    chunks: VecDeque<Bytes>,
    total: usize,
    resize: Option<(u16, u16)>,
}

impl PendingInput {
    fn push(&mut self, bytes: Bytes) {
        self.total += bytes.len();
        self.chunks.push_back(bytes);
        while self.total > PENDING_INPUT_CAP && self.chunks.len() > 1 {
            if let Some(front) = self.chunks.pop_front() {
                self.total -= front.len();
            }
        }
    }
}

const PENDING_INPUT_CAP: usize = 512 * 1024;

const CONNECTION_TIMEOUT: Duration = Duration::from_secs(20);
const CONNECTION_RETRY_DELAY: Duration = Duration::from_secs(1);
const CONNECTION_ATTEMPTS: u32 = 3;
const TRANSPORT_LOST: i64 = -1;

const EOF_GRACE: Duration = Duration::from_secs(2);

static SESSIONS: LazyLock<RwLock<HashMap<String, Arc<SshSession>>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

struct AuthAnswer {
    secret: String,
    remember: bool,
}

type ConnectionGate = Arc<tokio::sync::Semaphore>;

#[derive(Default)]
struct Handshake {
    abort: Option<AbortHandle>,
    hostkey: Option<oneshot::Sender<bool>>,
    auth: Option<oneshot::Sender<Option<AuthAnswer>>>,
    input: PendingInput,
}

struct PendingConnection {
    gate: ConnectionGate,
    callers: usize,
    handshake: Handshake,
}

static CREATING: LazyLock<Mutex<HashMap<String, PendingConnection>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct ConnectionClaim<'a> {
    id: &'a str,
    gate: ConnectionGate,
    owner: Option<tokio::sync::OwnedSemaphorePermit>,
}

impl<'a> ConnectionClaim<'a> {
    fn new(id: &'a str) -> Self {
        let mut creating = CREATING.lock().unwrap();
        let pending = creating.entry(id.to_owned()).or_insert_with(|| PendingConnection {
            gate: Arc::new(tokio::sync::Semaphore::new(1)),
            callers: 0,
            handshake: Handshake::default(),
        });
        pending.callers += 1;
        Self { id, gate: pending.gate.clone(), owner: None }
    }

    fn current<'m>(&self, map: &'m mut HashMap<String, PendingConnection>) -> Option<&'m mut PendingConnection> {
        map.get_mut(self.id).filter(|entry| Arc::ptr_eq(&entry.gate, &self.gate))
    }
}

impl Drop for ConnectionClaim<'_> {
    fn drop(&mut self) {
        let mut creating = CREATING.lock().unwrap();
        let Some(entry) = self.current(&mut creating) else { return };
        entry.callers -= 1;
        if entry.callers == 0 {
            creating.remove(self.id);
        } else if self.owner.is_some() {
            entry.handshake = Handshake::default();
        }
    }
}



#[cfg(test)]
static TEST_EVENTS: LazyLock<Mutex<Vec<(String, String)>>> =
    LazyLock::new(|| Mutex::new(Vec::new()));

fn emit(app: &Option<AppHandle>, event: &str, payload: impl serde::Serialize + Clone) {
    #[cfg(test)]
    if app.is_none() {
        TEST_EVENTS
            .lock()
            .unwrap()
            .push((event.to_string(), serde_json::to_string(&payload).unwrap()));
        return;
    }
    crate::pty::emit(app, event, payload);
}



#[derive(Clone)]
enum HostKeyCheck {
    Pending,
    AwaitingApproval,
    Verified(String),
    Rejected,
}

pub struct PattyHandler {
    id: String,
    app: Option<AppHandle>,
    host: String,
    port: u16,
    host_key: watch::Sender<HostKeyCheck>,
    gate: ConnectionGate,
}


fn app_known_hosts() -> PathBuf {
    #[cfg(test)]
    if let Some(p) = KNOWN_HOSTS_OVERRIDE.lock().unwrap().clone() {
        return p;
    }
    crate::store::data_dir().join("known_hosts")
}

#[cfg(test)]
static KNOWN_HOSTS_OVERRIDE: LazyLock<Mutex<Option<PathBuf>>> =
    LazyLock::new(|| Mutex::new(None));

fn user_known_hosts() -> Option<PathBuf> {
    std::env::var("USERPROFILE")
        .ok()
        .map(|u| PathBuf::from(u).join(".ssh").join("known_hosts"))
}


static KNOWN_HOSTS_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

impl client::Handler for PattyHandler {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &ssh_key::PublicKey) -> Result<bool, Self::Error> {

        {
            let _guard = KNOWN_HOSTS_LOCK.lock().unwrap();
            for path in [user_known_hosts(), Some(app_known_hosts())]
                .into_iter()
                .flatten()
            {
                if !path.exists() {
                    continue;
                }
                match keys::known_hosts::check_known_hosts_path(&self.host, self.port, key, &path) {
                    Ok(true) => {
                        self.host_key.send_replace(HostKeyCheck::Verified(
                            key.fingerprint(keys::HashAlg::Sha256).to_string(),
                        ));
                        return Ok(true);
                    }
                    Err(keys::Error::KeyChanged { line }) => {
                        emit(
                            &self.app,
                            &format!("pty:data:{}", self.id),
                            format!(
                                "\r\n*** HOST KEY CHANGED (known_hosts line {line}) — connection refused, possible MITM ***\r\n"
                            ),
                        );
                        self.host_key.send_replace(HostKeyCheck::Rejected);
                        return Ok(false);
                    }
                    _ => {}
                }
            }
        }


        let (tx, rx) = oneshot::channel::<bool>();
        {
            let mut creating = CREATING.lock().unwrap();
            let Some(entry) = creating.get_mut(&self.id) else { return Ok(false) };
            if !Arc::ptr_eq(&entry.gate, &self.gate) || self.host_key.is_closed() {
                return Ok(false);
            }
            entry.handshake.hostkey = Some(tx);
        }
        self.host_key.send_replace(HostKeyCheck::AwaitingApproval);
        let fingerprint = key.fingerprint(keys::HashAlg::Sha256).to_string();
        emit(
            &self.app,
            "ssh:hostkey",
            json!([self.id, {
                "host": self.host,
                "port": self.port,
                "fingerprint": fingerprint,
                "keyType": key.algorithm().to_string(),
            }]),
        );
        let trust = rx.await.unwrap_or(false);
        if trust {
            let _guard = KNOWN_HOSTS_LOCK.lock().unwrap();

            let already = matches!(
                keys::known_hosts::check_known_hosts_path(&self.host, self.port, key, &app_known_hosts()),
                Ok(true)
            );
            if !already {
                if let Err(e) =
                    keys::known_hosts::learn_known_hosts_path(&self.host, self.port, key, app_known_hosts())
                {
                    eprintln!("[ssh] failed to record host key: {e}");
                }
            }
        }
        self.host_key.send_replace(if trust {
            HostKeyCheck::Verified(fingerprint)
        } else {
            HostKeyCheck::Rejected
        });
        Ok(trust)
    }
}



pub fn hostkey_respond(id: &str, trust: bool) {
    let sender = CREATING.lock().unwrap().get_mut(id).and_then(|p| p.handshake.hostkey.take());
    if let Some(tx) = sender {
        let _ = tx.send(trust);
    }
}

pub fn auth_respond(id: &str, secret: Option<String>, remember: bool) {
    let sender = CREATING.lock().unwrap().get_mut(id).and_then(|p| p.handshake.auth.take());
    if let Some(tx) = sender {
        let _ = tx.send(secret.map(|secret| AuthAnswer { secret, remember }));
    }
}


async fn prompt_secret(app: &Option<AppHandle>, claim: &ConnectionClaim<'_>, info: Value) -> Option<AuthAnswer> {
    let (tx, rx) = oneshot::channel();
    claim.current(&mut CREATING.lock().unwrap())?.handshake.auth = Some(tx);
    emit(app, "ssh:auth", json!([claim.id, info]));
    rx.await.unwrap_or(None)
}

async fn ssh_request<T>(
    request: impl Future<Output = Result<T, russh::Error>>,
) -> Result<T, russh::Error> {
    tokio::time::timeout(CONNECTION_TIMEOUT, request)
        .await
        .map_err(|_| russh::Error::ConnectionTimeout)?
}

async fn try_publickey(
    handle: &mut Handle<PattyHandler>,
    app: &Option<AppHandle>,
    claim: &ConnectionClaim<'_>,
    user: &str,
    path: &str,
) -> Result<bool, String> {
    let mut passphrase: Option<String> = None;
    let key = loop {
        match keys::load_secret_key(path, passphrase.as_deref()) {
            Ok(k) => break k,
            Err(keys::Error::KeyIsEncrypted) => {
                let answer = prompt_secret(
                    app,
                    claim,
                    json!({
                        "kind": "passphrase",
                        "prompt": format!("Enter passphrase for key {path}:"),
                        "attempt": 1,
                    }),
                )
                .await;
                match answer {
                    Some(p) => passphrase = Some(p.secret),
                    None => return Err("Authentication cancelled".into()),
                }
            }
            Err(e) => return Err(format!("Failed to load key {path}: {e}")),
        }
    };
    let hash_alg = if key.algorithm().is_rsa() {
        ssh_request(handle.best_supported_rsa_hash())
            .await
            .ok()
            .flatten()
            .flatten()
    } else {
        None
    };
    let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg);
    match ssh_request(handle.authenticate_publickey(user, key))
        .await
        .map_err(|e| e.to_string())?
    {
        AuthResult::Success => Ok(true),
        AuthResult::Failure { .. } => Ok(false),
    }
}

enum PasswordAttempt {
    Accepted { reusable: bool },
    Rejected { retry: bool },
    Incomplete,
}

async fn try_keyboard_interactive(
    handle: &mut Handle<PattyHandler>,
    user: &str,
    password: &str,
    saved: bool,
) -> Result<PasswordAttempt, String> {
    let mut response = ssh_request(handle.authenticate_keyboard_interactive_start(user, None::<String>))
        .await
        .map_err(|e| e.to_string())?;
    let mut answered = false;
    let mut reusable = false;
    loop {
        match response {
            KeyboardInteractiveAuthResponse::Success => {
                return Ok(PasswordAttempt::Accepted { reusable });
            }
            KeyboardInteractiveAuthResponse::Failure { partial_success: true, .. } => {
                return Ok(PasswordAttempt::Incomplete);
            }
            KeyboardInteractiveAuthResponse::Failure { .. } => {
                return Ok(PasswordAttempt::Rejected { retry: answered });
            }
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                if !prompts.is_empty() {
                    reusable = !answered && matches!(prompts.as_slice(), [prompt]
                        if !prompt.echo
                            && prompt.prompt.trim().trim_end_matches(':').trim().eq_ignore_ascii_case("password"));
                    if saved && !reusable {
                        return Ok(PasswordAttempt::Incomplete);
                    }
                    answered = true;
                }
                let answers = prompts.iter().map(|_| password.to_string()).collect();
                response = ssh_request(handle.authenticate_keyboard_interactive_respond(answers))
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
    }
}

async fn try_password(
    handle: &mut Handle<PattyHandler>,
    user: &str,
    password: &str,
    saved: bool,
) -> Result<PasswordAttempt, String> {
    match ssh_request(handle.authenticate_password(user, password))
        .await
        .map_err(|e| e.to_string())?
    {
        AuthResult::Success => Ok(PasswordAttempt::Accepted { reusable: true }),
        AuthResult::Failure { partial_success: true, .. } => Ok(PasswordAttempt::Incomplete),
        AuthResult::Failure { remaining_methods, .. } => {
            if remaining_methods.contains(&MethodKind::Password) {
                Ok(PasswordAttempt::Rejected { retry: true })
            } else if remaining_methods.contains(&MethodKind::KeyboardInteractive) {
                try_keyboard_interactive(handle, user, password, saved).await
            } else {
                Ok(PasswordAttempt::Rejected { retry: false })
            }
        }
    }
}

async fn authenticate(
    handle: &mut Handle<PattyHandler>,
    app: &Option<AppHandle>,
    claim: &ConnectionClaim<'_>,
    target: &SshTarget,
    user: &str,
    credential_key: &str,
) -> Result<(), String> {
    let id = claim.id;
    if let Some(idf) = target
        .identity_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if try_publickey(handle, app, claim, user, idf).await? {
            return Ok(());
        }
    }

    let mut attempts = 3;
    if let Some(password) = ssh_passwords::get(credential_key) {
        match try_password(handle, user, &password, true).await? {
            PasswordAttempt::Accepted { .. } => return Ok(()),
            PasswordAttempt::Rejected { .. } => {
                ssh_passwords::forget_if_unchanged(credential_key, &password);
                attempts -= 1;
            }
            PasswordAttempt::Incomplete => {}
        }
    }

    for attempt in 1..=attempts {
        let prompt = format!("{user}@{}'s password:", target.host);
        let Some(AuthAnswer { secret, remember }) = prompt_secret(
            app,
            claim,
            json!({ "kind": "password", "prompt": prompt, "attempt": attempt }),
        )
        .await
        else {
            return Err("Authentication cancelled".into());
        };

        match try_password(handle, user, &secret, false).await? {
            PasswordAttempt::Accepted { reusable } => {
                if remember && (!reusable || ssh_passwords::save(credential_key, &secret).is_err()) {
                    emit(app, &format!("pty:data:{id}"), "SSH password could not be saved.\r\n".to_string());
                }
                return Ok(());
            }
            PasswordAttempt::Rejected { retry: true } => {}
            PasswordAttempt::Rejected { retry: false } | PasswordAttempt::Incomplete => {
                return Err("Authentication failed".into());
            }
        }
    }
    Err("Authentication failed (too many attempts)".into())
}

pub fn exists(id: &str) -> bool {
    SESSIONS.read().unwrap().contains_key(id)
}

pub fn owns(id: &str) -> bool {
    let sessions = SESSIONS.read().unwrap();
    sessions.contains_key(id) || is_creating(id)
}

pub fn is_creating(id: &str) -> bool {
    CREATING.lock().unwrap().contains_key(id)
}

pub fn write(id: &str, data: &str) {
    let bytes = Bytes::copy_from_slice(data.as_bytes());
    let map = SESSIONS.write().unwrap();
    if let Some(session) = map.get(id) {
        let _ = session.tx.send(WriterMsg::Data(bytes));
        return;
    }
    if let Some(entry) = CREATING.lock().unwrap().get_mut(id) {
        entry.handshake.input.push(bytes);
    }
}

pub fn resize(id: &str, cols: u16, rows: u16) {
    let map = SESSIONS.write().unwrap();
    if let Some(session) = map.get(id) {
        let _ = session.tx.send(WriterMsg::Resize(cols as u32, rows as u32));
        return;
    }
    if let Some(entry) = CREATING.lock().unwrap().get_mut(id) {
        entry.handshake.input.resize = Some((cols, rows));
    }
}

async fn run_writer(session: Arc<SshSession>, mut rx: UnboundedReceiver<WriterMsg>) {
    while let Some(msg) = rx.recv().await {
        match msg {
            WriterMsg::Data(bytes) => {
                let _ = session.writer.data_bytes(bytes).await;
            }
            WriterMsg::Resize(cols, rows) => {
                let _ = session.writer.window_change(cols, rows, 0, 0).await;
            }
            WriterMsg::Close => break,
            WriterMsg::ProgramReply(reply)=>{
                let _=session.writer.data_bytes(Bytes::from_static(reply.bytes())).await;
                drop(reply);
            }
        }
    }
    let _ = session.writer.close().await;
    let _ = session
        .handle
        .disconnect(russh::Disconnect::ByApplication, "", "")
        .await;
}

pub fn kill(id: &str) {
    let (victim, pending) = {
        let mut sessions = SESSIONS.write().unwrap();
        crate::program_state::forget(id);
        let pending = CREATING.lock().unwrap().remove(id);
        (sessions.remove(id), pending)
    };
    if let Some(pending) = pending {
        pending.gate.close();
        if let Some(abort) = pending.handshake.abort {
            abort.abort();
        }
    }
    if let Some(session) = victim {
        if let Some(task) = session.metrics_task.lock().unwrap().take() {
            task.abort();
        }
        let _ = session.tx.send(WriterMsg::Close);
    }
}


fn fail(app: &Option<AppHandle>, claim: &ConnectionClaim<'_>, stage: &str, error: String) -> Value {
    if claim.current(&mut CREATING.lock().unwrap()).is_none() {
        return cancelled();
    }
    let id = claim.id;
    eprintln!("[ssh] {stage} failed for {id}: {error}");
    let message = format!("{stage}: {error}");
    emit(app, &format!("pty:data:{id}"), format!("Connection failed: {message}\r\n"));
    json!({ "pid": 0, "success": false, "error": message })
}

fn create_success() -> Value {
    json!({ "pid": std::process::id(), "success": true, "replay": Value::Null })
}

pub async fn create(
    app: Option<AppHandle>,
    id: &str,
    target: SshTarget,
    cols: u16,
    rows: u16,
) -> Value {

    let mut claim = ConnectionClaim::new(id);
    let Ok(permit) = claim.gate.clone().acquire_owned().await else { return cancelled() };
    claim.owner = Some(permit);
    let (abort, registration) = AbortHandle::new_pair();
    {
        let sessions = SESSIONS.read().unwrap();
        let mut creating = CREATING.lock().unwrap();
        let Some(entry) = claim.current(&mut creating) else { return cancelled() };
        if let Some(session) = sessions.get(id) {
            let _ = session.tx.send(WriterMsg::Resize(cols as u32, rows as u32));
            return create_success();
        }
        entry.handshake.abort = Some(abort);
    }
    let opening = create_inner(app, &claim, target, cols, rows);
    let result = Abortable::new(opening, registration).await;
    if claim.current(&mut CREATING.lock().unwrap()).is_none() {
        return cancelled();
    }
    result.unwrap_or_else(|_| cancelled())
}

fn cancelled() -> Value {
    json!({ "pid": 0, "success": false, "error": "cancelled" })
}

fn transient_connect_error(error: &russh::Error) -> bool {
    match error {
        russh::Error::ConnectionTimeout | russh::Error::HUP | russh::Error::Disconnect => true,
        russh::Error::IO(error) => matches!(
            error.kind(),
            std::io::ErrorKind::TimedOut
                | std::io::ErrorKind::ConnectionRefused
                | std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::UnexpectedEof
                | std::io::ErrorKind::NetworkUnreachable
                | std::io::ErrorKind::HostUnreachable
        ),
        _ => false,
    }
}

struct HandshakeSocket(Option<std::net::TcpStream>);

impl Drop for HandshakeSocket {
    fn drop(&mut self) {
        if let Some(socket) = &self.0 {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

async fn handshake(
    config: Arc<client::Config>,
    host: &str,
    port: u16,
    handler: PattyHandler,
) -> Result<Handle<PattyHandler>, russh::Error> {
    let stream = tokio::net::TcpStream::connect((host, port)).await?;
    let _ = stream.set_nodelay(true);
    let socket = stream.into_std()?;
    let mut guard = HandshakeSocket(Some(socket.try_clone()?));
    let handle = client::connect_stream(config, tokio::net::TcpStream::from_std(socket)?, handler).await?;
    guard.0.take();
    Ok(handle)
}

async fn connect_transport(
    app: &Option<AppHandle>,
    claim: &ConnectionClaim<'_>,
    host: &str,
    port: u16,
    handshake_timeout: Duration,
    retry_delay: Duration,
) -> Result<(Handle<PattyHandler>, String), russh::Error> {
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 4,
        ..Default::default()
    });

    for attempt in 0..CONNECTION_ATTEMPTS {
        let (host_key, mut status) = watch::channel(HostKeyCheck::Pending);
        let handler = PattyHandler {
            id: claim.id.to_owned(),
            gate: claim.gate.clone(),
            app: app.clone(),
            host: host.to_string(),
            port,
            host_key,
        };
        let result = {
            let connecting = handshake(config.clone(), host, port, handler);
            tokio::pin!(connecting);
            loop {
                let waiting = matches!(*status.borrow_and_update(), HostKeyCheck::AwaitingApproval);
                tokio::select! {
                    biased;
                    result = &mut connecting => break result,
                    change = status.changed() => {
                        if change.is_err() {
                            break connecting.await;
                        }
                    }
                    _ = tokio::time::sleep(handshake_timeout), if !waiting => {
                        break Err(russh::Error::ConnectionTimeout);
                    }
                }
            }
        };
        let state = status.borrow().clone();
        match (result, state) {
            (Ok(handle), HostKeyCheck::Verified(fingerprint)) => return Ok((handle, fingerprint)),
            (Ok(_), _) => return Err(russh::Error::UnknownKey),
            (Err(error), HostKeyCheck::Rejected) => return Err(error),
            (Err(error), _) if transient_connect_error(&error) && attempt + 1 < CONNECTION_ATTEMPTS => {
                let base = retry_delay * (1 << attempt);
                let mut random = [0];
                let _ = getrandom::fill(&mut random);
                let jitter = base.mul_f64(f64::from(random[0]) / 510.0);
                tokio::time::sleep(base + jitter).await;
            }
            (Err(error), _) => return Err(error),
        }
    }
    unreachable!()
}

async fn create_inner(
    app: Option<AppHandle>,
    claim: &ConnectionClaim<'_>,
    target: SshTarget,
    cols: u16,
    rows: u16,
) -> Value {
    let id = claim.id;
    let host = target.host.clone();
    let port = target.port.unwrap_or(22);
    let user = target
        .user
        .clone()
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
        .or_else(|| std::env::var("USERNAME").ok())
        .unwrap_or_else(|| "root".into());

    let (mut handle, fingerprint) = match connect_transport(
        &app, claim, &host, port, CONNECTION_TIMEOUT, CONNECTION_RETRY_DELAY,
    ).await {
        Ok(connected) => connected,
        Err(e) => return fail(&app, claim, "connect", e.to_string()),
    };

    let credential_key = ssh_passwords::key(&host, port, &user, &fingerprint);
    if let Err(e) = authenticate(&mut handle, &app, claim, &target, &user, &credential_key).await {
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "", "")
            .await;
        return fail(&app, claim, "auth", e);
    }


    let channel = match ssh_request(handle.channel_open_session()).await {
        Ok(c) => c,
        Err(e) => {
            let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
            return fail(&app, claim, "channel", e.to_string());
        }
    };
    if let Err(e) = channel
        .request_pty(false, "xterm-256color", cols as u32, rows as u32, 0, 0, &[])
        .await
    {
        drop(channel);
        let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
        return fail(&app, claim, "channel", e.to_string());
    }
    if let Err(e) = channel.request_shell(false).await {
        drop(channel);
        let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
        return fail(&app, claim, "channel", e.to_string());
    }
    let (mut read_half, write_half) = channel.split();

    let mut map = SESSIONS.write().unwrap();
    let pending = {
        let mut creating = CREATING.lock().unwrap();
        let Some(entry) = claim.current(&mut creating) else { return cancelled() };
        std::mem::take(&mut entry.handshake.input)
    };
    let (tx, rx) = mpsc::unbounded_channel();
    let session = Arc::new(SshSession {
        writer: write_half,
        tx,
        handle,
        metrics_task: Mutex::new(None),
        program:crate::program_state::start(id),
    });
    tauri::async_runtime::spawn(run_writer(session.clone(), rx));

    map.insert(id.to_string(), session.clone());
    for chunk in pending.chunks {
        let _ = session.tx.send(WriterMsg::Data(chunk));
    }
    if let Some((cols, rows)) = pending.resize {
        let _ = session.tx.send(WriterMsg::Resize(cols as u32, rows as u32));
    }
    drop(map);

    let loop_id = id.to_string();
    let loop_app = app.clone();
    let loop_session = session.clone();
    tauri::async_runtime::spawn(async move {
        let mut carry: Vec<u8> = Vec::new();
        let mut exit_status = None;
        let mut eof_deadline: Option<tokio::time::Instant> = None;
        loop {
            let msg = match eof_deadline {
                Some(deadline) => match tokio::time::timeout_at(deadline, read_half.wait()).await {
                    Ok(Some(msg)) => msg,
                    Ok(None) | Err(_) => break,
                },
                None => match read_half.wait().await {
                    Some(msg) => msg,
                    None => break,
                },
            };
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, ext:1 } => {
                    if let Some(reply)=loop_session.program.feed(&data){let _=loop_session.tx.send(WriterMsg::ProgramReply(reply));}
                    let text = crate::pty::decode(&mut carry, &data);
                    if !text.is_empty() {
                        emit(&loop_app, &format!("pty:data:{loop_id}"), text);
                    }
                }
                ChannelMsg::ExitStatus { exit_status: s } => exit_status = Some(i64::from(s)),
                ChannelMsg::ExitSignal { .. } => exit_status = Some(128),
                ChannelMsg::Eof => {
                    if eof_deadline.is_none() {
                        eof_deadline = Some(tokio::time::Instant::now() + EOF_GRACE);
                    }
                }
                ChannelMsg::Close => {
                    exit_status.get_or_insert(0);
                    break;
                }
                _ => {}
            }
        }
        loop_session.program.eof();
        let _ = loop_session.tx.send(WriterMsg::Close);
        let still_registered = {
            let mut map = SESSIONS.write().unwrap();
            if map.get(&loop_id).is_some_and(|s| Arc::ptr_eq(s, &loop_session)) {
                map.remove(&loop_id);
                true
            } else {
                false
            }
        };
        if let Some(task) = loop_session.metrics_task.lock().unwrap().take() {
            task.abort();
        }
        if still_registered {
            emit(&loop_app, &format!("pty:exit:{loop_id}"), exit_status.unwrap_or_else(|| {
                if eof_deadline.is_some() { 0 } else { TRANSPORT_LOST }
            }));
        }
    });

    create_success()
}



const STATS_CMD: &str = "echo CPU; head -1 /proc/stat; echo MEM; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; echo NET; awk '!/lo:/{rx+=$2;tx+=$10}END{print rx,tx}' /proc/net/dev; echo DSK; df -Pk / | awk 'NR==2{print $2,$3}'";

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawStats {
    pub cpu_jiffies: [u64; 8],
    pub mem_total_kb: u64,
    pub mem_avail_kb: u64,
    pub swap_total_kb: u64,
    pub swap_free_kb: u64,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub disk_total_kb: u64,
    pub disk_used_kb: u64,
}

pub fn parse_stats(out: &str) -> Option<RawStats> {
    let mut section = "";
    let mut cpu: Option<[u64; 8]> = None;
    let (mut mem_total, mut mem_avail, mut swap_total, mut swap_free) =
        (None, None, None, None);
    let mut net: Option<(u64, u64)> = None;
    let mut dsk: Option<(u64, u64)> = None;

    for line in out.lines() {
        let line = line.trim();
        match line {
            "CPU" | "MEM" | "NET" | "DSK" => {
                section = line;
                continue;
            }
            _ => {}
        }
        if line.is_empty() {
            continue;
        }
        match section {
            "CPU" if line.starts_with("cpu") && cpu.is_none() => {
                let nums: Vec<u64> = line
                    .split_whitespace()
                    .skip(1)
                    .filter_map(|t| t.parse().ok())
                    .collect();
                if nums.len() < 8 {
                    return None;
                }
                let mut vals = [0u64; 8];
                vals.copy_from_slice(&nums[..8]);
                cpu = Some(vals);
            }
            "MEM" => {
                let mut parts = line.split_whitespace();
                let Some(key) = parts.next() else { continue };
                let Some(val) = parts.next().and_then(|v| v.parse::<u64>().ok()) else {
                    continue;
                };
                match key {
                    "MemTotal:" => mem_total = Some(val),
                    "MemAvailable:" => mem_avail = Some(val),
                    "SwapTotal:" => swap_total = Some(val),
                    "SwapFree:" => swap_free = Some(val),
                    _ => {}
                }
            }
            "NET" => {
                let mut parts = line.split_whitespace();
                if let (Some(rx), Some(tx)) = (
                    parts.next().and_then(|v| v.parse().ok()),
                    parts.next().and_then(|v| v.parse().ok()),
                ) {
                    net = Some((rx, tx));
                }
            }
            "DSK" => {
                let mut parts = line.split_whitespace();
                if let (Some(total), Some(used)) = (
                    parts.next().and_then(|v| v.parse().ok()),
                    parts.next().and_then(|v| v.parse().ok()),
                ) {
                    dsk = Some((total, used));
                }
            }
            _ => {}
        }
    }

    Some(RawStats {
        cpu_jiffies: cpu?,
        mem_total_kb: mem_total?,
        mem_avail_kb: mem_avail?,
        swap_total_kb: swap_total?,
        swap_free_kb: swap_free?,
        rx_bytes: net?.0,
        tx_bytes: net?.1,
        disk_total_kb: dsk?.0,
        disk_used_kb: dsk?.1,
    })
}


const COLLECT_TIMEOUT: Duration = Duration::from_secs(10);

async fn collect_once(handle: &Handle<PattyHandler>) -> Result<Option<RawStats>, ()> {
    let mut channel = handle.channel_open_session().await.map_err(|_| ())?;
    channel.exec(false, STATS_CMD).await.map_err(|_| ())?;
    let mut out: Vec<u8> = Vec::new();
    let read_all = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => out.extend_from_slice(&data),
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    if tokio::time::timeout(COLLECT_TIMEOUT, read_all).await.is_err() {
        return Err(());
    }
    Ok(parse_stats(&String::from_utf8_lossy(&out)))
}

pub fn metrics_start(app: Option<AppHandle>, id: &str) {
    let Some(session) = SESSIONS.read().unwrap().get(id).cloned() else {
        return;
    };

    if let Some(task) = session.metrics_task.lock().unwrap().take() {
        task.abort();
    }
    let loop_id = id.to_string();
    let task_session = session.clone();
    let task = tauri::async_runtime::spawn(async move {
        loop {
            match collect_once(&task_session.handle).await {
                Ok(Some(raw)) => emit(&app, &format!("ssh:metrics:{loop_id}"), raw),
                Ok(None) => {}
                Err(()) => {

                    emit(&app, &format!("ssh:metrics:{loop_id}"), json!({ "stale": true }));
                    break;
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
    *session.metrics_task.lock().unwrap() = Some(task);
}

pub fn metrics_stop(id: &str) {
    if let Some(session) = SESSIONS.read().unwrap().get(id).cloned() {
        if let Some(task) = session.metrics_task.lock().unwrap().take() {
            task.abort();
        }
    }
}



#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::{self, Auth, ChannelOpenHandle, Server as _, Session as ServerSession};
    use russh::{Channel, ChannelId};

    const STATS_FIXTURE: &str = "CPU\ncpu  100 0 50 800 10 5 5 0 0 0\nMEM\nMemTotal:    16384000 kB\nMemAvailable: 8192000 kB\nSwapTotal:     2097152 kB\nSwapFree:      1048576 kB\nNET\n1000000 2000000\nDSK\n500000 250000\n";

    #[test]
    fn parse_stats_full_fixture() {
        let s = parse_stats(STATS_FIXTURE).expect("should parse");
        assert_eq!(s.cpu_jiffies, [100, 0, 50, 800, 10, 5, 5, 0]);
        assert_eq!(s.mem_total_kb, 16384000);
        assert_eq!(s.mem_avail_kb, 8192000);
        assert_eq!(s.swap_total_kb, 2097152);
        assert_eq!(s.swap_free_kb, 1048576);
        assert_eq!(s.rx_bytes, 1000000);
        assert_eq!(s.tx_bytes, 2000000);
        assert_eq!(s.disk_total_kb, 500000);
        assert_eq!(s.disk_used_kb, 250000);
    }

    #[test]
    fn parse_stats_missing_section_is_none() {
        let out = "CPU\ncpu  100 0 50 800 10 5 5 0\nMEM\nMemTotal: 100 kB\n";
        assert!(parse_stats(out).is_none());
    }

    #[test]
    fn parse_stats_garbage_is_none() {
        assert!(parse_stats("bash: echo: command not found\n").is_none());
        assert!(parse_stats("").is_none());
    }

    #[test]
    fn parse_stats_short_cpu_line_is_none() {
        let out = "CPU\ncpu  100 0 50\nMEM\nMemTotal: 1 kB\nMemAvailable: 1 kB\nSwapTotal: 1 kB\nSwapFree: 1 kB\nNET\n1 2\nDSK\n1 2\n";
        assert!(parse_stats(out).is_none());
    }



    #[derive(Clone, Default)]
    struct TestServer;

    #[derive(Default)]
    struct TestServerHandler {
        log: Arc<Mutex<Vec<String>>>,
    }

    impl server::Server for TestServer {
        type Handler = TestServerHandler;
        fn new_client(&mut self, _addr: Option<std::net::SocketAddr>) -> TestServerHandler {
            TestServerHandler::default()
        }
    }

    impl server::Handler for TestServerHandler {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
            if user == "test" && password == "secret" {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn channel_open_session(
            &mut self,
            _channel: Channel<server::Msg>,
            reply: ChannelOpenHandle,
            _session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn pty_request(
            &mut self,
            channel: ChannelId,
            _term: &str,
            _col_width: u32,
            _row_height: u32,
            _pix_width: u32,
            _pix_height: u32,
            _modes: &[(russh::Pty, u32)],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            self.log.lock().unwrap().push("pty".into());
            session.channel_success(channel)?;
            Ok(())
        }

        async fn shell_request(
            &mut self,
            channel: ChannelId,
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            self.log.lock().unwrap().push("shell".into());
            session.channel_success(channel)?;
            Ok(())
        }

        async fn window_change_request(
            &mut self,
            _channel: ChannelId,
            col_width: u32,
            row_height: u32,
            _pix_width: u32,
            _pix_height: u32,
            _session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            TEST_WINDOW.lock().unwrap().push((col_width, row_height));
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: ChannelId,
            _data: &[u8],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            session.data(channel, STATS_FIXTURE.as_bytes().to_vec())?;
            session.eof(channel)?;
            session.exit_status_request(channel, 0)?;
            session.close(channel)?;
            Ok(())
        }

        async fn data(
            &mut self,
            channel: ChannelId,
            data: &[u8],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {

            if let Some(data)=data.strip_prefix(b"program-status-stderr:") {
                session.extended_data(channel,1,data.to_vec())?;
            } else if data==b"program-status-exit" {
                session.exit_status_request(channel,0)?;
                session.eof(channel)?;
                session.close(channel)?;
            } else {
                session.data(channel, data.to_vec())?;
            }
            Ok(())
        }
    }


    static INTEGRATION_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

    static TEST_WINDOW: LazyLock<Mutex<Vec<(u32, u32)>>> = LazyLock::new(|| Mutex::new(Vec::new()));

    struct TestEnv {
        _guard: std::sync::MutexGuard<'static, ()>,
        id: String,
        port: u16,
        known_hosts: PathBuf,
    }

    async fn start_test_server() -> u16 {
        let config = Arc::new(server::Config {
            auth_rejection_time: Duration::from_millis(1),
            auth_rejection_time_initial: Some(Duration::from_millis(1)),
            keys: vec![keys::PrivateKey::random(&mut rand::rng(), keys::Algorithm::Ed25519)
                .unwrap()],
            ..Default::default()
        });
        let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let mut server = TestServer;
        tokio::spawn(async move {
            let _ = server.run_on_socket(config, &socket).await;
        });
        port
    }

    async fn setup(name: &str) -> TestEnv {

        let port = start_test_server().await;
        let guard = INTEGRATION_LOCK.lock().unwrap();
        TEST_EVENTS.lock().unwrap().clear();
        TEST_WINDOW.lock().unwrap().clear();
        let id = format!("sshconn-test-{name}-{}", std::process::id());
        let dir = std::env::temp_dir().join(format!("patty-sshconn-test-{}", std::process::id()));
        let known_hosts = dir.join(format!("known_hosts-{name}"));
        *KNOWN_HOSTS_OVERRIDE.lock().unwrap() = Some(known_hosts.clone());
        TestEnv { _guard: guard, id, port, known_hosts }
    }

    impl TestEnv {
        fn target(&self) -> SshTarget {
            SshTarget {
                host: "127.0.0.1".into(),
                port: Some(self.port),
                user: Some("test".into()),
                identity_file: None,
            }
        }
    }

    impl Drop for TestEnv {
        fn drop(&mut self) {
            kill(&self.id);
            *KNOWN_HOSTS_OVERRIDE.lock().unwrap() = None;
            let _ = std::fs::remove_file(&self.known_hosts);
        }
    }


    async fn wait_event(event: &str) -> String {
        for _ in 0..100 {
            {
                let events = TEST_EVENTS.lock().unwrap();
                if let Some((_, payload)) = events.iter().find(|(e, _)| e == event) {
                    return payload.clone();
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("timed out waiting for event {event}");
    }


    async fn answer_auth(id: &str, secret: Option<&str>) {
        wait_event("ssh:auth").await;

        auth_respond(id, secret.map(str::to_string), false);
    }

    async fn wait_program(id:&str,state:&str)->crate::program_state::Update {
        for _ in 0..150 {
            if let Some(update)=crate::program_state::update(id) {
                if serde_json::to_value(&update).unwrap()["program"]["state"]==state{return update;}
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("SSH program status did not reach {state}");
    }

    #[tokio::test]
    async fn ssh_program_reports_and_capability_replies_use_the_real_channel() {
        let env=setup("program-status").await;
        let id=env.id.clone();
        let target=env.target();
        let task=tokio::spawn(async move{create(None,&id,target,80,24).await});
        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id,true);
        answer_auth(&env.id,Some("secret")).await;
        assert_eq!(task.await.unwrap()["success"],true);
        write(&env.id,"\x1b]7501;state=blocked:kind=question:app=deploy\x1b");
        write(&env.id,"\\");
        let blocked=wait_program(&env.id,"blocked").await;
        write(&env.id,"\x1b]7501;?\x07");
        let expected=std::str::from_utf8(crate::program_status::CAPABILITY_REPLY).unwrap();
        let mut received=String::new();
        for _ in 0..100 {
            received=TEST_EVENTS.lock().unwrap().iter().filter(|(event,_)|event==&format!("pty:data:{}",env.id)).map(|(_,data)|serde_json::from_str::<String>(data).unwrap()).collect();
            if received.contains(expected){break;}
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(received.matches(expected).count(),1);
        write(&env.id,"program-status-stderr:\x1b]7501;state=done:app=deploy\x07");
        let done=wait_program(&env.id,"done").await;
        assert_eq!(done.run_id,blocked.run_id);
        assert!(!TEST_EVENTS.lock().unwrap().iter().any(|(_,data)|data.contains("program-status-stderr:")));
        write(&env.id,"\x1b]7501;state=working:id=tail\x07");
        wait_program(&env.id,"working").await;
        write(&env.id,"program-status-exit");
        for _ in 0..100 {if !exists(&env.id){break;} tokio::time::sleep(Duration::from_millis(20)).await;}
        assert!(!exists(&env.id));
        let completed=wait_program(&env.id,"done").await;
        assert_eq!(completed.record_count,1);
        kill(&env.id);
        assert!(crate::program_state::update(&env.id).is_none());
    }

    #[tokio::test]
    async fn remembered_password_is_reused_on_the_next_connection() {
        let env = setup("remembered-password").await;
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });
        let request: Value = serde_json::from_str(&wait_event("ssh:hostkey").await).unwrap();
        let fingerprint = request[1]["fingerprint"].as_str().unwrap();
        let credential_key = ssh_passwords::key("127.0.0.1", env.port, "test", fingerprint);
        hostkey_respond(&env.id, true);
        wait_event("ssh:auth").await;
        auth_respond(&env.id, Some("secret".into()), true);
        assert_eq!(task.await.unwrap()["success"], true);
        kill(&env.id);
        TEST_EVENTS.lock().unwrap().clear();

        let result = tokio::time::timeout(
            Duration::from_secs(3),
            create(None, &env.id, env.target(), 80, 24),
        ).await.expect("the saved password should avoid another prompt");
        assert_eq!(result["success"], true);
        assert!(!TEST_EVENTS.lock().unwrap().iter().any(|(event, _)| event == "ssh:auth"));
        kill(&env.id);

        ssh_passwords::save(&credential_key, "stale password").unwrap();
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });
        answer_auth(&env.id, Some("secret")).await;
        assert_eq!(task.await.unwrap()["success"], true);
        assert!(ssh_passwords::get(&credential_key).is_none());
    }

    #[tokio::test]
    async fn stalled_handshake_retries_without_requiring_authentication() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (accepted, mut connections) = mpsc::unbounded_channel();
        let accepts = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            for _ in 0..CONNECTION_ATTEMPTS {
                let (mut stream, _) = listener.accept().await.unwrap();
                stream.write_all(b"SSH-2.0-PattyTest\r\n").await.unwrap();
                let mut received = Vec::new();
                let result = stream.read_to_end(&mut received).await;
                assert!(result.is_ok() || result.unwrap_err().kind() == std::io::ErrorKind::ConnectionReset);
                assert!(received.starts_with(b"SSH-"));
                accepted.send(()).unwrap();
            }
        });
        let claim = ConnectionClaim::new("stalled");
        let result = connect_transport(&None, &claim, "127.0.0.1", port,
            Duration::from_millis(100), Duration::from_millis(50)).await;
        assert!(matches!(result, Err(russh::Error::ConnectionTimeout)));
        tokio::time::timeout(Duration::from_secs(3), accepts)
            .await.expect("the cancelled handshake must release the socket").unwrap();
        for _ in 0..CONNECTION_ATTEMPTS {
            assert_eq!(connections.try_recv(), Ok(()));
        }
    }

    #[tokio::test]
    async fn connect_wrong_password_fails_after_retries() {
        let env = setup("badpass").await;
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });

        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);


        for _ in 0..3 {
            wait_event("ssh:auth").await;
            auth_respond(&env.id, Some("wrong".into()), false);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        let result = task.await.unwrap();
        assert_eq!(result["success"], false);
        let error = result["error"].as_str().unwrap();
        assert!(error.starts_with("auth: "), "missing stage prefix: {error}");
        assert!(error.contains("Authentication failed"), "unexpected error: {error}");
        assert!(!exists(&env.id));

        let data = wait_event(&format!("pty:data:{}", env.id)).await;
        assert!(data.contains("Connection failed"), "unexpected data: {data}");
    }

    #[tokio::test]
    async fn connect_echo_metrics_and_kill() {
        let env = setup("ok").await;
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });

        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        answer_auth(&env.id, Some("secret")).await;

        let result = task.await.unwrap();
        assert_eq!(result["success"], true, "create failed: {result}");
        assert!(result["pid"].as_u64().unwrap() > 0);
        assert!(exists(&env.id));


        let learned = std::fs::read_to_string(&env.known_hosts).expect("known_hosts written");
        assert!(learned.contains("127.0.0.1"), "unexpected known_hosts: {learned}");


        write(&env.id, "hello-sshconn");
        let mut echoed = false;
        for _ in 0..100 {
            {
                let events = TEST_EVENTS.lock().unwrap();
                if events
                    .iter()
                    .any(|(e, p)| e == &format!("pty:data:{}", env.id) && p.contains("hello-sshconn"))
                {
                    echoed = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(echoed, "expected echoed terminal output");


        metrics_start(None, &env.id);
        let payload = wait_event(&format!("ssh:metrics:{}", env.id)).await;
        let stats: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(stats["memTotalKb"], 16384000);
        assert_eq!(stats["cpuJiffies"][3], 800);
        metrics_stop(&env.id);


        kill(&env.id);
        assert!(!exists(&env.id));
        write(&env.id, "ignored");
        resize(&env.id, 120, 40);
        metrics_stop(&env.id);
    }

    #[tokio::test]
    async fn connect_auth_cancel_fails_cleanly() {
        let env = setup("cancel").await;
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });

        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        wait_event("ssh:auth").await;
        auth_respond(&env.id, None, false);

        let result = task.await.unwrap();
        assert_eq!(result["success"], false);
        assert!(result["error"].as_str().unwrap().contains("cancelled"));
        assert!(!exists(&env.id));
    }



    #[tokio::test]
    async fn ipc_close_cancels_pending_ssh_and_queued_input() {
        let env = setup("ipc-close").await;
        let id = env.id.clone();
        let target = env.target();
        let opening = tokio::spawn(async move { create(None, &id, target, 80, 24).await });
        wait_event("ssh:hostkey").await;
        crate::write_pty(&env.id, "echo queued\r");
        assert_eq!(crate::kill_pty(&env.id)["success"], true);
        assert!(!CREATING.lock().unwrap().contains_key(&env.id));
        let result = tokio::time::timeout(Duration::from_secs(2), opening).await.unwrap().unwrap();
        assert_eq!(result["error"], "cancelled");
        assert!(!exists(&env.id));
    }

    #[tokio::test]
    async fn cancelled_handshakes_release_all_per_id_state() {
        let env = setup("cancel-state").await;
        for suffix in ["same", "same", "other", "last"] {
            TEST_EVENTS.lock().unwrap().clear();
            let id = format!("{}-{suffix}", env.id);
            let key = id.clone();
            let target = env.target();
            let opening = tokio::spawn(async move { create(None, &key, target, 80, 24).await });
            wait_event("ssh:hostkey").await;
            write(&id, "queued\r");
            kill(&id);
            assert_eq!(opening.await.unwrap()["error"], "cancelled");
            assert!(!CREATING.lock().unwrap().contains_key(&id), "cancelled ID retained");
            assert!(!exists(&id));
        }
    }

    #[tokio::test]
    async fn dropping_creation_releases_the_claim_and_pending_input() {
        let env = setup("drop-creation").await;
        let id = env.id.clone();
        let target = env.target();
        let opening = tokio::spawn(async move { create(None, &id, target, 80, 24).await });
        wait_event("ssh:hostkey").await;
        write(&env.id, "queued\r");
        opening.abort();
        assert!(opening.await.unwrap_err().is_cancelled());
        assert!(!CREATING.lock().unwrap().contains_key(&env.id));
        assert!(!exists(&env.id));
    }

    #[tokio::test]
    async fn ipc_close_also_cancels_a_waiting_attachment() {
        let env = setup("close-waiter").await;
        let id = env.id.clone();
        let target = env.target();
        let opening = tokio::spawn(async move { create(None, &id, target, 80, 24).await });
        wait_event("ssh:hostkey").await;
        let waiting = create(None, &env.id, env.target(), 120, 40);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        crate::kill_pty(&env.id);
        assert_eq!(opening.await.unwrap()["error"], "cancelled");
        let result = tokio::time::timeout(Duration::from_secs(1), waiting).await.unwrap();
        assert_eq!(result["error"], "cancelled");
        assert!(!is_creating(&env.id));
    }

    #[tokio::test]
    async fn dropping_a_waiter_preserves_auth_and_kill_releases_it() {
        let env = setup("drop-waiter").await;
        let id = env.id.clone();
        let target = env.target();
        let opening = tokio::spawn(async move { create(None, &id, target, 80, 24).await });
        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        wait_event("ssh:auth").await;
        write(&env.id, "pending\r");
        resize(&env.id, 116, 42);
        {
            let waiting = create(None, &env.id, env.target(), 120, 40);
            tokio::pin!(waiting);
            assert!(futures::poll!(&mut waiting).is_pending());
        }
        {
            let creating = CREATING.lock().unwrap();
            let entry = &creating[&env.id];
            assert_eq!(entry.callers, 1);
            assert!(entry.handshake.auth.is_some());
            assert_eq!(entry.handshake.input.total, "pending\r".len());
            assert_eq!(entry.handshake.input.resize, Some((116, 42)));
        }
        kill(&env.id);
        assert_eq!(opening.await.unwrap()["error"], "cancelled");
        assert!(!owns(&env.id));
    }

    #[tokio::test]
    async fn cancelled_waiters_do_not_depend_on_old_owner_or_touch_replacement() {
        let env = setup("cancel-replace").await;
        let first = create(None, &env.id, env.target(), 80, 24);
        let waiting = create(None, &env.id, env.target(), 120, 40);
        tokio::pin!(first, waiting);
        assert!(futures::poll!(&mut first).is_pending());
        assert!(futures::poll!(&mut waiting).is_pending());
        kill(&env.id);

        let id = env.id.clone();
        let target = env.target();
        let replacement = tokio::spawn(async move { create(None, &id, target, 80, 24).await });
        wait_event("ssh:hostkey").await;
        write(&env.id, "replacement\r");
        let result = tokio::time::timeout(Duration::from_secs(1), waiting).await.unwrap();
        assert_eq!(result["error"], "cancelled");
        assert_eq!(first.await["error"], "cancelled");
        {
            let creating = CREATING.lock().unwrap();
            let entry = &creating[&env.id];
            assert_eq!(entry.callers, 1);
            assert_eq!(entry.handshake.input.total, "replacement\r".len());
            assert!(entry.handshake.hostkey.is_some());
        }
        hostkey_respond(&env.id, true);
        wait_event("ssh:auth").await;
        auth_respond(&env.id, Some("secret".into()), false);
        assert_eq!(replacement.await.unwrap()["success"], true);
        assert!(!is_creating(&env.id));
    }

    #[tokio::test]
    async fn kill_during_pending_create_aborts_and_recreate_succeeds() {
        let env = setup("strictmode").await;
        let id = env.id.clone();
        let target = env.target();
        let first = tokio::spawn(async move { create(None, &id, target, 80, 24).await });


        wait_event("ssh:hostkey").await;
        kill(&env.id);
        let result1 = first.await.unwrap();
        assert_eq!(result1["success"], false, "killed create must fail: {result1}");
        assert!(!exists(&env.id));


        TEST_EVENTS.lock().unwrap().clear();
        let id2 = env.id.clone();
        let target2 = env.target();
        let second = tokio::spawn(async move { create(None, &id2, target2, 80, 24).await });
        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        wait_event("ssh:auth").await;
        auth_respond(&env.id, Some("secret".into()), false);
        let result2 = second.await.unwrap();
        assert_eq!(result2["success"], true, "recreate failed: {result2}");
        assert!(exists(&env.id));
    }

    #[tokio::test]
    async fn concurrent_create_waits_and_attaches_to_in_flight() {
        let env = setup("dupe").await;
        let id1 = env.id.clone();
        let target1 = env.target();
        let first = tokio::spawn(async move { create(None, &id1, target1, 80, 24).await });


        wait_event("ssh:hostkey").await;
        let id2 = env.id.clone();
        let target2 = env.target();
        let second = tokio::spawn(async move { create(None, &id2, target2, 80, 24).await });
        tokio::time::sleep(Duration::from_millis(100)).await;

        hostkey_respond(&env.id, true);
        wait_event("ssh:auth").await;
        auth_respond(&env.id, Some("secret".into()), false);

        let result1 = first.await.unwrap();
        let result2 = second.await.unwrap();
        assert_eq!(result1["success"], true, "first create failed: {result1}");
        assert_eq!(result2["success"], true, "attach failed: {result2}");

        let events = TEST_EVENTS.lock().unwrap();
        assert_eq!(events.iter().filter(|(e, _)| e == "ssh:hostkey").count(), 1);
        assert_eq!(events.iter().filter(|(e, _)| e == "ssh:auth").count(), 1);
    }

    #[tokio::test]
    async fn connect_hostkey_rejected_fails() {
        let env = setup("distrust").await;
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });

        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, false);

        let result = task.await.unwrap();
        assert_eq!(result["success"], false);
        assert!(!exists(&env.id));

        assert!(!env.known_hosts.exists());
    }




    async fn setup_on(name: &str, port: u16) -> TestEnv {
        let guard = INTEGRATION_LOCK.lock().unwrap();
        TEST_EVENTS.lock().unwrap().clear();
        let id = format!("sshconn-test-{name}-{}", std::process::id());
        let dir = std::env::temp_dir().join(format!("patty-sshconn-test-{}", std::process::id()));
        let known_hosts = dir.join(format!("known_hosts-{name}"));
        *KNOWN_HOSTS_OVERRIDE.lock().unwrap() = Some(known_hosts.clone());
        TestEnv { _guard: guard, id, port, known_hosts }
    }


    async fn wait_event_payload(event: &str, needle: &str, attempts: u32) -> Option<String> {
        for _ in 0..attempts {
            {
                let events = TEST_EVENTS.lock().unwrap();
                if let Some((_, payload)) =
                    events.iter().find(|(e, p)| e == event && p.contains(needle))
                {
                    return Some(payload.clone());
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        None
    }


    #[derive(Clone, Default)]
    struct HangExecServer;

    #[derive(Default)]
    struct HangExecHandler;

    impl server::Server for HangExecServer {
        type Handler = HangExecHandler;
        fn new_client(&mut self, _addr: Option<std::net::SocketAddr>) -> HangExecHandler {
            HangExecHandler
        }
    }

    impl server::Handler for HangExecHandler {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
            if user == "test" && password == "secret" {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn channel_open_session(
            &mut self,
            _channel: Channel<server::Msg>,
            reply: ChannelOpenHandle,
            _session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn pty_request(
            &mut self,
            channel: ChannelId,
            _term: &str,
            _col_width: u32,
            _row_height: u32,
            _pix_width: u32,
            _pix_height: u32,
            _modes: &[(russh::Pty, u32)],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            Ok(())
        }

        async fn shell_request(
            &mut self,
            channel: ChannelId,
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: ChannelId,
            _data: &[u8],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {

            session.channel_success(channel)?;
            Ok(())
        }
    }

    async fn start_hang_server() -> u16 {
        let config = Arc::new(server::Config {
            auth_rejection_time: Duration::from_millis(1),
            auth_rejection_time_initial: Some(Duration::from_millis(1)),
            keys: vec![keys::PrivateKey::random(&mut rand::rng(), keys::Algorithm::Ed25519)
                .unwrap()],
            ..Default::default()
        });
        let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let mut server = HangExecServer;
        tokio::spawn(async move {
            let _ = server.run_on_socket(config, &socket).await;
        });
        port
    }

    #[tokio::test]
    async fn metrics_report_stale_when_remote_exec_hangs() {

        let port = start_hang_server().await;
        let env = setup_on("metrics-hang", port).await;
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });

        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        answer_auth(&env.id, Some("secret")).await;

        let result = task.await.unwrap();
        assert_eq!(result["success"], true, "create failed: {result}");

        metrics_start(None, &env.id);

        let payload =
            wait_event_payload(&format!("ssh:metrics:{}", env.id), "stale", 150).await;

        drop(env);
        assert!(
            payload.is_some(),
            "metrics loop never reported stale for a wedged remote (15s window)"
        );
    }


    #[derive(Clone, Default)]
    struct RejectChannelServer {
        drops: Arc<std::sync::atomic::AtomicUsize>,
    }

    struct RejectChannelHandler {
        drops: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl Drop for RejectChannelHandler {
        fn drop(&mut self) {
            self.drops.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }

    impl server::Server for RejectChannelServer {
        type Handler = RejectChannelHandler;
        fn new_client(&mut self, _addr: Option<std::net::SocketAddr>) -> RejectChannelHandler {
            RejectChannelHandler { drops: self.drops.clone() }
        }
    }

    impl server::Handler for RejectChannelHandler {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
            if user == "test" && password == "secret" {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn channel_open_session(
            &mut self,
            _channel: Channel<server::Msg>,
            reply: ChannelOpenHandle,
            _session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            reply.reject(russh::ChannelOpenFailure::AdministrativelyProhibited).await;
            Ok(())
        }
    }

    async fn start_reject_channel_server(drops: Arc<std::sync::atomic::AtomicUsize>) -> u16 {
        let config = Arc::new(server::Config {
            auth_rejection_time: Duration::from_millis(1),
            auth_rejection_time_initial: Some(Duration::from_millis(1)),
            keys: vec![keys::PrivateKey::random(&mut rand::rng(), keys::Algorithm::Ed25519)
                .unwrap()],
            ..Default::default()
        });
        let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let mut server = RejectChannelServer { drops };
        tokio::spawn(async move {
            let _ = server.run_on_socket(config, &socket).await;
        });
        port
    }

    #[tokio::test]
    async fn channel_stage_failure_tears_down_connection() {

        let drops = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let port = start_reject_channel_server(drops.clone()).await;
        let env = setup_on("reject-channel", port).await;
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });

        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        answer_auth(&env.id, Some("secret")).await;

        let result = task.await.unwrap();
        assert_eq!(result["success"], false, "create should fail: {result}");
        let error = result["error"].as_str().unwrap();
        assert!(error.starts_with("channel: "), "unexpected error: {error}");
        assert!(!exists(&env.id));

        let mut torn_down = false;
        for _ in 0..50 {
            if drops.load(std::sync::atomic::Ordering::SeqCst) > 0 {
                torn_down = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        assert!(
            torn_down,
            "server never observed connection teardown after channel-stage failure"
        );
    }


    #[derive(Clone, Default)]
    struct ExitOrderServer {
        status_first: bool,
        status: u32,
    }

    #[derive(Default)]
    struct ExitOrderHandler {
        status_first: bool,
        status: u32,
    }

    impl server::Server for ExitOrderServer {
        type Handler = ExitOrderHandler;
        fn new_client(&mut self, _addr: Option<std::net::SocketAddr>) -> ExitOrderHandler {
            ExitOrderHandler { status_first: self.status_first, status: self.status }
        }
    }

    impl server::Handler for ExitOrderHandler {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
            if user == "test" && password == "secret" {
                Ok(Auth::Accept)
            } else {
                Ok(Auth::reject())
            }
        }

        async fn channel_open_session(
            &mut self,
            _channel: Channel<server::Msg>,
            reply: ChannelOpenHandle,
            _session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn pty_request(
            &mut self,
            channel: ChannelId,
            _term: &str,
            _col_width: u32,
            _row_height: u32,
            _pix_width: u32,
            _pix_height: u32,
            _modes: &[(russh::Pty, u32)],
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            Ok(())
        }

        async fn shell_request(
            &mut self,
            channel: ChannelId,
            session: &mut ServerSession,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            session.data(channel, b"bye\r\n".to_vec())?;
            if self.status_first {
                session.exit_status_request(channel, self.status)?;
                session.eof(channel)?;
            } else {
                session.eof(channel)?;
                tokio::time::sleep(Duration::from_millis(300)).await;
                session.exit_status_request(channel, self.status)?;
            }
            session.close(channel)?;
            Ok(())
        }
    }

    async fn start_exit_order_server(status_first: bool, status: u32) -> u16 {
        let config = Arc::new(server::Config {
            auth_rejection_time: Duration::from_millis(1),
            auth_rejection_time_initial: Some(Duration::from_millis(1)),
            keys: vec![keys::PrivateKey::random(&mut rand::rng(), keys::Algorithm::Ed25519)
                .unwrap()],
            ..Default::default()
        });
        let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let mut server = ExitOrderServer { status_first, status };
        tokio::spawn(async move {
            let _ = server.run_on_socket(config, &socket).await;
        });
        port
    }

    async fn connect_to(env: &TestEnv) -> Value {
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });
        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        answer_auth(&env.id, Some("secret")).await;
        task.await.unwrap()
    }

    fn data_events(id: &str) -> String {
        TEST_EVENTS
            .lock()
            .unwrap()
            .iter()
            .filter(|(e, _)| e == &format!("pty:data:{id}"))
            .map(|(_, p)| serde_json::from_str::<String>(p).unwrap_or_default())
            .collect()
    }

    #[tokio::test]
    async fn exit_status_survives_eof_before_close() {
        let port = start_exit_order_server(false, 7).await;
        let env = setup_on("eof-before-status", port).await;
        let result = connect_to(&env).await;
        assert_eq!(result["success"], true, "create failed: {result}");

        let payload = wait_event(&format!("pty:exit:{}", env.id)).await;
        assert_eq!(
            payload, "7",
            "the server sent EOF, then exit status 7, then closed; a loop that ends at EOF \
             reports 0 for every remote exit code",
        );
    }

    #[tokio::test]
    async fn exit_status_recorded_when_status_precedes_eof() {
        let port = start_exit_order_server(true, 9).await;
        let env = setup_on("status-before-eof", port).await;
        let result = connect_to(&env).await;
        assert_eq!(result["success"], true, "create failed: {result}");

        let payload = wait_event(&format!("pty:exit:{}", env.id)).await;
        assert_eq!(payload, "9", "exit status must survive the EOF that follows it");
    }

    #[tokio::test]
    async fn input_during_connect_reaches_the_server_in_order() {
        let env = setup("pending-input").await;
        let id = env.id.clone();
        let target = env.target();
        let task = tokio::spawn(async move { create(None, &id, target, 80, 24).await });

        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        wait_event("ssh:auth").await;
        assert!(!exists(&env.id), "no session may exist before auth is answered");

        write(&env.id, "early-1;");
        write(&env.id, "early-2;");
        resize(&env.id, 132, 43);
        auth_respond(&env.id, Some("secret".into()), false);

        let result = task.await.unwrap();
        assert_eq!(result["success"], true, "create failed: {result}");
        write(&env.id, "late;");

        let echoed = wait_event_payload(&format!("pty:data:{}", env.id), "late;", 100).await;
        assert!(echoed.is_some(), "the session never echoed the post-connect input");

        let text = data_events(&env.id);
        let early = text.find("early-1;early-2;").unwrap_or_else(|| {
            panic!(
                "input typed while the connection was still being established never reached \
                 the server; session output was: {text:?}",
            )
        });
        let late = text.find("late;").expect("late input missing");
        assert!(early < late, "queued input must arrive before later input: {text:?}");

        let windows = TEST_WINDOW.lock().unwrap().clone();
        assert!(
            windows.contains(&(132, 43)),
            "a resize issued while the connection was being established never reached the \
             server; window changes seen: {windows:?}",
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn racing_creates_claim_the_channel_once() {
        let env = setup("claim-race").await;
        let start = Arc::new(tokio::sync::Barrier::new(4));
        let mut tasks = Vec::new();
        for _ in 0..4 {
            let id = env.id.clone();
            let target = env.target();
            let start = start.clone();
            tasks.push(tokio::spawn(async move {
                start.wait().await;
                create(None, &id, target, 80, 24).await
            }));
        }

        wait_event("ssh:hostkey").await;
        hostkey_respond(&env.id, true);
        wait_event("ssh:auth").await;
        auth_respond(&env.id, Some("secret".into()), false);

        for task in tasks {
            let result = task.await.unwrap();
            assert_eq!(result["success"], true, "create failed: {result}");
        }

        let events = TEST_EVENTS.lock().unwrap();
        let hostkeys = events.iter().filter(|(e, _)| e == "ssh:hostkey").count();
        let auths = events.iter().filter(|(e, _)| e == "ssh:auth").count();
        assert_eq!(
            (hostkeys, auths),
            (1, 1),
            "a racing create must attach to the in-flight connection instead of opening a \
             second one: {events:?}",
        );
    }

    #[tokio::test]
    async fn repeated_create_reuses_connected_channel_and_applies_latest_size() {
        let env = setup("sequential-ensure").await;
        let first = connect_to(&env).await;
        assert_eq!(first["success"], true, "create failed: {first}");
        write(&env.id, "before-ensure;");
        assert!(wait_event_payload(&format!("pty:data:{}", env.id), "before-ensure;", 100).await.is_some());

        let second = tokio::time::timeout(
            Duration::from_millis(500),
            create(None, &env.id, env.target(), 132, 43),
        )
        .await
        .expect("ensuring a connected channel must not reconnect or request authentication");
        assert_eq!(second["success"], true);
        assert_eq!(second["pid"], first["pid"]);
        assert!(second.get("windowsPty").is_none());
        write(&env.id, "after-ensure;");
        assert!(wait_event_payload(&format!("pty:data:{}", env.id), "after-ensure;", 100).await.is_some());
        for _ in 0..100 {
            if TEST_WINDOW.lock().unwrap().contains(&(132, 43)) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(TEST_WINDOW.lock().unwrap().contains(&(132, 43)));
        let events = TEST_EVENTS.lock().unwrap();
        assert_eq!(events.iter().filter(|(event, _)| event == "ssh:auth").count(), 1);
        assert!(!events.iter().any(|(event, _)| event == &format!("pty:exit:{}", env.id)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn queued_writes_keep_their_order_under_concurrency() {
        let env = setup("write-order").await;
        let result = connect_to(&env).await;
        assert_eq!(result["success"], true, "create failed: {result}");

        const COUNT: usize = 200;
        for i in 0..COUNT {
            write(&env.id, &format!("{i:03},"));
        }

        let last = format!("{:03},", COUNT - 1);
        let echoed = wait_event_payload(&format!("pty:data:{}", env.id), &last, 100).await;
        assert!(echoed.is_some(), "the server never received the last of {COUNT} writes");

        let text = data_events(&env.id);
        let seen: Vec<usize> = text
            .split(',')
            .filter_map(|chunk| chunk.trim().parse::<usize>().ok())
            .collect();
        assert_eq!(
            seen,
            (0..COUNT).collect::<Vec<_>>(),
            "writes must reach the server in call order",
        );
    }
}
