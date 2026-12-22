use pocketmic::audio::{self, Audio};
use pocketmic::server::{self, AppState};
use std::sync::Arc;

const VERSION: &str = pocketmic::VERSION;

struct Args {
    port: u16,
    device: Option<String>,
    list_devices: bool,
    no_qr: bool,
    token: Option<String>,
    new_token: bool,
    virtual_mic: bool,
    panel_port: Option<u16>,
}

impl Default for Args {
    fn default() -> Self {
        Args {
            port: 7777,
            device: None,
            list_devices: false,
            no_qr: false,
            token: None,
            new_token: false,
            virtual_mic: false,
            panel_port: None,
        }
    }
}

fn parse_args() -> Result<Args, String> {
    let mut a = Args::default();
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--port" | "-p" => {
                let v = it.next().ok_or("--port needs a number")?;
                a.port = v.parse().map_err(|_| "--port needs a number")?;
            }
            "--panel-port" => {
                let v = it.next().ok_or("--panel-port needs a number")?;
                a.panel_port = Some(v.parse().map_err(|_| "--panel-port needs a number")?);
            }
            "--device" | "-d" => a.device = it.next(),
            "--virtual" | "--virtual-mic" => a.virtual_mic = true,
            "--token" => a.token = it.next(),
            "--new-token" => a.new_token = true,
            "--list-devices" => a.list_devices = true,
            "--no-qr" => a.no_qr = true,
            "--help" | "-h" => {
                print_help();
                std::process::exit(0);
            }
            "--version" | "-v" => {
                println!("pocketmic {VERSION}");
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok(a)
}

fn print_help() {
    println!("pocketmic {VERSION} — use your phone as your PC microphone");
    println!();
    println!("Usage: pocketmic [options]");
    println!();
    println!("Options:");
    println!("  -p, --port <PORT>      Phone page port, HTTPS (default 7777)");
    println!("      --panel-port <P>   Control panel port, HTTP on 127.0.0.1 (default: port + 1)");
    println!("  -d, --device <NAME>    Output device name (see --list-devices)");
    println!("      --virtual          Play into the first virtual cable (VB-CABLE, VoiceMeeter)");
    println!("      --token <TOKEN>    Pairing token (default: the saved one)");
    println!("      --new-token        Make a new token and forget the old phone links");
    println!("      --no-qr            Do not print the QR code");
    println!("      --list-devices     List audio output devices and exit");
    println!("  -h, --help             Show this help");
    println!("  -v, --version          Show the version");
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("pocketmic: {e}\nTry `pocketmic --help`.");
            std::process::exit(2);
        }
    };

    if args.list_devices {
        match audio::list_output_devices() {
            Ok(list) if list.is_empty() => println!("No audio output devices found."),
            Ok(list) => {
                for (i, name) in list.iter().enumerate() {
                    println!("{i}: {name}");
                }
            }
            Err(e) => {
                eprintln!("pocketmic: cannot list devices: {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    let phone_listener = match server::bind(args.port) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("pocketmic: {e}");
            std::process::exit(1);
        }
    };

    let panel_port = match args.panel_port {
        Some(p) => p,
        None => match free_loopback_port(args.port + 1, &[args.port]) {
            Some(p) => p,
            None => {
                eprintln!("pocketmic: no free panel port near {}", args.port + 1);
                std::process::exit(1);
            }
        },
    };
    let setup_port = match free_lan_port(args.port + 2, &[args.port, panel_port]) {
        Some(p) => p,
        None => {
            eprintln!("pocketmic: no free setup port near {}", args.port + 2);
            std::process::exit(1);
        }
    };
    let setup_listener = match server::bind(setup_port) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("pocketmic: {e}");
            std::process::exit(1);
        }
    };

    let panel_listener = match server::bind_loopback(panel_port) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("pocketmic: {e}");
            std::process::exit(1);
        }
    };

    let cert = match pocketmic::tls::ensure(pocketmic::net::local_ip()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("pocketmic: cannot create certificate: {e}");
            std::process::exit(1);
        }
    };

    let device = match args.device.clone() {
        Some(name) => Some(name),
        None if args.virtual_mic => match audio::find_virtual_cable() {
            Some(name) => {
                println!("Using virtual cable: {name}");
                Some(name)
            }
            None => {
                eprintln!("pocketmic: no virtual cable found, using the default output");
                None
            }
        },
        None => pocketmic::saved_device(),
    };

    let audio = Arc::new(Audio::spawn(device));
    let token = match args.token.clone() {
        Some(t) => {
            pocketmic::save_token(&t);
            t
        }
        None if args.new_token => {
            let t = pocketmic::random_token();
            pocketmic::save_token(&t);
            t
        }
        None => pocketmic::load_or_create_token(),
    };
    let url = pocketmic::pair_url(args.port, &token);

    println!("PocketMic {VERSION}");
    println!("Phone → PC microphone over Wi-Fi.\n");
    println!("  Open on your phone:  {url}");
    println!("  One-time setup:      {}", pocketmic::setup_url(setup_port));
    println!("  Control panel:       {}", pocketmic::panel_url(panel_port));
    if pocketmic::net::local_ip().is_some() {
        println!("\n  Or scan this QR code with your camera:\n");
        if !args.no_qr {
            print_qr(&url);
        }
    } else {
        println!("\n  No LAN address found. Connect this PC to Wi-Fi or Ethernet and restart.");
    }
    println!("  Token: {token}   (keep it secret; anyone with it can send audio)");
    println!("  First time: open the setup link on the phone and install the certificate.");
    println!("  Press Ctrl+C to stop.\n");

    let state = AppState::new(args.port, token, audio, cert.ca_der.clone(), setup_port);
    pocketmic::update::spawn(state.clone());
    let phone_app = server::phone_router(state.clone());
    let panel_app = server::panel_router(state.clone());
    let setup_app = server::setup_router(state);

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("pocketmic: cannot start runtime: {e}");
            std::process::exit(1);
        }
    };

    let result = rt.block_on(async move {
        tokio::select! {
            r = server::serve_phone(phone_listener, phone_app, cert) => r,
            r = server::serve_panel(panel_listener, panel_app) => r,
            r = server::serve_setup(setup_listener, setup_app) => r,
        }
    });
    if let Err(e) = result {
        eprintln!("pocketmic: {e}");
        std::process::exit(1);
    }
}

fn free_lan_port(start: u16, skip: &[u16]) -> Option<u16> {
    (start..start.saturating_add(40)).find(|p| !skip.contains(p) && server::bind(*p).is_ok())
}

fn free_loopback_port(start: u16, skip: &[u16]) -> Option<u16> {
    (start..start.saturating_add(40))
        .find(|p| !skip.contains(p) && server::bind_loopback(*p).is_ok())
}

fn print_qr(text: &str) {
    use qrcode::render::unicode;
    match qrcode::QrCode::new(text.as_bytes()) {
        Ok(code) => {
            let art = code
                .render::<unicode::Dense1x2>()
                .dark_color(unicode::Dense1x2::Light)
                .light_color(unicode::Dense1x2::Dark)
                .quiet_zone(true)
                .module_dimensions(1, 1)
                .build();
            for line in art.lines() {
                println!("  {line}");
            }
        }
        Err(e) => println!("  (QR code failed: {e})"),
    }
}
