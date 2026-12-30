// SPDX-License-Identifier: AGPL-3.0-or-later
// The bot's saved browser session, split so a relaunch answers at once.
//
// Pinned agent-browser 0.36.0 restores a saved session at launch (cli/src/native/state.rs
// load_state): cookies in one call, then a real Page.navigate to EVERY saved origin that
// has localStorage or sessionStorage, with a 500 ms sleep each, all before the first
// command answers. A used profile holds many origins, so N x (navigate + 0.5 s) ran past
// the 20 s command bound and could pass the 60 s start bound too.
//
// Before the engine starts, Murage moves the per-origin storage out of the engine's state
// file into its own store beside it, leaving the cookies. The engine then restores only
// the cookies at launch (one call). Each origin's storage goes back the first time the
// bot goes there (browser-native-relay.ts), once per engine run.
//
// The engine's next save (at its idle exit) holds the cookies and the storage of every
// origin it visited. At the next launch that save is merged in: an origin in the save
// replaces Murage's copy; an origin visited this run (restored by Murage, or reached by the
// owner) but missing from the save was emptied by the site (a sign-out), so Murage's copy
// goes too; any other origin was never opened this run and is kept. An origin not seen for
// 90 days is forgotten, and the store keeps at most the 500 most recently seen. The engine itself only ever kept what it visited
// in its last run, so this keeps more of the bot's sign-ins, never fewer.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { renameWithRetry, syncDirectory, writeFileAtomic } from "./atomic.ts";
import type { AgentBrowserSpec } from "./browser-engine.ts";
import { assertFileWriteAdmission } from "./read-only-start.ts";

/** What the store needs of a browser spec: the environment that names the session, its key and its home.
 * `limits` (the Cloud launcher's step) bounds what one call may read: each file, and all files together. A file
 * over either bound is refused (RestoreInputTooLarge), never read in part and never treated as empty. */
export type RestoreSpec = Pick<AgentBrowserSpec, "env"> & { limits?: { fileBytes: number; totalBytes: number } };

/** A saved-session file over the caller's size bound. Thrown, never swallowed: the store is then left as it is. */
export class RestoreInputTooLarge extends Error {
  override name = "RestoreInputTooLarge";
}
/** What one call may still read, when the caller bounds it. */
type ReadBudget = { file: number; left: number } | undefined;
const budgetOf = (spec: RestoreSpec): ReadBudget => spec.limits && { file: spec.limits.fileBytes, left: spec.limits.totalBytes };

export type StorageEntry = { name: string; value: string };
export type OriginStorage = { localStorage: StorageEntry[]; sessionStorage: StorageEntry[] };
type EngineOrigin = { origin?: unknown; localStorage?: unknown; sessionStorage?: unknown };
/** One origin in Murage's store, with when it was last seen (merged in, restored or reached by the owner). */
type StoredOrigin = OriginStorage & { seenAt: number };
type Sidecar = {
  version: 1;
  origins: Record<string, StoredOrigin>;
  /** Origins visited during the current engine run: restored by Murage, or reached by the owner. */
  visited: string[];
  /** sha256 of the engine state file Murage last wrote: unchanged means the engine has not saved since. */
  written: string;
};

/** Murage's half of the store. Not a name the engine reads: it matches `<session>-*.json[.enc]` only. */
const SIDECAR_SUFFIX = ".murage-storage.enc";
/** An origin not seen for this long is forgotten. */
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
/** The store keeps at most this many origins, the most recently seen. */
const MAX_ORIGINS = 500;

// The engine's own file encryption (state.rs encrypt_data): AES-256-GCM, key = sha256(key text),
// a 12-byte nonce first, the 16-byte tag last.
function keyOf(text: string) { return createHash("sha256").update(text, "utf8").digest(); }
export function encryptEngineData(data: Buffer, key: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyOf(key), nonce);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}
export function decryptEngineData(data: Buffer, key: string): Buffer {
  if (data.length < 12 + 16 + 1) throw new Error("Saved browser state is too short");
  const decipher = createDecipheriv("aes-256-gcm", keyOf(key), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([decipher.update(data.subarray(12, data.length - 16)), decipher.final()]);
}

/** Where the engine keeps saved sessions: `~/.agent-browser/sessions` (state.rs get_sessions_dir).
 * Its home comes from `dirs` 5, which reads HOME on macOS and Linux and the profile folder on
 * Windows, so Windows also looks in the server's own profile folder. */
export function engineSessionDirs(spec: RestoreSpec): string[] {
  const dirs = [spec.env.HOME, spec.env.USERPROFILE, process.platform === "win32" ? homedir() : undefined]
    .filter((home): home is string => !!home).map(home => join(home, ".agent-browser", "sessions"));
  return [...new Set(dirs)];
}

/** Only "it does not exist" means there is nothing. Any other refusal (a virus scan, a full handle table, a bad
 * sector) says nothing about what is stored, so it is thrown: the caller leaves the store alone and asks again next time. */
const absent = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** The file the engine restores at launch: the newest `<session>-*.json` or `.json.enc` (state.rs find_auto_state_file). */
export function newestEngineState(dir: string, session: string): string | undefined {
  let best: { path: string; at: number } | undefined;
  let names: string[];
  try { names = readdirSync(dir); } catch (error) { if (absent(error)) return undefined; throw error; }
  for (const name of names) {
    if (!name.startsWith(`${session}-`) || !(name.endsWith(".json") || name.endsWith(".json.enc"))) continue;
    const path = join(dir, name);
    let at: number;
    try { at = statSync(path).mtimeMs; } catch (error) { if (absent(error)) continue; throw error; }
    if (!best || at > best.at) best = { path, at };
  }
  return best?.path;
}

/** The engine saves by renaming its last good file to `<name>.previous`, then the new one into place, then removing the
 * old one (state.rs promote_auto_state_candidate). Cut between the two renames, only `.previous` is left, which neither
 * the engine nor newestEngineState reads: it gets its own name back, as the engine does itself when the second rename
 * fails. A file already in place is the newer one and is never replaced. Only while no engine runs. */
function putBackPrevious(dir: string, session: string, key: string, budget: ReadBudget) {
  const recovered = new Map<string, Buffer>();
  let names: string[];
  try { names = readdirSync(dir); } catch (error) { if (absent(error)) return recovered; throw error; }
  for (const name of names) {
    if (!name.startsWith(`${session}-`) || !name.endsWith(".json.enc.previous")) continue;
    const path = join(dir, name.slice(0, -".previous".length));
    try { lstatSync(path); continue; } catch (error) { if (!absent(error)) throw error; }
    // Older releases reused partition names. Only a split save records its partition-derived session inside the ciphertext.
    const previous = join(dir, name);
    if (!lstatSync(previous).isFile()) continue;
    const bytes = readBounded(previous, budget);
    try {
      if ((decode(path, bytes, key) as { murageSession?: unknown } | null)?.murageSession !== session) continue;
    } catch { continue; }
    assertFileWriteAdmission(path);
    renameWithRetry(previous, path);
    // Charge each file once against the launcher's total read limit.
    recovered.set(path, budget ? Buffer.from(bytes) : bytes);
  }
  return recovered;
}

function entries(value: unknown): StorageEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is StorageEntry => !!item && typeof item.name === "string" && typeof item.value === "string")
    .map(({ name, value }) => ({ name, value }));
}
/** The file's bytes, refused over the budget: the size is checked on the open file, and no more than the
 * bound is ever read even if the file grows meanwhile. */
function readBounded(path: string, budget: ReadBudget): Buffer {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const cap = budget ? Math.min(budget.file, budget.left) : size;
    if (budget && size > cap) throw new RestoreInputTooLarge("Saved browser state is over its size bound");
    const bytes = Buffer.alloc(budget ? cap + 1 : size);
    let length = 0;
    for (;;) {
      if (length === bytes.length) break;
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (budget && length > cap) throw new RestoreInputTooLarge("Saved browser state is over its size bound");
    if (budget) budget.left -= length;
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}
/** What the bytes of a saved file say. Throws only when they cannot be understood: reading them comes before. */
function decode(path: string, bytes: Buffer, key: string): unknown {
  return JSON.parse(path.endsWith(".enc") ? decryptEngineData(bytes, key).toString("utf8") : bytes.toString("utf8"));
}
function writeJson(path: string, key: string, value: unknown): Buffer {
  const text = Buffer.from(JSON.stringify(value, null, 2), "utf8");
  const bytes = path.endsWith(".enc") ? encryptEngineData(text, key) : text;
  // syncDir: the rename itself survives a power cut too (atomic.ts, opt-in for this store only).
  writeFileAtomic(path, bytes, { mode: 0o600, syncDir: true });
  return bytes;
}
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const emptySidecar = (): Sidecar => ({ version: 1, origins: {}, visited: [], written: "" });
/** The store on disk: an empty one only when the file does not exist, "unreadable" when its content cannot be
 * understood. A file that could not be read, or is over the size bound, throws: it is left as it is. */
function readSidecar(path: string, key: string, now: number, budget?: ReadBudget): Sidecar | "unreadable" {
  let bytes: Buffer;
  try { bytes = readBounded(path, budget); } catch (error) { if (absent(error)) return emptySidecar(); throw error; }
  let value: (Partial<Sidecar> & { restored?: unknown }) | null;
  try { value = decode(path, bytes, key) as typeof value; } catch { return "unreadable"; }
  if (!value || value.version !== 1 || !value.origins || typeof value.origins !== "object") return "unreadable";
  const origins: Record<string, StoredOrigin> = {};
  for (const [origin, storage] of Object.entries(value.origins)) {
    // A copy written before seenAt existed counts as seen now.
    const seenAt = typeof storage?.seenAt === "number" && Number.isFinite(storage.seenAt) ? storage.seenAt : now;
    origins[origin] = { localStorage: entries(storage?.localStorage), sessionStorage: entries(storage?.sessionStorage), seenAt };
  }
  // `restored` is the list's earlier name.
  const visited: unknown = value.visited ?? value.restored;
  return { version: 1, origins, visited: Array.isArray(visited) ? visited.filter((o): o is string => typeof o === "string") : [], written: typeof value.written === "string" ? value.written : "" };
}
/** A store nobody can understand is kept beside the new one, never written over. The name keeps the store's ending
 * (the credential rules cover it) and does not start with the session (the engine and the Cloud size bound pass it by). */
function keepAside(path: string, now: number): void {
  const aside = join(dirname(path), `unreadable-${now}-${basename(path)}`);
  assertFileWriteAdmission(aside);
  renameWithRetry(path, aside);
}

/** Forgets origins not seen for MAX_AGE_MS, then all but the MAX_ORIGINS most recently seen. Returns how many went. */
function prune(sidecar: Sidecar, now: number): number {
  let dropped = 0;
  for (const [origin, stored] of Object.entries(sidecar.origins)) {
    if (now - stored.seenAt > MAX_AGE_MS) { delete sidecar.origins[origin]; dropped++; }
  }
  const kept = Object.entries(sidecar.origins);
  if (kept.length > MAX_ORIGINS) {
    kept.sort((a, b) => b[1].seenAt - a[1].seenAt);
    for (const [origin] of kept.slice(MAX_ORIGINS)) { delete sidecar.origins[origin]; dropped++; }
  }
  return dropped;
}

/** An address's origin as the browser names it (`location.origin`), or undefined for none. */
export function originOf(address: string): string | undefined {
  try { const url = new URL(address); return /^https?:$/u.test(url.protocol) && url.origin !== "null" ? url.origin : undefined; } catch { return undefined; }
}

export interface RestoreSession {
  /** Origins holding saved storage at this launch. */
  readonly origins: number;
  /** True while some saved origin has not gone back into the browser yet. */
  waiting(): boolean;
  /** The saved storage for an origin not restored this run yet. */
  pending(origin: string): OriginStorage | undefined;
  /** This origin's storage is back in the browser: never again this run. */
  restored(origin: string): void;
  /** The owner reached this origin themselves: what they did there wins, so Murage restores nothing over it. */
  passed(origin: string): void;
  /** One attempt to put this origin's storage back failed (its pages land elsewhere): no more tries this run.
   * Its saved copy stays for the next run. */
  abandoned(origin: string): void;
}

/** The restore session over origins held in memory. `visit` records that an origin is back in the browser
 * (or was reached by the owner): the caller says where that is kept. */
export function restoreSessionOf(origins: Map<string, OriginStorage>, visit: (origin: string) => void): RestoreSession {
  return {
    origins: origins.size,
    waiting: () => origins.size > 0,
    pending: (origin) => origins.get(origin),
    restored: (origin) => { origins.delete(origin); visit(origin); },
    passed: (origin) => { origins.delete(origin); visit(origin); },
    abandoned(origin) { origins.delete(origin); },
  };
}

/** This run visited the origin: noted in the store, so the next merge drops it if the engine's save no longer
 * holds it, and its last-seen time moves on (which keeps it from the age and count pruning). True when the
 * store changed and needs writing: a repeat visit that only moves `seenAt` is saved too. */
function noteVisit(sidecar: Sidecar, origin: string, now: number): boolean {
  const stored = sidecar.origins[origin];
  const seen = !!stored && stored.seenAt !== now;
  if (stored) stored.seenAt = now;
  if (sidecar.visited.includes(origin)) return seen;
  sidecar.visited.push(origin);
  return true;
}

type Prepared = { origins: Map<string, OriginStorage>; cookies: number; visit: (origin: string) => void };

/** Split the saved session before the engine starts (no daemon is running). Returns what the engine
 * run needs, or undefined when this browser keeps no saved state. */
function prepareStore(spec: RestoreSpec, log: (line: string) => void, strict = false): Prepared | undefined {
  const session = spec.env.AGENT_BROWSER_RESTORE;
  const key = spec.env.AGENT_BROWSER_ENCRYPTION_KEY;
  if (!session || !key || spec.env.AGENT_BROWSER_RESTORE_SAVE !== "auto") return undefined;
  const started = Date.now();
  const dirs = engineSessionDirs(spec);
  // The Windows fallback is shared across installations. A matching name there proves no ownership.
  const budget = budgetOf(spec);
  const recovered = spec.env.HOME ? putBackPrevious(join(spec.env.HOME, ".agent-browser", "sessions"), session, key, budget) : undefined;
  let dir = dirs.find(candidate => newestEngineState(candidate, session));
  dir ??= dirs.find(candidate => existsSync(join(candidate, `${session}${SIDECAR_SUFFIX}`)));
  if (!dir) return undefined;
  const sidecarPath = join(dir, `${session}${SIDECAR_SUFFIX}`);
  const stored = readSidecar(sidecarPath, key, started, budget);
  if (stored === "unreadable") {
    keepAside(sidecarPath, started);
    log("[browser] restore store could not be understood; it is kept aside and a new one is started");
  }
  const sidecar = stored === "unreadable" ? emptySidecar() : stored;
  const enginePath = newestEngineState(dir, session);
  let cookies = 0;
  let pruned = 0;
  let wrote = false;
  if (enginePath) {
    let read: { bytes: Buffer; value: unknown } | undefined;
    const bytes = recovered?.get(enginePath) ?? readBounded(enginePath, budget);
    // An engine file Murage cannot understand is left exactly as it is; the engine reports it itself.
    // A fixed phrase only: a parse error's message can quote the file, which holds sign-ins.
    try { read = { bytes, value: decode(enginePath, bytes, key) }; } catch {
      log("[browser] saved session could not be read; the engine restores it as before");
    }
    const state = read?.value as { cookies?: unknown; origins?: unknown } | null | undefined;
    if (read && state && typeof state === "object" && Array.isArray(state.cookies)) {
      cookies = state.cookies.length;
      if (digest(read.bytes) !== sidecar.written) {
        // The engine saved since Murage last wrote this file: take in what it saved.
        const saved = new Set<string>();
        for (const item of Array.isArray(state.origins) ? state.origins as EngineOrigin[] : []) {
          if (typeof item?.origin !== "string") continue;
          const storage = { localStorage: entries(item.localStorage), sessionStorage: entries(item.sessionStorage) };
          if (!storage.localStorage.length && !storage.sessionStorage.length) continue;
          sidecar.origins[item.origin] = { ...storage, seenAt: started };
          saved.add(item.origin);
        }
        // Visited this run, then missing from the engine's save: the site emptied it.
        for (const origin of sidecar.visited) if (!saved.has(origin)) delete sidecar.origins[origin];
      }
      sidecar.visited = [];
      pruned = prune(sidecar, started);
      const split = { ...state, origins: [], murageSession: session };
      // The new file's digest is recorded first, so a stop between the two writes only repeats the merge.
      const text = Buffer.from(JSON.stringify(split, null, 2), "utf8");
      const bytes = enginePath.endsWith(".enc") ? encryptEngineData(text, key) : text;
      sidecar.written = digest(bytes);
      writeJson(sidecarPath, key, sidecar);
      writeFileAtomic(enginePath, bytes, { mode: 0o600, syncDir: true });
      wrote = true;
    }
  } else sidecar.visited = [];
  // strict (the Cloud launcher's step): a failed save is the step's failure, never a quiet success.
  const save = () => { try { writeJson(sidecarPath, key, sidecar); } catch (error) { if (strict) throw error; log(`[browser] restore store could not be saved (${(error as Error).message})`); } };
  if (!wrote) { pruned = prune(sidecar, started); if (pruned) save(); }
  if (pruned) log(`[browser] restore store: dropped ${pruned} origins not seen in 90 days or past the ${MAX_ORIGINS} most recently seen`);
  const origins = new Map(Object.entries(sidecar.origins).map(([origin, { localStorage, sessionStorage }]) => [origin, { localStorage, sessionStorage }]));
  log(`[browser] restore store: ${origins.size} origins with saved storage, ${cookies} cookies; the engine restores the cookies at launch and each origin's storage on the bot's first visit (prepared in ${Date.now() - started} ms)`);
  return { origins, cookies, visit: (origin) => { if (noteVisit(sidecar, origin, Date.now())) save(); } };
}

/** Split the saved session before the engine starts (no daemon is running). Returns the
 * restore session for this engine run, or undefined when this browser keeps no saved state. */
export function prepareBrowserRestore(spec: RestoreSpec, log: (line: string) => void = line => console.log(line)): RestoreSession | undefined {
  const prepared = prepareStore(spec, log);
  return prepared && restoreSessionOf(prepared.origins, prepared.visit);
}

/** The saved storage an engine run still has to put back, for a caller that runs the split elsewhere
 * (the Cloud launcher runs it as the browser user and hands this back). */
export type RestoreSnapshot = { origins: Record<string, OriginStorage>; cookies: number };
/** Splits (strictly: a failed write throws). */
export function prepareBrowserRestoreSnapshot(spec: RestoreSpec, log: (line: string) => void): RestoreSnapshot | undefined {
  const prepared = prepareStore(spec, log, true);
  return prepared && { origins: Object.fromEntries(prepared.origins), cookies: prepared.cookies };
}

/** The store's file for this browser, or undefined when it keeps none. */
function sidecarFor(spec: RestoreSpec): { path: string; key: string } | undefined {
  const session = spec.env.AGENT_BROWSER_RESTORE;
  const key = spec.env.AGENT_BROWSER_ENCRYPTION_KEY;
  if (!session || !key || spec.env.AGENT_BROWSER_RESTORE_SAVE !== "auto") return undefined;
  const dirs = engineSessionDirs(spec);
  let dir = dirs.find(candidate => newestEngineState(candidate, session));
  dir ??= dirs.find(candidate => existsSync(join(candidate, `${session}${SIDECAR_SUFFIX}`)));
  return dir ? { path: join(dir, `${session}${SIDECAR_SUFFIX}`), key } : undefined;
}

/** What the current engine run still has to put back, read without changing anything: every stored origin not
 * visited since the last split. For a caller that rejoins a run already under way (the Cloud relay after a
 * browser host restarted on its own); the split itself happened when that host started. */
export function readBrowserRestoreSnapshot(spec: RestoreSpec): RestoreSnapshot | undefined {
  const found = sidecarFor(spec);
  if (!found || !existsSync(found.path)) return undefined;
  const sidecar = readSidecar(found.path, found.key, Date.now(), budgetOf(spec));
  if (sidecar === "unreadable") return { origins: {}, cookies: 0 };
  const visited = new Set(sidecar.visited);
  const origins: Record<string, OriginStorage> = {};
  for (const [origin, { localStorage, sessionStorage }] of Object.entries(sidecar.origins)) if (!visited.has(origin)) origins[origin] = { localStorage, sessionStorage };
  return { origins, cookies: 0 };
}

/** Records, in the store on disk, that this run visited the origin (what `RestoreSession.restored` does in place).
 * False when this browser keeps no store. A store that cannot be saved throws: the caller must know the mark
 * was lost (a lost mark keeps storage a sign-out should have removed). */
export function markBrowserRestoreVisited(spec: RestoreSpec, origin: string): boolean {
  const found = sidecarFor(spec);
  if (!found) return false;
  const now = Date.now();
  const sidecar = readSidecar(found.path, found.key, now, budgetOf(spec));
  if (sidecar === "unreadable") throw new Error("Saved browser storage could not be understood");
  if (noteVisit(sidecar, origin, now)) writeJson(found.path, found.key, sidecar);
  return true;
}

/** Removes everything saved for one browser session: the engine's file, its last good copy and a save cut short (in
 * `.tmp`), Murage's store, a store kept aside. Only names of exactly this session (no session's name is another one's
 * beginning, see browserSessionId), and never through a link: a folder reached through one that holds such a file is
 * refused. Only while no engine of this session runs. Any refusal throws; asking again goes on where it stopped. */
export function removeSavedSession(dataDir: string, home: string, session: string): void {
  if (!/^murage-[0-9a-f]{32}$/u.test(session)) throw new Error("Not a saved browser session");
  const aside = new RegExp(`^unreadable-\\d+-${session}\\.murage-storage\\.enc$`, "u");
  if (process.platform === "win32") console.warn("[browser] Files in the shared sessions folder are left alone because they may belong to another installation");
  const sessions = join(home, ".agent-browser", "sessions");
  for (const dir of [sessions, join(sessions, ".tmp")]) {
    let names: string[];
    try { names = readdirSync(dir); } catch (error) { if (absent(error)) continue; throw error; }
    names = names.filter(name => name.startsWith(`${session}-`) || name.startsWith(`${session}.`) || aside.test(name));
    if (!names.length) continue;
    if (realpathSync(dir) !== join(realpathSync(dataDir), relative(dataDir, dir))) throw new Error("The saved browser session is behind a link");
    for (const name of names) {
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) continue;
      assertFileWriteAdmission(path);
      unlinkSync(path);
    }
    // The caller forgets the deletion next: the names are gone for good before that.
    syncDirectory(dir, process.platform, true);
  }
}

/** The script that puts one origin's storage back, run on a page of that origin. It does
 * nothing on any other origin, and answers with a word the caller looks for. */
export function restoreScript(origin: string, storage: OriginStorage): string {
  return `(() => { const d = ${JSON.stringify({ origin, ...storage })};
  if (location.origin !== d.origin) return "murage-restore-elsewhere";
  let failed = 0;
  for (const e of d.localStorage) { try { localStorage.setItem(e.name, e.value); } catch { failed++; } }
  for (const e of d.sessionStorage) { try { sessionStorage.setItem(e.name, e.value); } catch { failed++; } }
  return failed ? "murage-restore-partial" : "murage-restore-done"; })()`;
}
