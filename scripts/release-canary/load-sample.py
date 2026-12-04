#!/usr/bin/env python3
"""OS sampler for the real-state load gate (load-gate.mjs), macOS and Linux.

LOAD_LOG_FROM=<log bytes before launch> load-sample.py --match <cmdline substring of the server process> --log <server.log> --out <dir> [--seconds 600]
Start it right after launching the app. Writes <dir>/samples.tsv (t_ms, cpu_ms, write_bytes, health_ms)
and <dir>/launched-at.txt. CPU and write bytes come from the OS (Linux /proc, macOS proc_pid_rusage),
summed over every process whose command line holds --match; a process that restarts adds its whole
counter, so a supervisor respawn is never hidden. Health = GET /api/health on the port the server
logs ("murage server on http://127.0.0.1:<port>") after byte LOAD_LOG_FROM of the log (env, required: its size before
the launch, so an earlier launch's line is never used): every second until it first answers, then every
15 s (four a minute, under the gate's repeat bar); after the first answer an unanswered probe is written as 999999 ms. Reads only; never signals any process.
"""
import argparse, ctypes, ctypes.util, datetime, os, re, subprocess, sys, time, urllib.request

def pids(match):
    if sys.platform.startswith("linux"):
        out = []
        for p in os.listdir("/proc"):
            if not p.isdigit(): continue
            try:
                with open(f"/proc/{p}/cmdline", "rb") as f: cmd = f.read().replace(b"\0", b" ").decode(errors="replace")
            except OSError: continue
            if match in cmd and str(os.getpid()) != p: out.append(int(p))
        return out
    ps = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout
    return [int(l.split(None, 1)[0]) for l in ps.splitlines() if match in l and int(l.split(None, 1)[0]) != os.getpid()]

if sys.platform == "darwin":
    class RU(ctypes.Structure):
        _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(n, ctypes.c_uint64) for n in (
            "user", "system", "pkg_idle", "intr", "pageins", "wired", "resident", "footprint", "start", "exit",
            "cuser", "csystem", "cpkg", "cintr", "cpageins", "celapsed", "dread", "dwritten")]
    LIB = ctypes.CDLL(ctypes.util.find_library("proc"))
    class TB(ctypes.Structure): _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]
    tb = TB(); ctypes.CDLL(ctypes.util.find_library("c")).mach_timebase_info(ctypes.byref(tb))
    def counters(pid):
        ru = RU()
        if LIB.proc_pid_rusage(pid, 2, ctypes.byref(ru)) != 0: return None
        return ((ru.user + ru.system) * tb.numer / tb.denom / 1e6, ru.dwritten)
else:
    TICK = os.sysconf("SC_CLK_TCK")
    def counters(pid):
        try:
            with open(f"/proc/{pid}/stat") as f: st = f.read().rsplit(")", 1)[1].split()
            with open(f"/proc/{pid}/io") as f: io = dict(l.split(": ") for l in f.read().splitlines())
        except OSError: return None
        return ((int(st[11]) + int(st[12])) * 1000 / TICK, int(io["write_bytes"]))

UNANSWERED_MS = 999999

def port_from(log, start):
    # only a port this launch logged: the log is shared across launches, so bytes before the launch (launch 1's port) are
    # skipped; a log shorter than that was rotated or truncated at launch and is read whole
    try:
        if os.path.getsize(log) < start: start = 0
        with open(log, "rb") as f: f.seek(start); text = f.read().decode(errors="replace")
        hits = re.findall(r"murage server on http://127\.0\.0\.1:(\d+)", text)
        return hits[-1] if hits else None
    except OSError: return None

def health_ms(port):
    if not port: return -1
    t = time.monotonic()
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=10).read(256)
    except urllib.error.HTTPError: pass  # any HTTP answer means the loop served it
    except Exception: return -1
    return round((time.monotonic() - t) * 1000)

def main():
    a = argparse.ArgumentParser(); a.add_argument("--match", required=True); a.add_argument("--log", required=True)
    a.add_argument("--out", required=True); a.add_argument("--seconds", type=int, default=600); o = a.parse_args()
    # the driver reads the log size BEFORE it launches the app (a fast server logs its port before this sampler starts)
    log_from = os.environ.get("LOAD_LOG_FROM", "")
    if not log_from.isdigit(): print("LOAD_LOG_FROM=<server.log size in bytes before the launch> is required", file=sys.stderr); return 2
    mark = int(log_from)
    os.makedirs(o.out, exist_ok=True)
    with open(os.path.join(o.out, "launched-at.txt"), "w") as f:
        f.write(datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z\n")
    t0 = time.monotonic(); seen = {}; port = None; healthy = False; next_health = 0
    with open(os.path.join(o.out, "samples.tsv"), "w") as out:
        out.write("# t_ms\tcpu_ms\twrite_bytes\thealth_ms\n")
        while True:
            t = (time.monotonic() - t0) * 1000
            for pid in pids(o.match):
                c = counters(pid)
                if c: seen[pid] = c  # exited pids keep their last reading
            h = -1
            if t >= next_health:
                port = port or port_from(o.log, mark); h = health_ms(port)
                if healthy and h < 0: h = UNANSWERED_MS  # answered before, not now: a stall or a dead server, never "no sample"
                healthy = healthy or h >= 0; next_health = t + (15000 if healthy else 1000)
            cpu = sum(c[0] for c in seen.values()); wb = sum(c[1] for c in seen.values())
            out.write(f"{round(t)}\t{round(cpu)}\t{wb}\t{h}\n"); out.flush()
            if t >= o.seconds * 1000: break
            time.sleep(1 if not healthy else 5)
    if not seen: print(f"NO_PROCESS_MEASURED: no process matched {o.match!r}", file=sys.stderr); return 3
    return 0

if __name__ == "__main__": sys.exit(main())
