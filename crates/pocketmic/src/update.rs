//! Update check, phone-app sync and one-click installer launch.
//!
//! The release workflow publishes `latest.json` with every GitHub release.
//! PocketMic reads it after start and every six hours. A newer Windows
//! installer is offered in the panel. The matching Android APK is kept in the
//! config folder, so the phone always gets the new app from this PC.

use crate::server::AppState;
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// owner/repo, taken from the repository field in Cargo.toml.
pub fn repo() -> &'static str {
    let url = env!("CARGO_PKG_REPOSITORY");
    url.trim_start_matches("https://github.com/")
        .trim_end_matches('/')
}

#[derive(Clone, Default, Serialize)]
pub struct UpdateState {
    /// True while a check is running.
    pub checking: bool,
    /// A newer version exists (filled only then).
    pub latest: Option<Latest>,
    /// Why the last check failed, if it did.
    pub error: Option<String>,
    /// True after the first check finishes.
    pub checked: bool,
}

#[derive(Clone, Serialize)]
pub struct Latest {
    pub version: String,
    pub release_url: String,
    pub windows_installer: Option<String>,
    pub apk: Option<String>,
}

/// Compare dotted versions: "1.10.0" is newer than "1.9.3".
pub fn parse_version(s: &str) -> (u64, u64, u64) {
    let mut out = [0u64; 3];
    let clean = s.trim().trim_start_matches('v');
    for (i, part) in clean.split('.').take(3).enumerate() {
        let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
        out[i] = digits.parse().unwrap_or(0);
    }
    (out[0], out[1], out[2])
}

pub fn is_newer(remote: &str, current: &str) -> bool {
    parse_version(remote) > parse_version(current)
}

fn latest_url() -> String {
    format!(
        "https://github.com/{}/releases/latest/download/latest.json",
        repo()
    )
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(15))
        .timeout_write(Duration::from_secs(5))
        .user_agent(concat!("PocketMic/", env!("CARGO_PKG_VERSION")))
        .build()
}

/// Download a small file over HTTPS with a hard size limit.
fn get_bytes(url: &str, max: usize) -> Result<Vec<u8>, String> {
    let res = agent().get(url).call().map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    res.into_reader()
        .take(max as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|e| e.to_string())?;
    if out.len() > max {
        return Err("file is too large".into());
    }
    Ok(out)
}

fn fetch_latest() -> Result<Latest, String> {
    let body = get_bytes(&latest_url(), 64 * 1024)?;
    let v: serde_json::Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let version = v
        .get("version")
        .and_then(|x| x.as_str())
        .ok_or("latest.json has no version")?
        .trim()
        .to_string();
    let text = |k: &str| {
        v.get(k)
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Ok(Latest {
        version,
        release_url: text("release_url")
            .unwrap_or_else(|| format!("https://github.com/{}/releases/latest", repo())),
        windows_installer: text("windows_installer"),
        apk: text("apk"),
    })
}

fn config_file(name: &str) -> PathBuf {
    crate::config_dir().join(name)
}

/// Version of the Android APK in the config folder, if there is one.
pub fn apk_version() -> Option<String> {
    let raw = std::fs::read_to_string(config_file("pocketmic.apk.version")).ok()?;
    let v = raw.trim().to_string();
    if v.is_empty() {
        None
    } else {
        Some(v)
    }
}

/// Keep the phone app in the config folder in step with the latest release.
fn sync_apk(latest: &Latest) {
    let Some(url) = latest.apk.as_deref() else {
        return;
    };
    let have_apk = config_file("pocketmic.apk")
        .metadata()
        .map(|m| m.len() > 0)
        .unwrap_or(false);
    let local = apk_version();
    let need = !have_apk
        || local
            .as_deref()
            .map(|l| is_newer(&latest.version, l))
            .unwrap_or(true);
    if !need {
        return;
    }
    match get_bytes(url, 8 * 1024 * 1024) {
        Ok(bytes) if bytes.len() > 1024 => {
            let dir = crate::config_dir();
            let _ = std::fs::create_dir_all(&dir);
            // Drop the version file first: nobody sees a version that does
            // not match the APK next to it.
            let _ = std::fs::remove_file(dir.join("pocketmic.apk.version"));
            if std::fs::write(dir.join("pocketmic.apk"), &bytes).is_ok() {
                let _ = std::fs::write(dir.join("pocketmic.apk.version"), &latest.version);
                eprintln!("[update] phone app updated to {}", latest.version);
            }
        }
        Ok(_) => eprintln!("[update] phone app download was empty"),
        Err(e) => eprintln!("[update] cannot download the phone app: {e}"),
    }
}

/// Run one check: latest release info, APK sync, state update.
pub fn check(st: &AppState) {
    if let Ok(mut u) = st.update.lock() {
        u.checking = true;
        u.error = None;
    }
    let mut newest = None;
    match fetch_latest() {
        Ok(latest) => {
            sync_apk(&latest);
            if is_newer(&latest.version, crate::VERSION) {
                eprintln!(
                    "[update] version {} is available: {}",
                    latest.version, latest.release_url
                );
                newest = Some(latest);
            }
        }
        Err(e) => {
            if let Ok(mut u) = st.update.lock() {
                u.error = Some(e);
            }
        }
    }
    if let Ok(mut u) = st.update.lock() {
        u.checking = false;
        u.checked = true;
        if newest.is_some() || u.error.is_none() {
            u.latest = newest;
        }
    }
}

/// Check at start and then every six hours, in the background.
pub fn spawn(st: AppState) {
    let _ = std::thread::Builder::new()
        .name("pocketmic-update".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_secs(3));
            loop {
                check(&st);
                std::thread::sleep(Duration::from_secs(6 * 3600));
            }
        });
}

/// Download the Windows installer for `latest` into the temp folder.
pub fn download_installer(latest: &Latest) -> Result<PathBuf, String> {
    let url = latest
        .windows_installer
        .as_deref()
        .ok_or("this release has no Windows installer")?;
    let bytes = get_bytes(url, 80 * 1024 * 1024)?;
    if bytes.len() < 100 * 1024 {
        return Err("installer download was too small".into());
    }
    let path = std::env::temp_dir().join(format!("PocketMic-Setup-{}.exe", latest.version));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Start the downloaded installer in quiet mode. It closes this app and
/// starts the new version when it is done.
pub fn run_installer(path: &Path) -> Result<(), String> {
    std::process::Command::new(path)
        .args(["/SILENT", "/CLOSEAPPLICATIONS", "/NORESTART"])
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Open a web page in the default browser (macOS and Linux).
pub fn open_url(url: &str) {
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .spawn();
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_versions() {
        assert!(is_newer("1.0.1", "1.0.0"));
        assert!(is_newer("v1.10.0", "1.9.9"));
        assert!(is_newer("2.0", "1.9.9"));
        assert!(!is_newer("1.0.0", "1.0.0"));
        assert!(!is_newer("0.9.9", "1.0.0"));
        assert!(!is_newer("", "1.0.0"));
    }

    #[test]
    fn repo_and_latest_url_are_well_formed() {
        assert_eq!(repo().matches('/').count(), 1);
        assert!(latest_url().starts_with("https://github.com/"));
        assert!(latest_url().ends_with("/releases/latest/download/latest.json"));
    }
}
