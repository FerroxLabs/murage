"""Exercise deployed Home event qualification against isolated fixtures."""
from contextlib import suppress
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time
import unittest

RIG = Path(os.environ.get('J5B_RIG_UNDER_TEST', str(Path(__file__).parent / 'qualify/home-events-deployed.sh')))


class DeployedReceipt(unittest.TestCase):
    def test_only_logs_events_after_control_validates_the_ack(self):
        here = Path(__file__).resolve().parent
        harness = here / 'qualify/control-deployed-harness.py'
        with tempfile.TemporaryDirectory(prefix='j5b-receipt-') as tmp:
            fixture = Path(tmp, 'control-fixture.py')
            fixture.write_text(r'''
import os
from pathlib import Path

control = Path(os.environ["J5B_CONTROL_SOURCE"])
exec(compile(control.read_bytes(), str(control), "exec"))
validate_desired = lambda value, binding, lease: value

def run(load, request, **_):
    global machine_request
    root = os.environ["J5B_ROOT"]
    binding = {"homeId": "fixture-home", "generation": 1}
    wall = 1_800_000_000_000
    clock = lambda: {"wallMs": wall, "bootMs": 1000, "monoMs": 1000, "bootId": read_boot_id(), "ntpSynced": True}
    channel = Channel(root + "/home-events.journal", root + "/home-events-ack.json", os.getuid())
    kind, at = "restore.aborted", 123
    Path(root, "ctl", "fault-journal-erofs").touch()
    channel.take([{"id": "1" * 16, "type": kind, "at": at}])
    assert (kind, at) in channel.pending
    context = {"channel": channel, "eventTypes": {kind}, "appProbe": lambda _: None, "spoolStatePath": root + "/spool.json"}
    def machine_request(binding, operation, body=None, **options):
        if operation == "lease":
            return {"wire": 1, "installationId": "fixture-install", "holder": binding["homeId"], "generation": 1,
                    "expiresAt": wall + 3600000, "renewAfterMs": 60000, "ttlMs": 3600000, "skewMs": 120000}
        if operation == "desired":
            return {}
        assert operation == "heartbeat" and body["health"]["events"] == [{"type": kind, "at": at}]
        return ack

    def poll():
        context["eventTypes"] = {kind}
        poll_once(binding, context, request, clock, root, os.getuid(), publish_fn=lambda *_: None, deliver_fn=None)

    for ack in ({"wire": 2, "accepted": True}, {"wire": 1, "accepted": True, "generation": 2, "evidenceEpoch": 0},
                {"wire": 1, "accepted": 1}, {"wire": 1, "accepted": True, "extra": 0}):
        try:
            poll()
        except ValueError:
            pass
        else:
            raise AssertionError("control accepted an invalid ACK")
        assert (kind, at) in channel.pending
        assert not Path(root, "receipts.jsonl").exists(), "receipt logged for an invalid ACK"
    ack = {"wire": 1, "accepted": True, "generation": 1, "evidenceEpoch": 0}
    poll()
    assert (kind, at) not in channel.pending, "valid ACK failed to retire the control pending key"
'''.lstrip())
            env = dict(os.environ, J5B_ROOT=tmp, J5B_DEPLOYED='1', MC_UNDER_TEST=str(fixture),
                       J5B_CONTROL_SOURCE=str(here / 'murage-control'))
            result = subprocess.run(['python3', '-IB', str(harness)], env=env, capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 0, result.stderr)
            receipts = Path(tmp, 'receipts.jsonl').read_text().splitlines()
            self.assertEqual([json.loads(line)['key'] for line in receipts], ['restore.aborted:123'])


class D3Receipts(unittest.TestCase):
    def test_waits_for_both_exact_abort_keys_in_json_receipts(self):
        source = RIG.read_text()
        d3 = source[source.index('d3()'):source.index('d4()')]
        counters = source[source.index('until_ge()'):source.index('d5_receipts_at_least()')]
        fixture = r'''
set -euo pipefail
SECONDS=0
CTL=/fixture/control
HOME_DIR=/fixture/home
fresh() { :; }
hold() { :; }
unhold() { :; }
wait_for_barrier() { :; }
rm() { :; }
restarted=0
kill() { restarted=1; }
systemctl() { :; }
main_pid() { builtin kill -0 "$SUPERVISOR_PID" && echo "$restarted"; }
curl() {
  case "$*" in
    *1800000000456*) test "$SECONDS" -ge 10 ;;
    */rig/finish)
      local old
      old=$(cat "$PID_FILE")
      builtin kill -USR2 "$old"
      for ((i=0; i<100; i++)); do
        builtin kill -0 "$SUPERVISOR_PID" || return 1
        if [[ $(cat "$PID_FILE") != "$old" ]]; then return 0; fi
        command sleep 0.02
      done
      return 1 ;;
  esac
}
sleep() { SECONDS=$((SECONDS + $1)); }
strace() { :; }
receipts() {
  echo '{"key": "restore.stuck:1800000000123", "at": 1800000000123}'
  if (( SECONDS >= 10 )); then echo '{"key": "restore.aborted:1800000000123", "at": 1800000000123}'; fi
  if (( SECONDS >= 20 )); then echo '{"key": "restore.aborted:1800000000456", "at": 1800000000456}'; fi
}
'''
        here = Path(__file__).resolve().parent
        supervisor = os.environ.get('J5B_SUPERVISOR_UNDER_TEST', str(here / 'qualify/home-harness-supervisor.mjs'))
        supervisor_module = here.parents[1] / 'server/cloud-home/supervisor.ts'
        with tempfile.TemporaryDirectory(prefix='j5b-d3-') as tmp:
            pid_file = Path(tmp, 'child.pid')
            child = Path(tmp, 'child.mjs')
            child.write_text("""
import { renameSync, writeFileSync } from 'node:fs';
const file = process.env.PID_FILE;
process.on('SIGUSR2', () => process.exit(75));
setInterval(() => {}, 1000);
writeFileSync(file + '.new', String(process.pid));
renameSync(file + '.new', file);
""".lstrip())
            env = dict(os.environ, PID_FILE=str(pid_file))
            with subprocess.Popen(['node', supervisor, str(supervisor_module), str(child)],
                                  env=env, start_new_session=True) as parent:
                try:
                    deadline = time.monotonic() + 10
                    while not pid_file.exists() and parent.poll() is None and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.assertTrue(pid_file.exists(), 'the real supervisor did not start its child')
                    first_child = pid_file.read_text()
                    result = subprocess.run(
                        ['bash', '-c', fixture + counters + d3 + '\nd3\ntest "$SECONDS" -ge 20\n'],
                        env=dict(env, SUPERVISOR_PID=str(parent.pid)), capture_output=True, text=True, timeout=25)
                    self.assertEqual(result.returncode, 0, result.stderr or 'the child did not restart under the same supervisor')
                    self.assertIsNone(parent.poll())
                    self.assertNotEqual(pid_file.read_text(), first_child)
                finally:
                    with suppress(ProcessLookupError):
                        os.killpg(parent.pid, signal.SIGTERM)
                    parent.wait(timeout=5)


class D5Replay(unittest.TestCase):
    def exercise(self, replay, extra_alert=False, retire=True, home_uid=2001):
        source = RIG.read_text()
        d5 = source[source.index('until_ge()'):source.index('d10_waiting_count()')]
        with tempfile.TemporaryDirectory(prefix='j5b-d5-') as root:
            env = dict(os.environ, CTL=root + '/control', HOME_DIR=root + '/home',
                       REPLAY=str(int(replay)), EXTRA_ALERT=str(int(extra_alert)), RETIRE=str(int(retire)),
                       HOME_UID=str(home_uid))
            fixture = r'''
set -euo pipefail
mkdir -p "$CTL/ctl" "$HOME_DIR"
SECONDS=0
restarted=0
resolved=0
sleep() {
  SECONDS=$((SECONDS + $1))
  if (( restarted && SECONDS >= 63 )); then echo 2 > "$CTL/ack-publisher"; fi
}
date() { echo 1800000005000; }
id() { test "$*" = '-u murage' && echo 2001; }
hold() { touch "$1"; }
unhold() {
  if [[ "$1" == "$CTL/hold-intake" && -e "$1" ]]; then
    cat "$CTL/ack-publisher" > "$CTL/released-after"
  fi
  rm -f "${1:?}"
}
mkdir -p "$CTL"
echo 1 > "$CTL/ack-publisher"
fresh() { :; }
main_pid() { echo "$((restarted + 1))"; }
systemctl() {
  test "$*" = 'restart murage-control'
  test "$resolved" = 1
  test -f "$CTL/hold-intake"
  restarted=1
}
curl() {
  case "$*" in
    *'/rig/abort'*)
      test -f "$HOME_DIR/hold-ack" && test -f "$CTL/ctl/fault-journal-erofs" &&
        [[ "$*" == *'"job"'* && "$*" == *'"id"'* && "$*" == *'"at":1800000005000'* ]] ;;
    *'/api/health'*)
      local items=
      if [[ -e "$HOME_DIR/hold-ack" || "$RETIRE" = 0 ]]; then
        items='{"type":"restore.aborted","at":1800000005000}'
      fi
      printf '{"j5bUid":%s,"homeEvents":{"v":1,"items":[%s],"outboxDegraded":0}}\n' "$HOME_UID" "$items" ;;
    *) return 1 ;;
  esac
}
cp_sql() {
  case "$1" in
    *"AND detail IN ("*) : ;;
    'UPDATE '*) resolved=1 ;;
    'SELECT id,kind,detail,resolved_at '*)
      test "$resolved" = 1
      printf '[{"results":[{"id":"fixture-alert","kind":"restore.aborted","detail":"reported by the home, event time 1800000005000","resolved_at":1800000006000}'
      if (( EXTRA_ALERT && restarted && SECONDS >= 65 )); then
        printf ',{"id":"extra-alert","kind":"restore.aborted","detail":"reported by the home, event time 1800000005001","resolved_at":null}'
      fi
      printf ']}]\n' ;;
    *' AS n '*)
      local n=0
      case "$1" in
        *'resolved_at IS NULL'*) if (( SECONDS >= 60 && !resolved )); then n=1; fi ;;
        *) n=$resolved ;;
      esac
      printf '[{"results":[{"n":%s}]}]\n' "$n" ;;
    *) return 1 ;;
  esac
}
receipts() {
  local key='{"key":"restore.aborted:1800000005000","at":1800000005000}'
  if (( SECONDS >= 60 )); then echo "$key"; fi
  if (( REPLAY && restarted && SECONDS >= 65 )) && [[ ! -e "$CTL/hold-intake" ]]; then echo "$key"; fi
}
mount() { :; }
'''
            result = subprocess.run(['bash', '-c', fixture + d5 + '\nd5\n'], env=env, capture_output=True, text=True, timeout=25)
            released = Path(env['CTL'], 'released-after')
            return (result, released.read_text().strip() if released.exists() else None,
                    Path(env['CTL'], 'hold-intake').exists(), Path(env['HOME_DIR'], 'hold-ack').exists())

    def test_waits_for_exact_replay_after_new_ack_and_cleans_up(self):
        for replay in (True, False):
            with self.subTest(replay=replay):
                result, released_after, intake_held, ack_held = self.exercise(replay)
                self.assertEqual(result.returncode == 0, replay, result.stderr)
                self.assertEqual(released_after, '2')
                self.assertFalse(intake_held)
                self.assertFalse(ack_held)

    def test_rejects_an_extra_alert_with_a_different_event_time_on_replay(self):
        result, released_after, intake_held, ack_held = self.exercise(replay=True, extra_alert=True)
        self.assertNotEqual(result.returncode, 0, 'D5 accepted a second alert for the same home')
        self.assertEqual(released_after, '2')
        self.assertFalse(intake_held)
        self.assertFalse(ack_held)

    def test_requires_retirement_after_releasing_the_ack_hold(self):
        result, released_after, intake_held, ack_held = self.exercise(replay=True, retire=False)
        self.assertNotEqual(result.returncode, 0, 'D5 passed with the accepted event still in Home health')
        self.assertEqual(released_after, '2')
        self.assertFalse(intake_held)
        self.assertFalse(ack_held)

    def test_rejects_retirement_reported_by_root(self):
        result, released_after, intake_held, ack_held = self.exercise(replay=True, home_uid=0)
        self.assertNotEqual(result.returncode, 0, 'D5 accepted retirement reported by a root child')
        self.assertEqual(released_after, '2')
        self.assertFalse(intake_held)
        self.assertFalse(ack_held)


class D10Cadence(unittest.TestCase):
    def exercise(self, arrival=60, never_page=False, never_recover=False):
        source = RIG.read_text()
        polling = source[source.index('until_ge()'):source.index('receipt_count()')]
        start = source.index('d10_waiting_count()') if 'd10_waiting_count()' in source else source.index('d10()')
        d10 = source[start:source.index('d6()', start)]
        with tempfile.TemporaryDirectory(prefix='j5b-d10-') as root:
            env = dict(os.environ, CALLS=root + '/calls', TICKS=root + '/ticks',
                       ARRIVAL=str(arrival), NEVER_PAGE=str(int(never_page)), NEVER_RECOVER=str(int(never_recover)))
            fixture = r'''
set -euo pipefail
SECONDS=0
RO=0
START_RO=-1
RECOVER_AT=-100
CTL=/fixture/control
HOME_DIR=/fixture/home
hold() { :; }
unhold() { :; }
fresh() { :; }
date() { echo 1800000005000; }
sleep() { SECONDS=$((SECONDS + $1)); printf '%s\n' "$SECONDS" >> "$TICKS"; }
mount() {
  case "$*" in
    *remount,ro*) RO=1; START_RO=$SECONDS ;;
    *remount,rw*) RO=0; RECOVER_AT=$SECONDS ;;
  esac
}
curl() {
  printf '%s\n' "$*" >> "$CALLS"
  case "$*" in
    *'-X POST'*) printf '{}\n' ;;
    *)
      local n=0
      if [ "$RO" = 1 ] || { [ "$NEVER_RECOVER" = 1 ] && [ "$START_RO" -ge 0 ]; } || [ "$SECONDS" -lt "$((RECOVER_AT + 5))" ]; then n=1; fi
      printf '{"opsAlertsWaiting":%s,"homeEvents":{"outboxDegraded":%s,"items":[{"type":"restore.aborted","at":%s}]}}\n' "$n" "$n" "${at:-1800000005000}"
      ;;
  esac
}
cp_sql() {
  local n=0
  if [ "$NEVER_PAGE" = 0 ] && [ "$START_RO" -ge 0 ] && [ "$SECONDS" -ge "$((START_RO + ARRIVAL))" ]; then n=1; fi
  printf '[{"results":[{"n":%s}]}]\n' "$n"
}
'''
            result = subprocess.run(['bash', '-c', fixture + polling + d10 + '\nd10\n'], env=env, capture_output=True, text=True, timeout=25)
            calls = Path(root, 'calls').read_text() if Path(root, 'calls').exists() else ''
            ticks = [int(t) for t in Path(root, 'ticks').read_text().splitlines()] if Path(root, 'ticks').exists() else []
            return result, calls, max(ticks, default=0)

    def test_hold_just_after_heartbeat_delivers_on_next_cadence(self):
        result, calls, elapsed = self.exercise(arrival=60)
        self.assertEqual(result.returncode, 0, 'D10 rejected the normal next heartbeat: ' + result.stderr)
        self.assertGreaterEqual(elapsed, 60)
        posts = [line for line in calls.splitlines() if '-X POST' in line]
        self.assertEqual(len(posts), 2)
        self.assertTrue(all('/rig/abort ' in line and '"job"' in line and '"id"' in line and '"at"' in line for line in posts), 'both aborts must use the real route and job payload')
        absent, _, bounded = self.exercise(never_page=True)
        self.assertNotEqual(absent.returncode, 0, 'a missing owned alert must still reject the deployment')
        self.assertLessEqual(bounded, 180)

    def test_recovery_is_queried_again_until_zero(self):
        result, calls, _ = self.exercise(arrival=0)
        self.assertEqual(result.returncode, 0, 'D10 kept the first recovery value instead of polling: ' + result.stderr)
        self.assertGreater(calls.count('/api/health'), 3)
        stuck, _, bounded = self.exercise(arrival=0, never_recover=True)
        self.assertNotEqual(stuck.returncode, 0, 'a customer warning that stays positive must reject the deployment')
        self.assertLessEqual(bounded, 180)


class BoundsWording(unittest.TestCase):
    def test_h_threshold_uses_strict_retention(self):
        import re
        default = Path(__file__).resolve().parents[2] / 'server/testing/pinned/design/DESIGN-J5b-r8b-delta.md'
        text = Path(os.environ.get('J5B_DESIGN_UNDER_TEST', str(default))).read_text()
        self.assertFalse('window is exceeded only after more than 32 control restarts' in text,
                         '96 + 32 already equals 128; retention needs strictly fewer later keys')
        claim = re.search(r'ceases to prove retention at `H = (\d+)`', text)
        self.assertIsNotNone(claim, 'the threshold must be stated in hold items, not translated to restart count')
        cutoff = next(h for h in range(128) if 96 + h >= 128)
        self.assertEqual(int(claim.group(1)), cutoff)
        self.assertIn('strictly fewer than 128', text)


if __name__ == '__main__':
    unittest.main()
