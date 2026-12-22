#!/usr/bin/env bash
# Build or unit-test the Android app on Hetzner. Gradle never runs on the Mac
# (the golden rule in ~/.claude/CLAUDE.md): this script ships the sources to
# /root/mb-mobile/plan2 and runs Gradle inside the Android SDK image there.
#
#   scripts/android-hetzner.sh build   -> apps/mobile/build/app-debug.apk
#   scripts/android-hetzner.sh test    -> apps/mobile/build/junit/*.xml
#   scripts/android-hetzner.sh release -> apps/mobile/build/app-release.apk (signed, for testers)
#   scripts/android-hetzner.sh bundle  -> apps/mobile/build/app-release.aab (signed, for Play)
#   scripts/android-hetzner.sh clean   -> deletes the lane's caches and outputs
#
# Run `pnpm sync` first: Gradle needs the files `cap sync` generates.
set -euo pipefail
cmd=${1:?usage: android-hetzner.sh build|test|release|bundle|clean}
HERE=$(cd "$(dirname "$0")/.." && pwd)      # apps/mobile
HOST=hetzner-dsm
LANE=/root/mb-mobile/plan3b
QLANE=$(printf %q "$LANE")                  # every remote command quotes the lane

if [[ $cmd == clean ]]; then
  ssh "$HOST" "rm -rf $QLANE/gradle-home $QLANE/apps-mobile/android/app/build $QLANE/apps-mobile/android/build $QLANE/apps-mobile/android/.gradle && du -sh $QLANE && df -h / | tail -1"
  exit 0
fi

case $cmd in
  build) task=assembleDebug ;;
  test) task=testDebugUnitTest ;;
  release) task=assembleRelease ;;
  bundle) task=bundleRelease ;;
  *) echo "unknown command $cmd" >&2; exit 2 ;;
esac

# `cap sync` writes the Android copy of capacitor.config.ts, which is not
# committed. Refuse an APK whose copy leaves CapacitorCookies on (P21 review):
# run `pnpm sync` first.
SYNCED="$HERE/android/app/src/main/assets/capacitor.config.json"
if ! node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(c.plugins && c.plugins.CapacitorCookies && c.plugins.CapacitorCookies.enabled === false ? 0 : 1)' "$SYNCED" 2>/dev/null; then
  echo "android/app/src/main/assets/capacitor.config.json must have \"CapacitorCookies\": {\"enabled\": false}; run pnpm sync first" >&2
  exit 1
fi

# The exact node_modules path `cap sync` wrote into capacitor.settings.gradle
# (pnpm's .pnpm/… store path), relative to apps/mobile, so it resolves the same
# way on Hetzner as it does here. cap_path refuses anything outside node_modules.
source "$HERE/scripts/android-cap-path.sh"
CAP=$(cap_path "$HERE")
QCAP=$(printf %q "$CAP")

ssh "$HOST" "df -h / | tail -1; mkdir -p $QLANE/apps-mobile/$QCAP $QLANE/gradle-home $QLANE/dot-android"
rsync -a --delete --exclude build/ --exclude .gradle/ --exclude local.properties "$HERE/android/" "$HOST:$LANE/apps-mobile/android/"
rsync -a "$HERE/scripts/check-android-native-libs.sh" "$HOST:$LANE/apps-mobile/scripts/"
# google-services.json is Sean's (never committed): copied after the --delete sync above.
GS="$HOME/.config/murage-mobile/google-services.json"
if [[ -f "$GS" ]]; then rsync -a "$GS" "$HOST:$LANE/apps-mobile/android/app/google-services.json"; else echo "no google-services.json: building with push off"; fi
if [[ -d "$HERE/contract" ]]; then rsync -a --delete "$HERE/contract/" "$HOST:$LANE/apps-mobile/contract/"; fi
# $LANE is a constant and cap_path limits $CAP to [A-Za-z0-9._@+/-], so the
# host:path arguments below are safe even though rsync's remote side splits them.
# -L: node_modules/@capacitor/android is a pnpm symlink; ship the real files.
rsync -aL --delete "$HERE/$CAP/" "$HOST:$LANE/apps-mobile/$CAP/"

# The upload key lives only on Hetzner in /root/mb-mobile/keys (never in the
# repo). It is mounted read-only and Gradle reads it through these env vars;
# without them (build, test) release signing stays off.
KEYS=/root/mb-mobile/keys
KEYARGS=""
if [[ $cmd == release || $cmd == bundle ]]; then
  ssh "$HOST" "test -f $KEYS/murage-upload.jks && test -f $KEYS/upload.pass" || { echo "upload key missing in $KEYS on $HOST" >&2; exit 1; }
  KEYARGS="-v $KEYS:/keys:ro -e MURAGE_UPLOAD_STORE=/keys/murage-upload.jks -e MURAGE_UPLOAD_ALIAS=upload -e MURAGE_UPLOAD_PASS_FILE=/keys/upload.pass"
fi

# dot-android keeps the debug keystore, so every APK has the same signature and
# installs over the last one without wiping the WebView's cookies.
ssh "$HOST" "docker run --rm \
  -v $QLANE/apps-mobile:/w -v $QLANE/gradle-home:/gh -v $QLANE/dot-android:/root/.android \
  $KEYARGS -e GRADLE_USER_HOME=/gh -w /w/android ghcr.io/cirruslabs/android-sdk:35 \
  bash -c 'yes | sdkmanager --licenses >/dev/null 2>&1; sdkmanager \"platforms;android-36\" \"build-tools;35.0.0\" >/dev/null 2>&1; chmod +x gradlew; ./gradlew --no-daemon --console=plain $task'"

mkdir -p "$HERE/build"
if [[ $cmd == build ]]; then
  scp "$HOST:$LANE/apps-mobile/android/app/build/outputs/apk/debug/app-debug.apk" "$HERE/build/app-debug.apk"
  ls -la "$HERE/build/app-debug.apk"
elif [[ $cmd == release ]]; then
  scp "$HOST:$LANE/apps-mobile/android/app/build/outputs/apk/release/app-release.apk" "$HERE/build/app-release.apk"
  ls -la "$HERE/build/app-release.apk"
  "$HERE/scripts/check-android-native-libs.sh" "$HERE/build/app-release.apk"
elif [[ $cmd == bundle ]]; then
  scp "$HOST:$LANE/apps-mobile/android/app/build/outputs/bundle/release/app-release.aab" "$HERE/build/app-release.aab"
  ls -la "$HERE/build/app-release.aab"
  "$HERE/scripts/check-android-native-libs.sh" "$HERE/build/app-release.aab"
else
  rsync -a --delete "$HOST:$LANE/apps-mobile/android/app/build/test-results/testDebugUnitTest/" "$HERE/build/junit/"
  grep -h -o 'tests="[0-9]*" skipped="[0-9]*" failures="[0-9]*" errors="[0-9]*"' "$HERE/build/junit/"*.xml
fi
