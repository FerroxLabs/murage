// DESIGN-BACKUP-SIMPLE-1026 r4 + A1 + A2 (owner: q1026-backupbuild). The ONE child process of a backup run (S1): it is started by
// server/backup-run.ts at low priority while the server keeps serving. No data-folder lease, no restart, no backup mode.
// Two places, never mixed (S1, A1): LOCAL SCRATCH holds the database copies, the cleaning, the archive and the proof's extraction;
// the DESTINATION only ever receives one file, the finished archive copied as `.murage-backup-<run id>.partial`, then renamed.
// The age calls carry no deadline and no byte cap (A2): the server's watch is the only clock.
import "../shared/win-hide-child-process.mjs";
import { clearAlarmConsent } from "./phones/alarm-consent.ts";
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { type FileHandle, access, link, lstat, open, readdir, realpath, rename, stat, statfs, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip } from "node:zlib";
import { type DatabaseSync, openSqlite, sqliteFilePath } from "./sqlite-open.ts";
import type { BackupStatus } from "./backup-run.ts";
import { BOT_CREATE_JOURNAL_NAME, classifyDataDirEntryForBackup } from "./data-dir-inventory.ts";
import { decryptBackupFile, encryptBackupStream } from "./installation-backup-encryption.ts";
import { RECOVERED_ROWS_NOTICE } from "../shared/backup-skipped.mjs";
import { dropSqliteRecoveryTables, sanitizeStagedEmailRows, sanitizeStagedFolderTrustActivity, sanitizeStagedRestoreMarks } from "./installation-database-snapshot.ts";
import { dropRetiredSearchTables } from "./settle-copy.ts";

export interface BackupChildJob { id: string; dataDir: string; scratch: string; folder: string; ageExecutable: string; recipient: string; keyFile: string; reason: string; keyName: string; startedAt: number; statusFile: string;
  /** S2 key file back: ONLY the proof is run on this NOT PROVEN file of the folder; nothing new is written. */
  prove?: string }
export interface BackupProof { complete?: boolean; bytes: number; mtimeMs: number; edges: string; sha256?: string }
export type BackupChildMessage =
  /** `total` on 'copying': the finished archive's size, so the server can say the amount and the time left (S1b). */
  | { type: "step"; step: string; total?: number }
  | { type: "bytes"; bytes: number }
  | { type: "package-imports" }
  /** S1b floor: bytes the drive has taken (synced) or given back (the proof read), and the time spent waiting on the drive, once a second. */
  | { type: "drive"; synced: number; waitMs: number; moved: number }
  /** S1b: quick_check moves no bytes, so before each one the server is told the database's size and gives it 2 minutes per GB;
   *  bytes 0 when it is over, so the allowance never outlasts its check. */
  | { type: "check"; bytes: number }
  | { type: "partial"; fileId: string }
  /** MAIN-RULING :13902: the run-id name this run holds with its own empty file until the rename fills it (kept in `running`), and
   *  that file's identity as created (MAIN-RULING :14805: the end's cleanup removes only that very file). */
  | { type: "claim"; file: string; fileId: string }
  /** S1.2: the prune this run made before failing for space (logged by the server like the prune after a run). */
  | { type: "prune"; m: BackupPruneMessage }
  /** MAIN-RULING :14721: a file that failed its check after it was named could not be moved off the proven name (logged by the server). */
  | { type: "unmoved"; code: string }
  | { type: "end"; outcome: "proven" | "not-proven" | "failed" | "yielded"; step: string; code?: string; file?: string; bytes?: number; leftOut?: string[]; fingerprint?: BackupProof };

/** S5: a daily file's name ('Murage backup <date> <time> (key K)', NOT PROVEN, the ' (n)' of a second one in the minute, or the
 *  run-id name of a drive without links). Master backups, other keys, old 64-hex files and every other name never match. */
const DAILY = /^Murage backup (\d{4})-(\d\d)-(\d\d) (\d\d-\d\d) \(key ([0-9A-F]{4})\)( NOT PROVEN)?(?: \((\d+)\)| ([0-9a-f]{8}))?\.age$/;
/** S5 + S4: a daily name of this key that stamp() and publish() can write (a real date, 00-23 hours, 00-59 minutes, a second name
 *  from ' (2)' on), parsed; any other name is null (never OURS, never a proven backup on the status line). */
export function ourDailyName(name: string, keyName: string) {
  const m = DAILY.exec(name);
  const day = m ? `${m[1]}-${m[2]}-${m[3]}` : "", date = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  if (!m || m[5] !== keyName || new Date(date).toISOString().slice(0, 10) !== day || +m[4].slice(0, 2) > 23 || +m[4].slice(3) > 59 || (m[7] !== undefined && (+m[7] < 2 || String(+m[7]) !== m[7]))) return null;
  return { day, date, hour: +m[4].slice(0, 2), minute: +m[4].slice(3), notProven: !!m[6], order: `${day} ${m[4]} ${(m[7] ?? "1").padStart(4, "0")} ${name}` };
}
/** Hash the ends of the verified read-back and the same ranges on the drive, counting overlap only once. */
async function edgeHash(file: FileHandle, size: number) {
  const block = 64 * 1024, buf = Buffer.alloc(Math.min(size, 2 * block));
  for (let offset = 0; offset < buf.length;) {
    const pos = offset < block ? offset : size - (buf.length - offset);
    const length = Math.min(offset < block ? block - offset : block, buf.length - offset);
    const { bytesRead } = await file.read(buf, offset, length, pos);
    if (!bytesRead) throw new Error("Short backup read");
    offset += bytesRead;
  }
  return createHash("sha256").update(buf).digest("hex");
}

export async function matchesProof(name: string, proof?: BackupProof, full?: AbortSignal, progress?: () => void) {
  const st = await lstat(name);
  if (!proof || !st.isFile() || !st.size || st.size !== proof.bytes || (!full && st.mtimeMs !== proof.mtimeMs)) return false;
  const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const got = await file.stat();
    if (!got.isFile() || got.dev !== st.dev || got.ino !== st.ino) return false;
    if (full) {
      if (!proof.sha256 || got.nlink !== 1) return false;
      const hash = createHash("sha256");
      for await (const bytes of file.createReadStream({ autoClose: false, signal: full })) { hash.update(bytes); progress?.(); }
      if (hash.digest("hex") !== proof.sha256) return false;
    } else if (await edgeHash(file, st.size) !== proof.edges) return false;
  } finally { await file.close(); }
  // The read was by handle, but unlink will use the name.
  const now = await lstat(name);
  return now.isFile() && now.dev === st.dev && now.ino === st.ino && now.size === st.size && now.mtimeMs === st.mtimeMs && (!full || now.ctimeMs === st.ctimeMs);
}

/** Only matching proofs compete for the seven daily and four weekly places. */
export function backupPruneNames(entries: string[], keyName: string, own?: string, lastProven?: string) {
  const history = entries.flatMap(name => {
    const n = ourDailyName(name, keyName);
    return n && !n.notProven ? [{ name, ...n, week: n.date - ((new Date(n.date).getUTCDay() + 6) % 7) * 86_400_000 }] : [];
  }).sort((a, b) => (a.order < b.order ? 1 : -1));
  const newestOf = (files: typeof history, by: (f: (typeof history)[number]) => string | number, n: number) => {
    const seen = new Set<string | number>(), names = new Set<string>();
    for (const f of files) if (!seen.has(by(f)) && seen.size < n) { seen.add(by(f)); names.add(f.name); }
    return names;
  };
  const daily = newestOf(history, f => f.day, 7);
  const keep = new Set([...daily, ...newestOf(history.filter(f => !daily.has(f.name)), f => f.week, 4), own, lastProven]);
  return { remove: history.filter(f => !keep.has(f.name)), kept: history.filter(f => keep.has(f.name)) };
}

/** `partial` / `claim`: the ended run's own partial and its empty run-id name (`claimId`: the identity it was created with), removed
 *  first by bare name (the server's end record). No `keyName`: those only, nothing pruned (a master's folder, S7b). */
export interface BackupPruneJob { id: string; dataDir: string; folder: string; statusFile: string; keyName?: string; own?: string; partial?: { fileId: string; total?: number }; claim?: string; claimId?: string;
  /** The run's process may still be there (a server that just died): its empty name goes only once that process is gone, within CHILD_GONE_MS. */
  waitPid?: number; pruneFailed?: boolean }
/** A file's identity (device + file id + birth time) as text: bigint, as an NTFS file id does not fit a double. The birth time tells a file from one
 *  made later under a file id that was free again. "" on a drive that records no birth time: such a file is nobody's. */
const fileId = (s: { dev: bigint; ino: bigint; birthtimeNs: bigint }) => s.birthtimeNs > 0n ? `${s.dev}:${s.ino}:${s.birthtimeNs}` : "";
/** Whether two looks saw the same file, by device and file number (1.0.27's rule; a birth time is not needed for it). A drive that gives no file number
 * cannot tell, and that counts as another file. */
const sameFile = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.ino > 0n && a.dev === b.dev && a.ino === b.ino;
export type BackupPruneMessage = { type: "cleared" } | { type: "hold" } | { type: "removed"; day: string } | { type: "done"; removed: number; why?: "refused" | "running" | "listing"; deleted?: string[] } | { type: "kept" };
/** The backup process ends itself within a second of losing its server; one held by a frozen drive may take far longer, and its name is left. */
const CHILD_GONE_MS = 10_000;
async function processGone(pid: number): Promise<boolean> {
  for (const until = Date.now() + CHILD_GONE_MS; ; await new Promise(r => setTimeout(r, 100))) {
    try { process.kill(pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
    if (Date.now() >= until) return false;
  }
}
/** S5: the prune of a daily folder (the server starts it after every run). This process first makes the folder its working folder, which
 *  binds it to that folder itself, and then lists, reads and removes by bare names only: a later rename or swap of the folder's path
 *  (for a link into the data folder) is never followed (Node has no unlinkat; this is the same). An incomplete listing cannot authorize any removal. */
export async function runBackupPrune(job: BackupPruneJob, say: (m: BackupPruneMessage) => void) {
  process.chdir(job.folder);
  const gone = !(job.partial || job.claim) || !job.waitPid || await processGone(job.waitPid);
  if (gone && job.partial?.fileId && /^[0-9a-f]{8}$/.test(job.id)) {
    const name = partialName(job.id);
    try {
      const st = lstatSync(name, { bigint: true });
      // A late retry must also prove the copy stopped short of the archive size.
      if (st.isFile() && st.nlink === 1n && st.ino > 0n && fileId(st) === job.partial.fileId &&
          (job.partial.total === undefined || st.size < job.partial.total)) unlinkSync(name);
      say({ type: "cleared" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") say({ type: "cleared" });
    }
  }
  // ASTRA :14787 + MAIN-RULING :14805: the run-id name is removed only while it is the very empty file the run created (same device and
  // file id and birth), looked at and removed in this one bound folder; any other file at that name (another folder's, a replaced entry, a filled
  // or linked one) is left and said. Never by the name alone: a name the server did not hear of from the run is not looked for, its empty file stays.
  if (job.claim && job.claimId && gone) {
    const st = await lstat(job.claim, { bigint: true }).catch(() => null);
    if (st?.isFile() && st.size === 0n && fileId(st) === job.claimId) await unlink(job.claim).catch(() => say({ type: "kept" }));
    else if (st) say({ type: "kept" });
  }
  if (!job.keyName) return;
  // The folder as bound, judged by the same inside-data rule as the backup's check (a daily folder that is a link into the data folder
  // is refused by the backup, and pruned never).
  const rel = relative(await realpath(job.dataDir), await realpath("."));
  if (!(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))) return say({ type: "done", removed: 0, why: "refused" });
  const failed = () => say({ type: "done", removed: 0, why: "listing" });
  if (job.pruneFailed) return failed();
  const names = await readdir(".").catch(() => null);
  if (!names) return failed();
  const status = (): BackupStatus => JSON.parse(readFileSync(job.statusFile, "utf8"));
  const entries: string[] = [];
  let cur: BackupStatus;
  try {
    cur = status();
    // A reused name can sort behind older copies from the same minute.
    if (!cur.lastProven?.file) return say({ type: "done", removed: 0 });
    for (const name of names) if (await matchesProof(name, cur.pruneProofs?.[name])) entries.push(name);
  } catch { return failed(); }
  const { remove, kept } = backupPruneNames(entries, job.keyName, job.own, cur.lastProven.file);
  // Check this survivor too before each unlink, including a low-space prune.
  if (!kept.some(item => cur.pruneProofs?.[item.name]?.complete)) {
    const last = remove.findIndex(item => cur.pruneProofs?.[item.name]?.complete);
    if (last >= 0) kept.push(...remove.splice(last,1));
  }
  // Older proofs cannot distinguish a complete backup from a partial one.
  const protectLegacy = !kept.some(item => cur.pruneProofs?.[item.name]?.complete);
  if (!kept.length || !remove.length) return say({ type: "done", removed: 0 });
  const hold = process.env.NODE_ENV === "test" && Number(process.env.MURAGE_TEST_BACKUP_PRUNE_HOLD_MS);
  if (hold) { say({ type: "hold" }); await new Promise(r => setTimeout(r, hold)); }
  // Another run may have started while this worker was reading the drive.
  let current: BackupStatus;
  try { current = status(); } catch { return failed(); }
  if ((current.running?.id ?? current.lastRun?.id) !== job.id) return say({ type: "done", removed: 0, why: "running" });
  if (!current.lastProven?.file) return say({ type: "done", removed: 0 });
  const matches = (name: string) => matchesProof(name, current.pruneProofs?.[name]).catch(() => false);
  const deleted: string[] = [];
  for (const { name } of remove) {
    if (protectLegacy && cur.pruneProofs?.[name]?.complete === undefined) continue;
    // A replacement since the listing must neither take a retention place nor be removed.
    for (const survivor of kept) if (!await matches(survivor.name)) return say({ type: "done", removed: deleted.length, deleted, why: "listing" });
    if (!await matches(name)) continue;
    await unlink(name).then(() => { deleted.push(name); say({ type: "removed", day: name.slice(14, 24) }); }, () => { /* tried again after the next run */ });
  }
  say({ type: "done", removed: deleted.length, deleted });
}

/** One partial name per run: a run only ever removes its own (the server's end record, also for a run of a server that died), so a
 *  late cleanup never removes the next run's file, and another install's partial in a shared folder is never touched. */
const partialName = (id: string) => `.murage-backup-${id}.partial`;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");
/** S1.3 H1: the search index is rebuilt from messages.db after restore (data-dir-inventory.ts:191); a backup never reads it. */
const LEFT_OUT_BY_NAME = new Set(["memory-index.db"]);
const SKIP_SUFFIX = /-(wal|shm|journal)$/;
const SYNC_EVERY = 64 * 1024 * 1024;
const INCLUDED = new Set(["record", "owner-file", "owner-folder", "database", "retained"]);

const send = (m: BackupChildMessage) => { try { process.send?.(m); } catch { /* the server is gone: the disconnect handler ends us */ } };
let step = "check";
let quitting = false;
function checkQuit() { if (quitting) throw new StepError("SERVER_CLOSED"); }
const at = (s: string, total?: number) => { if (s !== "naming") checkQuit(); step = s; send({ type: "step", step: s, ...(total ? { total } : {}) }); };
class StepError extends Error { readonly code: string; constructor(code: string) { super(code); this.code = code; } }

function isDatabase(file: string): boolean {
  let fd: number | undefined;
  try { fd = openSync(file, "r"); const b = Buffer.alloc(16); return readSync(fd, b, 0, 16, 0) === 16 && b.equals(SQLITE_HEADER); } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}

/** A `-wal`/`-shm`/`-journal` FILE beside a real database is that database's log (its VACUUM INTO copy already holds it); any other
 *  name with those endings (an owner's `daily-journal` folder, a `plan-wal` note) is the owner's and goes into the backup. */
function isSidecar(dir: string, name: string): boolean {
  const m = SKIP_SUFFIX.exec(name); if (!m) return false;
  try { return lstatSync(join(dir, name)).isFile() && lstatSync(join(dir, name.slice(0, m.index))).isFile() && isDatabase(join(dir, name.slice(0, m.index))); } catch { return false; }
}

// A complete import can fit between the listing and the roster read, leaving no journal at either end.
function packageImports(): Promise<number> {
  return new Promise(resolve => {
    const receive = (value: unknown) => {
      if (typeof value !== "number") return;
      process.off("message", receive);
      resolve(value);
    };
    process.on("message", receive);
    send({ type: "package-imports" });
  });
}
const packagePending = (dataDir: string) => readdirSync(dataDir).includes(".package-import-transaction");

interface Item { name: string; path: string; kind: "file" | "db" | "link" | "dir"; link?: string }
/** S1.3: the top level through the ONE list; an unrecognised name is left out and listed, never a refusal.
 *  S1b: the walk is a stream like the proof: every entry looked at is counted and sent, so a long walk is seen working; a link's
 *  target is read here too, so nothing after the walk reads the data folder entry by entry without being seen. */
function listData(dataDir: string): { items: Item[]; leftOut: string[] } | null {
  const items: Item[] = [], leftOut: string[] = [], slow = slowSeam().list;
  let looked = 0;
  const tick = () => { blockFor(slow); send({ type: "bytes", bytes: ++looked }); };
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dataDir, rel)).sort()) {
      tick();
      const r = rel ? `${rel}/${name}` : name, p = join(dataDir, r);
      if (isSidecar(join(dataDir, rel), name)) continue;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) { items.push({ name: r, path: p, kind: "link", link: readLink(p) }); continue; }
      if (st.isDirectory()) { items.push({ name: r, path: p, kind: "dir" }); walk(r); continue; }
      if (st.isFile()) items.push({ name: r, path: p, kind: isDatabase(p) ? "db" : "file" });
    }
  };
  for (const name of readdirSync(dataDir).sort()) {
    tick();
    if (isSidecar(dataDir, name)) continue;
    if (BOT_CREATE_JOURNAL_NAME.test(name)) throw new StepError("BACKUP_UNCLASSIFIED_COMPONENT");
    const entry = classifyDataDirEntryForBackup(name);
    if (entry.backup === "refused" && name === ".package-import-transaction") return null;
    if (LEFT_OUT_BY_NAME.has(name) || !INCLUDED.has(entry.backup)) { if (entry.skip === "unrecognised") leftOut.push(name); continue; }
    const p = join(dataDir, name), st = lstatSync(p), db = st.isFile() && isDatabase(p);
    // GitHub #50: a name the list calls a database is copied only as a database. When it cannot be read as one now (a failed header read,
    // an ordinary file there), the run fails and the next one tries again: a plain copy lacks its log and skips the cleaning.
    if (entry.backup === "database" && !db) throw new StepError(`DATABASE_UNREADABLE:${name}`);
    if (st.isSymbolicLink()) items.push({ name, path: p, kind: "link", link: readLink(p) });
    else if (st.isDirectory()) { items.push({ name, path: p, kind: "dir" }); walk(name); }
    else if (st.isFile()) items.push({ name, path: p, kind: db ? "db" : "file" });
  }
  return { items, leftOut };
}

// ---- tar (ustar + pax path/size records), written and read here only; every entry STREAMS (a 5.4 GB database never sits in memory) ----
const OCTAL_MAX = 8 ** 11 - 1;
function tarHeader(name: string, size: number, type: "0" | "2" | "5" | "x", link = ""): Buffer {
  const h = Buffer.alloc(512);
  const put = (s: string, off: number, len: number) => { Buffer.from(s, "utf8").copy(h, off, 0, len); };
  const oct = (n: number, off: number, len: number) => put(n.toString(8).padStart(len - 1, "0") + "\0", off, len);
  put(Buffer.byteLength(name) > 100 ? createHash("sha256").update(name).digest("hex").slice(0, 64) : name, 0, 100);
  oct(type === "5" ? 0o700 : 0o600, 100, 8); oct(0, 108, 8); oct(0, 116, 8); oct(Math.min(size, OCTAL_MAX), 124, 12); oct(0, 136, 12);
  h.fill(0x20, 148, 156); put(type, 156, 1); put(Buffer.byteLength(link) > 100 ? "" : link, 157, 100); put("ustar\0", 257, 6); put("00", 263, 2);
  let sum = 0; for (const b of h) sum += b; put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}
const pad = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);
/** pax records for what ustar cannot hold: a name or link over 100 bytes, a size of 8 GiB or more. */
function paxFor(name: string, size: number, link?: string): Buffer[] {
  const recs: string[] = [];
  const rec = (k: string, v: string) => { const body = (n: number) => `${n} ${k}=${v}\n`; let len = Buffer.byteLength(body(0)); while (Buffer.byteLength(body(len)) !== len) len = Buffer.byteLength(body(len)); recs.push(body(len)); };
  if (Buffer.byteLength(name) > 100) rec("path", name);
  if (link !== undefined && Buffer.byteLength(link) > 100) rec("linkpath", link);
  if (size > OCTAL_MAX) rec("size", String(size));
  if (!recs.length) return [];
  const body = Buffer.from(recs.join(""));
  return [tarHeader("pax", body.length, "x"), body, pad(body.length)];
}
interface ManifestEntry { name: string; kind: "file" | "db" | "link" | "dir"; size: number; sha256: string; note?: string }
const PIECE = 1024 * 1024;

const sourceStamp = (s: import("node:fs").BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
async function* tarStream(sources: Map<string, string>, entries: Array<{ name: string; kind: ManifestEntry["kind"]; source?: string; link?: string; data?: Buffer }>, manifest: ManifestEntry[], onDone: (e: { kind: string; source?: string }) => void): AsyncGenerator<Buffer> {
  for (const e of entries) {
    if (e.kind === "dir") { yield* paxFor(e.name, 0); yield tarHeader(e.name, 0, "5"); manifest.push({ name: e.name, kind: "dir", size: 0, sha256: "" }); continue; }
    if (e.kind === "link") { yield* paxFor(e.name, 0, e.link ?? ""); yield tarHeader(e.name, 0, "2", e.link ?? ""); manifest.push({ name: e.name, kind: "link", size: 0, sha256: createHash("sha256").update(e.link ?? "").digest("hex") }); continue; }
    if (e.data) {
      yield* paxFor(e.name, e.data.length); yield tarHeader(e.name, e.data.length, "0"); yield e.data; yield pad(e.data.length);
      manifest.push({ name: e.name, kind: e.kind, size: e.data.length, sha256: createHash("sha256").update(e.data).digest("hex") });
      continue;
    }
    const fd = openSync(e.source!, "r");
    try {
      if (e.name === "bots.json" || e.name === "groups.json") {
        // A create can start after listing, and rollback can replace this open roster before clearing its journal.
        const pending = readdirSync(dirname(e.source!)).some(name => BOT_CREATE_JOURNAL_NAME.test(name));
        if (pending || !sameFile(fstatSync(fd, { bigint: true }), lstatSync(e.source!, { bigint: true }))) throw new StepError("BACKUP_UNCLASSIFIED_COMPONENT");
      }
      const opened = fstatSync(fd, { bigint: true });
      if (e.kind === "file" && sources.get(e.source!) !== sourceStamp(opened)) throw new StepError("SOURCE_CHANGED");
      const size = Number(opened.size), hash = createHash("sha256");
      yield* paxFor(e.name, size); yield tarHeader(e.name, size, "0");
      let done = 0;
      while (done < size) {
        checkQuit();
        const buf = Buffer.alloc(Math.min(PIECE, size - done));
        const n = readSync(fd, buf, 0, buf.length, done);
        if (n === 0) throw new StepError("SOURCE_CHANGED");
        const piece = buf.subarray(0, n);
        hash.update(piece); done += piece.length; yield piece;
      }
      if (sourceStamp(fstatSync(fd, { bigint: true })) !== sourceStamp(opened)) throw new StepError("SOURCE_CHANGED");
      yield pad(size);
      manifest.push({ name: e.name, kind: e.kind, size, sha256: hash.digest("hex") });
    } finally { closeSync(fd); }
    onDone(e);
  }
  const m = Buffer.from(JSON.stringify({ format: 2, count: manifest.length, entries: manifest }) + "\n");
  yield tarHeader("manifest.json", m.length, "0"); yield m; yield pad(m.length); yield Buffer.alloc(1024);
}

/** Reads exact byte counts from a stream without holding more than one chunk. */
class StreamReader {
  private it: AsyncIterator<Buffer>; private left: Buffer = Buffer.alloc(0); total = 0; private slow = slowSeam().proof;
  constructor(src: AsyncIterable<Buffer>) { this.it = src[Symbol.asyncIterator](); }
  private async more(): Promise<boolean> {
    checkQuit();
    const r = await this.it.next(); if (r.done) return false;
    if (this.slow) await new Promise(res => setTimeout(res, this.slow * r.value.length / 1048576));
    this.left = this.left.length ? Buffer.concat([this.left, r.value]) : r.value; this.total += r.value.length; send({ type: "bytes", bytes: this.total }); return true;
  }
  async exact(n: number): Promise<Buffer | null> { while (this.left.length < n) if (!(await this.more())) return null; const out = this.left.subarray(0, n); this.left = this.left.subarray(n); return out; }
  async each(n: number, fn: (b: Buffer) => void): Promise<boolean> {
    while (n > 0) { if (!this.left.length && !(await this.more())) return false; const take = Math.min(n, this.left.length); fn(this.left.subarray(0, take)); this.left = this.left.subarray(take); n -= take; }
    return true;
  }
}

/** S2.2/2.3: stream the decrypted tar; every entry hashed against the manifest, count equal, every database written to LOCAL SCRATCH and
 *  opened read-only with quick_check. Nothing but one database at a time is ever written; nothing is held whole in memory. */
async function proveTar(tarGz: string, proofDir: string): Promise<string | null> {
  const gun = createGunzip(); const feeding = pipeline(createReadStream(tarGz), gun); void feeding.catch(() => {});
  const r = new StreamReader(gun as AsyncIterable<Buffer>);
  const seen: Array<{ name: string; kind: ManifestEntry["kind"]; sha256: string; size: number }> = []; let manifest: { count: number; entries: ManifestEntry[] } | null = null;
  let pax: Record<string, string> = {};
  for (;;) {
    const h = await r.exact(512); if (!h) return "the backup ends too early";
    if (h.every(b => b === 0)) break;
    const str = (o: number, l: number) => h.subarray(o, o + l).toString("utf8").replace(/\0.*$/s, "");
    const type = str(156, 1), size = pax.size ? Number(pax.size) : parseInt(str(124, 12).trim() || "0", 8);
    const name = pax.path ?? str(0, 100), link = pax.linkpath ?? str(157, 100); pax = {};
    const padding = (512 - (size % 512)) % 512;
    if (type === "x" || name === "manifest.json") {
      const data = await r.exact(size); if (!data || !(await r.exact(padding))) return "the backup ends too early";
      if (type === "x") { for (const m of data.toString("utf8").matchAll(/\d+ ([a-z]+)=([^\n]*)\n/g)) pax[m[1]] = m[2]; continue; }
      manifest = JSON.parse(data.toString("utf8")); continue;
    }
    if (type === "5") { seen.push({ name, kind: "dir", sha256: "", size: 0 }); continue; }
    if (type === "2") { seen.push({ name, kind: "link", sha256: createHash("sha256").update(link).digest("hex"), size: 0 }); continue; }
    const hash = createHash("sha256"); let head = Buffer.alloc(0), decided = false, fd: number | null = null; const p = join(proofDir, `${seen.length}.db`);
    const put = (b: Buffer) => { let w = 0; while (w < b.length) w += writeSync(fd!, b, w, b.length - w); };
    try {
      // The header is judged on the entry's first 16 bytes however the stream splits them, so no database skips quick_check.
      const ok = await r.each(size, b => {
        hash.update(b);
        if (!decided) {
          head = Buffer.concat([head, b]); if (head.length < 16) return;
          decided = true; if (head.subarray(0, 16).equals(SQLITE_HEADER)) { fd = openSync(p, "wx", 0o600); put(head); }
          return;
        }
        if (fd !== null) put(b);
      });
      if (!ok || !(await r.exact(padding))) return "the backup ends too early";
    } finally { if (fd !== null) closeSync(fd); }
    seen.push({ name, kind: fd !== null ? "db" : "file", sha256: hash.digest("hex"), size });
    if (fd !== null) {
      let db: DatabaseSync | undefined;
      try {
        db = openSqlite(p, { readOnly: true });
        send({ type: "check", bytes: size }); await hold("quick_check");
        const ok = (db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined); const tables = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get() as { n: number };
        if (Object.values(ok ?? {})[0] !== "ok" || !tables.n) return `database ${name} does not open`;
      } catch { return `database ${name} does not open`; } finally {
        // The check is over before the close and the removal, so the allowance never covers them (a stall there is stuck at 5 min).
        send({ type: "check", bytes: 0 }); await hold("checked"); db?.close(); rmSync(p, { force: true });
      }
    }
  }
  if (!manifest) return "the backup has no list of its contents";
  if (manifest.count !== seen.length || manifest.entries.length !== seen.length) return "the backup is missing entries";
  for (let i = 0; i < seen.length; i++) {
    const want = manifest.entries[i], got = seen[i];
    if (want.name !== got.name || want.sha256 !== got.sha256 || want.size !== got.size) return `the entry ${got.name} does not match`;
    // A file an earlier version left not proven can hold a plain copy of a known database: never proven.
    if (want.kind !== "db" && classifyDataDirEntryForBackup(got.name).backup === "database") return `the entry ${got.name} was not copied as a database`;
    // Every entry the list calls a database was opened with quick_check above (a file that starts like a database is checked too).
    if (want.kind !== got.kind && !(want.kind === "file" && got.kind === "db")) return `the entry ${got.name} is not the kind its list says`;
  }
  return null;
}

/** S1.2: the bytes this process may still write on the disk that holds `dir`. Test-only (NODE_ENV=test + MURAGE_TEST_BACKUP_DISK):
 *  "drive:<bytes>" makes the backup folder a disk of that size holding the folder's top-level files; "local:<bytes>" caps this computer's. */
async function freeBytes(dir: string, disk: "drive" | "local") {
  const st = await statfs(dir), real = Number(st.bavail) * Number(st.bsize);
  const m = process.env.NODE_ENV === "test" ? /^(drive|local):(\d+)$/.exec(process.env.MURAGE_TEST_BACKUP_DISK ?? "") : null;
  if (!m || m[1] !== disk) return real;
  let used = 0;
  if (disk === "drive") for (const n of await readdir(dir)) { const e = await lstat(join(dir, n)).catch(() => null); if (e?.isFile()) used += e.size; }
  return Math.max(0, Math.min(real, Number(m[2]) - used));
}

/** Test-only hold (NODE_ENV=test + MURAGE_TEST_BACKUP_HOLD_STEP, a comma list): the child waits at those steps so a witness can stop or kill it there. */
async function hold(s: string) {
  if (process.env.NODE_ENV !== "test" || !(process.env.MURAGE_TEST_BACKUP_HOLD_STEP ?? "").split(",").includes(s)) return;
  // "sync" blocks the event loop the way VACUUM INTO or a write to a stalled drive does: no disconnect can be seen while it lasts.
  const ms = Number(process.env.MURAGE_TEST_BACKUP_HOLD_MS) || 120_000;
  if (process.env.MURAGE_TEST_BACKUP_HOLD_SYNC === "1") {
    // Flush queued step reports before the simulated stall blocks the IPC writer.
    if (process.send) await new Promise<void>(resolve => process.send!({ type: "test-hold" }, () => resolve()));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } else await new Promise(r => setTimeout(r, ms));
}

function stamp(t: number): string {
  const d = new Date(t), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}`;
}
/** An empty file has nothing to lose, one with contents at the name this run took is not this run's: it stays, and the run says it failed. Not the whole answer
 * (BACKUPEMPTYNAME stays open): a drive without hard links has no rename that fails on a name that exists, so a file put there after this look is still replaced. */
async function stillEmpty(to: string) {
  const st = await onDrive(() => lstat(to)).catch(() => null);
  if (!st?.isFile() || st.size !== 0) throw new StepError("NAME_TAKEN");
}
/** A3-H2: the finished file is published without ever replacing one: link() fails on a name that exists (another install sharing the
 *  folder took it in the same minute), so the next free name is taken. MAIN-RULING :13902: on any other link failure (a drive without
 *  hard links such as exFAT/FAT, a policy that denies links, an I/O error) the file is published under a name only this run uses, the
 *  run id appended, so the rename can never replace another install's file; the shown name changes only there. */
async function publish(folder: string, partial: string, base: string, id: string): Promise<string> {
  for (let i = 1; ; i++) {
    const n = `${base}${i === 1 ? "" : ` (${i})`}.age`, to = join(folder, n);
    if (await onDrive(() => access(to).then(() => true, () => false))) continue;
    try { await onDrive(() => link(partial, to)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      // The run-id name is taken with an exclusive create, so a file there (only possible if another run had the same id) is never
      // replaced, also one that appears just before the rename: the run fails. The rename then replaces only this run's own empty file.
      const own = `${base} ${id}.age`, to = join(folder, own);
      const held = await onDrive(() => open(to, "wx", 0o600)).catch((e: NodeJS.ErrnoException) => { throw e.code === "EEXIST" ? new StepError("NAME_TAKEN") : e; });
      await hold("naming");
      send({ type: "claim", file: own, fileId: fileId(await onDrive(() => held.stat({ bigint: true }))) });
      await onDrive(() => held.close()); await hold("claimed");
      await stillEmpty(to);
      await onDrive(() => rename(partial, to)); await hold("published"); return own;
    }
    await onDrive(() => unlink(partial)); return n;
  }
}

/** MAIN-RULING :14721 + ASTRA :14726: the move off the proven name deletes nothing. In the folder bound once (chdir, as the prune), the
 *  entry is renamed onto this run's own empty file (exclusive create, run-id name, so no other file is ever replaced); a folder path
 *  redirected meanwhile cannot send the move into another folder, and no file is unlinked by its path. The folder bound must be the one
 *  this run checked (same dev + inode as at the check step, ASTRA precheck on 854294e460); any other folder is left untouched. */
async function moveOff(folder: string, name: string, own: string, checked: { dev: number; ino: number }) {
  const back = process.cwd();
  await onDrive(async () => process.chdir(folder));
  try {
    const here = await onDrive(() => stat("."));
    if (here.dev !== checked.dev || here.ino !== checked.ino) throw new StepError("FOLDER_MOVED");
    const held = await onDrive(() => open(own, "wx", 0o600)).catch((e: NodeJS.ErrnoException) => { throw e.code === "EEXIST" ? new StepError("NAME_TAKEN") : e; });
    send({ type: "claim", file: own, fileId: fileId(await onDrive(() => held.stat({ bigint: true }))) });
    await onDrive(() => held.close()); await hold("moving");
    await stillEmpty(own);
    await onDrive(() => rename(name, own));
  } finally { process.chdir(back); }
}

/** Test-only slow places (NODE_ENV=test + MURAGE_TEST_BACKUP_SLOW): "drive:<ms>" the drive takes <ms> per MiB (the write waits);
 *  "busy:<ms>" this computer is busy for <ms> per MiB outside the write; "stall:<ms>" the local read blocks this process once;
 *  "scratch:<ms>" the messages.db copy goes on for <ms> more, synchronously, writing to local scratch as a big VACUUM INTO does;
 *  "proof:<ms>" the proof's decrypted stream takes <ms> per MiB (a big backup's proof, at any size);
 *  "list:<ms>" each entry of the data folder's walk takes <ms>, synchronously (a big tree on a slow disk);
 *  "link:<ms>" reading each link's target takes <ms>, synchronously (many links on a slow disk). */
function slowSeam(): { drive: number; busy: number; stall: number; scratch: number; proof: number; list: number; link: number } {
  const m = process.env.NODE_ENV === "test" ? /^(drive|busy|stall|scratch|proof|list|link):(\d+)$/.exec(process.env.MURAGE_TEST_BACKUP_SLOW ?? "") : null;
  return { drive: 0, busy: 0, stall: 0, scratch: 0, proof: 0, list: 0, link: 0, ...(m ? { [m[1]]: Number(m[2]) } : {}) };
}
const blockFor = (ms: number) => { if (ms) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const readLink = (p: string) => { blockFor(slowSeam().link); return readlinkSync(p); };
function longCopySeam(dir: string) {
  const ms = slowSeam().scratch; if (!ms) return;
  const file = join(dir, "seam-long-copy"), fd = openSync(file, "w"), piece = Buffer.alloc(256 * 1024);
  try { for (const end = Date.now() + ms; Date.now() < end;) { writeSync(fd, piece); blockFor(100); } } finally { closeSync(fd); rmSync(file, { force: true }); }
}

/** S1b: EVERY touch of the destination (check, copy, sync, rename) goes through onDrive, async, so a frozen drive never blocks this
 *  process and the time waited is reported to the server every second from the start of the run; the server judges the floor on it. */
let driveWaitMs = 0, driveSince = 0, driveSynced = 0;
/** S1b: the child's own byte counter (bytes written to or read back from the drive, synced or not): progress seen from outside. */
let moved = 0;
async function onDrive<T>(work: () => Promise<T>): Promise<T> {
  driveSince = Date.now();
  try { const slow = slowSeam().drive; if (slow) await new Promise(r => setTimeout(r, slow)); return await work(); }
  finally { driveWaitMs += Date.now() - driveSince; driveSince = 0; }
}
const reportDrive = () => send({ type: "drive", synced: driveSynced, waitMs: driveWaitMs + (driveSince ? Date.now() - driveSince : 0), moved });

/** S1.6 + A1: plain copy of the finished archive to the drive, synced every 64 MiB so "bytes written" are bytes the drive took.
 *  S1b: only time spent inside a write or sync to the drive is waiting for it. The I/O is async, so the report below goes out every
 *  second even while a write to a frozen drive never returns; a silent process is never counted as waiting on the drive. */
async function copyToDrive(from: string, to: string): Promise<number> {
  const slow = slowSeam();
  const src = await open(from, "r"), dst = await onDrive(() => open(to, "wx", 0o600)); const buf = Buffer.alloc(1024 * 1024);
  let total = 0, sinceSync = 0;
  try {
    const created = await onDrive(() => dst.stat({ bigint: true }));
    send({ type: "partial", fileId: fileId(created) });
    blockFor(slow.stall);
    for (;;) {
      checkQuit();
      blockFor(slow.busy);
      const { bytesRead: n } = await src.read(buf, 0, buf.length, null); if (n === 0) break;
      await onDrive(async () => {
        let w = 0; while (w < n) w += (await dst.write(buf, w, n - w)).bytesWritten;
        total += n; sinceSync += n; moved += n;
        if (sinceSync >= SYNC_EVERY) { await dst.sync(); sinceSync = 0; driveSynced = total; }
      });
    }
    await onDrive(() => dst.sync()); driveSynced = total; reportDrive();
  } finally { await src.close(); await onDrive(() => dst.close()); }
  return total;
}

/** S2 + S1b: the proof reads the file back FROM THE DRIVE through the same metered, async boundary (the bytes count as moved), into
 *  local scratch, where it is decrypted. A drive that freezes after the copy is judged by the floor like any other drive step. */
async function readBackFromDrive(from: string, to: string | null): Promise<{ sha: string; dev: number; ino: number; size: number; mtimeMs: number }> {
  const src = await onDrive(() => open(from, "r")), dst = to === null ? null : await open(to, "wx", 0o600); const buf = Buffer.alloc(1024 * 1024);
  const hash = createHash("sha256");
  try {
    const { dev, ino, size, mtimeMs } = await onDrive(() => src.stat());
    for (;;) {
      // A reproof must still authenticate the published name before reporting success.
      if (to !== null) checkQuit();
      const n = await onDrive(async () => (await src.read(buf, 0, buf.length, null)).bytesRead); if (n === 0) break;
      hash.update(buf.subarray(0, n));
      let w = 0; while (dst && w < n) w += (await dst.write(buf, w, n - w)).bytesWritten;
      driveSynced += n; moved += n;
    }
    return { sha: hash.digest("hex"), dev, ino, size, mtimeMs };
  } finally { await dst?.close(); await onDrive(() => src.close()); }
}

/** S2: the file on the drive is read back and opened with the key file: null = PROVEN, else the reason (key-missing when the key file
 *  is not at its path). */
async function proveFile(job: BackupChildJob, file: string, keep?: string, read?: { sha?: string; fingerprint?: BackupProof }): Promise<string | null> {
  const { scratch } = job;
  let identity: string | null = null;
  try { identity = readFileSync(job.keyFile, "utf8"); } catch { identity = null; }
  if (identity === null) return "key-missing";
  // `keep`: the read-back (the very bytes proven) stays there when the proof passes.
  const back = keep ?? join(scratch, "read-back.age"), plain = join(scratch, "proof.tar.gz"), proofDir = join(scratch, "proof"); mkdirSync(proofDir, { recursive: true });
  let proven = false;
  try {
    const { sha, size, mtimeMs } = await readBackFromDrive(file, back);
    if (read) {
      read.sha = sha;
      const copy = await open(back, "r");
      try { read.fingerprint = { bytes: size, mtimeMs, sha256: sha, edges: await edgeHash(copy, size) }; }
      finally { await copy.close(); }
    }
    try {
      await decryptBackupFile(job.ageExecutable, identity, back, plain, { maxBytes: Number.MAX_SAFE_INTEGER, timeoutMs: null }); if (!keep) rmSync(back, { force: true });
      const why = await proveTar(plain, proofDir); proven = why === null; return why;
    } catch (error) { if (error instanceof StepError) throw error; return "the backup does not open with your key"; }
  } finally { if (!(keep && proven)) rmSync(back, { force: true }); rmSync(plain, { force: true }); rmSync(proofDir, { recursive: true, force: true }); }
}

/** S2 key file back: ONLY the proof is run on the day's NOT PROVEN file (this key's, told by its name); no new backup is made. Proven,
 *  the very bytes the proof read go back to the drive as this run's partial and take the proven name the way a new file does, so a file
 *  put at the old name after the proof can never take it (Astra on c3f9576fa1). The original NOT PROVEN name has no proof and stays. That copy is proved again from the drive before it is named (MAIN-RULING
 *  :14658). Local scratch: the kept read-back + the proof's opened copy (3 x the file). */
async function proveAgain(job: BackupChildJob, prove: string, checked: { dev: number; ino: number }): Promise<BackupChildMessage> {
  const m = DAILY.exec(prove);
  if (!m || !m[6] || m[5] !== job.keyName) throw new StepError("PROVE_NAME");
  const file = join(job.folder, prove);
  at("space");
  const before = await onDrive(() => lstat(file));
  if (!before.isFile()) throw new StepError("PROVE_NAME");
  const needLocal = 3 * before.size, haveLocal = await freeBytes(job.scratch, "local");
  if (haveLocal < needLocal) throw new StepError(`NO_SPACE_LOCAL:${needLocal}:${haveLocal}`);
  at("proof");
  const proved = join(job.scratch, "proved.age");
  const notProven = await proveFile(job, file, proved);
  if (notProven) return { type: "end", outcome: "not-proven", step: "proof", code: notProven, file: prove, bytes: before.size };
  await hold("proved");
  at("copying", before.size);
  const partial = join(job.folder, partialName(job.id));
  const bytes = await copyToDrive(proved, partial);
  rmSync(proved, { force: true });
  await hold("copied");
  // MAIN-RULING :14658: the copy just written is read back from the drive and proved like a new run's partial before it takes the
  // proven name; failed, the day's file stays NOT PROVEN (the server removes this partial) and the next try makes a fresh backup under
  // the normal rule.
  at("proof");
  const read: { sha?: string; fingerprint?: BackupProof } = {};
  const copyNotProven = await proveFile(job, partial, undefined, read);
  if (copyNotProven) return { type: "end", outcome: "not-proven", step: "proof", code: copyNotProven, file: prove, bytes: before.size };
  at("naming");
  await hold("naming");
  const base = `Murage backup ${m[1]}-${m[2]}-${m[3]} ${m[4]} (key ${m[5]})`, name = await publish(job.folder, partial, base, job.id);
  // The proven name must hold the very bytes the proof just read (MAIN-RULING :14658): it is read back from the drive once more and
  // compared, and it must still be the file that was read (nothing is renamed in between, so its id holds also on FAT). Other bytes
  // there (a file put at the partial's name after the proof, changed in place, or put at the name during the read) are never reported
  // proven: they are moved to a free NOT PROVEN name (never replacing a file), the run fails and the day's file is proved again after
  // the hour.
  // MAIN-RULING :14721: the move runs in a finally, so a read-back or lstat that throws (a drive read error) moves the file off the
  // proven name too; a move that fails is logged by the server. A drive that fails both the read and the move is the bound.
  const named = join(job.folder, name);
  let same = false;
  try {
    await hold("reading");
    const got = await readBackFromDrive(named, null);
    await hold("named");
    const now = await onDrive(() => lstat(named));
    same = got.sha === read.sha && now.dev === got.dev && now.ino === got.ino;
  } finally {
    if (!same) await moveOff(job.folder, name, `${base} NOT PROVEN ${job.id}.age`, checked).catch((e: NodeJS.ErrnoException) => send({ type: "unmoved", code: e instanceof StepError ? e.code : String(e?.code ?? "UNKNOWN") }));
  }
  if (!same) throw new StepError("PROVE_NAME");
  return { type: "end", outcome: "proven", step: "naming", file: name, bytes, fingerprint: read.fingerprint };
}

export async function runBackupChild(job: BackupChildJob): Promise<BackupChildMessage> {
  const { dataDir, scratch, folder } = job;
  const partial = join(folder, partialName(job.id));
  at("check");
  const checked = await onDrive(() => stat(folder));
  if (!checked.isDirectory()) throw new StepError("FOLDER_NOT_A_FOLDER");
  // A folder that is a link into the data folder is inside it. Resolved here, metered, never by the server (a frozen drive would
  // block the server's only thread there); the server refuses only what the path text already shows.
  const rel = relative(await realpath(dataDir), await onDrive(() => realpath(folder)));
  if (!(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))) throw new StepError("FOLDER_INSIDE_DATA");
  mkdirSync(scratch, { recursive: true });
  if (job.prove) return proveAgain(job, job.prove, checked);
  at("listing");
  const busy = { type: "end", outcome: "yielded", step: "package-import", code: "PACKAGE_IMPORT" } as const;
  let imports = 0, listing = listData(dataDir);
  if (!listing) {
    at("package-import");
    const deadline = performance.now() + 5 * 60_000;
    while (!listing) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return busy;
      await new Promise(r => setTimeout(r, Math.min(1000, remaining)));
      if (packagePending(dataDir)) continue;
      imports = await packageImports();
      at("listing");
      listing = listData(dataDir);
    }
  }
  const { items, leftOut } = listing;
  await hold("listing");
  // S1.2 + A1.2: space on BOTH disks before anything is copied. The drive needs the bytes of everything included (an upper bound: the
  // archive is compressed). Local scratch needs 2 x the largest database + the other databases + 2 x the included bytes: the archive
  // built there, then the proof's read-back and opened copy (MAIN-RULING :14538, the same upper bound). Short on the drive: the daily folder is pruned first (S5, the same prune as after a run), then the run fails with
  // both numbers. A master's folder is never pruned (S7b).
  at("space");
  // All plain files must stay at the same revision across the database snapshots and the archive.
  const sources = new Map<string, string>();
  const size = (i: Item) => {
    if (i.kind === "db") return lstatSync(i.path).size;
    if (i.kind !== "file") return 0;
    const before = lstatSync(i.path, { bigint: true });
    sources.set(i.path, sourceStamp(before));
    return Number(before.size);
  };
  const needDrive = items.reduce((a, i) => a + size(i), 0), dbSizes = items.filter(i => i.kind === "db").map(size);
  const needLocal = dbSizes.reduce((a, b) => a + b, 0) + Math.max(0, ...dbSizes) + 2 * needDrive;
  const haveLocal = await freeBytes(scratch, "local");
  if (haveLocal < needLocal) throw new StepError(`NO_SPACE_LOCAL:${needLocal}:${haveLocal}`);
  let haveDrive = await onDrive(() => freeBytes(folder, "drive"));
  if (haveDrive < needDrive && job.reason !== "master") {
    const back = process.cwd();
    const pruneJob: BackupPruneJob = { id: job.id, dataDir: resolve(dataDir), folder: resolve(folder), statusFile: job.statusFile, keyName: job.keyName };
    try { await onDrive(() => runBackupPrune(pruneJob, m => send({ type: "prune", m }))).catch(() => { /* judged by the numbers below */ }); }
    finally { process.chdir(back); }
    haveDrive = await onDrive(() => freeBytes(folder, "drive"));
  }
  if (haveDrive < needDrive) throw new StepError(`NO_SPACE_DRIVE:${needDrive}:${haveDrive}`);
  at("snapshot");
  // messages.db first: the server's log watch (S1a) is armed for exactly this step.
  const dbs = items.filter(i => i.kind === "db").sort((a, b) => (a.name === "messages.db" ? -1 : b.name === "messages.db" ? 1 : a.name.localeCompare(b.name)));
  const copies = new Map<string, string>();
  for (const [n, item] of dbs.entries()) {
    const out = join(scratch, `db-${n}.sqlite`);
    const db = openSqlite(item.path, { readOnly: true });
    try {
      // H264: the copy is built page by page, and a page that splits keeps the old image of its rows in the gap unless the connection
      // that runs the statement zeroes what it frees (SQLite's default is off). Set here, read back here; without it, no copy.
      db.exec("PRAGMA secure_delete=ON");
      if (Number(Object.values(db.prepare("PRAGMA secure_delete").get() ?? {})[0]) !== 1) throw new Error("secure_delete is not on for the copy");
      db.prepare("VACUUM INTO ?").run(sqliteFilePath(out));
    } catch { throw new StepError(`DATABASE_UNREADABLE:${item.name}`); } finally { db.close(); }
    copies.set(item.name, out);
    if (item.name === "messages.db") longCopySeam(scratch);
    if (item.name === "messages.db") { at("snapshot-rest"); await hold("snapshot"); }
  }
  at("cleaning");
  const messages = copies.get("messages.db");
  if (messages) {
    const db = openSqlite(messages);
    try {
      // H264, as above: the rows deleted here and the rewrite's own split pages leave no image in the staged copy
      db.exec("PRAGMA secure_delete=ON");
      if (Number(Object.values(db.prepare("PRAGMA secure_delete").get() ?? {})[0]) !== 1) throw new Error("secure_delete is not on for the rewrite");
      // an earlier build's search index that is still being emptied fails the proof's quick_check; no copy keeps it (settle-copy.ts)
      dropRetiredSearchTables(db);
      if (dropSqliteRecoveryTables(db, { anyName: true }).length) leftOut.push(RECOVERED_ROWS_NOTICE);
      sanitizeStagedEmailRows(db); sanitizeStagedRestoreMarks(db); sanitizeStagedFolderTrustActivity(db); clearAlarmConsent(db); db.exec("VACUUM");
    }
    catch { throw new StepError("CLEANING_FAILED"); } finally { db.close(); }
  }
  at("archive");
  const archive = join(scratch, "archive.age");
  const manifest: ManifestEntry[] = [];
  const head = Buffer.from(JSON.stringify({ format: 2, startedAt: new Date(job.startedAt).toISOString(), key: job.keyName, reason: job.reason, leftOut }) + "\n");
  const entries = [
    { name: "MURAGE-BACKUP-2.json", kind: "file" as const, data: head },
    ...items.filter(i => i.kind === "db" && copies.has(i.name)).map(i => ({ name: i.name, kind: "db" as const, source: copies.get(i.name)! })),
    ...items.filter(i => i.kind !== "db").map(i => ({ name: i.name, kind: i.kind, ...(i.kind === "file" ? { source: i.path } : {}), ...(i.kind === "link" ? { link: i.link } : {}) })),
  ];
  const tar = Readable.from(tarStream(sources, entries, manifest, e => { if (e.kind === "db" && e.source) rmSync(e.source, { force: true }); }));
  const gz = createGzip({ level: 1 });
  // A read error in any entry ends the gzip stream with that error, so the encrypt fails instead of waiting for an end that never comes.
  const encryption = encryptBackupStream(job.ageExecutable, job.recipient, gz, archive, { maxBytes: Number.MAX_SAFE_INTEGER, timeoutMs: null });
  try { await Promise.all([pipeline(tar, gz), encryption]); }
  catch (error) {
    // A retry can reuse scratch only after age has closed its output.
    if (error instanceof StepError) await encryption.catch(failure => { if (failure.code !== "AGE_PROCESS_FAILED") throw failure; });
    throw error;
  }
  await hold("archive");
  for (const [file, stamp] of sources) {
    const after = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!after || sourceStamp(after) !== stamp) throw new StepError("SOURCE_CHANGED");
  }
  if (packagePending(dataDir) || await packageImports() !== imports) return busy;
  at("copying", lstatSync(archive).size);
  const bytes = await copyToDrive(archive, partial);
  rmSync(archive, { force: true });
  await hold("copying");
  at("proof");
  const read: { fingerprint?: BackupProof } = {};
  const notProven = await proveFile(job, partial, undefined, job.reason === "master" ? undefined : read);
  if (notProven) checkQuit();
  at("naming");
  const name = await publish(folder, partial, `Murage ${job.reason === "master" ? "master " : ""}backup ${stamp(job.startedAt)} (key ${job.keyName})${notProven ? " NOT PROVEN" : ""}`, job.id);
  return notProven ? { type: "end", outcome: "not-proven", step: "proof", code: notProven, file: name, bytes, leftOut } : { type: "end", outcome: "proven", step: "naming", file: name, bytes, leftOut, fingerprint: read.fingerprint };
}

if (process.argv[2] === "--backup-run-child" || process.argv[2] === "--backup-prune") {
  // M4: the child ends with the server: within 5 s of its channel closing (quit, crash, update).
  process.on("disconnect", () => { setTimeout(() => process.exit(70), 100).unref(); });
  // The main thread may be inside VACUUM INTO or a write to a stalled drive, where no disconnect is seen: a watchdog thread checks once a
  // second that the server that started us is still our parent and still alive, and ends this process when it is not (on Windows the
  // ppid never changes when the parent dies, so the live check is what ends it there).
  const { Worker } = await import("node:worker_threads");
  new Worker(`const p=${process.ppid};const gone=()=>{try{process.kill(p,0);return false;}catch(e){return e.code==="ESRCH";}};setInterval(()=>{if(process.ppid!==p||gone())process.kill(${process.pid},"SIGKILL");},1000);`, { eval: true }).unref();
  try { if (process.platform !== "win32") (await import("node:os")).setPriority(10); } catch { /* best effort low priority */ }
  if (process.argv[2] === "--backup-prune") {
    await runBackupPrune(JSON.parse(process.argv[3]) as BackupPruneJob, m => { try { process.send?.(m); } catch { /* the server is gone */ } }).catch(() => { /* the next run prunes */ });
    process.disconnect?.();
  } else {
    process.on("message", value => { if (value === "quit") quitting = true; });
    const job = JSON.parse(process.argv[3]) as BackupChildJob;
    setInterval(reportDrive, 1000).unref();
    let end: BackupChildMessage;
    try {
      for (let attempt = 1; ; attempt++) {
        try { end = await runBackupChild(job); break; }
        catch (error) {
          if (!(error instanceof StepError) || error.code !== "SOURCE_CHANGED" || attempt === 3) throw error;
          rmSync(job.scratch, { recursive: true, force: true });
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
    }
    catch (error) {
      const code = error instanceof StepError ? error.code : String((error as { code?: string })?.code ?? "UNKNOWN");
      end = { type: "end", outcome: "failed", step, code };
    }
    // The scratch goes BEFORE the end message: once the server has the end it may start the next run, whose scratch is this folder.
    try { rmSync(job.scratch, { recursive: true, force: true }); } catch { /* the server's end record and the next start empty it */ }
    // An early failure can still have listing progress queued ahead of the end.
    if (process.connected && process.send) {
      try { process.send(end, () => { if (process.connected) process.disconnect?.(); }); }
      catch { /* the server is gone: the disconnect handler ends us */ }
    }
  }
}
