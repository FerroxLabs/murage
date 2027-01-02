import { registerBusyloopPayloadSite, fluxRouteFor } from "../../shared/flux-route.ts";
import { inspectFluxResponse } from "./flux-busyloop-readers.ts";
// Shared local-host inject — the sidecar workflow, inside the picker.
// Probe Ollama / LM Studio / llama.cpp / vLLM / SGLang / oMLX / EXO /
// Unsloth plus the servers the user added under Settings → Models → Local
// models, list whatever they serve under Custom on every agent, and decode a
// pick back into a host + API id the selected driver can inject.
//
// TRUST BOUNDARY: `decodeInjectId` only accepts a host that is either one of
// the fixed loopback entries below or a user-added server that passes the
// add-time address rule again on this read (server/local-servers.ts). Every
// engine writer starts from `decodeInjectId`/`localHost`, so an address that
// fails validation never reaches a CLI config.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ModelCatalog } from "../contracts.ts";
import {
  classifyLocalHostname,
  isOllamaCloudModel,
  llamaCppModelId,
  LOCAL_ENGINE_SURFACE,
  LOCAL_SERVER_KIND_LABELS,
  USER_LOCAL_SERVER_ID,
  localPickerModel,
  localServerDisplayLabel,
  type LocalContextReading,
  type LocalServerKind,
  type LocalToolTestOutcome,
} from "../../shared/local-models.ts";
import { codexProviderTableArgs } from "../flux-routing.ts";
import { checkLocalServerUrl } from "../local-address-guard.ts";
import { cachedLocalToolTest, localAddressGeneration, localAddressOwner, localServerMoved, readLocalServers, userLocalServer, type StoredLocalServer } from "../local-servers.ts";

export { localEntries } from "../local-servers.ts";

export interface LocalHost {
  id: string;
  label: string;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  kind: LocalServerKind;
  /** "added" = user-added in Settings; absent = one of the fixed loopback entries. */
  source?: "added";
  /** User-given name (added servers only). */
  name?: string;
}

// Placeholder keys: local servers started without --api-key accept any bearer.
export const LOCAL_HOSTS: LocalHost[] = [
  { id: "omlx", label: "oMLX", kind: "omlx", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "omlx" },
  // llama-server's default port is also 8080. Which of the two answers is
  // decided by fingerprint (`/props` vs `/v1/models/status`), so llama.cpp is
  // never labelled "oMLX". Kept after `omlx` so older `omlx::` picks decode.
  { id: "llamacpp", label: "llama.cpp", kind: "llamacpp", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "local" },
  { id: "ollama", label: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "ollama" },
  { id: "local_ollama", label: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "ollama" },
  { id: "exo", label: "EXO", kind: "exo", baseUrl: "http://127.0.0.1:52415/v1", apiKey: "exo" },
  { id: "lmstudio", label: "LM Studio", kind: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1", apiKey: "lm-studio" },
  { id: "unsloth", label: "Unsloth", kind: "unsloth", baseUrl: "http://127.0.0.1:8888/v1", apiKeyEnv: "UNSLOTH_STUDIO_AUTH_TOKEN" },
  { id: "unsloth_api", label: "Unsloth", kind: "unsloth", baseUrl: "http://127.0.0.1:8888/v1", apiKeyEnv: "UNSLOTH_STUDIO_AUTH_TOKEN" },
  { id: "vllm", label: "vLLM", kind: "vllm", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "local" },
  { id: "sglang", label: "SGLang", kind: "sglang", baseUrl: "http://127.0.0.1:30000/v1", apiKey: "local" },
];

export const INJECT_SEP = "::";

const HOST_BY_ID = new Map(LOCAL_HOSTS.map((host) => [host.id, host]));
// `@` carries LM Studio's quant variant ("publisher/model@q4_k_m").
const MODEL_ID = /^[\w][\w./:+@-]*$/;

function hostFromStored(server: StoredLocalServer): LocalHost {
  return {
    id: server.id,
    label: localServerDisplayLabel(server.kind, server.name),
    kind: server.kind,
    baseUrl: server.apiBase,
    // Keyless servers still get a harmless placeholder: several CLIs refuse
    // an empty key. The stored key is only ever written for this origin.
    apiKey: server.apiKey ?? "local",
    source: "added",
    name: server.name,
  };
}

/** Built-in loopback hosts plus every valid user-added server. */
export function allLocalHosts(): LocalHost[] {
  const added = readLocalServers().map(hostFromStored);
  return [...LOCAL_HOSTS.filter(host => !added.some(row => row.baseUrl === host.baseUrl)), ...added];
}

// Loaded-context readings (spec T2). Filled by every probe and by the Local
// models test; read synchronously by the engine writers that size a model's
// window (Pi, Kimi, Fuigo) instead of hardcoding one.
//
// One key per server address and kind, never per host id: the built-in
// `ollama` and `local_ollama` ids (and an added server on the same address)
// are one server, so a probe, a test and an engine writer all read and write
// the same reading whichever id the pick carries (M10, Astra r2 High).
// Each reading carries the address generation its read started under
// (local-servers.ts). A writer takes its fence from the host it sends to,
// before its first await, and never re-resolves a host id at write time: a
// reply from a server's old address, or one that lands after an add, edit or
// delete at its address, is dropped (Astra 49db4e1188 High). OLLAMA-NOTE r4.
const contextReadings = new Map<string, { reading: LocalContextReading; generation: number }>();

export interface LocalContextFence {
  owner: string;
  generation: number;
}

/** Taken from the host a read is sent to, before the read's first await. */
export function contextFence(host: LocalHost): LocalContextFence {
  const owner = localAddressOwner(host.kind, host.baseUrl);
  return { owner, generation: localAddressGeneration(owner) };
}

export function rememberLocalContext(fence: LocalContextFence, model: string, reading: LocalContextReading): void {
  if (localAddressGeneration(fence.owner) !== fence.generation) return;
  contextReadings.set(`${fence.owner}${INJECT_SEP}${model}`, { reading, generation: fence.generation });
}

/** The reading at a host's address, when it was taken under the address's current generation. */
export function cachedHostContext(host: LocalHost, model: string): LocalContextReading | undefined {
  const owner = localAddressOwner(host.kind, host.baseUrl);
  const entry = contextReadings.get(`${owner}${INJECT_SEP}${model}`);
  return entry && entry.generation === localAddressGeneration(owner) ? entry.reading : undefined;
}

export function cachedLocalContext(hostId: string, model: string): LocalContextReading | undefined {
  const host = localHost(hostId);
  return host ? cachedHostContext(host, model) : undefined;
}

/** The probed window for an inject pick, when Murage has read one. */
export function localContextWindow(hostId: string, model: string): number | undefined {
  const reading = cachedLocalContext(hostId, model);
  return reading?.contextWindow;
}

export function clearLocalContextCacheForTests(): void {
  contextReadings.clear();
}

/**
 * M10 R2d: Ollama runs this model on ollama.com. True for the cloud tag, or
 * when an `/api/show` read this server session stored a cloud reading for it
 * at this host's address (any of its ids). Memory only; false for every other
 * server kind, whatever the model is called (M10 scope guard). Keyed by the
 * host object's address, so a reply checked after an await is checked against
 * the address it came from.
 */
export function isKnownOllamaCloudHost(host: LocalHost, model: string): boolean {
  if (host.kind !== "ollama") return false;
  if (isOllamaCloudModel(model)) return true;
  return cachedHostContext(host, model)?.cloud === true;
}

export function isKnownOllamaCloud(hostId: string, model: string): boolean {
  const host = localHost(hostId);
  return host ? isKnownOllamaCloudHost(host, model) : false;
}

export interface InjectedModel {
  id: string;
  host: string;
  model: string;
  label: string;
  /** The server, named the way the picker and the settings card name it
   *  ("llama.cpp on a local box"). Spec V3. */
  server: string;
  /** Outcome of the last Local models tool test for this server+model, if any.
   *  `failed` is what the picker marks with a warning. Spec V3. */
  tools?: "pass" | "partial" | "failed";
  /** In VRAM / running on the host right now — Custom pins these first. */
  loaded?: boolean;
  /** A saved picker row alone cannot resolve a bare model to this host. */
  offlinePin?: true;
  /** Where the answers come from, only when it is known (localModelPlace). */
  place?: "here" | "elsewhere";
  /** the host's own word on the model's context window (Ollama reports it
   * for running models in /api/ps) — sizes the model-facing rebuild instead
   * of guessing from the name */
  contextWindow?: number;
}

/** Ollama's /api/ps lists running models with their context_length; a
 * small model's real window matters more than a big one's — an 8k model
 * guessed at 32k gets a rebuild it cannot hold. */
export function contextWindowsFromPs(extra: unknown, isKnownCloud?: (id: string) => boolean): Map<string, number> {
  const out = new Map<string, number>();
  const rec = extra && typeof extra === "object" ? (extra as { models?: unknown }) : null;
  if (!rec || !Array.isArray(rec.models)) return out;
  for (const m of rec.models) {
    if (!m || typeof m !== "object") continue;
    const row = m as { name?: unknown; model?: unknown; context_length?: unknown };
    const id = typeof row.model === "string" ? row.model : typeof row.name === "string" ? row.name : null;
    const ctx = typeof row.context_length === "number" && Number.isFinite(row.context_length) && row.context_length > 0 ? row.context_length : null;
    // M10 R2b: a cloud model's row is neither its own reading nor part of the
    // base-name minimum, so it can never shrink a local sibling (P2).
    if (id && (isOllamaCloudModel(id) || isKnownCloud?.(id))) continue;
    if (id && ctx) {
      out.set(id, ctx);
      const baseId = id.split(":")[0]!;
      const current = out.get(baseId);
      out.set(baseId, current === undefined ? ctx : Math.min(current, ctx));
    }
  }
  return out;
}

export function encodeInjectId(host: string, model: string): string {
  return `${host}${INJECT_SEP}${model}`;
}

function resolveInject(id: string | null | undefined) {
  if (!id) return null;
  const sep = id.indexOf(INJECT_SEP);
  if (sep <= 0) return null;
  const provider = id.slice(0, sep);
  const model = id.slice(sep + INJECT_SEP.length);
  if (!MODEL_ID.test(model)) return null;
  const host = localHost(provider);
  return host ? { provider, host, model } : null;
}

/** Bind the original picker id before any startup wait. An engine alias is never a picker id. */
export function localTurnModel(id: string | null | undefined) {
  const inject = resolveInject(id);
  if (!inject) return null;
  const { owner, generation } = contextFence(inject.host);
  return { ...inject, current: () => localAddressGeneration(owner) === generation };
}

export function modelUnavailable(model: string) {
  return { message: `${model.slice(0, 200)}: unavailable`, errorKind: "model_unavailable", nothingSent: true as const };
}

export function decodeInjectId(id: string | null | undefined): { host: string; model: string } | null {
  const inject = resolveInject(id);
  return inject ? { host: inject.host.id, model: inject.model } : null;
}

/** A fixed loopback host, or a user-added server re-validated on this read. */
export function localHost(id: string): LocalHost | undefined {
  const builtIn = HOST_BY_ID.get(id);
  // Existing automatic picks follow the saved server only while it owns this exact address.
  const stored = builtIn ? readLocalServers().find(server => server.apiBase === builtIn.baseUrl) : userLocalServer(id);
  return stored ? hostFromStored(stored) : builtIn;
}

export function injectedApiModel(id: string | null | undefined): string | null {
  return decodeInjectId(id)?.model ?? null;
}

/**
 * Map a picker / leftover API id onto a live `host::model` inject id.
 * Claude Code's settings.model is the last slug it used (e.g.
 * `orcarouter/Qwen3.8-27B-Uncensored-GGUF`) and is not host-encoded, so a
 * Custom pick of that leftover would otherwise skip inject and demand /login.
 */
export function resolveInjectId(
  modelId: string | null | undefined,
  extras: readonly InjectedModel[],
): string | null | undefined {
  if (!modelId) return modelId;
  if (decodeInjectId(modelId)) return modelId;
  const matches = extras.filter((row) => row.id === modelId || row.model === modelId);
  const match = matches.find((row) => row.loaded) ?? matches[0];
  return match?.id ?? modelId;
}

/** Anthropic-compatible base (Claude Code wants this without a trailing /v1). */
export function anthropicBaseUrl(host: LocalHost): string {
  return host.baseUrl.replace(/\/v1\/?$/, "");
}

export function hostApiKey(host: LocalHost, env: Record<string, string | undefined> = process.env): string {
  if (host.apiKeyEnv && env[host.apiKeyEnv]) return env[host.apiKeyEnv]!;
  if (host.apiKey) return host.apiKey;
  if (host.id === "unsloth" || host.id === "unsloth_api") {
    const fromFile = readUnslothKey(env);
    if (fromFile) return fromFile;
  }
  return "local";
}

const CODEX_RESERVED_PROVIDERS = new Set(["openai", "ollama", "lmstudio"]);

/**
 * Configure the custom local providers on the Codex app-server without
 * rewriting the user's config.toml. Provider secrets ride in the child
 * environment; argv only contains the corresponding environment key name.
 *
 * Codex makes the request itself, so this is the last point at which Murage
 * can check where `base_url` actually points before the key is handed to the
 * child. An address that fails the check yields no provider table at all —
 * the same outcome as an unknown host, which Codex refuses at spawn — rather
 * than a table that would send the key to a cloud metadata endpoint.
 */
export async function codexLocalProviderArgs(
  env: Record<string, string | undefined>,
  modelId: string | null | undefined,
): Promise<string[]> {
  // Codex selects the bot's original provider on start and resume, even after its address gets a saved server id.
  const inject = resolveInject(modelId);
  if (!inject || CODEX_RESERVED_PROVIDERS.has(inject.provider)) return [];
  const { provider, host } = inject;
  if (!(await checkLocalServerUrl(host.baseUrl)).ok) return [];
  const envKey = `MURAGE_LOCAL_${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
  env[envKey] = hostApiKey(host, env);
  return codexProviderTableArgs(provider, { name: host.label, baseUrl: host.baseUrl, envKey });
}

function firstUnslothToken(row: unknown): string | null {
  if (!row || typeof row !== "object") return null;
  const rec = row as { minted?: unknown; saved?: unknown; api_key?: unknown };
  for (const bucket of [rec.minted, rec.saved]) {
    if (typeof bucket === "string" && bucket) return bucket;
    if (Array.isArray(bucket)) {
      const token = bucket.find((value) => typeof value === "string" && value);
      if (typeof token === "string") return token;
    }
  }
  if (typeof rec.api_key === "string" && rec.api_key) return rec.api_key;
  return null;
}

function readUnslothKey(env: Record<string, string | undefined>): string | null {
  const home = env.HOME || env.USERPROFILE || homedir();
  try {
    const raw = registerBusyloopPayloadSite("read", JSON.parse(readFileSync(join(home, ".unsloth", "studio", "auth", "agent_api_key.json"), "utf8"))) as {
      api_key?: unknown;
      servers?: unknown;
    };
    // Older Studio wrote `{ api_key }`. Current Studio writes
    // `{ servers: { "http://127.0.0.1:8888": { minted: ["sk-unsloth-…"] } } }`.
    // Prefer the localhost minted token so a stale mixed-format file cannot
    // win; keep the top-level key as fallback.
    if (raw.servers && typeof raw.servers === "object") {
      const servers = raw.servers as Record<string, unknown>;
      for (const url of ["http://127.0.0.1:8888", "http://localhost:8888"]) {
        const token = firstUnslothToken(servers[url]);
        if (token) return token;
      }
      for (const row of Object.values(servers)) {
        const token = firstUnslothToken(row);
        if (token) return token;
      }
    }
    if (typeof raw.api_key === "string" && raw.api_key) return raw.api_key;
    return null;
  } catch {
    return null;
  }
}

/** Chat model ids from a /v1/models, /api/tags or status payload (embeddings dropped). */
export function localModelIds(payload: unknown): string[] {
  return idsFromModelsPayload(payload);
}

function idsFromModelsPayload(payload: unknown): string[] {
  const records = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : payload && typeof payload === "object" && Array.isArray((payload as { models?: unknown }).models)
        ? (payload as { models: unknown[] }).models
        : [];
  return records.flatMap((record) => {
    if (typeof record === "string") return MODEL_ID.test(record) ? [record] : [];
    if (!record || typeof record !== "object") return [];
    const id = (record as { id?: unknown; name?: unknown }).id ?? (record as { name?: unknown }).name;
    if (typeof id !== "string" || !MODEL_ID.test(id)) return [];
    const low = id.toLowerCase();
    if (low.includes("embed") || low.includes("bge-") || low.includes("nomic")) return [];
    return [id];
  });
}

export interface LocalJsonAnswer {
  ok: boolean;
  status: number;
  /** Parsed body, or null when it was not JSON. */
  json: unknown;
}

/**
 * One JSON request to a local server. `redirect: "error"` on purpose: the key
 * in the Authorization header belongs to this origin only, and a redirect is
 * the one way a server could forward it somewhere else. Null = no answer
 * (network error, timeout, refused redirect, or a local name that no longer
 * resolves only to local addresses — checked again before every request).
 */
export async function localRequestJson(
  url: string,
  env: Record<string, string | undefined>,
  host: LocalHost,
  fetchImpl: typeof fetch,
  init: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {},
): Promise<LocalJsonAnswer | null> {
  if (!(await checkLocalServerUrl(url)).ok) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 1200);
  timer.unref?.();
  try {
    const response = await fetchImpl(fluxRouteFor(url).requestUrl, {
      method: init.method ?? "GET",
      signal: controller.signal,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${hostApiKey(host, env)}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const fluxResponse = await inspectFluxResponse(response, fluxRouteFor(url).routed, controller.signal, true);
    if (fluxResponse.decision && fluxResponse.decision.action !== "PASS") return {ok:false, status:response.status, json:null};
    let json: unknown = null;
    try {
      json = fluxResponse.rawBody !== undefined ? registerBusyloopPayloadSite("read", JSON.parse(fluxResponse.rawBody)) : await registerBusyloopPayloadSite("read", response.json());
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, json };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function timedJson(
  url: string,
  env: Record<string, string | undefined>,
  host: LocalHost,
  fetchImpl: typeof fetch,
): Promise<unknown | null> {
  const answer = await localRequestJson(url, env, host, fetchImpl);
  return answer?.ok ? answer.json : null;
}

/** Which of this host's models are actually in memory / running. */
export function loadedIdsFromPayloads(_host: LocalHost, catalog: unknown, extra: unknown): Set<string> {
  const loaded = new Set<string>();
  const catalogIds = new Set(idsFromModelsPayload(catalog));
  const add = (id: string) => {
    const base = id.split(":")[0]!;
    if (catalogIds.size && !catalogIds.has(id) && !catalogIds.has(base)) return;
    if (!MODEL_ID.test(id)) return;
    loaded.add(id);
    if (catalogIds.has(base)) loaded.add(base);
  };

  if (extra && typeof extra === "object") {
    const rec = extra as {
      default_model?: unknown;
      models?: unknown;
      data?: unknown;
    };
    const running = Array.isArray(rec.models)
      ? rec.models
      : Array.isArray(rec.data)
        ? rec.data
        : [];
    // oMLX /v1/models/status lists every model with loaded:true/false.
    // /health only has default_model, which is the configured default — not
    // necessarily what is in memory. Prefer explicit flags when present.
    const hasLoadedFlags = running.some(
      (row) => row && typeof row === "object" && ("loaded" in row || "state" in row),
    );
    if (!hasLoadedFlags && typeof rec.default_model === "string") add(rec.default_model);
    for (const row of running) {
      if (typeof row === "string") {
        if (!hasLoadedFlags) add(row);
        continue;
      }
      if (!row || typeof row !== "object") continue;
      const item = row as { name?: unknown; model?: unknown; id?: unknown; state?: unknown; loaded?: unknown };
      const id =
        (typeof item.name === "string" && item.name) ||
        (typeof item.model === "string" && item.model) ||
        (typeof item.id === "string" && item.id) ||
        "";
      if (!id) continue;
      const state = typeof item.state === "string" ? item.state.toLowerCase() : "";
      if (item.loaded === false || state === "not-loaded" || state === "unloaded") continue;
      if (item.loaded === true || state === "loaded" || state === "idle" || !hasLoadedFlags) {
        add(id);
      }
    }
  }

  if (!loaded.size && catalog && typeof catalog === "object") {
    const rec = catalog as { default_model?: unknown; data?: unknown };
    if (typeof rec.default_model === "string") add(rec.default_model);
    const records = Array.isArray(rec.data) ? rec.data : [];
    for (const row of records) {
      if (!row || typeof row !== "object") continue;
      const item = row as { id?: unknown; state?: unknown; loaded?: unknown };
      if (typeof item.id !== "string") continue;
      const state = typeof item.state === "string" ? item.state.toLowerCase() : "";
      if (item.loaded === true || state === "loaded") add(item.id);
    }
  }

  return loaded;
}

function loadedProbeUrl(host: LocalHost): string | null {
  const origin = anthropicBaseUrl(host);
  if (host.kind === "omlx") return `${origin}/v1/models/status`;
  if (host.kind === "ollama") return `${origin}/api/ps`;
  if (host.kind === "lmstudio") return `${origin}/api/v0/models`;
  if (host.kind === "llamacpp") return `${origin}/props`;
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** llama-server's `/props` — the one endpoint oMLX and other servers do not have. */
export function isLlamaCppProps(payload: unknown): boolean {
  const rec = record(payload);
  if (!rec) return false;
  return (
    record(rec.default_generation_settings) !== null ||
    positiveInt(rec.n_ctx) !== undefined ||
    typeof rec.model_path === "string" ||
    typeof rec.build_info === "string" ||
    positiveInt(rec.total_slots) !== undefined
  );
}

/** Per-slot context llama-server was started with (`-c`, divided across `-np`). */
export function contextFromLlamaProps(payload: unknown): number | undefined {
  const rec = record(payload);
  if (!rec) return undefined;
  return positiveInt(record(rec.default_generation_settings)?.n_ctx) ?? positiveInt(rec.n_ctx);
}

function modelRows(payload: unknown): Array<Record<string, unknown>> {
  const rec = record(payload);
  const rows = Array.isArray(payload) ? payload : Array.isArray(rec?.data) ? rec.data : Array.isArray(rec?.models) ? rec.models : [];
  return rows.map(record).filter((row): row is Record<string, unknown> => row !== null);
}

/** How many model rows a catalog payload offered, usable id or not. One row
 *  (or none) means a single-model server; more means llama.cpp router mode,
 *  where the `model` field really selects and must never be rewritten. */
export function localModelRowCount(payload: unknown): number {
  return modelRows(payload).length;
}

function rowId(row: Record<string, unknown>): string | null {
  const id = row.id ?? row.model ?? row.name;
  return typeof id === "string" && MODEL_ID.test(id) ? id : null;
}

/** vLLM (`max_model_len`), SGLang and other servers that put the window on /v1/models rows. */
export function contextWindowsFromModelRows(payload: unknown): Map<string, LocalContextReading> {
  const out = new Map<string, LocalContextReading>();
  for (const row of modelRows(payload)) {
    const id = rowId(row);
    const window =
      positiveInt(row.max_model_len) ??
      positiveInt(row.context_length) ??
      positiveInt(row.context_window) ??
      positiveInt(row.max_context_length);
    if (id && window) out.set(id, { contextWindow: window, source: "models-endpoint" });
  }
  return out;
}

/** LM Studio `/api/v0/models`: the loaded instance's context, plus the model maximum. */
export function contextWindowsFromLmStudio(payload: unknown): Map<string, LocalContextReading> {
  const out = new Map<string, LocalContextReading>();
  for (const row of modelRows(payload)) {
    const id = rowId(row);
    if (!id) continue;
    const loaded = typeof row.state === "string" && row.state.toLowerCase() === "loaded";
    const loadedWindow = positiveInt(row.loaded_context_length);
    const max = positiveInt(row.max_context_length);
    if (!loadedWindow && !max) continue;
    out.set(id, {
      ...(loadedWindow ? { contextWindow: loadedWindow } : {}),
      ...(max ? { maxContextWindow: max } : {}),
      source: "lmstudio",
      loaded,
    });
  }
  return out;
}

export interface LmStudioNativeCatalog {
  ids: string[];
  loaded: Set<string>;
  contexts: Map<string, LocalContextReading>;
}

/**
 * LM Studio 0.4 (the Bionic app) lists every downloaded model at
 * GET /api/v1/models; the chat id is `key`. A loaded model reports the
 * context it was loaded with; one on disk reports only its maximum, which is
 * not the window LM Studio will give it, so that stays a maximum. Embedding
 * and other non-chat rows are left out. Null = not this API.
 */
export function lmStudioNativeCatalog(payload: unknown): LmStudioNativeCatalog | null {
  const rec = record(payload);
  if (!rec || !Array.isArray(rec.models)) return null;
  const ids: string[] = [];
  const loaded = new Set<string>();
  const contexts = new Map<string, LocalContextReading>();
  for (const value of rec.models) {
    const row = record(value);
    if (!row || row.type !== "llm" || typeof row.key !== "string" || !MODEL_ID.test(row.key)) continue;
    const key = row.key;
    if (ids.includes(key)) continue;
    const instances = Array.isArray(row.loaded_instances) ? row.loaded_instances : [];
    let window: number | undefined;
    for (const instance of instances) {
      const length = positiveInt(record(record(instance)?.config)?.context_length);
      if (length !== undefined) window = window === undefined ? length : Math.min(window, length);
    }
    const max = positiveInt(row.max_context_length);
    const isLoaded = instances.length > 0;
    ids.push(key);
    if (isLoaded) loaded.add(key);
    if (window || max) {
      contexts.set(key, {
        ...(window ? { contextWindow: window } : {}),
        ...(max ? { maxContextWindow: max } : {}),
        source: "lmstudio",
        loaded: isLoaded,
      });
    }
  }
  return { ids, loaded, contexts };
}

/** At least one chat row: enough to tell LM Studio's native API from an
 *  unrelated server that happens to answer the path. */
export function isLmStudioNativeCatalog(payload: unknown): boolean {
  return (lmStudioNativeCatalog(payload)?.ids.length ?? 0) > 0;
}

/** llama-server single-model mode serves exactly its loaded model; router mode
 *  marks each row `status.value`. vLLM / SGLang serve what they loaded. */
function servedModelIds(host: LocalHost, catalog: unknown): Set<string> {
  const out = new Set<string>();
  if (host.kind !== "llamacpp" && host.kind !== "vllm" && host.kind !== "sglang") return out;
  for (const row of modelRows(catalog)) {
    const id = rowId(row);
    if (!id) continue;
    const status = record(row.status)?.value ?? row.status;
    if (typeof status === "string" && status.toLowerCase() !== "loaded") continue;
    out.add(id);
  }
  return out;
}

/** Where Ollama runs its models, as far as its two lists say so: a cloud name, or a row that carries the remote it points at, runs
 *  elsewhere; what it runs now (/api/ps) runs here. A row without a remote proves nothing: a copy of a cloud model can look like
 *  that until it is asked for by itself, so such a model is left out. */
export function ollamaPlaces(tags: unknown, running: unknown): Map<string, "here" | "elsewhere"> {
  const out = new Map<string, "here" | "elsewhere">();
  const read = (list: unknown, say: (id: string, cloud: boolean) => void) => {
    const rows = record(list)?.models;
    if (Array.isArray(rows)) for (const value of rows) {
      const row = record(value);
      if (row) for (const id of [row.model, row.name]) if (typeof id === "string") say(id, isOllamaCloudModel(id, row));
    }
  };
  read(running, (id, cloud) => out.set(id, cloud ? "elsewhere" : "here"));
  read(tags, (id, cloud) => { if (cloud) out.set(id, "elsewhere"); });
  return out;
}

const ROW_OWNER: Partial<Record<LocalServerKind, string>> = { vllm: "vllm", sglang: "sglang", exo: "exo", omlx: "omlx", unsloth: "unsloth-studio" };
/** A gateway can mix a server's own inventory with paid upstream models. Only its inventory proves place. */
function localInventory(kind: LocalServerKind, catalog: unknown, extra: unknown, native: LmStudioNativeCatalog | null, loaded: Set<string>) {
  const rows = modelRows(catalog), owner = ROW_OWNER[kind];
  if (native) return native.ids;
  if (kind === "lmstudio") return modelRows(extra).filter(row => row.state === "loaded" || row.state === "not-loaded").map(rowId);
  if (kind === "llamacpp" && isLlamaCppProps(extra)) {
    if (rows.length <= 1 && rows[0]?.owned_by == null) return [...loaded];
    return rows.filter(row => row.owned_by === "llamacpp" && loaded.has(rowId(row) ?? "")).map(rowId);
  }
  if (owner && rows.every(row => row.owned_by === owner) && rows.length) return rows.map(rowId);
  if (kind === "omlx") return modelRows(extra).filter(row => typeof row.loaded === "boolean").map(rowId);
  return [];
}

/** Whether a model answers on this computer: the one place this is decided, and the picker shows only what it says. Said only when it
 *  is known: a server on another machine, one that was not recognised or not asked yet (it may pass every message on) and an Ollama
 *  that did not list the model stay unsaid. */
export function localModelPlace(host: LocalHost, model: string, page?: Pick<LocalHostPage, "recognised" | "places">): "here" | "elsewhere" | undefined {
  if (isKnownOllamaCloudHost(host, model)) return "elsewhere";
  let address: string;
  try { address = new URL(host.baseUrl).hostname; } catch { return undefined; }
  const place = page?.places?.get(model);
  return place === "here" && classifyLocalHostname(address) !== "loopback" ? undefined : place;
}

export interface LocalHostPage {
  /** What answered proved to be this kind of server. */
  recognised: boolean;
  /** Only the models the server identified as its own or remote. */
  places?: Map<string, "here" | "elsewhere">;
  /** The host these rows belong to (fingerprinted when two share an address). */
  host: LocalHost;
  /** Every host id at this address (aliases such as `local_ollama`). */
  aliases: string[];
  reachable: boolean;
  previouslyDetected?: boolean;
  changed?: boolean;
  ids: string[];
  loaded: Set<string>;
  contexts: Map<string, LocalContextReading>;
}

/**
 * Probe one address. Where oMLX and llama.cpp share :8080 the answer decides
 * the label: llama-server has `/props`, oMLX has `/v1/models/status`. A server
 * that has neither keeps llama-server's id, whose default port that is, but goes
 * by its address: it was not recognised.
 */
async function probeHostGroup(
  group: LocalHost[],
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
): Promise<LocalHostPage> {
  let host = group[0]!;
  // Fences before the first await: whichever row answers, its readings are
  // stored under this address as it was when the probe started.
  const fences = new Map(group.map((row) => [row.kind, contextFence(row)]));
  const root = anthropicBaseUrl(host);
  const catalogUrl = `${host.baseUrl.replace(/\/$/, "")}/models`;
  const llama = group.find((row) => row.kind === "llamacpp");
  const omlx = group.find((row) => row.kind === "omlx");
  let catalog: unknown | null;
  let extra: unknown | null;
  let native: LmStudioNativeCatalog | null = null;
  let places: Map<string, "here" | "elsewhere"> | undefined;
  let tags: unknown = null;
  if (llama && omlx) {
    const [listed, props, status] = await Promise.all([
      timedJson(catalogUrl, env, host, fetchImpl),
      timedJson(`${root}/props`, env, host, fetchImpl),
      timedJson(`${root}/v1/models/status`, env, host, fetchImpl),
    ]);
    catalog = listed;
    if (isLlamaCppProps(props)) [host, extra] = [llama, props];
    else if (status !== null) [host, extra] = [omlx, status];
    else [host, extra] = [llama, null];
  } else {
    const extraUrl = loadedProbeUrl(host);
    // Only a server known as LM Studio is asked for its native catalog: any
    // other local server would get a request it never serves.
    const nativeUrl = host.kind === "lmstudio" ? `${root}/api/v1/models` : null;
    // A gateway can expose more models through /v1 than through Ollama's tags.
    let nativePayload: unknown | null;
    [catalog, extra, nativePayload, tags] = await Promise.all([
      timedJson(catalogUrl, env, host, fetchImpl),
      extraUrl ? timedJson(extraUrl, env, host, fetchImpl) : null,
      nativeUrl ? timedJson(nativeUrl, env, host, fetchImpl) : null,
      host.kind === "ollama" ? timedJson(`${root}/api/tags`, env, host, fetchImpl) : null,
    ]);
    const parsed = nativeUrl ? lmStudioNativeCatalog(nativePayload) : null;
    // A parsed native list is the answer even with no chat model in it (only embeddings downloaded): falling back
    // to /v1/models would bring the embeddings back as chat models (Astra r1 Medium).
    if (parsed) native = parsed;
  }
  const added = host.source === "added";
  // A built-in port can change identity or be taken over by an added server. Keep its readings separate.
  const key = added ? host.baseUrl.replace(/\/$/, "") : group[0]!.id;
  const fence = fences.get(host.kind)!;
  const cached = lastPages.get(key);
  const sameGeneration = cached?.fence.owner === fence.owner && cached.fence.generation === fence.generation;
  const previous = added && !sameGeneration ? undefined : cached?.page;
  // LM Studio 0.4: the native list is the downloaded chat models by the id
  // chat accepts; /v1/models there names quant variants and embeddings too.
  const tagsRead = Array.isArray(record(tags)?.models);
  const tagIds = tagsRead ? idsFromModelsPayload(tags) : [];
  if (tagIds.length) places = ollamaPlaces(tags, extra);
  // Neither a failed tags read nor a list that leaves a cloud model out changes that it runs in the cloud: only an answer about that
  // model can. "On this computer" is never kept that way: the name may have become a cloud model since.
  if (host.kind === "ollama" && sameGeneration) for (const [id, place] of previous?.places ?? []) {
    if (place === "elsewhere" && !places?.has(id)) places = new Map(places).set(id, place);
  }
  const catalogIds = native ? native.ids : catalog ? idsFromModelsPayload(catalog) : [];
  const extraIds = !native && extra && host.kind !== "llamacpp" ? idsFromModelsPayload(extra) : [];
  const loaded = native
    ? new Set(native.loaded)
    : host.kind === "llamacpp" || host.kind === "vllm" || host.kind === "sglang"
      ? servedModelIds(host, catalog)
      : loadedIdsFromPayloads(host, catalog ?? extra, extra);
  const ids = [...new Set([...catalogIds, ...tagIds, ...extraIds, ...loaded])];
  // A single-model llama-server names its model by the path it was given, so
  // on Windows every id it reports is rejected by MODEL_ID and the card ends up
  // "running, no models". `llamaCppModelId` recovers the file's own name, which
  // addresses the same model because this mode ignores the request's `model`
  // field. Router mode (more than one row) is left exactly as reported.
  if (!ids.length && host.kind === "llamacpp" && localModelRowCount(catalog) <= 1) {
    const props = record(extra);
    const derived = llamaCppModelId(props?.model_alias) ?? llamaCppModelId(props?.model_path);
    if (derived) {
      ids.push(derived);
      loaded.add(derived);
    }
  }

  const contexts = new Map<string, LocalContextReading>(contextWindowsFromModelRows(catalog));
  if (host.kind === "ollama") {
    const known = (id: string) => isKnownOllamaCloudHost(host, id);
    for (const [id, window] of contextWindowsFromPs(extra, known)) contexts.set(id, { contextWindow: window, source: "ollama-ps", loaded: true });
    // A cloud model's window is only its /api/show reading: no page source (a
    // catalog row's length, a sibling's base-name minimum) becomes its reading
    // or overwrites the cached cloud one. Applied last, to the whole page.
    for (const id of [...contexts.keys()]) if (known(id)) contexts.delete(id);
  } else if (host.kind === "lmstudio") {
    for (const [id, reading] of contextWindowsFromLmStudio(extra)) contexts.set(id, reading);
    if (native) for (const [id, reading] of native.contexts) contexts.set(id, reading);
  } else if (host.kind === "llamacpp") {
    const window = contextFromLlamaProps(extra);
    if (window) for (const id of loaded) contexts.set(id, { contextWindow: window, source: "llamacpp-props", loaded: true });
  }
  if (host.kind !== "ollama") {
    places = new Map();
    for (const id of localInventory(host.kind, catalog, extra, native, loaded)) if (id) places.set(id, "here");
  }
  const known = tagIds.length > 0 || ids.some(id => places?.has(id)) || (host.kind === "llamacpp" && isLlamaCppProps(extra));
  // Murage's own name for a port is a guess until then, so its models go by the address; a name the owner gave stays.
  if (!known && ids.length && host.source !== "added") host = { ...host, label: new URL(host.baseUrl).host };
  const aliases = group.filter((row) => row.kind === host.kind).map((row) => row.id);
  for (const [id, reading] of contexts) rememberLocalContext(fence, id, reading);
  const page: LocalHostPage = { recognised: known, host, aliases, reachable: catalog !== null || tags !== null || extra !== null || native !== null, ids, loaded, contexts, ...(places ? { places } : {}) };
  if (added && localAddressGeneration(fence.owner) !== fence.generation) return { ...page, places: undefined, contexts: new Map() };
  if (!added && !page.reachable) {
    if (!previous) return page;
    page.previouslyDetected = true;
    page.host = previous.host;
    page.aliases = previous.aliases;
  }
  const previousIds = new Set(previous?.ids);
  page.changed = !previous || previous.host.id !== page.host.id || previous.reachable !== page.reachable
    || previousIds.size !== ids.length || ids.some(id => !previousIds.has(id))
    || previous.places?.size !== page.places?.size
    || [...(page.places ?? [])].some(([id, place]) => previous.places?.get(id) !== place);
  lastPages.set(key, { page, fence });
  return page;
}

/** Probe a single host (a server just added or edited). */
export function probeLocalHost(
  host: LocalHost,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<LocalHostPage> {
  return probeHostGroup([host], env, fetchImpl);
}

/**
 * One catalog refresh = one scope. Every driver's catalog merge inside it shares
 * a single probe per address (so eight engines cost one request pair per host,
 * not sixteen sockets), and a background refresh (`onDemand: false`) never
 * probes user-added servers on its own: it shows their last stored result. The
 * owner opening model choice ("Check again"), the Local models screen or a turn
 * probes them for real.
 */
export interface LocalProbeScope {
  onDemand: boolean;
  pages: Map<string, Promise<LocalHostPage>>;
}
const probeScope = new AsyncLocalStorage<LocalProbeScope>();
// Last answer per address, kept so a background refresh can still list a
// user-added server's models without calling it.
const lastPages = new Map<string, { page: LocalHostPage; fence: LocalContextFence }>();
/** What answered at this host's address, unless an add, edit or delete changed that address since the read began. */
function lastPage(host: LocalHost): LocalHostPage | undefined {
  const last = host.source === "added" ? lastPages.get(host.baseUrl.replace(/\/$/, ""))
    : [...lastPages.values()].find(({ page }) => page.host.source !== "added" && page.aliases.includes(host.id));
  return last && last.fence.owner === localAddressOwner(host.kind, host.baseUrl) && localAddressGeneration(last.fence.owner) === last.fence.generation ? last.page : undefined;
}

/** Boot skips added servers. A saved pick can still be used until its server has been checked. */
export function unprobedAddedServer(id: string): boolean {
  const host = localHost(id);
  return host?.source === "added" && !lastPage(host);
}

/** What a turn says when the model's server is no longer on the owner's list (server/index.ts unavailableModelMessage). */
export const MODEL_CONNECTION_GONE = "This bot's AI connection is unavailable. Choose another model, or reconnect your provider in App Settings.";
/** A model of an added server that was removed. Its id means nothing to anyone else, and the message must not reach them. */
export function ofRemovedLocalServer(modelId: string | null | undefined): boolean {
  const id = modelId?.split(INJECT_SEP, 1)[0] ?? "";
  return id !== modelId && USER_LOCAL_SERVER_ID.test(id) && !localHost(id);
}

/** The same rows for a reader who is not the owner: a model by its own name. Which servers the owner has, what they are called and
 *  where they are, also in the engines' own settings, is the owner's. */
export function withoutServerNames(options: ModelCatalog["options"]): ModelCatalog["options"] {
  return options.map((option) => {
    if (!option.custom && !option.localServer) return option;
    const { provider: _own, ...row } = option;
    const at = option.id.indexOf(INJECT_SEP), model = at > 0 ? option.id.slice(at + INJECT_SEP.length) : option.id.replace(/^custom:/, "");
    if (!option.localServer) return { ...row, label: model };
    const localServer = LOCAL_SERVER_KIND_LABELS[localHost(option.id.slice(0, Math.max(at, 0)))?.kind ?? "openai"];
    return { ...row, localServer, label: `${model} · ${localServer}` };
  });
}

/** An engine's list as it goes to a screen. An engine keeps its list for a day, and its rows name a server by id; where an added server
 *  answers belongs to its address, which the owner can change under them. So its place is read here, from what answered at the
 *  address the next turn goes to, and a server that moved goes by that address until it has answered. */
export function withPlacesNow(options: ModelCatalog["options"]): ModelCatalog["options"] {
  return options.map((option) => {
    const pick = localPickerModel(option.id);
    if (!pick) return option;
    const { host: id, model } = pick;
    const localTools = localToolsBadge(cachedLocalTestFor(id, model));
    if (localTools !== option.localTools) option = { ...option, localTools };
    if (!option.localServer || !USER_LOCAL_SERVER_ID.test(id)) return option;
    const { localPlace: _before, ...row } = option;
    const host = localHost(id);
    if (!host) return row;
    const page = lastPage(host), place = localModelPlace(host, model, page);
    const localServer = page?.reachable || !localServerMoved(id) ? host.label : new URL(host.baseUrl).host;
    return { ...row, localServer, label: row.label.replace(` · ${option.localServer}`, ` · ${localServer}`), ...(place ? { localPlace: place } : {}) };
  });
}

/** Saved picks known to run in the cloud that an engine's list leaves out. The chat still sends to them, so its list keeps saying where they run. */
export function savedCloudPicks(saved: Iterable<string>, listed: ModelCatalog["options"]): ModelCatalog["options"] {
  const shown = new Set(listed.map(({ id }) => id));
  return [...new Set(saved)].flatMap((id) => {
    const pick = shown.has(id) ? null : localPickerModel(id), host = pick ? localHost(pick.host) : undefined;
    if (!pick || !host || localModelPlace(host, pick.model, lastPage(host)) !== "elsewhere") return [];
    return [{ id, label: `${pick.model} · ${host.label}`, custom: true, localServer: host.label, localPlace: "elsewhere" as const }];
  });
}

export function runInLocalProbeScope<T>(onDemand: boolean, run: () => Promise<T>): Promise<T> {
  return probeScope.run({ onDemand, pages: new Map() }, run);
}

/** Asks the servers the person added what they run now, for the model picker's opening. True when one says something else than before. */
export async function askAddedServers(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const added = new Map(allLocalHosts().filter((host) => host.source === "added").map((host) => [host.baseUrl.replace(/\/$/, ""), host]));
  const pages = await Promise.all([...added.values()].map((host) => probeHostGroup([host], env, fetchImpl)));
  return pages.some(page => page.changed);
}

/** Every local address, built-in and user-added, probed in parallel. */
export async function probeLocalHosts(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<LocalHostPage[]> {
  const scope = probeScope.getStore();
  const groups = new Map<string, LocalHost[]>();
  for (const host of allLocalHosts()) {
    const key = host.baseUrl.replace(/\/$/, "");
    const group = groups.get(key);
    if (group) group.push(host);
    else groups.set(key, [host]);
  }
  const pages: Array<LocalHostPage | Promise<LocalHostPage>> = [];
  for (const [key, group] of groups) {
    if (!scope) {
      pages.push(probeHostGroup(group, env, fetchImpl));
      continue;
    }
    if (!scope.onDemand && group.every((row) => row.source === "added")) {
      const last = lastPage(group[0]!);
      if (last) pages.push(last);
      continue;
    }
    const cacheKey = group[0]!.source === "added" ? `${key}#${contextFence(group[0]!).generation}` : key;
    let shared = scope.pages.get(cacheKey);
    if (!shared) {
      shared = probeHostGroup(group, env, fetchImpl);
      scope.pages.set(cacheKey, shared);
    }
    pages.push(shared);
  }
  return Promise.all(pages);
}

// Models a bot is set to right now. A background refresh does not call a
// user-added server, so such a pick is listed from this record instead: the
// chip and the settings keep showing the model, and the turn (which decodes
// the id from the stored server, not from the catalog) needs no probe.
let pinnedModels: () => readonly (string | null | undefined)[] = () => [];
export function configureLocalPinnedModels(source: () => readonly (string | null | undefined)[]): void {
  pinnedModels = source;
}

/** Live models from the same local hosts the sidecar probed. */
export async function probeLocalInjects(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<InjectedModel[]> {
  const found: InjectedModel[] = [];
  const pages = await probeLocalHosts(env, fetchImpl);
  // Nor is one lost while its server is silent: the chip then still says what the pick is reached through.
  const answered = new Set(pages.filter((page) => page.reachable).map((page) => page.host.id));
  const stubbed = new Set<string>();
  for (const id of pinnedModels()) {
    const decoded = decodeInjectId(id);
    const host = decoded ? localHost(decoded.host) : undefined;
    if (!decoded || !host || host.source !== "added" || answered.has(host.id) || stubbed.has(id!)) continue;
    stubbed.add(id!);
    const tools = localToolsBadge(cachedLocalTestFor(host.id, decoded.model));
    const place = localModelPlace(host, decoded.model, lastPage(host));
    found.push({
      id: id!, host: host.id, model: decoded.model, label: `${decoded.model} · ${host.label}`, server: host.label,
      ...(tools ? { tools } : {}), ...(place ? { place } : {}), loaded: false, offlinePin: true,
    });
  }
  for (const page of pages) {
    const { host, ids, loaded } = page;
    for (const model of ids) {
      // M10 (Opus r2 M1): a cloud model's window lives only in the cache (it
      // never reaches the ps map), so the engines read it from there.
      // The page may predate the model's first test (a ps reading at the local
      // 4k default), so a model known as cloud now never takes the page's window.
      // Every row reads the cache by its id, i.e. the id's CURRENT address and
      // generation, never the page: a page read from a server's old address, or
      // before an edit at its address, never sizes the row (Astra 49db4e1188
      // High class). The probe stored the page's readings there under its fence.
      const reading = cachedLocalContext(host.id, model);
      const contextWindow = isKnownOllamaCloud(host.id, model)
        ? (reading?.cloud === true ? reading.contextWindow : undefined)
        : reading?.contextWindow;
      const tools = localToolsBadge(cachedLocalTestFor(host.id, model));
      const place = localModelPlace(host, model, page);
      found.push({
        id: encodeInjectId(host.id, model),
        host: host.id,
        model,
        // "qwen3.8-27b · llama.cpp on a local box" (spec V3): one row that says
        // both which model and which machine, in that order.
        label: `${model} · ${host.label}`,
        server: host.label,
        ...(tools ? { tools } : {}),
        ...(place ? { place } : {}),
        loaded: loaded.has(model),
        ...(contextWindow ? { contextWindow } : {}),
      });
    }
  }
  return found;
}

/** Host ids whose tool tests count for this host: an added server is itself;
 *  a built-in address counts its aliases (ollama / local_ollama). */
function testHostIds(host: LocalHost): string[] {
  if (host.source === "added") return [host.id];
  return LOCAL_HOSTS.filter((row) => row.baseUrl === host.baseUrl).map((row) => row.id);
}

/** The last Local models test for this pick, if it still matches the address. */
export function cachedLocalTestFor(hostId: string, model: string) {
  const host = localHost(hostId);
  if (!host) return undefined;
  let latest;
  for (const id of testHostIds(host)) {
    const test = cachedLocalToolTest(id, host.baseUrl, model);
    // M10 R5: "context too small" saved from a local reading of a model now
    // known as cloud (1.0.22 read a sibling's 4k) reads as untested. The row
    // stays on disk until the next test overwrites it.
    if (test && test.outcome === "context-too-small" && test.context?.source !== "ollama-cloud" && isKnownOllamaCloudHost(host, model)) continue;
    if (test && (!latest || test.testedAt > latest.testedAt)) latest = test;
  }
  return latest;
}

/** The picker's three-state view of a tool test: passed, passed with gaps, or
 *  cannot be used for agents. Untested stays undefined — an unmarked row. */
export function localToolsBadge(
  test: { outcome: LocalToolTestOutcome } | undefined,
): "pass" | "partial" | "failed" | undefined {
  if (!test) return undefined;
  if (test.outcome === "tools-work") return "pass";
  if (test.outcome === "tools-partial") return "partial";
  return "failed";
}

/** Append live local models as custom rows. Official rows stay first. */
export async function mergeLocalInject(
  catalog: ModelCatalog,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  mergeOptions: { driver?: string } = {},
): Promise<ModelCatalog> {
  const vitest = env.VITEST ?? process.env.VITEST;
  const probe = env.MURAGE_PROBE_LOCAL_INJECT ?? process.env.MURAGE_PROBE_LOCAL_INJECT;
  if (vitest === "true" && probe !== "1") return catalog;
  // An engine may hand in the list it had: where its local models answer is only what this probe says.
  catalog = { ...catalog, options: catalog.options.map(({ localPlace: _before, ...option }) => option) };
  let extras = await probeLocalInjects(env, fetchImpl);
  // Fuigo can choose a local row as its default. Other engines retain silent pins for display.
  if (mergeOptions.driver === "fuigoAgent") extras = extras.filter(row => !row.offlinePin || unprobedAddedServer(row.host));
  // No dead ends (spec E3): Codex needs a working /v1/responses and Claude
  // Code a working /v1/messages. Only a model whose Local models test passed
  // that surface is offered to them; chat engines see every live model.
  const surface = mergeOptions.driver ? LOCAL_ENGINE_SURFACE[mergeOptions.driver] : undefined;
  if (surface && surface !== "chat") {
    extras = extras.filter((extra) => cachedLocalTestFor(extra.host, extra.model)?.surfaces[surface] === true);
  }
  if (!extras.length) return catalog;
  const liveApiIds = new Set(extras.map((extra) => extra.model));
  // A settings leftover that is just the API id of a live inject is not a
  // second model — Custom should only offer the host:: row.
  const options = catalog.options
    .filter((option) => decodeInjectId(option.id) || !option.custom || !liveApiIds.has(option.id))
    .map((option) => ({ ...option }));
  const seen = new Set(options.map((option) => option.id));
  for (const extra of extras) {
    const existing = options.find((option) => option.id === extra.id);
    if (existing) {
      if (extra.loaded) existing.loaded = true;
      if (extra.contextWindow) existing.contextWindow = extra.contextWindow;
      existing.localServer = extra.server;
      if (extra.tools) existing.localTools = extra.tools;
      if (extra.place) existing.localPlace = extra.place;
      continue;
    }
    seen.add(extra.id);
    options.push({
      id: extra.id,
      label: extra.label,
      custom: true,
      localServer: extra.server,
      ...(extra.tools ? { localTools: extra.tools } : {}),
      ...(extra.place ? { localPlace: extra.place } : {}),
      ...(extra.loaded ? { loaded: true } : {}),
      ...(extra.contextWindow ? { contextWindow: extra.contextWindow } : {}),
    });
  }
  return { default: catalog.default, options };
}

/** Point an OpenAI-compatible CLI at the injected host. */
export function applyOpenAIInject(
  env: Record<string, string | undefined>,
  modelId: string | null | undefined,
): { model: string | null; injected: boolean } {
  const inject = decodeInjectId(modelId);
  if (!inject) return { model: modelId ?? null, injected: false };
  const host = localHost(inject.host);
  if (!host) return { model: modelId ?? null, injected: false };
  const key = hostApiKey(host, env);
  env.OPENAI_BASE_URL = host.baseUrl;
  env.OPENAI_API_KEY = key;
  return { model: inject.model, injected: true };
}

/** Point Claude Code at the injected host instead of Anthropic cloud. */
export function applyClaudeInject(
  env: Record<string, string | undefined>,
  modelId: string | null | undefined,
): { model: string | null; injected: boolean } {
  const inject = decodeInjectId(modelId);
  if (!inject) return { model: modelId ?? null, injected: false };
  const host = localHost(inject.host);
  if (!host) return { model: modelId ?? null, injected: false };
  const key = hostApiKey(host, env);
  env.ANTHROPIC_BASE_URL = anthropicBaseUrl(host);
  env.ANTHROPIC_AUTH_TOKEN = key;
  env.ANTHROPIC_API_KEY = key;
  env.ANTHROPIC_MODEL = inject.model;
  // Local Messages gateways (serving research §3): beta tool fields such as
  // `strict` / `defer_loading` get a 400 unless the gateway forwards them, and
  // a per-request attribution header invalidates the server's KV cache.
  env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = "1";
  env.CLAUDE_CODE_ATTRIBUTION_HEADER = "0";
  return { model: inject.model, injected: true };
}
