// q1026-acperrdata: a later Fuigo point release adds fields to ACP error data (data.response_headers, data.body with
// provider_specific_fields) next to the http_status, error_kind and message it sends today. The desktop keeps its
// existing cards, recognizes Flux refusal codes in the body, and never asks the Cloud home's classifier.
import { creditAnswers } from "../../testing/flux-credit-answers.ts";
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDirs } from "../../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { gatewayBusy, gatewayBusyLine } from "../../limit-continuation.ts";
import { recordAdmittedEvents as recordEvents, type EventRecorder } from "../../testing/admitted-events.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { clearUnavailable, isBudgetReached } from "../../voice/voice-routes.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { fuigoAcpSupport } from "./fuigo.ts";
import { grokAcpSupport } from "./grok.ts";
import { discoverOpenCodeModels, openCodeAcpSupport } from "./opencode-go.ts";

// The home-only classifier, spied on through its real implementation: the desktop must never call it.
const homeClassifier = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("../../cloud-home/flux-credit-refusal.ts", async (original) => {
  const actual = await original<typeof import("../../cloud-home/flux-credit-refusal.ts")>();
  const spy = <F extends (...args: never[]) => unknown>(name: string, fn: F) => ((...args: Parameters<F>) => { homeClassifier.calls.push(name); return fn(...args); }) as F;
  return {
    ...actual,
    classifyFluxRefusal: spy("classifyFluxRefusal", actual.classifyFluxRefusal),
    classifyFluxRefusalFromRpcError: spy("classifyFluxRefusalFromRpcError", actual.classifyFluxRefusalFromRpcError),
    reportFluxRefusal: spy("reportFluxRefusal", actual.reportFluxRefusal),
  };
});

// The chat's own error card, as the server tests load UI components (the server program has no JSX).
const { RuntimeErrorCard } = await import(/* @vite-ignore */ "../../../src/components/RuntimeErrorCard.tsx" as string) as { RuntimeErrorCard: (props: Record<string, unknown>) => null };

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const FLUX_URL = "https://api.fluxrouter.ai/v1";

const FUIGO_FIXTURE: AcpSupport = {
  driverKind: "fuigoAgent",
  displayName: "Fuigo",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: "fake-fuigo",
  nativeSource: "fuigo.acp",
  loginNote: "never reached",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};
const DRIVERS = {
  opencodeGo: createAcpDriver({ ...FUIGO_FIXTURE, driverKind: "opencodeGo", applyFluxMemory: openCodeAcpSupport(discoverOpenCodeModels).applyFluxMemory, requestBaseUrl: () => FLUX_URL }),
  grokAgent: createAcpDriver({ ...FUIGO_FIXTURE, driverKind: "grokAgent", applyFluxMemory: grokAcpSupport.applyFluxMemory, requestBaseUrl: () => FLUX_URL }),
  // Fuigo on the owner's own provider: the turn never reaches Flux.
  direct: createAcpDriver({ ...FUIGO_FIXTURE, fluxReach: () => "elsewhere" as const }),
  // Fuigo through Flux Router: the flux reading of the error runs too.
  flux: createAcpDriver({ ...FUIGO_FIXTURE, requestBaseUrl: () => FLUX_URL, applyFluxMemory: fuigoAcpSupport.applyFluxMemory }),
};

type ErrorEvent = Extract<RuntimeEvent, { type: "runtime.error" }>;

describe("q1026-acperrdata: unknown ACP error data on the desktop", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder;
  let scratch: string;
  const role = process.env.MURAGE_CLOUD_ROLE;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-acperrdata-"));
    delete process.env.MURAGE_CLOUD_ROLE;
    homeClassifier.calls.length = 0;
  });
  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    if (role === undefined) delete process.env.MURAGE_CLOUD_ROLE; else process.env.MURAGE_CLOUD_ROLE = role;
    await instance?.dispose();
    instance = undefined;
    removeTempDir(scratch);
  });

  /** One failed turn on a fresh engine: its one runtime.error. */
  const failedTurn = async (route: keyof typeof DRIVERS, mode: string, environment = {}, providerRoute?: SendTurnInput["providerRoute"]): Promise<ErrorEvent> => {
    await instance?.dispose();
    process.env.FAKE_ACP_MODE = mode;
    instance = await DRIVERS[route].create({ instanceId: "acp-errdata", displayName: "Fuigo", environment, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
    const threadId = "t-acperrdata";
    const { turnId } = await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text: "fixture only", ...providerRoute && { providerRoute } });
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: false, stopReason: "rpc_error" });
    const errors = recorder.events.filter((event): event is ErrorEvent => event.type === "runtime.error");
    expect(errors).toHaveLength(1);
    return errors[0]!;
  };
  const fluxFailure = (data: Record<string, unknown>, providerRoute?: SendTurnInput["providerRoute"]) =>
    failedTurn("flux", "fuigo-script", { FAKE_ACP_SCRIPT: JSON.stringify([{ error: { code: -32603, message: "Internal error", data } }]) }, providerRoute);
  for (const route of ["flux", "opencodeGo", "grokAgent"] as const) {
    it.each(creditAnswers)(`Flux credit ${route} $name`, async ({ body, reason, message, code }) => {
      const data = route === "flux"
        ? { http_status: 402, message: `API error (status 402 Payment Required): insufficient_quota: ${message}`, upstream: { http_status: 402, hold_reason: code } }
        : { http_status: 402, message, body: code ? body : undefined };
      const event = await failedTurn(route, "fuigo-script", { FAKE_ACP_SCRIPT: JSON.stringify([{ error: { code: -32603, message: "Internal error", data } }]) });
      expect(event.fluxDecision).toMatchObject({ reason, action: "STOP" });
      if (reason !== "credit") expect(event.providerError?.fluxBudget).toBeUndefined();
      expect(recorder.events.some(e => e.type === "turn.retrying")).toBe(false);
    });
  }

  /** What the owner is shown from one error: the event with its per-run ids dropped, the card markup, and the gateway card
   *  the server puts on the row for a Fuigo turn (server/index.ts gatewayBusyOfTurn -> limit-continuation gatewayBusy). */
  const shown = (event: ErrorEvent) => {
    const { eventId: _eventId, turnId: _turnId, threadId: _threadId, createdAt: _createdAt, diagnostic, ...rest } = event as ErrorEvent & { createdAt?: unknown; diagnostic?: Record<string, unknown> };
    const { diagnosticId: _diagnosticId, processGeneration: _processGeneration, turnId: _dTurnId, ...facts } = diagnostic ?? {};
    const card = renderToStaticMarkup(createElement(RuntimeErrorCard, { message: event.message, details: event.details, errorKind: event.errorKind, botName: "Fixture bot", onOpenProviderSettings: () => {} }));
    const reason = gatewayBusy({ driverKind: "fuigoAgent", viaGateway: false, errorText: event.message, gatewayCode: event.gatewayCode as never, fluxDecision: event.fluxDecision as never }, { resetsAt: null });
    return { event: { ...rest, diagnostic: facts }, card, gatewayCard: reason ? gatewayBusyLine("Fuigo", reason) : null };
  };

  it.each([
    ["direct", 429, "rate_limited"], ["direct", 503, "api"], ["direct", 402, "api"],
    ["flux", 429, "rate_limited"], ["flux", 503, "api"], ["flux", 402, "api"],
  ] as const)("Fuigo %s, HTTP %s %s: response_headers and body change nothing the owner sees", async (route, status, kind) => {
    const today = shown(await failedTurn(route, `error-data-extra:${status}:${kind}:plain`));
    expect(today.card).toMatch(/<div/);
    const extended = await failedTurn(route, `error-data-extra:${status}:${kind}:extended`);
    // Same card, same event, same row: the extra fields are ignored, not read.
    expect(shown(extended)).toEqual(today);
    // None of the new fields' content travels in any event, raw payloads included.
    const payloads = recorder.events.map(({ createdAt: _envelopeTimestamp, ...event }) => event);
    expect(JSON.stringify(payloads)).not.toMatch(/monthly_cap|x-flux-hold-reason|provider_specific_fields|resets_at|2027-01-01/i);
    // The desktop never asks the Cloud home's classifier.
    expect(homeClassifier.calls).toEqual([]);
  });

  it.each([
    ["429 message", 429, { message: "monthly_cap" }],
    ["503 message", 503, { message: "monthly_cap", code: "provider_unavailable" }],
    ["429 structured error", 429, { message: "fixture provider rejected the request", error: { code: "monthly_cap" } }],
  ] as const)("Fuigo Flux %s still records a spent key with a non-budget body", async (_name, http_status, refusal) => {
    const voice = { via: "flux", label: "Flux", baseUrl: FLUX_URL, key: "fixture-budget", model: "speech" } as const;
    clearUnavailable(voice);
    try {
      const event = await fluxFailure({ http_status, ...refusal, body: { error: "provider_unavailable" } }, {
        connectionId: "fixture", preset: "flux", protocol: "responses", baseUrl: FLUX_URL, apiKey: voice.key, model: "m-one", revision: "1",
      });
      expect(isBudgetReached(voice)).toBe(true);
      expect(event.providerError).toMatchObject({ provider: "flux-router", fluxBudget: true, httpStatus: http_status });
      expect(isBudgetReached({ ...voice, key: "different-fixture" })).toBe(false);
    } finally {
      clearUnavailable(voice);
    }
  });

  it.each([
    ["hold", "hold", "RETRY_ONCE"],
    ["credit_exhausted", "credit", "STOP"],
    ["free_cap_reached", "freeCap", "STOP"],
  ] as const)("Fuigo Flux body code %s keeps the message-form card and decision", async (code, reason, action) => {
    const legacy = await fluxFailure({ http_status: 429, message: JSON.stringify({ code }) });
    const forwarded = await fluxFailure({ http_status: 429, message: "fixture provider rejected the request", body: { provider_specific_fields: { code } } });
    expect(legacy.fluxDecision).toMatchObject({ reason, action });
    expect(forwarded.fluxDecision).toEqual(legacy.fluxDecision);
    expect(shown(forwarded).gatewayCard).toBe(shown(legacy).gatewayCard);
  });
});
