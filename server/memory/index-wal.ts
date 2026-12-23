// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MEMW 1.0.18 Part A, WP1: the memory index's checked write path (PARTA-BUILD-SPEC 1.2-1.10 and 4; r3.2.2 D1 option A).
// Every write to the index file goes through IndexWal.write: an attempt marker (-walattempt) first, then one IMMEDIATE txn that carries its
// own wal_check row. write() is synchronous and runs no checkpoint: it leaves the check (I5) OWED, and nothing more is admitted until
// check() has run it: the charge goes to the controller and is acked (charge-first, over IPC), then a PASSIVE checkpoint, the log header and
// the base rule. A rise over its reserve is an estimate passed (logged and counted, work goes on); a log over its hard line is an OVERRUN: a durable stop (-walstop first, then index_meta
// wal_over_stop) and nothing more is written until a reset. The -walstop marker is presence-only (r3.2.8 point 1): written at most once
// per episode (a present marker is never rewritten, Ma), never moved or unlinked by the open path, removed only by removeStopMarker. The only TRUNCATE is in sealAndTruncate(). A refused or unanswered charge leaves
// the check owed (the start stall): no checkpoint runs, writes stay refused, records stay pending.
// No path here closes a connection through SQLite except the permitted closes (tests, in-process downgrade, quarantine): exits leave the
// guard and the writable connection open, so the log keeps every frame.
// Write revision (R2-06): every DatabaseSync here opens memory-index.db only, never messages.db, so no app_write_revision trigger or epoch
// applies (like memory/age-index.ts).
import { BgDeferred } from "../bg-admission.ts";
import { BgRefused, commitCeiling, checkpointCeiling, ioGrantSnapshot } from "../io-meter.ts";
import { helperEnforced, helperStepBudget } from "./helper-admission.ts";
import { withIndexDebtPurpose } from "./index-debt.ts";
import { bgFrames, classifyIndexLog, copyCeiling, indexDebtPage, type QuarantineCause } from "./index-debt-ceiling.ts";
import { writeSync } from "../counted-fs.ts";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, unlinkSync } from "node:fs";
import { basename, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import { type DatabaseSync, openSqlite } from "../sqlite-open.ts";
import { checkIndex, IndexDamagedError, indexDamaged, LOG_SUFFIXES, prepareIndexOpen, quarantineIndex, RETIRED_FTS_SQL, RETIRED_FTS_STOP, stopMarkerPresent } from "./index-quarantine.ts";
import { walIndexReader } from "../io-written.ts";

// ---- constants (spec 1.1; index.ts re-exports them) ----
const MiB = 1024 * 1024;
export const MEMW_W_STEP_BYTES = 4 * MiB;
export const MEMW_W_MERGE_BYTES = 12 * MiB;
export const MEMW_C_BYTES = 28 * MiB;
/** The line a log is stopped past: C, or past C the base and reserve of the checked write that took it there. Only a group (one whole
 * batch in one transaction, admitted at any length) and the seal after it are written past C; every other kind is admitted under C. */
export const capLine = (row: { Lb: number; reserve: number } | null): number => Math.max(MEMW_C_BYTES, row ? row.Lb + row.reserve : 0);
export const MEMW_STEP_ADMIT_BYTES = 16 * MiB;
export const MEMW_TICK_TRUNCATE_BYTES = 8 * MiB;
export const MEMW_SEAL_FRAMES = 4;
export const MEMW_HDR_RETRIES = 3;
/** How long a charge waits for its charge-ack before the attempt is given up (r3.2.2 D1). */
export const CHARGE_ACK_MS = 2_000;
export const WAL_HEADER_BYTES = 32;
const INDEX_OPEN_BUSY_MS = 5_000;

/** Runtime page currency: one step and its owed copy fit, leaving 1 MiB for server writes. */
export function indexStepFrames(pageSize=4096,osPageSize=ioGrantSnapshot().pageSize,room=11*MiB):number {
  room=Math.min(11*MiB,room);
  let lo=0,hi=Math.floor(room/pageSize);
  while(lo<hi){const n=Math.ceil((lo+hi)/2);
    if(commitCeiling(n,pageSize,osPageSize)+checkpointCeiling(n,pageSize,osPageSize)+4*osPageSize<=room)lo=n;else hi=n-1;}
  return lo;
}
export function runtimeStepWalBytes(pageSize=4096):number {
  return helperEnforced()?indexStepFrames(pageSize,ioGrantSnapshot().pageSize,helperStepBudget())*(pageSize+24):MEMW_W_STEP_BYTES;
}
export function runtimeMergeWalBytes(pageSize=4096):number {
  return helperEnforced()?runtimeStepWalBytes(pageSize):MEMW_W_MERGE_BYTES;
}
export type WalKind = "group" | "fill" | "keys" | "stage_drop" | "delete" | "merge" | "tier" | "seal" | "open" | "stop";
/** Every write kind. A stop read back from a marker or index_meta with any other kind reports "unknown" (fail closed). */
export const ALL_WAL_KINDS: ReadonlySet<string> = new Set<WalKind>(["group", "fill", "keys", "stage_drop", "delete", "merge", "tier", "seal", "open", "stop"]);

// ---- index_meta: the closed key set and the put helper (MEMW-OVERSIZE r4.1 G2, G5) ----
// The WAL envelope of a write counts its index_meta puts: write() adds wal_check, verified_through and (once) file_id to the body's own
// puts, each priced as one row operation P_op(h, 1) = 13(h + 1) + 2 + 2 frames. The b-tree height h of index_meta is bounded by its row
// count: every leaf holds at least 1 row and every interior page at least 2 children, so 64 rows give at most 6 edges (a height of 6).
// The envelope is priced at the more conservative 7: E = 3 x P_op(7, 1) = 3 x 108 = 324 frames (an over-count of one level, kept on
// purpose). That bound holds only while the table stays small, so the key set is CLOSED: at most META_KEY_LIMIT keys, every value at most
// META_VALUE_MAX_BYTES, enforced by the one put helper below and, for a file written by any other build, at open by checkGeometry.
// Depth: SQLite's BTCURSOR_MAX_DEPTH is 20 (btreeInt.h, unchanged since 3.7.x); moveToChild returns SQLITE_CORRUPT past it, so a write on
// a deeper tree rolls back with 0 frames and is never committed. Node's SQLite in the packaged app (Electron 45.8.1 runs the server as Node 24.24.0 via ELECTRON_RUN_AS_NODE) bundles SQLite 3.54.1
// (Electron 43.8.1 bundled 3.53.4, as did the Hetzner test image node:24); the memory index suite prints sqlite_version() so a reviewer can confirm it. The design text
// said 3.50.4; BTCURSOR_MAX_DEPTH is 20 in both.
const LITERAL_META_KEYS: readonly string[] = [
  // the checked write path (this file)
  "file_id", "wal_check", "verified_through", "wal_over_stop",
  // MemoryIndex (index.ts): reset, entries counter, key listing, postings fill, text and debt seeds, delete scrub, merge
  "reset_done", "merge_owed", "delete_scrub_owed", "delete_scrub_target", "delete_scrub_merge", "delete_scrub_merges", "delete_scrub_completed",
  "delete_generation", "lexical_keys_cursor", "lexical_keys_complete", "entries_live", "entries_live_recount", "postings_below",
  "text_bytes_cursor", "text_bytes_seed", "postings_triggers",
  // text_bytes:<t> and debt_bytes:<t> for the three FTS tables
  "text_bytes:lexical", "text_bytes:lexical_age", "text_bytes:lexical_retired", "debt_bytes:lexical", "debt_bytes:lexical_age", "debt_bytes:lexical_retired",
  // the age cutover and the staged bulk (age-index.ts)
  "lexical_rowids", "age_fill_below", "lexical_generation", "age_sweep_after", "age_fill_remaining", "age_phase", "age_fill_blocked",
  "age_v0_cursor", "age_va_cursor", "age_vb_cursor", "age_vb_pass", "age_unkeyed", "age_keys_cursor", "age_sum_cursor", "age_sum_done",
  "age_text_left", "age_rows_left", "age_id_left", "retire_left", "retire_base", "retire_since", "retire_deleted", "retire_merge",
];
export const META_KEY_LIMIT = 64;
export const META_VALUE_MAX_BYTES = 900;
/** The write envelope of the three index_meta puts every write() adds: 3 x P_op(7, 1) = 3 x (13 x 8 + 2 + 2) frames. */
export const META_ENVELOPE_FRAMES = 3 * (13 * (7 + 1) + 2 * 1 + 2);
/** Every key index_meta may hold: the literal keys above and overrun_k:<kind> for each write kind. Closed: a key outside it is refused by
 * metaPutter and makes checkGeometry quarantine the file. */
export const META_KEYS: ReadonlySet<string> = new Set([...LITERAL_META_KEYS, ...[...ALL_WAL_KINDS].map(kind => `overrun_k:${kind}`)]);
/** The one way a body or write() puts an index_meta row: an unknown key or a value over META_VALUE_MAX_BYTES throws (the enclosing txn rolls
 * back, so the rise is 0 frames). */
export function metaPutter(db: DatabaseSync): (key: string, value: string) => void {
  const stmt = db.prepare("INSERT OR REPLACE INTO index_meta VALUES(?,?)");
  return (key, value) => {
    if (!META_KEYS.has(key)) throw new Error(`MEMW_META_KEY:${key.slice(0, 64)}`);
    if (Buffer.byteLength(value, "utf8") > META_VALUE_MAX_BYTES) throw new Error(`MEMW_META_VALUE:${key}`);
    stmt.run(key, value);
  };
}
/** A stop's kind: a write kind, or "unknown" when the stop was read back without a usable kind (r3.2.8 1.2). */
export type StopKind = WalKind | "unknown";
export interface WalCheckpointResult { ok: boolean; busy: number; log: number; checkpointed: number }
export interface WalHeader { valid: boolean; id: string | null; pageSize: number }
export type OpenVerdict = { state: "writable" } | { state: "stopped"; reason: string; fileId: bigint | null; seq: number | null } | { state: "unresolved"; reason: string };
/** One charge, sent before each checkpoint attempt; `attempt` counts per helper run, so the controller debits and acks by
 * (helperRunId, fileId, attempt): a helper-only restart reuses attempt numbers on the same fileId and each is a fresh debit (r3.2.4 A2). */
export interface WalCharge { helperRunId: string; fileId: string; attempt: number; bytes: number }
/** The charge transport: resolves true only on charge-ack{attempt, granted:true}. */
export type ChargeTransport = ((charge: WalCharge) => Promise<boolean>) & { checkpointDone?: () => void };
/** The index file set (spec 1.10, r3.2.2 D1: six suffixes). */
export const INDEX_FILE_SUFFIXES = LOG_SUFFIXES;
/** Cause counters (value-free, spec 1.14). */
export interface WalCounters { over_reserve: number; live_breach: number; open_tail: number; restart_window: number; truncate_failed: number; false_bound_stops: number; charge_refused: number }

export class WalStop extends Error {
  readonly kind: StopKind; readonly seq: number;
  constructor(kind: StopKind, seq: number, reason: string) { super(`MEMORY_INDEX_WAL_OVER:${reason}:${kind}:${seq}`); this.kind = kind; this.seq = seq; }
}
/** A write refused because a check is owed or could not be read (no next write, no TRUNCATE until check() settles it). */
export class WalUnresolved extends Error {
  readonly reason: string;
  constructor(reason: string) { super(`MEMORY_INDEX_WAL_UNRESOLVED:${reason}`); this.reason = reason; }
}

// ---- test seams (never set in production) ----
export interface WalTestHooks {
  /** Replaces process.exit on the exit paths (no close). Must throw in tests. */
  exit?: (code: number) => never;
  /** Replaces the checkpoint pragma's answer, or throws, for a given mode. */
  checkpoint?: (db: DatabaseSync, mode: "PASSIVE" | "TRUNCATE") => { busy: unknown; log: unknown; checkpointed: unknown } | undefined;
  /** Fault injection on sidecar I/O: name = "-walattempt" | "-walstop" | "-walok" | "dir", op = "write" | "fsync". */
  fault?: (name: string, op: string) => void;
  /** Called at named points ("after-commit", "after-walok", "before-truncate"); a throw there simulates a kill. */
  point?: (name: string) => void;
  /** Overrides CHARGE_ACK_MS. */
  /** Replaces this process's helper run id (a helper restart inside one test process). */
  helperRunId?: string;
  chargeAckMs?: number;
  /** Replaces the -wal header read (S20: unreadable at Lb > 32 B). */
  walHeader?: (indexPath: string) => WalHeader | null;
  /** Extra writes inside the seal's txn (8n: a seal over its 4 frames). */
  /** Replaces the -wal stat (F-STAT: an error or a non-regular file). */
  walStat?: (path: string) => { isFile(): boolean; size: number };
  sealBody?: (db: DatabaseSync) => void;
  /** Called with the stopped writer just before trigger B closes it (TB-CLOSE: a read there opens the lazy -shm reader). */
  triggerB?: (wal: IndexWalWriter) => void;
  /** Runs after quick_check and before checkGeometry on every open attempt (`rebuilt` is true on the fresh file after a quarantine); a throw of
   * IndexDamagedError there stands for a geometry failure (E5). */
  geometry?: (db: DatabaseSync, rebuilt: boolean) => void;
}
export const walTestHooks: WalTestHooks = {};
const modeCounts = { PASSIVE: 0, TRUNCATE: 0 };
/** Random per helper start (per process): every charge carries it. */
const HELPER_RUN_ID = randomBytes(8).toString("hex");
export function helperRunId(): string { return walTestHooks.helperRunId ?? HELPER_RUN_ID; }
/** Checkpoint attempts by mode since the last reset (8d). */
export function walCheckpointModes(reset = false): { PASSIVE: number; TRUNCATE: number } { const out = { ...modeCounts }; if (reset) { modeCounts.PASSIVE = 0; modeCounts.TRUNCATE = 0; } return out; }

const ioGrantSnapshotIfEnforced=()=>helperEnforced()?ioGrantSnapshot().pageSize:4096;

function exitNow(code: number): never {
  if (walTestHooks.exit) return walTestHooks.exit(code);
  process.exit(code);
}
const fault = (name: string, op: string) => walTestHooks.fault?.(name, op);
const point = (name: string) => walTestHooks.point?.(name);

// ---- checkpoint and header ----
/** `PRAGMA wal_checkpoint(mode)` at busy 0. ok=false: the call failed or its counts are unusable (not integers 0 <= checkpointed <= log). */
export function walCheckpoint(db: DatabaseSync, mode: "PASSIVE" | "TRUNCATE", busyMs: 0): WalCheckpointResult {
  void busyMs;
  modeCounts[mode]++;
  let row: { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
  try {
    db.exec("PRAGMA busy_timeout=0");
    row = walTestHooks.checkpoint ? walTestHooks.checkpoint(db, mode) : db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as typeof row;
  } catch { return { ok: false, busy: 1, log: -1, checkpointed: -1 }; }
  const busy = Number(row?.busy), log = Number(row?.log), checkpointed = Number(row?.checkpointed);
  const ok = row !== undefined && Number.isInteger(busy) && Number.isInteger(log) && Number.isInteger(checkpointed) && checkpointed >= 0 && checkpointed <= log;
  return { ok, busy: Number.isInteger(busy) ? busy : 1, log: Number.isInteger(log) ? log : -1, checkpointed: Number.isInteger(checkpointed) ? checkpointed : -1 };
}

/** SQLite's WAL checksum over `data` (pairs of 32-bit words, big-endian when `big`). */
function walChecksum(data: Buffer, big: boolean): [number, number] {
  let s0 = 0, s1 = 0;
  for (let i = 0; i + 8 <= data.length; i += 8) {
    const x0 = big ? data.readUInt32BE(i) : data.readUInt32LE(i), x1 = big ? data.readUInt32BE(i + 4) : data.readUInt32LE(i + 4);
    s0 = (s0 + x0 + s1) >>> 0; s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}
/** Parses a 32-byte WAL header: VALID only when magic & ~1 = 0x377F0682, version 3007000, a power-of-two page size and the header
 * checksum (bytes 24-31 over 0-23) hold. id = hex of bytes 12-23 (checkpoint sequence, salt-1, salt-2). */
export function parseWalHeader(raw: Buffer): WalHeader {
  const magic = raw.readUInt32BE(0), big = (magic & 1) === 1;
  const version = raw.readUInt32BE(4), page = raw.readUInt32BE(8), pageSize = page === 1 ? 65536 : page;
  const [c0, c1] = walChecksum(raw.subarray(0, 24), big);
  const valid = ((magic & ~1) >>> 0) === 0x377f0682 && version === 3007000 && pageSize >= 512 && pageSize <= 65536 && (pageSize & (pageSize - 1)) === 0
    && c0 === raw.readUInt32BE(24) && c1 === raw.readUInt32BE(28);
  return { valid, id: valid ? raw.subarray(12, 24).toString("hex") : null, pageSize: valid ? pageSize : 0 };
}
/** Reads bytes 0-31 of `<index>-wal`. null = unreadable (missing, shorter than 32 B, or a read fault). */
export function readWalHeader(indexPath: string): WalHeader | null {
  if (walTestHooks.walHeader) return walTestHooks.walHeader(indexPath);
  let fd: number | undefined;
  try {
    fd = openSync(`${indexPath}-wal`, "r");
    const raw = Buffer.alloc(WAL_HEADER_BYTES);
    if (readSync(fd, raw, 0, WAL_HEADER_BYTES, 0) < WAL_HEADER_BYTES) return null;
    return parseWalHeader(raw);
  } catch { return null; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* read only */ } } }
}
/** Same log generation: every byte of 12-23 equal (checkpoint sequence and both salts). Null on either side is never the same. */
export function sameGeneration(idb: string | null, idAfter: string | null): boolean { return idb !== null && idAfter !== null && idb === idAfter; }
/** Lw, fail closed (r3.2.6 A1'.3): null when the -wal cannot be read (any stat error, ENOENT included: a WAL-mode connection keeps
 * the file) or is not a regular file. */
export function walSize(indexPath: string): number | null {
  try { const st = walTestHooks.walStat ? walTestHooks.walStat(`${indexPath}-wal`) : lstatSync(`${indexPath}-wal`); return st.isFile() ? st.size : null; }
  catch { return null; }
}
/** Lw for sizing and diagnostics only (charge bytes, the truncate-failed note); every decision reads walSize. */
function walLength(indexPath: string): number { return walSize(indexPath) ?? 0; }

// ---- sidecars: fixed 256-byte JSON record + crc32 + magic, written whole at offset 0 and fsynced ----
const SIDECAR_BYTES = 256, SIDECAR_MAGIC = 0x4d57534b; // "MWSK"
function fsyncDir(dir: string): void {
  if (process.platform === "win32") return; // NTFS: a directory cannot be opened for fsync; its metadata is journaled
  fault("dir", "fsync");
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function encodeSidecar(value: object): Buffer {
  const json = Buffer.from(JSON.stringify(value), "utf8");
  if (json.length > SIDECAR_BYTES - 8) throw new Error("MEMW_SIDECAR_TOO_LARGE");
  const out = Buffer.alloc(SIDECAR_BYTES, 0x20);
  json.copy(out, 0);
  out.writeUInt32LE(crc32(out.subarray(0, SIDECAR_BYTES - 8)), SIDECAR_BYTES - 8);
  out.writeUInt32LE(SIDECAR_MAGIC, SIDECAR_BYTES - 4);
  return out;
}
/** Writes a sidecar whole and fsyncs it (and its directory when `dirSync` or when the file is new). Throws on any fault. */
export function exitSealCeiling(debtBytes:number,pageSize:number,nativePage:number):number{
  const debtFrames=Math.ceil(debtBytes/pageSize);
  return commitCeiling(MEMW_SEAL_FRAMES,pageSize,nativePage)
    +checkpointCeiling(debtFrames+MEMW_SEAL_FRAMES,pageSize,nativePage)
    +2*Math.ceil(SIDECAR_BYTES/nativePage)*nativePage+4*nativePage;
}

export function writeSidecar(indexPath: string, suffix: string, value: object, dirSync: boolean): void {
  const path = `${indexPath}${suffix}`, created = !existsSync(path), data = encodeSidecar(value);
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    fault(suffix, "write");
    if (writeSync(fd, data, 0, data.length, 0) !== data.length) throw new Error("MEMW_SHORT_WRITE");
    fault(suffix, "fsync");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  if (dirSync || created) fsyncDir(dirname(path));
}
export type SidecarRead = { state: "absent" } | { state: "torn" } | { state: "ok"; value: Record<string, unknown> };
export function readSidecar(indexPath: string, suffix: string): SidecarRead {
  let raw: Buffer;
  try { raw = readFileSync(`${indexPath}${suffix}`); } catch (error) { return (error as { code?: unknown })?.code === "ENOENT" ? { state: "absent" } : { state: "torn" }; }
  if (raw.length < SIDECAR_BYTES || raw.readUInt32LE(SIDECAR_BYTES - 4) !== SIDECAR_MAGIC || raw.readUInt32LE(SIDECAR_BYTES - 8) !== crc32(raw.subarray(0, SIDECAR_BYTES - 8))) return { state: "torn" };
  try { return { state: "ok", value: JSON.parse(raw.subarray(0, SIDECAR_BYTES - 8).toString("utf8").trimEnd()) as Record<string, unknown> }; } catch { return { state: "torn" }; }
}
export interface AttemptMarker { fileId: string; seq: number; kind: WalKind; reserve: number; state: "in_flight" | "resolved"; checkedEnd: number }

// ---- the writer ----
export interface IndexWal {
  readonly fileId: bigint; readonly pageSize: number; readonly stopped: boolean;
  L(): number;
  admit(kind: WalKind, reserve: number): boolean;
  write<T>(kind: WalKind, reserve: number, body: (meta: (key: string, value: string) => void) => T): T;
  /** Runs the owed check (charge, ack, PASSIVE, header, base rule). Throws WalStop on OVERRUN. Leaves it owed on a refused charge. */
  check(): Promise<void>;
  /** True while a check is owed (write and admit refuse). */
  checkOwed(): boolean;
  openCheck(): Promise<OpenVerdict>;
  sealAndTruncate(): Promise<{ truncated: boolean }>;
  stop(reason: string, kind: WalKind, seq: number): never;
  prepareExit(): Promise<ExitSealOutcome>;
}
type CheckpointRefusal = "grant" | "charge" | "stopped";
type SealFailure = CheckpointRefusal | "check-owed" | "walok" | "busy" | "log" | "checkpoint" | "write";
export type ExitSealOutcome = "clean" | "sealed" | `unsealed:${SealFailure}`;

interface Check { L: number; id: string | null; log: number }
interface WalCheckRow { seq: number; Lb: number; idb: string | null; reserve: number; kind: WalKind; q?: QuarantineCause }
type Owed = { type: "commit"; Lb: number; idb: string | null; reserve: number; kind: WalKind; seq: number; tries: number }
  | { type: "live"; kind: WalKind; reserve: number; seq: number }
  | { type: "open"; tries: number };
type StopCause = "live_breach" | "open_tail" | "restart_window" | "truncate_failed";
const STEP_KINDS: ReadonlySet<WalKind> = new Set(["group", "fill", "keys", "stage_drop", "delete", "merge"]);
const grantAll: ChargeTransport = async () => true;

interface OpenState { storedId: bigint | null; newest: WalCheckRow | null; attemptSide: SidecarRead }

export class IndexWalWriter implements IndexWal {
  readonly fileId: bigint;
  readonly pageSize: number;
  private stoppedFlag = false;
  private stopRecord: { kind: StopKind; seq: number; reason: string } | null = null;
  /** Newest committed wal_check seq. */
  seq: number;
  private last: Check = { L: WAL_HEADER_BYTES, id: null, log: 0 };
  private owedCheck: Owed | null = { type: "open", tries: 0 };
  private checkedEnd = 0;
  private fileIdStored: boolean;
  private metaReady: boolean;
  private attemptNo = 0;
  /** A commit restarted the log and SQLite's journal_size_limit truncate did not shorten the file (walLimitSize ignores the failure). */
  private truncateFailed = false;
  private running: Promise<unknown> | null = null;
  private wroteFrames = false;
  /** The seq of the seal frames written and checked since the last TRUNCATE; null when the log holds no seal. */
  private sealedSeq: number | null = null;
  private readonly shm: ReturnType<typeof walIndexReader>;
  private readonly charge: ChargeTransport;
  readonly counters: WalCounters = { over_reserve: 0, live_breach: 0, open_tail: 0, restart_window: 0, truncate_failed: 0, false_bound_stops: 0, charge_refused: 0 };
  /** Charges sent this run (attempt numbers and bytes), for reports and tests. */
  readonly sent: WalCharge[] = [];
  readonly db: DatabaseSync;
  readonly guard: DatabaseSync;
  readonly indexPath: string;
  constructor(db: DatabaseSync, guard: DatabaseSync, indexPath: string,
    init: { fileId: bigint; fileIdStored: boolean; pageSize: number; seq: number; metaReady: boolean; charge?: ChargeTransport; open: OpenState | null; q?: QuarantineCause }) {
    this.db = db; this.guard = guard; this.indexPath = indexPath; this.firstQ = init.q ?? null;
    this.fileId = init.fileId; this.fileIdStored = init.fileIdStored; this.pageSize = init.pageSize; this.seq = init.seq; this.metaReady = init.metaReady;
    this.charge = init.charge ?? grantAll; this.shm = walIndexReader(indexPath); this.openState = init.open;
  }
  private readonly openState: OpenState | null;
  /** W5 (D-R4 1.3): why the file this one replaces was set aside, written once in this fresh file's first wal_check row. */
  private firstQ: QuarantineCause | null;
  get stopped(): boolean { return this.stoppedFlag; }
  stopInfo(): { kind: StopKind; seq: number; reason: string } | null { return this.stopRecord; }
  markStopped(kind: StopKind, seq: number, reason: string): void { this.stoppedFlag = true; this.stopRecord = { kind, seq, reason }; this.owedCheck = null; }
  get frameBytes(): number { return this.pageSize + 24; }
  /** S = 4 x Fz: the seal's room. */
  get sealRoom(): number { return MEMW_SEAL_FRAMES * this.frameBytes; }
  L(): number { return this.last.L; }
  checkOwed(): boolean { return this.owedCheck !== null; }

  admit(kind: WalKind, reserve: number): boolean {
    if (this.stoppedFlag || this.owedCheck) return false;
    if (kind === "seal" || kind === "stop" || kind === "group") return true; // a group is one whole batch: its reserve is its own line (capLine)
    const L = this.last.L;
    if(helperEnforced()){
      const h=this.shm(),debt=h?(h.mxFrame-h.nBackfill)*this.pageSize:this.chargeBytes();
      const pages=Math.ceil(reserve/this.frameBytes);
      if(debt+pages*this.pageSize>this.liveBound())return false;
    }
    if (L + reserve + this.sealRoom > MEMW_C_BYTES) return false;
    if (STEP_KINDS.has(kind) && L > MEMW_STEP_ADMIT_BYTES) return false;
    if (kind === "tier" && L !== WAL_HEADER_BYTES) return false;
    return true;
  }

  /** W5-LIVE (D-R4 1.6, CONTRACT-REQ A): the live write bound in frames is min(8 MiB / S, F_B(p)), so the copy a live log owes always fits
   * one background ticket on 16 and 64 KiB OS pages too (8 MiB = 2,048 frames would cost 32 / 128 MiB of meter bytes there, more than any
   * ticket, and live writes would stop for good); a live log never reaches HO. Unchanged on 4 KiB pages (2,048 < 3,070). */
  liveBound(): number { return Math.min(MEMW_TICK_TRUNCATE_BYTES, bgFrames(indexDebtPage()) * this.pageSize); }
  // -- charge-first --
  /** (log_p - confirmed) x page_size from the -shm header (mxFrame - nBackfill); the full (Lw - 32)/Fz bound when it cannot be read. */
  indexDebtBytes():number{return this.chargeBytes();}
  /** Use this handle's existing reader; a second shm descriptor could drop SQLite locks when closed. */
  walMark():ReturnType<ReturnType<typeof walIndexReader>>{return this.shm();}
  /** Entire seal: commit, existing debt plus seal copy, two rounded sidecars and native bookkeeping. */
  sealCeiling():number{return exitSealCeiling(this.chargeBytes(),this.pageSize,ioGrantSnapshotIfEnforced());}
  private chargeBytes(): number {
    const h = this.shm();
    if (h && h.mxFrame >= h.nBackfill) return (h.mxFrame - h.nBackfill) * this.pageSize;
    return Math.floor(Math.max(0, walLength(this.indexPath) - WAL_HEADER_BYTES) / this.frameBytes) * this.pageSize;
  }
  /** THE charge step (one swappable call): send the charge, wait for its ack (CHARGE_ACK_MS). false: no attempt, and no retry without a
   * new charge. A charge counts where it is received, so a lost ack over-counts, never loses. */
  async chargeBeforeAttempt(bytes: number): Promise<boolean> {
    const charge: WalCharge = { helperRunId: helperRunId(), fileId: this.fileId.toString(), attempt: ++this.attemptNo, bytes };
    this.sent.push(charge);
    if (this.sent.length > 64) this.sent.shift();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), walTestHooks.chargeAckMs ?? CHARGE_ACK_MS); });
    try {
      const granted = await Promise.race([this.charge(charge).then(v => v === true, () => false), timeout]);
      if (!granted) this.counters.charge_refused++;
      return granted;
    } finally { clearTimeout(timer); }
  }
  /** Charge, ack, then the attempt. A refusal runs no checkpoint. */
  private async chargedCheckpoint(mode: "PASSIVE" | "TRUNCATE"): Promise<WalCheckpointResult | CheckpointRefusal> {
    const bytes=this.chargeBytes(),frames=Math.ceil(bytes/this.pageSize);
    // W5 (D-R4 1.1): the one ceiling formula at the page every W5 decision uses, so the ask and the ledger's door agree
    const ceiling=helperEnforced()?copyCeiling(frames,indexDebtPage()):checkpointCeiling(frames,this.pageSize,ioGrantSnapshotIfEnforced());
    // W5 (memv2-D index-debt.ts): the open check's copy of a log larger than any background ticket asks for the one index-debt grant
    return withIndexDebtPurpose(this.owedCheck?.type==="open",ceiling,async():Promise<WalCheckpointResult | CheckpointRefusal>=>{
      try {
        if (!(await this.chargeBeforeAttempt(bytes))) return "charge";
        if (this.stoppedFlag) return "stopped";
        return walCheckpoint(this.db, mode, 0);
      } finally { this.charge.checkpointDone?.(); }
    });
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.running ?? Promise.resolve();
    const next = previous.then(work, work);
    this.running = next.catch(() => undefined);
    return next;
  }

  // -- marker --
  private marker(state: "in_flight" | "resolved", kind: WalKind, reserve: number, seq: number): void {
    const value: AttemptMarker = { fileId: this.fileId.toString(), seq, kind, reserve, state, checkedEnd: this.checkedEnd };
    writeSidecar(this.indexPath, "-walattempt", value, false);
  }

  write<T>(kind: WalKind, reserve: number, body: (meta: (key: string, value: string) => void) => T): T {
    const frames=Math.ceil(reserve/this.frameBytes);
    if(kind!=="group"&&helperEnforced()&&this.chargeBytes()+frames*this.pageSize>this.liveBound())throw new BgDeferred();
    return this.writeGranted(kind,reserve,body);
  }
  private writeGranted<T>(kind: WalKind, reserve: number, body: (meta: (key: string, value: string) => void) => T): T {
    if (this.stoppedFlag) throw new WalStop(this.stopRecord?.kind ?? kind, this.stopRecord?.seq ?? this.seq, "stopped");
    if (this.owedCheck) throw new WalUnresolved(this.owedCheck.type === "open" ? "open_check_owed" : "check_owed");
    const Lb = this.last.L, idb = this.last.id, s = this.seq + 1;
    if (Lb > WAL_HEADER_BYTES && idb === null) throw new WalUnresolved("no_base_header");
    try { this.marker("in_flight", kind, reserve, s); } catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
    const db = this.db;
    let result: T;
    try {
      db.exec("BEGIN IMMEDIATE");
      const sync = Number(db.prepare("PRAGMA synchronous").get()?.synchronous), secure = Number(db.prepare("PRAGMA secure_delete").get()?.secure_delete);
      if (sync !== 2 || secure !== 1) throw new Error("MEMW_TXN_PRAGMAS");
      if (!this.metaReady) db.exec("CREATE TABLE IF NOT EXISTS index_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID");
      const put = metaPutter(db);
      result = body(put);
      const row: WalCheckRow = { seq: s, Lb, idb, reserve, kind, ...this.firstQ ? { q: this.firstQ } : {} };
      put("wal_check", JSON.stringify(row));
      if (kind !== "seal") {
        put("verified_through", String(s - 1));
        if (!this.fileIdStored) put("file_id", this.fileId.toString());
      }
      db.exec("COMMIT");
      this.firstQ = null;
    } catch (error) {
      if (db.isTransaction) { try { db.exec("ROLLBACK"); } catch { /* the live check reads what is left */ } }
      this.owedCheck = { type: "live", kind, reserve, seq: s };
      throw error;
    }
    this.wroteFrames = true;
    this.seq = s; this.metaReady = true;
    if (kind !== "seal") this.fileIdStored = true;
    this.owedCheck = { type: "commit", Lb, idb, reserve, kind, seq: s, tries: 0 };
    point("after-commit");
    return result;
  }

  check(): Promise<void> {
    // Step 0 runs now, outside the serial queue: a check stuck behind an unanswered charge never holds a breached log.
    try { this.stepZero(); } catch (error) { return Promise.reject(error); }
    // One charged check in flight: a tick that comes while it waits for its ack ran step 0 above and shares it (no queue growth).
    if (this.inflight) return this.inflight;
    const run = this.serial(async () => { await this.checkUnserial(); }), clear = () => { if (this.inflight === run) this.inflight = null; };
    this.inflight = run; run.then(clear, clear);
    return run;
  }
  private inflight: Promise<void> | null = null;

  /** r3.2.6 A1' step 0, before any charge or IPC, at every check while one is owed (refused and timed-out charges included): Lw by stat
   * (no SQLite call, no checkpoint). ONE rule: Lw > C, or Lw unreadable, is a STOP IN PLACE. Below-C breaches cannot grow while the check
   * is owed and are caught by the exact post-ack checks (commitCheck, liveCheck) or at open. */
  private stepZero(): void {
    const owed = this.owedCheck;
    if (!owed || this.stoppedFlag) return;
    const Lw = walSize(this.indexPath);
    const row = owed.type === "open" ? this.openState?.newest ?? null : owed.type === "commit" ? owed : { Lb: this.last.L, reserve: owed.reserve };
    if (Lw !== null && Lw <= capLine(row)) return;
    this.stopInPlace(Lw === null ? "wal_unreadable" : "log_over_c", owed);
  }

  /** Stop in place (A1'.4): the fsynced -walstop (file, then directory), then markStopped and WalStop. No SQLite statement (no
   * wal_over_stop row: it would add frames past C), no checkpoint, no close, no rename. The marker binds until the reset completes. A
   * marker already there (any content, or an lstat error) is never rewritten (Ma). A sidecar failure exits without a close. */
  private stopInPlace(cause: "log_over_c" | "wal_unreadable", owed: Owed): never {
    const kind: WalKind = owed.type === "open" ? (this.openState?.newest?.kind ?? "open") : owed.kind;
    const seq = owed.type === "open" ? this.seq : owed.seq;
    if (!stopMarkerPresent(this.indexPath)) {
      try { writeSidecar(this.indexPath, "-walstop", { fileId: this.fileId.toString(), seq, kind }, true); }
      catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
    }
    point("after-walstop");
    this.counters.live_breach++;
    this.markStopped(kind, seq, `stop_in_place:${cause}`);
    console.error(`MEMORY_INDEX_WAL_OVER kind=${kind} seq=${seq} reason=stop_in_place cause=${cause}`);
    throw new WalStop(kind, seq, "stop_in_place");
  }


  /** I5 after a commit: charged PASSIVE, header, base rule, rise and C. */
  private async commitCheck(owed: Extract<Owed, { type: "commit" }>): Promise<CheckpointRefusal | void> {
    const result = await this.chargedCheckpoint("PASSIVE");
    if (typeof result === "string") return result; // still owed
    const header = readWalHeader(this.indexPath);
    if (!result.ok || result.busy !== 0 || (result.log > 0 && (!header || !header.valid))) {
      owed.tries++;
      if (owed.tries >= MEMW_HDR_RETRIES) exitNow(1);
      return;
    }
    const log = result.log, L = WAL_HEADER_BYTES + log * this.frameBytes, idAfter = log > 0 ? header!.id : null;
    const restarted = !sameGeneration(owed.idb, idAfter);
    const base = restarted ? WAL_HEADER_BYTES : owed.Lb, rise = L - base;
    this.owedCheck = null;
    this.last = { L, id: idAfter, log };
    if (restarted && walLength(this.indexPath) > L) this.truncateFailed = true;
    else if (walLength(this.indexPath) <= L) this.truncateFailed = false;
    if (rise > owed.reserve) this.overReserve(owed.kind, owed.seq, rise, owed.reserve);
    // Step 0 stops in place before any check once Lw > C, so this is a backstop: it too writes nothing (presence-only marker), never an index_meta frame past C.
    if (L > capLine(owed)) this.stopInPlace("log_over_c", owed);
  }

  /** A step's reserve is an estimate (FTS5 finishes a word list before it looks at its budget; a fill's price per entry is a guess): a rise
   * past it but under the hard line is logged and counted and work goes on (MAIN 2026-12-16, every kind). Only capLine stops. */
  private overReserve(kind: WalKind, seq: number, rise: number, reserve: number): void {
    this.counters.over_reserve++;
    console.warn(`MEMORY_INDEX_OVER_RESERVE kind=${kind} seq=${seq} rise=${rise} reserve=${reserve}`);
  }

  /** The live check after a failed attempt (spec 1.6): charged PASSIVE, Lw, E. Unusable or over -> OVERRUN; else the marker is resolved. */
  private async liveCheck(owed: Extract<Owed, { type: "live" }>): Promise<CheckpointRefusal | void> {
    const result = await this.chargedCheckpoint("PASSIVE");
    if (typeof result === "string") return result; // still owed
    if (!result.ok || result.busy !== 0) { this.counters.live_breach++; this.stop("live_check_unusable", owed.kind, owed.seq); }
    const Lw = walSize(this.indexPath), E = WAL_HEADER_BYTES + result.log * this.frameBytes;
    if (Lw === null) { this.counters.live_breach++; this.stop("live_wal_unreadable", owed.kind, owed.seq); }
    if (Lw - E > owed.reserve) this.overReserve(owed.kind, owed.seq, Lw - E, owed.reserve);
    if (Lw > capLine({ Lb: E, reserve: owed.reserve })) {
      // A tail past E that no frame of this log explains is a stale tail (restart window or a failed truncate): accepted fail-closed, counted.
      if (E - WAL_HEADER_BYTES <= owed.reserve) { this.counters.false_bound_stops++; this.stopFor(this.truncateFailed ? "truncate_failed" : "restart_window", "live_bound_stale_tail", owed.kind, owed.seq); }
      this.counters.live_breach++;
      this.stop("live_bound", owed.kind, owed.seq);
    }
    this.checkedEnd = Math.max(this.checkedEnd, Lw);
    try { this.marker("resolved", owed.kind, owed.reserve, owed.seq); } catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error;exitNow(1); }
    const header = readWalHeader(this.indexPath);
    if (result.log > 0 && !header?.valid) { this.owedCheck = { type: "commit", Lb: E, idb: null, reserve: 0, kind: owed.kind, seq: this.seq, tries: 1 }; return; }
    this.owedCheck = null;
    this.last = { L: E, id: result.log > 0 ? header!.id : null, log: result.log };
  }

  /** Seal an in-place wal_check update, check it, write -walok and TRUNCATE. */
  async sealAndTruncate(): Promise<{ truncated: boolean }> {
    return { truncated: (await this.serial(() => this.seal())) === "sealed" };
  }
  private async seal(): Promise<"sealed" | `unsealed:${SealFailure}`> {
    if (this.stoppedFlag) return "unsealed:stopped";
    const checked=await this.checkUnserial();
    if (this.stoppedFlag) return "unsealed:stopped";
    if (checked) return `unsealed:${checked}`;
    if (this.owedCheck) return "unsealed:check-owed";
    // Seal once: a checked seal with no write after it is still the log's last commit, so a retry after a refused -walok or TRUNCATE
    // goes straight back to those steps instead of writing the seal frames again.
    if (this.sealedSeq !== this.seq) {
      if(helperEnforced()&&this.chargeBytes()+MEMW_SEAL_FRAMES*this.pageSize>this.liveBound()){
        const copied=await this.chargedCheckpoint("PASSIVE");
        if(typeof copied==="string")return `unsealed:${copied}`;
        if(!copied.ok)return "unsealed:checkpoint";
        if(copied.busy)return "unsealed:busy";
        if(this.chargeBytes()>0)return "unsealed:log";
      }
      this.write("seal", this.sealRoom, () => { walTestHooks.sealBody?.(this.db); });
      // Committed: a retry's first check above is this seal's own commit check.
      this.sealedSeq = this.seq;
      const sealedCheck=await this.checkUnserial();
      if (this.stoppedFlag) return "unsealed:stopped";
      if (sealedCheck) return `unsealed:${sealedCheck}`;
      if (this.owedCheck) return "unsealed:check-owed";
    }
    try { writeSidecar(this.indexPath, "-walok", { fileId: this.fileId.toString(), seq: this.seq }, true); }
    catch (error) { return error instanceof BgRefused || error instanceof BgDeferred ? "unsealed:grant" : "unsealed:walok"; }
    point("after-walok");
    const result = await this.chargedCheckpoint("TRUNCATE");
    point("before-truncate-result");
    if (typeof result === "string") return `unsealed:${result}`;
    if (!result.ok) return "unsealed:checkpoint";
    if (result.busy !== 0) return "unsealed:busy";
    if (result.log !== 0) return "unsealed:log";
    this.last = { L: WAL_HEADER_BYTES, id: null, log: 0 };
    this.wroteFrames = false; this.sealedSeq = null;
    return "sealed";
  }
  private async checkUnserial(): Promise<CheckpointRefusal | void> {
    this.stepZero();
    const owed = this.owedCheck;
    if (!owed || this.stoppedFlag) return;
    if (owed.type === "open") return this.runOpen();
    if (owed.type === "live") return this.liveCheck(owed);
    return this.commitCheck(owed);
  }

  /** The durable stop (spec 1.7): -walstop + fsync file + dir FIRST, then index_meta wal_over_stop as the only write. Sidecar fault:
   * exit(1) with no write, no TRUNCATE and no close. A marker already there is never rewritten (Ma); index_meta is still written. */
  stop(reason: string, kind: WalKind, seq: number): never {
    if (!stopMarkerPresent(this.indexPath)) {
      try { writeSidecar(this.indexPath, "-walstop", { fileId: this.fileId.toString(), seq, kind, ...reason === RETIRED_FTS_STOP ? { reason } : {} }, true); }
      catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
    }
    if (reason === RETIRED_FTS_STOP) point("after-walstop");
    this.markStopped(kind, seq, reason);
    try {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      this.db.exec("BEGIN IMMEDIATE");
      this.db.exec("CREATE TABLE IF NOT EXISTS index_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID");
      metaPutter(this.db)("wal_over_stop", JSON.stringify({ reason, time: Date.now(), kind, seq, fileId: this.fileId.toString() }));
      this.db.exec("COMMIT");
    } catch { if (this.db.isTransaction) { try { this.db.exec("ROLLBACK"); } catch { /* the sidecar binds */ } } }
    console.error(`MEMORY_INDEX_WAL_OVER kind=${kind} seq=${seq} reason=${reason}`);
    throw new WalStop(kind, seq, reason);
  }
  /** Stop with a counted cause. */
  stopFor(cause: StopCause, reason: string, kind: WalKind, seq: number): never { this.counters[cause]++; return this.stop(reason, kind, seq); }

  /** The exit receipt covers the full seal. A clean writer costs no admission. */
  prepareExit(): Promise<ExitSealOutcome> {
    return this.serial(async () => {
      if (this.stoppedFlag) return "unsealed:stopped";
      if (!this.wroteFrames && !this.owedCheck) return "clean";
      try { return await this.seal(); }
      catch (error) {
        if (error instanceof BgDeferred || error instanceof BgRefused) return "unsealed:grant";
        if (error instanceof WalStop) return "unsealed:stopped";
        return "unsealed:write";
      }
    });
  }

  /** S18 only (runOpenRuleForDowngrade): the charged TRUNCATE after the downgrade's own txn. */
  async chargedTruncateForDowngrade(): Promise<boolean> {
    const result = await this.chargedCheckpoint("TRUNCATE");
    const truncated=typeof result !== "string" && result.ok && result.busy === 0 && result.log === 0;
    if(truncated){this.wroteFrames=false;this.sealedSeq=null;}
    return truncated;
  }

  /** The permitted close before quarantine/downgrade/tests (r3.2.6 A1'c): the writable connection first (it cannot take EXCLUSIVE while
   * the guard holds SHARED, so no close checkpoint), the read-only guard LAST (its checkpoint returns SQLITE_READONLY, no -wal delete). */
  closeForQuarantine(): void {
    try { this.db.close(); } finally { try { this.guard.close(); } finally { this.shm.close(); } }
  }

  // -- open rule steps 3-10 --
  openCheck(): Promise<OpenVerdict> {
    try { this.stepZero(); } catch (error) { return Promise.reject(error); }
    return this.serial(async () => {
      if (this.stoppedFlag) return this.stoppedVerdict();
      this.stepZero();
      if (this.owedCheck?.type === "open") await this.runOpen();
      if (this.stoppedFlag) return this.stoppedVerdict();
      return this.owedCheck?.type === "open" ? { state: "unresolved", reason: "open_check_owed" } as const : { state: "writable" } as const;
    });
  }
  private stoppedVerdict(): OpenVerdict { return { state: "stopped", reason: this.stopRecord?.reason ?? "stopped", fileId: this.fileIdStored ? this.fileId : null, seq: this.stopRecord?.seq ?? null }; }
  private openStop(cause: StopCause, reason: string): void {
    const newest = this.openState?.newest ?? null;
    try { this.stopFor(cause, reason, newest?.kind ?? "open", this.seq); } catch (error) { if (!(error instanceof WalStop)) throw error; }
  }
  private async runOpen(): Promise<CheckpointRefusal | void> {
    const owed = this.owedCheck as Extract<Owed, { type: "open" }>, state = this.openState!;
    const { storedId, newest, attemptSide } = state;
    // 3. the charged PASSIVE, header, Lw, marker.
    const cp = await this.chargedCheckpoint("PASSIVE");
    if (typeof cp === "string") return cp; // the verdict stays unresolved, retried next tick
    const H = readWalHeader(this.indexPath);
    if (!cp.ok || cp.busy !== 0 || (cp.log > 0 && (!H || !H.valid) && newest !== null)) {
      owed.tries++;
      console.error(`MEMORY_INDEX_WAL_UNRESOLVED reason=open_check_unusable tries=${owed.tries}`);
      if (owed.tries >= MEMW_HDR_RETRIES) exitNow(1);
      return;
    }
    const log = cp.log, Lw = walLength(this.indexPath), E = WAL_HEADER_BYTES + log * this.frameBytes;
    const marker = attemptSide.state === "ok" ? attemptSide.value as unknown as AttemptMarker : null;
    this.checkedEnd = marker && typeof marker.checkedEnd === "number" ? marker.checkedEnd : 0;
    const pass = (check: Check) => { this.owedCheck = null; this.last = check; };
    const id = log > 0 && H?.valid ? H.id : null;
    // 4. the tail (r3.2.2 D2: (R) or its complement), for a file whose MEMW checks have begun (a wal_check row or an attempt marker).
    if (Lw > E && (newest !== null || attemptSide.state !== "absent")) {
      const newestSeq = newest?.seq ?? 0;
      const resolved = marker !== null && storedId !== null && String(marker.fileId) === storedId.toString() && Lw <= marker.checkedEnd
        && ((marker.state === "resolved" && marker.seq === newestSeq + 1) || (marker.state === "in_flight" && marker.seq === newestSeq));
      if (!resolved) return this.openStop("open_tail", "open_tail");
    }
    // 5. (b) no wal_check row: nothing to check.
    if (newest === null) {
      if (log > 0 && !H?.valid) { owed.tries++; if (owed.tries >= MEMW_HDR_RETRIES) exitNow(1); return; }
      return pass({ L: E, id, log });
    }
    // 6. (c) log > 0: base rule against the newest row.
    if (log > 0) {
      const base = sameGeneration(newest.idb, H!.id) ? newest.Lb : WAL_HEADER_BYTES;
      if (E - base > newest.reserve) this.overReserve(newest.kind, newest.seq, E - base, newest.reserve);
      if (E > capLine(newest)) return this.openStop("open_tail", "open_rise");
      return pass({ L: E, id, log });
    }
    // 7. (d) log 0, H valid: pass. H readable but invalid: stop.
    if (H && H.valid) return pass({ L: WAL_HEADER_BYTES, id: null, log: 0 });
    if (H && !H.valid) return this.openStop("open_tail", "header_invalid_log0");
    // 8. (e) log 0, H unreadable: only a -walok of the newest seal.
    const ok = readSidecar(this.indexPath, "-walok");
    if (ok.state === "ok" && storedId !== null && String(ok.value.fileId) === storedId.toString() && Number(ok.value.seq) === newest.seq && newest.kind === "seal") return pass({ L: WAL_HEADER_BYTES, id: null, log: 0 });
    return this.openStop("open_tail", "no_walok");
  }
}

// ---- the open rule, steps 0-2 (spec 1.3) ----
function dbHeaderWal(path: string): "wal" | "other" | "empty" {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const raw = Buffer.alloc(100), n = readSync(fd, raw, 0, 100, 0);
    if (n < 100 || raw.every(b => b === 0)) return "empty";
    return raw[18] === 2 && raw[19] === 2 ? "wal" : "other";
  } catch { return "empty"; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* read only */ } } }
}
function readMeta(db: DatabaseSync, key: string): string | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='index_meta'").get()) return null;
  const v = db.prepare("SELECT value FROM index_meta WHERE key=?").get(key)?.value;
  return v === undefined || v === null ? null : String(v);
}
function parseFileId(text: string | null): bigint | null | "bad" {
  if (text === null) return null;
  if (!/^\d{1,20}$/.test(text)) return "bad";
  const v = BigInt(text);
  return v > 0n && v < (1n << 64n) ? v : "bad";
}
function parseWalCheck(text: string | null): WalCheckRow | null | "bad" {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as WalCheckRow;
    if (!Number.isInteger(v.seq) || v.seq < 1 || !Number.isInteger(v.Lb) || !Number.isFinite(v.reserve) || (v.idb !== null && typeof v.idb !== "string")) return "bad";
    return v;
  } catch { return "bad"; }
}
const randomFileId = (): bigint => { for (;;) { const v = randomBytes(8).readBigUInt64LE(0); if (v > 0n) return v; } };
function unresolvedExit(reason: string): never {
  // 9. no write, no TRUNCATE, no close: the helper exits and the controller starts it again.
  console.error(`MEMORY_INDEX_WAL_UNRESOLVED reason=${reason}`);
  return exitNow(1);
}

export interface OpenedIndexWal { writable: DatabaseSync; guard: DatabaseSync; verdict: OpenVerdict; wal: IndexWal; rebuilt: boolean }

/** Options of the open rule. `reset`: this start carries a reset R (r3.2.8 3.2): a file stopped by index_meta wal_over_stop with no
 * marker is set aside and rebuilt (trigger B). `ignoreMarker`: the reset's fresh open after trigger A moved the main file aside: the
 * marker at its live name does not stop the fresh file (r3.2.8 3.2.3); it stays until removeStopMarker. */
/** `setAside: "ask"` (q1024-recallreader): this start left the main process's index reader open, so the open rule may not rename the file
 * set on its own. Where it would set a damaged set aside it closes its own handles (as before any rename) and throws IndexSetAsideOwed
 * instead; the caller asks the main process to drain its readers and, once granted, runs the rule again without `setAside`. */
export interface OpenRuleOptions { charge?: ChargeTransport; reset?: boolean; ignoreMarker?: boolean; expectEntries?: boolean; setAside?: "ask" }
/** The open rule found a set that must go aside, closed every handle of its own on it, and renamed nothing (OpenRuleOptions.setAside). */
export class IndexSetAsideOwed extends Error { why: QuarantineCause; constructor(why: QuarantineCause) { super(`MEMORY_INDEX_SETASIDE_OWED:${why}`); this.why = why; } }

/** Open rule steps 0-2, synchronous: the whole set checked, connections in I3 order, pragmas, file_id, the stop. The verdict is `stopped`,
 * or `unresolved` (open_check_owed) until `await wal.openCheck()` runs steps 3-10. Any failure before the rule passes exits without
 * closing a connection (walTestHooks.exit in tests). A damaged file is closed (writable, then the guard), quarantined as a set and rebuilt. */
export function openIndexWal(indexPath: string, opts: OpenRuleOptions & { charge: ChargeTransport }): OpenedIndexWal {
  return openRule(indexPath, opts, false);
}

/** r3.2.8 1.2: the marker read is PRESENCE. Present (any content: valid, torn, zero length, unreadable, or an lstat error other than
 * ENOENT) means stopped; the body is advisory: kind when it reads "ok" and names a write kind, else "unknown"; seq when an integer, else -1. */
export function readStopMarker(indexPath: string): { kind: StopKind; seq: number; fileId: string; reason?: unknown } | null {
  if (!stopMarkerPresent(indexPath)) return null;
  const side = readSidecar(indexPath, "-walstop");
  if (side.state !== "ok" || side.value === null || typeof side.value !== "object") return { kind: "unknown", seq: -1, fileId: "unknown" };
  const { kind, seq, fileId, reason } = side.value as { kind?: unknown; seq?: unknown; fileId?: unknown; reason?: unknown };
  return { kind: typeof kind === "string" && ALL_WAL_KINDS.has(kind) ? kind as WalKind : "unknown", seq: Number.isInteger(seq) ? Number(seq) : -1,
    fileId: typeof fileId === "string" ? fileId : "unknown", reason };
}

/** G5: the geometry the write envelope (G1, G2) assumes, checked on the writable connection after quick_check: page_size 4,096, auto_vacuum 0
 * (NONE), index_meta at most META_KEY_LIMIT rows (a missing index_meta counts as 0) and every present key in META_KEYS. Anything else throws
 * IndexDamagedError("geometry:..."), which takes the damaged-file branch of openRule: quarantine and rebuild (neither pragma can be changed
 * in place on a WAL file). */
export function checkGeometry(db: DatabaseSync): void {
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
  if (pageSize !== 4096) throw new IndexDamagedError(`geometry:page_size=${pageSize}`);
  const autoVacuum = Number(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum);
  if (autoVacuum !== 0) throw new IndexDamagedError(`geometry:auto_vacuum=${autoVacuum}`);
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='index_meta'").get()) return;
  const keys = db.prepare("SELECT key FROM index_meta LIMIT ?").all(META_KEY_LIMIT + 1);
  if (keys.length > META_KEY_LIMIT) throw new IndexDamagedError(`geometry:index_meta_rows>${META_KEY_LIMIT}`);
  for (const row of keys) {
    const key = String(row.key);
    if (META_KEYS.has(key)) continue;
    // The retired-table reset owns these known keys, so geometry must let that file reach the reset.
    if (["posting_fts", "posting_mark_cursor", "postfts_below"].includes(key) && db.prepare(RETIRED_FTS_SQL).get()) continue;
    throw new IndexDamagedError(`geometry:index_meta_key=${key.slice(0, 64)}`);
  }
}

/** W5 (D-R4 1.3): one line and one counter per quarantine, the cause a code from the closed set. */
export const quarantineCounts: Record<QuarantineCause, number> = { quick_check: 0, geometry: 0, open_rise: 0, unrecorded: 0 };
function noteQuarantine(cause: QuarantineCause): void { quarantineCounts[cause]++; console.error(`MEMORY_INDEX_QUARANTINE cause=${cause}`); }
/** W5 (R6): a fresh file with no row beside a `<index>.corrupt-<digits>` set: the reason of that quarantine was never written. */
function asideSibling(indexPath: string): boolean {
  const prefix = `${basename(indexPath)}.corrupt-`;
  try { return readdirSync(dirname(indexPath)).some(entry => entry.startsWith(prefix) && /^\d+$/.test(entry.slice(prefix.length))); } catch { return false; }
}
function openRule(indexPath: string, opts: OpenRuleOptions, rebuilt: boolean, q?: QuarantineCause): OpenedIndexWal {
  // 0. the whole set; a stray member without its index file is removed.
  try { prepareIndexOpen(indexPath); } catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
  if (existsSync(indexPath) && (!lstatSync(indexPath).isFile() || lstatSync(indexPath).isSymbolicLink())) return exitNow(1);
  const header = dbHeaderWal(indexPath);
  if (header !== "wal" && walLength(indexPath) > 0) return unresolvedExit("db_header_not_wal_with_log");
  function replaceDamaged(cause: QuarantineCause): OpenedIndexWal {
    if (opts.setAside === "ask") throw new IndexSetAsideOwed(cause);
    try { quarantineIndex(indexPath); } catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
    noteQuarantine(cause);
    return openRule(indexPath, opts, true, cause);
  }
  const expectEntries = opts.expectEntries && !rebuilt && !opts.reset && !stopMarkerPresent(indexPath);
  // Switching an empty file to WAL would write its first page before the controller grants replacement.
  if (expectEntries && header === "empty" && existsSync(indexPath) && lstatSync(indexPath).size === 0) return replaceDamaged("quick_check");
  // 1. connections per I3.
  let writable: DatabaseSync, guard: DatabaseSync;
  try {
    if (header === "wal") {
      guard = openSqlite(indexPath, { readOnly: true, timeout: INDEX_OPEN_BUSY_MS });
      guard.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
      writable = openSqlite(indexPath, { timeout: INDEX_OPEN_BUSY_MS });
    } else {
      writable = openSqlite(indexPath, { timeout: INDEX_OPEN_BUSY_MS });
      // G5: a new file (no page yet) takes its geometry before WAL; neither pragma can be changed in place on a WAL file afterwards.
      if (Number(writable.prepare("PRAGMA page_count").get()?.page_count) === 0) writable.exec("PRAGMA page_size=4096; PRAGMA auto_vacuum=NONE");
      if (String(writable.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode) !== "wal") throw new Error("MEMW_NOT_WAL");
      guard = openSqlite(indexPath, { readOnly: true, timeout: INDEX_OPEN_BUSY_MS });
      guard.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
      if (String(guard.prepare("PRAGMA journal_mode").get()?.journal_mode) !== "wal") throw new Error("MEMW_GUARD_NOT_WAL");
    }
  } catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
  try {
    checkIndex(writable); walTestHooks.geometry?.(writable, rebuilt); checkGeometry(writable);
    if (expectEntries && (!writable.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='entries'").get() ||
        !writable.prepare("SELECT 1 FROM entries LIMIT 1").get()) && readMeta(writable, "wal_over_stop") === null) {
      throw new IndexDamagedError("empty index");
    }
  }
  catch (error) {
    // Loop guard (G5): this whole branch runs once per start. A rebuilt file that still fails (quick_check or geometry) exits and is never
    // quarantined a second time.
    if (rebuilt || !indexDamaged(error)) return exitNow(1);
    // r3.2.6 A1'c: writable first, the read-only guard last (no close checkpoint), then the whole set aside (the stop marker stays at
    // its live name), then a fresh file.
    // W5 (D-R4 1.3, R6): the cause is a code from the closed set, written in the fresh file's first wal_check row
    const cause: QuarantineCause = /^MEMORY_INDEX_DAMAGED:geometry:/.test(String((error as Error)?.message)) ? "geometry" : "quick_check";
    try { writable.close(); guard.close(); } catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
    return replaceDamaged(cause);
  }
  try {
    writable.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA journal_size_limit=0; PRAGMA cache_spill=OFF; PRAGMA wal_autocheckpoint=0;");
  } catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
  const pageSize = Number(writable.prepare("PRAGMA page_size").get()?.page_size);
  // 2. file_id, wal_over_stop, wal_check, -walstop.
  let fileIdText: string | null, stopText: string | null, checkText: string | null, metaReady: boolean;
  try {
    fileIdText = readMeta(writable, "file_id"); stopText = readMeta(writable, "wal_over_stop"); checkText = readMeta(writable, "wal_check");
    metaReady = Boolean(writable.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='index_meta'").get());
  } catch { return unresolvedExit("meta_unreadable"); }
  const storedId = parseFileId(fileIdText), newest = parseWalCheck(checkText);
  if (storedId === "bad") return unresolvedExit("file_id_unreadable");
  if (newest === "bad") return unresolvedExit("wal_check_unreadable");
  const fileId = storedId ?? randomFileId();
  // (a reset's own set-aside, opts.reset / ignoreMarker, is not a quarantine: Opus r4 review M2)
  if(!rebuilt&&!opts.reset&&!opts.ignoreMarker&&q===undefined&&newest===null&&storedId===null&&asideSibling(indexPath))q="unrecorded";
  const wal = new IndexWalWriter(writable, guard, indexPath, { fileId, fileIdStored: storedId !== null, pageSize, seq: newest?.seq ?? 0, metaReady, charge: opts.charge,
    open: { storedId, newest, attemptSide: readSidecar(indexPath, "-walattempt") }, q });
  // W5 (D-R4 1.2-1.3, memv2-D index-debt-ceiling.ts): quick_check and the geometry passed above. The log is classified once, before any
  // copy: no wal_check row is never damage (HU/HO by size: the open check copies it, under the one index-debt grant when it is more than a
  // background ticket copies). Only a log past the hard line (C, or the newest row's base + reserve) that the -shm proves, too large for one background
  // copy, is set aside (the T18 shape), with its cause written in the fresh file's first row. A log over C (D4/U3) is left to the open
  // check's stepZero, which stops it in place before any copy (a stop is not a quarantine); everything else to steps 3-10.
  // Q9: controller oweReceiptsToNewIndex replays memory_records via durable projection receipts after rebuilt=true.
  if(helperEnforced()&&!rebuilt){
    const H=readWalHeader(indexPath),shm=wal.walMark();
    const c=classifyIndexLog({shm:shm&&shm.mxFrame>=shm.nBackfill?shm:null,header:H?{valid:H.valid,id:H.valid?H.id:null}:null,walBytes:walSize(indexPath),row:newest,cBytes:MEMW_C_BYTES,page:indexDebtPage(),sameGeneration});
    if(c.state==="DM"&&c.why==="open_rise_over"){
      try{wal.closeForQuarantine();if(opts.setAside==="ask")throw new IndexSetAsideOwed("open_rise");quarantineIndex(indexPath);}catch(error){if(error instanceof BgDeferred||error instanceof BgRefused||error instanceof IndexSetAsideOwed)throw error;return exitNow(1);}
      noteQuarantine("open_rise");
      return openRule(indexPath,opts,true,"open_rise");
    }
  }
  const out = (verdict: OpenVerdict): OpenedIndexWal => ({ writable, guard, verdict, wal, rebuilt });
  // The marker binds whoever wrote it (r3.2.8 point 1): no identity check, no unlink, no repair. Only the reset's fresh open ignores it.
  const marker = opts.ignoreMarker ? null : readStopMarker(indexPath);
  if (stopText !== null || marker !== null) {
    if (marker === null && opts.reset && !rebuilt && !stopMarkerPresent(indexPath)) { // a marker on disk (ignoreMarker read it as absent) is never trigger B
      // Trigger B (r3.2.8 3.2.4): a reset start, stopped by index_meta with no marker. The damaged-file branch: writable first, the
      // read-only guard last (no close checkpoint), then the writer's -shm reader (closeForQuarantine: every handle on the set is closed
      // before any rename), the whole set aside, a fresh file (which then records the reset).
      walTestHooks.triggerB?.(wal);
      try { wal.closeForQuarantine(); quarantineIndex(indexPath); } catch (error) { if(error instanceof BgDeferred||error instanceof BgRefused)throw error; return exitNow(1); }
      return openRule(indexPath, opts, true);
    }
    let kind: StopKind = marker?.kind ?? "unknown", seq = marker?.seq ?? -1, reason = "stopped";
    let row: { kind?: unknown; seq?: unknown; fileId?: unknown; reason?: unknown } | null = null;
    try { if (stopText !== null) row = JSON.parse(stopText); } catch { /* the marker still binds */ }
    if (marker !== null) {
      if (marker.fileId === storedId?.toString() && (marker.reason === RETIRED_FTS_STOP ||
          (row?.fileId === marker.fileId && row?.seq === marker.seq && row?.reason === RETIRED_FTS_STOP))) reason = RETIRED_FTS_STOP;
    } else if (row) {
      if (typeof row.kind === "string" && ALL_WAL_KINDS.has(row.kind)) kind = row.kind as WalKind;
      if (Number.isInteger(row.seq)) seq = Number(row.seq);
    }
    wal.markStopped(kind, seq, reason);
    return out({ state: "stopped", reason, fileId: storedId, seq });
  }
  return out({ state: "unresolved", reason: "open_check_owed" });
}

/** S18: the open rule before a downgrade. Stopped: nothing written. Pass: wal_check/verified_through deleted in their own txn, then the
 * TRUNCATE, then the permitted in-process close (writable first, then the guard and the -shm reader), then -walok and -walattempt unlinked. A pass never has a stop marker
 * (a present marker is a stopped verdict), and the downgrade never removes one. */
export async function runOpenRuleForDowngrade(indexPath: string, opts: { charge?: ChargeTransport } = {}): Promise<OpenVerdict> {
  // The downgrade runs with the app stopped: no controller budget to charge, so the charge is granted locally unless a transport is given.
  const opened = openIndexWal(indexPath, { charge: opts.charge ?? grantAll }), wal = opened.wal as IndexWalWriter;
  const verdict = opened.verdict.state === "stopped" ? opened.verdict : await wal.openCheck();
  if (verdict.state !== "writable") { wal.closeForQuarantine(); return verdict; }
  const db = opened.writable;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='index_meta'").get()) db.exec("DELETE FROM index_meta WHERE key IN ('wal_check','verified_through')");
    db.exec("COMMIT");
  } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); wal.closeForQuarantine(); throw error; }
  const truncated = await wal.chargedTruncateForDowngrade();
  wal.closeForQuarantine();
  if (truncated) for (const suffix of ["-walok", "-walattempt"]) { try { unlinkSync(`${indexPath}${suffix}`); } catch { /* absent */ } }
  return truncated ? verdict : { state: "unresolved", reason: "downgrade_truncate_busy" };
}
