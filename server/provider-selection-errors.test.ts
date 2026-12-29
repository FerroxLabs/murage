import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { isShippedFluxModel } from "../shared/flux-models.ts";
import { retiredAnthropicReplacement } from "../shared/retired-anthropic-models.ts";
import { isShutDownModel, shutDownModelLine } from "../shared/model-shutdowns.ts";

function fixture(models: Record<string, unknown>[], extra = {}, preset = "flux", selected = "selected-pin") {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const match = source.match(/function selectedProviderRoute\(selection: ModelSelection, driverKind: string, options: \{[^}]*\} = \{\}\): ProviderTurnRoute \| undefined \{([\s\S]*?)\n\}/);
  expect(match).not.toBeNull();
  const connection = { id: "fixture", enabled: true, preset, protocol: "openai", baseUrl: "https://fixture.invalid/v1", key: "FAKE_PRIVATE_ONLY", revision: "r1" };
  const getCatalog = vi.fn(() => ({ models, stale: false, ...extra }));
  const validate = vi.fn();
  // A pasted-key connection: the plan sign-in branch (modelSignIns) stays out of it.
  const modelSignIns = { info: () => undefined, has: () => false };
  const route = new Function("selection", "driverKind", "options", "providerConnections", "providerEngineProtocol", "validateProviderTurnRoute", "modelSignIns", "isShutDownModel", "shutDownModelLine", "retiredAnthropicReplacement", "isShippedFluxModel", match![1]);
  const run = () => route({ connectionId: "fixture", model: selected }, "claude", {}, { resolve: () => connection, getCatalog }, () => "openai", validate, modelSignIns, isShutDownModel, shutDownModelLine, retiredAnthropicReplacement, isShippedFluxModel);
  return { run, validate, connection };
}

it.each([
  [[], {}, "not listed"],
  [[], { stale: true }, "could not be confirmed"],
  [[], { error: { code: "offline", message: "PRIVATE_PROVIDER_BODY" } }, "could not be confirmed"],
  [[{ id: "selected-pin", enabled: false, chatEligible: true, capabilities: { chat: true } }], {}, "disabled"],
  [[{ id: "selected-pin", enabled: true, chatEligible: false, capabilities: { chat: false } }], {}, "does not identify"],
] as const)("classifies selected model refusal without changing routes (%s)", (models, extra, reason) => {
  const f = fixture([...models], extra);
  let failure: unknown;
  try { f.run(); } catch (error) { failure = error; }
  expect(failure).toMatchObject({ status: 409, message: expect.stringContaining(reason) });
  expect(String(failure)).not.toMatch(/FAKE_PRIVATE_ONLY|PRIVATE_PROVIDER_BODY/);
  expect(f.validate).not.toHaveBeenCalled();
});

it("keeps the exact eligible selection using last-good metadata after a refresh failure", () => {
  const f = fixture([{ id: "selected-pin", enabled: true, chatEligible: true, capabilities: { chat: true } }], { stale: true, error: { code: "offline" } });
  expect(f.run()).toEqual({ connectionId: "fixture", preset: "flux", protocol: "openai", baseUrl: f.connection.baseUrl, apiKey: f.connection.key, model: "selected-pin", revision: "r1" });
  expect(f.validate).toHaveBeenCalledOnce();
});

const listed = (id: string) => ({ id, enabled: true, chatEligible: true, capabilities: { chat: true } });
// A chat, a routine and a bot all take this road before anything is sent.
it.each([
  ["openai", "gpt-5", [listed("gpt-6.2-sol")], {}, "OpenAI has ended gpt-5, so nothing was sent: pick gpt-6.2-sol, its successor on the same connection, to go on."],
  ["openai", "gpt-5-mini", [listed("gpt-5-mini"), listed("gpt-6.1-terra")], { stale: true }, "OpenAI has ended gpt-5-mini, so nothing was sent: pick gpt-6.1-terra, its successor on the same connection, to go on."],
  ["openrouter", "openai/gpt-5-nano", [], {}, "OpenAI has ended openai/gpt-5-nano, so nothing was sent: pick another model to go on."],
  ["mistral", "devstral-medium-2507", [], {}, "Mistral has ended devstral-medium-2507, so nothing was sent: pick another model to go on."],
  ["mistral", "devstral-medium-2507", [listed("devstral-medium-2507")], { stale: true }, "Mistral has ended devstral-medium-2507, so nothing was sent: pick another model to go on."],
  ["mistral", "devstral-medium-2507", [{ ...listed("devstral-medium-2507"), enabled: false }], {}, "Mistral has ended devstral-medium-2507, so nothing was sent: pick another model to go on."],
  ["mistral", "devstral-medium-2507", [{ ...listed("devstral-medium-2507"), chatEligible: false }], {}, "Mistral has ended devstral-medium-2507, so nothing was sent: pick another model to go on."],
  ["mistral", "devstral-medium-2507", [{ ...listed("devstral-medium-2507"), capabilities: { chat: false } }], {}, "Mistral has ended devstral-medium-2507, so nothing was sent: pick another model to go on."],
  ["mistral", "devstral-small-latest", [], {}, "Mistral has ended devstral-small-latest, so nothing was sent: pick another model to go on."],
  ["mistral", "labs-devstral-small-2512", [], {}, "Mistral has ended labs-devstral-small-2512, so nothing was sent: pick another model to go on."],
  ["mistral", "codestral-2501", [], {}, "Mistral has ended codestral-2501, so nothing was sent: pick another model to go on."],
  ["openai", "gpt-5", [{ ...listed("gpt-5"), enabled: false }], {}, "OpenAI has ended gpt-5, so nothing was sent: pick another model to go on."],
] as const)("a selection on a model %s ended (%s) is told so and offered the successor", (preset, model, models, extra, line) => {
  const f = fixture([...models], extra, preset, model);
  let failure: unknown;
  try { f.run(); } catch (error) { failure = error; }
  expect(failure).toMatchObject({ status: 409, code: "ended", message: line });
  expect(f.validate).not.toHaveBeenCalled();
});
it("a fresh list that still offers the model is believed over the date, and another provider's own gpt-5 is left alone", () => {
  expect(fixture([listed("gpt-5")], {}, "openai", "gpt-5").run()).toMatchObject({ model: "gpt-5" });
  expect(fixture([listed("devstral-medium-2507")], {}, "mistral", "devstral-medium-2507").run()).toMatchObject({ model: "devstral-medium-2507" });
  expect(fixture([listed("mistral-large-latest")], { stale: true }, "mistral", "mistral-large-latest").run()).toMatchObject({ model: "mistral-large-latest" });
  // OpenRouter may still serve it from another host: a list that is only a day old is no proof that it ended.
  expect(fixture([listed("openai/gpt-5")], { stale: true }, "openrouter", "openai/gpt-5").run()).toMatchObject({ model: "openai/gpt-5" });
  expect(() => fixture([], {}, "azure", "gpt-5").run()).toThrow("not listed for this connection");
});
