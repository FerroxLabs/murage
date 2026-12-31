import { fluxPageHeaderEnabled } from "./flux-page-policy.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { fluxRouteFor, registerBusyloopPayloadSite } from "../shared/flux-route.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Flux Memory request headers: the one place that decides which memory headers
// a Flux-routed request carries (PROPOSAL-v2 sections 4.4, 5.4, 5.7).
//
// Rule: a PURPOSE decides the header values; the thread AUDIENCE decides the
// process. Every call that can reach api.fluxrouter.ai asks this module, so a
// call site cannot be added without a headers decision (flux-memory-headers.lint.test.ts).
//
//   - every Flux-routed request:  x-flux-memory-app: murage
//   - non-owner turns, unproven room turns, prewarm, every background call:
//       x-flux-memory-capture: off  +  x-flux-memory-inject: off
//   - owner turns: no off headers (interim, Sean's accounts), unless the owner
//     posture is "off" (after the Flux gates), Murage memory is paused or off (no capture; inject only while it recalls),
//     "Use Flux memory" is off, the bot asks first, the kill
//     switch is on, or the latency breaker is open (inject only).
//   - unknown purpose: off/off.
//
// NEVER sent: x-flux-memory-scope (the old name) and `required`. A lint test
// and `assertNoForbiddenFluxHeaders` enforce it.
//
// Bot-space reads follow the owner switch unless configuration overrides them.
import { createHmac } from "node:crypto";

import type { DriverKind, SendTurnInput } from "./contracts.ts";
import {
  assertFluxUsageHeaders, engineUsageTagsAllowed, FLUX_FEATURE_HEADER, fluxUsageForTurn, fluxUsageHeaders, isFluxUsageHeader, withoutFluxUsageHeaders,
  type FluxFeature, type ServedModel,
} from "./flux-usage-tags.ts";

export {
  FLUX_CODEX_PROVIDER_BASE, FLUX_CODEX_PROVIDER_NOINJECT, FLUX_CODEX_PROVIDER_OFF, FLUX_CODEX_TABLE_HEADERS,
  FLUX_MEMORY_APP, FLUX_MEMORY_APP_HEADER, FLUX_MEMORY_CAPTURE_HEADER, FLUX_MEMORY_INJECT_HEADER,
  FLUX_MEMORY_READ_HEADER, FLUX_MEMORY_SPACE_HEADER, codexHttpHeaderArgs,
} from "./flux-memory-wire.ts";
import {
  FLUX_CODEX_PROVIDER_BASE, FLUX_CODEX_PROVIDER_NOINJECT, FLUX_CODEX_PROVIDER_OFF,
  FLUX_MEMORY_APP, FLUX_MEMORY_APP_HEADER, FLUX_MEMORY_CAPTURE_HEADER, FLUX_MEMORY_INJECT_HEADER,
  FLUX_MEMORY_READ_HEADER, FLUX_MEMORY_SPACE_HEADER,
} from "./flux-memory-wire.ts";

/** Header names Murage must never put on a request. */
export const FLUX_MEMORY_FORBIDDEN_HEADERS = ["x-flux-memory-scope", "x-flux-memory-required", "x-flux-memory"] as const;

/** Every x-flux-memory-* name Murage may set. Anything else with that prefix is refused. */
const ALLOWED_MEMORY_HEADERS: ReadonlySet<string> = new Set([
  FLUX_MEMORY_APP_HEADER, FLUX_MEMORY_CAPTURE_HEADER, FLUX_MEMORY_INJECT_HEADER, FLUX_MEMORY_SPACE_HEADER, FLUX_MEMORY_READ_HEADER,
]);

export function assertNoForbiddenFluxHeaders(headers: Record<string, string>): void {
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if ((FLUX_MEMORY_FORBIDDEN_HEADERS as readonly string[]).includes(lower)) throw new Error(`Flux header ${lower} is never sent`);
    if (lower.startsWith("x-flux-memory-") && !ALLOWED_MEMORY_HEADERS.has(lower)) throw new Error(`Flux header ${lower} is not a Murage memory header`);
  }
  assertFluxUsageHeaders(headers);
}

// ---------------------------------------------------------------- settings --

export interface FluxMemorySettings {
  /** Kill switch: off/off on every Flux call, owner turns included. */
  killSwitch: boolean;
  /** `fluxMemory.inject: off` (5.7): owner turns send inject off. */
  inject: "on" | "off";
  /** After the gates: owner turns send off/off too (Murage's local bundle carries memory). */
  ownerMemory: "on" | "off";
  /** Send x-flux-memory-space / -read. Follows the owner switch by default. */
  spaces: boolean;
  /** "Use Flux memory" (lane 2.2), the owner's switch in Settings: off sends off/off on owner turns too. Absent = on. */
  external?: boolean;
}

let override: Partial<FluxMemorySettings> = {};

/** Integrator / tests: override the env-derived settings. `{}` clears. */
export function setFluxMemorySettings(next: Partial<FluxMemorySettings>): void {
  override = { ...next };
}

const offValue = (value: string | undefined): boolean => /^(off|0|false|no)$/i.test((value ?? "").trim());
const onValue = (value: string | undefined): boolean => /^(on|1|true|yes)$/i.test((value ?? "").trim());

/** The `flux.memory` section of Murage's config. Every key is optional; absent = the default. */
export interface FluxMemoryConfig { enabled?: boolean; inject?: boolean; owner?: boolean; spaces?: boolean }

let configLayer: FluxMemoryConfig = {};

let externalSaved: boolean | undefined;
/** Config loader and Settings: flux.memory.external. Absent = off (Sean 12-01: Flux memory stays off until Sean turns it on). */
export function setFluxExternalMemory(value: boolean | undefined): void { externalSaved = value; }
/** Murage's own memory mode (capture.ts localMemory): paused and off send Flux nothing to keep and take nothing from it. */
let localMemoryNow: () => { capture: boolean; recall: boolean } = () => ({ capture: true, recall: true });
export function setFluxLocalMemory(read: () => { capture: boolean; recall: boolean }): void { localMemoryNow = read; }
/** "Use Flux memory": on only when the owner saved it on. Nothing reaches Flux without a Flux key, so it only has effect with one. */
export function fluxExternalMemoryOn(): boolean { return externalSaved === true; }

/** Config loader: the saved switches. Env still wins over them (an operator's override). */
export function setFluxMemoryConfig(next: FluxMemoryConfig | undefined): void {
  configLayer = { ...next };
}

/** Precedence: test/integrator override, then env, then config, then the default. */
export function fluxMemorySettings(env: NodeJS.ProcessEnv = process.env): FluxMemorySettings {
  const flag = (envValue: string | undefined, fromConfig: boolean | undefined, dflt: boolean): boolean =>
    onValue(envValue) ? true : offValue(envValue) ? false : (fromConfig ?? dflt);
  const external = override.external ?? fluxExternalMemoryOn();
  return {
    // MURAGE_FLUX_MEMORY=off is the kill switch; config.enabled=false is the same switch.
    killSwitch: override.killSwitch ?? !flag(env.MURAGE_FLUX_MEMORY, configLayer.enabled, true),
    inject: override.inject ?? (flag(env.MURAGE_FLUX_MEMORY_INJECT, configLayer.inject, true) ? "on" : "off"),
    ownerMemory: override.ownerMemory ?? (flag(env.MURAGE_FLUX_MEMORY_OWNER, configLayer.owner, true) ? "on" : "off"),
    spaces: override.spaces ?? flag(env.MURAGE_FLUX_MEMORY_SPACES, configLayer.spaces, external),
    external,
  };
}

// ----------------------------------------------------------------- breaker --

export interface BreakerSample { firstTokenMs: number; injectOn: boolean }

const p95 = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
};

/**
 * Circuit breaker (5.7): if first-token p95 over the last 20 inject-on turns
 * exceeds the inject-off baseline p95 by more than 1 s, owner turns send
 * `x-flux-memory-inject: off` for 15 minutes.
 */
export class FluxMemoryBreaker {
  private on: number[] = [];
  private off: number[] = [];
  private openUntil = 0;
  private readonly options: { window?: number; marginMs?: number; openMs?: number; minBaseline?: number; now?: () => number };
  // No parameter property: the server runs under Node's type stripping, which does not transform them.
  constructor(options: { window?: number; marginMs?: number; openMs?: number; minBaseline?: number; now?: () => number } = {}) {
    this.options = options;
  }
  private get window() { return this.options.window ?? 20; }
  private now() { return (this.options.now ?? Date.now)(); }

  record(sample: BreakerSample): void {
    if (!Number.isFinite(sample.firstTokenMs) || sample.firstTokenMs < 0) return;
    const list = sample.injectOn ? this.on : this.off;
    list.push(sample.firstTokenMs);
    if (list.length > this.window) list.shift();
    if (this.isOpen() || this.on.length < this.window || this.off.length < (this.options.minBaseline ?? 5)) return;
    if (p95(this.on) - p95(this.off) > (this.options.marginMs ?? 1000)) {
      this.openUntil = this.now() + (this.options.openMs ?? 15 * 60_000);
      this.on = [];
      console.warn("[flux] memory breaker open: inject is off for 15 minutes");
    }
  }
  isOpen(): boolean { return this.now() < this.openUntil; }
  reset(): void { this.on = []; this.off = []; this.openUntil = 0; }
}

export const fluxMemoryBreaker = new FluxMemoryBreaker();

// ------------------------------------------------------------------ spaces --

/** Murage's own space addresses, before hashing (PROPOSAL-v2 table 4.3). */
export type FluxSpaceRef =
  | { kind: "bot"; bot: string }
  | { kind: "bot-project"; bot: string; project: string }
  | { kind: "bot-team"; bot: string; team: string }
  | { kind: "project"; project: string }
  | { kind: "team"; team: string }
  | { kind: "room"; room: string; reachBack?: boolean; withOtherPeople?: boolean }
  | { kind: "shared" }
  /** Contact preferences, one conversation, a room with other people: stay on this computer. */
  | { kind: "local-only" };

const SPACE_CHARSET = /^[A-Za-z0-9._:#-]{1,128}$/;
export const FLUX_READ_LIMIT = 8;

const hashId = (salt: string, id: string): string => createHmac("sha256", salt).update(id).digest("hex").slice(0, 16);

/** The Flux space string for a Murage space, or null when it never goes to Flux. */
export function fluxSpaceString(ref: FluxSpaceRef, salt: string): string | null {
  const h = (id: string) => hashId(salt, id);
  let value: string | null;
  switch (ref.kind) {
    case "bot": value = `bot:${h(ref.bot)}`; break;
    case "bot-project": value = `bot:${h(ref.bot)}#project:${h(ref.project)}`; break;
    case "bot-team": value = `bot:${h(ref.bot)}#team:${h(ref.team)}`; break;
    case "project": value = `project:${h(ref.project)}`; break;
    case "team": value = `team:${h(ref.team)}`; break;
    case "room": value = ref.withOtherPeople ? null : `room:${h(ref.room)}`; break;
    case "shared": value = "you"; break;
    default: value = null;
  }
  return value && SPACE_CHARSET.test(value) ? value : null;
}

export interface FluxSpacePlan { write: string | null; read: string[] }

/**
 * Computes the write target and the read list from Murage's spaces. `read` is in
 * priority order (4.2). More than 8: room reach-backs go first, then the tail.
 * An empty or all-local write is null (no space header, no capture target).
 */
export function computeFluxSpacePlan(input: { write: FluxSpaceRef | null; read: readonly FluxSpaceRef[]; salt: string }): FluxSpacePlan {
  const write = input.write ? fluxSpaceString(input.write, input.salt) : null;
  const entries = input.read.flatMap((ref) => {
    const value = fluxSpaceString(ref, input.salt);
    return value ? [{ value, reachBack: ref.kind === "room" && ref.reachBack === true }] : [];
  });
  const unique = entries.filter((entry, index) => entries.findIndex((other) => other.value === entry.value) === index);
  let kept = unique;
  if (kept.length > FLUX_READ_LIMIT) {
    const dropReach = kept.filter((entry) => !entry.reachBack);
    kept = dropReach.length >= FLUX_READ_LIMIT ? dropReach : [...dropReach, ...kept.filter((entry) => entry.reachBack)];
  }
  return { write, read: kept.slice(0, FLUX_READ_LIMIT).map((entry) => entry.value) };
}

// ----------------------------------------------------------------- context --

export type FluxAudienceClass = "owner" | "non-owner" | "background" | "prewarm" | "unknown";

export const fluxPageScope = new AsyncLocalStorage<(() => void) | undefined>();
export const FLUX_PAGE_HEADER = "x-flux-no-retain";

export function fluxPageFor(model?: string | null, page = fluxPageScope.getStore()) {
  if (!fluxPageHeaderEnabled()) return undefined;
  return /(?:^|::|\/)flux-verified$/i.test(model ?? "") ? undefined : page;
}

export function fluxPageHeaders(page: (() => void) | undefined): Record<string, string> {
  return page ? { [FLUX_PAGE_HEADER]: "1" } : {};
}

export function checkFluxPageReply(response: Response, page: (() => void) | undefined): void {
  if (!page || !response.ok || response.headers.get(FLUX_PAGE_HEADER) === "applied") return;
  try {
    console.warn("[flux] x-flux-no-retain unconfirmed");
    page();
  } catch { /* a local notice cannot fail the answer */ }
}

export interface FluxMemoryContext {
  page?: () => void;
  audience: FluxAudienceClass;
  /** Off/off for an "ask first" owner turn. No dispatch sets it: an "Ask me before it changes anything" bot is kept out of Flux
   * Memory by the capture itself (flux-memory-capture.ts asksFirst, FLUX-SPACES-CAPTURE-FORGET-106 section 4), and recall is not a change. */
  asksFirst?: boolean;
  /** The thread holds a bank, card or id number (flux-capture-hold.ts): capture off, inject on. */
  numberHold?: boolean;
  spaces?: FluxSpacePlan;
}

/** Unknown purpose is the safe default: off/off. */
export const FLUX_MEMORY_UNKNOWN: FluxMemoryContext = Object.freeze({ audience: "unknown" as const });

/**
 * The audience class of one engine turn, from what the harness stamped on it.
 * Owner only when the harness PROVED the owner (audience owner AND decidedOwner):
 * an owner-looking turn nobody proved (a room turn queued for unproven words) is
 * non-owner here. Background is never the owner's.
 */
export function fluxMemoryContextForTurn(
  turn: Pick<SendTurnInput, "fluxPage" | "model" | "providerRoute" | "background" | "prewarm" | "warmIdentity" | "fluxCaptureHold" | "fluxMemoryDisabled" | "fluxReadSpaces"> | undefined,
  extra: Pick<FluxMemoryContext, "asksFirst" | "spaces"> = {},
): FluxMemoryContext {
  if (turn?.fluxPage) return { audience: "unknown", page: fluxPageFor(turn.providerRoute?.model ?? turn.model, turn.fluxPage) };
  if (!turn || turn.fluxMemoryDisabled) return FLUX_MEMORY_UNKNOWN;
  if (turn.background) return { audience: "background" };
  const identity = turn.warmIdentity;
  // A prewarm sends no request, so its headers only fix the contract of the
  // process the real turn will adopt: classify it as that thread would be, or
  // every Flux owner turn would respawn the warm process it just adopted. A
  // prewarm with no identity has nothing to adopt it: off/off.
  if (!identity) return turn.prewarm ? { audience: "prewarm" } : FLUX_MEMORY_UNKNOWN;
  if (identity.audience === "owner" && identity.decidedOwner === true) {
    // The read list is the dispatch stamp (index.ts), the same bot space capture writes; Murage never names a write space on the wire.
    const read = turn.fluxReadSpaces?.length ? { spaces: { write: null, read: [...turn.fluxReadSpaces] } } : {};
    return { audience: "owner", ...read, ...extra, ...(turn.fluxCaptureHold ? { numberHold: true } : {}) };
  }
  return { audience: "non-owner" };
}

// ---------------------------------------------------------------- decision --

export type FluxMemoryReason =
  | "owner" | "non-owner" | "background" | "prewarm" | "unknown" | "asks-first" | "kill-switch" | "owner-gated" | "external-off" | "breaker" | "inject-off"
  | "number-hold" | "memory-off";

export interface FluxMemoryDecision {
  headers: Record<string, string>;
  capture: "on" | "off";
  inject: "on" | "off";
  reason: FluxMemoryReason;
  audience: FluxAudienceClass;
  /** Stable text for a warm-process key: a change forces a respawn. */
  signature: string;
  /** Lane 2.2: the envelope this call carries as request metadata, and where the x-flux-memory answer goes. Never part of the signature. */
  envelope?: import("./flux-memory-envelope.ts").FluxMemoryEnvelope;
  onResponse?: (report: import("./flux-memory-envelope.ts").FluxMemoryReport) => void;
}

const signatureOf = (headers: Record<string, string>): string =>
  Object.keys(headers).sort().map((name) => `${name}=${headers[name]}`).join(";");

export function fluxMemoryDecision(
  context: FluxMemoryContext = FLUX_MEMORY_UNKNOWN,
  options: { settings?: FluxMemorySettings; breaker?: FluxMemoryBreaker } = {},
): FluxMemoryDecision {
  const settings = options.settings ?? fluxMemorySettings();
  const breaker = options.breaker ?? fluxMemoryBreaker;
  let capture: "on" | "off" = "off";
  let inject: "on" | "off" = "off";
  let reason: FluxMemoryReason;
  if (settings.killSwitch) reason = "kill-switch";
  else if (context.audience !== "owner") reason = context.audience;
  else if (context.asksFirst) reason = "asks-first";
  else if (settings.ownerMemory === "off") reason = "owner-gated";
  // "Use Flux memory" off: no Flux capture and no Flux inject; Murage's own recall carries memory.
  else if (settings.external === false) reason = "external-off";
  // A number in the thread: Flux keeps nothing of this request (the history it resends holds the number); recall from Flux stays on.
  else if (context.numberHold) {
    reason = "number-hold";
    inject = settings.inject === "off" || breaker.isOpen() ? "off" : "on";
  }
  else {
    capture = "on";
    inject = "on";
    reason = "owner";
    if (settings.inject === "off") { inject = "off"; reason = "inject-off"; }
    else if (breaker.isOpen()) { inject = "off"; reason = "breaker"; }
  }
  if (context.audience === "owner" && !settings.killSwitch) {
    // an unreadable memory mode (a sealed database at shutdown) sends nothing to Flux and takes nothing from it
    const local = (() => { try { return localMemoryNow(); } catch { return { capture: false, recall: false }; } })();
    if (!local.capture && capture === "on") { capture = "off"; reason = "memory-off"; }
    if (!local.recall && inject === "on") { inject = "off"; reason = "memory-off"; }
  }
  return decisionOf(context, settings, capture, inject, reason);
}

function decisionOf(context: FluxMemoryContext, settings: FluxMemorySettings, capture: "on" | "off", inject: "on" | "off", reason: FluxMemoryReason): FluxMemoryDecision {
  const headers: Record<string, string> = { [FLUX_MEMORY_APP_HEADER]: FLUX_MEMORY_APP };
  // Explicit-only capture: FluxMain's proxy captures a proxied request by default unless told off, into a space Murage's thread forget
  // and bot shred never name. So every Flux-routed request says capture off, on every engine; a capture-on turn is captured only by
  // Murage's own explicit POST to the bot's space (flux-memory-capture.ts, gated on `capture` below).
  headers[FLUX_MEMORY_CAPTURE_HEADER] = "off";
  Object.assign(headers, fluxPageHeaders(context.page));
  if (inject === "off") headers[FLUX_MEMORY_INJECT_HEADER] = "off";
  if (settings.spaces && context.spaces) {
    if (capture === "on" && context.spaces.write) headers[FLUX_MEMORY_SPACE_HEADER] = context.spaces.write;
    if (inject === "on" && context.spaces.read.length) headers[FLUX_MEMORY_READ_HEADER] = context.spaces.read.slice(0, FLUX_READ_LIMIT).join(",");
  }
  assertNoForbiddenFluxHeaders(headers);
  return { headers, capture, inject, reason, audience: context.audience, signature: signatureOf(headers) };
}

const onlyUsageHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => isFluxUsageHeader(name)));

/** The decision with the usage tags added to its headers (and so to its signature: a warm process is never reused across them). */
export function withFluxUsage(decision: FluxMemoryDecision, usage: Record<string, string>): FluxMemoryDecision {
  const tags = onlyUsageHeaders(usage);
  if (!Object.keys(tags).length) return decision;
  const headers = { ...tags, ...decision.headers };
  assertNoForbiddenFluxHeaders(headers);
  return { ...decision, headers, signature: signatureOf(headers) };
}

/**
 * The Flux headers of one engine turn whose CLI carries them (ANTHROPIC_CUSTOM_HEADERS, FUIGO_CONFIG, GROK_CONFIG, Hermes, Qwen,
 * OpenCode): the memory decision plus the turn's usage tags. On a Cloud home the launcher accepts only the memory headers in those
 * overlays, so a home's engine turn carries the memory decision alone (flux-usage-tags.ts engineUsageTagsAllowed).
 */
export function fluxTurnDecision(
  turn: Parameters<typeof fluxMemoryContextForTurn>[0] & Partial<Pick<SendTurnInput, "threadId" | "usageFeature">>,
  extra: Parameters<typeof fluxMemoryContextForTurn>[1] = {},
  env: NodeJS.ProcessEnv = process.env,
): FluxMemoryDecision {
  const context = fluxMemoryContextForTurn(turn, extra);
  const decision = fluxMemoryDecision(engineUsageTagsAllowed(env) ? context : { ...context, page: undefined });
  return engineUsageTagsAllowed(env) ? withFluxUsage(decision, fluxUsageHeaders(fluxUsageForTurn(turn))) : decision;
}

// ------------------------------------------------------------- per send --

/**
 * What a driver that sends HTTP itself keeps for one turn so it can decide Flux memory at the moment each request leaves (Astra lane2-build
 * r2 H1): the turn's context, the envelope the harness built at dispatch, and the dispatch decision as a ceiling. No header or envelope
 * captured at dispatch is ever sent as is; `fluxMemoryAtSend` is called for every request, every redirect hop and every retry.
 */
export interface FluxMemorySend {
  context: FluxMemoryContext;
  /** The dispatch decision: a request never carries more than the turn was dispatched with (a switch turned on mid-turn waits for the next turn). */
  dispatched: { capture: "on" | "off"; inject: "on" | "off" };
  envelope?: import("./flux-memory-envelope.ts").FluxMemoryEnvelope;
  onResponse?: (report: import("./flux-memory-envelope.ts").FluxMemoryReport) => void;
  /** The turn's usage tags (flux-usage-tags.ts), sent on every request of the turn beside the memory headers. */
  usage?: Record<string, string>;
  /** A Flux response named the model that served it and the one asked for (read when the response headers arrive). */
  onServedModel?: (served: ServedModel) => void;
  /** Set after a memory_rate_limit 429: every later request of the turn must still carry the memory envelope, or it is not sent (the
   * answer is never given without the memories the owner's read asked for, even if a switch or the breaker turned memory off meanwhile). */
  requireEnvelope?: boolean;
  /** The read header the last request of the turn carried (set by the driver at each send); a resend after a memory_rate_limit 429 must carry the same. */
  sentRead?: string;
  sentEnvelope?: boolean;
  /** Flux refused this turn's envelope (422): the rest of the turn is sent without the envelope and the read header. */
  envelopeRefused?: boolean;
}

export function fluxMemorySend(
  context: FluxMemoryContext = FLUX_MEMORY_UNKNOWN,
  extra: Pick<FluxMemorySend, "envelope" | "onResponse" | "usage" | "onServedModel"> = {},
): FluxMemorySend {
  const dispatched = fluxMemoryDecision(context);
  return { context, dispatched: { capture: dispatched.capture, inject: dispatched.inject }, ...extra };
}

/**
 * The Flux memory headers and envelope for ONE request, from the switch state as it stands now (call it synchronously right before the
 * write). "Use Flux memory", the kill switch, the owner gate or inject turned off since dispatch reach this request: off headers, and no
 * envelope unless capture and inject are both still on.
 */
export function fluxMemoryAtSend(
  send: FluxMemorySend,
  options: { settings?: FluxMemorySettings; breaker?: FluxMemoryBreaker } = {},
): { decision: FluxMemoryDecision; headers: Record<string, string>; envelope?: import("./flux-memory-envelope.ts").FluxMemoryEnvelope } {
  const settings = options.settings ?? fluxMemorySettings();
  let decision = fluxMemoryDecision(send.context, { ...options, settings });
  const capture = decision.capture === "on" && send.dispatched.capture === "on" ? "on" : "off";
  const inject = decision.inject === "on" && send.dispatched.inject === "on" ? "on" : "off";
  if (capture !== decision.capture || inject !== decision.inject) decision = decisionOf(send.context, settings, capture, inject, decision.reason);
  const envelope = send.envelope && capture === "on" && inject === "on" && settings.external !== false ? send.envelope : undefined;
  // Every Flux request names its feature: a send made with no turn (a one-off helper such as generateText) is metered as "other".
  const usage = { [FLUX_FEATURE_HEADER]: "other", ...(send.usage ? onlyUsageHeaders(send.usage) : {}) };
  assertFluxUsageHeaders(usage);
  return { decision, headers: { ...usage, ...decision.headers }, ...(envelope ? { envelope } : {}) };
}

/** The read-space header a decision carries, if any (a driver compares it across the sends of one turn). */
export const fluxReadHeaderOf = (headers: Record<string, string>): string | undefined => headers[FLUX_MEMORY_READ_HEADER];

/** Header names that carry no secret: safe to log. */
export function describeFluxMemoryDecision(engine: string, decision: FluxMemoryDecision): string {
  return `[flux] memory-headers engine=${engine} thread=${decision.audience} capture=${decision.capture} inject=${decision.inject} reason=${decision.reason}`;
}

/** Once per process spawn. Never throws, never logs a header value. */
export function logFluxMemoryHeaders(engine: string, decision: FluxMemoryDecision): void {
  try { console.info(describeFluxMemoryDecision(engine, decision)); } catch { /* logging must not break a spawn */ }
}

// ------------------------------------------------------- engine mechanisms --

export type FluxHeaderMechanism =
  | "claude-env"        // ANTHROPIC_CUSTOM_HEADERS
  | "codex-provider"    // model_providers.flux / flux-off http_headers, chosen per thread
  | "fuigo-config-env"  // FUIGO_CONFIG overlay: models.extra_headers
  | "grok-config-env"   // GROK_CONFIG overlay: models.extra_headers (same shell source)
  | "hermes-config"     // config.yaml model.extra_headers
  | "qwen-settings"     // QWEN_CODE_SYSTEM_SETTINGS_PATH: model.generationConfig.customHeaders
  | "opencode-config"   // OPENCODE_CONFIG_CONTENT: provider.flux.options.headers
  | "murage-http"       // Murage's own fetch
  | "none";

export interface FluxEngineHeaderSupport {
  mechanism: FluxHeaderMechanism;
  /** "unsupported" blocks Flux routing for every audience. */
  support: "supported" | "unsupported";
  /** How far the mechanism is verified: "code" = read in the engine source or docs and pinned by a Murage test;
   *  a live echo canary (F-ECHO) is still the rollout gate for every engine. */
  evidence: "code" | "docs";
}

/** Every engine that can route through Flux, and how its request gets the headers. */
export const FLUX_ENGINE_HEADERS: Readonly<Record<string, FluxEngineHeaderSupport>> = {
  claudeAgent: { mechanism: "claude-env", support: "supported", evidence: "docs" },
  codex: { mechanism: "codex-provider", support: "supported", evidence: "code" },
  fuigoAgent: { mechanism: "fuigo-config-env", support: "supported", evidence: "code" },
  grokAgent: { mechanism: "grok-config-env", support: "supported", evidence: "code" },
  hermesAgent: { mechanism: "hermes-config", support: "supported", evidence: "code" },
  qwenAgent: { mechanism: "qwen-settings", support: "supported", evidence: "docs" },
  opencodeGo: { mechanism: "opencode-config", support: "supported", evidence: "docs" },
  grok: { mechanism: "murage-http", support: "supported", evidence: "code" },
  "openai-compat": { mechanism: "murage-http", support: "supported", evidence: "code" },
};

/** `[flux] header-unsupported engine=<kind>` and a refusal, or null when the engine can carry the headers. */
export const FLUX_HEADER_REFUSAL = "This engine cannot carry Flux Memory choices for this conversation, so it does not use Flux here.";

export function fluxHeaderRefusal(engine: DriverKind, decision: FluxMemoryDecision): string | null {
  // Explicit-only capture: every decision's headers say capture off (decisionOf), the owner's included, so an engine
  // that cannot carry them is refused on every Flux turn. `decision` is kept for the log and future carriers.
  void decision;
  const entry = FLUX_ENGINE_HEADERS[engine];
  if (entry?.support === "supported") return null;
  try { console.warn(`[flux] header-unsupported engine=${engine}`); } catch { /* ignore */ }
  return FLUX_HEADER_REFUSAL;
}

/** U05 (1.0.4): env names an engine reads as the host it sends model requests to. */
const ENGINE_HOST_ENV = /(?:BASE_URL|API_BASE|API_URL|ENDPOINT)$/;

/** U05: whether an engine's launch env sends its model requests to Flux (a base URL or model host
 * set to a Flux Router address), so the turn reaches Flux whatever its pick is called. */
export function envReachesFlux(env: Record<string, string | undefined>): boolean {
  return Object.entries(env).some(([name, value]) => typeof value === "string" && ENGINE_HOST_ENV.test(name.toUpperCase()) && isFluxUrl(value.trim()));
}

/** Whether a URL is a Flux Router host (so the memory headers belong on it). */
export function isFluxUrl(url: string | URL | undefined | null): boolean {
  return fluxRouteFor(url).routed;

}

// ----------------------------------------------------------- call sites ----

/** Every direct Murage call that can reach Flux, and the purpose that decides its headers. */
export const FLUX_CALL_SITES = {
  decider: "background",
  "browser-checker": "background",
  "image-generation": "background",
  "avatar-image": "background",
  "voice-transcribe": "background",
  "voice-speech": "background",
  "voice-stream": "background",
  "memory-extraction": "background",
  "pip-reflection": "background",
  "composio-broker": "background",
  "voice-host": "background",
  "dictation-cleanup": "background",
  "web-search": "background",
} as const satisfies Record<string, "background">;
export type FluxCallSiteId = keyof typeof FLUX_CALL_SITES;

/** The x-flux-feature usage tag of every direct call site (flux-usage-tags.ts). A new site cannot be added without one. */
export const FLUX_CALL_SITE_FEATURES = {
  decider: "other",
  "browser-checker": "other",
  "image-generation": "image",
  "avatar-image": "image",
  "voice-transcribe": "voice",
  "voice-speech": "voice",
  "voice-stream": "voice",
  "memory-extraction": "memory",
  "pip-reflection": "memory",
  "composio-broker": "other",
  "voice-host": "voice",
  "dictation-cleanup": "voice",
  "web-search": "other",
} as const satisfies Record<FluxCallSiteId, FluxFeature>;

/** Who a direct call is made for, when the caller knows: the bot and the conversation (validated and hashed in flux-usage-tags.ts). */
export interface FluxCallUsage { botId?: string | null; threadId?: string | null }

/**
 * The headers for one direct Murage call to Flux: background memory headers (off/off) and the site's usage tags. `overlay`: the
 * headers go into an engine CLI's config overlay (FUIGO_CONFIG, GROK_CONFIG), which a Cloud home's launcher accepts only with the
 * memory headers in it, so a home's overlay carries no usage tags (flux-usage-tags.ts engineUsageTagsAllowed).
 */
export function fluxCallHeaders(site: FluxCallSiteId, options: { settings?: FluxMemorySettings; usage?: FluxCallUsage; overlay?: boolean; model?: string } = {}): Record<string, string> {
  const page = options.overlay && !engineUsageTagsAllowed() ? undefined : fluxPageFor(options.model);
  const memory = fluxMemoryDecision({ audience: "background", page }, options).headers;
  if (options.overlay && !engineUsageTagsAllowed()) return memory;
  const headers = { ...fluxUsageHeaders({ feature: FLUX_CALL_SITE_FEATURES[site] ?? "other", ...options.usage }), ...memory };
  assertNoForbiddenFluxHeaders(headers);
  return headers;
}

/** `fluxCallHeaders` for an endpoint that may or may not be Flux (`via` names it): none when it is not. */
export function fluxCallHeadersVia(site: FluxCallSiteId, via: string | undefined | null, usage?: FluxCallUsage, model?: string): Record<string, string> {
  return via === "flux" ? fluxCallHeaders(site, { usage, model }) : {};
}

/**
 * fetch with the memory headers for `site` merged over the caller's headers.
 * The caller's own x-flux-memory-* values never survive.
 */
export function fluxFetch(
  site: FluxCallSiteId,
  input: string | URL,
  init: RequestInit = {},
  fetchImpl: typeof fetch = globalThis.fetch,
  usage?: FluxCallUsage,
): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const name of [...headers.keys()]) if (name.toLowerCase().startsWith("x-flux-memory") || isFluxUsageHeader(name)) headers.delete(name);
  for (const [name, value] of Object.entries(fluxCallHeaders(site, usage ? { usage } : {}))) headers.set(name, value);
  return fetchImpl(fluxRouteFor(input).requestUrl, { ...init, headers });
}

/** Header record merged for a WebSocket handshake or a hand-built request. */
export function withFluxCallHeaders(site: FluxCallSiteId, headers: Record<string, string> = {}, usage?: FluxCallUsage): Record<string, string> {
  const kept = withoutFluxUsageHeaders(Object.fromEntries(Object.entries(headers).filter(([name]) => !name.toLowerCase().startsWith("x-flux-memory"))));
  return { ...kept, ...fluxCallHeaders(site, usage ? { usage } : {}) };
}

// ------------------------------------------------- engine header renderers --

/** ANTHROPIC_CUSTOM_HEADERS value: newline-separated `Name: value`. */
export function claudeCustomHeadersValue(headers: Record<string, string>): string {
  return Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join("\n");
}

/** The codex provider table whose headers equal the decision's. Space headers are not table-static: with the spaces flag on, codex keeps these three. */
export function codexFluxProviderFor(decision: FluxMemoryDecision): string {
  if (decision.capture === "off") return FLUX_CODEX_PROVIDER_OFF;
  if (decision.inject === "off") return FLUX_CODEX_PROVIDER_NOINJECT;
  return FLUX_CODEX_PROVIDER_BASE;
}

function readFuigoInlineOverlay(existing?: string): Record<string, unknown> {
  if (existing?.trim()) {
    try {
      const parsed = registerBusyloopPayloadSite("read", JSON.parse(existing)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* an unreadable inline overlay is replaced */ }
  }
  return {};
}

export function fuigoHostTitleOverlay(existing?: string): string {
  const base = readFuigoInlineOverlay(existing);
  const session = base.session && typeof base.session === "object" && !Array.isArray(base.session) ? base.session : {};
  return JSON.stringify({ ...base, session: { ...session, title_policy: "host" } });
}

/** JSON for FUIGO_CONFIG: the global [models].extra_headers default, applied to every model. */
export function fuigoConfigOverlay(headers: Record<string, string>, existing?: string): string {
  const base = readFuigoInlineOverlay(existing);
  const models = base.models && typeof base.models === "object" && !Array.isArray(base.models) ? base.models as Record<string, unknown> : {};
  const extra = models.extra_headers && typeof models.extra_headers === "object" && !Array.isArray(models.extra_headers) ? models.extra_headers as Record<string, unknown> : {};
  const kept = Object.fromEntries(Object.entries(extra).filter(([name]) => !name.toLowerCase().startsWith("x-flux-memory") && !isFluxUsageHeader(name)));
  return JSON.stringify({ ...base, models: { ...models, extra_headers: { ...kept, ...headers } } });
}

/** YAML lines for hermes `model.extra_headers` (two-space indent under `model:`). */
export function hermesExtraHeaderLines(headers: Record<string, string>): string[] {
  return ["  extra_headers:", ...Object.entries(headers).map(([name, value]) => `    ${JSON.stringify(name)}: ${JSON.stringify(value)}`)];
}

/** JSON settings file content for qwen: model.generationConfig.customHeaders. */
export function qwenSettingsJson(headers?: Record<string, string>): string {
  // Qwen's own managed auto-memory is always off in a bot session: memory belongs to Murage's fences.
  // The owner's personal hooks (settings.json) never run in a bot session either: Qwen's top-level
  // disableAllHooks outranks the user layer (rig: qwen 0.15.6, hooks fired 2 -> 0).
  return JSON.stringify({ memory: { enableManagedAutoMemory: false }, disableAllHooks: true, ...(headers ? { model: { generationConfig: { customHeaders: headers } } } : {}) });
}

/** OPENCODE_CONFIG_CONTENT overlay: provider.<id>.options.headers. */
export function opencodeConfigOverlay(provider: string, headers: Record<string, string>, existing?: string): string {
  let base: Record<string, unknown> = {};
  if (existing?.trim()) {
    try {
      const parsed = registerBusyloopPayloadSite("read", JSON.parse(existing)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
    } catch { /* replaced */ }
  }
  const providers = base.provider && typeof base.provider === "object" ? base.provider as Record<string, unknown> : {};
  const entry = providers[provider] && typeof providers[provider] === "object" ? providers[provider] as Record<string, unknown> : {};
  const options = entry.options && typeof entry.options === "object" ? entry.options as Record<string, unknown> : {};
  const oldHeaders = options.headers && typeof options.headers === "object" ? options.headers as Record<string, unknown> : {};
  const kept = Object.fromEntries(Object.entries(oldHeaders).filter(([name]) => !name.toLowerCase().startsWith("x-flux-memory") && !isFluxUsageHeader(name)));
  return JSON.stringify({ ...base, provider: { ...providers, [provider]: { ...entry, options: { ...options, headers: { ...kept, ...headers } } } } });
}
