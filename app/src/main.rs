//! PocketMic desktop window: a native window around the local control panel.

use pocketmic::server::{self, AppState};
use std::sync::Arc;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let audio = Arc::new(pocketmic::Audio::spawn(pocketmic::saved_device()));
    let token = pocketmic::load_or_create_token();

    // Phone page (HTTPS) and control panel (HTTP loopback) on two sockets.
    let mut phone = None;
    for port in 7777..7810u16 {
        if let Ok(listener) = server::bind(port) {
            phone = Some((port, listener));
            break;
        }
    }
    let (phone_port, phone_listener) = phone.ok_or("no free phone port between 7777 and 7809")?;

    let (panel_port, panel_listener) = {
        let mut found = None;
        for port in (phone_port + 1)..(phone_port + 40) {
            if let Ok(listener) = server::bind_loopback(port) {
                found = Some((port, listener));
                break;
            }
        }
        found.ok_or("no free panel port")?
    };

    let setup = (phone_port + 2..phone_port + 42)
        .filter(|p| *p != panel_port)
        .find_map(|p| server::bind(p).ok().map(|l| (p, l)))
        .ok_or("no free setup port")?;
    let (setup_port, setup_listener) = setup;

    let cert = pocketmic::tls::ensure(pocketmic::net::local_ip())?;
    let panel = pocketmic::panel_url(panel_port);
    println!("PocketMic {}", pocketmic::VERSION);
    println!("  Control panel: {panel}");
    println!("  Phone link:    {}", pocketmic::pair_url(phone_port, &token));
    println!("  One-time setup: {}", pocketmic::setup_url(setup_port));

    let state = AppState::new(
        phone_port,
        token,
        audio,
        cert.ca_der.clone(),
        setup_port,
    );
    pocketmic::update::spawn(state.clone());
    let phone_app = server::phone_router(state.clone());
    let panel_app = server::panel_router(state.clone());
    let setup_app = server::setup_router(state);

    std::thread::spawn(move || {
        match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
        {
            Ok(rt) => {
                let result = rt.block_on(async move {
                    tokio::select! {
                        r = server::serve_phone(phone_listener, phone_app, cert) => r,
                        r = server::serve_panel(panel_listener, panel_app) => r,
                        r = server::serve_setup(setup_listener, setup_app) => r,
                    }
                });
                if let Err(e) = result {
                    eprintln!("pocketmic: {e}");
                }
            }
            Err(e) => eprintln!("pocketmic: runtime error: {e}"),
        }
    });

    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("PocketMic")
        .with_inner_size(LogicalSize::new(900.0, 660.0))
        .with_min_inner_size(LogicalSize::new(520.0, 460.0))
        .build(&event_loop)?;

    let _webview = WebViewBuilder::new().with_url(&panel).build(&window)?;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            *control_flow = ControlFlow::Exit;
        }
    });
}
