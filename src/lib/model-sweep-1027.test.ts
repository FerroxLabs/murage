// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27 model sweep: Droid, the cloud computer and the image connections offer the models their vendors publish
// (scripts/model-freshness.json, read 2026-12-26), nothing an owner may have saved left a list, and the defaults are those of 1.0.28.
import { beforeAll, describe, expect, it } from "vitest";

import freshness from "../../scripts/model-freshness.json" with { type: "json" };
import { decodeCursorModelText } from "../../server/drivers/acp/cursor.ts";
import { BUILT_IN_DRIVERS } from "../../server/drivers/builtIn.ts";
import { catalogModelLabel, setKnownModelIds } from "../../shared/catalog-model-label.ts";
import { OPENAI_IMAGE_MODELS, builtInImageCapabilities } from "../../shared/image-capabilities.ts";
import known from "../../shared/known-models.json" with { type: "json" };
import shippedModels from "../../shared/shipped-models.json" with { type: "json" };
import { lookupModelMetadata, preloadModelMetadata } from "./model-metadata.ts";
import { type PickerEngine, pickerModels } from "./provider-model-picker.ts";
import { isPriceUnknown } from "./provider-model-picker-dialog.ts";

beforeAll(() => preloadModelMetadata());

const catalog = (kind: string) => BUILT_IN_DRIVERS.find((driver) => driver.driverKind === kind)!.models;
const rows = (kind: string) => pickerModels({
  instanceId: kind, driverKind: kind, displayName: kind, snapshot: { state: "available", authenticated: true }, models: catalog(kind),
} as PickerEngine, []);

const ADDED: Array<[kind: string, id: string, named: string, output: number]> = [
  ["droidAgent", "gemini-4-neon", "Gemini 4 Neon", 15],
  ["droidAgent", "gemini-helium", "Gemini Helium", 7.5],
  ["droidAgent", "glm-5.4", "GLM-5.4", 4.4],
  ["droidAgent", "mistral-5-flash", "Mistral 5 Flash", 0.6],
  ["boxAgent", "claude-fable-5-2", "Claude Fable 5.2 · on the box", 40],
  ["boxAgent", "claude-opus-5-6", "Claude Opus 5.6 · on the box", 20],
  ["boxAgent", "claude-sonnet-5-6", "Claude Sonnet 5.6 · on the box", 10],
  ["boxAgent", "gpt-6.3-astra", "GPT-6.3 Astra (Codex) · on the box", 40],
];

describe("1.0.27 model sweep", () => {
  it.each(ADDED)("%s offers %s, named and priced", (kind, id, named, output) => {
    const row = rows(kind).find((candidate) => candidate.selection.model === id);
    expect(row, id).toBeDefined();
    expect(isPriceUnknown(row!), id).toBe(false);
    expect(row!.pricing?.outputPerMillion).toBe(output);
    setKnownModelIds(known.ids, shippedModels);
    expect(catalogModelLabel(id, kind)).toBe(named);
  });

  it("the shipped list the server names models from is the drivers' own", () => {
    const own = Object.fromEntries(BUILT_IN_DRIVERS.map((driver) => [driver.driverKind, Object.fromEntries(driver.models.options.map(({ id, label }) => [id, label]))]));
    expect(shippedModels.drivers).toEqual(own);
  });

  it("the 1.0.28 default moves are in and the ids a bot may have saved are still offered", () => {
    expect(Object.fromEntries(["cursorAgent", "droidAgent", "boxAgent", "deepseekAgent", "antigravityAgent", "claudeAgent"].map((kind) => [kind, catalog(kind).default]))).toEqual({
      cursorAgent: "auto", droidAgent: "claude-opus-5-6", boxAgent: "claude-fable-5-2", deepseekAgent: "deepseek-official/deepseek-flash",
      antigravityAgent: "gemini-4-argon-high", claudeAgent: "claude-sonnet-5-5",
    });
    const ids = (kind: string) => catalog(kind).options.map((option) => option.id);
    expect(ids("boxAgent")).toEqual(expect.arrayContaining(["claude-fable-5-1", "claude-fable-5", "sonnet", "gpt-5.4"]));
    expect(ids("cursorAgent")).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5-thinking-high", "gpt-5.6-sol", "gpt-5.3-codex", "muse-wonder-1.0"]));
    expect(ids("droidAgent")).toEqual(expect.arrayContaining(["claude-opus-5-5", "inkling", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "minimax-m3", "muse-spark-1.2"]));
  });

  it("Cursor lists no new model its program is not known to accept; a signed-in Cursor that names one still adds it with a price", () => {
    const unconfirmed = ["claude-opus-5-6", "claude-sonnet-5-6", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gemini-4-neon", "gemini-helium", "muse-ember-1.1"];
    const own = catalog("cursorAgent").options.map((option) => option.id);
    expect(own.filter((id) => unconfirmed.includes(id))).toEqual([]);
    const reasons = freshness.reasons.filter((line) => line.list === "cursorAgent" && line.why.trim()).map((line) => line.id);
    expect(reasons).toEqual(expect.arrayContaining(unconfirmed));
    const live = decodeCursorModelText(unconfirmed.join("\n"))!.options.map((option) => option.id);
    expect(live).toEqual([...own, ...unconfirmed]);
    for (const id of unconfirmed) expect(lookupModelMetadata(id)?.metadata.outputPerMillion, id).toBeGreaterThan(0);
  });

  it("the DeepSeek Flash row names no build the vendor has already replaced", () => {
    expect(catalog("deepseekAgent").options.find((option) => option.id === "deepseek-official/deepseek-flash")?.label).toBe("DeepSeek-V4.1-Flash");
  });

  it("OpenAI and Google image connections take the new image models at the sizes their makers publish", () => {
    expect(OPENAI_IMAGE_MODELS).toContain("gpt-image-2.6-flare");
    expect(builtInImageCapabilities("openai", "gpt-image-2.6-flare")).toEqual(builtInImageCapabilities("openai", "gpt-image-2.6-sunburst"));
    for (const id of ["gemini-nano-banana-3", "gemini-nano-banana-2.1"]) {
      expect(builtInImageCapabilities("google", id), id).toMatchObject({
        maxReferences: 14, supports: { edit: true }, sizeRule: { kind: "ratioTier", tiers: ["1K", "2K", "4K"], ratios: expect.arrayContaining(["1:1", "16:9", "1:8", "8:1"]) },
      });
    }
  });
});
