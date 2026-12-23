#!/usr/bin/env bash
# Play's 16 KB rule: this app ships no native code or references to the excluded counter.
#   scripts/check-android-native-libs.sh <app-release.aab|app-release.apk>
set -euo pipefail
file=${1:?usage: check-android-native-libs.sh <aab|apk>}
list=$(unzip -qql "$file") || exit 2
grep -q '\.dex$' <<<"$list" || { echo "no dex in $file: not an app package" >&2; exit 2; }

# Read members in archive order. Selecting by name merges duplicates and interprets patterns.
data=$(mktemp "${TMPDIR:-/tmp}/android-libs.XXXXXXXX")
trap 'rm -f "${data:?}"' EXIT
unzip -p "$file" > "$data" || exit 2
libs=()
offset=0
while read -r size date time entry; do
  [[ $size =~ ^[0-9]+$ && -n $entry ]] || exit 2
  magic=
  if (( size >= 4 )); then
    magic=$(od -An -tx1 -j "$offset" -N4 "$data") || exit 2
  fi
  offset=$((offset + size))
  if [[ $entry == *.so || ${magic//[[:space:]]/} == 7f454c46 ]]; then
    libs+=("$entry")
  fi
done <<<"$list"
if (( ${#libs[@]} )); then
  echo "native libraries in $file (check 16 KB page support before shipping):" >&2
  printf '%s\n' "${libs[@]}" >&2
  exit 1
fi
# grep reads to the end (no -q): an early exit would break the pipe and, under pipefail, hide a match.
if unzip -p "$file" '*.dex' | grep -a datastore_shared_counter >/dev/null; then
  echo "the app code names libdatastore_shared_counter, which the build leaves out" >&2; exit 1
fi
echo "ok: no native libraries in $file"
