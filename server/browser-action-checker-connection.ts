import { fluxRouteFor, registerBusyloopPayloadSite } from "../shared/flux-route.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// Resolves the transport for the action checker: Flux by default, the bot's own engine on the owner's switch.
// Text-only in both cases; never the bot's agent session, never charged to the bot's spend.
import type { ProviderInstance } from "./contracts.ts";
import { fluxKey } from "./flux-config.ts";
import { FLUX_OPENAI_BASE } from "./flux-routing.ts";
import { fluxCallHeaders } from "./flux-memory-headers.ts";
import { fluxKeyMayCall, fluxPinLeftOut, noteFluxModelRefused } from "./flux-key-models.ts";
import type { CheckerTransport } from "./browser-action-checker.ts";
import { learningGate, sampleLearningFence } from "./memory/learning-send.ts";
import { authorizeFluxDispatch } from "./flux-start-gate.ts";

/** Flux honours no-retain (verified live 2026-10-03: `x-flux-no-retain: applied` on flux-pinned-claude-haiku). Every Flux check call
 * requires that echo; a reply without it fails closed and the step is asked of the owner. If Flux were not live, the action check
 * would run on the bot's own engine (D3). browser-extension-check-availability.ts re-exports it. */
export const FLUX_NO_RETAIN_DEPLOYED = true;

/** Flux model ids for the checker must be PINNED ids: an unpinned name can fall back across vendors.
 * Ids verified against the live Flux catalogue 2026-10-02 (config: browserCheck.stage1Model / stage2Model).
 * Small and strong come from different families on purpose. Never DeepSeek (browsing data, provider policy). */
export const DEFAULT_CHECKER_MODELS = { stage1: "flux-pinned-claude-haiku", stage2: "flux-pinned-gpt-5-mini" } as const;
export function isPinnedFluxModel(id: string): boolean {
  return /^flux-pinned-[a-z0-9][a-z0-9._-]{1,80}$/.test(id) && !/deepseek/i.test(id);
}
export const NO_RETAIN_HEADER = "x-flux-no-retain";
const FLUX_RESPONSE_LIMIT = 65536;
export type CheckerConnectionEvent = { kind: "no_retain_missing"; model: string } | { kind: "call"; model: string; ok: boolean };

export interface CheckerConnection {
  source: "flux" | "bot";
  /** The owner asked for Flux but it is not live, so the bot's own engine runs the check. Settings say so in one line. */
  fallback?: boolean;
  transport: CheckerTransport;
  /** Calls made through this connection, for the owner-visible check count. */
  calls(): number;
  models: { stage1: string; stage2: string };
}
export interface CheckerConnectionInput {
  switch: "flux" | "bot";
  instances: ProviderInstance[];
  readKey?: () => string | null;
  botInstanceId?: string;
  /** The bot whose action is checked; a review on its engine runs for it (a Cloud home requires one). */
  botId?: string;
  cwd?: string;
  models?: { stage1?: string; stage2?: string };
  /** Activity-log hook: every Flux call and every missing no-retain confirmation. */
  record?: (event: CheckerConnectionEvent) => void;
  /** Require Flux's "applied" echo of the no-retain header. Defaults to FLUX_NO_RETAIN_DEPLOYED: until Flux ships the header the
   * echo cannot exist, and the Flux path is reported unavailable anyway (browser-extension-check-availability.ts). The header is always sent. */
  requireNoRetainEcho?: boolean;
  /** Whether Flux's no-retain header is live. Defaults to FLUX_NO_RETAIN_DEPLOYED. When the Flux switch is on but Flux is not live
   * (or has no key), the check runs on the bot's own engine; with no usable engine either, there is no connection. */
  noRetainDeployed?: boolean;
}

/** An enabled engine instance that can answer a text-only check. */
export const usableCheckerInstance = (i: ProviderInstance) => i.enabled && (typeof i.reviewPermission === "function" || typeof i.extractMemory === "function");
/** The instance the bot-engine check would use, or undefined when none is usable. */
export function pickCheckerInstance(instances: ProviderInstance[], botInstanceId?: string): ProviderInstance | undefined {
  const pool = instances.filter(usableCheckerInstance);
  return botInstanceId ? pool.find((i) => i.instanceId === botInstanceId) : pool[0];
}

/** Flux's model refusals (the Flux router's model access refusal handler). Both dialects answer 403:
 * OpenAI `{"error":{"message","type":"auth_error","param":"model","code":"403"}}` (param is the reliable
 * signal, not type) and Anthropic `{"type":"error","error":{"type":"permission_error","message"}}`.
 * "is not on the Flux free plan" is the plan refusal; anything else of that shape is a key whose allowlist
 * leaves the model out. A 401 is a bad, expired or revoked key and stays a plain request failure. Flux's own
 * sentence is never shown to the owner (it sells a plan); the checker uses Murage's locale strings. */
function modelRefusal(text: string): "CHECKER_MODEL_NOT_ALLOWED" | "CHECKER_MODEL_NOT_PERMITTED" | undefined {
  let body: unknown;
  try { body = registerBusyloopPayloadSite("read", JSON.parse(text)); } catch { return undefined; }
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  if (!error || typeof error !== "object") return undefined;
  const { param, type, message } = error as { param?: unknown; type?: unknown; message?: unknown };
  if (param !== "model" && type !== "permission_error") return undefined;
  return typeof message === "string" && message.includes("is not on the Flux free plan") ? "CHECKER_MODEL_NOT_ALLOWED" : "CHECKER_MODEL_NOT_PERMITTED";
}

/** One text-only Flux request. Sends the no-retain header and refuses any reply that does not confirm it. */
async function fluxCall(input: { apiKey: string; readKey: () => string | null; req: Parameters<CheckerTransport>[0]; record?: CheckerConnectionInput["record"]; requireEcho: boolean; botId?: string }): Promise<string> {
  const { apiKey, req } = input;
  if (!isPinnedFluxModel(req.model)) throw new Error("CHECKER_UNPINNED_MODEL");
  const url = new URL(`${FLUX_OPENAI_BASE.replace(/\/+$/, "")}/chat/completions`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("CHECKER_UNAVAILABLE");
  await authorizeFluxDispatch(apiKey); // spend gate: a Flux call outside an admitted turn is a start
  // The gate may wait: a key the owner removed or replaced meanwhile sends nothing.
  if (input.readKey() !== apiKey) throw new Error("CHECKER_UNAVAILABLE");
  const response = await fetch(fluxRouteFor(url).requestUrl, {
    method: "POST", redirect: "error", signal: AbortSignal.any([req.signal, AbortSignal.timeout(60000)]),
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, [NO_RETAIN_HEADER]: "1", ...fluxCallHeaders("browser-checker", { usage: { botId: input.botId } }) },
    body: JSON.stringify({ model: req.model, messages: [{ role: "system", content: req.system }, { role: "user", content: req.user }], max_tokens: req.maxTokens, stream: false }),
  });
  if (!response.ok || !response.body) {
    const status = response.status;
    let text = "";
    try { text = response.body ? (await response.text()).slice(0, 16384) : ""; } catch { /* keep empty */ }
    const refusal = status === 403 ? modelRefusal(text) : undefined;
    if (refusal) throw Object.assign(new Error(refusal), { code: refusal, status });
    throw Object.assign(new Error("CHECKER_REQUEST_FAILED"), { status });
  }
  if (input.requireEcho && response.headers.get(NO_RETAIN_HEADER) !== "applied") {
    await response.body.cancel();
    input.record?.({ kind: "no_retain_missing", model: req.model });
    throw new Error("CHECKER_NO_RETAIN_NOT_APPLIED");
  }
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) { const c = await reader.read(); if (c.done) break; bytes += c.value.byteLength; if (bytes > FLUX_RESPONSE_LIMIT) { await reader.cancel(); throw new Error("CHECKER_RESPONSE_LIMIT"); } parts.push(c.value); }
  } finally { reader.releaseLock(); }
  let body: { choices?: Array<{ finish_reason?: string | null; message?: { content?: unknown; tool_calls?: unknown[] } }> };
  try { body = registerBusyloopPayloadSite("read", JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch { throw new Error("CHECKER_INVALID_RESPONSE"); }
  const choice = body.choices?.length === 1 ? body.choices[0] : undefined;
  if (!choice || typeof choice.message?.content !== "string" || choice.message.tool_calls?.length) throw new Error("CHECKER_INVALID_RESPONSE");
  return choice.message.content;
}

export function resolveCheckerConnection(input: CheckerConnectionInput): CheckerConnection | undefined {
  const models = { stage1: input.models?.stage1 || DEFAULT_CHECKER_MODELS.stage1, stage2: input.models?.stage2 || DEFAULT_CHECKER_MODELS.stage2 };
  // A configured id that is not pinned makes the Flux path unavailable; it never silently falls back to a default.
  if (input.switch === "flux" && !(isPinnedFluxModel(models.stage1) && isPinnedFluxModel(models.stage2))) return undefined;
  let count = 0;
  const botConnection = (fallback: boolean): CheckerConnection | undefined => {
    const chosen = pickCheckerInstance(input.instances, input.botInstanceId);
    if (!chosen) return undefined;
    const transport: CheckerTransport = async (req) => {
      count++;
      const instance = input.instances.find((i) => i.instanceId === chosen.instanceId && usableCheckerInstance(i));
      if (!instance) throw new Error("CHECKER_UNAVAILABLE");
      if (instance.reviewPermission) return input.cwd === undefined
        ? instance.reviewPermission(`${req.system}\n\n${req.user}`, req.signal, input.botId)
        : instance.reviewPermission(`${req.system}\n\n${req.user}`, req.signal, input.botId, input.cwd);
      const messages = [{ role: "system", content: req.system }, { role: "user", content: req.user }];
      // The request carries the owner's words for this task and standing instructions (owner chat rows memory captures), so the fallback
      // through the learning connection takes its own gate like every learning call: sampled here, before the engine queue; a Forget,
      // delete or policy that commits while it waits drops it unsent (the checker then counts an outage and asks). Not a non-learning entry.
      const fence = learningGate("extraction", sampleLearningFence());
      return instance.extractMemory!(req.user, Math.min(req.maxTokens, 2000), req.signal, { policyRevision: "browser-check", messages, fence, cwd: input.cwd });
    };
    return { source: "bot", ...(fallback ? { fallback: true } : {}), transport, calls: () => count, models };
  };
  if (input.switch === "bot") return botConnection(false);
  const fluxLive = input.noRetainDeployed ?? FLUX_NO_RETAIN_DEPLOYED;
  const readKey = input.readKey ?? fluxKey;
  const liveKey = fluxLive ? readKey() : null;
  if (!liveKey) return botConnection(true);
  // A free-plan key may call flux-fast and flux-auto only, and the checker never runs on an unpinned id: when the key's catalog
  // leaves a checker model out, or Flux refused it lately, or the catalog is missing or unreadable (Flux has not said the key may
  // call the pin), the bot's own engine checks instead of a pinned id Flux may refuse.
  // With no engine that can check, the Flux path stays, so the owner is asked with the plan's own reason (checker_model_not_allowed).
  // A pin missing from a list that holds other pins may be one Flux has ended: Flux itself is asked, and nobody else (below).
  const toEngine = (key: string, model: string) => fluxKeyMayCall(key, model) !== "yes" && !fluxPinLeftOut(key, model);
  if (toEngine(liveKey, models.stage1) || toEngine(liveKey, models.stage2)) {
    const engine = botConnection(true);
    if (engine) return engine;
  }
  const transport: CheckerTransport = async (req) => {
    // Read again at dispatch so a revoked or replaced key never survives in a closure.
    const apiKey = readKey();
    // Asked again at dispatch: a key replaced by a free one, a model Flux refused since this connection was made, or a catalog that
    // is now missing or unreadable goes to the bot's own engine when one can check (its transport counts the call).
    if (apiKey && toEngine(apiKey, req.model)) {
      const engine = botConnection(true);
      if (engine) return engine.transport(req);
    }
    count++;
    if (!apiKey) throw new Error("CHECKER_UNAVAILABLE");
    try {
      const out = await fluxCall({ apiKey, readKey, req, record: input.record, requireEcho: input.requireNoRetainEcho ?? fluxLive, botId: input.botId });
      input.record?.({ kind: "call", model: req.model, ok: true });
      return out;
    } catch (error) {
      // A refusal ends in asking the owner; the words go to no other engine or model from here. A pin that is missing from the key's list,
      // or that Flux has ended (410 model_retired), is not noted as refused: that would send the next check to the bot's engine, which
      // nobody named to the owner. The next check asks Flux again, and the owner may choose the bot's own engine in Settings.
      const code = (error as { code?: unknown }).code;
      if ((code === "CHECKER_MODEL_NOT_ALLOWED" || code === "CHECKER_MODEL_NOT_PERMITTED") && !fluxPinLeftOut(apiKey, req.model)) noteFluxModelRefused(apiKey, req.model);
      input.record?.({ kind: "call", model: req.model, ok: false });
      throw error;
    }
  };
  return { source: "flux", transport, calls: () => count, models };
}
