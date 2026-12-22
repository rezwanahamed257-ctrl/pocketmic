use std::net::{IpAddr, UdpSocket};

/// Best-effort local LAN address. Opens a UDP socket; no packet is sent.
pub fn local_ip() -> Option<IpAddr> {
    // A fixed address helps when the PC has two networks.
    if let Ok(raw) = std::env::var("POCKETMIC_LAN_IP") {
        if let Ok(ip) = raw.trim().parse::<IpAddr>() {
            return Some(ip);
        }
    }
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_loopback() {
        None
    } else {
        Some(ip)
    }
}
