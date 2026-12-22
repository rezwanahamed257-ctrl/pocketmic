# Releasing PocketMic

Every release is built and published by `.github/workflows/release.yml` when a version tag is
pushed. Users then get the update from the PocketMic window (PC) and from the phone app (Android).

## What the workflow does

A tag such as `v1.0.1` starts five jobs:

1. **test** — checks that both `Cargo.toml` files have the tag version, then runs the Rust tests.
2. **android** — builds and signs `PocketMic.apk`, using the keystore from GitHub secrets.
3. **windows** — builds the relay and desktop app, then the Inno Setup installer
   `PocketMic-Setup-<version>.exe` (which includes the APK).
4. **desktop** — builds macOS and Linux binaries.
5. **release** — writes `latest.json` and `SHA256SUMS.txt` and publishes a GitHub Release with all
   files.

`latest.json` is what the PC app reads to find updates:

```json
{
  "version": "1.0.1",
  "release_url": "https://github.com/OWNER/REPO/releases/tag/v1.0.1",
  "windows_installer": "https://github.com/OWNER/REPO/releases/download/v1.0.1/PocketMic-Setup-1.0.1.exe",
  "apk": "https://github.com/OWNER/REPO/releases/download/v1.0.1/PocketMic.apk"
}
```

## One-time setup in GitHub

Add these repository secrets under **Settings → Secrets and variables → Actions**:

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | base64 of the Android keystore |
| `ANDROID_KEYSTORE_PASSWORD` | keystore password |
| `ANDROID_KEY_PASSWORD` | key password |
| `ANDROID_KEY_ALIAS` | key alias |

The keystore must stay the same for every release: Android only installs an update when the
signature matches. Use the existing `android/debug.keystore` so current users get updates without
reinstalling:

```bash
base64 -w0 android/debug.keystore    # paste the output into ANDROID_KEYSTORE_BASE64
```

Its default values in this project are alias `androiddebugkey`, store password `android`, key
password `android`. Keep a private backup of the keystore. Never commit it: `.gitignore` blocks
`*.keystore` and `*.jks`. If it is lost, users must uninstall and install the app again.

## Make a release

1. Bump the version in both files so they match the tag:
   - `crates/pocketmic/Cargo.toml`
   - `app/Cargo.toml`

   Then refresh the lock files:

   ```bash
   cargo test -p pocketmic
   cargo build --manifest-path app/Cargo.toml
   ```

2. Commit and push the changes.
3. Tag and push the tag (the version must be three numbers, `vX.Y.Z`):

   ```bash
   git tag v1.0.1
   git push origin v1.0.1
   ```

4. Watch the **Actions** tab. The **Release** job creates the GitHub Release. The next time a user
   starts PocketMic, it sees `latest.json` on the new release.
5. On the phone, the PC app downloads the new APK in the background (it keeps
   `%APPDATA%\pocketmic\pocketmic.apk` at the latest version). When the user opens the phone app
   while the PC is running, the app offers the update.

## If a release is bad

- Delete the GitHub Release and the tag, fix the code, and publish a higher patch version. Users
  only move forward to a higher version; there is no rollback.
- If the release is only partly out, delete the release quickly: the PC app reads the latest
  published (non-draft) release.

## Limits

- The Windows installer is not code-signed. Windows SmartScreen shows a warning until the project
  has a code-signing certificate.
- iOS has no native app. Safari stops the microphone when the screen locks.
- Only Windows has one-click self-update. macOS and Linux users open the release page.
