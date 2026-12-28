// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { withCliMemoryLearning, type MemorySessionRunner } from "./drivers/cli-memory-learning.ts";
import { bumpLearningFence } from "./memory/authority-epoch.ts";
import { isMemorySendFenced } from "./memory/learning-send-fence.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import type { ProviderInstance } from "./contracts.ts";
import { installFluxStartGate } from "./flux-start-gate.ts";
import { checkAction } from "./browser-action-checker.ts";
import { checkerAvailabilityFor, FLUX_NO_RETAIN_DEPLOYED } from "./browser-extension-check-availability.ts";
import { resolveCheckerConnection, DEFAULT_CHECKER_MODELS, isPinnedFluxModel, NO_RETAIN_HEADER, type CheckerConnectionEvent } from "./browser-action-checker-connection.ts";
import { FLUX_MODEL_REFUSAL_MS, fluxKeyMayCall, noteFluxModelRefused, resetFluxKeyModelsForTests, setFluxKeyCatalog } from "./flux-key-models.ts";

const FLUX_KEY = "flux_test_key_not_real";
const signal = new AbortController().signal;
const bot = (over: Record<string, unknown> = {}) => ({ instanceId: "bot-1", driverKind: "x", displayName: "Bot", enabled: true, ...over }) as unknown as ProviderInstance;
afterEach(() => { vi.unstubAllGlobals(); resetFluxKeyModelsForTests(); });

function stubFetch(content: string, status = 200, applied: string | null = "applied") {
  const fn = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }), { status, headers: applied === null ? {} : { [NO_RETAIN_HEADER]: applied } }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("resolveCheckerConnection", () => {
  it("flux switch with no Flux key and no usable bot engine resolves to undefined", () => {
    expect(resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [bot()], readKey: () => null })).toBeUndefined();
  });
  it("flux switch that is not live runs on the bot's own engine and says so; it never sends to Flux", async () => {
    const fetchFn = stubFetch("ALLOW");
    const reviewPermission = vi.fn(async (_p: string) => "ALLOW");
    for (const live of [{ noRetainDeployed: false }, { noRetainDeployed: true, readKey: () => null }]) {
      const conn = resolveCheckerConnection({ switch: "flux", instances: [bot({ reviewPermission })], readKey: () => FLUX_KEY, ...live })!;
      expect(conn.source).toBe("bot");
      expect(conn.fallback).toBe(true);
      await conn.transport({ model: "m", system: "s", user: "u", maxTokens: 8, signal });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("flux switch that is live uses Flux, with no fallback flag", () => {
    // The key's catalog lists both pins (a missing catalog sends the check to the engine).
    setFluxKeyCatalog(() => [DEFAULT_CHECKER_MODELS.stage1, DEFAULT_CHECKER_MODELS.stage2]);
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [bot({ reviewPermission: async () => "ALLOW" })], readKey: () => FLUX_KEY })!;
    expect(conn.source).toBe("flux");
    expect(conn.fallback).toBeUndefined();
  });
  it("the bot switch is never a fallback", () => {
    expect(resolveCheckerConnection({ switch: "bot", instances: [bot({ reviewPermission: async () => "ALLOW" })] })!.fallback).toBeUndefined();
  });
  it("bot switch with no usable bot instance resolves to undefined, flux key notwithstanding", () => {
    expect(resolveCheckerConnection({ switch: "bot", instances: [bot()], readKey: () => FLUX_KEY })).toBeUndefined();
    expect(resolveCheckerConnection({ switch: "bot", instances: [bot({ enabled: false, reviewPermission: async () => "ALLOW" })], readKey: () => FLUX_KEY })).toBeUndefined();
  });
  it("flux transport posts one text-only request with the configured model and counts the call", async () => {
    const fetchFn = stubFetch("ALLOW");
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY, models: { stage1: "flux-pinned-m-fast", stage2: "flux-pinned-m-strong" } })!;
    expect(conn.source).toBe("flux");
    expect(conn.calls()).toBe(0);
    const out = await conn.transport({ model: "flux-pinned-m-fast", system: "sys", user: "usr", maxTokens: 8, signal });
    expect(out).toBe("ALLOW");
    expect(conn.calls()).toBe(1);
    const [url, init] = fetchFn.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toMatch(/\/chat\/completions$/);
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("flux-pinned-m-fast");
    expect(body.tools).toBeUndefined();
    expect(body.messages).toEqual([{ role: "system", content: "sys" }, { role: "user", content: "usr" }]);
  });
  it("a failed flux call still counts and throws", async () => {
    stubFetch("x", 500);
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY })!;
    await expect(conn.transport({ model: "flux-pinned-m", system: "s", user: "u", maxTokens: 8, signal })).rejects.toThrow();
    expect(conn.calls()).toBe(1);
  });
  it("flux key is read again at dispatch, a revoked key fails closed", async () => {
    stubFetch("ALLOW");
    let key: string | null = FLUX_KEY;
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => key })!;
    key = null;
    await expect(conn.transport({ model: "flux-pinned-m", system: "s", user: "u", maxTokens: 8, signal })).rejects.toThrow(/unavailable/i);
  });
  it("bot switch with a bot instance gives a text-only transport and counts calls", async () => {
    const reviewPermission = vi.fn(async (_prompt: string) => "FLAG");
    const conn = resolveCheckerConnection({ switch: "bot", instances: [bot({ reviewPermission })], readKey: () => null })!;
    expect(conn.source).toBe("bot");
    const out = await conn.transport({ model: "ignored", system: "SYS", user: "USR", maxTokens: 8, signal });
    expect(out).toBe("FLAG");
    expect(reviewPermission).toHaveBeenCalledTimes(1);
    expect(reviewPermission.mock.calls[0][0]).toContain("SYS");
    expect(reviewPermission.mock.calls[0][0]).toContain("USR");
    expect(conn.calls()).toBe(1);
  });
  it("bot switch falls back to extractMemory when there is no reviewPermission", async () => {
    const extractMemory = vi.fn(async () => "ALLOW");
    const conn = resolveCheckerConnection({ switch: "bot", instances: [bot({ extractMemory })], readKey: () => null })!;
    await conn.transport({ model: "m", system: "SYS", user: "USR", maxTokens: 8, signal });
    expect(extractMemory).toHaveBeenCalledTimes(1);
  });
  it("bot switch can name the bot's own instance", async () => {
    const a = vi.fn(async () => "A"), b = vi.fn(async () => "B");
    const conn = resolveCheckerConnection({ switch: "bot", botInstanceId: "bot-2", instances: [bot({ reviewPermission: a }), bot({ instanceId: "bot-2", reviewPermission: b })], readKey: () => null })!;
    expect(await conn.transport({ model: "m", system: "s", user: "u", maxTokens: 8, signal })).toBe("B");
  });
  it("sends the no-retain header on every Flux call", async () => {
    const fetchFn = stubFetch("ALLOW");
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY })!;
    await conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal });
    const [, init] = fetchFn.mock.calls[0] as unknown as [URL, RequestInit];
    expect((init.headers as Record<string, string>)[NO_RETAIN_HEADER]).toBe("1");
  });
  it("a reply without the applied confirmation fails closed and is logged", async () => {
    for (const applied of [null, "no", "1"]) {
      stubFetch("ALLOW", 200, applied);
      const events: CheckerConnectionEvent[] = [];
      const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY, record: (e) => events.push(e), requireNoRetainEcho: true })!;
      await expect(conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).rejects.toThrow(/NO_RETAIN/);
      expect(events).toContainEqual({ kind: "no_retain_missing", model: DEFAULT_CHECKER_MODELS.stage1 });
    }
  });
  it("by default (Flux live) every call requires the applied echo, and a reply without it fails closed as unavailable", async () => {
    expect(FLUX_NO_RETAIN_DEPLOYED).toBe(true);
    stubFetch("ALLOW", 200, null);
    const conn = resolveCheckerConnection({ switch: "flux", instances: [], readKey: () => FLUX_KEY })!;
    expect(conn.source).toBe("flux");
    await expect(conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).rejects.toThrow("CHECKER_NO_RETAIN_NOT_APPLIED");
    const v = await checkAction({ ownerInstruction: "x", siteGrant: "g", action: { operation: "click", level: "L2", site: "https://a.example" } }, { transport: conn.transport, models: conn.models });
    expect(v).toMatchObject({ decision: "block", code: "checker_unavailable" });
    stubFetch("ALLOW", 200, "applied");
    await expect(conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).resolves.toBe("ALLOW");
  });
  it("the echo can be switched off explicitly, and the header is still sent", async () => {
    const fetchFn = stubFetch("ALLOW", 200, null);
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, requireNoRetainEcho: false, instances: [], readKey: () => FLUX_KEY })!;
    await expect(conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).resolves.toBe("ALLOW");
    expect(((fetchFn.mock.calls[0] as unknown as [URL, RequestInit])[1].headers as Record<string, string>)[NO_RETAIN_HEADER]).toBe("1");
  });
  it("end to end: a missing confirmation makes checkAction block as unavailable", async () => {
    stubFetch("ALLOW", 200, null);
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY, requireNoRetainEcho: true })!;
    const v = await checkAction({ ownerInstruction: "x", siteGrant: "g", action: { operation: "click", level: "L2", site: "https://a.example" } }, { transport: conn.transport, models: conn.models });
    expect(v).toMatchObject({ decision: "block", code: "checker_unavailable" });
  });
  it("the default pair is exactly the live catalogue ids", () => {
    expect(DEFAULT_CHECKER_MODELS).toEqual({ stage1: "flux-pinned-claude-haiku", stage2: "flux-pinned-gpt-5-mini" });
  });
  // Flux's real refusal shapes (the Flux router's model access refusal handler, the Flux router's free tier model refusal tests).
  const PLAN_SENTENCE = (m: string) => `${m} is not on the Flux free plan. Upgrade at https://fluxrouter.ai/home/billing to unlock it. Your key can use: flux-auto, flux-fast.`;
  const NOT_PERMITTED = (m: string) => `This key is not permitted to use ${m}. The key itself is valid, but its allowlist does not include this model. Contact support@fluxrouter.ai`;
  const openaiBody = (message: string) => ({ error: { message, type: "auth_error", param: "model", code: "403" } });
  const anthropicBody = (message: string) => ({ type: "error", error: { type: "permission_error", message } });
  const refuse = async (status: number, body: unknown) => {
    const fn = vi.fn(async () => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal("fetch", fn);
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY })!;
    const err = await conn.transport({ model: DEFAULT_CHECKER_MODELS.stage2, system: "s", user: "u", maxTokens: 4, signal }).catch((e) => e);
    expect(fn).toHaveBeenCalledTimes(1);
    return err as { code?: string; status?: number; message: string };
  };
  it("403 'not on the Flux free plan' in both dialects is the plan code, one call", async () => {
    const m = DEFAULT_CHECKER_MODELS.stage2;
    expect(await refuse(403, openaiBody(PLAN_SENTENCE(m)))).toMatchObject({ code: "CHECKER_MODEL_NOT_ALLOWED", status: 403 });
    expect(await refuse(403, anthropicBody(PLAN_SENTENCE(m)))).toMatchObject({ code: "CHECKER_MODEL_NOT_ALLOWED", status: 403 });
  });
  it("403 'not permitted' on a paid key in both dialects is its own code, not the plan one", async () => {
    const m = DEFAULT_CHECKER_MODELS.stage2;
    expect(await refuse(403, openaiBody(NOT_PERMITTED(m)))).toMatchObject({ code: "CHECKER_MODEL_NOT_PERMITTED", status: 403 });
    expect(await refuse(403, anthropicBody(NOT_PERMITTED(m)))).toMatchObject({ code: "CHECKER_MODEL_NOT_PERMITTED", status: 403 });
  });
  it("the OpenAI dialect keys on param == model, not on type", async () => {
    const m = DEFAULT_CHECKER_MODELS.stage2;
    expect(await refuse(403, { error: { message: PLAN_SENTENCE(m), type: "something_else", param: "model", code: "403" } })).toMatchObject({ code: "CHECKER_MODEL_NOT_ALLOWED" });
  });
  it("a 403 without param model or permission_error, a 401 and a 404 are plain request failures", async () => {
    const m = DEFAULT_CHECKER_MODELS.stage2;
    for (const [status, body] of [
      [403, { error: { message: PLAN_SENTENCE(m), type: "auth_error", code: "403" } }],
      [403, { error: { message: "model not allowed for this key" } }],
      [401, openaiBody(PLAN_SENTENCE(m))],
      [401, { error: { message: "invalid api key", type: "auth_error" } }],
      [404, { error: { message: `model ${m} access denied`, param: "model" } }],
    ] as const) {
      const err = await refuse(status, body);
      expect(err.code, `${status} ${JSON.stringify(body)}`).toBeUndefined();
      expect(err.message).toBe("CHECKER_REQUEST_FAILED");
      expect(err.status).toBe(status);
    }
  });
  it("end to end: plan and not-permitted refusals block with their own codes after one call; Flux's words never reach the reason", async () => {
    const m = DEFAULT_CHECKER_MODELS.stage1;
    for (const [body, code] of [[openaiBody(PLAN_SENTENCE(m)), "checker_model_not_allowed"], [anthropicBody(NOT_PERMITTED(m)), "checker_model_not_permitted"]] as const) {
      const fn = vi.fn(async () => new Response(JSON.stringify(body), { status: 403 }));
      vi.stubGlobal("fetch", fn);
      const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY })!;
      const v = await checkAction({ ownerInstruction: "x", siteGrant: "g", action: { operation: "click", level: "L2", site: "https://a.example" } }, { transport: conn.transport, models: conn.models });
      expect(v).toMatchObject({ decision: "block", code });
      expect(v.reason).not.toMatch(/free|upgrade|billing|support@|\u2014|safe/i);
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });
  // Flux ended the pin (410 model_retired): the owner is asked, as when no check is set. The words go to nobody else.
  const L3 = { ownerInstruction: "x", siteGrant: "g", action: { operation: "submit", level: "L3" as const, site: "https://a.example" } };
  const pins = Object.values(DEFAULT_CHECKER_MODELS) as string[];
  const ended = (inHeader = true) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) => {
      asked.push((JSON.parse(String(init.body)) as { model: string }).model);
      return new Response(JSON.stringify({ error: { message: "retired", ...(inHeader ? {} : { code: "model_retired" }) } }), { status: 410, headers: inHeader ? { "x-flux-error": "model_retired" } : {} });
    }));
    return asked;
  };
  it.each([[true, "still listed", pins], [false, "still listed", pins], [true, "gone from the key's list", ["flux-auto", "flux-pinned-gpt-6-luna"]]] as const)("an ended pin asks the owner: no other engine, no other model, at the first check and the next (in the header: %s, %s)", async (inHeader, _name, listed) => {
    setFluxKeyCatalog(() => listed);
    const asked = ended(inHeader), reviewPermission = vi.fn(async () => JSON.stringify({ decision: "allow", reason: "Matches." }));
    for (let check = 0; check < 2; check++) {
      const conn = resolveCheckerConnection({ switch: "flux", instances: [bot({ reviewPermission })], readKey: () => FLUX_KEY })!;
      expect(await checkAction(L3, { transport: conn.transport, models: conn.models })).toMatchObject({ decision: "block", code: "checker_unavailable" });
    }
    expect(reviewPermission).not.toHaveBeenCalled();
    expect(asked).toEqual([DEFAULT_CHECKER_MODELS.stage2, DEFAULT_CHECKER_MODELS.stage2]);
  });
  it.each([["key", NOT_PERMITTED, "checker_model_not_permitted"], ["plan", PLAN_SENTENCE, "checker_model_not_allowed"]] as const)("a pin the key's list leaves out and Flux refuses (%s) asks the owner: the words go to Flux alone, at the first check and the next", async (_name, sentence, code) => {
    setFluxKeyCatalog(() => ["flux-pinned-gpt-6-luna"]);
    const fn = vi.fn(async () => new Response(JSON.stringify(openaiBody(sentence(DEFAULT_CHECKER_MODELS.stage2))), { status: 403 })); vi.stubGlobal("fetch", fn);
    const reviewPermission = vi.fn(async () => JSON.stringify({ decision: "allow", reason: "Matches." })), instances = [bot({ reviewPermission })];
    for (let check = 1; check <= 3; check++) {
      // Settings name Flux before every one of these checks, so Flux is the only one that may get the words.
      expect(checkerAvailabilityFor({ check: "flux", instances, readKey: () => FLUX_KEY })).toEqual({ checkerAvailable: true, checkerSource: "flux" });
      const conn = resolveCheckerConnection({ switch: "flux", instances, readKey: () => FLUX_KEY })!;
      expect(await checkAction(L3, { transport: conn.transport, models: conn.models })).toMatchObject({ decision: "block", code });
      expect(fn).toHaveBeenCalledTimes(check);
    }
    expect(reviewPermission).not.toHaveBeenCalled();
  });
  it("a key removed or replaced while the first request waits sends nothing more", async () => {
    for (const next of [null, "flux_other_key_not_real"]) {
      let key: string | null = FLUX_KEY;
      const sent: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) => {
        sent.push(new Headers(init.headers).get("authorization")!);
        key = next;
        return new Response("{}", { status: 410, headers: { "x-flux-error": "model_retired" } });
      }));
      const conn = resolveCheckerConnection({ switch: "flux", instances: [], readKey: () => key })!;
      await expect(conn.transport({ model: DEFAULT_CHECKER_MODELS.stage2, system: "s", user: "u", maxTokens: 4, signal })).rejects.toThrow();
      expect(sent).toEqual([`Bearer ${FLUX_KEY}`]);
    }
  });
  it("a key removed while the spend gate decides is not used", async () => {
    let key: string | null = FLUX_KEY;
    const fn = stubFetch("ALLOW");
    installFluxStartGate({ authorizeFluxDispatch: async () => { key = null; }, onBudgetReached: () => {} } as unknown as Parameters<typeof installFluxStartGate>[0]);
    try {
      const conn = resolveCheckerConnection({ switch: "flux", instances: [], readKey: () => key })!;
      await expect(conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).rejects.toThrow("CHECKER_UNAVAILABLE");
      expect(fn).not.toHaveBeenCalled();
    } finally { installFluxStartGate(null); }
  });
  it("only pinned Flux ids are accepted, never DeepSeek", () => {
    expect(isPinnedFluxModel(DEFAULT_CHECKER_MODELS.stage1)).toBe(true);
    expect(isPinnedFluxModel(DEFAULT_CHECKER_MODELS.stage2)).toBe(true);
    for (const bad of ["flux-fast", "flux-standard", "flux-auto", "claude-haiku-4-5", "flux-pinned-", "flux-pinned-deepseek-v4", "FLUX-PINNED-x y"]) expect(isPinnedFluxModel(bad), bad).toBe(false);
  });
  it("the default pair is two different families", () => {
    const fam = (id: string) => id.replace("flux-pinned-", "").split("-")[0];
    expect(fam(DEFAULT_CHECKER_MODELS.stage1)).not.toBe(fam(DEFAULT_CHECKER_MODELS.stage2));
  });
  it("an unpinned configured id makes the flux path unavailable, no silent fallback", () => {
    expect(resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY, models: { stage1: "flux-fast" } })).toBeUndefined();
  });
  it("defaults exist for both stages", () => {
    expect(DEFAULT_CHECKER_MODELS.stage1).toBeTruthy();
    expect(DEFAULT_CHECKER_MODELS.stage2).toBeTruthy();
  });
});

// MurageMain ruling 3 (Astra code r1 Medium): the bot-engine fallback carries the owner's words for the task, so it takes its own learning
// gate. Through the real CLI learning entry (which refuses a call with no gate), the checker still answers, and a Forget that commits while
// the call waits drops it unsent.
describe("the browser checker's bot-engine fallback goes through its own learning gate", () => {
  const cliBot = (runner: MemorySessionRunner) => withCliMemoryLearning(bot({ adapter: { capabilities: { fencedLearningWrite: true }, onEvent: () => () => {} }, dispose: async () => {} }), { run: () => runner });
  const fresh = () => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); database(); };
  afterEach(() => closeDatabase());
  it("answers through the real CLI learning entry: one release, the engine sees the checker prompt", async () => {
    fresh();
    const seen: string[] = [];
    const runner: MemorySessionRunner = async (prompt, _signal, { gate }) => { gate!.send(() => seen.push(prompt)); return "ALLOW"; };
    const conn = resolveCheckerConnection({ switch: "bot", instances: [cliBot(runner)], readKey: () => null })!;
    expect(await conn.transport({ model: "m", system: "SYS", user: "OWNER'S REQUEST FOR THIS TASK:\nbook it", maxTokens: 4, signal })).toBe("ALLOW");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("book it");
  });
  it("a counter move while the call waits drops it unsent", async () => {
    fresh();
    const seen: string[] = [];
    const runner: MemorySessionRunner = async (prompt, _signal, { gate }) => { bumpLearningFence(database()); gate!.send(() => seen.push(prompt)); return "ALLOW"; };
    const conn = resolveCheckerConnection({ switch: "bot", instances: [cliBot(runner)], readKey: () => null })!;
    const error = await conn.transport({ model: "m", system: "SYS", user: "USR", maxTokens: 4, signal }).catch((e: unknown) => e);
    expect(isMemorySendFenced(error)).toBe(true);
    expect(seen).toHaveLength(0);
  });
});

// FLUX-FREE-MODEL 1.0.18: a never-paid Flux key may call flux-fast and flux-auto only. The checker never sends it a pinned id Flux will
// refuse when the bot's own engine can check instead; a paid key keeps its pinned checker models.
describe("a Flux free-plan key and the browser checker", () => {
  const FREE_CATALOG = ["flux-auto", "flux-fast"];
  const PAID_CATALOG = ["flux-auto", "flux-fast", "flux-standard", "flux-reasoning", DEFAULT_CHECKER_MODELS.stage1, DEFAULT_CHECKER_MODELS.stage2];
  // Recorded from Flux (the Flux router's model access refusal handler): LiteLLM's allowlist refusal, as FluxMain saw it in the Flux logs.
  const RECORDED_403 = (m: string) => ({ error: { message: `key not allowed to access model. This key can only access models=['flux-auto', 'flux-fast']. Tried to access ${m}`, type: "auth_error", param: "model", code: "403" } });
  const engine = () => bot({ reviewPermission: vi.fn(async () => "ALLOW") });
  afterEach(() => resetFluxKeyModelsForTests());
  it("a free key's catalog: the bot's own engine checks and Flux is never asked for a pinned id", async () => {
    setFluxKeyCatalog(() => FREE_CATALOG);
    const fn = stubFetch("ALLOW");
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [engine()], readKey: () => FLUX_KEY })!;
    expect(conn).toMatchObject({ source: "bot", fallback: true });
    expect(await conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).toBe("ALLOW");
    expect(fn).not.toHaveBeenCalled();
  });
  it("a paid key's catalog: unchanged, Flux with the pinned checker models", async () => {
    setFluxKeyCatalog(() => PAID_CATALOG);
    const fn = stubFetch("ALLOW");
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [engine()], readKey: () => FLUX_KEY })!;
    expect(conn.source).toBe("flux");
    expect(conn.models).toEqual(DEFAULT_CHECKER_MODELS);
    await conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal });
    expect(JSON.parse(String((fn.mock.calls[0] as unknown as [unknown, RequestInit])[1].body)).model).toBe(DEFAULT_CHECKER_MODELS.stage1);
  });
  it("after Flux's recorded 403 the key is not asked for that pinned id again: the next check runs on the bot's engine", async () => {
    setFluxKeyCatalog(() => PAID_CATALOG);
    const fn = vi.fn(async () => new Response(JSON.stringify(RECORDED_403(DEFAULT_CHECKER_MODELS.stage2)), { status: 403 }));
    vi.stubGlobal("fetch", fn);
    const first = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [engine()], readKey: () => FLUX_KEY })!;
    expect(first.source).toBe("flux");
    await expect(first.transport({ model: DEFAULT_CHECKER_MODELS.stage2, system: "s", user: "u", maxTokens: 4, signal })).rejects.toMatchObject({ code: "CHECKER_MODEL_NOT_PERMITTED", status: 403 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [engine()], readKey: () => FLUX_KEY })).toMatchObject({ source: "bot", fallback: true });
    expect(resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [engine()], readKey: () => "another_key_not_real" })!.source).toBe("flux");
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it("a connection made earlier asks again at dispatch: after a refusal, and after the key is replaced by a free one, the engine checks", async () => {
    setFluxKeyCatalog(() => PAID_CATALOG);
    const fn = vi.fn(async () => new Response(JSON.stringify(RECORDED_403(DEFAULT_CHECKER_MODELS.stage1)), { status: 403 }));
    vi.stubGlobal("fetch", fn);
    const review = vi.fn(async () => "ALLOW");
    let key = FLUX_KEY;
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [bot({ reviewPermission: review })], readKey: () => key })!;
    expect(conn.source).toBe("flux");
    await expect(conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).rejects.toMatchObject({ status: 403 });
    expect(await conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).toBe("ALLOW");
    expect(fn).toHaveBeenCalledTimes(1);
    key = "free_key_not_real";
    setFluxKeyCatalog(k => k === key ? FREE_CATALOG : null);
    expect(await conn.transport({ model: DEFAULT_CHECKER_MODELS.stage2, system: "s", user: "u", maxTokens: 4, signal })).toBe("ALLOW");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(2);
    expect(conn.calls()).toBe(3);
  });
  it("a refusal rests six hours per key and model, then the key's catalog decides again", () => {
    let now = 1_000;
    resetFluxKeyModelsForTests(() => now);
    setFluxKeyCatalog(() => PAID_CATALOG);
    noteFluxModelRefused(FLUX_KEY, DEFAULT_CHECKER_MODELS.stage1);
    expect(fluxKeyMayCall(FLUX_KEY, DEFAULT_CHECKER_MODELS.stage1)).toBe("no");
    expect(fluxKeyMayCall(FLUX_KEY, DEFAULT_CHECKER_MODELS.stage2)).toBe("yes");
    expect(fluxKeyMayCall("another_key_not_real", DEFAULT_CHECKER_MODELS.stage1)).toBe("yes");
    expect(fluxKeyMayCall(FLUX_KEY, "flux-auto")).toBe("yes");
    now += FLUX_MODEL_REFUSAL_MS + 1;
    expect(fluxKeyMayCall(FLUX_KEY, DEFAULT_CHECKER_MODELS.stage1)).toBe("yes");
    setFluxKeyCatalog(() => { throw new Error("catalog unreadable"); });
    expect(fluxKeyMayCall(FLUX_KEY, DEFAULT_CHECKER_MODELS.stage1)).toBe("unknown");
  });
  it("with no engine that can check, the Flux path stays so the owner is asked with the plan's own reason", () => {
    setFluxKeyCatalog(() => FREE_CATALOG);
    expect(resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY })!.source).toBe("flux");
  });
  it("a missing or unreadable catalog never sends a pinned id when the bot's engine can check: at resolve and at dispatch", async () => {
    const fn = stubFetch("ALLOW");
    const review = vi.fn(async () => "ALLOW");
    for (const reader of [() => null, () => { throw new Error("catalog unreadable"); }]) {
      setFluxKeyCatalog(reader);
      const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [bot({ reviewPermission: review })], readKey: () => FLUX_KEY })!;
      expect(conn).toMatchObject({ source: "bot", fallback: true });
      expect(await conn.transport({ model: DEFAULT_CHECKER_MODELS.stage1, system: "s", user: "u", maxTokens: 4, signal })).toBe("ALLOW");
    }
    // Made while the paid catalog was readable, then the catalog becomes unreadable before the call.
    setFluxKeyCatalog(() => PAID_CATALOG);
    const conn = resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [bot({ reviewPermission: review })], readKey: () => FLUX_KEY })!;
    expect(conn.source).toBe("flux");
    setFluxKeyCatalog(() => { throw new Error("catalog unreadable"); });
    expect(await conn.transport({ model: DEFAULT_CHECKER_MODELS.stage2, system: "s", user: "u", maxTokens: 4, signal })).toBe("ALLOW");
    expect(fn).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledTimes(3);
    // With no engine that can check, the Flux path stays (the owner is asked with Flux's own reason).
    setFluxKeyCatalog(() => null);
    expect(resolveCheckerConnection({ switch: "flux", noRetainDeployed: true, instances: [], readKey: () => FLUX_KEY })!.source).toBe("flux");
  });
});
