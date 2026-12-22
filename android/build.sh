#!/usr/bin/env bash
# Build the PocketMic Android app (APK) without Gradle.
#
# Needs:
#   JAVA_HOME     JDK 17+
#   ANDROID_JAR   android.jar from an Android SDK platform (API 34+)
#   BUILD_TOOLS   folder with aapt2, zipalign and lib/d8.jar + lib/apksigner.jar
#
# Usage: JAVA_HOME=... ANDROID_JAR=... BUILD_TOOLS=... bash android/build.sh
# Result: android/build/PocketMic.apk
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
if command -v cygpath >/dev/null 2>&1; then ROOT="$(cygpath -m "$ROOT")"; fi
OUT="$ROOT/build"
: "${JAVA_HOME:?set JAVA_HOME}"
: "${ANDROID_JAR:?set ANDROID_JAR}"
: "${BUILD_TOOLS:?set BUILD_TOOLS}"

# Version shown in the app and compared by the update check.
VERSION_NAME="${APK_VERSION_NAME:-1.0.0}"
VERSION_CODE="${APK_VERSION_CODE:-1}"

JAVA="$JAVA_HOME/bin/java"
JAVAC="$JAVA_HOME/bin/javac"
JAR="$JAVA_HOME/bin/jar"
KEYTOOL="$JAVA_HOME/bin/keytool"
AAPT2="$BUILD_TOOLS/aapt2"
ZIPALIGN="$BUILD_TOOLS/zipalign"
[ -x "$AAPT2" ] || AAPT2="$AAPT2.exe"
[ -x "$ZIPALIGN" ] || ZIPALIGN="$ZIPALIGN.exe"

rm -rf "$OUT"
mkdir -p "$OUT/classes" "$OUT/gen" "$OUT/dex" "$OUT/assets"

# 1. Resources + manifest + UI assets -> base APK skeleton
# aapt2 link ignores --version-code/--version-name, so put the version into a
# copy of the manifest. Android needs a higher versionCode for every update.
sed -e "s/android:versionCode=\"[^\"]*\"/android:versionCode=\"$VERSION_CODE\"/" \
    -e "s/android:versionName=\"[^\"]*\"/android:versionName=\"$VERSION_NAME\"/" \
    "$ROOT/AndroidManifest.xml" > "$OUT/AndroidManifest.xml"
cp "$ROOT/../web/style.css" "$OUT/assets/style.css"
cp "$ROOT/assets/index.html" "$ROOT/assets/ui.js" "$OUT/assets/"
"$AAPT2" compile --dir "$ROOT/res" -o "$OUT/res.zip"
"$AAPT2" link -o "$OUT/base.apk" -I "$ANDROID_JAR" \
  --manifest "$OUT/AndroidManifest.xml" \
  --min-sdk-version 29 --target-sdk-version 34 \
  -A "$OUT/assets" \
  --java "$OUT/gen" "$OUT/res.zip"

# 2. Java sources -> classes
find "$ROOT/src" "$OUT/gen" -name '*.java' | sed 's/^/"/; s/$/"/' > "$OUT/sources.txt"
"$JAVAC" -nowarn -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$ANDROID_JAR" -d "$OUT/classes" @"$OUT/sources.txt"

# 3. Classes -> classes.dex
(cd "$OUT" && find classes -name '*.class') > "$OUT/classes.txt"
(cd "$OUT" && "$JAVA" -cp "$BUILD_TOOLS/lib/d8.jar" com.android.tools.r8.D8 \
  --lib "$ANDROID_JAR" --min-api 29 --release \
  --output dex @classes.txt)

# 4. Put the dex into the APK, align it
"$JAR" --update --file "$OUT/base.apk" -C "$OUT/dex" classes.dex
"$ZIPALIGN" -f 4 "$OUT/base.apk" "$OUT/aligned.apk"

# 5. Sign with the release key from the environment, or a local debug key.
#    Updates only install when every APK uses the same key, so CI keeps the
#    keystore in GitHub secrets (POCKETMIC_KEYSTORE and friends).
KS="${POCKETMIC_KEYSTORE:-$ROOT/debug.keystore}"
KS_PASS="${POCKETMIC_KS_PASS:-android}"
KEY_PASS="${POCKETMIC_KEY_PASS:-$KS_PASS}"
KEY_ALIAS="${POCKETMIC_KEY_ALIAS:-androiddebugkey}"
if [ ! -f "$KS" ]; then
  if [ -n "${POCKETMIC_KEYSTORE:-}" ]; then
    echo "keystore not found: $KS" >&2
    exit 1
  fi
  "$KEYTOOL" -genkeypair -keystore "$KS" -storepass "$KS_PASS" -keypass "$KEY_PASS" \
    -alias "$KEY_ALIAS" -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Android Debug,O=Android,C=US" >/dev/null 2>&1
fi
"$JAVA" -jar "$BUILD_TOOLS/lib/apksigner.jar" sign \
  --ks "$KS" --ks-pass "pass:$KS_PASS" --key-pass "pass:$KEY_PASS" \
  --ks-key-alias "$KEY_ALIAS" \
  --out "$OUT/PocketMic.apk" "$OUT/aligned.apk"
"$JAVA" -jar "$BUILD_TOOLS/lib/apksigner.jar" verify --verbose "$OUT/PocketMic.apk" | head -n 4
printf '%s\n' "$VERSION_NAME" > "$OUT/PocketMic.apk.version"
echo "built: $OUT/PocketMic.apk (version $VERSION_NAME, code $VERSION_CODE)"
