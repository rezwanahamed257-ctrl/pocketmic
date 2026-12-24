# PocketMic

Use your phone as your PC microphone. Over Wi-Fi. Free, open source (MIT), no account, no cloud.

```
phone (Android app, or browser)  ──Wi-Fi PCM──▶  PC: PocketMic  ──▶  speakers or virtual mic
```

| Phone | Desktop |
| --- | --- |
| ![Phone page](docs/preview-phone.png) | ![Desktop panel](docs/preview-desktop.png) |

## Download

- **Windows:** [PocketMic-Setup.exe](https://github.com/rezwanahamed257-ctrl/pocketmic/releases/latest/download/PocketMic-Setup.exe) (installer, latest release)
- **Android:** [PocketMic.apk](https://github.com/rezwanahamed257-ctrl/pocketmic/releases/latest/download/PocketMic.apk) (app, latest release)
- **Simple page for phones and PCs:** <https://rezwanahamed257-ctrl.github.io/pocketmic/>
- **All files and checksums:** [Releases](https://github.com/rezwanahamed257-ctrl/pocketmic/releases/latest)

No GitHub account is needed to download. If GitHub asks you to log in on a phone, sign in
with a free account in the phone browser, then install the APK on the phone.

## What it does

- Sends the phone microphone to the PC with about 18 ms delay on a normal home Wi-Fi.
- The native Android app keeps streaming with the screen locked.
- Plays on your speakers or headphones, or into a virtual audio cable (VB-CABLE), so Discord,
  Zoom and OBS can use it as a real microphone.
- No noise suppression, gate or EQ: the PC gets the raw microphone, with an input gain and a soft
  limiter. Audio never leaves your Wi-Fi.
- Checks for updates by itself. One click on the PC updates both the PC app and the phone app.

## Requirements

- Windows 10 or 11 for the installer (macOS and Linux: build from source).
- Phone and PC on the same Wi-Fi network.
- Android 10 or newer for the app. iPhone and Android browsers also work, but only with the screen
  on.
- Optional: [VB-CABLE](https://vb-audio.com/Cable/) (free) to use PocketMic as a microphone in
  Discord, Zoom or OBS.

## Install on Windows

1. Download `PocketMic-Setup.exe` from the [Download](#download) links above (or pick a
   versioned file on [Releases](https://github.com/rezwanahamed257-ctrl/pocketmic/releases/latest)).
2. Run it. The installer is per-user and needs no administrator rights.
   Windows may show "Windows protected your PC" because the installer is not code-signed yet.
   Click **More info → Run anyway**.
3. PocketMic opens a window with the QR codes, the phone link and the audio output device.
   If Windows Firewall asks, allow PocketMic on **private networks**.

The installer puts the app in `%LOCALAPPDATA%\Programs\PocketMic`. It also copies the Android app
(`PocketMic.apk`) to `%APPDATA%\pocketmic\`, where the setup page serves it to phones.

### First time on an Android phone

1. In the PocketMic window, find the **First time on a phone** card and scan its QR code with the
   phone camera. The setup page opens in the phone browser.
2. Tap **Download PocketMic.apk** and install it. Android asks you to allow installs from this
   source; allow it. Android may also warn that the app is not from the Play Store. That is normal:
   the app comes from your own PC.
3. In the PocketMic window, press **Copy link**.
4. Open **PocketMic** on the phone, paste the link into the address box, tap **Start mic** and
   allow the microphone. (You can send the link to the phone any way you like.)
5. Lock the phone screen and talk. A small notification stays on while the mic is live.

The app remembers your PC and works from the home screen from now on.

### First time on an iPhone, or with Chrome instead of the app

1. Scan the **First time on a phone** QR code on the phone, then tap **Download pocketmic-ca.crt**.
2. Install the certificate: **Settings → Profile Downloaded → Install**, then
   **Settings → General → About → Certificate Trust Settings** and turn on **PocketMic Local CA**.
   On Android Chrome: **Settings → Security → Encryption & credentials → Install a certificate →
   CA certificate → Install anyway**, and pick `pocketmic-ca.crt` from Downloads.
3. Scan the main QR code in the PocketMic window, or type the phone link. Tap **Install PocketMic**
   (or Share → **Add to Home Screen**).
4. Open the app from the home screen and tap the big microphone button.

Browsers stop microphone capture about 5 seconds after the screen turns off. For screen-off use,
install the native Android app.

## Use it as a real microphone in Discord, Zoom or OBS

A normal app cannot create a new microphone device; Windows needs a signed driver for that. So
PocketMic plays into a virtual audio cable such as VB-CABLE or VoiceMeeter:

1. Install the free [VB-CABLE](https://vb-audio.com/Cable/) driver (or VoiceMeeter). Restart the PC
   once after installing a driver.
2. Start PocketMic. The **Virtual mic** card finds the cable.
3. Click **Use it**. PocketMic now plays into the cable and remembers this choice.
4. In Discord, Zoom or OBS, pick the microphone name that the card shows, for example
   `CABLE Output (VB-Audio Virtual Cable)`.

Devices such as AudioRelay's `Virtual Speakers` do not work here: they only connect through the
AudioRelay app. Without a cable, PocketMic plays on your speakers or headphones. Use headphones,
or the speakers will feed back into the phone mic.

## Updates

PocketMic updates itself from GitHub Releases.

- **PC:** PocketMic checks for a new version after start and every 6 hours. When one exists, the
  window shows an update bar. Click **Update now**: PocketMic downloads the installer, installs it
  and starts again by itself. **Check for updates** next to the version runs a check at any time.
- **Phone:** the PC also downloads the matching `PocketMic.apk`. Open the PocketMic app on the
  phone while the PC is running: the app sees the newer version on the PC, downloads it and opens
  Android's installer. Tap **Update**. No searching, no manual download.
- The APK is signed with the same key for every release, so Android accepts it as an update of the
  installed app. A file from another source is rejected.
- CLI users see a notice in the terminal when a newer version exists, and can download the new
  release from GitHub.

## Privacy and security

- Audio travels only between your phone and your PC, inside your Wi-Fi. No account, no cloud, no
  telemetry, no analytics.
- The phone connection is HTTPS with a certificate made on your PC. Every phone URL carries a
  random 64-bit pairing token; a client without the token is rejected.
- One phone at a time. A new connection takes over from the old one.
- The one-time setup page (plain HTTP, LAN) serves only the certificate, the Android app and its
  version. It has no audio, no control and no token.
- The control panel listens on `127.0.0.1` only. It rejects other host names and requests without
  the panel's own header, so a web page cannot read your token or change your audio device.
- The Android app turns off cloud backup, so the pairing token stays on your phone.
- The token and certificates live in `%APPDATA%\pocketmic\` (Linux/macOS: `~/.config/pocketmic/`).
  Delete the folder to reset pairing. Anyone with your token and access to your Wi-Fi can send
  audio to your PC, so keep the link private.
- The Windows installer is not code-signed yet, so Windows SmartScreen shows a warning. The Android
  APK is signed; Android checks the signature on every update.

## Troubleshooting

- **The phone cannot reach the PC.** Check that both are on the same Wi-Fi (not a guest network) and
  that Windows Firewall allows PocketMic on private networks. Some routers block device-to-device
  traffic ("AP isolation"); turn that off.
- **The phone link does not work after the router gave the PC a new address.** The link contains
  the PC address. Open the PocketMic window and scan the QR code or copy the link again. Set a
  fixed address for the PC in your router to avoid this.
- **No sound in Discord/Zoom/OBS.** Pick the exact microphone name shown in the Virtual mic card.
  Check that the PC output device is the cable (not your speakers).
- **Echo.** Use headphones, or use VB-CABLE as the output device.
- **The mic stops when the screen locks.** Use the native Android app, not Chrome. Allow
  PocketMic to run in the background: Settings → Apps → PocketMic → Battery → No restrictions.
  The app asks for this the first time you start the mic.
- **"App not installed" on an Android update.** Uninstall the old app once, then install the new
  APK. This only happens if the signing key changed.
- **Reset the phone pairing.** Stop PocketMic, delete `%APPDATA%\pocketmic\token`, and start it
  again. Or run `pocketmic --new-token`. Old phone links stop working.

## Command line

The desktop window does not need the command line. The same program also works from a terminal
(`pocketmic.exe` in the install folder, or `cargo run --release` from source):

```
-p, --port <PORT>      Phone page port, HTTPS (default 7777)
    --panel-port <P>   Control panel port, HTTP on 127.0.0.1 (default: port + 1)
-d, --device <NAME>    Output device name (see --list-devices)
    --virtual          Play into the first virtual cable that is installed
    --token <TOKEN>    Pairing token (default: the saved one)
    --new-token        Make a new token and forget the old phone links
    --no-qr            Do not print the QR code
    --list-devices     List audio output devices and exit
-h, --help             Show this help
-v, --version          Show the version
```

Ports: phone page on `N` (HTTPS), panel on `N+1` (loopback only), one-time setup page on `N+2`
(plain HTTP, LAN). If a port is busy, the next free port is used; the terminal prints the exact
links.

## Build from source

Needs Rust 1.80+ and the MSVC build tools on Windows (or the usual toolchain on macOS/Linux).

```bash
git clone https://github.com/rezwanahamed257-ctrl/pocketmic
cd pocketmic
cargo run --release                                  # relay + terminal links
cargo run --release --manifest-path app/Cargo.toml   # desktop window
```

The desktop window uses the system WebView (WebView2 on Windows, WebKitGTK on Linux, WKWebView on
macOS). On Ubuntu it needs `libwebkit2gtk-4.1-dev libgtk-3-dev libasound2-dev`.

### Build the Android app

The APK builds without Gradle. You need JDK 17+, `android.jar` from an Android SDK platform
(API 34) and a build-tools folder with `aapt2`, `zipalign`, `lib/d8.jar` and `lib/apksigner.jar`:

```bash
JAVA_HOME=... ANDROID_JAR=... BUILD_TOOLS=... APK_VERSION_NAME=1.0.1 APK_VERSION_CODE=10001 \
  bash android/build.sh
# result: android/build/PocketMic.apk
```

It signs with `android/debug.keystore` (created on first build) unless you set
`POCKETMIC_KEYSTORE`, `POCKETMIC_KS_PASS`, `POCKETMIC_KEY_PASS` and `POCKETMIC_KEY_ALIAS`.
Copy the APK and `PocketMic.apk.version` to `%APPDATA%\pocketmic\` to serve it from the setup page.

### Build the Windows installer

```bash
cargo build --release
cargo build --release --manifest-path app/Cargo.toml
mkdir -p dist
cp target/release/pocketmic.exe dist/pocketmic.exe
cp app/target/release/pocketmic-desktop.exe dist/pocketmic-desktop.exe
cp android/build/PocketMic.apk android/build/PocketMic.apk.version dist/
ISCC.exe /DMyAppVersion=1.0.1 installer\pocketmic.iss   # Inno Setup 6
# result: dist/PocketMic-Setup-1.0.1.exe
```

Releases are built and published by GitHub Actions. Maintainers: see
[docs/RELEASING.md](docs/RELEASING.md).

## How it works

- `web/worklet.js` captures the microphone in 10 ms packets, applies gain and a soft limiter, and
  resamples to 48 kHz.
- Packets go over a WebSocket inside TLS to the PC.
- The PC buffers 24–32 ms (adaptive, 90 ms on a bad link) and plays into the chosen output device,
  resampling to the device rate if needed.
- `crates/pocketmic` is the relay, `app` is the desktop window, `android` is the Android app,
  `web` holds the shared UI, `installer` holds the Windows installer script.

## License

MIT. See [LICENSE](LICENSE).

VB-CABLE and VoiceMeeter are separate products by VB-Audio; they are not part of PocketMic and are
not bundled.
