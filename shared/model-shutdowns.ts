// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The day OpenAI's own API stops answering for a model, and the model to use after it. One table for every place that names one.
// Source: OpenAI's deprecations page (developers.openai.com/api/docs/deprecations.md, read 2026-12-25). A name keeps working until its
// day, so nothing is moved early. The dates hold for OpenAI's API and for a gateway's `openai/` ids; Copilot, Azure and the other
// engines keep their own schedules.
//
// model-shutdowns.test.ts fails when a model Murage still names is less than 30 days from its day.

import { settingsPath } from "./setting-ref.ts";

export interface ModelShutdown {
  /** The last day, as a UTC date: from its first minute the model counts as gone. */
  on: string;
  /** The model that takes its place on the same request. Null when OpenAI has none there. */
  next: string | null;
  /** Only with `next: null`: what serves the person instead, already built and tested. */
  handover?: string;
  /** Who ended it, where that is not OpenAI. */
  maker?: string;
  /** The successor's price is higher. Absent: the same, lower or not published. */
  dearer?: true;
}

const IMAGE_NEXT = "gpt-image-2.6-flare";
const NO_SPEECH_SUCCESSOR = "Flux's voices, else the computer's own voice (server/tts/index.ts)";
const shutdown = (on: string, next: string | null, handover?: string): ModelShutdown => ({ on, next, ...(handover ? { handover } : {}) });
const MISTRAL = (on: string): ModelShutdown => ({ on, next: null, handover: "the owner picks another model of the connection", maker: "Mistral" });

export const MODEL_SHUTDOWNS: Readonly<Record<string, ModelShutdown>> = Object.freeze({
  "gpt-image-1": shutdown("2026-10-23", IMAGE_NEXT),
  "gpt-image-1-mini": { ...shutdown("2026-12-01", IMAGE_NEXT), dearer: true },
  "gpt-image-1.5": shutdown("2026-12-01", IMAGE_NEXT),
  "chatgpt-image-latest": shutdown("2026-12-01", IMAGE_NEXT),
  "gpt-image-2": shutdown("2027-02-10", IMAGE_NEXT),
  "gpt-image-2-2026-04-21": shutdown("2027-02-10", IMAGE_NEXT),
  "gpt-5": shutdown("2026-12-11", "gpt-6.2-sol"),
  "gpt-5-mini": shutdown("2026-12-11", "gpt-6.1-terra"),
  "gpt-5-nano": shutdown("2026-12-11", "gpt-6-luna"),
  "gpt-5-pro": shutdown("2026-12-11", "gpt-6.2-sol"),
  "gpt-4o-2024-05-13": shutdown("2026-10-23", "gpt-5.6-sol"),
  "gpt-4o": shutdown("2027-01-14", "gpt-6-luna"),
  "gpt-4o-mini": shutdown("2027-01-14", "gpt-6-luna"),
  "gpt-4.1": shutdown("2027-01-14", "gpt-6-luna"),
  "gpt-4.1-mini": shutdown("2027-01-14", "gpt-6-luna"),
  "gpt-5.1": shutdown("2027-04-01", "gpt-6.2-sol"),
  "gpt-5.3-codex": shutdown("2027-04-01", "gpt-6.2-sol"),
  "gpt-5.4-nano": shutdown("2027-04-01", "gpt-6-luna"),
  // OpenAI names a Realtime model here, which cannot answer /v1/audio/speech and may not read a text word for word.
  "tts-1": shutdown("2027-01-06", null, NO_SPEECH_SUCCESSOR),
  "tts-1-hd": shutdown("2027-01-06", null, NO_SPEECH_SUCCESSOR),
  "gpt-4o-mini-tts": shutdown("2027-01-06", null, NO_SPEECH_SUCCESSOR),
  "whisper-1": shutdown("2027-02-26", "gpt-transcribe"),
  "gpt-4o-transcribe": shutdown("2027-02-26", "gpt-transcribe"),
  "gpt-4o-mini-transcribe": { ...shutdown("2027-02-26", "gpt-transcribe"), dearer: true },
  "gpt-4o-mini-transcribe-2025-03-20": { ...shutdown("2027-01-20", "gpt-transcribe"), dearer: true },
  // On an own Mistral key (docs.mistral.ai, models overview, read 2026-12-26). Prices differ, so no successor is named.
  "codestral-2508": MISTRAL("2026-12-31"), "codestral-latest": MISTRAL("2026-12-31"),
  "devstral-2512": MISTRAL("2026-07-31"), "devstral-latest": MISTRAL("2026-07-31"), "devstral-medium-latest": MISTRAL("2026-07-31"),
  "devstral-medium-2507": MISTRAL("2026-05-31"), "devstral-small-2507": MISTRAL("2026-05-31"),
  "labs-devstral-small-2512": MISTRAL("2026-03-31"), "devstral-small-latest": MISTRAL("2026-03-31"), "codestral-2501": MISTRAL("2025-11-30"),
});

/** What Flux sends for its older OpenAI pins (Flux, 2026-12-25). The pins keep their names; the model behind them has its own day. */
export const FLUX_PIN_BACKING: Readonly<Record<string, string>> = Object.freeze({
  "flux-pinned-gpt-5": "gpt-5.4",
  "flux-pinned-gpt-5-mini": "gpt-5.4-mini",
  "flux-pinned-gpt-5-nano": "gpt-5.4-nano",
});

const GATEWAY_PREFIX = "openai/";

/** The table's row for an OpenAI id, bare, dated (`gpt-5-2025-08-07`) or behind a gateway's `openai/`. A dated name with a row of its own
 *  keeps its own day; any other goes with the plain name. */
export function modelShutdown(id: string | null | undefined): ModelShutdown | null {
  if (typeof id !== "string") return null;
  const bare = id.startsWith(GATEWAY_PREFIX) ? id.slice(GATEWAY_PREFIX.length) : id;
  for (const name of [bare, bare.replace(/-\d{4}-\d{2}-\d{2}$/, "")]) if (Object.hasOwn(MODEL_SHUTDOWNS, name)) return MODEL_SHUTDOWNS[name]!;
  return null;
}

/** OpenAI no longer answers for this model. */
export function isShutDownModel(id: string | null | undefined, now = Date.now()): boolean {
  const row = modelShutdown(id);
  return row !== null && now >= Date.parse(`${row.on}T00:00:00Z`);
}

/** The model to ask for today: the id itself while it is served, else its successor in the same form. For a name Murage itself fixed, or to
 *  name the successor to the owner; a model the owner chose is never sent as another (who pays, what it costs and who reads it are theirs). */
export function currentModel(id: string, now = Date.now()): string {
  const row = isShutDownModel(id, now) ? modelShutdown(id) : null;
  return row?.next ? `${id.startsWith(GATEWAY_PREFIX) ? GATEWAY_PREFIX : ""}${row.next}` : id;
}

/** What a chat, routine or bot saved on an ended model is told. The successor is named only when this connection offers it. */
export function shutDownModelLine(id: string, offered: ReadonlySet<string>): string {
  const next = currentModel(id);
  return `${modelShutdown(id)?.maker ?? "OpenAI"} has ended ${id}, so nothing was sent: pick ${next !== id && offered.has(next) ? `${next}, its successor on the same connection,` : "another model"} to go on.`;
}

/** The same for a picture model. A price OpenAI no longer publishes for the old model is not guessed. */
export function shutDownImageLine(id: string): string {
  return `OpenAI has ended ${id}, so nothing was sent: choose its successor ${currentModel(id)} in ${settingsPath("Images")} to go on; ${modelShutdown(id)?.dearer ? "it costs more" : "its price may differ"}.`;
}

/** Flux's own picture models with a last day (Flux, 2026-12-26). Unlike OpenAI's, a choice of one moves by itself: same connection, same
 *  payer, and Settings says so. Flux's gpt-image-2 names (flux-image-gpt2 and flux-image-gpt2-low) end on 2027-02-10 with the OpenAI model
 *  behind them; they stay until then. */
const FLUX_IMAGE_ENDS: Readonly<Record<string, ModelShutdown & { next: string }>> = Object.freeze({
  "flux-image-fast": { on: "2027-01-04", next: "flux-image", dearer: true },
  "flux-image-flux": { on: "2027-01-04", next: "flux-image", dearer: true },
});
/** A model with a last day here: no longer offered, though a saved choice works until that day. */
export const isEndingFluxImage = (id: string): boolean => Object.hasOwn(FLUX_IMAGE_ENDS, id);
/** The Flux picture model to ask for today. */
export function currentFluxImage(id: string, now = Date.now()): string {
  return isEndingFluxImage(id) && now >= Date.parse(`${FLUX_IMAGE_ENDS[id]!.on}T00:00:00Z`) ? FLUX_IMAGE_ENDS[id]!.next : id;
}
/** Only a known price increase also goes to Needs you. */
export function fluxImageEndLine(id: string, label: (id: string) => string, place: "settings" | "inbox", locale: string,
  text: (key: `settings.images.${"ends" | "ended" | "more" | "mayDiffer" | "chooseHere"}`, values?: Record<string, string>) => string): string | undefined {
  if (!isEndingFluxImage(id)) return undefined;
  const { on, next, dearer } = FLUX_IMAGE_ENDS[id]!;
  if (place === "inbox" && !dearer) return undefined;
  const date = new Date(on).toLocaleDateString(locale, { dateStyle: "long", timeZone: "UTC" });
  const change = text(currentFluxImage(id) === id ? "settings.images.ends" : "settings.images.ended",
    { model: label(id), date, next: `${label(next)} (${next})` });
  const price = text(dearer ? "settings.images.more" : "settings.images.mayDiffer");
  return place === "settings" ? `${change} ${price} ${text("settings.images.chooseHere")}` : `${change} ${price}`;
}
