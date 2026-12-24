use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

const READY_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const HEALTH_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_STDERR_LINES: usize = 40;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SidecarLifecycleState {
    Starting,
    Ready,
    Crashed,
    Stopped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarConnectionInfo {
    pub host: String,
    pub port: u16,
    pub session_token: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatus {
    pub state: SidecarLifecycleState,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub version: Option<String>,
    pub error_message: Option<String>,
    pub recent_stderr: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ReadyHandshake {
    pub status: String,
    pub host: String,
    pub port: u16,
    pub version: String,
}

#[derive(Debug, Deserialize)]
struct HealthProbeBody {
    status: String,
}

struct SidecarInner {
    state: SidecarLifecycleState,
    child: Option<Child>,
    connection: Option<SidecarConnectionInfo>,
    error_message: Option<String>,
    recent_stderr: Arc<Mutex<VecDeque<String>>>,
}

pub struct SidecarManager {
    lifecycle_lock: Mutex<()>,
    inner: Mutex<SidecarInner>,
    ready_condvar: Condvar,
    shutdown_requested: AtomicBool,
}

impl Default for SidecarManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SidecarManager {
    pub fn new() -> Self {
        Self {
            lifecycle_lock: Mutex::new(()),
            inner: Mutex::new(SidecarInner {
                state: SidecarLifecycleState::Stopped,
                child: None,
                connection: None,
                error_message: None,
                recent_stderr: Arc::new(Mutex::new(VecDeque::with_capacity(MAX_STDERR_LINES))),
            }),
            ready_condvar: Condvar::new(),
            shutdown_requested: AtomicBool::new(false),
        }
    }

    pub fn start_in_background(self: &Arc<Self>) {
        self.shutdown_requested.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.inner.lock() {
            guard.state = SidecarLifecycleState::Starting;
            guard.connection = None;
            guard.error_message = None;
        }
        let manager_clone = Arc::clone(self);
        thread::spawn(move || {
            if let Ok(_lifecycle) = manager_clone.lifecycle_lock.lock() {
                let _ = manager_clone.start_locked(false);
            }
        });
    }

    pub fn wait_for_connection(&self, max_wait: Duration) -> Result<SidecarConnectionInfo, String> {
        let mut guard = self.inner.lock().map_err(|_| "Sidecar lock poisoned".to_string())?;
        let deadline = Instant::now() + max_wait;

        while guard.state == SidecarLifecycleState::Starting {
            if self.shutdown_requested.load(Ordering::SeqCst) {
                return Err("Sidecar đã nhận lệnh dừng.".to_string());
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("Quá thời gian chờ Python sidecar sẵn sàng.".to_string());
            }
            let remaining = deadline.saturating_duration_since(now);
            let (next_guard, wait_res) = self
                .ready_condvar
                .wait_timeout(guard, remaining)
                .map_err(|_| "Sidecar lock poisoned".to_string())?;
            guard = next_guard;
            if wait_res.timed_out() && guard.state == SidecarLifecycleState::Starting {
                return Err("Quá thời gian chờ Python sidecar sẵn sàng.".to_string());
            }
        }

        refresh_child_liveness(&mut guard);
        if guard.state == SidecarLifecycleState::Ready {
            if let Some(conn) = &guard.connection {
                return Ok(conn.clone());
            }
        }
        Err(guard
            .error_message
            .clone()
            .unwrap_or_else(|| "Sidecar chưa sẵn sàng.".to_string()))
    }

    pub fn start(&self) -> Result<SidecarConnectionInfo, String> {
        let _lifecycle = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "Sidecar lifecycle lock poisoned".to_string())?;
        self.start_locked(true)
    }

    fn start_locked(&self, reset_shutdown: bool) -> Result<SidecarConnectionInfo, String> {
        if reset_shutdown {
            self.shutdown_requested.store(false, Ordering::SeqCst);
        } else if self.shutdown_requested.load(Ordering::SeqCst) {
            self.shutdown_locked_with_state(SidecarLifecycleState::Stopped);
            return Err("Sidecar đã nhận lệnh dừng trước khi khởi chạy.".to_string());
        }
        self.shutdown_locked_with_state(SidecarLifecycleState::Starting);

        let backend_dir = resolve_backend_dir().map_err(|err| {
            self.record_failure(err.clone());
            err
        })?;
        let python_bin = resolve_python_executable(&backend_dir);
        let session_token = generate_ephemeral_token().map_err(|err| {
            self.record_failure(err.clone());
            err
        })?;

        let stderr_buf = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_STDERR_LINES)));
        {
            let mut guard = self.inner.lock().map_err(|_| "Sidecar lock poisoned".to_string())?;
            guard.state = SidecarLifecycleState::Starting;
            guard.connection = None;
            guard.error_message = None;
            guard.recent_stderr = Arc::clone(&stderr_buf);
        }

        let mut cmd = Command::new(&python_bin);
        cmd.arg("-m")
            .arg("app.cli")
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg("0")
            .current_dir(&backend_dir)
            .env("AIC_SESSION_TOKEN", &session_token)
            .env("PYTHONUNBUFFERED", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
        }

        let mut child = cmd.spawn().map_err(|err| {
            let msg = format!(
                "Không thể khởi chạy Python sidecar bằng '{}': {}",
                python_bin.display(),
                err
            );
            self.record_failure(msg.clone());
            msg
        })?;

        let stdout = child.stdout.take().ok_or_else(|| {
            let msg = "Không thể đọc stdout từ tiến trình Python sidecar.".to_string();
            let _ = terminate_child_process(&mut child);
            self.record_failure(msg.clone());
            msg
        })?;

        let stderr = child.stderr.take();
        if let Some(stderr_pipe) = stderr {
            let buf_clone = Arc::clone(&stderr_buf);
            let token_clone = session_token.clone();
            thread::spawn(move || {
                let reader = BufReader::new(stderr_pipe);
                for line_result in reader.lines() {
                    match line_result {
                        Ok(line) => {
                            let safe_line = redact_token(&line, &token_clone);
                            if let Ok(mut queue) = buf_clone.lock() {
                                if queue.len() >= MAX_STDERR_LINES {
                                    queue.pop_front();
                                }
                                queue.push_back(safe_line);
                            }
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut sent_first = false;
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        if !sent_first {
                            let _ = tx.send(Err(
                                "Python sidecar đã thoát trước khi gửi tín hiệu ready.".to_string(),
                            ));
                        }
                        break;
                    }
                    Ok(_) => {
                        let trimmed = line.trim();
                        if !sent_first && !trimmed.is_empty() {
                            sent_first = true;
                            let _ = tx.send(Ok(trimmed.to_string()));
                        }
                    }
                    Err(err) => {
                        if !sent_first {
                            let _ = tx.send(Err(format!("Lỗi đọc stdout của sidecar: {}", err)));
                        }
                        break;
                    }
                }
            }
        });

        let handshake_deadline = Instant::now() + READY_HANDSHAKE_TIMEOUT;
        let ready_line = loop {
            if self.shutdown_requested.load(Ordering::SeqCst) {
                let _ = terminate_child_process(&mut child);
                self.shutdown_locked_with_state(SidecarLifecycleState::Stopped);
                return Err("Sidecar đã nhận lệnh dừng.".to_string());
            }
            let now = Instant::now();
            if now >= handshake_deadline {
                let _ = terminate_child_process(&mut child);
                let msg = self.format_startup_error(
                    "Quá thời gian chờ tín hiệu ready (15s) từ Python sidecar.",
                    &stderr_buf,
                );
                self.record_failure(msg.clone());
                return Err(msg);
            }
            let step = Duration::from_millis(250).min(handshake_deadline.saturating_duration_since(now));
            match rx.recv_timeout(step) {
                Ok(Ok(line)) => break line,
                Ok(Err(err)) => {
                    let _ = terminate_child_process(&mut child);
                    let msg = self.format_startup_error(&err, &stderr_buf);
                    self.record_failure(msg.clone());
                    return Err(msg);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let _ = terminate_child_process(&mut child);
                    let msg = self.format_startup_error(
                        "Kênh stdout của Python sidecar đã đóng trước khi sẵn sàng.",
                        &stderr_buf,
                    );
                    self.record_failure(msg.clone());
                    return Err(msg);
                }
            }
        };

        let handshake = match parse_ready_handshake(&ready_line) {
            Ok(hs) => hs,
            Err(err) => {
                let _ = terminate_child_process(&mut child);
                let msg = self.format_startup_error(&err, &stderr_buf);
                self.record_failure(msg.clone());
                return Err(msg);
            }
        };

        if let Err(err) = probe_health_with_retry_cancelable(
            &handshake.host,
            handshake.port,
            HEALTH_HANDSHAKE_TIMEOUT,
            &self.shutdown_requested,
        ) {
            let _ = terminate_child_process(&mut child);
            if self.shutdown_requested.load(Ordering::SeqCst) {
                self.shutdown_locked_with_state(SidecarLifecycleState::Stopped);
                return Err("Sidecar đã nhận lệnh dừng.".to_string());
            }
            let msg = self.format_startup_error(&err, &stderr_buf);
            self.record_failure(msg.clone());
            return Err(msg);
        }

        let info = SidecarConnectionInfo {
            host: handshake.host,
            port: handshake.port,
            session_token,
            version: handshake.version,
        };

        {
            let mut guard = self.inner.lock().map_err(|_| "Sidecar lock poisoned".to_string())?;
            guard.state = SidecarLifecycleState::Ready;
            guard.child = Some(child);
            guard.connection = Some(info.clone());
            guard.error_message = None;
        }
        self.ready_condvar.notify_all();

        Ok(info)
    }

    pub fn get_connection(&self) -> Result<SidecarConnectionInfo, String> {
        let mut guard = self.inner.lock().map_err(|_| "Sidecar lock poisoned".to_string())?;
        refresh_child_liveness(&mut guard);
        if guard.state == SidecarLifecycleState::Ready {
            if let Some(conn) = &guard.connection {
                return Ok(conn.clone());
            }
        }
        Err(guard
            .error_message
            .clone()
            .unwrap_or_else(|| "Sidecar chưa sẵn sàng.".to_string()))
    }

    pub fn get_status(&self) -> SidecarStatus {
        let Ok(mut guard) = self.inner.lock() else {
            return SidecarStatus {
                state: SidecarLifecycleState::Crashed,
                host: None,
                port: None,
                version: None,
                error_message: Some("Sidecar mutex bị lỗi.".to_string()),
                recent_stderr: vec![],
            };
        };

        refresh_child_liveness(&mut guard);

        let stderr_lines = guard
            .recent_stderr
            .lock()
            .map(|q| q.iter().cloned().collect())
            .unwrap_or_default();

        SidecarStatus {
            state: guard.state.clone(),
            host: guard.connection.as_ref().map(|c| c.host.clone()),
            port: guard.connection.as_ref().map(|c| c.port),
            version: guard.connection.as_ref().map(|c| c.version.clone()),
            error_message: guard.error_message.clone(),
            recent_stderr: stderr_lines,
        }
    }

    pub fn restart(&self) -> Result<SidecarConnectionInfo, String> {
        let _lifecycle = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "Sidecar lifecycle lock poisoned".to_string())?;
        self.shutdown_locked();
        self.start_locked(true)
    }

    pub fn shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::SeqCst);
        self.ready_condvar.notify_all();
        let Ok(_lifecycle) = self.lifecycle_lock.lock() else {
            return;
        };
        self.shutdown_locked();
    }

    fn shutdown_locked(&self) {
        self.shutdown_locked_with_state(SidecarLifecycleState::Stopped);
    }

    fn shutdown_locked_with_state(&self, next_state: SidecarLifecycleState) {
        {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if let Some(mut child) = guard.child.take() {
                let _ = terminate_child_process(&mut child);
            }
            guard.connection = None;
            if next_state == SidecarLifecycleState::Starting {
                guard.state = SidecarLifecycleState::Starting;
                guard.error_message = None;
            } else if guard.state != SidecarLifecycleState::Crashed {
                guard.state = next_state;
            }
        }
        self.ready_condvar.notify_all();
    }

    fn record_failure(&self, message: String) {
        {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.state = SidecarLifecycleState::Crashed;
            guard.connection = None;
            guard.error_message = Some(message);
        }
        self.ready_condvar.notify_all();
    }

    fn format_startup_error(&self, reason: &str, stderr_buf: &Arc<Mutex<VecDeque<String>>>) -> String {
        let tail = stderr_buf
            .lock()
            .map(|q| q.iter().rev().take(3).cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        if tail.is_empty() {
            reason.to_string()
        } else {
            let joined = tail.into_iter().rev().collect::<Vec<_>>().join(" | ");
            format!("{} (Chi tiết: {})", reason, joined)
        }
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn refresh_child_liveness(guard: &mut SidecarInner) {
    let Some(child) = guard.child.as_mut() else {
        return;
    };
    match child.try_wait() {
        Ok(Some(status)) => {
            guard.child = None;
            guard.connection = None;
            guard.state = SidecarLifecycleState::Crashed;
            guard.error_message = Some(format!(
                "Python sidecar đã dừng đột ngột (exit status: {}).",
                status
            ));
        }
        Ok(None) => {}
        Err(err) => {
            guard.child = None;
            guard.connection = None;
            guard.state = SidecarLifecycleState::Crashed;
            guard.error_message = Some(format!("Không thể kiểm tra tiến trình sidecar: {}", err));
        }
    }
}

fn terminate_child_process(child: &mut Child) -> std::io::Result<()> {
    if let Ok(Some(_)) = child.try_wait() {
        return Ok(());
    }

    #[cfg(windows)]
    {
        let pid = child.id();
        let mut kill_cmd = Command::new("taskkill");
        kill_cmd
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = kill_cmd.status();
    }

    let _ = child.kill();
    let _ = child.wait();
    Ok(())
}

pub fn generate_ephemeral_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)
        .map_err(|err| format!("Không thể sinh token phiên ngẫu nhiên: {}", err))?;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{:02x}", b));
    }
    Ok(out)
}

pub fn redact_token(text: &str, token: &str) -> String {
    if token.is_empty() {
        return text.to_string();
    }
    text.replace(token, "[REDACTED]")
}

pub fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

pub fn parse_ready_handshake(line: &str) -> Result<ReadyHandshake, String> {
    let parsed: ReadyHandshake = serde_json::from_str(line.trim())
        .map_err(|err| format!("Handshake JSON từ sidecar không hợp lệ: {}", err))?;

    if parsed.status != "ready" {
        return Err(format!("Sidecar trả trạng thái không mong đợi: '{}'", parsed.status));
    }
    if !is_loopback_host(&parsed.host) {
        return Err(format!(
            "Vi phạm bảo mật: Sidecar không bind loopback ('{}').",
            parsed.host
        ));
    }
    if parsed.port == 0 {
        return Err("Sidecar trả về port 0 không hợp lệ sau khi bind.".to_string());
    }
    Ok(parsed)
}

pub fn resolve_backend_dir() -> Result<PathBuf, String> {
    if let Ok(explicit) = env::var("AIC_BACKEND_DIR") {
        let candidate = PathBuf::from(explicit);
        if candidate.join("app").join("cli.py").is_file() {
            return Ok(candidate);
        }
        return Err(format!(
            "AIC_BACKEND_DIR='{}' không chứa app/cli.py.",
            candidate.display()
        ));
    }

    let mut search_roots = Vec::new();
    if let Ok(cwd) = env::current_dir() {
        search_roots.push(cwd);
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            search_roots.push(parent.to_path_buf());
        }
    }

    for root in search_roots {
        for ancestor in root.ancestors() {
            let direct = ancestor.join("backend");
            if direct.join("app").join("cli.py").is_file() {
                return Ok(direct);
            }
            if ancestor.join("app").join("cli.py").is_file() {
                return Ok(ancestor.to_path_buf());
            }
        }
    }

    Err("Không tìm thấy thư mục backend chứa app/cli.py.".to_string())
}

pub fn resolve_python_executable(backend_dir: &Path) -> PathBuf {
    if let Ok(explicit) = env::var("AIC_PYTHON_BIN") {
        let candidate = PathBuf::from(explicit);
        if candidate.is_file() {
            return candidate;
        }
    }

    #[cfg(windows)]
    let venv_python = backend_dir.join(".venv").join("Scripts").join("python.exe");
    #[cfg(not(windows))]
    let venv_python = backend_dir.join(".venv").join("bin").join("python");

    if venv_python.is_file() {
        return venv_python;
    }

    PathBuf::from("python")
}

pub fn probe_health_with_retry(host: &str, port: u16, timeout: Duration) -> Result<(), String> {
    let never_cancel = AtomicBool::new(false);
    probe_health_with_retry_cancelable(host, port, timeout, &never_cancel)
}

fn probe_health_with_retry_cancelable(
    host: &str,
    port: u16,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let mut last_err = String::new();

    while Instant::now() < deadline {
        if cancel.load(Ordering::SeqCst) {
            return Err("Đã hủy health handshake do sidecar đang dừng.".to_string());
        }
        match probe_health_loopback(host, port, Duration::from_millis(250)) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = err;
                if cancel.load(Ordering::SeqCst) {
                    return Err("Đã hủy health handshake do sidecar đang dừng.".to_string());
                }
                thread::sleep(Duration::from_millis(120));
            }
        }
    }

    Err(format!(
        "Health handshake tới http://{}:{}/api/v1/health thất bại: {}",
        host, port, last_err
    ))
}

pub fn probe_health_loopback(host: &str, port: u16, timeout: Duration) -> Result<(), String> {
    if !is_loopback_host(host) {
        return Err(format!("Từ chối probe host không phải loopback: '{}'", host));
    }

    let addr: SocketAddr = (host, port)
        .to_socket_addrs()
        .map_err(|err| format!("Không thể phân giải địa chỉ {}:{}: {}", host, port, err))?
        .next()
        .ok_or_else(|| format!("Không có địa chỉ socket cho {}:{}", host, port))?;

    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|err| format!("Không thể kết nối TCP tới {}:{}: {}", host, port, err))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let req = format!(
        "GET /api/v1/health HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\nAccept: application/json\r\n\r\n",
        host, port
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|err| format!("Lỗi gửi health probe: {}", err))?;

    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|err| format!("Lỗi đọc phản hồi health probe: {}", err))?;

    let (headers, body) = raw
        .split_once("\r\n\r\n")
        .ok_or_else(|| "Phản hồi HTTP health không hợp lệ.".to_string())?;

    let status_line = headers.lines().next().unwrap_or_default();
    if !status_line.contains("200") {
        return Err(format!("Health endpoint trả mã lỗi: {}", status_line));
    }

    let parsed: HealthProbeBody = serde_json::from_str(body.trim())
        .map_err(|err| format!("JSON health không hợp lệ: {}", err))?;

    if parsed.status != "healthy" {
        return Err(format!("Sidecar báo trạng thái '{}'", parsed.status));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn ephemeral_tokens_are_unique_64_hex_chars() {
        let t1 = generate_ephemeral_token().expect("token 1");
        let t2 = generate_ephemeral_token().expect("token 2");
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert_ne!(t1, t2);
        assert!(t1.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn parse_ready_handshake_accepts_valid_loopback() {
        let hs = parse_ready_handshake(
            r#"{"status":"ready","host":"127.0.0.1","port":54321,"version":"0.5.0"}"#,
        )
        .expect("valid handshake");
        assert_eq!(hs.host, "127.0.0.1");
        assert_eq!(hs.port, 54321);
        assert_eq!(hs.version, "0.5.0");
    }

    #[test]
    fn parse_ready_handshake_rejects_non_loopback_and_zero_port() {
        assert!(parse_ready_handshake(
            r#"{"status":"ready","host":"0.0.0.0","port":8000,"version":"0.5.0"}"#
        )
        .is_err());
        assert!(parse_ready_handshake(
            r#"{"status":"ready","host":"127.0.0.1","port":0,"version":"0.5.0"}"#
        )
        .is_err());
        assert!(parse_ready_handshake(r#"{"status":"booting","host":"127.0.0.1","port":8000,"version":"0.5.0"}"#).is_err());
    }

    #[test]
    fn probe_health_loopback_succeeds_against_mock_server() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let port = listener.local_addr().expect("local addr").port();

        let server = thread::spawn(move || {
            if let Ok((mut conn, _)) = listener.accept() {
                let mut buf = [0u8; 512];
                let _ = conn.read(&mut buf);
                let body = r#"{"status":"healthy","version":"0.5.0","environment":"test","uptime_seconds":0.1,"active_sessions":0}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = conn.write_all(resp.as_bytes());
            }
        });

        probe_health_loopback("127.0.0.1", port, Duration::from_secs(2))
            .expect("health probe should pass");
        let _ = server.join();
    }

    #[test]
    fn resolve_backend_dir_finds_repo_backend() {
        let dir = resolve_backend_dir().expect("should locate repo backend/");
        assert!(dir.join("app").join("cli.py").is_file());
    }

    #[test]
    fn sidecar_lifecycle_starts_and_shuts_down_cleanly() {
        let backend_dir = resolve_backend_dir().expect("backend dir");
        let python_bin = resolve_python_executable(&backend_dir);
        if Command::new(&python_bin).arg("--version").output().is_err() {
            return;
        }

        let manager = SidecarManager::new();
        let conn = manager.start().expect("sidecar should start cleanly");
        assert_eq!(conn.host, "127.0.0.1");
        assert!(conn.port > 0);
        assert_eq!(conn.session_token.len(), 64);

        let status_ready = manager.get_status();
        assert_eq!(status_ready.state, SidecarLifecycleState::Ready);

        manager.shutdown();
        let status_stopped = manager.get_status();
        assert_eq!(status_stopped.state, SidecarLifecycleState::Stopped);
        assert!(probe_health_loopback("127.0.0.1", conn.port, Duration::from_millis(300)).is_err());

        // Serialized idempotent shutdown must not deadlock or panic.
        manager.shutdown();
    }

    #[test]
    fn wait_for_connection_wakes_on_ready() {
        let manager = Arc::new(SidecarManager::new());
        {
            let mut guard = manager.inner.lock().expect("lock inner");
            guard.state = SidecarLifecycleState::Starting;
        }

        let bg = Arc::clone(&manager);
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(40));
            {
                let mut guard = bg.inner.lock().expect("lock inner");
                guard.state = SidecarLifecycleState::Ready;
                guard.connection = Some(SidecarConnectionInfo {
                    host: "127.0.0.1".to_string(),
                    port: 54321,
                    session_token: "tok".to_string(),
                    version: "0.5.0".to_string(),
                });
            }
            bg.ready_condvar.notify_all();
        });

        let conn = manager
            .wait_for_connection(Duration::from_secs(2))
            .expect("wait_for_connection should wake and return Ready connection");
        assert_eq!(conn.port, 54321);
        let _ = handle.join();
    }

    #[test]
    fn wait_for_connection_wakes_on_crash_and_shutdown() {
        let manager = Arc::new(SidecarManager::new());
        {
            let mut guard = manager.inner.lock().expect("lock inner");
            guard.state = SidecarLifecycleState::Starting;
        }

        let bg_crash = Arc::clone(&manager);
        let crash_handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            bg_crash.record_failure("boom".to_string());
        });

        let err = manager
            .wait_for_connection(Duration::from_secs(2))
            .expect_err("wait_for_connection should return error on crash");
        assert!(err.contains("boom"));
        let _ = crash_handle.join();

        let manager_shutdown = Arc::new(SidecarManager::new());
        {
            let mut guard = manager_shutdown.inner.lock().expect("lock inner");
            guard.state = SidecarLifecycleState::Starting;
        }
        let bg_shutdown = Arc::clone(&manager_shutdown);
        let shutdown_handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            bg_shutdown.shutdown();
        });

        let shutdown_err = manager_shutdown
            .wait_for_connection(Duration::from_secs(2))
            .expect_err("wait_for_connection should wake immediately on shutdown");
        assert!(!shutdown_err.is_empty());
        let _ = shutdown_handle.join();
    }
}
