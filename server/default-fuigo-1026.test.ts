// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-defaultfuigob (MAIN-RULING r169(3), 2026-12-22): a fresh first run started Ember on a signed-in Claude, not Fuigo with
// FluxRouter. New installs and new bots default to Fuigo + FluxRouter whenever Fuigo has a FluxRouter model; Claude and the rest
// stay one tap away (any owner pick). A Fuigo with no Flux key, answering only through local or discovered models (an Ollama Cloud
// row, say), never outranks a verified subscription (Astra a76b89ad23 BLOCK). An existing bot's engine is never changed on upgrade.
// Real Store, real birthCandidate over a scan reading, real Fuigo static catalogue with a fixture Flux key, isolated DATA_DIR.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushCoalesced } from "./atomic.ts";
import { birthCandidate, ENGINE_DEFAULT_PAID_ONLY } from "./birth-reading.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelCatalog, ModelSelection } from "./contracts.ts";
import { closeDatabase, database } from "./database.ts";
import { fuigoBirthModel } from "./default-engine.ts";
import { STATIC_FUIGO_MODELS } from "./drivers/acp/fuigo.ts";
import { decideEngineMove } from "./engine-repick.ts";
import type { ScanReading } from "./harness/registry.ts";
import { Store } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const FLUX_KEY = "sk-flux-defaultfuigofixture00000000000000"; // secret-scan: fixture
const CLAUDE_MODELS: ModelCatalog = { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet" }, { id: "opus", label: "Opus" }] };
// The machine Sean tested on: Claude Code signed in on a subscription, Fuigo shipped with a Flux key.
const SIGNED_IN_CLAUDE: ScanReading = { seq: 1, epoch: 1, rows: [
  { instanceId: "fuigo", driverKind: "fuigoAgent", enabled: true },
  { instanceId: "claude", driverKind: "claudeAgent", enabled: true, authenticated: true, billing: "subscription" },
] };
// A model a local server offered Fuigo (mergeLocalInject appends such rows after the Flux tiers); not a FluxRouter model.
const LOCAL_ROW = { id: "murage-local-fixturehost-0a1b2c3d", label: "gpt-oss-120b-cloud · Fixture host" };
const WITH_LOCAL: ModelCatalog = { ...STATIC_FUIGO_MODELS, options: [...STATIC_FUIGO_MODELS.options, LOCAL_ROW] };
const live: Record<string, { driverKind: string; enabled: boolean; models: ModelCatalog }> = {
  fuigo: { driverKind: "fuigoAgent", enabled: true, models: STATIC_FUIGO_MODELS },
  claude: { driverKind: "claudeAgent", enabled: true, models: CLAUDE_MODELS },
};

let savedKey: string | undefined;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); database();
  savedKey = process.env.FLUX_API_KEY; process.env.FLUX_API_KEY = FLUX_KEY;
});
afterEach(() => {
  flushCoalesced();
  if (savedKey === undefined) delete process.env.FLUX_API_KEY; else process.env.FLUX_API_KEY = savedKey;
});

/** The desktop Store exactly as index.ts wires it (fuigo, copyChief, eligible, firstBot, signedIn: birthCandidate). */
function desktop(firstBot: ModelSelection = { instanceId: "claude", model: "sonnet" }, fuigoModels: ModelCatalog = STATIC_FUIGO_MODELS) {
  const liveForBirth = (id: string) => live[id] ?? null;
  return new Store({
    fuigo: () => [{ instanceId: "fuigo", ...live.fuigo!, models: fuigoModels }],
    copyChief: true,
    eligible: id => liveForBirth(id) !== null,
    firstBot: () => firstBot,
    signedIn: source => birthCandidate({ reading: SIGNED_IN_CLAUDE, paidOnly: ENGINE_DEFAULT_PAID_ONLY, live: liveForBirth, source }),
  });
}
const fluxBirth = () => ({ instanceId: "fuigo", model: fuigoBirthModel({ driverKind: "fuigoAgent", enabled: true, models: STATIC_FUIGO_MODELS }) });

describe("q1026-defaultfuigob: new installs and new bots default to Fuigo + FluxRouter", () => {
  it("D1 fresh first run: Ember is born on Fuigo with a Flux model, not the signed-in Claude", () => {
    expect(fluxBirth().model).toMatch(/^flux-/);
    const store = desktop();
    store.seedIfEmpty();
    expect(store.bots).toHaveLength(1);
    expect(store.bots[0]!.modelSelection).toEqual(fluxBirth());
    expect(store.bots[0]!.engineAutoPicked).toBe(true);
  });

  it("D2 a new bot beside a Chief on Claude is born on Fuigo, and the Chief keeps Claude", () => {
    const store = desktop();
    const chief = store.createBot({ name: "Chief", modelSelection: { instanceId: "claude", model: "opus" } }, { seedMessages: false });
    store.setChiefOfStaff(chief.id, undefined, "workspace");
    const born = store.createBot({}, { seedMessages: false });
    expect(born.modelSelection).toEqual(fluxBirth());
    expect(store.bot(chief.id)!.modelSelection).toEqual({ instanceId: "claude", model: "opus" });
  });

  it("D3 Fuigo cannot answer (no Flux key, no login): the signed-in Claude stays the fallback", () => {
    delete process.env.FLUX_API_KEY;
    const store = desktop();
    store.seedIfEmpty();
    expect(store.bots[0]!.modelSelection).toEqual({ instanceId: "claude", model: "sonnet" });
  });

  it("D6 no Flux key, Fuigo answers only through a local model: the signed-in Claude still leads (no unselected third party)", () => {
    delete process.env.FLUX_API_KEY;
    expect(fuigoBirthModel({ driverKind: "fuigoAgent", enabled: true, models: WITH_LOCAL })).toBe(LOCAL_ROW.id);
    const store = desktop(undefined, WITH_LOCAL);
    store.seedIfEmpty();
    expect(store.bots[0]!.modelSelection).toEqual({ instanceId: "claude", model: "sonnet" });
    expect(store.createBot({}, { seedMessages: false }).modelSelection).toEqual({ instanceId: "claude", model: "sonnet" });
  });

  it("D7 Flux key and local rows together: Fuigo leads on its FluxRouter model, never the local row", () => {
    const store = desktop(undefined, WITH_LOCAL);
    store.seedIfEmpty();
    expect(store.bots[0]!.modelSelection).toEqual(fluxBirth());
    expect(store.bots[0]!.modelSelection.model).not.toBe(LOCAL_ROW.id);
  });

  it("D4 an owner pick of Claude is kept (one tap away)", () => {
    const store = desktop();
    expect(store.createBot({ modelSelection: { instanceId: "claude", model: "opus" } }, { seedMessages: false }).modelSelection)
      .toEqual({ instanceId: "claude", model: "opus" });
  });

  it("D5 upgrade: an existing Ember on Claude is never moved (reload, seed and the repick pass leave it)", () => {
    const before = desktop();
    const ember = before.createBot({ name: "Ember", modelSelection: { instanceId: "claude", model: "sonnet" } }, { seedMessages: false, engineAutoPicked: true });
    flushCoalesced();
    const after = desktop();
    after.seedIfEmpty();
    expect(after.bots).toHaveLength(1);
    expect(after.bot(ember.id)!.modelSelection).toEqual({ instanceId: "claude", model: "sonnet" });
    const described = [
      { instanceId: "fuigo", driverKind: "fuigoAgent", snapshot: { state: "available" }, models: STATIC_FUIGO_MODELS },
      { instanceId: "claude", driverKind: "claudeAgent", snapshot: { state: "available", authenticated: true }, models: CLAUDE_MODELS },
    ];
    expect(decideEngineMove(after.bot(ember.id)!, described)).toBeNull();
  });

  it("D8 a Chief on a second, local-only Fuigo: a new bot is born on the FluxRouter Fuigo, never the Chief's local row", () => {
    const localOnly: ModelCatalog = { default: LOCAL_ROW.id, options: [LOCAL_ROW] };
    const liveForBirth = (id: string) => (id === "fuigo-local" ? { driverKind: "fuigoAgent", enabled: true, models: localOnly } : live[id] ?? null);
    const store = new Store({
      fuigo: () => [{ instanceId: "fuigo", ...live.fuigo! }, { instanceId: "fuigo-local", driverKind: "fuigoAgent", enabled: true, models: localOnly }],
      copyChief: true,
      eligible: id => liveForBirth(id) !== null,
      firstBot: () => ({ instanceId: "claude", model: "sonnet" }),
      signedIn: source => birthCandidate({ reading: SIGNED_IN_CLAUDE, paidOnly: ENGINE_DEFAULT_PAID_ONLY, live: liveForBirth, source }),
    });
    const chief = store.createBot({ name: "Chief", modelSelection: { instanceId: "fuigo-local", model: LOCAL_ROW.id } }, { seedMessages: false });
    store.setChiefOfStaff(chief.id, undefined, "workspace");
    expect(store.createBot({}, { seedMessages: false }).modelSelection).toEqual(fluxBirth());
  });
});

it.each(["untested", "new pass", "new failure"])("Use Fuigo instead rechecks the local model before changing the chat – %s", async state => {
  const { launchVerificationServer } = await import("../scripts/control-murage.ts");
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import("node:fs"), path = await import("node:path");
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    const { makeAskDriver } = await import(${JSON.stringify(new URL("./testing/fake-ask-driver.ts", import.meta.url).href)});
    const base = makeAskDriver("fuigoAgent");
    const id = "llamacpp::qwen4";
    const models = { default: id, options: [{ id, label: "Small", custom: true, localServer: "llama.cpp", localTools: ${JSON.stringify(state === "new failure" ? "pass" : undefined)} }] };
    const original = globalThis.fetch;
    let passing = true;
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:8080/")) return original(url, init);
      if (String(url).endsWith("/responses")) passing = false;
      if (!passing || !String(url).endsWith("/chat/completions")) return new Response(null, { status: 404 });
      const call = { id: "c1", type: "function", function: { name: "get_weather", arguments: JSON.stringify({ city: "Paris" }) } };
      return Response.json({ choices: [{ message: { role: "assistant", tool_calls: [call] } }] });
    };
    BUILT_IN_DRIVERS[BUILT_IN_DRIVERS.findIndex(row => row.driverKind === "fuigoAgent")] = {
      ...base, models, async create(input) { return { ...await base.create(input), models }; },
    };
    const file = path.join(process.env.MURAGE_DATA_DIR, "config.json");
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const instance of Object.values(config.instances)) if (instance.driver === "fuigoAgent") instance.enabled = false;
    config.instances.fuigo = { driver: "fuigoAgent", enabled: true };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  try {
    const { url } = fixture.info;
    const { secret } = await fetch(url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const post = (path: string, body: unknown) => fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
    const made = await post("/api/bots", { name: "Scout", modelSelection: { instanceId: "verification", model: "fixture" } });
    expect(made.status).toBe(201);
    const { bot } = await made.json() as { bot: { id: string; threadId: string; engineRev?: number } };
    if (state === "new failure") {
      // The port was previously tested under its other built-in name.
      const prior = await post("/api/local-models/servers/omlx/test", { model: "qwen4" });
      expect(await prior.json()).toMatchObject({ test: { outcome: "tools-partial" } });
    }
    if (state !== "untested") {
      const probe = await post("/api/local-models/servers/llamacpp/test", { model: "qwen4" });
      expect(probe.status).toBe(200);
      expect(await probe.json()).toMatchObject({ test: { outcome: state === "new pass" ? "tools-partial" : "server-rejects-tools" } });
    }
    const { instances } = await fetch(url + "/api/instances", { headers }).then(r => r.json()) as { instances: { instanceId: string; models: ModelCatalog }[] };
    const row = instances.find(instance => instance.instanceId === "fuigo")!.models.options.find(option => option.id === "llamacpp::qwen4")!;
    expect.soft(row.localTools).toBe(state === "new pass" ? "partial" : state === "new failure" ? "failed" : undefined);
    const move = await post("/api/bots/" + bot.id + "/use-fuigo", { threadId: bot.threadId, engineRev: bot.engineRev ?? 0 });
    if (state === "new pass") {
      expect(move.status).toBe(200);
      expect(await move.json()).toMatchObject({ bot: { modelSelection: { instanceId: "fuigo", model: "llamacpp::qwen4" } } });
    } else {
      expect(move.status).toBe(409);
      expect(await move.json()).toMatchObject({ code: "fuigo_unavailable" });
    }
  } finally { await fixture.close(); }
}, 60_000);
