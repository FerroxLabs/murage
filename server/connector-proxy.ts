import "../shared/win-hide-child-process.mjs";
import {exitEntryWithChildIoReceipt} from "./io-child-receipts.ts";
import { proxyTransportLost, proxyFetch } from "./proxy-turn-release.ts";
// Harness-owned connected-apps MCP bridge.
//
// Provider CLIs only see this stdio server. Ordinary MCP traffic is relayed
// to the configured connected-apps session, but connection requests are converted
// into first-class Murage chat cards. The agent never authors an auth
// URL and credentials never pass through its transcript.
//
// stdout is the MCP transport. Never log there.
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import { statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import { CACHE_MAX_AGE_MS, cacheEnvFromProcess, clearMountIncomplete, CONNECTOR_LIST_DEADLINE_MS, markMountIncomplete, markMountReady, type MountRef, INITIAL_TOOLS_ASK_HARNESS, INITIAL_TOOLS_IN_FILE, initialToolsFileName, privateCacheDir as privateDirOf, pruneCacheDir, generationLabel, readCacheEntry, readGeneration, removeCacheEntry, writeCacheEntry } from "./connector-cache.ts";
import { STANDARD_SESSION_TOOLS } from "./composio-standard-tools.ts";
import { CRED_FILE_ENV, turnSecret } from "./turn-credential.ts";
import { readBoundedBytes } from "./bounded-body.ts";
import { createMcpCatalogWriter, type McpRequest } from "./mcp-listed.ts";
import {
  CONNECTED_APP_RELAY_GRACE_MS,
  CONNECTED_APP_STATUS_TOOL,
  CONNECTED_APP_STATUS_TOOL_DEFINITION,
  CONNECTED_APP_REFUSAL_ANSWERS,
  CONNECTED_APP_WAIT_HEADER,
  connectedAppActionCall,
  connectedAppCallTimeoutMs,
  isConnectedAppLookup,
} from "../shared/connected-app-calls.ts";
import { CONNECTOR_ALIASES_ENV, CONNECTOR_ALIASES_HEADER, exposedMessage, serviceMessage, usesLegacyNames } from "../shared/connected-app-names.ts";

type Json = Record<string, unknown>;

const UPSTREAM = process.env.MURAGE_CONNECTOR_UPSTREAM_URL ?? "";
const HARNESS = process.env.MURAGE_HARNESS_URL ?? "http://127.0.0.1:8799";
const BOT_ID = process.env.MURAGE_BOT_ID ?? "";
const THREAD_ID = process.env.MURAGE_THREAD_ID ?? "";
const token = () => turnSecret("MURAGE_CONNECTORS_TOKEN");
/** F11-V3: this engine's mount carries plain-name app tools (set by the server for engines in ALIAS_ENGINES). */
const ALIASES = process.env[CONNECTOR_ALIASES_ENV] === "1";
/** The upstream session is opened behind the local initialize answer; a call
 * that needs it waits this long at most, then goes without it. */
const INITIALIZE_RELAY_TIMEOUT_MS = 10_000;
const RELAY_TIMEOUT_MS = 10 * 60_000;
// Per-call bounds (shared/connected-app-calls.ts). The env overrides exist for
// tests and the perf rig only; the bridge is the one place every engine's
// connected-app call passes, so the bound holds for Grok, Claude, Codex and
// Fuigo alike, however long the engine itself would wait.
const positive = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const CALL_LIMITS = {
  lookupMs: positive(process.env.MURAGE_CONNECTOR_LOOKUP_TIMEOUT_MS),
  actionMs: positive(process.env.MURAGE_CONNECTOR_ACTION_TIMEOUT_MS),
};
// An action's wait is the server's: it answers "still running" with a handle
// at the bound this bridge sends it. The bridge waits a grace longer, so the
// server's answer is the one the bot gets.
const ACTION_GRACE_MS = positive(process.env.MURAGE_CONNECTOR_GRACE_MS) ?? CONNECTED_APP_RELAY_GRACE_MS;
const REOPEN_TIMEOUT_MS = 15_000;

function parsedHeaders(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(turnSecret("MURAGE_CONNECTOR_UPSTREAM_HEADERS") || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
}

/** How long a first tools/list (nothing remembered for this account) is HELD
 * for the real list. Codex and Grok do not list again after a
 * `list_changed`, so whatever the first answer holds is what the engine has for
 * the whole session: the real list is worth waiting for, within what every
 * engine allows a server to initialize: the limits Murage configures for
 * Pi, Codex and Claude are at least twice this (ENGINE_MCP_LIST_LIMIT_MS) and
 * Grok's is 70 s. Only when this runs out are the bundled tools served, each exactly as defined
 * (KILLLIST-1025 K1: no notice is written into a working tool). It is an ABSOLUTE bound on the whole list operation,
 * session recovery and the harness's own provisional answers included. */
const TOOLS_LIST_LIVE_MS = Number(process.env.MURAGE_CONNECTOR_TOOLS_LIST_MS) > 0 ? Math.min(Number(process.env.MURAGE_CONNECTOR_TOOLS_LIST_MS), CONNECTOR_LIST_DEADLINE_MS) : CONNECTOR_LIST_DEADLINE_MS;
/** While held, a provisional answer from the harness (it answers its own 4 s cold wait with the bundled tools) is asked again this often. */
const HELD_RETRY_MS = 750;
/** The background fetch that refreshes the remembered list. */
const TOOLS_LIST_BACKGROUND_MS = 60_000;
/** A call made while only the stand-in list was served waits this long for the real one. */
const STILL_LOADING_WAIT_MS = 8_000;
const STILL_LOADING_TEXT = "Connected apps are still loading. Try again in a moment.";

// ── Absolute deadlines ───────────────────────────────────────────────
// Every upstream operation carries ONE absolute deadline (epoch ms). Whatever
// the operation does on the way (open a session, send the initialized notice,
// retry after a 404) spends from that one budget; nothing starts a fresh
// relative timer. `relay(message, deadlineAt)` is the contract.
class DeadlineError extends Error {
  constructor() { super("connector service did not answer in time"); }
}
const deadlineIn = (ms: number): number => Date.now() + ms;
const timeLeft = (deadlineAt: number): number => deadlineAt - Date.now();
/** Resolves with the promise's value, or `expired` once the deadline passes (the promise is left to settle on its own). */
function raceDeadline<T>(work: Promise<T>, deadlineAt: number): Promise<T | typeof expired> {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<typeof expired>((resolve) => { timer = setTimeout(() => resolve(expired), Math.max(0, timeLeft(deadlineAt))); }),
  ]).finally(() => clearTimeout(timer));
}
const expired = Symbol("deadline");

// ── What the engine is shown: the one place a list is decorated ───────
/** EVERY tools/list answer this bridge sends (remembered, live, the stand-in
 * served first, and the one that follows a provisional list) is passed through
 * here, and nothing else changes a list's tools. Add list-wide additions (for
 * example a connected-app check action) here, once. */
function decorateToolsList(tools: unknown[]): unknown[] {
  // The bridge's own outcome-check tool is on every list, including the stand-in and remembered ones; added once.
  const listed = tools.some((tool) => (tool as { name?: unknown } | null)?.name === CONNECTED_APP_STATUS_TOOL);
  return listed ? tools : [...tools, CONNECTED_APP_STATUS_TOOL_DEFINITION];
}
const isPlainObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
/** One tool in MCP's shape: an object with a non-empty string name and an object inputSchema (what an engine can call). */
const isTool = (tool: unknown): tool is Json => isPlainObject(tool) && typeof tool.name === "string" && tool.name !== "" && isPlainObject(tool.inputSchema);
/** The tools/list answer as a catalogue, or null when it is none.
 *
 * `result.tools` must be a list; `result` missing or null, `{}`, or `tools` that is not a list is treated like an error reply: the fallback
 * tools are served, the mount stays incomplete, and recovery runs. Within the list, an entry that is not a tool (no name, no object
 * inputSchema) is dropped and logged by name, and the rest is the catalogue: one odd entry in a real list of a hundred must not keep the
 * engine on the stand-in through every refresh. A list whose every entry was dropped holds nothing to serve and counts as no catalogue. */
function catalogueOf(response: Json): Json | null {
  const result = response.result;
  if (!isPlainObject(result) || !Array.isArray(result.tools)) return null;
  const tools = result.tools.filter(isTool);
  if (tools.length === result.tools.length) return response;
  const dropped = result.tools.filter((tool) => !isTool(tool));
  try { process.stderr.write(`connector dropped=${dropped.length}\n`); } catch { /* counts only */ }
  // The relay put the bridge's own status tool beside the service's (withStatusTool); it is not the service's catalogue.
  const serviceTools = tools.filter((tool) => tool.name !== CONNECTED_APP_STATUS_TOOL);
  return serviceTools.length === 0 ? null : { ...response, result: { ...result, tools } };
}
const listToolsOf = (result: Json | undefined): unknown[] => (Array.isArray(result?.tools) ? (result!.tools as unknown[]) : []);
function toolsReply(id: unknown, result: Json, meta?: Json): Json {
  const { _meta: upstreamMeta, ...rest } = result;
  const merged = { ...((upstreamMeta as Json | undefined) ?? {}), ...(meta ?? {}) };
  return { jsonrpc: "2.0", id, result: { ...rest, tools: decorateToolsList(listToolsOf(result)), ...(Object.keys(merged).length ? { _meta: merged } : {}) } };
}
/** The initial list: what the harness supplied for this bot's access (for a
 * restricted bot, only its approved accounts), else the bundled standard tools.
 * A long list arrives through a private file (the sentinel), never cut down:
 * the file is named by identity and revision, so a list for another access
 * revision is never read. NULL when the supplied list cannot be had (the file
 * is gone, unreadable or for another revision, or the harness could not hand
 * it over): a bot with approved apps is never handed an empty list for that;
 * the caller asks the harness for the authoritative one instead. */
function initialTools(askedGeneration: string): unknown[] | null {
  const supplied = turnSecret("MURAGE_CONNECTOR_INITIAL_TOOLS");
  if (!supplied) return [...STANDARD_SESSION_TOOLS];
  // The handoff is bound to the connection generation it was built for (the
  // harness names it; else the one this list operation began under). After a
  // disconnect it is never reused: the caller fetches the authoritative list.
  if (!handoffIsCurrent(askedGeneration)) return null;
  if (supplied === INITIAL_TOOLS_ASK_HARNESS) return null;
  try {
    if (supplied === INITIAL_TOOLS_IN_FILE) {
      const scope = currentScope();
      const dir = scope ? privateDirOf(cacheEnvFromProcess(), false) : null;
      const entry = scope && dir ? readCacheEntry(dir, initialToolsFileName(scope)) : null;
      return entry && entry.revision === scope!.revision && Array.isArray(entry.tools) ? (entry.tools as unknown[]) : null;
    }
    const parsed: unknown = JSON.parse(supplied);
    if (Array.isArray(parsed)) return parsed;
  } catch { /* fall through */ }
  return null;
}
function handoffIsCurrent(askedGeneration: string): boolean {
  const now = currentGeneration();
  const built = turnSecret("MURAGE_CONNECTOR_INITIAL_GENERATION");
  // A handoff that names no generation is not usable; "" (none written yet) is the explicit initial value.
  return now === askedGeneration && built !== "" && built === generationLabel(now);
}

// ── The remembered list ─────────────────────────────────────────────
// Filed under an identity the HARNESS supplies (stable account + bot, one
// digest) and checked against an access revision it also supplies (the bot's
// grants and switches). The rotating turn token plays no part. Both ride in
// the per-turn credential file, so a warm process sees the current ones; an
// empty pair (between turns, or an old launcher) means nothing is remembered.
interface ListScope { identity: string; revision: string }
const IDENTITY_SHAPE = /^[a-f0-9]{16,64}$/;
function currentScope(): ListScope | null {
  const identity = turnSecret("MURAGE_CONNECTOR_IDENTITY");
  const revision = turnSecret("MURAGE_CONNECTOR_REVISION");
  return IDENTITY_SHAPE.test(identity) && revision && revision.length <= 128 ? { identity, revision } : null;
}
/** F11-V3: the alias flag is part of the remembered-list identity (memory key and disk entry), so a list built for a flagged engine is
 * never served to an unflagged one. The scope's own `revision` stays the harness's (the mount markers and the initial-tools file use it). */
const listRevision = (scope: ListScope): string => (ALIASES ? `${scope.revision}+aliases` : scope.revision);
const scopeKey = (scope: ListScope | null): string => (scope ? `${scope.identity}|${listRevision(scope)}` : "");
let memoryList: { scope: ListScope; generation: string; tools: unknown[]; at: number } | null = null;

/** The connection generation the harness announces BEFORE it purges (a
 * disconnect or sign-out). Read at the start of every list operation and
 * checked again before anything is stored or shown: a reply that began under
 * an older generation never recreates what the purge removed. "" without a folder. */
function currentGeneration(): string {
  const dir = privateDirOf(cacheEnvFromProcess(), false);
  return dir ? readGeneration(dir) : "";
}
function readDiskList(scope: ListScope, generation: string): unknown[] | null {
  const dir = privateDirOf(cacheEnvFromProcess(), false);
  if (!dir) return null;
  const parsed = readCacheEntry(dir, `${scope.identity}.json`);
  if (!parsed || parsed.revision !== listRevision(scope) || (typeof parsed.generation === "string" ? parsed.generation : "") !== generation) return null;
  return Array.isArray(parsed.tools) && parsed.tools.length ? (parsed.tools as unknown[]) : null;
}
function writeDiskList(scope: ListScope, generation: string, tools: unknown[]): void {
  const dir = privateDirOf(cacheEnvFromProcess(), true);
  if (!dir) return;
  const name = `${scope.identity}.json`;
  writeCacheEntry(dir, name, JSON.stringify({ revision: listRevision(scope), generation, tools }));
  // A purge that began while this was being written would otherwise leave it behind.
  if (readGeneration(dir) !== generation) removeCacheEntry(dir, name);
}
/** Expired entries go even when nothing is written: once at start and hourly. */
function startCachePruning(): void {
  const sweep = () => { const dir = privateDirOf(cacheEnvFromProcess(), false); if (dir) pruneCacheDir(dir, Date.now(), true); };
  sweep();
  setInterval(sweep, 3600_000).unref();
}
function rememberedFor(scope: ListScope | null, generation: string): unknown[] | null {
  if (!scope) return null;
  if (memoryList && scopeKey(memoryList.scope) === scopeKey(scope) && memoryList.generation === generation && Date.now() - memoryList.at <= CACHE_MAX_AGE_MS) return memoryList.tools;
  memoryList = null; // another account, bot, access revision or connection generation: never served
  const disk = readDiskList(scope, generation);
  if (disk) memoryList = { scope, generation, tools: disk, at: Date.now() };
  return disk;
}
/** Publish a real list under the scope and generation it was ASKED under, and
 * only while both are still current. Returns whether they were. */
function stillCurrent(askedUnder: ListScope | null, askedGeneration: string): boolean {
  return scopeKey(askedUnder) === scopeKey(currentScope()) && askedGeneration === currentGeneration();
}
function publishList(askedUnder: ListScope | null, askedGeneration: string, result: Json): boolean {
  if (!stillCurrent(askedUnder, askedGeneration)) return false;
  const tools = listToolsOf(result);
  if (askedUnder && tools.length) {
    memoryList = { scope: askedUnder, generation: askedGeneration, tools, at: Date.now() };
    writeDiskList(askedUnder, askedGeneration, tools);
    if (askedGeneration !== currentGeneration()) { memoryList = null; return false; }
  }
  return true;
}

/** True once a real (not stand-in, not provisional) list has been seen this session. */
let realListSeen = false;
/** The engine was given only the stand-in list (nothing real yet). */
let servedBundledOnly = false;
let refreshingList: { key: string; promise: Promise<void> } | null = null;
/** Ask the upstream for the real list in the background; remember it, and tell
 * the engine to list again when it differs from what was served. */
function refreshToolsList(): Promise<void> {
  const asked = currentScope();
  const askedGeneration = currentGeneration();
  const key = `${scopeKey(asked)}|${askedGeneration}`;
  if (refreshingList && refreshingList.key === key) return refreshingList.promise;
  const promise = (async () => {
    try {
      const response = await relay({ jsonrpc: "2.0", id: `murage-tools-bg-${randomUUID()}`, method: "tools/list" }, deadlineIn(TOOLS_LIST_BACKGROUND_MS), false, undefined, true);
      const catalogue = response && response.error === undefined ? catalogueOf(response) : null;
      if (!catalogue || isProvisional(catalogue)) { void followProvisionalList(); return; }
      if (!publishList(asked, askedGeneration, catalogue.result as Json)) return; // the access or connections changed under it: discard
      realListSeen = true;
      noteAuthoritativeAvailable(askedGeneration);
      announceIfChanged(catalogue);
    } catch { void followProvisionalList(); /* probes again with backoff while the engine holds the stand-in */ } finally {
      if (refreshingList?.key === key) refreshingList = null;
    }
  })();
  refreshingList = { key, promise };
  return promise;
}
/** The list the engine holds differs from this real one: tell it to list again. */
function announceIfChanged(response: Json): void {
  const json = toolsJsonOf(response);
  if (json === servedToolsJson) return;
  servedToolsJson = json;
  notify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
}
const mountRef = (): MountRef | null => {
  const scope = currentScope();
  return scope ? { cache: cacheEnvFromProcess(), identity: scope.identity, revision: scope.revision, thread: THREAD_ID } : null;
};
/** The engine was handed a provisional list: the driver starts a fresh mount at the next turn. */
function noteProvisionalServed(): void { provisionalOutstanding = true; watchCredentialsForTurnStart(); const ref = mountRef(); if (ref) markMountIncomplete(ref); }
/** The engine holds a real list: nothing to recover. */
function noteRealServed(): void { provisionalOutstanding = false; const ref = mountRef(); if (ref) clearMountIncomplete(ref); }
/** The engine holds a stand-in (or a provisional list) and no real list has reached it. */
let provisionalOutstanding = false;
/** The real list was just cached under `generation` while the engine still holds the
 * stand-in: ONLY now may the driver replace the engine (one recycle, onto a list that
 * is there). A discovery that keeps failing never gets here, so it never recycles. */
function noteAuthoritativeAvailable(generation: string): void {
  if (!provisionalOutstanding) return;
  const ref = mountRef();
  if (ref) markMountReady(ref, generation);
}

/** What one discovery ended with. */
type Discovery =
  | { kind: "real" | "provisional" | "error"; response: Json }
  | { kind: "unreadable" | "expired" }
  | { kind: "threw"; error: unknown };
/** The discovery running for a scope and connection generation. Concurrent and
 * retried list requests for the same ones await THIS one (single flight), so a
 * retry gets the first request's answer instead of starting a new wait. */
let pendingDiscovery: { key: string; deadlineAt: number; promise: Promise<Discovery> } | null = null;
function discover(asked: ListScope | null, askedGeneration: string, deadlineAt: number, relayId: unknown): Promise<Discovery> {
  const key = `${scopeKey(asked)}|${askedGeneration}`;
  if (pendingDiscovery && pendingDiscovery.key === key && timeLeft(pendingDiscovery.deadlineAt) > 0) return pendingDiscovery.promise;
  const run = async (): Promise<Discovery> => {
    let sawBundledProvisional = false;
    try {
      for (;;) {
        // Discovery is optional after its local list deadline. Cancel that owned
        // lookup explicitly only after the harness supplied its bundled provisional
        // answer. A raw stalled transport still retires the mount.
        // The proxy still treats upstream transport failures as terminal.
        const stop = new AbortController();
        const timer = sawBundledProvisional ? setTimeout(() => stop.abort(new DOMException("Discovery deadline reached", "AbortError")), Math.max(0, timeLeft(deadlineAt))) : undefined;
        let raced: Awaited<ReturnType<typeof relay>> | typeof expired;
        try { raced = await raceDeadline(relay({ jsonrpc: "2.0", id: relayId, method: "tools/list" }, deadlineAt, false, sawBundledProvisional ? stop.signal : undefined), deadlineAt); }
        finally { clearTimeout(timer); stop.abort(new DOMException("Discovery finished", "AbortError")); }
        if (raced === expired) return { kind: "expired" };
        if (!raced) return { kind: "unreadable" };
        if (raced.error !== undefined) return { kind: "error", response: raced };
        // A reply that is not a catalogue (no tools list, or nothing in it that is a tool) is never the engine's whole list; an odd
        // entry among real tools is dropped, not the reason to refuse the rest.
        const catalogue = catalogueOf(raced);
        if (!catalogue) return { kind: "unreadable" };
        if (!isProvisional(catalogue)) return { kind: "real", response: catalogue };
        // The harness answered before its own source did. A list it served from
        // an older revision is as good as it gets and is followed; the bundled
        // one is held against, until the deadline.
        if (!isBundledProvisional(catalogue)) return { kind: "provisional", response: catalogue };
        sawBundledProvisional = true;
        if (timeLeft(deadlineAt) <= HELD_RETRY_MS) return { kind: "expired" };
        await new Promise((resolve) => setTimeout(resolve, HELD_RETRY_MS));
      }
    } catch (error) {
      return { kind: "threw", error };
    }
  };
  const entry = { key, deadlineAt, promise: run().finally(() => { if (pendingDiscovery === entry) pendingDiscovery = null; }) };
  pendingDiscovery = entry;
  return entry.promise;
}

/** One line per tools/list this bridge answers: what the engine was given, how many tools, and the
 * upstream HTTP status when there was one. Never a token, a header or a tool argument. */
function logList(_outcome: "real" | "remembered" | "provisional" | "standin" | "error", toolCount: number, _http?: number): void {
  try { process.stderr.write(`connector tools=${toolCount}\n`); } catch { /* logging never fails a list */ }
}
/** A 4xx the service decided (sign-in, access, a request limit), as opposed to a missing session or a slow answer. */
const isRefusalStatus = (http: number): boolean => http >= 400 && http < 500 && http !== 404 && http !== 408 && http !== 425;
/** A JSON-RPC error that stands for such a refusal: the harness turns the
 * service's 4xx into HTTP 200 with the plain answer as the error message (and
 * may carry the status as `error.data.status`). Null for any other error. */
function refusalOf(response: Json): { message: string; http?: number } | null {
  const error = response.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const message = (error as Json).message;
  if (typeof message !== "string" || !message) return null;
  const data = (error as Json).data;
  const status = data && typeof data === "object" && !Array.isArray(data) ? (data as Json).status : undefined;
  if (typeof status === "number" && isRefusalStatus(status)) return { message, http: status };
  if (CONNECTED_APP_REFUSAL_ANSWERS.includes(message)) return { message, http: 429 };
  return null;
}
const httpStatusOf = (error: unknown): number | undefined => {
  const match = error instanceof Error ? /^connector service returned HTTP (\d{3})/.exec(error.message) : null;
  return match ? Number(match[1]) : undefined;
};

/** tools/list. A remembered list answers at once and is refreshed behind. With
 * none, the first list is HELD (TOOLS_LIST_LIVE_MS, ONE absolute deadline: the
 * hold, session recovery, the harness's provisional bundled answers and any
 * authoritative fetch all spend from it) for the real one, because Codex and
 * Grok never list again. Only then the initial list answers, so the server
 * still mounts (each tool exactly as defined; the real list follows with list_changed); the mount
 * is marked so the driver starts a fresh one at the next turn. The scope and
 * connection generation are captured before anything is fetched, and checked
 * again before anything is SENT. */
async function answerToolsList(req: McpRequest, id: unknown): Promise<void> {
  if (!UPSTREAM) throw new Error("connected apps are unavailable");
  const deadlineAt = deadlineIn(TOOLS_LIST_LIVE_MS);
  const asked = currentScope();
  const askedGeneration = currentGeneration();
  const remembered = rememberedFor(asked, askedGeneration);
  // Revalidated against the generation as it is NOW, at the moment of sending.
  if (remembered && stillCurrent(asked, askedGeneration)) {
    const reply = toolsReply(id, { tools: remembered });
    servedToolsJson = toolsJsonOf({ result: { tools: remembered } });
    noteRealServed();
    logList("remembered", remembered.length);
    send(req, reply);
    void refreshToolsList();
    return;
  }
  if (remembered) { memoryList = null; sendInitialList(req, id, deadlineAt, askedGeneration); return; }
  let found: Discovery | typeof expired = expired;
  for (;;) {
    found = await raceDeadline(discover(asked, askedGeneration, deadlineAt, id), deadlineAt);
    // A discovery joined from an earlier request may have ended before this one's deadline: ask again.
    if (found !== expired && found.kind === "expired" && timeLeft(deadlineAt) > HELD_RETRY_MS) continue;
    break;
  }
  if (found === expired || found.kind === "expired") { sendInitialList(req, id, deadlineAt, askedGeneration); return; }
  if (found.kind === "threw") {
    const http = httpStatusOf(found.error);
    // The service refusing the list (a 4xx: sign-in, access, a request limit) is a decision, not an outage: answered as an error, but the
    // mount is marked incomplete so the next turn (and the readiness check) starts it again.
    if (http !== undefined && isRefusalStatus(http)) {
      noteProvisionalServed();
      logList("error", 0, http);
      throw found.error;
    }
    // Any other upstream failure (an HTTP error, a slow or unreachable service) never mounts nothing:
    // the engine gets the initial list, the mount is marked incomplete and the real list follows.
    sendInitialList(req, id, deadlineAt, askedGeneration, http);
    return;
  }
  // The same refusal, put into words by the harness (HTTP 200 with a JSON-RPC
  // error, e.g. today's limit and when it resets), is answered exactly like the
  // direct 4xx: its own words, the mount marked incomplete, no stand-in tools.
  const refusal = found.kind === "error" ? refusalOf(found.response) : null;
  if (refusal) {
    noteProvisionalServed();
    logList("error", 0, refusal.http);
    throw new ConnectorApplicationRefusal(refusal.message);
  }
  // An error reply or an unreadable one on the first list is never the engine's whole catalogue.
  if (found.kind === "unreadable" || found.kind === "error") { sendInitialList(req, id, deadlineAt, askedGeneration); return; }
  // The fence applies to what is SENT, not only to what is kept: a reply
  // fetched under a scope or connection generation that is no longer
  // current is discarded, and the engine is shown the current initial list.
  if (!stillCurrent(asked, askedGeneration)) { sendInitialList(req, id, deadlineAt, askedGeneration); return; }
  if (!("response" in found)) { sendInitialList(req, id, deadlineAt, askedGeneration); return; }
  const response = found.response;
  if (found.kind === "provisional") {
    servedToolsJson = toolsJsonOf(response);
    noteProvisionalServed();
    void followProvisionalList();
    logList("provisional", listToolsOf(response.result as Json).length);
    send(req, toolsReply(id, response.result as Json));
    return;
  }
  // A publication that lost the race with a disconnect (or an access change) is not shown either.
  if (!publishList(asked, askedGeneration, response.result as Json)) { sendInitialList(req, id, deadlineAt, askedGeneration); return; }
  realListSeen = true;
  servedToolsJson = toolsJsonOf(response);
  noteRealServed();
  logList("real", listToolsOf(response.result as Json).length);
  send(req, toolsReply(id, response.result as Json));
}
/** The initial list for the CURRENT scope, marked provisional; the real one follows.
 * When the supplied approved list cannot be had, the harness is asked for the
 * authoritative one with what is left of the SAME deadline (it answers a
 * restricted bot's list from policy at once); if even that fails, the mount
 * fails recoverably: an error now, a fresh process (and so a fresh handover)
 * on the next turn. Never an empty list. */
function sendInitialList(req: McpRequest, id: unknown, deadlineAt: number, askedGeneration: string, http?: number): void {
  const initial = initialTools(askedGeneration);
  if (!initial) { void sendAuthoritativeList(req, id, deadlineAt); return; }
  servedBundledOnly = true;
  const reply = toolsReply(id, { tools: initial }, { [PROVISIONAL_TOOLS_META]: true });
  // What the engine actually holds, so a real list that differs from it is announced.
  servedToolsJson = JSON.stringify(listToolsOf(reply.result as Json));
  noteProvisionalServed();
  logList("standin", initial.length, http);
  send(req, reply);
  void refreshToolsList();
}
/** sendAuthoritativeList is still fetching the answer to a tools/list. */
async function sendAuthoritativeList(req: McpRequest, id: unknown, deadlineAt: number): Promise<void> {
  await sendAuthoritativeListNow(req, id, deadlineAt);
}
async function sendAuthoritativeListNow(req: McpRequest, id: unknown, deadlineAt: number): Promise<void> {
  const asked = currentScope();
  const askedGeneration = currentGeneration();
  if (timeLeft(deadlineAt) > 0) {
    const found = await raceDeadline(discover(asked, askedGeneration, deadlineAt, id), deadlineAt);
    if (found !== expired && found.kind === "real" && stillCurrent(asked, askedGeneration)
      && publishList(asked, askedGeneration, found.response.result as Json)) {
      realListSeen = true;
      servedToolsJson = toolsJsonOf(found.response);
      noteRealServed();
      logList("real", listToolsOf(found.response.result as Json).length);
      send(req, toolsReply(id, found.response.result as Json));

      return;
    }
  }
  logList("error", 0);
  proxyTransportLost("connectors");
}

let upstreamSessionId = "";
/** The background upstream initialize (and its initialized notice): settles
 * when the session is open or the attempt ended. Nothing the engine waits on
 * to mount the tools (initialize, tools/list) waits for it. */
let upstreamOpening: Promise<void> = Promise.resolve();
/** q1025-connlost: the background initialize failed (a stall, a held 503), so the engine's next call opens the session itself. */
let sessionUnopened = false;
/** The one way out to the engine. The engine is shown the connected-app
 * tools by their plain names (shared/connected-app-names.ts): the service's
 * own ids and name never reach the model, whichever path built the answer. */
/** A session an earlier release started keeps its older tool names listed (shared/connected-app-names.ts). */
const LEGACY_NAMES = usesLegacyNames(process.env);
const catalog = createMcpCatalogWriter(process.env, process.stdout, "connectors");
const fatal = () => { process.exitCode = 1; process.stdin.destroy(); };
const send = (req: McpRequest, message: Json, options: { lookup?: boolean } = {}) => { void req.respond(exposedMessage(message, { ...options, legacyNames: LEGACY_NAMES })).catch(fatal); };
/** A frame that answers no request (a notification). */
const notify = (message: Json) => { void catalog.send(exposedMessage(message, { legacyNames: LEGACY_NAMES })).catch(fatal); };

/** The harness marks a tools/list answer provisional (its `_meta`) when it is
 * the bundled standard list served before the connection service answered, or
 * a remembered list from before the user's connected apps changed. Either way
 * a refresh is already running there; this bridge asks again until a real
 * answer comes, and when its tools differ it tells the engine to list again
 * (`notifications/tools/list_changed`), so an already-mounted client is never
 * left with the provisional list. */
const PROVISIONAL_TOOLS_META = "murage/provisional"; // the same key as composio.ts
/** Set beside it when the answer is the bundled stand-in (not an older real list). Same key as composio.ts. */
const PROVISIONAL_BUNDLED_META = "murage/provisional-bundled";
const isBundledProvisional = (response: Json | null): boolean =>
  ((response?.result as Json | undefined)?._meta as Json | undefined)?.[PROVISIONAL_BUNDLED_META] === true;
/** Probe delays while the engine holds the stand-in: 2 s, doubling, never above 30 s. The probe
 * runs as long as the engine does and the stand-in is outstanding, so a discovery that keeps
 * failing is retried gently instead of ever replacing the warm engine. */
const FOLLOW_TOOLS_EVERY_MS = 2_000;
const FOLLOW_TOOLS_MAX_MS = 30_000;
let servedToolsJson = "";
let followingTools = false;
const isProvisional = (response: Json | null): boolean =>
  ((response?.result as Json | undefined)?._meta as Json | undefined)?.[PROVISIONAL_TOOLS_META] === true;
/** What the engine would be shown for this answer (decorated), as one comparable string. */
const toolsJsonOf = (response: Json | null): string => JSON.stringify(decorateToolsList(listToolsOf(response?.result as Json | undefined)));
/** How often a running probe checks that the turn and the connection it started under still stand. */
const PROBE_WATCH_MS = 500;
/** The probe may run only while a turn's credentials are present (they are emptied at every turn end,
 * disconnect and sign-out) and the connection generation is the one it started under. */
const probeWanted = (startedGeneration: string): boolean =>
  provisionalOutstanding && token() !== "" && currentGeneration() === startedGeneration;
async function followProvisionalList(): Promise<void> {
  if (followingTools) return;
  if (!provisionalOutstanding || token() === "") return; // idle: a new active turn restarts it (see resumeProbeForActiveTurn)
  followingTools = true;
  const startedGeneration = currentGeneration();
  const stop = new AbortController();
  // One watcher covers both the wait and the in-flight request: it ends them the moment the turn ends
  // (credentials cleared) or the connection generation changes. It makes no network request itself.
  const watcher = setInterval(() => { if (!probeWanted(startedGeneration)) stop.abort(); }, PROBE_WATCH_MS);
  watcher.unref();
  try {
    for (let attempt = 0; probeWanted(startedGeneration); attempt++) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(FOLLOW_TOOLS_EVERY_MS * 2 ** Math.min(attempt, 8), FOLLOW_TOOLS_MAX_MS));
        function done(): void { clearTimeout(timer); stop.signal.removeEventListener("abort", done); resolve(); }
        stop.signal.addEventListener("abort", done, { once: true });
      });
      if (stop.signal.aborted || !probeWanted(startedGeneration)) return;
      const asked = currentScope();
      const askedGeneration = currentGeneration();
      let response: Json | null = null;
      try {
        response = await relay({ jsonrpc: "2.0", id: `murage-tools-refresh-${attempt}`, method: "tools/list" }, deadlineIn(INITIALIZE_RELAY_TIMEOUT_MS), false, stop.signal, true);
      } catch {
        continue;
      }
      if (stop.signal.aborted) return;
      const catalogue = response && response.error === undefined ? catalogueOf(response) : null;
      if (!catalogue || isProvisional(catalogue)) continue;
      if (!publishList(asked, askedGeneration, catalogue.result as Json)) continue; // the access or connections changed under it
      realListSeen = true;
      noteAuthoritativeAvailable(askedGeneration);
      announceIfChanged(catalogue);
      return;
    }
  } finally {
    clearInterval(watcher);
    stop.abort(); // nothing of this probe outlives it
    followingTools = false;
  }
}
/** A new active turn reached the bridge with the stand-in still held: bounded recovery starts again. */
function resumeProbeForActiveTurn(): void {
  if (provisionalOutstanding && !followingTools && token() !== "") void followProvisionalList();
}
/** A warm engine need not send any MCP request at the next turn's start, so the bridge also
 * learns of the new turn from the harness itself: the driver rewrites the credential file at
 * every turn start. An operating-system change event on the file's private folder (no timer,
 * nothing read until the harness writes) restarts bounded recovery. Armed only while the
 * stand-in is outstanding; it closes itself once a real list has reached the engine. */
let credentialWatch: FSWatcher | null = null;
/** Fallback when the operating system will not give us a watcher (limits, unsupported filesystem) or
 * the watcher dies: a bounded stat poll of the credential file, run only while the stand-in is held. */
const CRED_POLL_MS = 2_000;
let credentialPoll: ReturnType<typeof setInterval> | null = null;
let credentialPollLogged = false;
const credentialStamp = (file: string): string => {
  try { const st = statSync(file); return `${st.mtimeMs}:${st.size}:${st.ino}`; } catch { return ""; }
};
function pollCredentialsForTurnStart(file: string, _why: string): void {
  if (credentialPoll || !provisionalOutstanding) return;
  if (!credentialPollLogged) { credentialPollLogged = true; process.stderr.write("connector watcher failures=1\n"); }
  let last = credentialStamp(file);
  const stopPoll = (): void => { if (credentialPoll) clearInterval(credentialPoll); credentialPoll = null; };
  credentialPoll = setInterval(() => {
    if (!provisionalOutstanding) { stopPoll(); return; } // a real list reached the engine
    const now = credentialStamp(file);
    if (now !== last) { last = now; resumeProbeForActiveTurn(); }
  }, CRED_POLL_MS);
  credentialPoll.unref(); // never keeps the bridge alive: it ends with the process
}
function watchCredentialsForTurnStart(): void {
  const file = process.env[CRED_FILE_ENV];
  if (!file || credentialWatch) return;
  try {
    const watch = fsWatch(dirname(file), { persistent: false }, () => {
      if (!provisionalOutstanding) { watch.close(); if (credentialWatch === watch) credentialWatch = null; return; }
      resumeProbeForActiveTurn();
    });
    watch.on("error", () => {
      watch.close();
      if (credentialWatch === watch) credentialWatch = null;
      pollCredentialsForTurnStart(file, "watcher error");
    });
    credentialWatch = watch;
  } catch {
    pollCredentialsForTurnStart(file, "watcher could not be created");
  }
}

function textResult(id: unknown, text: string, isError = false): Json {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) } };
}

function jsonRpcError(id: unknown, message: string): Json {
  return { jsonrpc: "2.0", id, error: { code: -32000, message } };
}

function initializeResult(id: unknown, protocolVersion: unknown): Json {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: typeof protocolVersion === "string" && protocolVersion ? protocolVersion : "2024-11-05",
      // listChanged: a provisional list (see followProvisionalList) is replaced
      // by the real one when it arrives, and the engine is told to list again.
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "murage-connectors", version: "1" },
    },
  };
}

/** A completed sign-in/access/limit decision is a gated application reply.
 * It does not grant recovery from a failed transport or an invalid frame. */
class ConnectorApplicationRefusal extends Error {}

/** Above the 20 MB the server lets a connected-app answer hold (composio.ts), so its own answers always fit. */
const REPLY_MAX_BYTES = 24 * 1024 * 1024;
async function readBounded(response: Response): Promise<string> {
  return new TextDecoder().decode(await readBoundedBytes(response, REPLY_MAX_BYTES, () => new Error("connector service sent too large an answer")));
}

function parseUpstream(text: string, id: unknown): Json | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) return JSON.parse(trimmed) as Json;
  const frames = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== "[DONE]")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Json];
      } catch {
        return [];
      }
    });
  // Only the frame that answers THIS request.
  //
  // The `?? frames.at(-1)` fallback forwarded a stranger: an SSE frame
  // carrying a different jsonrpc id was handed back as though it were the
  // answer, so the client never resolved the id it actually asked about and
  // waited forever. A mismatched id is a failure, and it has to be reported
  // as one rather than papered over with whatever arrived last.
  return frames.findLast((frame) => frame.id === id) ?? null;
}

/** The upstream forgot our session (a network drop, a restart there): open a
 * new one. Best effort; the retry that follows reports any failure. It spends
 * from the caller's absolute deadline (never beyond REOPEN_TIMEOUT_MS from
 * now), so recovery cannot stretch the operation that needed it. */
async function reopenUpstreamSession(deadlineAt: number, cancel?: AbortSignal, background = false): Promise<void> {
  upstreamSessionId = "";
  const reopenBy = Math.min(deadlineAt, deadlineIn(REOPEN_TIMEOUT_MS));
  try {
    await relay({
      jsonrpc: "2.0",
      id: randomUUID(),
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "murage-connectors", version: "1" } },
    }, reopenBy, true, cancel, background);
    if (upstreamSessionId && !cancel?.aborted) await relay({ jsonrpc: "2.0", method: "notifications/initialized" }, reopenBy, true, cancel, background);
  } catch {
    // the retry will say what is wrong
  }
}

/** One upstream round trip that ends, session recovery included, by `deadlineAt`
 * (absolute, epoch ms). A relative timeout is never taken. `background` (q1025-connlost): a request the engine never waits on
 * (the session opened behind initialize, its notice, a list refresh or probe); its stall or failure only rejects it and never
 * seals the mount, since no frame answers it. An engine request's raw failure still seals (MAIN RULING INT-CONFLICT-DEFAULT). */
export async function relay(message: Json, deadlineAt: number = deadlineIn(RELAY_TIMEOUT_MS), retried = false, cancel?: AbortSignal, background = false): Promise<Json | null> {
  if (!UPSTREAM) throw new Error("connected apps are unavailable");
  if (timeLeft(deadlineAt) <= 0) throw new DeadlineError();
  const sentSession = upstreamSessionId;
  const remaining = timeLeft(deadlineAt);
  const action = connectedAppActionCall(message) !== null;
  const response = await proxyFetch("connectors", UPSTREAM, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...parsedHeaders(),
      ...(upstreamSessionId ? { "mcp-session-id": upstreamSessionId } : {}),
      // F11-V3: a listing request for the plain-name rows; never authority
      ...(ALIASES && message.method === "tools/list" ? { [CONNECTOR_ALIASES_HEADER]: "1" } : {}),
      // How long the server may hold the bot before answering "still running".
      ...(action ? { [CONNECTED_APP_WAIT_HEADER]: String(Math.max(0, remaining - ACTION_GRACE_MS)) } : {}),
    },
    body: JSON.stringify(message),
    signal: cancel ? AbortSignal.any([AbortSignal.timeout(remaining), cancel]) : AbortSignal.timeout(remaining),
  }, background ? { retryable: true } : undefined);
  const nextSession = response.headers.get("mcp-session-id");
  if (nextSession) upstreamSessionId = nextSession;
  if (response.status === 404 && sentSession && !retried && message.method !== "initialize") {
    // The session id we kept is dead. Forget it, open a new session, and try
    // this request once more; never twice, so a broken upstream cannot loop.
    await response.body?.cancel().catch(() => {});
    await reopenUpstreamSession(deadlineAt, cancel, background);
    return relay(message, deadlineAt, true, cancel, background);
  }
  if (!response.ok) {
    // The body, not just the number.
    //
    // Every distinct upstream failure used to collapse to a bare status: an
    // expired key, a billing hold, a disabled account and the broker's daily
    // ceiling were all "connector service returned HTTP 4xx". The broker
    // writes a real sentence — "This install has hit today's connected-app
    // request limit. It resets at 00:00 UTC." with a `code` and a
    // `retry-after` — and all of it was discarded before anyone could read
    // it. That is why a dead connector could never be diagnosed from inside
    // the app, and why a whole afternoon went into guessing which hop was
    // broken.
    //
    // Bounded and best-effort: a body that will not read must not turn a
    // useful status into an exception of its own.
    let detail = "";
    try { detail = (await readBounded(response)).replace(/\s+/g, " ").trim().slice(0, 300); }
    catch (error) { if (!background) proxyTransportLost("connectors"); throw error; }
    const message = `connector service returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`;
    if (isRefusalStatus(response.status)) throw new ConnectorApplicationRefusal(message);
    if (!background) proxyTransportLost("connectors");
    throw new Error(message);
  }
  let parsed: Json | null;
  try {
    parsed = parseUpstream(await readBounded(response), message.id);
    if (message.id !== undefined && (!parsed || parsed.jsonrpc !== "2.0" || parsed.id !== message.id
      || ("result" in parsed) === ("error" in parsed))) throw new Error("invalid upstream response");
  }
  catch (error) { if (!background) proxyTransportLost("connectors"); throw error; }
  // The bridge's own status tool sits beside the service's tools, whichever path asked for the list.
  if (message.method === "tools/list" && parsed) withStatusTool(parsed);
  return parsed;
}

function withStatusTool(response: Json): void {
  const result = response.result as { tools?: unknown } | undefined;
  if (!result || !Array.isArray(result.tools)) return;
  if (result.tools.some((tool) => (tool as { name?: unknown } | null)?.name === CONNECTED_APP_STATUS_TOOL)) return;
  result.tools.push(CONNECTED_APP_STATUS_TOOL_DEFINITION);
}

interface ConnectorRequest { slug: string; alias?: string }

function connectorAdds(args: unknown): ConnectorRequest[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const toolkits = (args as { toolkits?: unknown }).toolkits;
  if (!Array.isArray(toolkits)) return [];
  const seen = new Set<string>();
  return toolkits.flatMap((item): ConnectorRequest[] => {
    if (typeof item === "string") item = { toolkit: item };
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as { name?: unknown; toolkit?: unknown; action?: unknown; alias?: unknown; account?: unknown };
    const slug = typeof row.toolkit === "string" ? row.toolkit : row.name;
    const action = String(row.action ?? "add").toLowerCase();
    if (typeof slug !== "string" || !["add", "connect", "initiate"].includes(action)) return [];
    const requestedAlias = row.alias ?? row.account;
    if (requestedAlias !== undefined && typeof requestedAlias !== "string") throw new Error("Account alias must be text");
    const alias = requestedAlias?.trim() || requestedAlias;
    const normalizedSlug = slug.trim().toLowerCase();
    const key = JSON.stringify([normalizedSlug, alias?.toLowerCase() ?? ""]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ slug: normalizedSlug, ...(alias ? { alias } : {}) }];
  });
}

async function showConnectorCards(items: ConnectorRequest[], statusOnly = false): Promise<string | undefined> {
  const response = await proxyFetch("connectors", `${HARNESS}/api/internal/connectors/request`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}` },
    body: JSON.stringify({ botId: BOT_ID, threadId: THREAD_ID, statusOnly, items, slugs: [...new Set(items.map((item) => item.slug))], resumeKey: randomUUID() }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const body = (await readBounded(response).then(text => JSON.parse(text)).catch(error => {
      if ((error as { code?: string })?.code === "MEMORY_CONTEXT_REVOKED") throw error;
      return {};
    })) as { error?: unknown };
    throw new Error(String(body.error ?? `could not show connection card (HTTP ${response.status})`));
  }
  const body = JSON.parse(await readBounded(response)) as { pending?: boolean; message?: string };
  return body.pending === false && typeof body.message === "string" ? body.message : undefined;
}

async function handle(received: Json, req: McpRequest): Promise<void> {
  let message = received;
  const id = message.id;
  const method = String(message.method ?? "");
  const error = req.callError;
  if (error) {
    if (id !== undefined) send(req, { jsonrpc: "2.0", id, result: error });
    return;
  }
  // Keep the alias resolver's approval dependencies off the initialize and discovery path.
  if (ALIASES && method === "tools/call") {
    const { aliasMessage } = await import("../shared/connected-app-aliases.ts");
    const aliased = aliasMessage(message as Parameters<typeof aliasMessage>[0]);
    if (aliased && "refused" in aliased) { if (id !== undefined) send(req, textResult(id, aliased.refused, true)); return; }
    if (aliased) message = aliased.message as Json;
  }
  resumeProbeForActiveTurn(); // a request in an active turn with the stand-in still held restarts bounded recovery
  // OpenCode (and other MCP clients) mark a stdio server failed unless
  // initialize returns capabilities/serverInfo. Relaying that handshake to
  // the service can time out, return a newer protocolVersion, or throw when the
  // upstream URL never reached the child env — all of which previously
  // surfaced as a tools/call-shaped {content,isError} payload.
  if (method === "notifications/initialized" || method === "initialized") {
    // After the session the background initialize opened, so it carries its id.
    if (UPSTREAM) {
      // The deadline starts when the notice is queued, so waiting behind the
      // session-opening request counts against it.
      const by = deadlineIn(INITIALIZE_RELAY_TIMEOUT_MS);
      upstreamOpening = upstreamOpening.then(() => relay(message, by, false, undefined, true)).then(() => {}, () => {});
    }
    return;
  }
  if (method === "initialize") {
    // Answered at once, from local data: the engine marks these tools ready
    // only after initialize and tools/list, and a broker round trip here held
    // every turn's connected apps behind the network (and, on a busy machine,
    // past the engine's own connect timeout). The upstream session opens in
    // the background; a tool call waits for it, bounded.
    if (UPSTREAM) upstreamOpening = relay(message, deadlineIn(INITIALIZE_RELAY_TIMEOUT_MS), false, undefined, true)
      // A JSON-RPC error answer (the harness's shape for a held broker) opened nothing either.
      .then((answer) => { sessionUnopened = !answer || answer.error !== undefined; }, () => { sessionUnopened = true; });
    if (id !== undefined) {
      const params = (message.params ?? {}) as Json;
      send(req, initializeResult(id, params.protocolVersion));
    }
    return;
  }
  if (method === "tools/call") {
    const params = (message.params ?? {}) as Json;
    const name = String(params.name ?? "");
    const requests = /MANAGE_CONNECTIONS$/i.test(name) ? connectorAdds(params.arguments) : [];
    if (requests.length) {
      const notice = await showConnectorCards(requests);
      if (notice) { send(req, textResult(id, notice)); return; }
      const labels = requests.map((item) => item.alias ? `${item.slug} (${item.alias})` : item.slug).join(", ");
      send(req, textResult(
        id,
        `Murage showed the user a secure connection card for ${labels}. End this turn now. The app will continue the task automatically after the connection finishes.`,
      ));
      return;
    }
    if (/WAIT_FOR_CONNECTIONS$/i.test(name)) {
      const notice = await showConnectorCards([], true);
      if (notice) {
        send(req, textResult(id, notice));
        return;
      }
      send(req, textResult(id, "Murage is handling connection completion and will continue the task automatically."));
      return;
    }
  }
  // One absolute deadline for this operation: the waits below (the stand-in
  // list's refresh, the session opening) are spent from it, not added to it.
  // A connected-app call is bounded by its own per-call limit (an action by
  // that limit plus the grace that lets the server's "still running" win).
  const callTimeoutMs = connectedAppCallTimeoutMs(message, CALL_LIMITS);
  const operationDeadline = deadlineIn(method === "tools/call" ? callTimeoutMs + (connectedAppActionCall(message) ? ACTION_GRACE_MS : 0) : RELAY_TIMEOUT_MS);
  try {
    // tools/list is answered by the harness from what it remembers and needs
    // no session; a call goes on the session the background initialize opened.
    // Once the engine has the list (real, remembered or the initial one), the
    // driver's MCP wait may end (mcp-listed.ts); an answer still being fetched
    // by sendAuthoritativeList marks it there. An upstream failure on the first list is answered with the
    // initial list (marked incomplete), never an error or an empty list; only an access refusal is an error.
    if (method === "tools/list" && id !== undefined) { await answerToolsList(req, id); return; }
    // Only the bundled list was served and the real one has not come: wait a
    // little for it, then say plainly that connected apps are still loading.
    if (method === "tools/call" && servedBundledOnly && !realListSeen) {
      await Promise.race([refreshToolsList(), new Promise((resolve) => setTimeout(resolve, STILL_LOADING_WAIT_MS))]);
      if (!realListSeen) {
        if (id !== undefined) send(req, textResult(id, STILL_LOADING_TEXT, true));
        return;
      }
    }
    // A call after a failed background open reopens the session in its own deadline (foreground: its failure still seals);
    // a call arriving meanwhile waits for that reopen. A notification (no id, nothing answers it) is a background request.
    // Checked after the wait, so a call that was already waiting when the open failed reopens too.
    if (method !== "tools/list") for (let opening = upstreamOpening; ; opening = upstreamOpening) {
      await opening;
      if (id !== undefined && sessionUnopened) { sessionUnopened = false; upstreamOpening = reopenUpstreamSession(operationDeadline); }
      if (opening === upstreamOpening) break;
    }
    const response = await relay(message, operationDeadline, false, undefined, id === undefined);
    // A request is never dropped on the floor.
    //
    // `relay()` returns null when the upstream answered with something this
    // bridge could not parse — an empty 200, or frames that never carried
    // this id. The old code simply wrote nothing to stdout, and an MCP client
    // waits on an unanswered id indefinitely. Inside an agent turn a hung
    // tool call is indistinguishable from the model thinking, so the failure
    // was invisible in the one place it mattered most.
    if (id === undefined) return;
    if (response && method === "tools/list" && response.error === undefined) {
      servedToolsJson = toolsJsonOf(response);
      if (isProvisional(response)) void followProvisionalList();
    }
    if (response) send(req, response, { lookup: method === "tools/call" && isConnectedAppLookup(String(((message.params ?? {}) as Json).name ?? "")) });
    else proxyTransportLost("connectors");
  } catch (error) {
    if (error instanceof ConnectorApplicationRefusal) {
      if (id !== undefined) send(req, method === "tools/call" ? textResult(id, error.message, true) : jsonRpcError(id, error.message));
    } else if (id !== undefined) proxyTransportLost("connectors");
  }
}

startCachePruning();
const input = readline.createInterface({ input: process.stdin, terminal: false });
input.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: Json;
  try {
    // A call names the service's own id from here on, whichever name the engine used.
    message = serviceMessage(JSON.parse(trimmed) as Json);
  } catch {
    return;
  }
  const req = catalog.observeRequest(trimmed);
  void req.published.then(() => handle(message, req)).catch((error) => {
    if (message.id === undefined) return;
    const method = String(message.method ?? "");
    const messageText = error instanceof Error ? error.message : String(error);
    if (method === "tools/call") send(req, textResult(message.id, messageText, true));
    else send(req, jsonRpcError(message.id, messageText));
  });
});
// Input closed and SIGTERM (the engine's turn-end process-group stop) leave by the same path, as computer-proxy.ts does: the
// final write receipt and exit 0, or the exit code a sealed refusal already set. process.on, never once: the io-proxy launcher forwards a second SIGTERM.
const inputClosed = () => void exitEntryWithChildIoReceipt();
input.on("close", inputClosed);
process.on("SIGTERM", inputClosed);
