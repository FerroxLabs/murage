// Persisted user-added local model servers and cached tool-test results
// (0.1.52 LM1, spec A1/A3/T1).
//
// Trust boundary. `decodeInjectId` (drivers/local-inject.ts) is what stops an
// arbitrary base URL being written into a CLI's config. A user-added server
// extends that allowlist, so every entry is RE-VALIDATED ON EVERY READ with
// the same rule the add route enforces (http only for loopback / RFC1918 /
// tailnet or a local-looking name, https otherwise, no credentials in the
// URL). A hand-edited file that breaks the rule does not reach any engine
// writer: the entry is dropped. A local name is additionally resolved before
// every request Murage sends to it (local-address-guard.ts).
//
// Custody. The optional API key is kept in this 0600 file, like the other
// file-fallback credentials in config.json, and is never echoed back over
// HTTP (`hasKey` only). It is only ever sent to the server's own origin.
//
// The store is inert until `configureLocalServerStore(dataDir)` runs at boot,
// so tests and library imports never read a real ~/.murage.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  isLocalServerKind,
  isLocalToolTestResult,
  isValidLocalServerKey,
  isValidLocalServerName,
  LOCAL_SERVER_NAME_MAX,
  LOCAL_SERVERS_MAX,
  normalizeLocalServerAddress,
  USER_LOCAL_SERVER_ID,
  type LocalServerKind,
  type LocalToolTestResult,
} from "../shared/local-models.ts";
import { writeFileAtomic } from "./atomic.ts";

export interface StoredLocalServer {
  id: string;
  name: string;
  kind: LocalServerKind;
  /** Canonical `…/v1` base (normalizeLocalServerAddress().apiBase). */
  apiBase: string;
  apiKey?: string;
  createdAt: number;
  updatedAt: number;
}

const SERVERS_FILE = "local-servers.json";
const TESTS_FILE = "local-model-tests.json";
/** Bound the persisted test cache so a long-lived install cannot grow it without limit. */
const MAX_CACHED_TESTS = 256;

let storeDir: string | null = null;
let serversCache: { key: string; servers: StoredLocalServer[] } | null = null;
let testsCache: { key: string; tests: Map<string, LocalToolTestResult> } | null = null;

/** Point the store at the data dir (index.ts, at boot). `null` disables it. */
export function configureLocalServerStore(dataDir: string | null): void {
  storeDir = dataDir ? join(dataDir, "local-models") : null;
  serversCache = null;
  testsCache = null;
  transientEntries.clear();
}

export function localServerStoreConfigured(): boolean {
  return storeDir !== null;
}

// A generated id can outlive our entry. Bind it to the whole last successful write, including the key.
const transientEntries = new Map<string, string>();

export function localEntries(path: string) {
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const file = storeDir && join(storeDir, SERVERS_FILE);
  const original = file ? fileKey(file) : null;
  const saved = file && original ? readJson(file) as { servers?: unknown; entries?: Record<string, string> } | undefined : undefined;
  const entries = file ? new Map(Object.entries(saved?.entries ?? {})) : transientEntries;
  const slot = (id: string) => digest([path, id]);
  function save() {
    // Keep proofs in the existing protected file. Never replace unreadable or concurrently changed settings.
    if (!file || !storeDir || (original && !Array.isArray(saved?.servers)) || fileKey(file) !== original) return;
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const data = { version: 1, servers: [], ...saved, entries: Object.fromEntries(entries) };
    writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    serversCache = null;
  }
  return {
    owns(host: string, id: string, row: unknown) {
      return entries.get(slot(id)) === digest([host, row]);
    },
    record(host: string, id: string, row: unknown) {
      const key = slot(id), value = digest([host, row]);
      if (entries.get(key) === value) return;
      entries.set(key, value);
      save();
    },
    forget(ids: string[]) {
      for (const id of ids) entries.delete(slot(id));
      save();
    },
  };
}

function fileKey(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  } catch {
    return null;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** The name of a saved server. One nobody named goes by its present address, made here on every read. The file still carries a name,
 *  because 1.0.26 drops a row without one; a name that is an address is never taken from it. */
export function localServerName(name: string, apiBase: string): string {
  return !name || /^(?:\[[\da-f:.]+\]|[^\s/:[\]]+):\d{1,5}$/i.test(name) ? new URL(apiBase).host.slice(0, LOCAL_SERVER_NAME_MAX) : name;
}

/** One entry off disk, or null when it no longer passes the add-time rules. */
function validStoredServer(value: unknown): StoredLocalServer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !USER_LOCAL_SERVER_ID.test(row.id)) return null;
  if (!isValidLocalServerName(row.name) || !isLocalServerKind(row.kind)) return null;
  const address = normalizeLocalServerAddress(row.apiBase);
  // The stored base must already be canonical: a rewritten value is a sign the
  // file was edited by hand, and the canonical form is what engines receive.
  if (!address.ok || address.apiBase !== row.apiBase) return null;
  if (row.apiKey !== undefined && !isValidLocalServerKey(row.apiKey)) return null;
  const createdAt = typeof row.createdAt === "number" && Number.isFinite(row.createdAt) ? row.createdAt : 0;
  const updatedAt = typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt;
  return {
    id: row.id,
    name: localServerName(row.name.trim(), address.apiBase),
    kind: row.kind,
    apiBase: address.apiBase,
    ...(typeof row.apiKey === "string" ? { apiKey: row.apiKey } : {}),
    createdAt,
    updatedAt,
  };
}

// Address generations (M10, Astra 49db4e1188 High): one counter per server
// address and kind, bumped whenever the server list changes at it (add, edit of
// address, key or kind, delete, an outside edit of the file). The context cache
// stamps every reading with the generation its read started under, so a reply
// that lands after the list changed is never served for that address. Memory
// only: a restart starts every address over with an empty cache.
let seenOwners = new Map<string, { owner: string; apiKey?: string }>();
const addressGenerations = new Map<string, number>();
/** Servers whose address or kind the owner changed while Murage runs: their name says nothing of the new one until it has answered. */
const moved = new Set<string>();
export const localServerMoved = (id: string): boolean => moved.has(id);

/** The cache owner of a server address: kind plus API base, no trailing slash. */
export function localAddressOwner(kind: string, apiBase: string): string {
  return `${kind}@${apiBase.replace(/\/$/, "")}`;
}

function noteServers(servers: readonly StoredLocalServer[]): StoredLocalServer[] {
  const owners = new Map(servers.map((server) => [server.id, { owner: localAddressOwner(server.kind, server.apiBase), apiKey: server.apiKey }]));
  const bump = (owner: string) => addressGenerations.set(owner, (addressGenerations.get(owner) ?? 0) + 1);
  for (const [id, { owner, apiKey }] of seenOwners) {
    const next = owners.get(id);
    if (next?.owner !== owner || next.apiKey !== apiKey) bump(owner);
    if (next && next.owner !== owner) moved.add(id);
  }
  for (const [id, { owner }] of owners) if (seenOwners.get(id)?.owner !== owner) bump(owner);
  seenOwners = owners;
  return servers as StoredLocalServer[];
}

/** The current generation of an address; re-reads the server list first. */
export function localAddressGeneration(owner: string): number {
  readLocalServers();
  return addressGenerations.get(owner) ?? 0;
}

/** Every valid user-added server. Invalid or duplicate entries are skipped. */
export function readLocalServers(): StoredLocalServer[] {
  if (!storeDir) return noteServers([]);
  const path = join(storeDir, SERVERS_FILE);
  const key = fileKey(path);
  if (!key) return noteServers([]);
  if (serversCache?.key === key) return serversCache.servers;
  const parsed = readJson(path);
  const rows = parsed && typeof parsed === "object" && Array.isArray((parsed as { servers?: unknown }).servers)
    ? (parsed as { servers: unknown[] }).servers
    : [];
  const seen = new Set<string>();
  const servers: StoredLocalServer[] = [];
  for (const row of rows.slice(0, LOCAL_SERVERS_MAX)) {
    const server = validStoredServer(row);
    if (!server || seen.has(server.id)) continue;
    seen.add(server.id);
    servers.push(server);
  }
  serversCache = { key, servers };
  return noteServers(servers);
}

export function userLocalServer(id: string): StoredLocalServer | undefined {
  if (!USER_LOCAL_SERVER_ID.test(id)) return undefined;
  return readLocalServers().find((server) => server.id === id);
}

export function writeLocalServers(servers: readonly StoredLocalServer[]): void {
  if (!storeDir) throw Object.assign(new Error("Local model settings are not available"), { code: "store-unavailable" });
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const path = join(storeDir, SERVERS_FILE);
  const entries = (readJson(path) as { entries?: unknown } | undefined)?.entries;
  writeFileAtomic(path, `${JSON.stringify({ version: 1, servers, entries }, null, 2)}\n`, { mode: 0o600 });
  serversCache = null;
  readLocalServers();
}

export function newLocalServerId(taken: ReadonlySet<string>): string {
  for (;;) {
    const id = `srv_${randomBytes(6).toString("hex")}`;
    if (!taken.has(id)) return id;
  }
}

// ── tool-test cache ───────────────────────────────────────────────────────

function testKey(serverId: string, apiBase: string, model: string): string {
  return `${serverId}|${apiBase}|${model}`;
}

function readTests(): Map<string, LocalToolTestResult> {
  if (!storeDir) return new Map();
  const path = join(storeDir, TESTS_FILE);
  const key = fileKey(path);
  if (!key) return new Map();
  if (testsCache?.key === key) return testsCache.tests;
  const parsed = readJson(path);
  const rows = parsed && typeof parsed === "object" && Array.isArray((parsed as { tests?: unknown }).tests)
    ? (parsed as { tests: unknown[] }).tests
    : [];
  const tests = new Map<string, LocalToolTestResult>();
  for (const row of rows) {
    if (!isLocalToolTestResult(row)) continue;
    tests.set(testKey(row.serverId, row.apiBase, row.model), row);
  }
  testsCache = { key, tests };
  return tests;
}

function writeTests(tests: Map<string, LocalToolTestResult>): void {
  if (!storeDir) return;
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const rows = [...tests.values()].sort((a, b) => b.testedAt - a.testedAt).slice(0, MAX_CACHED_TESTS);
  writeFileAtomic(join(storeDir, TESTS_FILE), `${JSON.stringify({ version: 1, tests: rows }, null, 2)}\n`, { mode: 0o600 });
  testsCache = null;
}

/** The last test for this server+address+model. A changed address misses. */
export function cachedLocalToolTest(serverId: string, apiBase: string, model: string): LocalToolTestResult | undefined {
  return readTests().get(testKey(serverId, apiBase, model));
}

export function saveLocalToolTest(result: LocalToolTestResult): void {
  if (!storeDir) return;
  const tests = new Map(readTests());
  tests.set(testKey(result.serverId, result.apiBase, result.model), result);
  writeTests(tests);
}

export function forgetLocalToolTests(serverId: string): void {
  if (!storeDir) return;
  const tests = new Map(readTests());
  let changed = false;
  for (const [key, row] of tests) {
    if (row.serverId !== serverId) continue;
    tests.delete(key);
    changed = true;
  }
  if (changed) writeTests(tests);
}
