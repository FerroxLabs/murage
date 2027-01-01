import { NotModelRequest } from "../../../shared/engine-transport.ts";
import { withoutRetiredModels } from "../../../shared/retired-anthropic-models.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type { ModelCatalog } from "../../contracts.ts";
import type { AcpConfig } from "./core.ts";
import { awaitCliRootClose, awaitCliTreeStopped, engineJob, spawnCli } from "../../procs.ts";
import { acpModelOption, acpVariantOption } from "./config-options.ts";

const REQUEST_TIMEOUT_MS = 8_000;
const DISCOVERY_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_MODELS = 128;
const NO_MODELS = "The ACP agent did not advertise any models. The previous catalog was kept.";
/** The `clientInfo.name` every discovery session is opened with. */
export const DISCOVERY_CLIENT_NAME = "murage-model-discovery";

export interface AcpDiscoveryOptions {
  timeoutMs?: number;
  /** False for an engine whose own turns start outside the power block (procs.ts engineJob). */
  posixHostPower?: boolean;
  /** A saved id listed first that leaves the native session's model unchanged; it becomes the default. */
  passthrough?: { id: string; label: string };
  /** Mark every option `custom: true`, as a custom-only engine's picker lists only those. */
  custom?: boolean;
  /** Switch to each model to read its own variants. False stops after session/new. */
  variants?: boolean;
  /** Maximum models a provider exposes in discovery. */
  maxModels?: number;
  /** Sent as `clientCapabilities._meta` in initialize, as a turn session sends it, so both see the same model list. */
  clientCapabilitiesMeta?: Record<string, unknown>;
  /** The agent answers session/new with its default model only and sends the full list a moment later in a
   * `config_option_update`: wait up to this many milliseconds for a list of more than one. */
  lateCatalogMs?: number;
  /** The catalog default when the agent offers it; otherwise the session's current model. */
  default?: string;
  /** The picker label for an advertised model, given session/new's result verbatim. */
  label?(model: { id: string; label: string }, sessionNew: unknown): string;
  /** Close stdin and give the agent this many milliseconds to exit on its own, so it can release what it holds,
   * before it is killed. Without it the agent is killed at once. */
  exitGraceMs?: number;
  /** Remove what the agent kept of the discovery session, once its process has stopped. */
  forgetSession?(session: { sessionId: string; cwd: string; env: Record<string, string | undefined> }): Promise<void>;
}

/** The agent answered a discovery request with a JSON-RPC error, so it is reachable. Its own text stays
 * off `message`, which callers may show. */
export class AcpDiscoveryRpcError extends Error {
  readonly code: unknown;
  readonly rpcMessage: string;
  constructor(code: unknown, rpcMessage: string) {
    super("ACP model discovery request was rejected by the agent.");
    this.code = code;
    this.rpcMessage = rpcMessage.slice(0, 500);
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Stops the agent, first letting it exit on its own when asked to. Returns whether it stopped. */
async function stopDiscovery(child: ReturnType<typeof spawnCli> | undefined, graceMs: number | undefined): Promise<boolean> {
  if (!child) return true;
  if (graceMs !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, graceMs).unref())]);
  }
  // A wrapper that exits on EOF must wait for its agent (Copilot CLI 1.0.103's npm-loader does, through spawnSync): once the
  // direct child is gone, taskkill /T cannot find the tree. Windows stops it through taskkill, which needs seconds.
  const stopped = await awaitCliTreeStopped(child, 500, process.platform === "win32" ? 5_000 : 2_000);
  // An empty Windows job can precede the root closing its working directory.
  return stopped && (process.platform !== "win32" || await awaitCliRootClose(child));
}

const AGENT_DEFAULT = { id: "agent-default", label: "Agent default" };

export function resolveCustomAcpModels(
  env: Record<string, string | undefined>,
  config: Pick<AcpConfig, "cli">,
): Promise<ModelCatalog> {
  return discoverAcpModels(env, config.cli, [], { passthrough: AGENT_DEFAULT, custom: true });
}

/** Reads the models an ACP agent advertises in an empty folder, without a prompt, tool, MCP server or permission. */
export async function discoverAcpModels(
  env: Record<string, string | undefined>,
  cli: string,
  args: string[],
  discovery: AcpDiscoveryOptions = {},
): Promise<ModelCatalog> {
  const scratchRoot = resolve(tmpdir());
  const cwd = await mkdtemp(join(scratchRoot, "murage-acp-models-"));
  let child: ReturnType<typeof spawnCli> | undefined;
  let globalTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, { method: string; resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const maxModels = discovery.maxModels ?? MAX_MODELS;
  let failure: Error | undefined;
  let sequence = 0;
  let updateSequence = 0;
  let sessionId: string | undefined;
  let latestUpdate: unknown;
  /** The last model list of more than one: a thinking-only update after it does not take it away. */
  let fullList: ReturnType<typeof acpModelOption>;
  let onFullList: (() => void) | undefined;
  let outputBytes = 0;
  let buffer = "";
  const decoder = new StringDecoder("utf8");
  let catalog: ModelCatalog | undefined;
  let thrown: unknown;
  const fail = (message: string) => {
    failure ??= new Error(message);
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(failure); }
    pending.clear();
  };
  const count = (chunk: Buffer) => {
    outputBytes += chunk.length;
    if (outputBytes > MAX_OUTPUT_BYTES) fail("ACP model discovery exceeded its output limit.");
    return !failure;
  };
  const send = (message: unknown) => { if (!failure) NotModelRequest("ACP catalog sidecar sends initialization, rejected permission replies and model catalog control only.", child?.stdin.write(`${JSON.stringify(message)}\n`)); };
  const receive = (line: string) => {
    let parsed: unknown;
    try { parsed = JSON.parse(line) as unknown; } catch { return; }
    const message = record(parsed);
    if (!message) return;
    if (typeof message.method === "string" && message.id !== undefined) {
      // Discovery never grants filesystem, terminal, tool or permission requests.
      NotModelRequest("ACP catalog sidecar sends initialization, rejected permission replies and model catalog control only.", send(message.method === "session/request_permission"
        ? { jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } }
        : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unavailable during model discovery" } }));
      return;
    }
    if (message.method === "session/update") {
      const params = record(message.params);
      const update = record(params?.update);
      if (sessionId && params?.sessionId === sessionId && update?.sessionUpdate === "config_option_update") {
        latestUpdate = update;
        updateSequence++;
        const found = acpModelOption(update, "model", maxModels);
        if (found && found.options.length > 1) { fullList = found; onFullList?.(); }
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error !== undefined) {
      const error = record(message.error);
      entry.reject(new AcpDiscoveryRpcError(error?.code, typeof error?.message === "string" ? error.message : ""));
    } else {
      // Bind before the next line in this stdout chunk can deliver a session update.
      if (entry.method === "session/new") {
        const id = record(message.result)?.sessionId;
        if (typeof id === "string" && id) sessionId = id;
      }
      entry.resolve(message.result);
    }
  };
  const request = (method: string, params: unknown): Promise<unknown> => {
    if (failure) return Promise.reject(failure);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("ACP model discovery request timed out."));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { method, resolve, reject, timer });
      NotModelRequest("ACP catalog sidecar sends initialization, rejected permission replies and model catalog control only.", send({ jsonrpc: "2.0", id, method, params }));
    });
  };
  try {
    child = spawnCli(cli, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] }, engineJob({ posixHostPower: discovery.posixHostPower }));
    child.on("error", () => fail("Could not start the ACP agent for model discovery."));
    child.on("close", () => fail("ACP agent closed during model discovery."));
    child.stdout.on("data", (chunk: Buffer) => {
      if (!count(chunk)) return;
      buffer += decoder.write(chunk);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0 && !failure) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) { fail("ACP model discovery exceeded its line limit."); break; }
        receive(line);
      }
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) fail("ACP model discovery exceeded its line limit.");
    });
    child.stderr.on("data", (chunk: Buffer) => { count(chunk); });
    globalTimer = setTimeout(() => fail("ACP model discovery timed out."), discovery.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
    await NotModelRequest("ACP catalog sidecar sends initialization, rejected permission replies and model catalog control only.", request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: DISCOVERY_CLIENT_NAME, version: "1" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...(discovery.clientCapabilitiesMeta ? { _meta: discovery.clientCapabilitiesMeta } : {}) },
    }));
    const initial = await NotModelRequest("ACP catalog sidecar sends initialization, rejected permission replies and model catalog control only.", request("session/new", { cwd, mcpServers: [] }));
    const rawSessionId = record(initial)?.sessionId;
    if (typeof rawSessionId !== "string" || !rawSessionId) throw new Error("ACP model discovery did not return a session.");
    sessionId = rawSessionId;
    let modelOption = acpModelOption(initial, "model", maxModels);
    if (discovery.lateCatalogMs && (modelOption?.options.length ?? 0) <= 1) {
      if (!fullList) await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, discovery.lateCatalogMs);
        onFullList = () => { clearTimeout(timer); resolve(); };
      });
      onFullList = undefined;
      if (failure) throw failure;
      modelOption = fullList ?? modelOption;
    }
    if (!modelOption?.options.length) throw new Error(NO_MODELS);
    if (modelOption.options.length > maxModels) throw new Error("The ACP model catalog exceeded the discovery limit.");
    // A thinking-only update belongs to the newly bound session's current model.
    // Snapshot it before probing other models, whose updates replace latestUpdate.
    const updatedModel = acpModelOption(latestUpdate, "model", maxModels);
    const initialConfirmed = latestUpdate && (!updatedModel || updatedModel.currentValue === modelOption.currentValue)
      ? latestUpdate : initial;
    const mark = discovery.custom ? { custom: true } : {};
    const { passthrough } = discovery;
    const options: ModelCatalog["options"] = passthrough ? [{ ...passthrough, ...mark }] : [];
    const advertised = { default: modelOption.currentValue ?? modelOption.options[0].id, options: modelOption.options };
    const probeVariants = discovery.variants !== false && modelOption.options.length <= MAX_MODELS;
    // Fuigo checks the exact session inventory before the picker replaces a retired default.
    const available = probeVariants ? withoutRetiredModels(advertised) : advertised;
    for (const model of available.options) {
      if (model.id === passthrough?.id) continue;
      if (failure) throw failure;
      let confirmed: unknown;
      if (model.id === modelOption.currentValue) {
        confirmed = initialConfirmed;
      } else if (probeVariants) {
        const previousUpdate = updateSequence;
        try {
          const response = modelOption.configId
            ? await NotModelRequest("ACP catalog sidecar sends initialization, rejected permission replies and model catalog control only.", request("session/set_config_option", { sessionId, configId: modelOption.configId, value: model.id }))
            : await NotModelRequest("ACP catalog sidecar sends initialization, rejected permission replies and model catalog control only.", request("session/set_model", { sessionId, modelId: model.id }));
          if (acpModelOption(response)?.currentValue === model.id) confirmed = response;
          else if (updateSequence > previousUpdate && acpModelOption(latestUpdate)?.currentValue === model.id) confirmed = latestUpdate;
        } catch {
          if (failure) throw failure;
        }
      }
      const variants = confirmed ? acpVariantOption(confirmed)?.options : undefined;
      const label = discovery.label ? discovery.label(model, initial) : model.label;
      options.push({ ...model, label, ...mark, ...(variants?.length ? { variants } : {}) });
    }
    if (failure) throw failure;
    if (!options.length) throw new Error(NO_MODELS);
    const preferred = discovery.default && options.some((option) => option.id === discovery.default) ? discovery.default : undefined;
    const cut = modelOption.total !== undefined && modelOption.total > modelOption.options.length;
    if (cut) console.warn(`ACP model discovery: showing ${modelOption.options.length} of ${modelOption.total} advertised models.`);
    catalog = {
      default: passthrough?.id ?? preferred ?? available.default,
      options,
      ...(cut ? { note: `Showing ${modelOption.options.length} of ${modelOption.total} models.` } : {}),
    };
  } catch (error) {
    thrown = error;
  } finally {
    if (globalTimer) clearTimeout(globalTimer);
    fail("ACP model discovery finished.");
    let stopped = false;
    try {
      stopped = await stopDiscovery(child, discovery.exitGraceMs);
      if (stopped && sessionId) await discovery.forgetSession?.({ sessionId, cwd, env }).catch(() => undefined);
    } finally {
      // Only this invocation's freshly created workspace can be removed.
      if (dirname(cwd) !== scratchRoot || !basename(cwd).startsWith("murage-acp-models-")) {
        throw new Error("ACP discovery workspace is outside its temporary root.");
      }
      await rm(cwd, { recursive: true, force: true });
    }
    // The discovery's own failure says more than a process that would not stop.
    if (!stopped) thrown ??= new Error("The ACP discovery process could not be stopped.");
  }
  if (thrown !== undefined) throw thrown;
  return catalog!;
}
