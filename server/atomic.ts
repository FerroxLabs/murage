// Durable, atomic file replace: write to a sibling temp file, fsync it, then
// rename over the target. rename(2) is atomic on the same filesystem, so a
// crash or power loss mid-write can never leave a truncated file behind — a
// reader always sees either the complete old contents or the complete new
// ones. Without this, an interrupted writeFileSync produces half-written JSON
// that fails to parse on next boot and is silently treated as empty state.
import { atProcessExit } from "./process-exit.ts";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "./counted-fs.ts";
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { loadExclusionAddon, type ExclusionAddon } from "./engine-exclusion.ts";
import { registerTestHandle } from "./test-handle-registry.ts";
import { assertFileWriteAdmission, startWriteFailed } from "./read-only-start.ts";

// Windows refuses a rename onto an existing path while anything else holds a
// handle to either file, and a virus scanner or the search indexer opening a
// just-closed file for a few milliseconds is enough. It surfaces as EPERM,
// EACCES or EBUSY from a replacement that would succeed a moment later, and
// every caller treats a throw as a failed save. Only those codes, and only on
// Windows, are retried: on POSIX the same codes are a real permission or mount
// problem that a delay would hide without fixing. For normal file saves the wait is ~155 ms over
// six attempts, spent synchronously because every caller is a synchronous
// save path — and only ever on the Windows failure path.
const RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80] as const;
const RETRYABLE_WINDOWS_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export function isWindowsRenameBusy(error: unknown, platform = process.platform): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return platform === "win32" && typeof code === "string" && RETRYABLE_WINDOWS_RENAME_CODES.has(code);
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* blocking wait not allowed on this thread: retry at once */
  }
}

/** Rename `from` over `to`, retrying only a transient Windows refusal.
 * `rename`, `platform` and `sleep` are injectable for tests: no portable way
 * exists to make a real filesystem produce a transient EPERM on demand. */
export function renameWithRetry(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
  platform: NodeJS.Platform = process.platform,
  sleep: (ms: number) => void = sleepSync,
  delays: readonly number[] = RENAME_RETRY_DELAYS_MS,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined || !isWindowsRenameBusy(error, platform)) {
        throw error;
      }
      sleep(delay);
    }
  }
}

/** Completed atomic writes per path in this process. A test seam: it is how a
 * store test counts file rewrites without spying on the filesystem. */
const atomicWriteCounts = new Map<string, number>();
export function atomicWriteCount(path: string): number { return atomicWriteCounts.get(path) ?? 0; }

// A filesystem that cannot sync a directory says so with one of these; the file itself is already synced.
const DIRECTORY_SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]);

/** fsync the directory holding `path`, so the rename that put the file there survives a power loss too.
 * Windows cannot open a directory for fsync, so there it is skipped; a filesystem that refuses a directory
 * sync is skipped the same way. Any other failure (an I/O error) is thrown like a failed write.
 * ACCEPTED LIMIT (Sean, 2026-11-10): on Windows a power loss right after a write can lose the newest rename, because Windows
 * has no directory fsync. WhatsApp and Signal share this limit; it is stated in the design and in the channel settings text. */
export function syncParentDirectory(path: string, platform: NodeJS.Platform = process.platform): void {
  syncDirectory(dirname(path), platform, true);
}

/** Strict POSIX barrier for copied preservation trees: every open/fsync failure
 * must stop removal of the source. Windows retains the accepted directory-sync skip.
 * Only ordinary parent-directory writes opt into tolerating unsupported barriers. */
export function syncDirectory(path: string, platform: NodeJS.Platform = process.platform, allowUnsupported = false): void {
  if (platform === "win32") return;
  let fd: number;
  try { fd = openSync(path, "r"); }
  catch (error) { if (allowUnsupported && DIRECTORY_SYNC_UNSUPPORTED.has(String((error as { code?: unknown } | null)?.code))) return; throw error; }
  try { fsyncSync(fd); }
  catch (error) { if (!allowUnsupported || !DIRECTORY_SYNC_UNSUPPORTED.has(String((error as { code?: unknown } | null)?.code))) throw error; }
  finally { closeSync(fd); }
}


/** Like `syncParentDirectory`, but says what happened: "synced" when the directory really was fsynced, "unsupported" on Windows or a
 * filesystem that refuses a directory sync (nothing was made durable). An I/O error is thrown. The OUTSIDE-COMPACT barrier needs the
 * difference: a rename is only published on a "synced" directory. `syncParentDirectory` and its callers are unchanged. */
export function syncParentDirectoryStatus(path: string, platform: NodeJS.Platform = process.platform, windowsFlush?: (folder: string) => boolean): "synced" | "unsupported" {
  if (platform === "win32") return windowsFlush?.(dirname(path)) ? "synced" : "unsupported";
  let fd: number;
  try { fd = openSync(dirname(path), "r"); }
  catch (error) { if (DIRECTORY_SYNC_UNSUPPORTED.has(String((error as { code?: unknown } | null)?.code))) return "unsupported"; throw error; }
  try { fsyncSync(fd); return "synced"; }
  catch (error) { if (!DIRECTORY_SYNC_UNSUPPORTED.has(String((error as { code?: unknown } | null)?.code))) throw error; return "unsupported"; }
  finally { closeSync(fd); }
}

/** Opt-in for `syncParentDirectoryStatus` on Windows: flushes the folder itself through the native addon (a directory handle opened for
 * writing, FlushFileBuffers). True only when Windows reported the flush done; false without the addon or while the folder is held by
 * another program. An I/O error is thrown, as a refused fsync is elsewhere. */
export function flushWindowsFolder(folder: string, addon: Pick<ExclusionAddon, "openFile" | "handleSync" | "handleClose"> | null = loadExclusionAddon()): boolean {
  if (!addon?.openFile || !addon.handleSync || !addon.handleClose) return false;
  const handle = addon.openFile(folder, 4);
  if (handle === null) return false;
  try { addon.handleSync(handle); return true; }
  finally { addon.handleClose(handle); }
}

/** What a published name guarantees: "synced" the rename reached the disk (POSIX directory fsync, or the Windows write-through move);
 * "uncertain" the name is published but nothing proves the directory entry is durable (Windows without the native move, or a
 * filesystem that refuses a directory sync). Never "synced" without a real barrier. */
export type PublishDurability = "synced" | "uncertain";
export interface PublishDurableOptions { platform?: NodeJS.Platform; /** test seam: the native move; default is the packaged addon's export when present */ renameDurable?: ((from: string, to: string) => number) | null }

/** Renames `temp` onto `final` and says how durable the new name is. Windows: the addon's `renameDurable` (MoveFileExW
 * REPLACE_EXISTING|WRITE_THROUGH) when present; otherwise a plain rename plus a flush of the re-opened file, reported "uncertain". */
export function renameAndSyncParent(temp: string, final: string, options: PublishDurableOptions = {}): PublishDurability {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const native = options.renameDurable === undefined ? loadExclusionAddon()?.renameDurable?.bind(loadExclusionAddon()) : options.renameDurable;
    if (native) { native(temp, final); return "synced"; }
    renameSync(temp, final);
    try { const fd = openSync(final, "r+"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* the name is published; durability stays uncertain */ }
    return "uncertain";
  }
  renameSync(temp, final);
  return syncParentDirectoryStatus(final, platform) === "synced" ? "synced" : "uncertain";
}

/** `syncDir` (opt-in): also fsync the parent directory after the rename, for stores whose loss across a power
 * cut matters (the browser restore store). Off by default: every other caller keeps the file-only fsync. */
export type WriteFileAtomicOptions = { mode?: number; syncDir?: boolean; /** Opt-in custody protocols retain failed temporaries, including partial writes. */ keepFailedTemp?: boolean; rename?: (from: string, to: string) => void; /** Custom checked renames can own the retry schedule; do not nest two schedules. */ renameHandlesRetry?: boolean; platform?: NodeJS.Platform; /** test-only fault and order seams for the tmp file: open, write, fsync */ ops?: { open?: typeof openSync; write?: typeof writeFileSync; fsync?: typeof fsyncSync } };
export function writeFileAtomic(path: string, data: string | Uint8Array, options: WriteFileAtomicOptions = {}): void {
  // Boot tolerance, write authority: a read-only start writes no file in the data dir, whoever asks. Before the temp file exists.
  assertFileWriteAdmission(path);
  // The call keeps its own line: test fixtures (skill-switch crash/ingress, team-identities child) hook this exact text.
  try {
    writeFileAtomicInner(path, data, options);
  } catch (error) { startWriteFailed(error); throw error; }
  atomicWriteCounts.set(path, (atomicWriteCounts.get(path) ?? 0) + 1);
}

/** Whether `path` is a plain file (not a link) holding exactly `bytes`, with `mode` where POSIX modes are real. */
function holdsExactBytes(path: string, bytes: Buffer, mode: number | undefined, platform: NodeJS.Platform): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size !== bytes.length) return false;
    if (mode !== undefined && platform !== "win32" && (st.mode & 0o777) !== mode) return false;
    return readFileSync(path).equals(bytes);
  } catch { return false; }
}

/** FUIGO2BOT (1.0.20) r2: `writeFileAtomic` for a file that several bots' children share and may hold open (one
 *  engine home's config). Windows refuses a rename onto a file another process holds open, so a second bot's launch
 *  that rewrote the same bytes failed its turn with EPERM. A plain file that already holds exactly `data` is left
 *  alone (no temp, no rename), and a refused replace is accepted only when the file then holds exactly `data` (two
 *  first launches racing). Missing or different content is still written, or the refusal thrown. Returns whether it wrote. */
export function writeFileAtomicUnlessSame(path: string, data: string | Uint8Array, options: WriteFileAtomicOptions = {}): boolean {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  const platform = options.platform ?? process.platform;
  if (holdsExactBytes(path, bytes, options.mode, platform)) return false;
  try { writeFileAtomic(path, bytes, options); }
  catch (error) { if (holdsExactBytes(path, bytes, options.mode, platform)) return false; throw error; }
  return true;
}

function writeFileAtomicInner(path: string, data: string | Uint8Array, options: WriteFileAtomicOptions = {}): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | null = null;
  try {
    // Apply sensitive-file permissions to the temporary inode itself. The
    // final rename preserves them and never leaves a broader-permission
    // config file visible between the write and a later chmod.
    fd = (options.ops?.open ?? openSync)(tmp, "w", options.mode);
    (options.ops?.write ?? writeFileSync)(fd, data);
    (options.ops?.fsync ?? fsyncSync)(fd);
    closeSync(fd);
    fd = null;
    if (options.rename && options.renameHandlesRetry) options.rename(tmp, path);
    else renameWithRetry(tmp, path, options.rename, options.platform);
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best-effort cleanup */
      }
    }
    if (!options.keepFailedTemp) {
      try {
        unlinkSync(tmp);
      } catch {
        /* best-effort cleanup */
      }
    }
    throw e;
  }
  // After the try: the file is in place, so a failed directory sync never unlinks anything.
  if (options.syncDir) syncParentDirectory(path);
}

/** Owner state written by a release that passed no mode (or loosened by hand)
 * is tightened to 0600 on load, as upstream #1620 does for the registries.
 * Best effort: a file that cannot be tightened must never stop Murage from
 * loading, and its next save replaces it with a 0600 one anyway. Windows has
 * no POSIX mode bits. Returns whether the mode changed. */
export function tightenOwnerOnlyFile(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return false;
  try {
    // Only a plain file: a directory or link in a record's place is damaged
    // state for recovery to report, and chmod would follow a link.
    const stat = lstatSync(path);
    if (!stat.isFile() || (stat.mode & 0o077) === 0) return false;
    chmodSync(path, 0o600);
    return true;
  } catch {
    return false; /* absent, or not ours to change */
  }
}

// ── Coalesced writes ─────────────────────────────────────────────────────────
// A store that changes many times a second (an unread badge, a task switch)
// used to rewrite its whole file on every change. A coalesced write keeps only
// the LAST requested state per key and writes it at most once per window.
//
// Durability contract, stated plainly:
//  - The in-memory state is always the truth; callers never read the file back.
//  - The last state is written within COALESCE_WINDOW_MS, and synchronously on
//    flushCoalesced() (called before backups and snapshots), on process exit
//    and on SIGTERM. A graceful stop therefore never loses the final state.
//  - A hard crash (SIGKILL, power loss) between a change and its flush loses at
//    most about COALESCE_WINDOW_MS of changes. Only cosmetic state may be
//    deferred. Security, owner, consent and delivery records must keep using
//    writeFileAtomic directly (an immediate, durable write).
export const COALESCE_WINDOW_MS = 250;

interface PendingWrite { flush: () => void; timer: ReturnType<typeof setTimeout> | null }
const pendingWrites = new Map<string, PendingWrite>();
let exitHooksInstalled = false;

function installExitHooks(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  atProcessExit(() => { try { flushCoalesced(); } catch { /* exiting: nothing left to report to */ } });
  // Only when nothing else handles SIGTERM: the process owner's own handler
  // (index.ts) flushes through the exit hook above when it exits. Without any
  // handler the default action would kill the process before "exit" fires.
  if (process.listenerCount("SIGTERM") === 0) {
    const onTerm = () => {
      try { flushCoalesced(); } catch { /* best effort */ }
      process.removeListener("SIGTERM", onTerm);
      // Re-raise for the default action only when no handler was added since;
      // a later owner's handler already saw this signal and closes the process.
      if (process.listenerCount("SIGTERM") === 0) process.kill(process.pid, "SIGTERM");
    };
    process.on("SIGTERM", onTerm);
  }
}

/** Ask for `flush` to run once within the window. A later call for the same
 * key replaces the earlier closure (last value wins) without moving the timer,
 * so a steady stream of changes still reaches disk every window. */
export function scheduleCoalesced(key: string, flush: () => void, windowMs = COALESCE_WINDOW_MS): void {
  installExitHooks();
  const existing = pendingWrites.get(key);
  if (existing) {
    existing.flush = flush;
    if (!existing.timer) arm(key, existing, windowMs);
    return;
  }
  const entry: PendingWrite = { flush, timer: null };
  pendingWrites.set(key, entry);
  arm(key, entry, windowMs);
}

/** A failed deferred write stays pending (with no timer), so the next change,
 * an explicit flush, a backup or exit retries it instead of losing it. */
function arm(key: string, entry: PendingWrite, windowMs: number): void {
  entry.timer = setTimeout(() => {
    entry.timer = null;
    try {
      entry.flush();
      if (pendingWrites.get(key) === entry && !entry.timer) pendingWrites.delete(key);
    } catch (error) {
      console.error(`atomic: deferred write for ${key} failed; kept pending, retried on the next change, flush or exit`, error);
    }
  }, windowMs);
  entry.timer.unref?.();
}

/** Drop a pending write because the caller just wrote the same state now. */
export function cancelCoalesced(key: string): void {
  const entry = pendingWrites.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  pendingWrites.delete(key);
}

export function hasPendingCoalesced(key?: string): boolean { return key === undefined ? pendingWrites.size > 0 : pendingWrites.has(key); }

/** Run pending writes now (one key, or all). Every pending write is attempted;
 * the first failure is rethrown afterwards. */
export function flushCoalesced(key?: string): void {
  const keys = key === undefined ? [...pendingWrites.keys()] : pendingWrites.has(key) ? [key] : [];
  let failure: unknown;
  let failed = false;
  for (const k of keys) {
    const entry = pendingWrites.get(k);
    if (!entry) continue;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    pendingWrites.delete(k);
    try { entry.flush(); } catch (error) {
      // Still not on disk: keep it pending for the next attempt, and report.
      if (!pendingWrites.has(k)) pendingWrites.set(k, entry);
      if (!failed) { failed = true; failure = error; }
    }
  }
  if (failed) throw failure;
}

// Under vitest only: lets test cleanup flush this copy's deferred writes even after vi.resetModules() made it a stranger.
registerTestHandle("flush", () => { try { flushCoalesced(); } catch { /* a test that removed its own data dir has nothing left to write */ } });

/** writeFileAtomic, deferred and coalesced per path. `produce` runs at flush
 * time, so the bytes always reflect the newest state and are built once. */
export function writeFileCoalesced(path: string, produce: () => string | Uint8Array, options: { mode?: number } = {}): void {
  scheduleCoalesced(path, () => writeFileAtomic(path, produce(), options));
}
