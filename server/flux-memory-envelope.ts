// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Flux memory envelope, on the LIVE Flux contract (MAIN-RULING board :12391, answering CONTRACT-REQ :10208). On a Flux-routed
// owner turn with a Flux key, "Use Flux memory" on and a proven read space, Murage sends the read header plus request metadata
//   flux_memory: { enabled: true, request_id, new_message_indices: [...], required: false }
// and nothing else (Flux answers 422 to mode / fallback_recall). required:false: a Flux memory failure never fails the turn.
// Flux answers with a receipt (the x-flux-memory-receipt JSON header on a plain answer, a final flux_memory chunk on a stream);
// there is no x-flux-memory response header. Flux injects ONE quoted-evidence message itself when it recalls: Murage never adds
// a copy of it. Fallback, fail-closed: Murage's own recall stays in the prompt on every turn, because the receipt that says whether
// Flux recalled arrives only with the answer (a turn sent without it could not be given it back); the receipt is recorded per turn.
// Local memory itself is always on and has no switch. This file is pure: the wire (drivers) and the decision point
// (harness/memory-adapter.ts) call into it.
import { fluxExternalMemoryOn, isFluxUrl } from "./flux-memory-headers.ts";

/** Flux's receipt on a non-streamed answer (JSON). A streamed answer carries it as a final chunk's `flux_memory` field. */
export const FLUX_MEMORY_RECEIPT_HEADER = "x-flux-memory-receipt";
const FLUX_RECEIPT_MAX_BYTES = 16384;

export interface FluxMemoryEnvelope { enabled: true; request_id: string; new_message_indices: number[]; required: false }
export type FluxMemorySource = "flux" | "fallback" | "none";
export interface FluxMemoryReport { source: FluxMemorySource; reason?: string }

/** First-run disclosure line and privacy-policy line (copy rules: plain, true, no price talk, framed as what it does). */
export const FLUX_MEMORY_DISCLOSURE =
  "With Use Flux memory on, Murage saves what you tell bots that have memory on to Flux memory in your Flux account, in a space for each bot, whichever engine they use. Bots with memory off, and bots set to ask you before they change anything, send nothing to Flux memory. Bots with learning paused also send nothing. Long turns are saved as excerpts. When a bot chats through Flux Router, that bot's Flux memory is then used in its chats. When you delete a conversation, Murage asks Flux Router to forget that conversation; when you delete a bot, to delete its space; and it keeps asking until it is done. You can switch it off any time in Memory settings.";
export const FLUX_MEMORY_PRIVACY_LINE =
  "When Use Flux memory is on, Murage sends each finished turn of a bot that has memory on, on any engine, to Flux memory in your Flux account, in a space for each bot, only to Flux Router. Bots with memory off, bots set to ask you before they change anything, other people's messages and background work are never sent. Bots with learning paused also send nothing. Long turns are saved as excerpts. When a bot chats through Flux Router, that bot's Flux memory is then used in its chats. When you delete a conversation, Murage asks Flux Router to forget that conversation; when you delete a bot, to delete its space; and it keeps asking until it is done. Switch it off in Memory settings and, from your next message, nothing new is saved to Flux memory.";

/** The envelope of one turn: every request of the turn (tool rounds, retries) carries the same request_id. */
export function buildFluxMemoryEnvelope(requestId: string): FluxMemoryEnvelope {
  return { enabled: true, request_id: requestId, new_message_indices: [], required: false };
}

/** The envelope for one request: new_message_indices names the newest user message of the messages this request sends. */
export function fluxEnvelopeForMessages(envelope: FluxMemoryEnvelope, messages: unknown): FluxMemoryEnvelope {
  const list = Array.isArray(messages) ? messages : [];
  let newest = -1;
  for (let index = list.length - 1; index >= 0; index--) if ((list[index] as { role?: unknown } | null)?.role === "user") { newest = index; break; }
  return { enabled: true, request_id: envelope.request_id, new_message_indices: newest >= 0 ? [newest] : [], required: false };
}

// ---------------------------------------------------------------- switch ----

// The switch lives with the header decision (flux-memory-headers.ts), so off reaches every driver's
// x-flux-memory-capture / -inject headers as well as the envelope.
export { fluxExternalMemoryOn, setFluxExternalMemory } from "./flux-memory-headers.ts";

/** What Settings shows: Flux memory counts as on only while a Flux key is present and the switch is on. */
export function fluxMemorySettingState(keyPresent: boolean): { external: boolean; keyPresent: boolean } {
  return { external: keyPresent && fluxExternalMemoryOn(), keyPresent };
}

export interface EnvelopeTurn {
  engineCommand?: unknown;
  providerRoute?: { baseUrl: string; apiKey: string };
}

/** Whether this turn takes the envelope: Flux-routed (a Flux host), key present, switch on, and the engine's driver puts it on the wire. */
export function fluxEnvelopeApplies(
  turn: EnvelopeTurn,
  options: { driverCarries: boolean; hasKey?: boolean; external?: boolean },
): boolean {
  if (!options.driverCarries || turn.engineCommand) return false;
  if (!(options.external ?? fluxExternalMemoryOn())) return false;
  const route = turn.providerRoute;
  if (!route || !isFluxUrl(route.baseUrl)) return false;
  return options.hasKey ?? Boolean(route.apiKey);
}

// ---------------------------------------------------------------- response --

const plainCode = (code: unknown): string | undefined =>
  typeof code === "string" && code ? code.replace(/[^\x20-\x7e]/g, "").slice(0, 120) : undefined;

/** A Flux memory receipt ({status, receipts:[{status, code?}]}) as the turn's source: "flux" only when a receipt row says memory_injected. */
export function fluxMemoryReportFromReceipt(value: unknown): FluxMemoryReport | undefined {
  const receipts = value && typeof value === "object" ? (value as { receipts?: unknown }).receipts : undefined;
  if (!Array.isArray(receipts)) return undefined;
  const rows = receipts.filter((row): row is { status?: unknown; code?: unknown } => Boolean(row) && typeof row === "object");
  if (rows.some(row => row.status === "memory_injected")) return { source: "flux" };
  const reason = plainCode(rows.find(row => typeof row.code === "string")?.code);
  return reason ? { source: "none", reason } : { source: "none" };
}

/** The x-flux-memory-receipt response header, or undefined when Flux sent none (or it is not a receipt). */
export function readFluxMemoryReceipt(headers: { get(name: string): string | null }): FluxMemoryReport | undefined {
  const raw = headers.get(FLUX_MEMORY_RECEIPT_HEADER);
  if (!raw || raw.length > FLUX_RECEIPT_MAX_BYTES) return undefined;
  try { return fluxMemoryReportFromReceipt(JSON.parse(raw)); } catch { return undefined; }
}

const SOURCE_WORDS: Record<FluxMemorySource, string> = {
  flux: "Flux memory", fallback: "Murage memory, sent as a backup", none: "no memory used",
};
/** One plain line for the turn's memory detail. */
export function describeFluxMemorySource(report: FluxMemoryReport): string {
  return `${SOURCE_WORDS[report.source]}${report.reason ? ` (${report.reason})` : ""}`;
}

// ------------------------------------------------------------ turn record ---

const recent = new Map<string, FluxMemoryReport & { at: number; bundleId?: string }>();
const RECENT_LIMIT = 200;
/** The source Flux reported for a thread's latest turn, for the memory detail. Bounded. */
export function recordFluxMemoryReport(threadId: string, report: FluxMemoryReport, bundleId?: string, now = Date.now()): void {
  // the contract asks Murage to log which source Flux used for each turn (no recall text, no ids beyond the thread)
  console.log(`[memory] flux memory source=${report.source}${report.reason ? ` reason=${report.reason}` : ""} thread=${threadId}`);
  recent.delete(threadId);
  recent.set(threadId, { ...report, at: now, ...(bundleId ? { bundleId } : {}) });
  if (recent.size > RECENT_LIMIT) recent.delete(recent.keys().next().value as string);
}
export function fluxMemoryReportFor(threadId: string): (FluxMemoryReport & { at: number; bundleId?: string }) | undefined { return recent.get(threadId); }
/** The latest report on any thread (the settings line). */
export function latestFluxMemoryReport(): (FluxMemoryReport & { at: number }) | undefined {
  let out: (FluxMemoryReport & { at: number }) | undefined;
  for (const entry of recent.values()) if (!out || entry.at >= out.at) out = entry;
  return out;
}
export function clearFluxMemoryReports(): void { recent.clear(); }
