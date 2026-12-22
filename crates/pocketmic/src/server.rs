use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query, Request, State,
    },
    http::{header, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use serde::Serialize;
use std::collections::HashMap;
use std::net::TcpListener;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::audio::{Audio, Cmd};
use crate::tls::Cert;

const INDEX: &str = include_str!("../../../web/index.html");
const DESKTOP_HTML: &str = include_str!("../../../web/desktop.html");
const DESKTOP_JS: &str = include_str!("../../../web/desktop.js");
const DESKTOP_CSS: &str = include_str!("../../../web/desktop.css");
const APP_JS: &str = include_str!("../../../web/app.js");
const WORKLET_JS: &str = include_str!("../../../web/worklet.js");
const STYLE_CSS: &str = include_str!("../../../web/style.css");
const SW_JS: &str = include_str!("../../../web/sw.js");
const ICON_SVG: &str = include_str!("../../../web/icon.svg");
const ICON_192: &[u8] = include_bytes!("../../../web/icon-192.png");
const ICON_512: &[u8] = include_bytes!("../../../web/icon-512.png");
const ICON_MASKABLE: &[u8] = include_bytes!("../../../web/icon-maskable-512.png");
const SETUP_HTML: &str = include_str!("../../../web/setup.html");
const INSTALL_HELP: &str = include_str!("../../../web/install-help.html");

/// Local wall-clock time for log lines: HH:MM:SS.
fn stamp() -> String {
    let t = time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc());
    format!("{:02}:{:02}:{:02}", t.hour(), t.minute(), t.second())
}

/// Shared state for both listeners: the phone page (HTTPS) and the panel (HTTP).
#[derive(Clone)]
pub struct AppState {
    audio: Arc<Audio>,
    token: Arc<String>,
    phone_port: u16,
    setup_port: u16,
    ca_der: Arc<Vec<u8>>,
    active: Arc<AtomicU64>,
    next_id: Arc<AtomicU64>,
    peers: Arc<AtomicU64>,
    /// Release check state, shared with the update thread.
    pub update: Arc<std::sync::Mutex<crate::update::UpdateState>>,
}

impl AppState {
    pub fn new(
        phone_port: u16,
        token: String,
        audio: Arc<Audio>,
        ca_der: Vec<u8>,
        setup_port: u16,
    ) -> Self {
        AppState {
            audio,
            token: Arc::new(token),
            phone_port,
            setup_port,
            ca_der: Arc::new(ca_der),
            active: Arc::new(AtomicU64::new(0)),
            next_id: Arc::new(AtomicU64::new(0)),
            peers: Arc::new(AtomicU64::new(0)),
            update: Arc::new(std::sync::Mutex::new(Default::default())),
        }
    }
}

#[derive(Serialize)]
struct StatusBody {
    device: String,
    sample_rate: u32,
    channels: u16,
    buffer_ms: f32,
    underruns: u64,
    peak: f32,
    net_ms: f32,
    prefill_ms: f32,
    latency_ms: f32,
    profile: String,
    online: bool,
    clients: u64,
    port: u16,
    url: String,
    setup_url: String,
    /// A virtual cable is installed and PocketMic plays into it.
    virtual_name: String,
    virtual_ready: bool,
    /// Virtual microphones the user can pick in Discord, Zoom or OBS.
    virtual_mics: Vec<String>,
    version: &'static str,
    /// A newer release exists on GitHub.
    update_available: bool,
    latest_version: String,
    release_url: String,
    update_checking: bool,
    update_checked: bool,
    update_error: String,
}

/// Plain-language security headers for every page and asset.
const H_NOSNIFF: header::HeaderName = header::HeaderName::from_static("x-content-type-options");
const H_REFERRER: header::HeaderName = header::HeaderName::from_static("referrer-policy");

/// Bind a LAN socket before anything else, so a busy port fails fast.
pub fn bind(port: u16) -> Result<TcpListener, String> {
    TcpListener::bind(("0.0.0.0", port)).map_err(|e| format!("cannot listen on port {port}: {e}"))
}

pub fn bind_loopback(port: u16) -> Result<TcpListener, String> {
    TcpListener::bind(("127.0.0.1", port))
        .map_err(|e| format!("cannot listen on port {port}: {e}"))
}

/// Router for the phone: the page, its assets and the audio socket.
pub fn phone_router(state: AppState) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/trust", get(trust))
        .route("/install-help", get(install_help))
        .route("/ws", get(ws_upgrade))
        .route("/manifest.webmanifest", get(manifest))
        .route("/{*path}", get(asset))
        .with_state(state)
}

/// Setup page: plain HTTP on the LAN, so the phone can download the CA before
/// it trusts the HTTPS page. No audio and no token here.
pub fn setup_router(state: AppState) -> Router {
    Router::new()
        .route("/", get(setup))
        .route("/setup", get(setup))
        .route("/pocketmic-ca.crt", get(ca_file))
        .route("/pocketmic.apk", get(apk_file))
        .route("/pocketmic-version", get(apk_version))
        .route("/icon-192.png", get(icon_192))
        .with_state(state)
}

pub async fn serve_setup(listener: TcpListener, app: Router) -> Result<(), String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let listener = tokio::net::TcpListener::from_std(listener).map_err(|e| e.to_string())?;
    axum::serve(listener, app)
        .await
        .map_err(|e| format!("setup server stopped: {e}"))
}

/// Router for the PC panel: plain HTTP on loopback, no TLS warnings.
pub fn panel_router(state: AppState) -> Router {
    Router::new()
        .route("/", get(desktop))
        .route("/desktop", get(desktop))
        .route("/api/status", get(status))
        .route("/api/devices", get(devices))
        .route("/api/device", post(set_device))
        .route("/api/check-update", post(check_update))
        .route("/api/update", post(update_now))
        .route("/api/qr.svg", get(qr))
        .route("/{*path}", get(asset))
        .layer(middleware::from_fn(panel_guard))
        .with_state(state)
}

/// Only this PC may use the panel: reject other Host names (DNS rebinding)
/// and state-changing requests without the page's own header.
async fn panel_guard(req: Request, next: Next) -> Response {
    let host_ok = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .map(|h| {
            let h = h.to_ascii_lowercase();
            h.starts_with("127.0.0.1") || h.starts_with("localhost") || h.starts_with("[::1]")
        })
        .unwrap_or(false);
    if !host_ok {
        return (StatusCode::FORBIDDEN, "forbidden").into_response();
    }
    if req.method() == Method::POST
        && req.headers().get("x-pocketmic").map(|v| v.as_bytes()) != Some(b"1".as_slice())
    {
        return (StatusCode::FORBIDDEN, "forbidden").into_response();
    }
    next.run(req).await
}

/// Serve the phone router over HTTPS. This is what makes the microphone work.
pub async fn serve_phone(
    listener: TcpListener,
    app: Router,
    cert: Cert,
) -> Result<(), String> {
    let config = axum_server::tls_rustls::RustlsConfig::from_pem(cert.cert_pem, cert.key_pem)
        .await
        .map_err(|e| format!("tls: {e}"))?;
    axum_server::from_tcp_rustls(listener, config)
        .serve(app.into_make_service())
        .await
        .map_err(|e| format!("server stopped: {e}"))
}

/// Serve the panel router over plain HTTP.
pub async fn serve_panel(listener: TcpListener, app: Router) -> Result<(), String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let listener = tokio::net::TcpListener::from_std(listener).map_err(|e| e.to_string())?;
    axum::serve(listener, app)
        .await
        .map_err(|e| format!("server stopped: {e}"))
}

async fn index() -> Response {
    html(INDEX)
}

/// Jump from the phone page to the plain HTTP setup page. A phone that has not
/// installed the certificate yet cannot install the app, so this is the way out.
async fn trust(State(st): State<AppState>) -> Response {
    (StatusCode::FOUND, [(header::LOCATION, crate::setup_url(st.setup_port))]).into_response()
}

/// Short help page for the "Install" button in Chrome.
async fn install_help() -> Response {
    html(INSTALL_HELP)
}

async fn setup() -> Response {
    html(SETUP_HTML)
}

/// The manifest is built per request so the installed app starts with the token.
async fn manifest(State(st): State<AppState>) -> Response {
    let token: &str = &st.token;
    let token: String = token
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let body = format!(
        concat!(
            "{{\n",
            "  \"name\": \"PocketMic\",\n",
            "  \"short_name\": \"PocketMic\",\n",
            "  \"description\": \"Use this phone as the microphone of your PC.\",\n",
            "  \"id\": \"/\",\n",
            "  \"start_url\": \"./?t={token}\",\n",
            "  \"scope\": \"./\",\n",
            "  \"display\": \"standalone\",\n",
            "  \"display_override\": [\"standalone\", \"minimal-ui\"],\n",
            "  \"orientation\": \"portrait\",\n",
            "  \"background_color\": \"#08090c\",\n",
            "  \"theme_color\": \"#08090c\",\n",
            "  \"categories\": [\"utilities\", \"productivity\"],\n",
            "  \"prefer_related_applications\": false,\n",
            "  \"icons\": [\n",
            "    {{ \"src\": \"icon-192.png\", \"sizes\": \"192x192\", \"type\": \"image/png\", \"purpose\": \"any\" }},\n",
            "    {{ \"src\": \"icon-512.png\", \"sizes\": \"512x512\", \"type\": \"image/png\", \"purpose\": \"any\" }},\n",
            "    {{ \"src\": \"icon-maskable-512.png\", \"sizes\": \"512x512\", \"type\": \"image/png\", \"purpose\": \"maskable\" }}\n",
            "  ]\n",
            "}}\n"
        ),
        token = token
    );
    (
        [
            (header::CONTENT_TYPE, "application/manifest+json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body,
    )
        .into_response()
}

/// Native Android app, served from the config folder so it can be updated
/// without rebuilding the desktop app.
async fn apk_file() -> Response {
    let path = crate::config_dir().join("pocketmic.apk");
    match std::fs::read(&path) {
        Ok(bytes) => (
            [
                (
                    header::CONTENT_TYPE,
                    "application/vnd.android.package-archive",
                ),
                (
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"PocketMic.apk\"",
                ),
                (header::CACHE_CONTROL, "no-store"),
                (H_NOSNIFF, "nosniff"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            format!("PocketMic.apk is not on this PC. Copy it to {}", path.display()),
        )
            .into_response(),
    }
}

async fn ca_file(State(st): State<AppState>) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/x-x509-ca-cert"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"pocketmic-ca.crt\"",
            ),
            (header::CACHE_CONTROL, "no-store"),
            (H_NOSNIFF, "nosniff"),
        ],
        st.ca_der.as_ref().clone(),
    )
        .into_response()
}

/// Version of the Android app on this PC. The phone app reads it to see if
/// the PC has a newer update for it.
async fn apk_version() -> Response {
    let v = crate::update::apk_version().unwrap_or_else(|| "0".to_string());
    (
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (H_NOSNIFF, "nosniff"),
        ],
        v,
    )
        .into_response()
}

async fn icon_192() -> Response {
    (
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::CACHE_CONTROL, "public, max-age=86400"),
        ],
        ICON_192,
    )
        .into_response()
}

async fn desktop() -> Response {
    html(DESKTOP_HTML)
}

fn html(body: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (H_NOSNIFF, "nosniff"),
            (H_REFERRER, "no-referrer"),
        ],
        body,
    )
        .into_response()
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "json" | "webmanifest" => "application/manifest+json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

fn find_asset(path: &str) -> Option<&'static [u8]> {
    match path {
        "app.js" => Some(APP_JS.as_bytes()),
        "desktop.js" => Some(DESKTOP_JS.as_bytes()),
        "desktop.css" => Some(DESKTOP_CSS.as_bytes()),
        "worklet.js" => Some(WORKLET_JS.as_bytes()),
        "style.css" => Some(STYLE_CSS.as_bytes()),
        "sw.js" => Some(SW_JS.as_bytes()),
        "icon.svg" => Some(ICON_SVG.as_bytes()),
        "icon-192.png" => Some(ICON_192),
        "icon-512.png" => Some(ICON_512),
        "icon-maskable-512.png" => Some(ICON_MASKABLE),
        _ => None,
    }
}

async fn asset(Path(path): Path<String>) -> Response {
    match find_asset(&path) {
        Some(body) => (
            [
                (header::CONTENT_TYPE, content_type(&path)),
                (header::CACHE_CONTROL, "no-store"),
                (H_NOSNIFF, "nosniff"),
            ],
            body,
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

fn snapshot(st: &AppState) -> StatusBody {
    let info = st.audio.info.lock().map(|i| i.clone()).unwrap_or_default();
    let (virtual_name, virtual_ready) = info_virtual(st);
    let (update_available, latest_version, release_url, update_checking, update_checked, update_error) =
        st.update
            .lock()
            .map(|u| {
                (
                    u.latest.is_some(),
                    u.latest.as_ref().map(|l| l.version.clone()).unwrap_or_default(),
                    u.latest.as_ref().map(|l| l.release_url.clone()).unwrap_or_default(),
                    u.checking,
                    u.checked,
                    u.error.clone().unwrap_or_default(),
                )
            })
            .unwrap_or_default();
    StatusBody {
        device: info.device,
        sample_rate: info.sample_rate,
        channels: info.channels,
        buffer_ms: info.buffer_ms,
        underruns: info.underruns,
        peak: info.peak,
        net_ms: info.net_ms,
        prefill_ms: info.prefill_ms,
        latency_ms: info.buffer_ms + info.net_ms,
        profile: info.profile,
        online: st.peers.load(Ordering::Relaxed) > 0,
        clients: st.peers.load(Ordering::Relaxed),
        port: st.phone_port,
        url: crate::pair_url(st.phone_port, &st.token),
        setup_url: crate::setup_url(st.setup_port),
        virtual_name,
        virtual_ready,
        virtual_mics: if virtual_ready {
            crate::audio::virtual_mics()
        } else {
            Vec::new()
        },
        version: crate::VERSION,
        update_available,
        latest_version,
        release_url,
        update_checking,
        update_checked,
        update_error,
    }
}

/// The device we play into, and whether it is a virtual cable.
fn info_virtual(st: &AppState) -> (String, bool) {
    let current = st
        .audio
        .info
        .lock()
        .map(|i| i.device.clone())
        .unwrap_or_default();
    let ready = crate::audio::is_virtual_cable(&current);
    (current, ready)
}

async fn status(State(st): State<AppState>) -> Response {
    axum::Json(snapshot(&st)).into_response()
}

async fn devices() -> Response {
    match crate::audio::list_output_devices() {
        Ok(list) => axum::Json(list).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

async fn set_device(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let name = q.get("name").cloned().unwrap_or_default();
    if !name.is_empty() {
        crate::save_device(&name);
    }
    let _ = st
        .audio
        .tx
        .send(Cmd::SetDevice(if name.is_empty() { None } else { Some(name) }));
    tokio::time::sleep(Duration::from_millis(250)).await;
    axum::Json(snapshot(&st)).into_response()
}

/// Check GitHub for a newer release now, on request from the panel.
async fn check_update(State(st): State<AppState>) -> Response {
    let worker = st.clone();
    let _ = tokio::task::spawn_blocking(move || crate::update::check(&worker)).await;
    axum::Json(snapshot(&st)).into_response()
}

/// Windows: download and start the new installer, then exit. Other systems:
/// open the release page in the browser.
async fn update_now(State(st): State<AppState>) -> Response {
    let latest = st.update.lock().ok().and_then(|u| u.latest.clone());
    let Some(latest) = latest else {
        return axum::Json(snapshot(&st)).into_response();
    };
    if cfg!(windows) {
        let done = tokio::task::spawn_blocking(move || -> Result<(), String> {
            let path = crate::update::download_installer(&latest)?;
            crate::update::run_installer(&path)
        })
        .await;
        if let Ok(Ok(())) = done {
            // Give the installer time to start before this process goes away.
            tokio::spawn(async {
                tokio::time::sleep(Duration::from_millis(700)).await;
                std::process::exit(0);
            });
            return axum::Json(serde_json::json!({ "ok": true })).into_response();
        }
        return (StatusCode::INTERNAL_SERVER_ERROR, "update download failed").into_response();
    }
    crate::update::open_url(&latest.release_url);
    axum::Json(serde_json::json!({ "ok": true, "opened": true })).into_response()
}

async fn qr(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    // ?for=setup gives the one-time setup page (app download, certificate).
    let url = if q.get("for").map(|s| s.as_str()) == Some("setup") {
        crate::setup_url(st.setup_port)
    } else {
        crate::pair_url(st.phone_port, &st.token)
    };
    match crate::qr_svg(&url, 220) {
        Some(svg) => (
            [
                (header::CONTENT_TYPE, "image/svg+xml"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            svg,
        )
            .into_response(),
        None => (StatusCode::INTERNAL_SERVER_ERROR, "qr failed").into_response(),
    }
}

async fn ws_upgrade(
    ws: WebSocketUpgrade,
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let given = q.get("t").map(|s| s.as_str()).unwrap_or("");
    if !constant_time_eq(given.as_bytes(), st.token.as_bytes()) {
        return (StatusCode::UNAUTHORIZED, "bad or missing token").into_response();
    }
    ws.max_message_size(64 * 1024)
        .max_frame_size(64 * 1024)
        .on_upgrade(move |socket| handle_socket(socket, st))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Control messages from the phone: latency probe and the active mic profile.
async fn handle_client_text(text: &str, st: &AppState, socket: &mut WebSocket) {
    let Ok(msg) = serde_json::from_str::<serde_json::Value>(text) else {
        return;
    };
    match msg.get("type").and_then(|v| v.as_str()) {
        Some("ping") => {
            let t = msg.get("t").cloned().unwrap_or(serde_json::json!(0));
            let reply = serde_json::json!({ "type": "pong", "t": t });
            let _ = socket.send(Message::Text(reply.to_string().into())).await;
        }
        Some("net") => {
            if let Some(rtt) = msg.get("rtt").and_then(|v| v.as_f64()) {
                // One-way estimate from a round trip.
                let _ = st.audio.tx.send(Cmd::SetNetMs((rtt / 2.0) as f32));
            }
        }
        Some("profile") => {
            if let Some(label) = msg.get("label").and_then(|v| v.as_str()) {
                let _ = st.audio.tx.send(Cmd::SetProfile(label.to_string()));
            }
        }
        Some("mode") => {
            if let Some(mode) = msg.get("mode").and_then(|v| v.as_str()) {
                let _ = st.audio.tx.send(Cmd::SetMode(mode.to_string()));
            }
        }
        // Phone-side events (screen on/off, PiP, audio state, socket close) so
        // the PC log shows what happened on the phone while the screen was off.
        Some("diag") => {
            let ev = msg.get("ev").and_then(|v| v.as_str()).unwrap_or("?");
            let mut extra = String::new();
            if let Some(obj) = msg.as_object() {
                for (k, v) in obj {
                    if k == "type" || k == "ev" {
                        continue;
                    }
                    let s = match v {
                        serde_json::Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    extra.push_str(&format!(" {k}={s}"));
                }
            }
            eprintln!("[phone {}] {ev}{extra}", stamp());
        }
        _ => {}
    }
}

async fn handle_socket(mut socket: WebSocket, st: AppState) {
    let id = st.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    // Newest client wins: only one sender at a time avoids echo.
    st.active.store(id, Ordering::Relaxed);
    st.peers.fetch_add(1, Ordering::Relaxed);

    let (rate, channels, device) = match st.audio.info.lock() {
        Ok(i) => (i.sample_rate, i.channels, i.device.clone()),
        Err(_) => (48000, 1, "unknown".to_string()),
    };

    let hello = serde_json::json!({
        "type": "hello",
        "rate": rate,
        "channels": channels,
        "device": device,
        "app": "pocketmic",
        "version": crate::VERSION,
    });
    if socket
        .send(Message::Text(hello.to_string().into()))
        .await
        .is_err()
    {
        st.peers.fetch_sub(1, Ordering::Relaxed);
        return;
    }
    eprintln!("[ws {}] client #{id} connected · {rate} Hz · {channels} ch", stamp());

    let mut ticker = tokio::time::interval(Duration::from_millis(1000));
    ticker.tick().await;

    loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Binary(bytes))) => {
                        if st.active.load(Ordering::Relaxed) != id {
                            let _ = socket.send(Message::Text("{\"type\":\"superseded\"}".into())).await;
                            break;
                        }
                        st.audio.push_i16(&bytes);
                    }
                    Some(Ok(Message::Text(text))) => {
                        handle_client_text(&text, &st, &mut socket).await;
                    }
                    Some(Ok(Message::Close(frame))) => {
                        match frame {
                            Some(f) => eprintln!(
                                "[ws {}] client #{id} closed by phone · code {} · {}",
                                stamp(),
                                u16::from(f.code),
                                f.reason
                            ),
                            None => eprintln!("[ws {}] client #{id} closed by phone", stamp()),
                        }
                        break;
                    }
                    None => {
                        eprintln!("[ws {}] client #{id} stream ended", stamp());
                        break;
                    }
                    Some(Err(e)) => {
                        eprintln!("[ws {}] client #{id} socket error: {e}", stamp());
                        break;
                    }
                    _ => {}
                }
            }
            _ = ticker.tick() => {
                let (buffer_ms, device, prefill_ms) = match st.audio.info.lock() {
                    Ok(i) => (i.buffer_ms, i.device.clone(), i.prefill_ms),
                    Err(_) => (0.0, String::new(), 0.0),
                };
                let msg = serde_json::json!({
                    "type": "stats",
                    "bufferMs": buffer_ms.round() as i64,
                    "prefillMs": prefill_ms.round() as i64,
                    "device": device,
                });
                if let Err(e) = socket.send(Message::Text(msg.to_string().into())).await {
                    eprintln!("[ws {}] client #{id} stats send failed: {e}", stamp());
                    break;
                }
            }
        }
    }

    st.peers.fetch_sub(1, Ordering::Relaxed);
    let was_active = st
        .active
        .compare_exchange(id, 0, Ordering::Relaxed, Ordering::Relaxed)
        .is_ok();
    if was_active {
        if let Ok(mut ring) = st.audio.ring.lock() {
            ring.clear();
        }
    }
    eprintln!("[ws {}] client #{id} disconnected", stamp());
}
