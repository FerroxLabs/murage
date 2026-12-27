// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The dates of shared/model-shutdowns.ts against every OpenAI model Murage names itself. No network: when a day comes close this file
// fails, and someone moves the name before a person meets a dead model.
import { expect, it } from "vitest";
import { DEFAULT_CHECKER_MODELS } from "../server/browser-action-checker-connection.ts";
import { ImageGenerationService } from "../server/image-generation.ts";
import { FLUX_PINNED_LEARNING_MODEL } from "../server/memory/extraction-outcomes.ts";
import { vapiAssistantBody } from "../server/phone-calls/vapi-adapter.ts";
import { defaultSettings } from "../server/phone-calls/settings.ts";
import { VOICE_PLAN_MODELS } from "../server/voice/voice-routes.ts";
import { FLUX_PINNED_MODELS } from "./flux-models.ts";
import { OPENAI_IMAGE_DEFAULT, OPENAI_IMAGE_MODELS } from "./image-capabilities.ts";
import { FLUX_PIN_BACKING, MODEL_SHUTDOWNS, currentModel, isShutDownModel, modelShutdown, shutDownModelLine } from "./model-shutdowns.ts";

const DAY = 86_400_000;
const WARN_DAYS = 30;
const imageDefaults = new ImageGenerationService({ connectionIds: () => ["openai", "openrouter"], resolveConnection: id => ({ id, provider: id as "openai", apiKey: "fixture", revision: "r1" }) })
  .listConnections().map(connection => connection.defaultModel!);
const phoneModel = (vapiAssistantBody({ number: 1, settings: defaultSettings("number-1", "Sam"), state: "pending" }).model as { model: string }).model;
/** Where Murage names a model: a list a person picks from, a default, or a fixed choice. A Flux pin counts as the model Flux sends for it. */
const LISTED: ReadonlyArray<readonly [string, string]> = [
  ...OPENAI_IMAGE_MODELS.map(id => ["image list", id] as const),
  ...imageDefaults.map(id => ["image default", id] as const),
  ...VOICE_PLAN_MODELS.map(id => ["voice", id] as const),
  ["phone calls", phoneModel],
  ...[...FLUX_PINNED_MODELS, FLUX_PINNED_LEARNING_MODEL, ...Object.values(DEFAULT_CHECKER_MODELS)].map(id => ["Flux pin", FLUX_PIN_BACKING[id] ?? id] as const),
];
const endingSoon = (now: number) => LISTED.flatMap(([where, id]) => {
  const row = modelShutdown(id);
  return row && !row.handover && Date.parse(`${row.on}T00:00:00Z`) - now < WARN_DAYS * DAY ? [`${where}: ${id} ends ${row.on}, move it to ${row.next}`] : [];
});

it("no model Murage names is gone or ends within 30 days", () => {
  expect(endingSoon(Date.now())).toEqual([]);
});

it("the check above fires 30 days ahead, for the list, the pins and the voices", () => {
  expect(endingSoon(Date.parse("2027-01-11T00:00:00Z"))).toEqual([]);
  expect(endingSoon(Date.parse("2027-01-12T00:00:00Z"))).toEqual(["image list: gpt-image-2 ends 2027-02-10, move it to gpt-image-2.6-flare", "image list: gpt-image-2-2026-04-21 ends 2027-02-10, move it to gpt-image-2.6-flare"]);
  const march = endingSoon(Date.parse("2027-03-20T00:00:00Z")).join("\n");
  expect(march).toContain("Flux pin: gpt-5.4-nano ends 2027-04-01");
  expect(march).toContain("voice: gpt-4o-mini-transcribe");
});

it("every row is a real day, and its successor is not itself in the table; a row without one says what serves instead", () => {
  for (const [id, row] of Object.entries(MODEL_SHUTDOWNS)) {
    expect(new Date(`${row.on}T00:00:00Z`).toISOString().slice(0, 10), id).toBe(row.on);
    if (row.next) expect(MODEL_SHUTDOWNS[row.next], id).toBeUndefined();
    else expect(row.handover, id).toBeTruthy();
  }
  expect(OPENAI_IMAGE_MODELS).toContain(OPENAI_IMAGE_DEFAULT);
});

it("a name stays itself until its day, then reads as its successor in the same form", () => {
  const before = Date.parse("2027-02-09T23:59:59Z"), after = Date.parse("2027-02-10T00:00:00Z");
  expect(currentModel("gpt-image-2", before)).toBe("gpt-image-2");
  expect(currentModel("gpt-image-2", after)).toBe("gpt-image-2.6-flare");
  expect(currentModel("openai/gpt-image-2", after)).toBe("openai/gpt-image-2.6-flare");
  expect(currentModel("gpt-5-2025-08-07", after)).toBe("gpt-6.2-sol");
  expect(currentModel("gpt-4o-mini-tts", after)).toBe("gpt-4o-mini-tts");
  for (const other of ["gpt-5.4", "flux-pinned-gpt-5", "azure/gpt-5", "gpt-5-custom", "constructor"]) expect(isShutDownModel(other, after), other).toBe(false);
});

it("a dated name keeps its own day where OpenAI gave it one", () => {
  const ends = (id: string, day: string) => {
    expect(isShutDownModel(id, Date.parse(`${day}T00:00:00Z`) - 1), id).toBe(false);
    expect(isShutDownModel(id, Date.parse(`${day}T00:00:00Z`)), id).toBe(true);
  };
  ends("gpt-4o-2024-05-13", "2026-10-23");
  ends("openai/gpt-4o-2024-05-13", "2026-10-23");
  ends("gpt-4o-mini-transcribe-2025-03-20", "2027-01-20");
  ends("gpt-4o-2024-08-06", "2027-01-14");
  ends("gpt-4o-mini-transcribe-2025-12-15", "2027-02-26");
  ends("devstral-small-latest", "2026-03-31");
  ends("labs-devstral-small-2512", "2026-03-31");
  ends("codestral-2501", "2025-11-30");
});

it("the line for a bot on an ended model names the successor only when the connection offers it", () => {
  expect(shutDownModelLine("gpt-5", new Set(["gpt-6.2-sol"]))).toBe("OpenAI has ended gpt-5, so nothing was sent: pick gpt-6.2-sol, its successor on the same connection, to go on.");
  expect(shutDownModelLine("gpt-5", new Set())).toBe("OpenAI has ended gpt-5, so nothing was sent: pick another model to go on.");
});
