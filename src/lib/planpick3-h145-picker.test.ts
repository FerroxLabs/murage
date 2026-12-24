// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H145 witness (d), MAIN ruling 2026-12-13 item 2: the picker always shows every Flux tier and every pinned model on a Flux
// connection, from the list Murage ships, whatever the connection's fetched catalog says: failed, partial (206 or has_more), stale
// after an upgrade, or a free plan's two models. Flux judges a pick itself (planpick3-h145-api.test.ts).
// Owner: this lane (cl-planpick3) owns the picker side; the Flux router owns the 402 premium_locked side.
import { beforeAll, describe, expect, it } from "vitest";
import { pickerModels, type PickerEngine } from "./provider-model-picker";
import { preloadModelMetadata } from "./model-metadata";
import type { PublicProviderConnection, ProviderModel } from "../../shared/provider-connections";
import { FLUX_PINNED_MODELS, FLUX_RETIRED_MODELS, FLUX_SHIPPED_MODELS, FLUX_TIER_IDS } from "../../shared/flux-models";

beforeAll(() => preloadModelMetadata());

// The tiers and a sample of pins, spelled out so a shipped list that shrank would fail here too.
const MUST_SHOW = ["flux-auto", "flux-fast", "flux-standard", "flux-reasoning", "flux-pinned-claude-opus-5-5", "flux-pinned-gpt-6-2-sol", "flux-pinned-gemini-4-neon"];

const engine: PickerEngine = { instanceId: "openai-compat", driverKind: "openai-compat", displayName: "OpenAI-compatible", snapshot: { state: "available", authenticated: true }, models: { default: "", options: [] } };
const row = (id: string, extra: Partial<ProviderModel> = {}) => ({ connectionId: "flux-account", preset: "flux" as const, id, label: id, enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"], ...extra }) as ProviderModel;
function flux(catalog: Partial<PublicProviderConnection["catalog"]>): PublicProviderConnection {
  return { id: "flux-account", preset: "flux", label: "Flux Router", enabled: true, configured: true, revision: "r1", baseUrl: "https://api.fluxrouter.ai/v1", protocol: "openai", state: "catalog-ready",
    catalog: { connectionId: "flux-account", fetchedAt: 1000, stale: false, assurance: "catalog-only", models: [], ...catalog } } as PublicProviderConnection;
}
const shown = (connection: PublicProviderConnection) => pickerModels(engine, [connection]).filter(r => r.selection.connectionId === "flux-account").map(r => r.selection.model);

const CATALOGS: Array<[string, Partial<PublicProviderConnection["catalog"]>]> = [
  ["paid home, catalog ok (every shipped row listed)", { models: FLUX_SHIPPED_MODELS.map(id => row(id)) }],
  ["paid home, catalog empty", { models: [] }],
  ["free home (Auto and Fast listed)", { models: [row("flux-auto"), row("flux-fast")] }],
  ["downgraded headless home (stale free list, fetch failed since)", { stale: true, error: { code: "unreachable", message: "Flux did not answer" } as never, models: [row("flux-auto"), row("flux-fast")] }],
  ["failed (error, no rows)", { fetchedAt: undefined, error: { code: "unreachable", message: "Flux did not answer" } as never, models: [] }],
  ["partial 206 / has_more first page (Auto and Fast only)", { models: [row("flux-auto"), row("flux-fast")] }],
  ["stale free list after an upgrade", { stale: true, models: [row("flux-auto"), row("flux-fast")] }],
  ["never fetched", { fetchedAt: undefined, models: [] }],
  ["rows marked disabled or not chat-capable", { models: [row("flux-standard", { enabled: false }), row("flux-reasoning", { chatEligible: false, capabilities: { chat: false } })] }],
];

describe("H145 (d): every tier and every pin, whatever the catalog", () => {
  it.each(CATALOGS)("%s", (_name, catalog) => {
    const models = shown(flux(catalog));
    for (const id of MUST_SHOW) expect(models, id).toContain(id);
    for (const id of FLUX_SHIPPED_MODELS) expect(models, id).toContain(id);
    // tiers lead, in picker order, then the pins
    expect(models.slice(0, FLUX_TIER_IDS.length)).toEqual([...FLUX_TIER_IDS]);
  });

  it("the shipped list holds the four tiers and the router's pins, never a live answer", () => {
    expect(FLUX_TIER_IDS).toEqual(["flux-auto", "flux-reasoning", "flux-standard", "flux-fast"]);
    // a pin leaves the offered list only by being named as retired (r245)
    expect(FLUX_PINNED_MODELS.length + FLUX_RETIRED_MODELS.length).toBeGreaterThanOrEqual(90);
    // eight of the ten retired ids were offered pins before, so the old floor of 90 becomes 82
    expect(FLUX_PINNED_MODELS.length).toBeGreaterThanOrEqual(82);
    expect(FLUX_PINNED_MODELS.every(id => id.startsWith("flux-pinned-"))).toBe(true);
    expect(new Set(FLUX_SHIPPED_MODELS).size).toBe(FLUX_SHIPPED_MODELS.length);
  });

  it("a live catalog only adds rows (a model the shipped list lacks still shows once)", () => {
    const models = shown(flux({ models: [row("flux-auto"), row("flux-pinned-brand-new-model")] }));
    expect(models).toContain("flux-pinned-brand-new-model");
    expect(models.filter(id => id === "flux-auto")).toHaveLength(1);
    expect(models.length).toBe(FLUX_SHIPPED_MODELS.length + 1);
  });
});
