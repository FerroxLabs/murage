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
