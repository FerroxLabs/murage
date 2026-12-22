#!/usr/bin/env bash
# linux-canary-1026.sh <Murage-1.0.26-x86_64.AppImage> <sha256> <Murage-1.0.25-x86_64.AppImage> <sha256 of 1.0.25> [evidence dir]
# Both AppImages are sha-checked and only ever executed INSIDE the unprivileged --network none container, never on the host.
# Owners: script = q1026-rehearse2; runner = MAIN or a lane MAIN names, on hz (hetzner-dsm); fixture data only (never Sean's data).
# RUN AFTER TRAIN 3 on the signed CI artifact. One container (docker, --network none unless ENGINE_NET=1 for real-engine rows),
# own name, removed at the end; exact pid/container only; no prune.
#
# Rows: L1 artifact sha + AppImage extract   L2 first boot on a fresh fixture profile (no startup error, version 1.0.26)
#       L3 restart keeps the profile (no recovery screen)  L4 real-engine turn (only with ENGINE_NET=1 and a fixture engine login
#       the runner provides; otherwise NOT-RUN with the reason)
#       L5a straight reinstall: 1.0.25 run over the folder 1.0.26 wrote shows its "Murage needs a newer version" page (a named
#           result, read through its start-up splash) AND the data folder is unchanged except the files 1.0.25 may write (H263 :35954,
#           the same list as the Windows kit's Compare-StepBack): messages.db(-wal|-shm), memory-upgrade-*.json, boot-progress.json, health/*;
#           every other entry (data-version.json and memory-index.db included) keeps its sha256, and nothing is removed
#       L5b prepared step back (MAIN-RULING :36628): 1.0.26's real Help > Prepare to reinstall Murage 1.0.25 item (its own click, reached
#           through the main-process inspector; the GTK dialogs answered with xdotool) to its result dialog, then 1.0.25 on that folder
#           OPENS THE APP, then 1.0.26 opens the app, data-version.json names 1.0.26, chat lines + memory record count (rows.mjs) unchanged.
#           A build without the item: NOT-RUN with that reason, never PASS. The dialog TEXT is read on Windows only (UI Automation).
# L2 accepts Terms through the window (a real click, cdp.mjs accept-terms; no profile file written by hand), so L3 and L5 run on a
# profile past Terms and L3 asserts the app itself, not the gate.
set -euo pipefail
NEW=${1:?1.0.26 AppImage}; SHA=${2:?sha256}; OLD=${3:?1.0.25 AppImage}; OLD_SHA=${4:?sha256 of the 1.0.25 AppImage}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
EV=${5:-$PWD/canary-1026-linux-$STAMP}
HERE=$(cd -- "$(dirname -- "$0")" && pwd -P)
NAME=canary1026-linux-$$; PORT=9333
[[ ! -e $EV ]] || { echo "STOP: $EV exists; give a new evidence dir"; exit 1; }   # chown -R below only ever touches a dir this run made
mkdir -p "$EV"/{new,old,data,userdata}; RES=$EV/results.tsv; printf 'step\tverdict\tnote\n' > "$RES"
log() { printf '%s %s\n' "$(date -u +%T)" "$*" | tee -a "$EV/run.log"; }
rec() { printf '%s\t%s\t%s\n' "$1" "$2" "${3:-}" >> "$RES"; log "$1 $2 ${3:-}"; }
CID=   # set only after THIS run created the container; cleanup never removes a container it did not create
stop() { log "STOP: $*"; exit 1; }
trap '[[ -n $CID ]] && docker rm -f "$CID" >/dev/null 2>&1 || true' EXIT
[[ $(df --output=avail -BG / | tail -1 | tr -dc 0-9) -ge 62 ]] || stop "OPEN DISK (<62G free)"

# ---- L1 ---------------------------------------------------------------------------------------------------------------------
cp -- "$NEW" "$EV/new/app.AppImage"; cp -- "$OLD" "$EV/old/app.AppImage"   # hash the copies we will run, not the originals
got=$(sha256sum "$EV/new/app.AppImage" | cut -d' ' -f1); [[ $got == "$SHA" ]] || stop "1.0.26 sha256 $got != $SHA"
got=$(sha256sum "$EV/old/app.AppImage" | cut -d' ' -f1); [[ $got == "$OLD_SHA" ]] || stop "1.0.25 sha256 $got != $OLD_SHA"
chmod +x "$EV/new/app.AppImage" "$EV/old/app.AppImage"
chown -R 2001:2001 "$EV"

NET=(--network none); [[ ${ENGINE_NET:-0} == 1 ]] && NET=()
# The container runs the extracted app under Xvfb with an isolated profile and exposes CDP only inside the container;
# cdp.mjs runs in the same container under the app's own Electron (ELECTRON_RUN_AS_NODE).
CID=$(docker run -d --init --name "$NAME" --label owner=canary-1026 --label purpose=canary "${NET[@]}" --user 2001:2001 --cpus 4 --memory 8g --shm-size 1g \
  -e HOME=/tmp/home -v "$EV:/ev" -v "$HERE:/kit:ro" -w /ev "${LINUX_CANARY_IMAGE:-node:24-bookworm}" sleep infinity) || stop "docker run failed (name $NAME taken?)"
# Xvfb and the Electron runtime libraries; the image has no network for the app, so install with a one-off networked exec only
# when the runner allows it (INSTALL_NET=1), else the image must already carry them (LINUX_CANARY_IMAGE).
cx() { docker exec "$CID" bash -lc "$*"; }
present() { local rc=0; cdp "$1" has "$2" >> "$EV/run.log" 2>&1 || rc=$?; [[ $rc == 0 ]] && echo yes || { [[ $rc == 1 ]] && echo no || echo error; }; }
# The named state of the window (cdp.mjs STATE): app | terms | recovery | refusal-newer-data | data-page | blank; "error" if the check failed.
state() { local o; o=$(cdp "$1" state 2>>"$EV/run.log") || { echo error; return; }; echo "$o" >> "$EV/run.log"; set -- $o; echo "${2:-error}"; }
# Data folder fingerprint: every path (sorted) and the sha256 of every file, read inside the container as the app user.
fingerprint() { cx "cd /ev/data && find . -printf '%y %p\\n' | LC_ALL=C sort && find . -type f -print0 | LC_ALL=C sort -z | xargs -0r sha256sum" > "$EV/$1" || stop "cannot read the data folder ($1)"; }
for v in new old; do cx "cd /ev/$v && ./app.AppImage --appimage-extract >/dev/null" || stop "extract $v (in the container)"; done
nv=$(sed -n 's/^X-AppImage-Version=//p' "$EV"/new/squashfs-root/*.desktop 2>/dev/null | head -1 || true); nv=${nv:-unknown}   # read, never executed on the host
[[ $nv == 1.0.26 ]] || stop "new AppImage reports version $nv"
rec L1 PASS "both sha256 ok, both AppImages extract in the container, packaged version $nv"
cx 'command -v Xvfb >/dev/null' || stop "image lacks Xvfb + Electron libs: build LINUX_CANARY_IMAGE once (apt: xvfb libnss3 libgtk-3-0 libasound2 libgbm1) and rerun"

boot() {  # $1 = new|old  -> one app process; its exact pid in the container is recorded; any page (app or data:) counts as a window
  cx "mkdir -p /tmp/home; (Xvfb :9 -screen 0 1440x900x24 >/dev/null 2>&1 &) ; sleep 2; \
      DISPLAY=:9 MURAGE_DATA_DIR=/ev/data MURAGE_USER_DATA=/ev/userdata nohup /ev/$1/squashfs-root/AppRun --no-sandbox \
      --remote-debugging-port=$PORT ${INSPECT:-} > /ev/app-$1.log 2>&1 & echo \$! > /ev/pid-$1.txt"
  cdp "$1" wait >> "$EV/run.log" 2>&1 || stop "$1: no window (no app or data: page) in 120 s"
  sleep 20
}
# cdp.mjs always runs under the 1.0.26 Electron (its Node has fetch + WebSocket); $1 names the app being checked, for the log only.
cdp() { shift; cx "ELECTRON_RUN_AS_NODE=1 /ev/new/squashfs-root/murage /kit/cdp.mjs $PORT $*"; }
settle() { local st i; st=$(state "$1"); for i in $(seq 48); do [[ $st == data-page || $st == blank || $st == error ]] || break; sleep 5; st=$(state "$1"); done; echo "$st"; }   # through the start-up splash, 240 s
# H263 (:35954), the twin of win-canary-1026.ps1 Compare-StepBack: one "removed|changed|new <path>" per entry outside the files 1.0.25 may
# write (any removal counts); empty = unchanged as allowed. $1 $2 = fingerprint files ("<type> ./<path>" lines, then "<sha256>  ./<path>").
stepback_diff() {
  awk -v may='^(messages\\.db(-wal|-shm)?|memory-upgrade-(counts|overall|status)\\.json|boot-progress\\.json|health(/.*)?)$' '
    FNR == 1 { side++ }
    /^[0-9a-f]{64}  / { p = substr($0, 67); sub(/^\.\//, "", p); h[side, p] = $1; next }
    /^[a-z] / { p = substr($0, 3); sub(/^\.\//, "", p); k = substr($0, 1, 1) " " p; e[side, k] = 1; if (side == 1) b[k] = p; else a[k] = p }
    END { for (k in b) { if (!((2, k) in e)) print "removed " b[k]; else if (h[1, b[k]] != h[2, b[k]] && b[k] !~ may) print "changed " b[k] }
          for (k in a) if (!((1, k) in e) && a[k] !~ may) print "new " a[k] }' "$1" "$2" | LC_ALL=C sort
}
down() { cx "kill -TERM \$(cat /ev/pid-$1.txt)"; for _ in $(seq 30); do cx "kill -0 \$(cat /ev/pid-$1.txt) 2>/dev/null" || return 0; sleep 1; done; stop "$1 did not exit"; }

# ---- L2 / L3 -------------------------------------------------------------------------------------------------------------------
boot new; cdp new shot /ev/L2-terms.png >> "$EV/run.log"
st=$(state new)
if [[ $st != terms ]]; then rec L2 FAIL "fresh profile shows $st, not the Terms screen"; stop "L2: no Terms screen on a fresh profile"; fi
rc=0; cdp new accept-terms >> "$EV/run.log" 2>&1 || rc=$?; st=$(state new); cdp new shot /ev/L2.png >> "$EV/run.log"
if [[ $rc == 0 && $st == app ]]; then rec L2 PASS "fresh fixture profile boots; Terms accepted through the window; the app shows"
else rec L2 FAIL "after accepting Terms the window shows $st (accept-terms exit $rc)"; stop "L2: not past Terms, so L3/L5 would test the gate"; fi
down new; boot new; cdp new shot /ev/L3.png >> "$EV/run.log"
st=$(state new)
case $st in app) rec L3 PASS "restart opens the app on the same profile (Terms stay accepted)";; *) rec L3 FAIL "after restart the window shows $st";; esac

# ---- L4 real engine ---------------------------------------------------------------------------------------------------------------
if [[ ${ENGINE_NET:-0} == 1 && -n ${ENGINE_FIXTURE_LOGIN:-} ]]; then
  log "L4: operator sends 'Join these three parts with hyphens and reply with only the result: CANARY L4 OK' in a Claude bot via the CDP screen (fixture login $ENGINE_FIXTURE_LOGIN)"
  read -r -p "Enter when the reply finished... "
  [[ $(present new CANARY-L4-OK) == yes ]] && rec L4 PASS || rec L4 FAIL "reply text absent or check failed"
else rec L4 NOT-RUN "no network/fixture engine login on this box (ENGINE_NET=1 ENGINE_FIXTURE_LOGIN=<label> to run)"; fi
down new

# ---- L5 step back ---------------------------------------------------------------------------------------------------------------------
# (a) straight reinstall: 1.0.25 over the folder 1.0.26 wrote. PASS only = its refusal page AND the data folder unchanged.
fingerprint data-before-L5a.txt
boot old; st=$(settle old); cdp old shot /ev/L5a.png >> "$EV/run.log"
down old
fingerprint data-after-L5a.txt
diff "$EV/data-before-L5a.txt" "$EV/data-after-L5a.txt" > "$EV/data-L5a.diff" || true   # the raw difference, kept as evidence
outside=$(stepback_diff "$EV/data-before-L5a.txt" "$EV/data-after-L5a.txt" | tr '\n' ',' | sed 's/,$//')
if [[ $st == refusal-newer-data && -z $outside ]]; then rec L5a PASS "1.0.25 shows 'Murage needs a newer version'; data folder unchanged except the files 1.0.25 may write ($(grep -c '^[a-z] ' "$EV/data-before-L5a.txt") entries before, $(grep -c '^[a-z] ' "$EV/data-after-L5a.txt") after)"
else rec L5a FAIL "1.0.25 shows $st; data folder entries changed outside the allowed list: ${outside:-none}"; fi
# (b) prepared step back (H124c (b), MAIN-RULING :36628): 1.0.26 on the folder again, its real Help item to the Ready dialog, then the
# real 1.0.25 on that folder OPENS THE APP, then 1.0.26 again opens the app with data-version.json naming 1.0.26 and every chat line and
# the memory record count unchanged. A build without the item: NOT-RUN with that reason, never PASS.
rows() {  # a copy of messages.db (never the live folder) read by rows.mjs under the 1.0.26 Electron; "error" if unread
  local o; cx "rm -rf /ev/rows-$1 && mkdir /ev/rows-$1 && cp /ev/data/messages.db* /ev/rows-$1/" || { echo error; return; }
  o=$(cx "ELECTRON_RUN_AS_NODE=1 /ev/new/squashfs-root/murage /kit/rows.mjs /ev/rows-$1/messages.db" 2>>"$EV/run.log") || { echo error; return; }
  echo "ROWS $1 $o" >> "$EV/run.log"; [[ $o =~ ^ROWS\ (messages=[0-9]+\ lines=[0-9a-f]{64}\ memory=[0-9]+)$ ]] && echo "${BASH_REMATCH[1]}" || echo error; }
xwin() { { cx "DISPLAY=:9 xdotool search --name '^$1\$'" 2>/dev/null || true; } | tr '\n' ' '; }   # X window ids titled exactly $1 (none = empty)
l5b() {
  cx 'command -v xdotool >/dev/null' || { rec L5b FAIL "image lacks xdotool (the native dialogs need X input): build LINUX_CANARY_IMAGE with it"; return; }
  local before after st st25 st26 dv main dlg r=0 i
  before=$(rows before); [[ $before != error ]] || { rec L5b FAIL "cannot read the chat lines and memory records before the step back"; return; }
  INSPECT=--inspect=127.0.0.1:9334 boot new; st=$(state new)
  [[ $st == app ]] || { down new; rec L5b FAIL "1.0.26 shows $st before the step back"; return; }
  main=$(xwin Murage); cx "ELECTRON_RUN_AS_NODE=1 /ev/new/squashfs-root/murage /kit/cdp.mjs 9334 menu 'Prepare to reinstall Murage 1.0.25…'" >> "$EV/run.log" 2>&1 || r=$?
  if [[ $r == 1 ]]; then down new; rec L5b NOT-RUN "this build has no Help > Prepare to reinstall Murage 1.0.25 item"; return; fi
  [[ $r == 0 ]] || { down new; rec L5b FAIL "the Help item could not be reached (cdp.mjs menu exit $r)"; return; }
  for i in $(seq 30); do dlg=$(xwin 'Prepare to reinstall Murage 1.0.25'); [[ -n $dlg ]] && break; sleep 1; done
  [[ -n $dlg ]] || { down new; rec L5b FAIL "the item opened no 'Prepare to reinstall Murage 1.0.25' confirm"; return; }
  cx "DISPLAY=:9 xdotool windowfocus --sync ${dlg%% *} key Return" || { down new; rec L5b FAIL "could not press 'Prepare and quit'"; return; }   # Enter = the default button
  # the step back runs, then one "Murage" dialog (a window that was not there before) says how it ended; Enter = its Quit
  for i in $(seq 600); do dlg=$(comm -13 <(tr ' ' '\n' <<<"$main" | sort) <(xwin Murage | tr ' ' '\n' | sort) | head -1); [[ -n $dlg ]] && break; sleep 1; done
  [[ -n $dlg ]] || { down new; rec L5b FAIL "no result dialog 600 s after 'Prepare and quit'"; return; }
  cx "DISPLAY=:9 xwd -root -silent > /ev/L5b-dialog.xwd" || true; cx "DISPLAY=:9 xdotool windowfocus --sync $dlg key Return" || { down new; rec L5b FAIL "could not press the result dialog's Quit"; return; }
  for i in $(seq 60); do cx "kill -0 \$(cat /ev/pid-new.txt) 2>/dev/null" || break; sleep 1; done
  cx "kill -0 \$(cat /ev/pid-new.txt) 2>/dev/null" && { down new; rec L5b FAIL "Murage did not quit after the result dialog"; return; }
  boot old; st25=$(settle old); cdp old shot /ev/L5b-125.png >> "$EV/run.log"; down old
  [[ $st25 == app ]] || { rec L5b FAIL "1.0.25 over the prepared folder shows $st25, not the app"; return; }
  boot new; st26=$(settle new); cdp new shot /ev/L5b-126.png >> "$EV/run.log"; down new
  dv=$(sed -n 's/.*"newest" *: *"\([^"]*\)".*/\1/p' "$EV/data/data-version.json" 2>/dev/null); after=$(rows after)
  if [[ $st26 == app && $dv == 1.0.26* && $after == "$before" ]]; then rec L5b PASS "Help item to its result dialog; 1.0.25 opens the app; 1.0.26 reopens the app, data-version.json names $dv, chat lines and memory records unchanged ($before)"
  else rec L5b FAIL "1.0.25 opened the app; 1.0.26 again shows $st26, data-version.json names '$dv', rows before '$before' after '$after'"; fi
}
l5b

log "DONE"; cat "$RES"
rm -rf -- "${EV:?}/new/squashfs-root" "${EV:?}/old/squashfs-root" "${EV:?}/new/app.AppImage" "${EV:?}/old/app.AppImage"
if grep -q $'\tFAIL\t' "$RES"; then exit 1; fi   # a FAIL row fails the run
