// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-retiredmodels: Anthropic retired claude-sonnet-4-5(-20250929) on 2026-11-30 and claude-opus-4-1-20250805 on 2026-08-05 (plus the
// older ids in shared/retired-anthropic-models.ts). No engine's model list offers one, and a bot saved on one moves to the replacement when
// bots.json loads, so its next turn runs instead of failing. One witness per site (SITES.md in the lane dir).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mutateProviderBank, parseProviderBank } from "../electron/provider-connections.mjs";
import { retiredAnthropicReplacement } from "../shared/retired-anthropic-models.ts";
import { flushCoalesced } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { ProviderConnectionsService } from "./provider-connections.ts";
import { closeDatabase, database } from "./database.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { staleModelNotice, staleModelReplacement } from "./stale-engine-model.ts";
import { Store } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("the retired-id table (Anthropic model deprecations list, 2026-12-01)", () => {
  it.each([
    ["claude-sonnet-4-5-20250929", "claude-sonnet-5-5"],
    ["claude-sonnet-4-5", "claude-sonnet-5-5"],
    ["claude-opus-4-1-20250805", "claude-opus-5-5"],
    ["claude-opus-4-1-20250805-thinking", "claude-opus-5-5"],
    ["claude-opus-4-1", "claude-opus-5-5"],
    ["claude-sonnet-4-20250514", "claude-sonnet-5-5"],
    ["claude-opus-4-0", "claude-opus-5-5"],
    ["claude-3-7-sonnet-latest", "claude-sonnet-5-5"],
    ["claude-3-5-haiku-20241022", "claude-haiku-5-5"], ["claude-2.1", "claude-sonnet-5-5"], ["claude-2.0", "claude-sonnet-5-5"], ["claude-instant-1.2", "claude-haiku-5-5"],
    ["anthropic/claude-sonnet-4.5", "anthropic/claude-sonnet-5.5"],
    ["anthropic/claude-opus-4-1", "anthropic/claude-opus-5-5"],
  ])("%s -> %s", (saved, next) => { expect(retiredAnthropicReplacement(saved)).toBe(next); });

  it.each([
    "claude-sonnet-4-6", "claude-opus-4-5-20251101", "claude-opus-4-8", "claude-haiku-4-5-20251001", "claude-sonnet-5", "claude-sonnet-5-5",
    // Bedrock and Vertex keep their own schedules; custom and host-prefixed ids are the person's own providers
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0", "anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5@20250929",
    "custom:claude-sonnet-4-5", "openrouter::anthropic/claude-sonnet-4", "flux-pinned-claude-haiku-5-5", "gpt-5.5", "sonnet", "claude-sonnet-4.5", "claude-opus-4.1",
  ])("%s is still served (or not Anthropic's own id)", (id) => { expect(retiredAnthropicReplacement(id)).toBeNull(); });
});

describe("S1 every built-in engine's own model list (Droid offered claude-sonnet-4-5-20250929)", () => {
  const rows = BUILT_IN_DRIVERS.map((driver) => [driver.driverKind, driver] as const);
  it.each(rows)("%s offers no retired model and defaults to none", (_kind, driver) => {
    const models = (driver as { models?: { default: string; options: ReadonlyArray<{ id: string }> } }).models;
    if (!models) return;
    const retired = models.options.map((option) => option.id).filter((id) => retiredAnthropicReplacement(id) !== null);
    expect(retired).toEqual([]);
    expect(retiredAnthropicReplacement(models.default)).toBeNull();
  });
  it("the Droid list now offers the replacement", () => {
    const droid = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === "droidAgent") as unknown as { models: { options: Array<{ id: string }> } };
    expect(droid.models.options.map((option) => option.id)).toContain("claude-sonnet-5-5");
  });
});

describe("S2 registry.describe(), the one road every catalog takes to the picker (live discovery included)", () => {
  it("drops a retired row a live list brings and moves a retired default to its replacement", async () => {
    const fake = makeFakeDriver({ kind: "droidAgent" });
    Object.assign(fake.driver, {
      models: {
        default: "claude-sonnet-4-5-20250929",
        options: [{ id: "claude-sonnet-4-5-20250929", label: "Claude Sonnet 4.5" }, { id: "claude-opus-4-1-20250805", label: "Claude Opus 4.1" }, { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }, { id: "gpt-5.5", label: "GPT-5.5" }],
      },
    });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ d: { driver: "droidAgent" } });
    try {
      const [described] = await registry.describe();
      expect(described!.models.options.map((option) => option.id).sort()).toEqual(["claude-sonnet-5-5", "gpt-5.5"]);
      expect(described!.models.default).toBe("claude-sonnet-5-5");
    } finally {
      await registry.disposeAll();
    }
  });
});

describe("S3 a bot saved on a retired model moves to its replacement when bots.json loads", () => {
  beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); database(); });
  afterEach(() => { flushCoalesced(); });

  it("the bot, its chat's own pick and its limit backup, on load and on disk; the account and effort stay", () => {
    const seed = new Store(() => ({ instanceId: "droid", model: "claude-opus-5" }));
    const bot = seed.createBot({ name: "Saved" });
    flushCoalesced();
    const file = join(DATA_DIR, "bots.json");
    const records = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, any>>;
    const record = records.find((row) => row.id === bot.id)!;
    record.modelSelection = { instanceId: "droid", model: "claude-sonnet-4-5-20250929", connectionId: "conn-fixture", effort: "high" };
    record.tasks = [{ ...(record.tasks?.[0] ?? {}), threadId: record.tasks?.[0]?.threadId ?? "thread-fixture", modelSelection: { instanceId: "claude", model: "claude-opus-4-1-20250805" } }];
    record.limitBackup = { selection: { instanceId: "claude", model: "anthropic/claude-sonnet-4.5" }, routines: false, at: 1 };
    writeFileSync(file, JSON.stringify(records));
    closeDatabase(); database();

    const loaded = new Store(() => ({ instanceId: "droid", model: "claude-opus-5" })).bot(bot.id)!;
    expect.soft(loaded.modelSelection).toEqual({ instanceId: "droid", model: "claude-sonnet-5-5", connectionId: "conn-fixture", effort: "high" });
    expect.soft(loaded.tasks![0]!.modelSelection).toEqual({ instanceId: "claude", model: "claude-opus-5-5" });
    expect.soft(loaded.limitBackup!.selection.model).toBe("anthropic/claude-sonnet-5.5");
    flushCoalesced();
    const onDisk = (JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, any>>).find((row) => row.id === bot.id)!;
    expect.soft(onDisk.modelSelection.model).toBe("claude-sonnet-5-5");
    expect.soft(onDisk.tasks[0].modelSelection.model).toBe("claude-opus-5-5");
  });

  it("the move alone is saved: a record whose only change is a retired model is written back to bots.json", () => {
    const seed = new Store(() => ({ instanceId: "droid", model: "claude-opus-5" }));
    const bot = seed.createBot({ name: "Only" });
    flushCoalesced();
    // one load first, so every other load-time normalization has already been written
    closeDatabase(); database(); new Store(() => ({ instanceId: "droid", model: "x" })); flushCoalesced();
    const file = join(DATA_DIR, "bots.json");
    const records = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, any>>;
    records.find((row) => row.id === bot.id)!.modelSelection = { instanceId: "droid", model: "claude-sonnet-4-5-20250929" };
    writeFileSync(file, JSON.stringify(records));
    closeDatabase(); database();
    new Store(() => ({ instanceId: "droid", model: "x" }));
    flushCoalesced();
    const onDisk = (JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, any>>).find((row) => row.id === bot.id)!;
    expect(onDisk.modelSelection.model).toBe("claude-sonnet-5-5");
  });

  it("a bot on a model still served is left as it is", () => {
    const seed = new Store(() => ({ instanceId: "droid", model: "claude-sonnet-4-6" }));
    const bot = seed.createBot({ name: "Current" });
    flushCoalesced();
    closeDatabase(); database();
    expect(new Store(() => ({ instanceId: "droid", model: "x" })).bot(bot.id)!.modelSelection.model).toBe("claude-sonnet-4-6");
  });
});

describe("S4 the turn guard: a retired id that reaches a turn (any engine) is swapped and said, never sent", () => {
  const catalog = { default: "claude-opus-5", options: [{ id: "claude-opus-5" }] };
  it.each(["claudeAgent", "droidAgent", "codex", "opencode", "customAcp"])("%s", (kind) => {
    expect(staleModelReplacement(kind, "claude-sonnet-4-5-20250929", catalog)).toBe("claude-sonnet-5-5");
    expect(staleModelReplacement(kind, "claude-sonnet-4-6", catalog)).toBeNull();
  });
  it("the notice names Anthropic's retirement and where to change it", () => {
    const text = staleModelNotice("droidAgent", "claude-sonnet-4-5-20250929", "claude-sonnet-5-5");
    expect(text).toBe("Anthropic retired claude-sonnet-4-5-20250929; this bot now uses claude-sonnet-5-5. Change it in Settings if you prefer another model.");
    expect(text).not.toMatch(/—|\bsafe|safety|unsafe/i);
  });
});

describe("S5 self-knowledge: no library skill tells a bot to use a retired Anthropic model", () => {
  const library = join(ROOT, "skills-library");
  const skills = readdirSync(library, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  it("names no retired id or retired model name", () => {
    const hits: string[] = [];
    for (const id of skills) {
      let text: string;
      try { text = readFileSync(join(library, id, "SKILL.md"), "utf8"); } catch { continue; }
      for (const token of text.match(/(?:anthropic\/)?claude-[a-z0-9.-]+/gi) ?? []) if (retiredAnthropicReplacement(token)) hits.push(`${id}: ${token}`);
      for (const name of text.match(/Claude (?:3(?:\.[57])?|2(?:\.[01])?|Instant)\b[^\n|,;)\]]{0,12}|Claude (?:Sonnet|Opus) (?:4\.5|4\.1|4\.0|4)(?![.\d])/g) ?? []) hits.push(`${id}: ${name}`);
    }
    expect(hits).toEqual([]);
  });
});

describe("S6 an AI service's model list (Settings > Models) never offers a retired Anthropic model", () => {
  it("a live Anthropic list that still names claude-sonnet-4-5 is shown without it", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "retired-catalog-"));
    try {
      const bank = JSON.stringify(mutateProviderBank("[]", { action: "create", preset: "anthropic", key: "fixture-key-private" }, () => "record-1"));
      const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5-20250929" }, { id: "claude-opus-4-1-20250805" }, { id: "claude-sonnet-5-5" }] })));
      const service = new ProviderConnectionsService({ readBank: () => bank, cacheDir, fetch: fetcher });
      const catalog = await service.refresh(parseProviderBank(bank)[0]!.id);
      expect(catalog.models.map((model) => model.id)).toEqual(["claude-sonnet-5-5"]);
    } finally {
      removeTempDirSync(cacheDir);
    }
  });
});

describe("S7 every roster write saves a retired model as its replacement (create, PATCH)", () => {
  beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); database(); });
  afterEach(() => { flushCoalesced(); });

  it("createBot on a retired id stores the replacement", () => {
    const store = new Store(() => ({ instanceId: "droid", model: "claude-opus-5" }));
    const created = store.createBot({ name: "Created", modelSelection: { instanceId: "droid", model: "claude-opus-4-1-20250805" } });
    expect(store.bot(created.id)!.modelSelection.model).toBe("claude-opus-5-5");
  });

  it("patchBot (PATCH /api/bots/:id) onto a retired id stores the replacement, live and on disk", () => {
    const store = new Store(() => ({ instanceId: "droid", model: "claude-opus-5" }));
    const created = store.createBot({ name: "Patched", modelSelection: { instanceId: "droid", model: "claude-opus-5" } });
    store.patchBot(created.id, { modelSelection: { instanceId: "claude", model: "claude-sonnet-4-5", effort: "high" } });
    expect(store.bot(created.id)!.modelSelection).toEqual({ instanceId: "claude", model: "claude-sonnet-5-5", effort: "high" });
    flushCoalesced();
    const onDisk = (JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")) as Array<Record<string, any>>).find((row) => row.id === created.id)!;
    expect(onDisk.modelSelection.model).toBe("claude-sonnet-5-5");
  });
});

describe("S2d registry.describe() moves a live list's retired default to its replacement (its own row, so the base reaches it)", () => {
  it("the default a live list names", async () => {
    const fake = makeFakeDriver({ kind: "droidAgent" });
    Object.assign(fake.driver, { models: { default: "claude-sonnet-4-5-20250929", options: [{ id: "claude-sonnet-4-5-20250929", label: "Claude Sonnet 4.5" }, { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }] } });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ d: { driver: "droidAgent" } });
    try {
      const [described] = await registry.describe();
      expect(described!.models.default).toBe("claude-sonnet-5-5");
    } finally {
      await registry.disposeAll();
    }
  });
});

describe("S8 another provider's own dotted id (Copilot, Kiro: claude-sonnet-4.5) is never hidden or rewritten (Fable H3)", () => {
  beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); database(); });
  afterEach(() => { flushCoalesced(); });

  it("a live list that names claude-sonnet-4.5 still offers it, and keeps it as the default", async () => {
    const fake = makeFakeDriver({ kind: "copilotAgent" });
    Object.assign(fake.driver, { models: { default: "claude-sonnet-4.5", options: [{ id: "claude-sonnet-4.5", label: "Claude Sonnet 4.5" }, { id: "claude-opus-4.6", label: "Claude Opus 4.6" }] } });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ c: { driver: "copilotAgent" } });
    try {
      const [described] = await registry.describe();
      expect(described!.models.options.map((option) => option.id)).toEqual(expect.arrayContaining(["claude-sonnet-4.5", "claude-opus-4.6"]));
      expect(described!.models.default).toBe("claude-sonnet-4.5");
    } finally {
      await registry.disposeAll();
    }
  });

  it("a bot saved on claude-sonnet-4.5 keeps it through load and the next write", () => {
    const seed = new Store(() => ({ instanceId: "c", model: "claude-opus-4.6" }));
    const bot = seed.createBot({ name: "Dotted", modelSelection: { instanceId: "c", model: "claude-sonnet-4.5" } });
    expect(seed.bot(bot.id)!.modelSelection.model).toBe("claude-sonnet-4.5");
    flushCoalesced();
    closeDatabase(); database();
    expect(new Store(() => ({ instanceId: "c", model: "x" })).bot(bot.id)!.modelSelection.model).toBe("claude-sonnet-4.5");
  });
});

describe("S9 the limit offer (limitChoicesFor, server/index.ts) never names a retired model as an engine's answer-now choice (Astra)", () => {
  it("an engine whose live list still defaults to a retired id is offered on its replacement", async () => {
    const instance = {
      instanceId: "droid", driverKind: "droidAgent", enabled: true,
      models: { default: "claude-sonnet-4-5-20250929", options: [{ id: "claude-sonnet-4-5-20250929" }, { id: "claude-sonnet-5-5" }] },
      snapshot: async () => ({ state: "available" }),
    };
    // the production function itself, read out of server/index.ts (decision-wiring/fixture.ts); its imports injected as index.ts imports them
    const { wiring } = await import("./decision-wiring/fixture.ts");
    const { withoutRetiredModels } = await import("../shared/retired-anthropic-models.ts");
    const { defaultModel } = await import("./default-engine.ts");
    const { filterFluxRows } = await import("./flux-surface.ts");
    const { withInstanceMark } = await import("./key-rejections.ts");
    const { engineRowUsable, signInBilling } = await import("./limit-backup.ts");
    const { limitChoicesFor } = wiring(["limitChoicesFor", "chatSignInBilling"], {
      registry: { instances: () => [instance] }, defaultModel, withoutRetiredModels,
      filterFluxRows, withInstanceMark, engineRowUsable, signInBilling, connectedFuigoRows: () => [], backupUsable: () => true, engineNameOf: () => "Droid", engineBilling: () => "subscription", billingFactsOf: () => ({}),
    });
    const choices = await limitChoicesFor({ instanceId: "other", model: "gpt-5.5" }, Date.now()) as Array<{ selection: { model: string } }>;
    expect(choices.map((choice) => choice.selection.model)).toEqual(["claude-sonnet-5-5"]);
  });
});

describe("r245 the limit offer never names a Flux pin that is ending (Astra on 2d2794a5e6)", () => {
  it("a Fuigo whose live list still defaults to one is offered on a model Flux keeps", async () => {
    vi.stubEnv("FLUX_API_KEY", ["sk", "flux", "limitofferfixture0000000000000000000"].join("-")); // the engine is set up: a Flux row needs a Flux key
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const instance = {
      instanceId: "fuigo", driverKind: "fuigoAgent", enabled: true,
      models: { default: "flux-pinned-kimi-k2-6", options: [{ id: "flux-auto" }, { id: "flux-pinned-kimi-k2-6" }] },
      snapshot: async () => ({ state: "available" }),
    };
    const { wiring } = await import("./decision-wiring/fixture.ts");
    const { withoutRetiredModels } = await import("../shared/retired-anthropic-models.ts");
    const { defaultModel } = await import("./default-engine.ts");
    const { filterFluxRows } = await import("./flux-surface.ts");
    const { withInstanceMark } = await import("./key-rejections.ts");
    const { engineRowUsable, signInBilling } = await import("./limit-backup.ts");
    const { limitChoicesFor } = wiring(["limitChoicesFor", "chatSignInBilling"], {
      registry: { instances: () => [instance] }, defaultModel, withoutRetiredModels,
      filterFluxRows, withInstanceMark, engineRowUsable, signInBilling, connectedFuigoRows: () => [], backupUsable: () => true, engineNameOf: () => "Fuigo", engineBilling: () => "subscription", billingFactsOf: () => ({}),
    });
    const choices = await limitChoicesFor({ instanceId: "other", model: "gpt-5.5" }, Date.now()) as Array<{ selection: { model: string } }>;
    expect(choices.map((choice) => choice.selection.model)).toEqual(["flux-auto"]);
  });
});

describe("S10 Anthropic's own legacy dotted ids (claude-2.1, claude-instant-1.2) are still retired on every picker (Astra pass 2)", () => {
  it("a live list that still names them offers neither", async () => {
    const fake = makeFakeDriver({ kind: "droidAgent" });
    Object.assign(fake.driver, { models: { default: "claude-sonnet-5-5", options: [{ id: "claude-2.1", label: "Claude 2.1" }, { id: "claude-instant-1.2", label: "Claude Instant 1.2" }, { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }] } });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ d: { driver: "droidAgent" } });
    try {
      const [described] = await registry.describe();
      expect(described!.models.options.map((option) => option.id)).toEqual(["claude-sonnet-5-5"]);
    } finally {
      await registry.disposeAll();
    }
  });
});
