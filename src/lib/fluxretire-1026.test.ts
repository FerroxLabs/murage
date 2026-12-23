// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING r245: the pins Flux stops serving about 2026-12-28 are offered nowhere, whatever a fetched list says, and a pick saved
// on one keeps its name. The refusal itself: server/fluxretire-1026-api.test.ts and the driver tests.
import { beforeAll, describe, expect, it } from "vitest";
import { filterFluxRows } from "../../server/flux-surface";
import { STATIC_FUIGO_MODELS } from "../../server/drivers/acp/fuigo";
import shippedModels from "../../shared/shipped-models.json" with { type: "json" };
import knownModels from "../../shared/known-models.json" with { type: "json" };
import { catalogModelLabel, setKnownModelIds } from "../../shared/catalog-model-label";
import { FLUX_SHIPPED_MODELS, isShippedFluxModel } from "../../shared/flux-models";
import type { ProviderModel, PublicProviderConnection } from "../../shared/provider-connections";
import { backupModelOptions } from "../components/ThreadFollowControls";
import { preloadModelMetadata } from "./model-metadata";
import { pickerModels, unavailableSelectionLabel, type PickerEngine } from "./provider-model-picker";

// Spelled out from the ruling, not read from the list under test.
const REPLACED: Array<[string, string | null]> = [
  ["flux-pinned-kimi-k2-6", "flux-pinned-kimi-k3-1"], ["flux-pinned-kimi-k2-5", "flux-pinned-kimi-k3-1"],
  ["flux-pinned-kimi-k2-groq", "flux-pinned-kimi-k3-1"], ["flux-pinned-kimi-k2-7-code", "flux-pinned-kimi-k3-1"],
  ["flux-pinned-kimi-k2-7-code-highspeed", "flux-pinned-kimi-k3-1-highspeed"],
  ["flux-pinned-qwen3-coder-plus", "flux-pinned-qwen3-7-plus"], ["flux-pinned-qwen-3-coder-cerebras", "flux-pinned-qwen3-7-plus"],
  ["flux-pinned-qwen3-max", "flux-pinned-qwen4-max"], ["flux-pinned-codestral", "flux-pinned-mistral-small"],
  ["flux-pinned-devstral-medium", null],
];
const RETIRED = REPLACED.map(([id]) => id);
const none = (ids: readonly string[]) => expect(ids.filter(id => RETIRED.some(old => id.endsWith(old)))).toEqual([]);

const engine: PickerEngine = { instanceId: "openai-compat", driverKind: "openai-compat", displayName: "OpenAI-compatible", snapshot: { state: "available", authenticated: true }, models: { default: "", options: [] } };
const row = (id: string) => ({ connectionId: "flux-account", preset: "flux" as const, id, label: id, enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"] }) as ProviderModel;
const flux = (models: ProviderModel[]) => ({ id: "flux-account", preset: "flux", label: "Flux Router", enabled: true, configured: true, revision: "r1", baseUrl: "https://api.fluxrouter.ai/v1", protocol: "openai", state: "catalog-ready",
  catalog: { connectionId: "flux-account", fetchedAt: 1000, stale: false, assurance: "catalog-only", models } }) as PublicProviderConnection;
const offered = (models: ProviderModel[]) => pickerModels(engine, [flux(models)]).map(r => r.selection.model);

beforeAll(async () => { await preloadModelMetadata(); setKnownModelIds(knownModels.ids, shippedModels); });

describe("Flux pins that end in December are not offered", () => {
  it("picker: the built-in list alone", () => none(offered([])));
  it("picker: a fetched list that still names every one adds none back, and still adds a new model", () => {
    const models = offered([...RETIRED, "flux-pinned-brand-new"].map(row));
    none(models);
    expect(models).toContain("flux-pinned-brand-new");
  });
  it("Fuigo's built-in list, and the published catalogue of a live list that still names them", () => {
    none(STATIC_FUIGO_MODELS.options.map(o => o.id));
    const env = { FLUX_API_KEY: `sk-flux-A${"a".repeat(43)}` };
    const published = filterFluxRows({ default: RETIRED[0]!, options: ["flux-auto", ...RETIRED].map(id => ({ id, label: id })) }, "fuigoAgent", env);
    expect(published).toEqual({ default: "flux-auto", options: [{ id: "flux-auto", label: "flux-auto" }] });
  });
  it("shipped-models.json: neither the pins nor any engine's rows", () => {
    none(shippedModels.pins);
    none(Object.values(shippedModels.drivers).flatMap(options => Object.keys(options)));
  });
  it("every replacement Flux names is offered", () => {
    for (const [, next] of REPLACED) if (next) expect(FLUX_SHIPPED_MODELS, next).toContain(next);
  });
});

describe("a pick saved on one stays recognised", () => {
  it.each(RETIRED)("%s", id => {
    expect(isShippedFluxModel(id)).toBe(true);
    // the chat's model label and the picker's chip name it, never "Custom model" or the raw id
    expect(catalogModelLabel(id)).not.toBe("Custom model");
    expect(unavailableSelectionLabel(id)).not.toBe(id);
    // a saved backup stays first and selected
    expect(backupModelOptions({ models: { options: [{ id: "flux-auto", label: "Flux Auto" }] } }, id)[0]).toMatchObject({ id, label: unavailableSelectionLabel(id) });
  });
});
