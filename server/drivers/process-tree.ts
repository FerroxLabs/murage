import { withHideInherit } from "../../shared/win-hide-child-process.mjs";
// Child processes of a warm engine process. The engine starts its MCP servers
// once; anything that appears under it after the turn began (a dev server a
// Bash call left running) is background work that must not outlive the turn
// inside a process we keep warm, so the driver recycles the process instead.
import { execFile } from "node:child_process";
import { nativeProcessList, provenParents, rowsFromNative, windowsProcessTable, windowsSystemClockMs, WINDOWS_CLOCK_SLACK_MS, type WindowsProcessRow } from "./win-process-table.ts";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { platformListTree, platformProcessHooks } from "../platform-process-hooks.ts";

export { type WindowsProcessRow } from "./win-process-table.ts";

/** The Windows process table (see win-process-table.ts: the app's native process list, no PowerShell); null when it could not be read
 * in full (callers then fail closed: never reuse). `memory` also reads the working sets. */
export function windowsListing(options: { memory?: boolean } = {}): Promise<WindowsProcessRow[] | null> {
  return windowsProcessTable(options);
}

/** Windows baselines are pid + creation time: a pid alone is reused by the
 * OS. The identities ride alongside the Set the drivers hold. */
const winBaselineIds = new WeakMap<ReadonlySet<number>, Map<number, string>>();

/** The descendants of `root` among `kept`, registered with their creation
 * identity (looked up in the full `rows`). */
function winBaseline(rows: readonly WindowsProcessRow[], kept: readonly WindowsProcessRow[], root: number): Set<number> {
  const found = walk(winWalkLines(kept), root, null, null)?.found ?? new Set<number>();
  const starts = new Map(rows.map((row) => [row.pid, row.start]));
  winBaselineIds.set(found, new Map([...found].map((pid) => [pid, starts.get(pid) ?? ""])));
  return found;
}

/** A hook or Linux baseline: the pids with their start identity (unreadable or a
 * failed lookup records "", which never matches), so a recycled pid is not exempt. */
function hookBaseline(pids: ReadonlySet<number>, starts: ProcessIdentities | null): Set<number> {
  const found = new Set(pids);
  winBaselineIds.set(found, new Map([...found].map((pid) => [pid, starts?.get(pid) ?? ""])));
  return found;
}

const winWalkLines = (rows: readonly WindowsProcessRow[]) => rows.map((row) => `${row.pid} ${row.ppid}`).join("\n");

/** Every descendant pid of `root`, or null where the probe failed (on Windows
 * the table comes from the native process list, see windowsListing). Callers treat null as "no extra evidence". */
export function descendantPids(root: number): Promise<Set<number> | null> {
  return processTreeWalk(root, null);
}

/** Windows: the watch on the system clock. Creation times are readings of the system clock, and "the parent was created before
 * the child" is only as good as that clock: after it is set back, a process created later can read older than one created
 * earlier (a dead parent's pid given to a new process then passes as the parent).
 * A LOOK (windowsClockLook) compares the system clock, as the kernel reads it through the native addon, with the monotonic one,
 * and with the look before. A look is UNSURE when the clock cannot be shown to have run on since the look before: there was no
 * look before (the first one of this app run, or the one before had no reading), the system clock fell against the monotonic
 * one by more than the allowance (measured from the highest it stood at any sure look, see windowsClockLook), or more than WINDOWS_CLOCK_GAP_MAX_MS lie between the two looks (ASTRA r11: an allowance that
 * grows with the gap hides a set-back of seconds after hours without a look; so does a clock that ran fast and was then set
 * back). A heartbeat looks every WINDOWS_CLOCK_LOOK_MS from the first listing on, so an idle app stays inside the gap.
 * After an unsure look nothing created up to then is proven again: the next listing sets `floor` to the newest creation time it
 * names (and the clock then), and a link counts only between processes created AFTER the floor. Those were all created after
 * that listing, under looks that were sure, so their creation times are in the order they were created.
 * `offset`: system clock less monotonic clock, the highest any look since the last unsure one saw it, less the drift allowed
 * since (null: no look, or no reading). `at`: the last look's monotonic time.
 * `unsure`: an unsure look has not been answered by a listing yet. Exported for tests. */
export const windowsClockWatch: { offset: number | null; at: number; unsure: boolean; floor: number; timer: ReturnType<typeof setInterval> | null } =
  { offset: null, at: 0, unsure: true, floor: Number.POSITIVE_INFINITY, timer: null };
/** How far the two clocks may drift apart on their own (the system clock is slewed, never by more than this), per ms. */
const WINDOWS_CLOCK_DRIFT = 0.001;
/** The heartbeat's period, and the longest time between two looks that still says something about the clock in between. */
export const WINDOWS_CLOCK_LOOK_MS = 15_000, WINDOWS_CLOCK_GAP_MAX_MS = 60_000;
/** How much older than its child a parent must read (ASTRA r11 pass 3, High: the looks cannot see every set-back). Between two
 * sure looks the clock may have run fast and then been set back by that much plus the allowance, unseen; a process that took a
 * dead parent's pid just after the child was created then reads OLDER than the child, by less than the unseen fall. The largest
 * such fall, for a child created after look A and a later process created before look B (A, B and every look between them
 * sure): the clock gains at most DRIFT x (A to the child's creation), falls unseen by at most the slack, one clock tick (a
 * reading is up to a tick stale) and DRIFT x (A to B) against A's reading, and gains at most DRIFT x (the later creation to B)
 * before B reads it; a creation time is itself up to a tick stale. With each partial gap at most WINDOWS_CLOCK_GAP_MAX_MS that
 * is slack + 2 ticks + 4 x DRIFT x gap, 322 ms. Closer starts alone cannot prove a link. A contained shell can
 * instead prove the edge by live job membership and kernel order across the reads (provenParents).
 * Still not covered (declared, r10 D29): a forward STEP and a backward step between the same two looks. */
export const WINDOWS_CLOCK_TICK_MS = 16;
export const WINDOWS_PARENT_MARGIN_MS = WINDOWS_CLOCK_SLACK_MS + 2 * WINDOWS_CLOCK_TICK_MS + 4 * WINDOWS_CLOCK_DRIFT * WINDOWS_CLOCK_GAP_MAX_MS;

/** One look at the clocks (see windowsClockWatch); the samples it took, or null when the system clock could not be read.
 * The order of the samples matters: the monotonic clock is read on both sides of the system clock. The look before is kept as
 * its highest possible value (monotonic sample taken first) and this one is taken as its lowest (monotonic sample taken last),
 * so a real fall is never measured smaller, and time this thread spends held between two samples only makes it larger (colder). */
function windowsClockLook(): { steadyAt: number; wallAt: number } | null {
  const watch = windowsClockWatch;
  // The system clock is the kernel's reading through the native addon (windowsSystemClockMs), the clock the creation times
  // come from, never Date.now(); without it nothing can be compared, so no link is proven.
  const steadyAt = performance.now(), wallAt = windowsSystemClockMs(), steadyAfter = performance.now();
  if (wallAt === null) { watch.offset = null; watch.unsure = true; return null; }
  const gap = steadyAfter - watch.at;
  // `ran`: the highest the clock stood at any look since the last unsure one, less what it may have drifted down since. The
  // clock is compared with that, not with the look before alone: many small set-backs, each inside one look's allowance, add up
  // against it and are seen (the look before alone would forgive each of them in turn).
  const ran = watch.offset === null ? null : watch.offset - gap * WINDOWS_CLOCK_DRIFT;
  const sure = ran !== null && gap <= WINDOWS_CLOCK_GAP_MAX_MS && ran - (wallAt - steadyAfter) <= WINDOWS_CLOCK_SLACK_MS;
  if (!sure) watch.unsure = true;
  watch.offset = sure ? Math.max(ran, wallAt - steadyAt) : wallAt - steadyAt;
  watch.at = steadyAt;
  return { steadyAt, wallAt };
}

/** Establish the clock floor before Claude starts. A first listing taken at shim hello would exclude its own parent. */
export function prepareWindowsParentProof(): void {
  if (windowsClockLook() && windowsClockWatch.unsure) void processParents().catch(() => null);
}

const listedRows = new WeakMap<ReadonlyMap<number, number>, ReadonlyMap<number, WindowsProcessRow>>();
/** Which process holds a pid: Windows gives a pid out again soon, but never a creation order (`seq`) twice. "" = not known (the order or
 * the time could not be read, or not Windows), which says nothing about who holds the pid. */
export const processLife = (row: WindowsProcessRow | undefined): string => row && row.start && row.seq !== null ? `${row.start}/${row.seq}` : "";
/** The same for a pid in a listing processParents answered. */
export const listedLife = (parents: ReadonlyMap<number, number>, pid: number): string => processLife(listedRows.get(parents)?.get(pid));
/** Every live process and its parent (one listing; a plain zombie runs nothing and is left out). Null where the listing failed.
 * Windows: the native table read twice in a row, with a parent only where the link is proven by creation times and both ends are
 * the same processes in both reads, created before the reads began and after the watch's floor (win-process-table.ts
 * provenParents); either read failing (no addon, an incomplete list), no reading of the system clock, or an unsure look at it
 * (windowsClockWatch) is null, so callers fail closed. */
export async function processParents(job?: { cli: number; members: () => number[] | null }): Promise<Map<number, number> | null> {
  if (process.platform === "win32") {
    const watch = windowsClockWatch;
    const look = windowsClockLook();
    if (!watch.timer) { watch.timer = setInterval(() => { windowsClockLook(); }, WINDOWS_CLOCK_LOOK_MS); watch.timer.unref?.(); }
    if (!look) return null;
    const { steadyAt, wallAt } = look;
    // two listings, the first finished before the second begins: a link counts only between processes both of them read.
    const earlier = await windowsProcessTable().catch(() => null);
    if (!earlier?.length) return null;
    if (watch.unsure) {
      // An unsure look: this call proves nothing. The listing just read names every process there is, so the newest creation
      // time in it (and the clock after it) is the floor from here on, unless the clock fell while it was read.
      const wallNow = windowsSystemClockMs(), steadyNow = performance.now();
      if (wallNow !== null && (steadyNow - steadyAt) - (wallNow - wallAt) <= WINDOWS_CLOCK_SLACK_MS) {
        watch.floor = earlier.reduce((newest, row) => (row.startMs !== null && row.startMs > newest ? row.startMs : newest), Math.max(wallAt, wallNow) + WINDOWS_CLOCK_SLACK_MS);
        watch.unsure = false;
      }
      return null;
    }
    // Bracket job membership with both lifetime readings. A PID change across the job query invalidates the link.
    const extra = job?.members();
    if (job && !extra) return null;
    const members = job && extra ? new Set([job.cli, ...extra]) : undefined;
    const rows = await windowsProcessTable().catch(() => null);
    // The system clock against the monotonic one across both reads: how far the system clock was set BACK meanwhile (0 when it
    // was not). A process created during the reads can carry a creation time that much before the first read, and no earlier.
    // The monotonic clock is read OUTSIDE the two system-clock samples (ASTRA r10 pass 2).
    const wallEnd = windowsSystemClockMs(), steadySpan = performance.now() - steadyAt;
    if (wallEnd === null) return null;
    const wallSpan = wallEnd - wallAt;
    // Plus what the clock may have gained by drift meanwhile (ASTRA r12 pass 1: the clock is set back right after the opening look
    // and the reads then take so long, the app held, that the clock drifts back up; the net change is nothing, and a process
    // created after the look reads older than the look by the whole step). A process created at any moment of the reads reads
    // at least the opening clock less the measured fall, less that drift, less one tick; the slack covers the tick.
    const setBackMs = Math.max(0, steadySpan - wallSpan) + steadySpan * WINDOWS_CLOCK_DRIFT;
    if (!rows?.length) return null;
    const parents = provenParents(rows, earlier, wallAt - setBackMs - WINDOWS_CLOCK_SLACK_MS, watch.floor, WINDOWS_PARENT_MARGIN_MS, members, nativeProcessList);
    listedRows.set(parents, new Map(rows.map((row) => [row.pid, row])));
    return parents;
  }
  return new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,stat="], withHideInherit({ timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, env: PS_LOOKUP_ENV }), (error, stdout) => {
      if (error) return resolve(null);
      const out = new Map<number, number>();
      for (const line of String(stdout ?? "").split("\n")) {
        const row = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
        if (row && !ZOMBIE_STAT.test(row[3]!)) out.set(Number(row[1]), Number(row[2]));
      }
      resolve(out.size ? out : null);
    });
  });
}

const PS_ARGS = ["-A", "-o", "pid=,ppid=,comm="];
const PS_ETIME_ARGS = ["-A", "-o", "pid=,ppid=,etime=,comm="];
/** The settle probe's listing: PS_ARGS with each process's state. */
const PS_SETTLE_ARGS = ["-A", "-o", "pid=,ppid=,stat=,comm="];
/** A plain zombie's `stat`: exited, waiting only for its parent to read its status. A
 * lowercase `l` (Linux) is left out on purpose: a multi-threaded process whose main
 * thread exited also reads Z, and its other threads may still be working. */
const ZOMBIE_STAT = /^Z[+<NsLW]*$/;

/** No real process is a century old. procps computes etime as uptime minus
 * start; a process that started inside the same clock tick as ps's uptime
 * reading comes out negative and wraps to ~441077234 days. Such a value is an
 * unreadable start, not an ancient process. */
const MAX_ETIME_DAYS = 36_500;

/** Seconds in a `ps` etime field, `[[dd-]hh:]mm:ss`; null when malformed or
 * implausibly old (see MAX_ETIME_DAYS). */
export function parseEtime(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  if (Number(days ?? 0) > MAX_ETIME_DAYS) return null;
  return Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds);
}

/** Whether a process `elapsedSec` old at `probeAtMs` started strictly before
 * the second of `initAtMs`. etime has 1 s resolution, so the comparison is in
 * whole seconds. A process whose estimated start shares init's second is left
 * out (the turn then recycles, never the reverse). probeAtMs is taken AFTER ps
 * answered, so estimated starts can only come out later than the truth. */
function startedBeforeInit(elapsedSec: number, probeAtMs: number, initAtMs: number): boolean {
  return Math.floor((probeAtMs - elapsedSec * 1000) / 1000) < Math.floor(initAtMs / 1000);
}

/** Descendants of `root` that had started by `initAtMs`, from a
 * `ps -o pid=,ppid=,etime=,comm=` listing taken at `probeAtMs`. A process's
 * start time is probeAtMs minus its etime; one that started after init is
 * never part of the baseline, however late the probe ran. That holds: a tool
 * cannot start within a second of init (it needs a model round trip first),
 * and MCP servers start before init. Lines that do not parse are dropped. */
export function baselineFromListing(stdout: string, root: number, probeAtMs: number, initAtMs: number, exactStarts?: ReadonlyMap<number, number>): Set<number> {
  const kept: string[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!match) continue;
    // An exact start (Linux, see linuxExactStarts) decides on its own, to the
    // millisecond and strictly before init; the age estimate is not consulted.
    const exact = exactStarts?.get(Number(match[1]));
    if (exact !== undefined) {
      if (exact < initAtMs) kept.push(`${match[1]} ${match[2]} ${match[4] ?? ""}`);
      continue;
    }
    const elapsed = parseEtime(match[3]!);
    if (elapsed === null) continue;
    if (!startedBeforeInit(elapsed, probeAtMs, initAtMs)) continue;
    kept.push(`${match[1]} ${match[2]} ${match[4] ?? ""}`);
  }
  return walk(kept.join("\n"), root, null, null)?.found ?? new Set();
}

/** How a `ps` run ended. Exit status 1 alone is how ps reports that some of
 * the pids it was asked about are gone (or that one is out of range); callers
 * treat a pid missing from the answer as unconfirmed. Anything else (a timeout, a kill, any
 * other status, an overflowing buffer) is a failed probe, whatever it printed
 * first: its output is incomplete and proves nothing about what is missing. */
export function psOutcome(error: unknown): "complete" | "some-missing" | "failed" {
  if (!error) return "complete";
  const failure = error as { code?: unknown; killed?: unknown; signal?: unknown };
  if (failure.killed || failure.signal || failure.code !== 1) return "failed";
  return "some-missing";
}

/** True only when the OS says the pid does not exist (ESRCH). */
function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Pids from `listing` that had started strictly before init, judged from a
 * `ps -o pid=,etime=` listing taken at `probeAtMs`. A pid the listing does not
 * cover (gone, or unreadable) is never baseline. */
export function startedBeforeFromListing(stdout: string, pids: ReadonlySet<number>, probeAtMs: number, initAtMs: number): Set<number> {
  const out = new Set<number>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const elapsed = parseEtime(match[2]!);
    if (!pids.has(pid) || elapsed === null) continue;
    if (startedBeforeInit(elapsed, probeAtMs, initAtMs)) out.add(pid);
  }
  return out;
}

/** The descendants the engine started on its own, taken ASYNCHRONOUSLY (the
 * event loop is never blocked) once the CLI's `init` message is handled.
 * `initAtMs` is recorded synchronously at that moment. Null when the platform
 * gives no answer or the probe failed or timed out (5 s). */
export async function descendantBaseline(root: number, initAtMs: number): Promise<Set<number> | null> {
  // A platform listTree hook replaces the walk. Its answer can arrive after a
  // tool started a process, so each pid's start time is read here and the
  // same rule applies: started after init means not baseline. A pid whose
  // start cannot be read is left out; a probe that fails makes it unknown.
  const platform = await platformListTree(root);
  if (platform !== undefined) {
    if (!platform) return null;
    if (!platform.size) return new Set();
    if (process.platform === "win32") return null;
    return hookStartedBefore(platform, initAtMs);
  }
  if (process.platform === "win32") {
    const rows = await windowsListing();
    if (!rows) return null;
    // Creation times are exact to the tick, so a process counts as baseline
    // when it started before init, sub-second included. Unknown start: left out.
    const kept = rows.filter((row) => row.startMs !== null && row.startMs < initAtMs);
    return winBaseline(rows, kept, root);
  }
  return new Promise((resolve) => {
    // SIGKILL on timeout: a ps that ignores SIGTERM must not outlive the wait.
    execFile("ps", [...PS_ETIME_ARGS], withHideInherit({ timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, env: PS_LOOKUP_ENV }), (error, stdout) => {
      if (error) return resolve(null);
      // The listing's ages were read while ps ran; "now" is after that, so
      // start = now - age can only be late. Late is the right direction: a
      // process that started after init can never be counted as baseline.
      const probeAtMs = Date.now();
      // Linux: exact starts replace the age estimate for every pid /proc answers for,
      // and the same /proc read is each pid's identity at settle.
      linuxExactStarts(String(stdout), root).then(
        ({ starts, ids }) => resolve(linuxIdentified(baselineFromListing(stdout, root, probeAtMs, initAtMs, starts), ids)),
        () => resolve(linuxIdentified(baselineFromListing(stdout, root, probeAtMs, initAtMs), null)),
      );
    });
  });
}

/** Linux reports /proc/<pid>/stat starttime in USER_HZ ticks, 100 a second on every ABI. */
const PROC_TICK_MS = 10;

/** Exported for tests: a process's wall-clock start (ms) from its /proc starttime
 * ticks, with the uptime (seconds) read BEFORE `nowMs` was taken. Late only, by at
 * most a tick plus the read: the tick count is rounded up, and /proc/uptime is cut
 * to 10 ms and read before the clock, so boot is never placed too early. */
export function exactStartMs(ticks: number, uptimeSec: number, nowMs: number): number {
  return nowMs - uptimeSec * 1_000 + (ticks + 1) * PROC_TICK_MS;
}

/** Linux: the exact start of each descendant of `root` in an etime listing. The etime
 * estimate is second-grained and as late as ps was slow, so under load it dropped
 * MCP servers that had started well before init and the kept process was recycled.
 * A pid /proc does not answer for is absent (the etime rule then decides it). Empty
 * elsewhere, and when the uptime cannot be read. */
async function linuxExactStarts(stdout: string, root: number): Promise<{ starts: Map<number, number>; ids: ProcessIdentities | null }> {
  const out = new Map<number, number>();
  if (process.platform !== "linux") return { starts: out, ids: null };
  const rows: string[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s/.exec(line);
    if (match) rows.push(`${match[1]} ${match[2]}`);
  }
  const candidates = walk(rows.join("\n"), root, null, null)?.found;
  if (!candidates?.size) return { starts: out, ids: null };
  const ticks = await procStarts([...candidates]);
  const uptimeSec = Number((await readFile("/proc/uptime", "utf8")).split(" ")[0]);
  const nowMs = Date.now(); // after the uptime read: late only
  if (!Number.isFinite(uptimeSec) || uptimeSec <= 0) return { starts: out, ids: ticks };
  for (const [pid, id] of ticks) {
    const value = Number(id.slice("proc:".length));
    if (Number.isFinite(value)) out.set(pid, exactStartMs(value, uptimeSec, nowMs));
  }
  return { starts: out, ids: ticks };
}

/** Linux: a native baseline registered with each pid's /proc start identity
 * (see hookBaseline), so settle can tell a baseline process from a later one
 * that was handed its pid. Elsewhere the set is returned as it is. */
function linuxIdentified(found: Set<number>, ids: ProcessIdentities | null): Set<number> {
  return process.platform === "linux" ? hookBaseline(found, ids) : found;
}

/** Process identities: pid to the start time ps reports for it (`lstart`,
 * C locale, whitespace collapsed). A pid alone is not an identity: once a
 * process exits the OS can hand its pid to an unrelated one. */
export type ProcessIdentities = Map<number, string>;

// lstart is five fields in the C locale ("Wed Oct  7 10:00:00 2026"), so it
// goes before comm/args, which may hold spaces.
const LSTART = String.raw`(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)`;
const PS_ID_ARGS = ["-A", "-o", "pid=,ppid=,lstart=,comm="];
/** `ps` is looked up in the system folders first, whatever PATH the server inherited. A launcher that passes an empty or minimal
 *  PATH left every probe here unanswered (ENOENT), which a teardown that must confirm a whole tree gone reads as "cannot confirm"
 *  for good (the chat MCP client then never settled its turn), and a PATH entry ahead of them could answer in place of ps. The
 *  inherited PATH stays as the fallback, for a system whose ps lives elsewhere. */
const PS_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", ...(process.env.PATH ? [process.env.PATH] : [])].join(":");
const PS_LOOKUP_ENV = { ...process.env, PATH: PS_PATH };
const PS_ENV = { ...PS_LOOKUP_ENV, LC_ALL: "C", LANG: "C" };
const normStart = (text: string) => text.trim().replace(/\s+/g, " ");

/** Exported for tests: parse `ps -o pid=,ppid=,lstart=,<comm|args>=` lines. */
export function parseIdentityListing(stdout: string): Array<{ pid: number; ppid: number; start: string; rest: string }> {
  const out: Array<{ pid: number; ppid: number; start: string; rest: string }> = [];
  const pattern = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+${LSTART}(?:\s(.*))?$`);
  for (const line of stdout.split("\n")) {
    const match = pattern.exec(line);
    if (match) out.push({ pid: Number(match[1]), ppid: Number(match[2]), start: normStart(match[3]!), rest: (match[4] ?? "").trim() });
  }
  return out;
}

/** Linux: the process start in clock ticks since boot, /proc/<pid>/stat field
 * 22. Tick resolution (10 ms), unlike lstart's 1 s, so two processes that
 * shared a pid within one second still differ. "" when unreadable. Read
 * asynchronously: the event loop is never blocked. */
async function procStartTicks(pid: number): Promise<string> {
  try {
    const text = await readFile(`/proc/${pid}/stat`, "utf8");
    // comm may hold spaces and parens: fields resume after the LAST ")";
    // rest[0] is field 3 (state), so field 22 is rest[19].
    const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return /^\d+$/.test(rest[19] ?? "") ? `proc:${rest[19]}` : "";
  } catch {
    return "";
  }
}

async function procStarts(pids: readonly number[]): Promise<ProcessIdentities> {
  const out: ProcessIdentities = new Map();
  await Promise.all(pids.map(async (pid) => {
    const id = await procStartTicks(pid);
    if (id) out.set(pid, id);
  }));
  return out;
}

/** The hook (platform listTree) baseline for Claude: of `platform`'s pids, those
 * that started strictly before init, each with its start identity. Age and
 * identity must describe ONE process, so both come from a single
 * `ps -o pid=,etime=,lstart=` record. On Linux the identity is the finer
 * /proc starttime (the same source processStarts uses at settle), read before
 * and after ps: a pid whose two reads differ (it was replaced while ps ran) is
 * left out, so its replacement can never become baseline. An unreadable
 * identity is recorded as "" (in the set, never exempt). Null when ps failed. */
function hookStartedBefore(platform: ReadonlySet<number>, initAtMs: number): Promise<Set<number> | null> {
  const pids = [...platform].filter((pid) => Number.isInteger(pid) && pid > 0);
  return new Promise((resolve) => {
    const linux = process.platform === "linux";
    (linux ? procStarts(pids) : Promise.resolve(new Map<number, string>())).then((first) => {
      execFile("ps", ["-o", "pid=,etime=,lstart=", "-p", pids.join(",")], withHideInherit({ timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, env: PS_ENV }), (error, stdout) => {
        if (psOutcome(error) === "failed") return resolve(null);
        const probeAtMs = Date.now();
        (linux ? procStarts(pids) : Promise.resolve(new Map<number, string>())).then((second) => {
          const before = new Set<number>();
          const ids: ProcessIdentities = new Map();
          const pattern = new RegExp(String.raw`^\s*(\d+)\s+(\S+)\s+${LSTART}\s*$`);
          for (const line of String(stdout).split("\n")) {
            const match = pattern.exec(line);
            if (!match) continue;
            const pid = Number(match[1]);
            const elapsed = parseEtime(match[2]!);
            if (!platform.has(pid) || elapsed === null || !startedBeforeInit(elapsed, probeAtMs, initAtMs)) continue;
            // Not Linux: hooks are a Cloud/Linux feature and lstart (1 s) cannot
            // tell same-second pid reuse apart, so the identity is unavailable
            // ("": in the baseline, never exempt, the caller recycles).
            let id = "";
            if (linux) {
              const a = first.get(pid);
              if (a === undefined || a !== second.get(pid)) {
                // unreadable: unidentified baseline; changed: replaced mid-probe, not baseline
                if (a === undefined && second.get(pid) === undefined) { before.add(pid); ids.set(pid, ""); }
                continue;
              }
              id = a;
            }
            before.add(pid);
            ids.set(pid, id);
          }
          resolve(hookBaseline(before, ids));
        });
      });
    });
  });
}

/** Hook-path start identities of a few pids: /proc starttime on Linux; "" (no
 * identity, never exempt) elsewhere. The same source serves the baseline, the
 * settle check and ACP reconciliation. A pid missing from the answer is absent
 * from the map (not confirmed); null where no answer is possible (Windows). */
function processStarts(pids: Iterable<number>): Promise<ProcessIdentities | null> {
  const list = [...pids].filter((pid) => Number.isInteger(pid) && pid > 0);
  if (!list.length) return Promise.resolve(new Map());
  if (process.platform === "win32") return Promise.resolve(null);
  // Linux: /proc starttime (finer than lstart); an unreadable pid is absent.
  if (process.platform === "linux") return procStarts(list);
  // Elsewhere (macOS) a hook identity is unavailable by design: lstart has 1 s
  // resolution, so a same-second pid reuse would pass as the same process.
  // "" is never exempt, so every pid is reported and the caller recycles.
  return Promise.resolve(new Map(list.map((pid) => [pid, ""] as const)));
}

/** The process-table listing with start identities; null when it failed. */
async function identityListing(): Promise<ReturnType<typeof parseIdentityListing> | null> {
  if (process.platform === "win32") {
    const rows = await windowsListing();
    return rows ? rows.map((row) => ({ pid: row.pid, ppid: row.ppid, start: windowsStartIdentity(row), rest: "" })) : null;
  }
  return sharedIdentityListing();
}

// A PID and wall-clock timestamp can repeat. The kernel sequence identifies the process across both reads.
function windowsStartIdentity(row: WindowsProcessRow): string {
  return row.start && row.seq !== null ? `${row.start}/${row.seq}` : "";
}

/** The full `ps` listing, shared by every caller of the same turn of the event loop. A stop ends several MCP servers at once and
 *  each asks for the whole process table; on a loaded machine eight listings side by side each took longer than the stop waited.
 *  The listing is started on the next loop turn (setImmediate), after every caller that shares it asked, so its rows are never
 *  older than a caller's request. A caller that arrives once it started gets a new listing, never the running one. */
let gatheringListing: Promise<ReturnType<typeof parseIdentityListing> | null> | null = null;
function sharedIdentityListing(): Promise<ReturnType<typeof parseIdentityListing> | null> {
  return gatheringListing ??= new Promise((resolve) => {
    setImmediate(() => {
      gatheringListing = null;
      try {
        execFile("ps", [...PS_ID_ARGS], withHideInherit({ timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, env: PS_ENV }), (error, stdout) => {
          if (error) return resolve(null);
          resolve(parseIdentityListing(String(stdout)));
        });
      } catch { resolve(null); }
    });
  });
}

/** Every descendant of `root` with its start identity, or null when the
 * platform gives no answer or the probe failed. Under a platform listTree
 * hook a pid whose start cannot be read is left out, so a later check
 * reports it (never the reverse). */
export async function descendantIdentities(root: number): Promise<ProcessIdentities | null> {
  const platform = await platformListTree(root);
  if (platform !== undefined) {
    if (!platform) return null;
    return processStarts(platform);
  }
  const rows = await identityListing();
  if (!rows) return null;
  const found = walk(rows.map((row) => `${row.pid} ${row.ppid} ${row.rest}`).join("\n"), root, null, null)?.found;
  if (!found) return null;
  const starts = new Map(rows.map((row) => [row.pid, row.start]));
  return new Map([...found].map((pid) => [pid, starts.get(pid)!]));
}

/** descendantIdentities, but a walked pid whose start could not be read is kept with "" (unknown) unless the OS says it is gone
 * (ESRCH), so a caller that must confirm a whole tree gone can tell "no descendant" from "one it cannot identify" (OPENAI-TOOLS-109,
 * Astra code-r3). Without a platform hook the ps listing already carries every start. */
export async function descendantIdentitiesKeepingUnknown(root: number): Promise<ProcessIdentities | null> {
  const platform = await platformListTree(root);
  if (platform === undefined) return descendantIdentities(root);
  if (!platform) return null;
  const starts = await processStarts(platform);
  if (!starts) return null;
  const out: ProcessIdentities = new Map();
  for (const pid of platform) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const start = starts.get(pid);
    if (start) { out.set(pid, start); continue; }
    try { process.kill(pid, 0); out.set(pid, ""); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") out.set(pid, ""); }
  }
  return out;
}

/** Descendants of `root` measured against an identity baseline, from ONE
 * listing. A baseline entry is exempt only when its pid AND start time match
 * a live process in this listing (a recycled pid is new work). `fresh` holds
 * every descendant that is not exempt, with its start identity ("" when it
 * could not be read); `alive` holds the baseline entries this listing
 * confirmed, the only ones a later baseline may keep. Null when the platform
 * gives no answer or the probe failed. */
export async function untrackedIdentified(
  root: number,
  baseline: ReadonlyMap<number, string>,
  options: UntrackedOptions = {},
): Promise<{ fresh: ProcessIdentities; alive: ProcessIdentities } | null> {
  const platform = await platformListTree(root);
  if (platform !== undefined) {
    // No parentage from the platform: nothing below a baseline process is
    // exempt, every pid outside the confirmed baseline is reported.
    if (!platform) return null;
    const starts = await processStarts(platform);
    if (!starts) return null;
    const fresh: ProcessIdentities = new Map(), alive: ProcessIdentities = new Map();
    for (const pid of platform) {
      const start = starts.get(pid);
      if (start !== undefined && start !== "" && baseline.get(pid) === start) alive.set(pid, start);
      else fresh.set(pid, start ?? "");
    }
    return { fresh, alive };
  }
  const rows = await identityListing();
  if (!rows) return null;
  const starts = new Map(rows.map((row) => [row.pid, row.start]));
  // An unreadable start is no identity: "" never matches, so a recycled pid
  // whose creation time could not be read is new work, never exempt.
  const confirmed = new Set(rows.filter((row) => row.start !== "" && baseline.get(row.pid) === row.start).map((row) => row.pid));
  const result = walk(rows.map((row) => `${row.pid} ${row.ppid} ${row.rest}`).join("\n"), root, confirmed, options.layout);
  if (!result) return null;
  return {
    fresh: new Map([...result.found].map((pid) => [pid, starts.get(pid) ?? ""])),
    alive: new Map([...result.exempt].map((pid) => [pid, starts.get(pid)!])),
  };
}

/** Where exempt executables may live. Injectable so tests can use scratch
 * directories; the defaults describe a real macOS install. */
export interface ExemptLayout {
  /** the folder browsers install into (default `/Applications`) */
  applications: string;
  /** the home directory holding the Playwright and puppeteer caches */
  home: string;
  /** the running Murage app bundle, or null when not running from one */
  murageBundle: string | null;
  /** resolves symlinks (default `fs.realpathSync`); a throw means not exempt */
  realpath?: (path: string) => string;
}

const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const trimSlash = (path: string) => path.replace(/\/+$/, "");

/** The bundle of the running app: the real path of `process.execPath` up to
 * its `.app` folder, or null (tests, dev) so that no Murage helper is exempt. */
function runningAppBundle(): string | null {
  try {
    const real = realpathSync(process.execPath);
    const at = real.indexOf(".app/");
    return at < 0 ? null : real.slice(0, at + 4);
  } catch {
    return null;
  }
}

function defaultLayout(): ExemptLayout | null {
  if (process.platform !== "darwin") return null;
  return { applications: "/Applications", home: homedir(), murageBundle: runningAppBundle() };
}

const HELPER_VARIANT = String.raw`(?<v> \((?:Renderer|GPU|Plugin|Alerts)\))?`;

/** Exact in-bundle executables of one Chromium-family app: the main binary and
 * the bundle's own Helper executables. `bundle` is a regex source for the
 * `<name>.app` folder; `name` is literal. */
function chromiumBundle(bundle: string, name: string): string[] {
  const n = esc(name);
  return [
    `${bundle}/Contents/MacOS/${n}`,
    `${bundle}/Contents/Frameworks/${n} Framework\\.framework/Versions/[0-9][0-9.]*/Helpers/${n} Helper${HELPER_VARIANT}\\.app/Contents/MacOS/${n} Helper\\k<v>`,
  ];
}

function firefoxBundle(bundle: string, main: string): string[] {
  return [
    `${bundle}/Contents/MacOS/${main}`,
    `${bundle}/Contents/MacOS/plugin-container`,
    `${bundle}/Contents/MacOS/plugin-container\\.app/Contents/MacOS/plugin-container`,
  ];
}

/** Anchored, whole-path executable patterns for a layout. Nothing is matched
 * by prefix: a path under an install root that is not one of these exact
 * in-bundle executables is not exempt. */
export function exemptPatterns(layout: ExemptLayout): RegExp[] {
  const apps = esc(trimSlash(layout.applications));
  const home = esc(trimSlash(layout.home));
  const out: string[] = [];
  for (const name of ["Google Chrome", "Google Chrome for Testing", "Chromium", "Microsoft Edge"]) {
    out.push(...chromiumBundle(`${apps}/${esc(name)}\\.app`, name));
  }
  out.push(...firefoxBundle(`${apps}/Firefox\\.app`, "firefox"));
  // Playwright's cache
  const pw = `${home}/Library/Caches/ms-playwright`;
  // Older Playwright ships Chromium.app; current Playwright (1.57+) ships
  // Chrome for Testing in the same chromium-<rev> folder, and the headless
  // shell under chrome-headless-shell-mac-<arch>.
  out.push(...chromiumBundle(`${pw}/chromium-[0-9]+/chrome-mac(?:-(?:arm64|x64))?/Chromium\\.app`, "Chromium"));
  out.push(...chromiumBundle(`${pw}/chromium-[0-9]+/chrome-mac(?:-(?:arm64|x64))?/Google Chrome for Testing\\.app`, "Google Chrome for Testing"));
  out.push(`${pw}/chromium_headless_shell-[0-9]+/(?:chrome-mac(?:-(?:arm64|x64))?|chrome-headless-shell-mac-(?:arm64|x64))/chrome-headless-shell`);
  out.push(...firefoxBundle(`${pw}/firefox-[0-9]+/firefox/Nightly\\.app`, "firefox"));
  // puppeteer and chrome-devtools-mcp: Chrome for Testing layouts only
  for (const cache of [`${home}/\\.cache/puppeteer`, `${home}/\\.cache/chrome-devtools-mcp`]) {
    out.push(...chromiumBundle(`${cache}/chrome/[^/]+/chrome-mac(?:-(?:arm64|x64))?/Google Chrome for Testing\\.app`, "Google Chrome for Testing"));
    out.push(`${cache}/chrome-headless-shell/[^/]+/chrome-headless-shell-mac-(?:arm64|x64)/chrome-headless-shell`);
  }
  // Murage's own helpers: only inside the RUNNING bundle
  if (layout.murageBundle) {
    const bundle = esc(trimSlash(layout.murageBundle));
    out.push(`${bundle}/Contents/Frameworks/Murage Helper\\.app/Contents/MacOS/Murage Helper`);
    out.push(`${bundle}/Contents/Frameworks/Murage Helper \\((?<w>Renderer|GPU|Plugin)\\)\\.app/Contents/MacOS/Murage Helper \\(\\k<w>\\)`);
  }
  return out.map((source) => new RegExp(`^${source}$`));
}

/** True when the executable is one of the exact exempt executables of the
 * layout (default: macOS install locations and the running Murage bundle;
 * nothing on other platforms). The path is resolved with realpath first, so a
 * symlink cannot borrow an exempt name; where that fails it is not exempt.
 * Relative paths and `..` segments never match. */
export function isBrowserPath(comm: string, layout?: ExemptLayout | null, patterns?: RegExp[]): boolean {
  const path = comm.trim();
  if (!path.startsWith("/") || path.split("/").includes("..")) return false;
  const active = layout === undefined ? defaultLayout() : layout;
  if (!active) return false;
  let real: string;
  try {
    real = (active.realpath ?? realpathSync)(path);
  } catch {
    return false;
  }
  return (patterns ?? exemptPatterns(active)).some((pattern) => pattern.test(real));
}

export interface UntrackedOptions {
  /** Replaces the default exempt layout (tests). Honored on every platform. */
  layout?: ExemptLayout;
}

/** Descendants of `root` that are not this turn's leftover work. A process
 * present at `baseline` (an MCP server the CLI started) is not reported, and
 * neither is a BROWSER below it: a process whose executable path, and that of
 * every process between it and the baseline ancestor, is inside a known
 * browser install. Any other new process below a baseline process (a worker a
 * shell-capable MCP left running, or one merely named "chrome") is reported
 * like the CLI's own new children, with everything under it. Null where the
 * platform gives no answer or the probe failed. */
export function untrackedDescendants(root: number, baseline: ReadonlySet<number>, options: UntrackedOptions = {}): Promise<Set<number> | null> {
  return processTreeWalk(root, baseline, options.layout);
}

async function processTreeWalk(root: number, stopAt: ReadonlySet<number> | null, layout?: ExemptLayout): Promise<Set<number> | null> {
  // A platform listTree hook (Murage Cloud) replaces the process-table walk.
  // It gives no parentage, so nothing below a baseline process is exempt:
  // every pid outside the baseline is reported (stricter, never looser).
  const platform = await platformListTree(root);
  if (platform !== undefined) {
    if (!platform) return null;
    if (!stopAt) return hookBaseline(platform, await processStarts(platform));
    if (!platform.size) return new Set();
    // Windows: platform hooks are a Cloud/Linux feature and Windows has no
    // hook start identity, so an identity-checked settle cannot be answered.
    // Unknown (null), never exempt: the caller recycles. Fail closed by design.
    if (process.platform === "win32") return null;
    // A baseline pid is exempt only when its current start equals the one
    // recorded for it; unreadable or unrecorded is new work (fail closed).
    const starts = await processStarts(platform);
    if (!starts) return null;
    const ids = winBaselineIds.get(stopAt);
    return new Set([...platform].filter((pid) => {
      const start = starts.get(pid);
      return !(start !== undefined && start !== "" && ids?.get(pid) === start);
    }));
  }
  if (process.platform === "win32") {
    const rows = await windowsListing();
    if (!rows) return null;
    if (!stopAt) return winBaseline(rows, rows, root);
    // Exempt only a baseline entry whose pid AND creation time match a live
    // process; a baseline set with no recorded identities exempts nothing.
    const ids = winBaselineIds.get(stopAt);
    const exact = new Set(rows.filter((row) => row.start !== "" && ids?.get(row.pid) === row.start).map((row) => row.pid));
    return walk(winWalkLines(rows), root, exact, layout)?.found ?? null;
  }
  return new Promise((resolve) => {
    execFile("ps", [...(stopAt ? PS_SETTLE_ARGS : PS_ARGS)], withHideInherit({ timeout: 5_000, maxBuffer: 4 * 1024 * 1024, env: PS_LOOKUP_ENV }), (error, stdout) => {
      if (error) return resolve(null);
      if (!stopAt) {
        const found = walk(stdout, root, stopAt, layout)?.found ?? null;
        if (!found || process.platform !== "linux") return resolve(found);
        return procStarts([...found]).then((ids) => resolve(linuxIdentified(found, ids)), () => resolve(linuxIdentified(found, null)));
      }
      if (process.platform !== "linux") return resolve(settleWalk(stdout, root, stopAt, layout));
      // Linux: a baseline pid is exempt only while its /proc start equals the
      // one recorded for it. A baseline process that exited and whose pid went
      // to another descendant is that descendant, reported; an unreadable or
      // unrecorded start (a set with no identities) is never exempt. One that
      // exited after ps listed it (the OS says it is gone) runs
      // nothing: it leaves the answer like a zombie, its listed children stay.
      const ids = winBaselineIds.get(stopAt);
      const listed = [...new Set(settleListedPids(stdout))].filter((pid) => stopAt.has(pid));
      procStarts(listed).then((now) => {
        const exact = new Set(listed.filter((pid) => {
          const start = now.get(pid);
          return start !== undefined && start !== "" && ids?.get(pid) === start;
        }));
        const found = settleWalk(stdout, root, exact, layout);
        for (const pid of listed) if (pidGone(pid)) found?.delete(pid);
        resolve(found);
      }, () => resolve(null));
    });
  });
}

/** The pids of a settle listing's rows. */
function settleListedPids(stdout: string): number[] {
  const out: number[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s/.exec(line);
    if (match) out.push(Number(match[1]));
  }
  return out;
}

/** Exported for tests: the settle walk over a `ps -o pid=,ppid=,stat=,comm=` listing.
 * Every row and edge stays in the traversal, so whatever runs below a zombie is still
 * reached and reported. Only the zombie itself leaves the answer: it runs nothing and
 * holds nothing. A row whose state cannot be read stays in. */
export function settleWalk(stdout: string, root: number, stopAt: ReadonlySet<number>, layout?: ExemptLayout | null): Set<number> | null {
  const zombies = new Set<number>();
  const lines: string[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!match) continue;
    if (ZOMBIE_STAT.test(match[3]!)) zombies.add(Number(match[1]));
    lines.push(`${match[1]} ${match[2]} ${match[4] ?? ""}`);
  }
  const found = walk(lines.join("\n"), root, stopAt, layout)?.found;
  if (!found) return null;
  for (const pid of zombies) found.delete(pid);
  return found;
}

/** Exported for tests: the walk over a given `ps -o pid=,ppid=,comm=` listing. */
export function walk(stdout: string, root: number, stopAt: ReadonlySet<number> | null, layout?: ExemptLayout | null): { found: Set<number>; exempt: Set<number> } | null {
  const active = layout === undefined ? defaultLayout() : layout;
  const patterns = active ? exemptPatterns(active) : [];
  const children = new Map<number, number[]>();
  const comms = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    comms.set(pid, match[3] ?? "");
    (children.get(ppid) ?? children.set(ppid, []).get(ppid)!).push(pid);
  }
  const isBrowser = (pid: number) => active !== null && isBrowserPath(comms.get(pid) ?? "", active, patterns);
  const found = new Set<number>();
  // baseline processes reached in this listing (live descendants of root)
  const exempt = new Set<number>();
  const seen = new Set<number>();
  // "owned": below a baseline process; "browser": inside an exempt browser
  // chain; "free": ordinary new work. Only owned and browser nodes may pass a
  // child on as exempt, and only when that child is itself a browser path.
  const queue: Array<{ pid: number; mode: "free" | "owned" | "browser" }> = [{ pid: root, mode: "free" }];
  while (queue.length) {
    const { pid: parent, mode } = queue.pop()!;
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      if (stopAt?.has(child)) {
        exempt.add(child);
        queue.push({ pid: child, mode: "owned" });
        continue;
      }
      if (mode !== "free" && isBrowser(child)) {
        queue.push({ pid: child, mode: "browser" });
        continue;
      }
      found.add(child);
      queue.push({ pid: child, mode: "free" });
    }
  }
  return { found, exempt };
}

/** Parent pid, start identity and full argument line
 * (`ps -ww -o pid=,ppid=,lstart=,args=`; Windows: the native list, with argv) of a few pids. A pid is missing from
 * the map only when it has exited (the OS confirms it is gone); null when the
 * platform gives no answer or the probe failed, timed out or was killed, or a
 * pid missing from the answer is still there. Unknown never reads as exited. */
export function processParentsAndArgs(pids: Iterable<number>): Promise<Map<number, ProcessArgs> | null> {
  const list = [...pids].filter((pid) => Number.isInteger(pid) && pid > 0);
  if (!list.length) return Promise.resolve(new Map());
  if (process.platform === "win32") return new Promise((resolve) => setImmediate(() => resolve(windowsParentsAndArgs(list))));
  return new Promise((resolve) => {
    execFile("ps", ["-ww", "-o", "pid=,ppid=,lstart=,args=", "-p", list.join(",")], withHideInherit({ timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, env: PS_ENV }), (error, stdout) => {
      const settled = settleArgsProbe(error, String(stdout ?? ""), list);
      // Under a platform listTree hook the tree's identities are the hook
      // path's (processStarts), so start must come from the same source or a
      // legitimate replacement could never match. "" when unavailable.
      if (!settled || !platformProcessHooks().listTree) return resolve(settled);
      processStarts(settled.keys()).then((ids) => {
        if (!ids) return resolve(null);
        for (const [pid, entry] of settled) entry.start = ids.get(pid) ?? "";
        resolve(settled);
      }, () => resolve(null));
    });
  });
}

/** `argv`: the arguments one by one, only where the OS gives them so (Windows, from the native list); null there when they could not
 * be read. Absent elsewhere: `ps` gives only the joined line in `args`. */
export interface ProcessArgs { ppid: number; start: string; args: string; argv?: string[] | null }

/** Windows: the argv probe from the app's native process list (exclusion.c `processes()`), the same rows the identity listing
 * reads, so `start` is the same FILETIME and sequence identity. The native list leaves
 * out only a process confirmed gone, and one that has ended but is held open by a handle has exited too, so a missing pid is gone.
 * Null when the list cannot be read, or under a platform listTree hook (its identities are not these). */
function windowsParentsAndArgs(pids: readonly number[]): Map<number, ProcessArgs> | null {
  if (platformProcessHooks().listTree) return null;
  const list = nativeProcessList();
  if (!list) return null;
  const listed = new Map(list.map((entry) => [entry.pid, entry]));
  const rows = new Map(rowsFromNative(list, null).map((row) => [row.pid, row]));
  const out = new Map<number, ProcessArgs>();
  for (const pid of pids) {
    const row = rows.get(pid);
    if (!row) {
      // listed but not a row: gone only when it has ended (exe ""); a row the table could not read is unknown, never exited
      if (listed.has(pid) && listed.get(pid)!.exe !== "") return null;
      continue;
    }
    const native = listed.get(pid)!.argv;
    const argv = Array.isArray(native) && native.every((arg) => typeof arg === "string") ? [...native] : null;
    const parent = rows.get(row.ppid);
    const ppid = parent?.seq != null && row.seq !== null && parent.seq < row.seq ? row.ppid : 0;
    out.set(pid, { ppid, start: windowsStartIdentity(row), args: argv ? argv.join(" ") : "", argv });
  }
  return out;
}

/** Whether a probed child is exactly one of `servers` (command plus args). With `argv` (Windows) each argument must match whole,
 * so ["a b"] is never ["a", "b"]; unreadable argv (null) matches nothing, and the reused process is recycled. Without it (`ps`)
 * only the space-joined line can be compared. */
export function argvIsServer(entry: ProcessArgs, servers: ReadonlyArray<{ command: string; args: readonly string[] }>): boolean {
  if (entry.argv === undefined) return servers.some((server) => [server.command, ...server.args].join(" ") === entry.args);
  const argv = entry.argv;
  if (!argv) return false;
  return servers.some((server) => {
    const wanted = [server.command, ...server.args];
    return wanted.length === argv.length && wanted.every((arg, at) => arg === argv[at]);
  });
}

/** Exported for tests: the answer of an argv probe for `pids`. A failed probe
 * is unknown (null) whatever it printed. Otherwise each pid missing from the
 * answer must be confirmed gone by the OS, or the whole answer is unknown
 * (macOS ps exits 0 when some asked pids are gone, so the status alone never
 * proves it). */
export function settleArgsProbe(error: unknown, stdout: string, pids: readonly number[], gone: (pid: number) => boolean = pidGone): Map<number, ProcessArgs> | null {
  const outcome = psOutcome(error);
  if (outcome === "failed") return null;
  const out = parseParentsAndArgs(stdout);
  for (const pid of pids) {
    if (out.has(pid)) continue;
    if (!gone(pid)) return null;
  }
  return out;
}

/** Exported for tests: parse `ps -o pid=,ppid=,lstart=,args=` lines. */
export function parseParentsAndArgs(stdout: string): Map<number, ProcessArgs> {
  const out = new Map<number, ProcessArgs>();
  for (const row of parseIdentityListing(stdout)) out.set(row.pid, { ppid: row.ppid, start: row.start, args: row.rest });
  return out;
}

/** Program names (basename of the executable) for a few pids, for a log
 * line only: never paths, arguments or environment. Missing pids are skipped. */
export function processNames(pids: Iterable<number>): Promise<string[]> {
  const list = [...pids].filter((pid) => Number.isInteger(pid) && pid > 0).slice(0, 8);
  if (!list.length || process.platform === "win32") return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile("ps", ["-o", "comm=", "-p", list.join(",")], withHideInherit({ timeout: 2_000, killSignal: "SIGKILL", env: PS_LOOKUP_ENV }), (error, stdout) => {
      if (error && !stdout) return resolve([]);
      resolve(String(stdout).split("\n").map((line) => line.trim().split("/").pop() ?? "").filter(Boolean));
    });
  });
}

