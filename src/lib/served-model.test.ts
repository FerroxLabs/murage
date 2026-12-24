// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeAll, describe, expect, it } from "vitest";

import { loadKnownModels } from "../../shared/catalog-model-label";

import { servedModelDiffers, servedModelLabels, servedModelLine } from "./served-model";

// H109 / MC63: the app's model list, as a view loads it on first use
beforeAll(() => loadKnownModels());

describe("the answered-by line", () => {
  it("appears when Flux answered with another model than the one picked", () => {
    const line = servedModelLine({ routed: "claude-sonnet-5", requested: "deepseek-v4-pro" });
    expect(line).toBe("Answered by Claude Sonnet 5 (you picked DeepSeek V4 Pro)");
    expect(line).not.toMatch(/—|–|error|fail|sorry/i);
  });

  it("does not appear when the models match, by any spelling of the same id", () => {
    expect(servedModelLine({ routed: "deepseek-v4", requested: "deepseek-v4" })).toBeNull();
    expect(servedModelLine({ routed: "DeepSeek-V4", requested: "deepseek-v4" })).toBeNull();
    expect(servedModelLine({ routed: "deepseek/deepseek-v4", requested: "deepseek-v4" })).toBeNull();
    expect(servedModelDiffers({ routed: "deepseek-v4", requested: "deepseek-v4" })).toBe(false);
  });

  it("does not appear without both models", () => {
    expect(servedModelLine(undefined)).toBeNull();
    expect(servedModelLine({ routed: "", requested: "deepseek-v4" })).toBeNull();
  });

  it("names a Flux tier pick by its tier", () => {
    expect(servedModelLine({ routed: "kimi-k2-6", requested: "flux-auto" })).toMatch(/^Answered by .+ \(you picked .+\)$/);
  });
});

describe("H109 / MC63 allowlist: the answered-by line names only models on the app's list", () => {
  const hidden = ["neutral", "fixture", "private", "value"].join("_");
  it("a model off the list, on either side, reads Custom model and never its id", () => {
    const line = servedModelLine({ routed: `claude-${hidden}`, requested: "claude-sonnet-5" });
    expect(line).toBe("Answered by Custom model (you picked Claude Sonnet 5)");
    const picked = servedModelLine({ routed: "claude-sonnet-5", requested: `Team ${hidden}` });
    expect(picked).toBe("Answered by Claude Sonnet 5 (you picked Custom model)");
    expect(`${line} ${picked}`.toLowerCase()).not.toContain("private");
  });
  it("two models off the list say nothing rather than Custom model twice", () => {
    expect(servedModelLine({ routed: `a-${hidden}`, requested: `b-${hidden}` })).toBeNull();
  });
  it("two listed spellings that read alike are named by the list's own ids", () => {
    expect(servedModelLabels({ routed: "anthropic/claude-opus-4-1-20250805", requested: "claude-opus-4-1" })).toEqual({ routed: "claude-opus-4-1-20250805", requested: "claude-opus-4-1" });
  });
});
