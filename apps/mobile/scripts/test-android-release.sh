#!/usr/bin/env bash
# Run in a synced throwaway Android SDK checkout with dependencies cached.
set -euo pipefail
cd "$(dirname "$0")/../android"
unset MURAGE_UPLOAD_STORE MURAGE_UPLOAD_ALIAS MURAGE_UPLOAD_PASS_FILE
tmp=$(mktemp -d)
trap 'rm -rf "${tmp:?}"' EXIT
failed=0
assertion() {
  echo "AssertionError test-android-release.sh:${BASH_LINENO[0]} $*" >&2
  failed=1
}

check_package() {
  local name=$1 bytes=$2 expected=$3 message=$4 rc=0 output
  mkdir -p "$(dirname "$tmp/$name")"
  printf '%b' "$bytes" > "$tmp/$name"
  (cd "$tmp" && zip -q dex.zip classes.dex -- "$name")
  output=$(../scripts/check-android-native-libs.sh "$tmp/dex.zip" 2>&1) || rc=$?
  echo "$name rc=$rc $output"
  [[ $rc == "$expected" && $output == *"$message"* ]] || assertion "$name expected $expected $message"
  rm "${tmp:?}/dex.zip"
}
printf code > "$tmp/classes.dex"
check_package assets/x.bin '\177ELFpayload' 1 assets/x.bin
check_package base/lib/sample.bin '\177ELF' 1 base/lib/sample.bin
check_package 'assets/file [1].bin' '\177ELF' 1 'assets/file [1].bin'
check_package -x '\177ELF' 1 '-x'
check_package assets/text '7f454c46' 0 'ok:'

# unzip by name concatenates duplicate members, hiding the second header.
(cd "$tmp" && zip -q both.zip classes.dex assets/text assets/x.bin &&
  zipnote both.zip | sed '/^@ assets\/x.bin$/a\
@=assets/text
' | zipnote -w both.zip)
rc=0
output=$(../scripts/check-android-native-libs.sh "$tmp/both.zip" 2>&1) || rc=$?
echo "duplicate rc=$rc $output"
[[ $rc == 1 && $output == *assets/text* ]] || assertion "duplicate name hid the second ELF"

check_release() {
  local task=$1 output=$2 entry=$3 rc=0
  ./gradlew --offline --console=plain "$task" > "$tmp/log" 2>&1 || rc=$?
  cat "$tmp/log"
  if [[ -f $plant ]]; then
    unzip -p "$output" "$entry" | cmp - "$plant"
    [[ $rc == 1 ]] && grep -Fxq "$entry" "$tmp/log" || assertion "$task accepted $entry or failed for another reason"
  else
    [[ $rc == 0 ]] && grep -F 'ok: no native libraries in ' "$tmp/log" | grep -Fq "$output" || assertion "$task did not verify $output"
  fi
}
releases() {
  check_release bundleRelease app/build/outputs/bundle/release/app-release.aab "base/assets/$name"
  check_release assembleRelease app/build/outputs/apk/release/app-release-unsigned.apk "assets/$name"
}
name=check-native-$$.bin
plant=app/src/main/assets/$name
[[ ! -e $plant ]]
releases
(set -C; printf '\177ELFpayload' > "$plant")
trap 'rm -f "${plant:?}"; rm -rf "${tmp:?}"' EXIT
releases
exit "$failed"
