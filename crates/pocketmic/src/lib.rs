//! PocketMic core: audio output, HTTPS/WebSocket relay, pairing helpers.
//!
//! The desktop window and the CLI both use this crate.

pub mod audio;
pub mod net;
pub mod server;
pub mod tls;
pub mod update;

pub use audio::Audio;
pub use server::AppState;

/// Version from Cargo.toml.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Random URL-safe pairing token (64 bits from the OS random source).
pub fn random_token() -> String {
    let mut bytes = [0u8; 8];
    if getrandom::getrandom(&mut bytes).is_err() {
        // Practically never happens; fall back to the clock so pairing works.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        bytes.copy_from_slice(&nanos.to_le_bytes());
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// URL the phone should open. HTTPS: browsers need it for microphone access.
pub fn pair_url(port: u16, token: &str) -> String {
    match net::local_ip() {
        Some(ip) => format!("https://{ip}:{port}/?t={token}"),
        None => format!("https://127.0.0.1:{port}/?t={token}"),
    }
}

/// Control panel URL. Plain HTTP on loopback: no certificate warning on the PC.
pub fn panel_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/desktop")
}

/// Setup page URL. Plain HTTP on the LAN: the phone opens it before it trusts us.
pub fn setup_url(port: u16) -> String {
    match net::local_ip() {
        Some(ip) => format!("http://{ip}:{port}/"),
        None => format!("http://127.0.0.1:{port}/"),
    }
}

/// Per-user config folder. Certificates and the pairing token live here.
pub fn config_dir() -> std::path::PathBuf {
    let base = std::env::var("APPDATA")
        .or_else(|_| std::env::var("XDG_CONFIG_HOME"))
        .or_else(|_| std::env::var("HOME").map(|h| format!("{h}/.config")))
        .unwrap_or_else(|_| ".".to_string());
    std::path::PathBuf::from(base).join("pocketmic")
}

/// The saved pairing token, if there is one.
pub fn saved_token() -> Option<String> {
    let raw = std::fs::read_to_string(config_dir().join("token")).ok()?;
    let token = raw.trim().to_string();
    if token.len() >= 6 {
        Some(token)
    } else {
        None
    }
}

/// Keep one token across restarts, so the installed phone app keeps working.
pub fn load_or_create_token() -> String {
    if let Some(token) = saved_token() {
        return token;
    }
    let token = random_token();
    save_token(&token);
    token
}

pub fn save_token(token: &str) {
    let dir = config_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("token");
    let _ = std::fs::write(&path, token);
    // Only this user needs to read the token.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
}

/// Output device picked in the panel, remembered so a restart keeps the virtual mic.
pub fn saved_device() -> Option<String> {
    let raw = std::fs::read_to_string(config_dir().join("device")).ok()?;
    let name = raw.trim().to_string();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

pub fn save_device(name: &str) {
    let dir = config_dir();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join("device"), name);
}

/// QR code for a URL, as a standalone SVG document.
pub fn qr_svg(text: &str, size: u32) -> Option<String> {
    use qrcode::render::svg;
    let code = qrcode::QrCode::new(text.as_bytes()).ok()?;
    let image = code
        .render::<svg::Color>()
        .min_dimensions(size, size)
        .quiet_zone(true)
        .dark_color(svg::Color("#08090c"))
        .light_color(svg::Color("#e8ecf2"))
        .build();
    Some(image)
}
