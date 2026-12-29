// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 model sweep (MAIN r191): the picker offers Claude Opus 5.6, Sonnet 5.6 and
// Codex GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.2 Astra. Each one must reach the picker
// priced, sighted and named from the bundled models.dev snapshot (their five rows
// merged from models.dev on 2026-12-23), not as "Price unavailable", an unknown
// image fact or "Custom model".
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { STATIC_CLAUDE_MODELS } from "../../server/drivers/claude.ts";
import { droidSupport } from "../../server/drivers/acp/droid.ts";
import { STATIC_ANTIGRAVITY_MODELS } from "../../server/drivers/antigravity.ts";
import { STATIC_CODEX_MODELS } from "../../server/drivers/codex-catalog.ts";
import { MinimaxDriver } from "../../server/drivers/minimax.ts";
import { knownModelVision } from "../../server/model-vision.ts";
import { CUSTOM_MODEL_LABEL, catalogModelLabel, setKnownModelIds } from "../../shared/catalog-model-label.ts";
import known from "../../shared/known-models.json" with { type: "json" };
import shippedModels from "../../shared/shipped-models.json" with { type: "json" };
import { preloadModelMetadata } from "./model-metadata.ts";
import { type PickerEngine, pickerModels } from "./provider-model-picker.ts";
import { isPriceUnknown } from "./provider-model-picker-dialog.ts";

beforeAll(() => preloadModelMetadata());

function engine(driverKind: string, catalog: PickerEngine["models"]): PickerEngine {
  return {
    instanceId: driverKind,
    driverKind,
    displayName: driverKind,
    snapshot: { state: "available", authenticated: true },
    models: catalog,
  };
}

// Rates from platform.claude.com/docs/en/about-claude/models/overview and
// developers.openai.com/api/docs/models, as models.dev lists them (2026-12-23).
const NEW_MODELS = [
  { driver: "claudeAgent", catalog: STATIC_CLAUDE_MODELS, id: "claude-opus-5-6", named: "Claude Opus 5.6", input: 4, output: 20 },
  { driver: "claudeAgent", catalog: STATIC_CLAUDE_MODELS, id: "claude-sonnet-5-6", named: "Claude Sonnet 5.6", input: 2, output: 10 },
  { driver: "codex", catalog: STATIC_CODEX_MODELS, id: "gpt-6.3-astra", named: "GPT 6.3 Astra", input: 8, output: 40 },
  { driver: "codex", catalog: STATIC_CODEX_MODELS, id: "gpt-6.2-sol", named: "GPT 6.2 Sol", input: 2, output: 10 },
  { driver: "codex", catalog: STATIC_CODEX_MODELS, id: "gpt-6.2-astra", named: "GPT 6.2 Astra", input: 8, output: 40 },
] as const;

// Droid takes the same vendor ids (built-in catalog of the droid 1.40.0 CLI, read
// 2026-12-23) and Murage lists Droid models statically, so the five must be offered there too.
const DROID_NEW_MODELS = NEW_MODELS.map((model) => ({ ...model, driver: "droidAgent", catalog: droidSupport.models }));

describe("1.0.26 model sweep: the new engine models arrive priced, sighted and named", () => {
  it.each([...NEW_MODELS, ...DROID_NEW_MODELS])("$driver $id is priced and sees images in the picker", ({ driver, catalog, id, input, output }) => {
    const row = pickerModels(engine(driver, catalog), []).find((candidate) => candidate.selection.model === id);
    expect(row, id).toBeDefined();
    expect(isPriceUnknown(row!), id).toBe(false);
    expect(row!.pricing, id).toMatchObject({ inputPerMillion: input, outputPerMillion: output, source: "https://models.dev/api.json" });
    expect(row!.capabilities?.vision, id).toBe(true);
  });

  it.each(NEW_MODELS)("$id is a sighted model for the turn's image fact", ({ id }) => {
    expect(knownModelVision(id)).toBe(true);
  });

  it.each(NEW_MODELS)("$id bought through a Connection is named, not Custom model", ({ id, named }) => {
    setKnownModelIds(known.ids, shippedModels);
    const vendor = id.startsWith("claude-") ? "anthropic" : "openai";
    const shown = catalogModelLabel(`${vendor}/${id}`);
    expect(shown).not.toBe(CUSTOM_MODEL_LABEL);
    expect(shown).toBe(named);
  });
});

// Slugs `agy models` lists at antigravity.google/docs/cli/headless (2026-12-23). The fallback
// catalog is what the picker offers when the running agy does not answer its own list.
const ANTIGRAVITY_NEW_MODELS = [
  { id: "gemini-4-neon-xhigh", named: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-high", named: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-medium", named: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", named: "Gemini 4 Neon (Low)" },
  { id: "gemini-helium-xhigh", named: "Gemini Helium (XHigh)" },
  { id: "gemini-helium-high", named: "Gemini Helium (High)" },
  { id: "gemini-helium-medium", named: "Gemini Helium (Medium)" },
  { id: "gemini-helium-low", named: "Gemini Helium (Low)" },
  { id: "gemini-pro-orchestrator-neon", named: "Orchestrator (Neon)" },
] as const;

describe("1.0.26 model sweep: Antigravity's fallback list offers the new Gemini models", () => {
  it.each(ANTIGRAVITY_NEW_MODELS)("$id is offered and named", ({ id, named }) => {
    const row = pickerModels(engine("antigravityAgent", STATIC_ANTIGRAVITY_MODELS), []).find((candidate) => candidate.selection.model === id);
    expect(row, id).toBeDefined();
    setKnownModelIds(known.ids, shippedModels);
    expect(catalogModelLabel(id, "antigravityAgent")).toBe(named);
  });
});

// MiniMax is metered: an M4 offered without its rate would bill the owner at a price the
// picker cannot show. Ids, 1M context and rates from platform.minimax.io (text-openai-api and
// pay-as-you-go pricing, 2026-12-23), the same numbers models.dev lists. The default stays M3.
const MINIMAX_NEW_MODELS = [
  { id: "MiniMax-M4", named: "MiniMax M4", input: 0.8, output: 3.1 },
  { id: "MiniMax-M4-Highspeed", named: "MiniMax M4 Highspeed", input: 1.6, output: 6.2 },
] as const;

describe("1.0.26 model sweep: MiniMax offers M4 and M4 Highspeed with their rates", () => {
  it.each(MINIMAX_NEW_MODELS)("$id is offered, priced, sighted and named", ({ id, named, input, output }) => {
    const row = pickerModels(engine("minimax", MinimaxDriver.models), []).find((candidate) => candidate.selection.model === id);
    expect(row, id).toBeDefined();
    expect(isPriceUnknown(row!), id).toBe(false);
    expect(row!.pricing, id).toMatchObject({ inputPerMillion: input, outputPerMillion: output, source: "https://models.dev/api.json" });
    expect(row!.capabilities?.vision, id).toBe(true);
    expect(knownModelVision(id), id).toBe(true);
    setKnownModelIds(known.ids, shippedModels);
    expect(catalogModelLabel(id, "minimax")).toBe(named);
  });

  it("the default stays MiniMax M3", () => {
    expect(MinimaxDriver.models.default).toBe("MiniMax-M3");
  });
});

// MiniMax bills M4 and M4 Highspeed at its US partner rates on api-us.minimax.io ($1.20/$4.65 and
// $2.40/$9.30), while the picker prices a row by model id at the global rate. Until a row can carry
// the rate of its endpoint, an instance whose effective address is the US one does not offer the
// pair (MAIN hb r693, r203(4)). Every way an owner sets that address is witnessed through the picker
// the registry publishes (runtime models), and the global address keeps the pair at its global rate.
describe("1.0.26 model sweep: MiniMax on the US address does not offer the M4 pair", () => {
  const US_URL = "https://api-us.minimax.io/v1";
  const M4_IDS = MINIMAX_NEW_MODELS.map((model) => model.id);
  const saved = { home: process.env.HOME, userProfile: process.env.USERPROFILE, url: process.env.MINIMAX_BASE_URL };
  let home = "";

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "murage-minimax-sweep-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.MINIMAX_BASE_URL;
  });

  afterEach(() => {
    for (const [name, value] of [["HOME", saved.home], ["USERPROFILE", saved.userProfile], ["MINIMAX_BASE_URL", saved.url]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  async function publishedRows(config: unknown): Promise<{ rows: ReturnType<typeof pickerModels>; defaultModel: string }> {
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-sweep",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.decodeConfig(config),
      environment: { MINIMAX_API_KEY: "fixture-key" },
    });
    try {
      return { rows: pickerModels(engine("minimax", instance.models), []), defaultModel: instance.models.default };
    } finally {
      await instance.dispose();
    }
  }

  function writeMmxConfig(config: Record<string, string>): void {
    mkdirSync(join(home, ".mmx"));
    writeFileSync(join(home, ".mmx", "config.json"), JSON.stringify(config));
  }

  it.each([
    { how: "the instance address", setup: () => ({ url: US_URL }) },
    { how: "the instance address without /v1 and in capitals", setup: () => ({ url: "HTTPS://API-US.MINIMAX.IO/" }) },
    { how: "MINIMAX_BASE_URL", setup: () => { process.env.MINIMAX_BASE_URL = "https://api-us.minimax.io"; return {}; } },
    { how: "the mmx-cli base_url", setup: () => { writeMmxConfig({ base_url: "https://api-us.minimax.io" }); return {}; } },
  ])("set through $how: no M4 row, M3 stays the default", async ({ setup }) => {
    const { rows, defaultModel } = await publishedRows(setup());
    const offered = rows.map((row) => row.selection.model);
    for (const id of M4_IDS) expect(offered, id).not.toContain(id);
    expect(offered).toEqual(["MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.7-highspeed"]);
    expect(defaultModel).toBe("MiniMax-M3");
  });

  it.each([
    { how: "the shipped default address", setup: () => ({}) },
    { how: "the mmx-cli cn region", setup: () => { writeMmxConfig({ region: "cn" }); return {}; } },
  ])("on $how the pair stays offered at its rate and M3 stays the default", async ({ setup }) => {
    const { rows, defaultModel } = await publishedRows(setup());
    for (const { id, input, output } of MINIMAX_NEW_MODELS) {
      const row = rows.find((candidate) => candidate.selection.model === id);
      expect(row, id).toBeDefined();
      expect(row!.pricing, id).toMatchObject({ inputPerMillion: input, outputPerMillion: output });
    }
    expect(defaultModel).toBe("MiniMax-M3");
  });
});
