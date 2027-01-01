// /api/local-models — Settings → Models → Local models (0.1.52 LM1).
//
// Desktop-only (DESKTOP_AUTHORITY_ROUTES + an explicit check here; the
// companion allowlist stays default-deny): these routes store an address and
// a key that engine configs are later written from, and they make the server
// send requests to a user-chosen address.
//
// The list route always answers, including when nothing runs, so the settings
// section can say exactly where Murage looked (spec V1).
import {
  contextPreflight,
  DEFAULT_PROMPT_TOKEN_ESTIMATE,
  ENGINE_PROMPT_TOKEN_ESTIMATE,
  isLocalServerKind,
  isOllamaCloudModel,
  isValidLocalModelId,
  isValidLocalServerKey,
  isValidLocalServerName,
  LOCAL_DETECTION_TARGETS,
  LOCAL_MODELS_ERROR_STATUS,
  LOCAL_MODELS_ROUTE_PREFIX,
  LOCAL_SERVERS_MAX,
  localEnginesFor,
  localServerDisplayLabel,
  normalizeLocalServerAddress,
  OLLAMA_CLOUD_COPY_REFUSAL,
  sameLocalServerHost,
  USER_LOCAL_SERVER_ID,
  type LocalModelsErrorCode,
  type LocalModelsListResponse,
  type LocalModelView,
  type LocalServerKind,
  type LocalServerView,
  type LocalToolTestResponse,
  type RemoveLocalServerResponse,
} from "../shared/local-models.ts";
import { hiddenRoute, type DelegatedRequest, type DelegatedResult } from "./route-delegation.ts";
import {
  forgetLocalToolTests,
  localAddressGeneration,
  localServerName,
  localServerStoreConfigured,
  newLocalServerId,
  readLocalServers,
  saveLocalToolTest,
  userLocalServer,
  writeLocalServers,
  type StoredLocalServer,
} from "./local-servers.ts";
import {
  cachedHostContext,
  cachedLocalTestFor,
  contextFence,
  decodeInjectId,
  encodeInjectId,
  hostApiKey,
  isKnownOllamaCloudHost,
  LOCAL_HOSTS,
  localContextWindow,
  localHost,
  probeLocalHost,
  probeLocalHosts,
  type LocalHost,
  type LocalHostPage,
} from "./drivers/local-inject.ts";
import { runLocalToolProbe } from "./local-tool-probe.ts";
import {
  createOllamaContextCopy,
  detectLocalServerKind,
  isValidOllamaContextRequest,
  probeHost,
  readLoadedContext,
} from "./local-server-probe.ts";
import { removeLocalHostInjections } from "./local-inject-cleanup.ts";
import { checkLocalServerUrl } from "./local-address-guard.ts";

type Env = Record<string, string | undefined>;

export interface LocalModelsRouteOptions {
  fetchImpl?: typeof fetch;
  /** Env the engine configs live under (HOME etc.) and host keys resolve from. */
  env?: () => Env;
  engines?: () => readonly { driver: string; environment?: Env }[];
  now?: () => number;
  /** Per-request probe timeout (tests shorten it). */
  probeTimeoutMs?: number;
  /** A server was added, its address changed or was asked for the first time, or it went: what a screen says of its models is out of date.
   *  `moved`: an address is another one now, so a name that is an address is out of date too. */
  changed?: (moved?: boolean) => void | Promise<void>;
}

function fail(code: LocalModelsErrorCode, error: string): DelegatedResult {
  return { status: LOCAL_MODELS_ERROR_STATUS[code], body: { error, code } };
}

const ADDRESS_ERRORS: Partial<Record<LocalModelsErrorCode, string>> = {
  "https-required": "Use https for this address. Plain http is only allowed for this computer, your home network or your tailnet.",
  "unresolved-address":
    "Murage could not find that name on your network. Check the spelling, that the machine is on and, for a tailnet name, that Tailscale is connected. Its IP address works too.",
  "credentials-in-address": "Put the key in the API key field, not in the address.",
  "unsupported-scheme": "The address must start with http:// or https://.",
  "invalid-address": "That address is not valid. Try something like 192.168.1.20:8080.",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readJsonBody(request: DelegatedRequest): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.readBody();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function modelView(host: LocalHost, page: LocalHostPage, model: string): LocalModelView {
  const test = cachedLocalTestFor(host.id, model);
  // A model known as cloud reads its cloud reading, never a page read before its first test.
  const knownCloud = isKnownOllamaCloudHost(host, model);
  const context = (knownCloud ? undefined : page.contexts.get(model)) ?? cachedHostContext(host, model);
  const cloud = knownCloud || (host.kind === "ollama" && context?.cloud === true);
  return {
    id: encodeInjectId(host.id, model),
    model,
    loaded: page.loaded.has(model),
    ...(context ? { context } : {}),
    ...(test ? { test } : {}),
    ...(cloud ? { cloud: true as const } : {}),
    engines: localEnginesFor(test),
  };
}

function serverView(page: LocalHostPage, stored: StoredLocalServer | undefined, checkedAt: number): LocalServerView {
  const { host } = page;
  return {
    id: host.id,
    name: stored?.name ?? host.label,
    label: host.label,
    kind: host.kind,
    address: host.baseUrl,
    source: stored ? "added" : "detected",
    editable: Boolean(stored),
    hasKey: Boolean(stored?.apiKey),
    status: page.reachable ? "running" : "not-answering",
    checkedAt,
    models: page.ids.map((model) => modelView(host, page, model)),
  };
}

function hostOf(stored: StoredLocalServer): LocalHost {
  return {
    id: stored.id,
    label: localServerDisplayLabel(stored.kind, stored.name),
    kind: stored.kind,
    baseUrl: stored.apiBase,
    apiKey: stored.apiKey ?? "local",
    source: "added",
    name: stored.name,
  };
}

function decodeServerId(raw: string): string | null {
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (USER_LOCAL_SERVER_ID.test(id) || LOCAL_HOSTS.some((host) => host.id === id)) return id;
  return null;
}

/** A saved server may take over an automatic address when the owner supplies a key for it. */
function duplicateOf(apiBase: string, servers: readonly StoredLocalServer[], allowDetected: boolean, except?: string): boolean {
  if (!allowDetected && LOCAL_HOSTS.some((host) => host.baseUrl === apiBase)) return true;
  return servers.some((server) => server.apiBase === apiBase && server.id !== except);
}

export function createLocalModelsRoute(options: LocalModelsRouteOptions = {}) {
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const env = options.env ?? (() => process.env as Env);
  const now = options.now ?? Date.now;
  const running = new Set<string>();
  const removeInjections = (server: StoredLocalServer) => removeLocalHostInjections(hostOf(server), env(), options.engines?.());

  async function list(): Promise<LocalModelsListResponse> {
    const pages = await probeLocalHosts(env(), fetchImpl);
    const checkedAt = now();
    const servers: LocalServerView[] = [];
    for (const page of pages) {
      const stored = page.host.source === "added" ? userLocalServer(page.host.id) : undefined;
      // Only ports that have never answered belong under `looked` alone.
      if (!stored && !page.reachable && !page.previouslyDetected) continue;
      servers.push(serverView(page, stored, checkedAt));
    }
    if (pages.some(page => page.changed)) await options.changed?.();
    return { servers, looked: LOCAL_DETECTION_TARGETS, checkedAt };
  }

  async function viewOf(stored: StoredLocalServer): Promise<LocalServerView> {
    const page = await probeLocalHost(hostOf(stored), env(), fetchImpl);
    return serverView(page, stored, now());
  }

  async function add(body: Record<string, unknown> | null, status = 201): Promise<DelegatedResult> {
    if (!body) return fail("invalid-request", "Send the server address as JSON.");
    const address = normalizeLocalServerAddress(body.address);
    if (!address.ok) return fail(address.code, ADDRESS_ERRORS[address.code] ?? "That address is not valid.");
    const reach = await checkLocalServerUrl(address.apiBase);
    if (!reach.ok) return fail(reach.code, ADDRESS_ERRORS[reach.code] ?? "That address is not valid.");
    if (body.name !== undefined && body.name !== "" && !isValidLocalServerName(body.name)) {
      return fail("invalid-name", "Use a name of up to 60 characters.");
    }
    if (body.apiKey !== undefined && body.apiKey !== "" && !isValidLocalServerKey(body.apiKey)) {
      return fail("invalid-key", "That API key is not valid.");
    }
    if (body.kind !== undefined && body.kind !== "auto" && !isLocalServerKind(body.kind)) {
      return fail("invalid-kind", "Choose a server type from the list, or Auto-detect.");
    }
    if (!localServerStoreConfigured()) return fail("store-unavailable", "Local model settings are not available right now.");
    const refused = () => {
      const servers = readLocalServers();
      if (servers.length >= LOCAL_SERVERS_MAX) return fail("server-limit", `You can add up to ${LOCAL_SERVERS_MAX} servers.`);
      if (duplicateOf(address.apiBase, servers, Boolean(body.apiKey))) {
        return fail("duplicate-server", "Murage already checks this address. It is listed under Local models when it is running.");
      }
    };
    const early = refused();
    if (early) return early;
    const apiKey = typeof body.apiKey === "string" && body.apiKey ? body.apiKey : undefined;
    let kind: LocalServerKind;
    if (isLocalServerKind(body.kind)) {
      kind = body.kind;
    } else {
      const detection = await detectLocalServerKind(probeHost(address.apiBase, apiKey), env(), fetchImpl);
      kind = detection.kind ?? "openai";
    }
    // The list as it is now, not as it was before the address was asked: another window may have changed it since.
    const late = refused();
    if (late) return late;
    const servers = readLocalServers();
    const createdAt = now();
    const stored: StoredLocalServer = {
      id: newLocalServerId(new Set(servers.map((server) => server.id))),
      name: localServerName(typeof body.name === "string" ? body.name.trim() : "", address.apiBase),
      kind,
      apiBase: address.apiBase,
      ...(apiKey ? { apiKey } : {}),
      createdAt,
      updatedAt: createdAt,
    };
    writeLocalServers([...servers, stored]);
    const server = await viewOf(stored);
    await options.changed?.();
    return { status, body: { server } };
  }

  async function update(id: string, request: DelegatedRequest): Promise<DelegatedResult> {
    const body = await readJsonBody(request);
    if (!body) return fail("invalid-request", "Send the changes as JSON.");
    let checked: string | undefined;
    if (body.address !== undefined) {
      const address = normalizeLocalServerAddress(body.address);
      if (!address.ok) return fail(address.code, ADDRESS_ERRORS[address.code] ?? "That address is not valid.");
      checked = address.apiBase;
    }
    const detected = LOCAL_HOSTS.find(host => host.id === id);
    if (detected) {
      if (checked !== detected.baseUrl || (body.expectedAddress ?? checked) !== detected.baseUrl) {
        return { status: LOCAL_MODELS_ERROR_STATUS["address-changed"], body: { code: "address-changed", address: detected.baseUrl,
          hasKey: false, error: "The server address changed. Check the address and enter the key again." } };
      }
      if (!isValidLocalServerKey(body.apiKey)) return fail("invalid-key", "That API key is not valid.");
      return add({ address: checked, kind: detected.kind, apiKey: body.apiKey }, 200);
    }
    const reach = checked && await checkLocalServerUrl(checked);
    // Read after the last wait and written before the next one: another window's change in between is never undone.
    const servers = readLocalServers();
    const current = servers.find((server) => server.id === id);
    if (!current) return fail("server-not-found", "That server is not in your list.");
    if (body.apiKey !== undefined && (!checked || (body.expectedAddress ?? checked) !== current.apiBase)) {
      return { status: LOCAL_MODELS_ERROR_STATUS["address-changed"], body: { code: "address-changed", address: current.apiBase,
        hasKey: Boolean(current.apiKey), error: "The server address changed. Check the address and enter the key again." } };
    }
    if (reach && !reach.ok) return fail(reach.code, ADDRESS_ERRORS[reach.code] ?? "That address is not valid.");
    const next: StoredLocalServer = { ...current, updatedAt: now() };
    if (body.name !== undefined) {
      if (!isValidLocalServerName(body.name)) return fail("invalid-name", "Use a name of up to 60 characters.");
      next.name = body.name.trim();
    }
    if (body.kind !== undefined) {
      if (!isLocalServerKind(body.kind)) return fail("invalid-kind", "Choose a server type from the list.");
      next.kind = body.kind;
    }
    if (checked !== undefined) {
      if (duplicateOf(checked, servers, checked === current.apiBase, id)) return fail("duplicate-server", "Murage already checks this address.");
      next.apiBase = checked;
      // Nobody named it: it goes by its address, the new one now.
      if (next.name === new URL(current.apiBase).host) next.name = "";
      // The saved key was given for the old host. Another one gets it only when it is typed again.
      if (!sameLocalServerHost(checked, current.apiBase)) delete next.apiKey;
    }
    next.name = localServerName(next.name, next.apiBase);
    if (body.apiKey !== undefined) {
      if (body.apiKey === null || body.apiKey === "") delete next.apiKey;
      else if (isValidLocalServerKey(body.apiKey)) next.apiKey = body.apiKey;
      else return fail("invalid-key", "That API key is not valid.");
    }
    // Engine configs written for the old address or key would keep the stale
    // value (several writers never overwrite an existing entry), so remove
    // them now; the next turn writes fresh ones.
    const reroute = next.apiBase !== current.apiBase || next.apiKey !== current.apiKey;
    const cleanup = reroute ? removeInjections(current) : [];
    if (next.apiBase !== current.apiBase) forgetLocalToolTests(id);
    writeLocalServers(servers.map((server) => (server.id === id ? next : server)));
    // Told before the new address is asked, which can take a while, and again once it was.
    await options.changed?.(next.apiBase !== current.apiBase);
    const server = await viewOf(next);
    await options.changed?.();
    return { status: 200, body: { server, cleanup } };
  }

  async function remove(id: string): Promise<DelegatedResult> {
    const servers = readLocalServers();
    const current = servers.find((server) => server.id === id);
    if (!current) return fail("server-not-found", "That server is not in your list.");
    writeLocalServers(servers.filter((server) => server.id !== id));
    forgetLocalToolTests(id);
    // Spec A3: removing a server removes the engine entries it produced.
    const cleanup = removeInjections(current);
    await options.changed?.();
    const response: RemoveLocalServerResponse = { removed: id, cleanup };
    return { status: 200, body: response };
  }

  async function test(id: string, request: DelegatedRequest): Promise<DelegatedResult> {
    const host = localHost(id);
    if (!host) return fail("server-not-found", "That server is not in your list.");
    const body = await readJsonBody(request);
    if (!body || !isValidLocalModelId(body.model)) return fail("invalid-model", "Choose a model to test.");
    const model = body.model;
    const reach = await checkLocalServerUrl(host.baseUrl);
    if (!reach.ok) return fail(reach.code, ADDRESS_ERRORS[reach.code] ?? "That address is not valid.");
    const key = `${host.id}::${model}`;
    if (running.has(key)) return fail("busy", "This model is already being tested.");
    running.add(key);
    try {
      const context = await readLoadedContext(host, model, env(), fetchImpl);
      const result = await runLocalToolProbe({
        serverId: host.id,
        kind: host.kind,
        apiBase: host.baseUrl,
        apiKey: hostApiKey(host, env()),
        model,
        context,
        fetchImpl,
        ...(options.probeTimeoutMs ? { requestTimeoutMs: options.probeTimeoutMs } : {}),
        now,
      });
      saveLocalToolTest(result);
      // The tool test asked the model, not the list used by background engine reads.
      const current = localHost(id);
      if (current?.source === "added" && current.baseUrl === host.baseUrl) await probeLocalHost(current, env(), fetchImpl);
      await options.changed?.();
      const response: LocalToolTestResponse = { test: result, engines: localEnginesFor(result) };
      return { status: 200, body: response };
    } finally {
      running.delete(key);
    }
  }

  async function ollamaCopy(id: string, request: DelegatedRequest): Promise<DelegatedResult> {
    const host = localHost(id);
    if (!host) return fail("server-not-found", "That server is not in your list.");
    if (host.kind !== "ollama") return fail("not-ollama", "Only Ollama models need a copy with a bigger context.");
    const body = await readJsonBody(request);
    if (!body || !isValidOllamaContextRequest(body.model, body.numCtx)) {
      return fail("invalid-model", "Choose the Ollama model to copy.");
    }
    const model = body.model as string;
    // M10 R3: decided here, on facts read inside this request, never on the
    // card's flag. A cloud tag is refused before any request to the host; an
    // untagged name gets a fresh /api/show, whose cloud reading is stored so
    // the refreshed card drops the offer.
    if (isOllamaCloudModel(model)) return fail("cloud-model", OLLAMA_CLOUD_COPY_REFUSAL);
    const reading = await readLoadedContext(host, model, env(), fetchImpl);
    if (reading.cloud) return fail("cloud-model", OLLAMA_CLOUD_COPY_REFUSAL);
    const result = await createOllamaContextCopy(
      host,
      model,
      typeof body.numCtx === "number" ? body.numCtx : undefined,
      env(),
      fetchImpl,
    );
    if (result.status === "refused") return fail("cloud-model", OLLAMA_CLOUD_COPY_REFUSAL);
    return { status: 200, body: result };
  }

  async function preflight(url: URL): Promise<DelegatedResult> {
    const inject = decodeInjectId(url.searchParams.get("model"));
    const host = inject ? localHost(inject.host) : undefined;
    if (!inject || !host) return fail("invalid-model", "Choose a local model.");
    const engine = url.searchParams.get("engine") ?? "";
    const rawTokens = url.searchParams.get("promptTokens");
    const promptTokens = rawTokens !== null && /^\d{1,7}$/.test(rawTokens)
      ? Number(rawTokens)
      : ENGINE_PROMPT_TOKEN_ESTIMATE[engine] ?? DEFAULT_PROMPT_TOKEN_ESTIMATE;
    const contextWindow =
      localContextWindow(inject.host, inject.model) ??
      (await readLoadedContext(host, inject.model, env(), fetchImpl)).contextWindow;
    return { status: 200, body: contextPreflight({ contextWindow, promptTokens }) };
  }

  return async function localModelsRoute(request: DelegatedRequest): Promise<DelegatedResult> {
    if (!request.desktop) return hiddenRoute();
    const { method } = request;
    const rest = request.path.slice(LOCAL_MODELS_ROUTE_PREFIX.length);
    if (rest === "" || rest === "/") {
      if (method !== "GET") return { status: 405, body: { error: "method not allowed" } };
      return { status: 200, body: await list() };
    }
    if (rest === "/preflight") {
      if (method !== "GET") return { status: 405, body: { error: "method not allowed" } };
      return preflight(request.url);
    }
    if (rest === "/servers") {
      if (method !== "POST") return { status: 405, body: { error: "method not allowed" } };
      return add(await readJsonBody(request));
    }
    const match = /^\/servers\/([^/]+)(?:\/(test|ollama-context-copy))?$/.exec(rest);
    const id = match ? decodeServerId(match[1]!) : null;
    if (!match || !id) return { status: 404, body: { error: "no such route" } };
    const action = match[2];
    if (action === "test") return method === "POST" ? test(id, request) : { status: 405, body: { error: "method not allowed" } };
    if (action === "ollama-context-copy") {
      return method === "POST" ? ollamaCopy(id, request) : { status: 405, body: { error: "method not allowed" } };
    }
    if (method === "GET") {
      const host = localHost(id);
      if (!host) return { status: 200, body: { status: "removed" } };
      const { owner, generation } = contextFence(host);
      const page = await probeLocalHost(host, env(), fetchImpl);
      if (localAddressGeneration(owner) !== generation) return { status: 200, body: {} };
      if (page.changed) await options.changed?.(false);
      return { status: 200, body: { status: page.reachable ? "running" : "not-answering", label: page.host.label } };
    }
    if (method === "PATCH") return update(id, request);
    if (method === "DELETE") return remove(id);
    return { status: 405, body: { error: "method not allowed" } };
  };
}
