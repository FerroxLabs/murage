import { beforeAll, describe, expect, it, vi } from "vitest";

import { normalizeProviderModels } from "../../server/provider-connections.ts";
import type { PublicProviderConnection, ProviderModel } from "../../shared/provider-connections.ts";
import { lookupModelMetadata, orderedModelMetadata, preloadModelMetadata, subscribeModelMetadata } from "./model-metadata.ts";
import { type PickerEngine, type PickerModel, pickerKey, pickerModels } from "./provider-model-picker.ts";
import { PRICE_UNKNOWN, dollarOfTokens, isFluxRouterRow, isPriceUnknown, modelPriceLabel, orderedPickerModels } from "./provider-model-picker-dialog.ts";

// The snapshot is its own chunk since 1.0.18 (BUNDLE-HEADROOM-1018); these tests read it.
beforeAll(() => preloadModelMetadata());

function engine(options: PickerEngine["models"]["options"], overrides: Partial<PickerEngine> = {}): PickerEngine {
  return {
    instanceId: "claudeAgent",
    driverKind: "claudeAgent",
    displayName: "Claude",
    snapshot: { state: "available", authenticated: true },
    models: { default: options[0]?.id ?? "", options },
    ...overrides,
  };
}

function connection(models: ProviderModel[], overrides: Partial<PublicProviderConnection> = {}): PublicProviderConnection {
  return {
    id: "c1",
    preset: "flux",
    label: "Flux Router",
    enabled: true,
    revision: "r1",
    baseUrl: "https://api.fluxrouter.ai/v1",
    protocol: "openai",
    configured: true,
    state: "catalog-ready",
    catalog: { connectionId: "c1", models, stale: false, assurance: "catalog-only" },
    ...overrides,
  };
}

const fluxModel = (id: string, label = id): ProviderModel => ({
  connectionId: "c1",
  preset: "flux",
  id,
  label,
  enabled: true,
  chatEligible: true,
  capabilities: { chat: true },
  outputModalities: ["text"],
});

describe("pickerModels fills what the engine never sent", () => {
  it("updates both Gemini rates and the picker estimate at midnight UTC", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T23:59:59.999Z"));
    const options: PickerEngine["models"]["options"] = [
      { id: "gemini-4-argon-high", label: "Argon" },
      { id: "gemini-4-carbon", label: "Carbon", provider: "google-vertex" },
    ];
    const instance = engine(options);
    const read = () => pickerModels(instance, []).map(row => [
      row.pricing?.inputPerMillion, row.pricing?.outputPerMillion,
      modelPriceLabel(row), dollarOfTokens(row.pricing),
    ]);
    const refreshed = vi.fn(read);
    const unsubscribe = subscribeModelMetadata(refreshed);
    try {
      expect(read()).toEqual(Array(2).fill([2, 10, "$$$", "$1 ≈ 100K output tokens"]));
      const sourceDates = pickerModels(instance, []).map(row => row.pricing?.updatedAt);
      expect(orderedModelMetadata(options).map(row => row.pricing?.outputPerMillion)).toEqual([10, 10]);
      expect(refreshed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(read()).toEqual(Array(2).fill([4, 20, "$$$$", "$1 ≈ 50K output tokens"]));
      expect(orderedModelMetadata(options).map(row => row.pricing?.outputPerMillion)).toEqual([20, 20]);
      expect(refreshed).toHaveBeenCalledTimes(1);
      expect(refreshed.mock.results[0]?.value).toEqual(read());
      expect(pickerModels(instance, []).map(row => row.pricing?.updatedAt)).toEqual(sourceDates);
      expect(pickerModels(instance, []).map(row => row.pricing?.source)).toEqual([
        "https://aistudio.google.com/docs/pricing#gemini-4-argon",
        "https://cloud.google.com/model-garden/pricing?hl=en_GB",
      ]);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it("uses Google rates for the bundled fallback and keeps reseller quotes route-specific", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    try {
      for (const id of ["gemini-4-argon", "gemini-4-carbon"]) {
        for (const provider of ["google", "google-vertex", undefined]) {
          expect(lookupModelMetadata(id, provider)?.metadata).toMatchObject({ inputPerMillion: 4, outputPerMillion: 20 });
        }
        expect(lookupModelMetadata(id, "venice")?.metadata).toMatchObject({ inputPerMillion: 2.5, outputPerMillion: 12.5 });
        expect(lookupModelMetadata(`flux-pinned-${id}`)?.metadata).toMatchObject({ inputPerMillion: 4, outputPerMillion: 20 });
        const live = { ...fluxModel(`google/${id}`), preset: "openrouter" as const,
          pricing: { inputPerMillion: 3, outputPerMillion: 15, source: "fixture", updatedAt: 1 } };
        const rows = pickerModels(engine([], { driverKind: "openai-compat" }), [connection([live], { preset: "openrouter" })]);
        expect(rows[0]?.pricing).toEqual(live.pricing);
      }
      expect(lookupModelMetadata("gemini-4-argon-contributor", "opencode-go")?.provider).toBe("opencode-go");

      const pinned = pickerModels(engine([], { driverKind: "openai-compat" }), [
        connection([{ ...fluxModel("flux-pinned-gemini-4-argon"),
          pricing: { inputPerMillion: 3, outputPerMillion: 15, source: "fixture", updatedAt: 1 } }]),
      ]);
      const matching = pinned.filter(row => row.selection.model === "flux-pinned-gemini-4-argon");
      expect(matching.map(row => row.pricing)).toEqual([{ inputPerMillion: 3, outputPerMillion: 15, source: "fixture", updatedAt: 1 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["2026-11-30T23:59:59.999Z", 2, 10],
    ["2026-12-01T00:00:00Z", 4, 20],
  ])("prices qualified Gemini routes from the named provider at %s", (instant, input, output) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(instant));
    try {
      const options = [
        { id: "google/gemini-4-argon", label: "Google Argon" },
        { id: "google-vertex/gemini-4-carbon", label: "Vertex Carbon", provider: "google-vertex" },
        { id: "venice/gemini-4-argon", label: "Venice Argon" },
        { id: "opencode/gemini-4-carbon", label: "OpenCode Carbon" },
        { id: "openrouter/google/gemini-4-carbon", label: "OpenRouter Carbon" },
        { id: "google/gemini-4-argon", label: "OpenRouter Argon", provider: "openrouter" },
        { id: "anthropic/gemini-4-carbon", label: "Unpriced route" },
      ];
      const rows = pickerModels(engine(options), []);
      expect(rows.map(row => [row.pricing?.inputPerMillion, row.pricing?.outputPerMillion])).toEqual([
        [input, output], [input, output], [2.5, 12.5], [2, 10], [2, 10], [2, 10], [undefined, undefined],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the official Gemini schedule when refreshed snapshot rows agree", async () => {
    vi.resetModules();
    const fresh = await import("./model-metadata.ts");
    const row = { name: "Gemini 4 Argon", inputPerMillion: 4, outputPerMillion: 20, contextWindow: 1_048_576 };
    const models = { "gemini-4-argon": row };
    await fresh.preloadModelMetadata(async () => ({ default: JSON.stringify({
      source: { fetchedAt: "2026-11-20" },
      providers: { reseller: { models }, google: { models } },
    }) }));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T23:59:59.999Z"));
    try {
      const match = fresh.lookupModelMetadata("gemini-4-argon");
      expect(match?.provider).toBe("google");
      expect(match?.metadata).toMatchObject({ inputPerMillion: 2, outputPerMillion: 10 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Requesty Gemini prices scoped to the connection in the picker and ordering", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    try {
      const argon = "google/gemini-4-argon";
      const carbon = "google/gemini-4-carbon";
      const record = { id: "c1", preset: "requesty" as const, label: "Requesty", enabled: true, revision: "r1", key: "" };
      const models = normalizeProviderModels(record, { data: [{ id: argon }, { id: carbon }] }, Date.now());
      const rows = pickerModels(engine([], { driverKind: "openai-compat" }), [connection(models, { preset: "requesty", label: record.label })]);
      expect(rows).toHaveLength(2);
      expect(rows[0]?.pricing).toMatchObject({ inputPerMillion: 2, outputPerMillion: 10 });
      expect(rows[1]?.pricing).toBeUndefined();
      for (const ordered of [orderedModelMetadata(models), orderedModelMetadata(rows.map(row => ({ ...row, id: row.selection.model })))]) {
        expect(ordered.find(row => row.id === argon)?.pricing).toMatchObject({ inputPerMillion: 2, outputPerMillion: 10 });
        expect(ordered.find(row => row.id === carbon)?.pricing).toBeUndefined();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives an engine row a price, a context window and its capabilities", () => {
    // This is the whole bug: a Claude engine row arrives with a label and
    // nothing else, so the picker showed "Price unavailable" for a model whose
    // published rate has been the same all year.
    const [row] = pickerModels(engine([{ id: "claude-opus-5", label: "Claude Opus 5" }]), []);
    expect(row!.pricing?.source).toBe("https://models.dev/api.json");
    expect(row!.pricing?.outputPerMillion).toBe(25);
    expect(row!.contextWindow).toBeGreaterThan(100_000);
    expect(row!.capabilities).toEqual({ vision: true, tools: true, reasoning: true });
    expect(modelPriceLabel(row!)).toBe("$$$$");
  });

  it("leaves a local model unpriced, because it costs nothing per token", () => {
    const [row] = pickerModels(
      engine([{ id: "llamacpp::claude-opus-5", label: "claude-opus-5", localServer: "llama.cpp on fixture-server" }]),
      [],
    );
    // The id happens to resolve; pricing a model running on the user's own
    // hardware at Anthropic's rate would be a lie about their electricity bill.
    expect(lookupModelMetadata("llamacpp::claude-opus-5")).not.toBeNull();
    expect(row!.pricing).toBeUndefined();
    expect(row!.contextWindow).toBeUndefined();
  });

  it("does not overwrite a live catalog that already quoted a price", () => {
    const live = { ...fluxModel("claude-opus-5", "Claude Opus 5"), preset: "openrouter" as const,
      pricing: { inputPerMillion: 1, outputPerMillion: 4, source: "https://openrouter.ai/api/v1/models", updatedAt: 7 } };
    // openai-compat is the driver an OpenRouter connection actually attaches
    // to (shared/provider-engine.ts providerEngineProtocol).
    const rows = pickerModels(
      engine([], { instanceId: "openai-compat", driverKind: "openai-compat" }),
      [connection([live], { preset: "openrouter", label: "OpenRouter" })],
    );
    expect(rows[0]!.pricing).toEqual(live.pricing);
    expect(modelPriceLabel(rows[0]!)).toBe("$$");
  });

  it("fills a connection row the provider priced at nothing", () => {
    // Only openrouter's catalog carries prices, so an Anthropic connection's
    // rows arrive exactly as bare as an engine's do.
    const bare = { ...fluxModel("claude-opus-5", "Claude Opus 5"), preset: "anthropic" as const };
    const rows = pickerModels(
      engine([]),
      [connection([bare], { preset: "anthropic", protocol: "anthropic", label: "Anthropic" })],
    );
    expect(rows[0]!.pricing?.outputPerMillion).toBe(25);
    expect(rows[0]!.pricing?.source).toBe("https://models.dev/api.json");
    expect(rows[0]!.capabilities?.tools).toBe(true);
    expect(modelPriceLabel(rows[0]!)).toBe("$$$$");
  });

  it("labels the Flux connection's bare ids instead of showing them raw", () => {
    // Sean's screenshot: the Flux connection's /v1/models rows carry no name,
    // so `flux-auto` sat in the list beside the engine catalog's "Flux Auto".
    // H145: a Flux connection also offers every shipped tier and pin; these are the two rows its list named.
    const all = pickerModels(engine([]), [connection([fluxModel("flux-auto"), fluxModel("flux-pinned-deepseek-flash-max")])]);
    const rows = all.filter(row => ["flux-auto", "flux-pinned-deepseek-flash-max"].includes(row.selection.model));
    expect(rows.map(row => row.selection.model)).toEqual(["flux-auto", "flux-pinned-deepseek-flash-max"]);
    expect(rows.map((row) => row.label)).toEqual(["Flux Auto", "Flux Pinned DeepSeek Flash Max"]);
  });
});

describe("Flux catalog rows the snapshot alone cannot label or price (1.0.1)", () => {
  it("labels and prices Haiku 5.5 and the dated Opus 4.1 id", () => {
    // The shipped pin leads the two extra rows in the provider catalog.
    const all = pickerModels(
      engine([]),
      [connection([fluxModel("claude-haiku-5-5"), fluxModel("claude-opus-4-1-20250805"), fluxModel("flux-pinned-claude-haiku-5-5")])],
    );
    const rows = all.filter(row => ["claude-haiku-5-5", "claude-opus-4-1-20250805", "flux-pinned-claude-haiku-5-5"].includes(row.selection.model));
    expect(rows.map(row => row.selection.model)).toEqual(["flux-pinned-claude-haiku-5-5", "claude-haiku-5-5", "claude-opus-4-1-20250805"]);
    expect(rows.map((row) => row.label)).toEqual(["Claude Haiku 5.5", "Claude Haiku 5.5", "Claude Opus 4.1"]);
    for (const row of rows) expect(isPriceUnknown(row)).toBe(false);
    expect(rows[1]!.pricing).toMatchObject({ inputPerMillion: 0.1, outputPerMillion: 0.5 });
    expect(rows[1]!.contextWindow).toBe(1_000_000);
    expect(rows[2]!.pricing).toMatchObject({ inputPerMillion: 15, outputPerMillion: 75 });
  });
});

describe("modelPriceLabel", () => {
  it("shows a range for Flux Auto rather than a band it cannot justify", () => {
    const rows = pickerModels(engine([{ id: "flux-auto", label: "Flux Auto" }]), []);
    expect(modelPriceLabel(rows[0]!)).toBe("$–$$$");
    expect(rows[0]!.pricing).toBeUndefined();
  });
  it("gives a pinned Flux route the real band of the model it pins", () => {
    const rows = pickerModels(engine([{ id: "flux-pinned-claude-opus-5", label: "" }]), []);
    expect(modelPriceLabel(rows[0]!)).toBe("$$$$");
  });
});

describe("orderedPickerModels puts Flux Router first", () => {
  const row = (model: string, extra: Partial<PickerModel> = {}): PickerModel => ({
    key: pickerKey({ instanceId: "e", model }),
    selection: { instanceId: "e", model },
    label: model,
    group: "Engine models",
    provider: "Claude",
    ...extra,
  });
  const auto = row("flux-auto");
  const reasoning = row("flux-reasoning");
  const viaFlux = row("claude-opus-5", { provider: "flux", group: "Flux Router" });
  const other = row("gpt-5.4");
  const starred = row("claude-sonnet-5");

  it("leads with the Flux tiers, then favourites, then the engine's models, then models bought through Flux", () => {
    // Was: flux-auto, the star, flux-reasoning, claude-opus-5, gpt-5.4. The
    // four tiers now lead together in tier order, and a model bought through a
    // Flux connection under its own name sits with the pinned routes, after
    // the engine's own models.
    const ordered = orderedPickerModels([other, starred, reasoning, viaFlux, auto], "", [starred.key], []);
    expect(ordered.map((r) => r.selection.model)).toEqual([
      "flux-auto",
      "flux-reasoning",
      "claude-sonnet-5", // starred: above the engine's models, below the tiers
      "gpt-5.4",
      "claude-opus-5", // bought through a Flux connection
    ]);
  });

  it("puts Flux above a recently used model from another provider", () => {
    const ordered = orderedPickerModels([other, reasoning], "", [], [other.key]);
    expect(ordered.map((r) => r.selection.model)).toEqual(["flux-reasoning", "gpt-5.4"]);
  });

  it("keeps a Flux row in the Flux rank even when it is also a recent", () => {
    // A row can match two rules at once. Flux must win, or a Flux model the
    // user just ran would be pushed BELOW the Flux models they have not — the
    // exact inversion this rule exists to prevent.
    const zzz = row("flux-zzz-last-by-label");
    const ordered = orderedPickerModels([zzz, reasoning], "", [], [zzz.key]);
    expect(ordered.map((r) => r.selection.model)).toEqual(["flux-reasoning", "flux-zzz-last-by-label"]);
    const recentFirst = orderedPickerModels([zzz, reasoning], "", [], [reasoning.key]);
    expect(recentFirst.map((r) => r.selection.model)).toEqual(["flux-reasoning", "flux-zzz-last-by-label"]);
  });

  it("counts both spellings of a Flux row", () => {
    expect(isFluxRouterRow(auto)).toBe(true);
    expect(isFluxRouterRow(row("flux::flux-auto"))).toBe(true);
    expect(isFluxRouterRow(viaFlux)).toBe(true);
    expect(isFluxRouterRow(other)).toBe(false);
  });

  it("still filters on the query before it orders", () => {
    expect(orderedPickerModels([auto, other], "gpt", [], []).map((r) => r.selection.model)).toEqual(["gpt-5.4"]);
  });
});

describe("how much of this repo's engine catalogs the snapshot can actually price", () => {
  // Catalog pricing witnesses from 201bf422, extended for the published 1114 additions. Measured rather
  // than asserted at 100%: this records what the matching rule really achieves
  // so a regression in it shows up as a number moving, not as a vague feeling.
  const CATALOG: Array<[string, string | undefined]> = [
    ["claude-opus-4-6-thinking", "anthropic"], ["claude-sonnet-4-6", "anthropic"],
    ["gemini-3.1-pro-high", "google"], ["gemini-3.1-pro-low", "google"],
    ["gemini-3.6-flash-high", "google"], ["gemini-3.6-flash-low", "google"], ["gemini-3.6-flash-medium", "google"],
    ["gemini-3.7-flash-high", "google"], ["gemini-3.7-flash-low", "google"], ["gemini-3.7-flash-medium", "google"],
    ["gemini-3.8-flash-high", "google"], ["gemini-3.8-flash-low", "google"], ["gemini-3.8-flash-medium", "google"],
    ["gpt-oss-120b-medium", undefined],
    ["claude-fable-5-2", "anthropic"], ["claude-fable-5-1", "anthropic"], ["claude-fable-5", "anthropic"], ["gpt-5.4", "openai"], ["sonnet", undefined],
    ["claude-haiku-4-5", "anthropic"], ["claude-opus-5", "anthropic"], ["claude-sonnet-5", "anthropic"],
    ["gpt-5.3-codex-spark", "openai"], ["gpt-5.4-mini", "openai"], ["gpt-5.5", "openai"],
    ["gpt-5.6-luna", "openai"], ["gpt-5.6-sol", "openai"], ["gpt-5.6-terra", "openai"], ["gpt-6-astra", "openai"],
    ["gpt-6.1-terra", "openai"], ["grok-build-0.1", "xai"],
    ["grok-3-mini", "xai"], ["grok-4-fast", "xai"], ["grok-4", "xai"],
    ["MiniMax-M2.7-highspeed", "minimax"], ["MiniMax-M2.7", "minimax"], ["MiniMax-M3", "minimax"], ["MiniMax-M3.1-Flash", "minimax"],
    ["llama-3.3-70b-versatile", "groq"], ["meta-llama/llama-3.3-70b-instruct", "openrouter"],
    ["flux-auto", undefined], ["flux-fast", undefined], ["flux-reasoning", undefined], ["flux-standard", undefined],
  ];

  it("resolves the engine models it can and refuses the rest out loud", () => {
    const resolved = CATALOG.filter(([id, hint]) => lookupModelMetadata(id, hint) !== null);
    const unresolved = CATALOG.filter(([id, hint]) => lookupModelMetadata(id, hint) === null).map(([id]) => id);
    // MAIN RULING 1114-MODELS-FRESH: the authorized snapshot refresh now prices
    // Fable 5.2, Terra and MiniMax M3.1 Flash. Keep all catalog witnesses.
    expect(resolved.length).toBe(35);
    // MAIN RULING 1114-MODELS-FRESH: all nine original misses remain explicit.
    expect(unresolved).toEqual([
      "gemini-3.1-pro-high", "gemini-3.1-pro-low", "gpt-oss-120b-medium", "sonnet", "grok-4-fast",
      "flux-auto", "flux-fast", "flux-reasoning", "flux-standard",
    ]);
  });

  it("prices Flux Router's pinned catalogue by stripping the route prefix", () => {
    // The point of the whole pinned rule: Flux Router is what Sean steers
    // users to, and its rows showed nothing at all. Every id here is one this
    // repository actually contains; no id was invented.
    expect(lookupModelMetadata("flux-pinned-claude-opus-5")).toMatchObject({
      provider: "anthropic", modelId: "claude-opus-5", tier: "normalised",
    });
    expect(lookupModelMetadata("flux-pinned-gpt-5")).toMatchObject({ provider: "openai", modelId: "gpt-5" });
    // Flux's own names for its pinned tiers are not upstream ids, so they are
    // refused rather than approximated.
    expect(lookupModelMetadata("flux-pinned-glm-5-3")).toBeNull();
    expect(lookupModelMetadata("flux-pinned-deepseek-flash-max")).toBeNull();
  });

  it("never prices a Flux id that is not a pinned model", () => {
    // flux-voice and flux-image are not chat models at all; the four tiers are
    // routes. Force-matching any of them onto a concrete model would put a
    // confident band on something that has none.
    for (const id of ["flux-voice", "flux-image", "flux-auto", "flux-fast", "flux-reasoning", "flux-standard", "flux::flux-auto"]) {
      expect(lookupModelMetadata(id), id).toBeNull();
    }
  });

  it("settles a reseller disagreement on the vendor's own rate", () => {
    // claude-opus-5 is quoted by dozens of gateways. Anthropic's number is the
    // canonical one; an average or a first-seen would be a different model's
    // price wearing this one's name.
    const match = lookupModelMetadata("claude-opus-5");
    expect(match?.provider).toBe("anthropic");
    expect(match?.metadata.outputPerMillion).toBe(25);
  });

  it("reads as unknown, not as cheap, when nothing resolves", () => {
    const [row] = pickerModels(engine([{ id: "nobody-sells-this-model", label: "Mystery" }]), []);
    expect(row!.pricing).toBeUndefined();
    expect(modelPriceLabel(row!)).toBe(PRICE_UNKNOWN);
    expect(isPriceUnknown(row!)).toBe(true);
    // and a real band is never mistaken for it
    const [priced] = pickerModels(engine([{ id: "claude-opus-5", label: "Claude Opus 5" }]), []);
    expect(isPriceUnknown(priced!)).toBe(false);
    // nor is the Flux Auto range
    const [auto] = pickerModels(engine([{ id: "flux-auto", label: "Flux Auto" }]), []);
    expect(isPriceUnknown(auto!)).toBe(false);
  });
});

it.each(["gpt-5.6-sol", "gpt-5.6"])("the OpenAI picker price for %s agrees with the published Sol rate", id => {
  const options = [{ id, label: id, provider: "openai" }];
  const [sol] = pickerModels(engine(options, { instanceId: "codex", driverKind: "codex" }), []);
  expect(sol?.pricing).toMatchObject({ inputPerMillion: 5, outputPerMillion: 30 });
  expect(dollarOfTokens(sol?.pricing)).toBe("$1 ≈ 33K output tokens");
});
