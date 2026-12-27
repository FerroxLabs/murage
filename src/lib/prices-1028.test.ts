// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28 price and model-list facts: Gemini Flash costs double from 1 January 2027, Claude Haiku 5.5 costs more past
// 100,000 prompt tokens, a model Flux has ended is in no list, and four engine defaults move without moving a saved choice.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { pickerRowTitle } from "../components/ModelPickerDialog.tsx";
import { BUILT_IN_DRIVERS } from "../../server/drivers/builtIn.ts";
import vision from "../../server/model-vision.json" with { type: "json" };
import { firstOwnKeyModel, staleModelReplacement } from "../../server/stale-engine-model.ts";
import { FLUX_PINNED_MODELS, FLUX_RETIRED_MODELS } from "../../shared/flux-models.ts";
import known from "../../shared/known-models.json" with { type: "json" };
import { fillModelMetadata, lookupModelMetadata, modelMetadataRevision, preloadModelMetadata, subscribeModelMetadata } from "./model-metadata.ts";

beforeAll(() => preloadModelMetadata());
afterEach(() => vi.useRealTimers());

const BEFORE = new Date("2026-12-31T23:59:59.999Z"), AFTER = new Date("2027-01-01T00:00:00Z");
const OLD = { inputPerMillion: 0.75, outputPerMillion: 3.75 }, NEW = { inputPerMillion: 1.5, outputPerMillion: 7.5 };
const price = (id: string, hint?: string) => {
  const match = lookupModelMetadata(id, hint);
  return match ? { inputPerMillion: match.metadata.inputPerMillion, outputPerMillion: match.metadata.outputPerMillion } : null;
};

describe("Gemini Flash from 1 January 2027", () => {
  const moves: Array<[string, string | undefined]> = [];
  for (const model of ["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"]) {
    for (const hint of [undefined, "google", "google-vertex"]) moves.push([model, hint], [`${model}-high`, hint]);
    for (const hint of [undefined, "google-vertex", "google"]) moves.push([`google-vertex/${model}`, hint]);
    moves.push([`google/${model}`, "google"], [`google/${model}`, undefined]);
  }
  it.each(moves)("%s (%s) shows the old price, then Google's new one", (id, hint) => {
    vi.useFakeTimers();
    vi.setSystemTime(BEFORE);
    expect(price(id, hint)).toEqual(OLD);
    vi.setSystemTime(AFTER);
    expect(price(id, hint)).toEqual(NEW);
  });

  it.each<[string, string | undefined]>([
    ["opencode/gemini-3.8-flash", undefined], ["opencode/gemini-3.8-flash", "opencode"], ["google/gemini-3.8-flash", "openrouter"],
    ["google-vertex/gemini-3.8-flash", "llmgateway-providers"],
  ])("a reseller keeps its own quote: %s (%s)", (id, hint) => {
    vi.useFakeTimers();
    for (const at of [BEFORE, AFTER]) {
      vi.setSystemTime(at);
      expect(price(id, hint)).toEqual(OLD);
    }
  });

  it("a reseller with no quote gets no price, and Gemini 4 is unchanged", () => {
    vi.useFakeTimers();
    for (const at of [BEFORE, AFTER]) {
      vi.setSystemTime(at);
      expect(price("gemini-3.8-flash", "groq")).toBeNull();
      expect(price("gemini-4-carbon", "google")).toEqual({ inputPerMillion: 4, outputPerMillion: 20 });
    }
  });

  it("an open picker is told once when the price changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T23:59:00Z"));
    const told = vi.fn();
    const stop = subscribeModelMetadata(told);
    const before = modelMetadataRevision();
    vi.advanceTimersByTime(61_000);
    expect(told).toHaveBeenCalledTimes(1);
    expect(modelMetadataRevision()).toBe(before + 1);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
});

describe("Claude Haiku 5.5 past 100,000 prompt tokens", () => {
  it.each<[string, string | undefined]>([
    ["claude-haiku-5-5", undefined], ["claude-haiku-5-5", "anthropic"], ["anthropic/claude-haiku-5-5", undefined], ["flux-pinned-claude-haiku-5-5", "flux"],
  ])("%s (%s) says both prices", (id, hint) => {
    const row = fillModelMetadata<{ label: string; pricing?: Parameters<typeof pickerRowTitle>[0]["pricing"] }>({ label: id }, id, hint);
    const title = pickerRowTitle({ selection: { instanceId: "claude", model: id }, pricing: row.pricing });
    expect(title).toContain("Input $0.1/M");
    expect(title).toContain("Over 100,000 prompt tokens: input $0.5/M, output $2.5/M");
  });

  it("a reseller's own quote and other models claim no second price", () => {
    for (const [id, hint] of [["anthropic/claude-haiku-5.5", "openrouter"], ["claude-sonnet-5-5", "anthropic"]] as const) {
      const row = fillModelMetadata<{ label: string; pricing?: Parameters<typeof pickerRowTitle>[0]["pricing"] }>({ label: id }, id, hint);
      expect(pickerRowTitle({ selection: { instanceId: "claude", model: id }, pricing: row.pricing })).not.toContain("Over ");
    }
  });
});

describe("models Flux has ended", () => {
  it("are in no offered list and no name or vision table", () => {
    for (const id of FLUX_RETIRED_MODELS) {
      expect(FLUX_PINNED_MODELS).not.toContain(id);
      expect(known.ids).not.toContain(id);
      expect(vision.vision).not.toContain(id);
    }
  });
});

describe("a model ending at its maker", () => {
  it.each(["kimi-k2.6", "moonshotai/kimi-k2.7-code", "moonshotai/kimi-k2", "codestral-latest", "mistralai/codestral-2508", "devstral-medium-2507"])(
    "%s is never what Murage picks from an own-key list by itself", (id) => {
      expect(firstOwnKeyModel([id, "other-model"], () => true)).toBe("other-model");
      expect(firstOwnKeyModel([id], () => true)).toBeUndefined();
    });
  it.each(["kimi-k3", "codestral-embed-2505", "devstral-2512", "mistral-small-latest"])("%s can still be picked", (id) => {
    expect(firstOwnKeyModel([id], () => true)).toBe(id);
  });
});

describe("1.0.28 default moves", () => {
  const catalog = (kind: string) => BUILT_IN_DRIVERS.find((driver) => driver.driverKind === kind)!.models;
  it.each<[string, string, string]>([
    ["boxAgent", "claude-fable-5", "claude-fable-5-2"],
    ["droidAgent", "claude-opus-5", "claude-opus-5-6"],
    ["geminiAgent", "gemini-3.7-flash", "gemini-3.8-flash"],
    ["deepseekAgent", "deepseek-official/deepseek-v4-flash", "deepseek-official/deepseek-flash"],
  ])("%s: %s was the default, %s is now, and a saved pick of the old one stays", (kind, saved, next) => {
    const models = catalog(kind);
    expect(models.default).toBe(next);
    expect(models.options.map((option) => option.id)).toEqual(expect.arrayContaining([saved, next]));
    expect(staleModelReplacement(kind, saved, models)).toBeNull();
  });
});
