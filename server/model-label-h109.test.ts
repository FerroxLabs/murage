// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H109: the stored stamp is never changed by reading it, and only the chat hover reads a Fuigo route alias as "asked for <model>".
// MC63 allowlist (MAIN ruling 2026-12-12): the hover's model is a name from the app's own list or "Custom model", and a Connection's
// name is never shown. Pure parts: the one decoder of a stored row (a restore and every reread go through it), the hover rule, the
// catalog label, the stamp builder and the translated line.
import { describe, expect, it, vi } from "vitest";

import * as notes from "../shared/chat-engine-notes.ts";
import de from "../src/locales/de.json" with { type: "json" };
import en from "../src/locales/en.json" with { type: "json" };
import es from "../src/locales/es.json" with { type: "json" };
import fr from "../src/locales/fr.json" with { type: "json" };
import hi from "../src/locales/hi.json" with { type: "json" };
import ja from "../src/locales/ja.json" with { type: "json" };
import ptBr from "../src/locales/pt-br.json" with { type: "json" };
import zh from "../src/locales/zh.json" with { type: "json" };
import { CUSTOM_MODEL_LABEL, catalogModelId, catalogModelLabel, setKnownModelIds } from "../shared/catalog-model-label.ts";
import shippedModels from "../shared/shipped-models.json" with { type: "json" };
import known from "../shared/known-models.json" with { type: "json" };
import { servedModelLine } from "../src/lib/served-model.ts";
import { STATIC_ANTIGRAVITY_MODELS } from "./drivers/antigravity.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { engineStamp } from "./engine-profile.ts";
import { rowToMessage } from "./transcript-seq.ts";

setKnownModelIds(known.ids, shippedModels);

const ALIAS = "murage_selected";
const stored = (engine: Record<string, unknown>) => ({ seq: 4, json: JSON.stringify({ id: "m1", role: "bot", kind: "text", text: "hi", at: 1, engine }) });
const label = (e: { instanceId: string }) => e.instanceId === "fuigo" ? "Fuigo" : e.instanceId === "codex" ? "Codex" : e.instanceId;

describe("H109 the stored stamp is read back as stored", () => {
  it("a row stamped with the alias decodes unchanged, with or without a Connection, Fuigo or not", () => {
    for (const engine of [
      { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1", capabilityHash: "h" },
      { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-gone", capabilityHash: "h" },
      { instanceId: "codex", driverKind: "codex", model: ALIAS, capabilityHash: "h" },
      { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1", asked: { model: "m-5" }, capabilityHash: "h" },
    ]) {
      const row = stored(engine);
      expect(rowToMessage(row).engine).toEqual(engine);
      // decode then encode (a restore, a patch) gives back the same bytes for the stamp
      expect(JSON.parse(JSON.stringify(rowToMessage(row))).engine).toEqual(JSON.parse(row.json).engine);
    }
  });
});

describe("H109 the hover (MC63 allowlist)", () => {
  const words = { asked: (engine: string, model: string) => `${engine}, asked for ${model}` };
  it("a Fuigo answer on the owner's Connection says which listed model was asked for, never that it answered, never the Connection", () => {
    const engine = { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1", asked: { model: "claude-opus-5" } };
    expect(notes.isRoutedAliasStamp(engine)).toBe(true);
    expect(notes.engineHoverLabel(engine, label)).toBe("Fuigo, asked for Claude Opus 5");
    expect(notes.engineHoverLabel(engine, label, words)).toBe("Fuigo, asked for Claude Opus 5");
    // the list's spelling, whatever qualifier or vendor path the row carries
    expect(notes.engineHoverLabel({ ...engine, asked: { model: "anthropic/Claude-Opus-5" } }, label)).toBe("Fuigo, asked for Claude Opus 5");
  });
  it("an asked model off the list (a name or key the owner typed, an id nobody publishes) renders Custom model; a name on the row is never read", () => {
    const engine = { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1" };
    for (const model of ["claude-KEYLIKE_FIXTURE_VALUE", "Team KEYLIKE", "m-5", "k7short", "openai/KEYLIKE::gpt-5"]) {
      const hover = notes.engineHoverLabel({ ...engine, asked: { model } }, label);
      expect(hover, model).toBe(model === "openai/KEYLIKE::gpt-5" ? "Fuigo, asked for GPT 5" : "Fuigo, asked for Custom model");
      expect(hover.toLowerCase()).not.toContain("keylike");
    }
    // a row written by an earlier round of this branch carried a name: it is never shown
    expect(notes.engineHoverLabel({ ...engine, asked: { model: "claude-opus-5", connection: "Team KEYLIKE" } } as never, label)).toBe("Fuigo, asked for Claude Opus 5");
  });
  it("an older row without `asked` names only the engine; never the alias, never a Connection", () => {
    expect(notes.engineHoverLabel({ instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1" }, label)).toBe("Fuigo");
  });
  it("any other stored model renders through the list too: a listed model by its name, anything else Custom model", () => {
    expect(notes.engineHoverLabel({ instanceId: "codex", driverKind: "codex", model: ALIAS }, label)).toBe("Codex, Custom model");
    expect(notes.engineHoverLabel({ instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS }, label)).toBe("Fuigo, Custom model");
    expect(notes.engineHoverLabel({ instanceId: "codex", driverKind: "codex", model: "gpt-5" }, label)).toBe("Codex, GPT 5");
    expect(notes.engineHoverLabel({ instanceId: "codex", driverKind: "codex", model: "flux::flux-auto" }, label)).toBe("Codex, Flux Auto");
    expect(notes.engineHoverLabel({ instanceId: "claude", driverKind: "claude", model: "sonnet" }, label)).toBe("claude, Sonnet");
    expect(notes.engineHoverLabel({ instanceId: "codex", driverKind: "codex", model: "my-private-KEYLIKE-model" }, label)).toBe("Codex, Custom model");
    // a routed Fuigo answer whose engine reported a real model keeps that model
    expect(notes.engineHoverLabel({ instanceId: "fuigo", driverKind: "fuigoAgent", model: "deepseek-v4-pro", connectionId: "conn-1", asked: { model: "claude-opus-5" } }, label)).toBe("Fuigo, DeepSeek V4 Pro");
    expect(notes.FUIGO_ROUTE_ALIAS).toBe(ALIAS);
  });
  it("the line exists in all 8 languages with the same placeholders; the Connection lines are gone", () => {
    for (const pack of [en, de, es, fr, hi, ja, ptBr, zh] as Array<Record<string, string>>) {
      expect(pack["chat.engine.asked"]?.match(/\{\w+\}/g)?.sort()).toEqual(["{engine}", "{model}"]);
      expect(pack).not.toHaveProperty("chat.engine.askedFor");
      expect(pack).not.toHaveProperty("chat.engine.through");
    }
    expect(en["chat.engine.asked"]).toBe("{engine}, asked for {model}");
  });
});

describe("H109 the catalog label (shared/catalog-model-label.ts)", () => {
  it("names only list entries, built from the entry, and everything else Custom model", () => {
    expect(catalogModelLabel("claude-opus-5")).toBe("Claude Opus 5");
    expect(catalogModelId("OpenRouter::anthropic/CLAUDE-OPUS-5")).toBe("claude-opus-5");
    expect(catalogModelLabel("flux-auto")).toBe("Flux Auto");
    expect(catalogModelLabel("flux-pinned-gpt-6-2-sol")).toBe("GPT-6.2 Sol");
    for (const value of ["", "   ", undefined, null, 7, {}, ALIAS, "Archive KEYLIKE", "claude-opus-5 KEYLIKE", "KEYLIKE/claude-opus-5x"]) {
      expect(catalogModelLabel(value), String(value)).toBe(CUSTOM_MODEL_LABEL);
      expect(catalogModelId(value), String(value)).toBeUndefined();
    }
    expect(CUSTOM_MODEL_LABEL).toBe("Custom model");
  });
  it("before the list has arrived only Murage's own route names render; everything else is Custom model (fail closed)", async () => {
    vi.resetModules();
    const fresh = await import("../shared/catalog-model-label.ts");
    expect(fresh.knownModelsRevision()).toBe(0);
    expect(fresh.catalogModelLabel("claude-opus-5")).toBe(CUSTOM_MODEL_LABEL);
    expect(fresh.catalogModelLabel("flux-auto")).toBe("Flux Auto");
    let told = 0;
    const stop = fresh.subscribeKnownModels(() => { told += 1; });
    await fresh.loadKnownModels();
    await fresh.loadKnownModels();
    stop();
    expect(told).toBe(1);
    expect(fresh.catalogModelLabel("claude-opus-5")).toBe("Claude Opus 5");
  });
  it("the list is the bundled models.dev snapshot's ids (scripts/build-model-metadata.mjs keeps it in step)", () => {
    expect(known.ids.length).toBeGreaterThan(1000);
    expect(known.ids).toContain("claude-opus-5");
    expect(known.ids.every((id) => id === id.toLowerCase() && !id.includes("/"))).toBe(true);
  });
});

describe("H109 the stamp", () => {
  const instance = { instanceId: "fuigo", driverKind: "fuigoAgent", adapter: { capabilities: { sessionModelSwitch: "in-session" } }, models: { default: "d", options: [{ id: "d", contextWindow: 200_000 }] } } as never;
  it("keeps the reported model and carries `asked` unchanged; without it the stamp is the 1.0.25 stamp", () => {
    const asked = { model: "m-5" };
    const withAsked = engineStamp(instance, ALIAS, "conn-1", asked), without = engineStamp(instance, ALIAS, "conn-1");
    expect(withAsked).toMatchObject({ model: ALIAS, connectionId: "conn-1", asked });
    expect(without).not.toHaveProperty("asked");
    expect(withAsked.capabilityHash).toBe(without.capabilityHash);
  });
});

describe("H109 shipped models and Flux pins", () => {
  it.each([
    ["flux-pinned-claude-opus-5", "Claude Opus 5"],
    ["flux-pinned-gpt-5", "GPT 5"],
    ["flux-pinned-gpt-6-2-sol", "GPT-6.2 Sol"],
    ["flux-auto", "Flux Auto"], ["flux-fast", "Flux Fast"],
    ["flux-standard", "Flux Standard"], ["flux-reasoning", "Flux Reasoning"],
    ["gemini-4-argon-high", "Gemini 4 Argon (High)"],
    ["MiniMax-M3", "MiniMax M3"],
  ])("keeps %s in the hover, answer and asked id", (model, name) => {
    expect.soft(catalogModelId(model)).toBe(model);
    expect.soft(notes.engineHoverLabel({ instanceId: "engine", model })).toBe(`engine, ${name}`);
    expect.soft(servedModelLine({ routed: model, requested: "claude-sonnet-5" })).toBe(`Answered by ${name} (you picked Claude Sonnet 5)`);
  });

  it("uses every shipped option, including all 36 Antigravity labels", () => {
    expect(shippedModels.drivers).toEqual(Object.fromEntries(BUILT_IN_DRIVERS.map(driver => [
      driver.driverKind, Object.fromEntries(driver.models.options.map(({ id, label }) => [id, label])),
    ])));
    // 98 router pins less the ten Flux ends in December (r245, FLUX_RETIRED_MODELS)
    expect(shippedModels.pins).toHaveLength(88);
    for (const id of shippedModels.pins) {
      expect(catalogModelId(id)).toBe(id);
      expect(catalogModelLabel("flux::" + id)).not.toBe(CUSTOM_MODEL_LABEL);
    }
    expect(catalogModelLabel("minimax-m3")).toBe("MiniMax M3");
    expect(STATIC_ANTIGRAVITY_MODELS.options).toHaveLength(36);
    for (const { id, label } of STATIC_ANTIGRAVITY_MODELS.options) expect.soft(catalogModelLabel(id), id).toBe(label);
    for (const driver of BUILT_IN_DRIVERS) for (const { id, label } of driver.models.options) {
      expect.soft(catalogModelId(id), id).toBe(id);
      expect.soft(catalogModelLabel(id, driver.driverKind), id).toBe(label);
      expect.soft(catalogModelLabel(id), id).not.toBe(CUSTOM_MODEL_LABEL);
    }
    for (const value of ["flux-pinned-unreported", "GEMINI-4-ARGON-HIGH", "flux-pinned-claude-KEYLIKE"]) {
      expect(catalogModelLabel(value)).toBe(CUSTOM_MODEL_LABEL);
    }
  });
});
