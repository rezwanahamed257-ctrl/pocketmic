//! Local certificate authority and server certificate for the phone page.
//!
//! Browsers allow the microphone only on secure origins, so the LAN server must
//! speak HTTPS. A self-signed leaf certificate works but shows a warning on
//! every new browser and blocks "Add to home screen". So we make a small local
//! CA, sign the leaf with it, and let the phone install the CA once.
//!
//! Files live in the per-user config folder:
//!   ca-cert.pem, ca-key.pem  — the local authority (10 years)
//!   ca.der                   — the same CA as DER, for the phone download
//!   cert.pem, key.pem        — the leaf (397 days, then re-signed)
//!   cert.hosts               — names and addresses the leaf covers

use std::net::IpAddr;
use std::path::PathBuf;
use time::{Duration, OffsetDateTime};

pub struct Cert {
    /// Leaf plus CA, as the TLS handshake must send the chain.
    pub cert_pem: Vec<u8>,
    pub key_pem: Vec<u8>,
    /// CA in PEM and DER form, for the trust page.
    pub ca_pem: Vec<u8>,
    pub ca_der: Vec<u8>,
}

fn read(dir: &PathBuf, name: &str) -> Option<Vec<u8>> {
    std::fs::read(dir.join(name)).ok()
}

/// Load the saved certificates, or make new ones for this LAN address.
pub fn ensure(ip: Option<IpAddr>) -> Result<Cert, String> {
    // The server and the update client share one rustls process. Pick the
    // provider explicitly: with two compiled in, rustls refuses to guess.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let dir = crate::config_dir();
    let hosts = format!(
        "localhost,127.0.0.1,{}",
        ip.map(|i| i.to_string()).unwrap_or_default()
    );

    let ca_cert = read(&dir, "ca-cert.pem");
    let ca_key = read(&dir, "ca-key.pem");
    let ca_der = read(&dir, "ca.der");
    let leaf = read(&dir, "cert.pem");
    let leaf_key = read(&dir, "key.pem");
    let saved_hosts = std::fs::read_to_string(dir.join("cert.hosts")).ok();

    if let (Some(ca_cert), Some(ca_key), Some(ca_der)) = (ca_cert, ca_key, ca_der) {
        let same_hosts = saved_hosts.as_deref().map(str::trim) == Some(hosts.trim());
        let fresh = leaf_fresh(&dir);
        if let (true, true, Some(leaf), Some(leaf_key)) = (same_hosts, fresh, leaf, leaf_key) {
            return Ok(Cert {
                cert_pem: [leaf, b"\n".to_vec(), ca_cert.clone()].concat(),
                key_pem: leaf_key,
                ca_pem: ca_cert,
                ca_der,
            });
        }
        // Keep the CA: the phone trusts it, so only the leaf changes.
        if let Ok(key) = String::from_utf8(ca_key) {
            if let Ok(c) = sign_leaf(&key, ip) {
                save_leaf(&dir, &hosts, &c);
                return Ok(Cert {
                    cert_pem: [c.0, b"\n".to_vec(), ca_cert.clone()].concat(),
                    key_pem: c.1,
                    ca_pem: ca_cert,
                    ca_der,
                });
            }
        }
    }

    let made = make_all(ip)?;
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join("ca-cert.pem"), &made.ca_pem);
    let _ = std::fs::write(dir.join("ca-key.pem"), &made.ca_key_pem);
    let _ = std::fs::write(dir.join("ca.der"), &made.ca_der);
    save_leaf(&dir, &hosts, &(made.leaf_pem.clone(), made.leaf_key_pem.clone()));
    Ok(made.cert)
}

struct Made {
    cert: Cert,
    ca_pem: Vec<u8>,
    ca_key_pem: Vec<u8>,
    ca_der: Vec<u8>,
    leaf_pem: Vec<u8>,
    leaf_key_pem: Vec<u8>,
}

fn save_leaf(dir: &PathBuf, hosts: &str, leaf: &(Vec<u8>, Vec<u8>)) {
    let _ = std::fs::create_dir_all(dir);
    let _ = std::fs::write(dir.join("cert.pem"), &leaf.0);
    let _ = std::fs::write(dir.join("key.pem"), &leaf.1);
    let _ = std::fs::write(dir.join("cert.hosts"), hosts);
}

/// A leaf older than a year must be re-signed: browsers reject long-lived leaves.
fn leaf_fresh(dir: &PathBuf) -> bool {
    let Ok(meta) = std::fs::metadata(dir.join("cert.pem")) else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    modified
        .elapsed()
        .map(|age| age.as_secs() < 340 * 24 * 3600)
        .unwrap_or(false)
}

fn names(ip: Option<IpAddr>) -> Vec<String> {
    let mut names = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    if let Some(ip) = ip {
        names.push(ip.to_string());
    }
    names
}

fn make_all(ip: Option<IpAddr>) -> Result<Made, String> {
    use rcgen::{
        BasicConstraints, CertificateParams, DnType, IsCa, KeyPair, KeyUsagePurpose,
    };

    let now = OffsetDateTime::now_utc();

    let ca_key = KeyPair::generate().map_err(|e| format!("ca key: {e}"))?;
    let mut ca_params = CertificateParams::new(Vec::<String>::new())
        .map_err(|e| format!("ca params: {e}"))?;
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "PocketMic Local CA");
    ca_params
        .distinguished_name
        .push(DnType::OrganizationName, "PocketMic");
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    ca_params.not_before = now - Duration::days(1);
    ca_params.not_after = now + Duration::days(3650);
    let ca_cert = ca_params
        .self_signed(&ca_key)
        .map_err(|e| format!("ca cert: {e}"))?;

    let ca_pem = ca_cert.pem().into_bytes();
    let ca_der = ca_cert.der().to_vec();
    let (leaf_pem, leaf_key_pem) = sign_leaf_parts(&ca_params, &ca_key, ip)?;

    Ok(Made {
        cert: Cert {
            cert_pem: [leaf_pem.clone(), b"\n".to_vec(), ca_pem.clone()].concat(),
            key_pem: leaf_key_pem.clone(),
            ca_pem: ca_pem.clone(),
            ca_der: ca_der.clone(),
        },
        ca_pem,
        ca_key_pem: ca_key.serialize_pem().into_bytes(),
        ca_der,
        leaf_pem,
        leaf_key_pem,
    })
}

fn sign_leaf(ca_key_pem: &str, ip: Option<IpAddr>) -> Result<(Vec<u8>, Vec<u8>), String> {
    use rcgen::KeyPair;
    // Rebuild the issuer parameters. The CA certificate itself is only needed
    // for the chain, which the caller keeps from disk.
    let ca_key = KeyPair::from_pem(ca_key_pem).map_err(|e| format!("ca key: {e}"))?;
    let ca_params = ca_params_from()?;
    sign_leaf_parts(&ca_params, &ca_key, ip)
}

fn ca_params_from() -> Result<rcgen::CertificateParams, String> {
    use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyUsagePurpose};
    let now = OffsetDateTime::now_utc();
    let mut p = CertificateParams::new(Vec::<String>::new()).map_err(|e| e.to_string())?;
    p.distinguished_name
        .push(DnType::CommonName, "PocketMic Local CA");
    p.distinguished_name
        .push(DnType::OrganizationName, "PocketMic");
    p.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    p.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    p.not_before = now - Duration::days(1);
    p.not_after = now + Duration::days(3650);
    Ok(p)
}

type LeafParts = (Vec<u8>, Vec<u8>);

fn sign_leaf_parts(
    ca_params: &rcgen::CertificateParams,
    ca_key: &rcgen::KeyPair,
    ip: Option<IpAddr>,
) -> Result<LeafParts, String> {
    use rcgen::{CertificateParams, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair};

    let now = OffsetDateTime::now_utc();
    let leaf_key = KeyPair::generate().map_err(|e| format!("key: {e}"))?;
    let mut params = CertificateParams::new(names(ip)).map_err(|e| format!("params: {e}"))?;
    params
        .distinguished_name
        .push(rcgen::DnType::CommonName, "PocketMic");
    params.is_ca = IsCa::ExplicitNoCa;
    params.use_authority_key_identifier_extension = true;
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params.key_usages = vec![rcgen::KeyUsagePurpose::DigitalSignature];
    // Short validity: browsers reject long-lived leaves (the limit is 398 days).
    params.not_before = now - Duration::days(1);
    params.not_after = now + Duration::days(365);

    let issuer = Issuer::from_params(ca_params, ca_key);
    let cert = params
        .signed_by(&leaf_key, &issuer)
        .map_err(|e| format!("leaf: {e}"))?;
    Ok((cert.pem().into_bytes(), leaf_key.serialize_pem().into_bytes()))
}
