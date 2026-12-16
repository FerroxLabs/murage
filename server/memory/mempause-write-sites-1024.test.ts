// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-s-memrows (FABLE review of 418a5f0261, H2). Owners: these witnesses and the commit-time mode checks = q1024-s-memrows;
// the learning gate that drops a call before it is sent = the mem-strict lane (mem-strict-1022-sites.test.ts, whose fixtures these
// rows follow); rulings = MAIN.
//
// A pause writes the mode and nothing else (DEEPDIVE-memory row 5), so policy_revision no longer moves when the owner presses Pause.
// That move was what stopped a write already in flight. One row per place that commits after an awaited model call, each driven
// through its production entry (the memory agent route for a correction and for a grounded save, consolidateMemorySource for a
// captured source). The engine stub answers, and the owner pauses through the owner route (memoryOwnerRoute /api/memory/action
// configure) before that answer is back with the caller: the call was sent while memory was on, so the learning gate has nothing
// to drop, and only the commit can refuse.
//   consolidate.ts: reads the mode where it commits (the fix; this row fails without it).
//   routes.ts and authority.ts: the bot's call holds an access, and the pause ends it (the settings write moves the recall authority
//     epoch, policy.ts assertMemoryAccess), so these two were refused before the fix too; their rows keep that true.
// The capture publish (jobs.ts) row is W-PAUSE-WRITE in memrows-1024.test.ts. reveal-capture.ts needs no change either: its commit
// re-reads the source through sourceFor, which answers nothing while memory is not on.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { captureWork } from "./chunks.ts";
import { consolidateMemorySource } from "./consolidate.ts";
import type { TextOnlyExtractor } from "./extract.ts";
import { claimMemoryJob, publishMemoryWork, resetMemoryClaimCursor } from "./jobs.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { memoryState, setMemoryMode } from "./repository.ts";
import { memoryAgentRoute } from "./routes.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetMemoryClaimCursor(); });
afterEach(() => { setMemoryCaptureRoster(null); closeDatabase(); });
useOutsideStoreFixture();

const roster = { bots: [{ id: "bot", threadId: "thread" }], groups: [] as never[] };
const drain = () => { for (let job = claimMemoryJob("fixture"); job; job = claimMemoryJob("fixture")) publishMemoryWork(job, "fixture", captureWork(job)); };
function routeFixture() {
  setMemoryCaptureRoster(() => roster as never); reconcileMemoryRoster(roster); setMemoryMode("capture");
  appendMessage("thread", { id: "m", at: 1, role: "user", origin: "desktop", kind: "text", text: "Verified source note" } as never);
  const work = claimMemoryJob("fixture")!; publishMemoryWork(work, "fixture", captureWork(work));
  const recordId = String(database().prepare("SELECT id FROM memory_records").get()!.id);
  return { recordId, bridge: { search: async () => ({ hits: [], vectorRows: 0 }) } };
}
/** Issued with memory on, after the sources the row cites are captured: the access a bot's tool call holds. */
function access() {
  setMemoryMode("active");
  const registry = new InternalCapabilities(); registry.begin("bot", "thread", "generation");
  const token = registry.mint({ botId: "bot", threadId: "thread", generation: "generation", depth: 99, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster as never);
}

interface Site { name: string; refusal: string; extracted?: string; go: (extractor: TextOnlyExtractor) => Promise<unknown> }
const SITES: Array<[string, () => Site]> = [
  ["routes.ts propose-correction commit (memoryAgentRoute)", () => {
    const f = routeFixture(), text = "Correction: the source note is now confirmed.";
    captureSource(database(), { id: "correction-source", threadId: "thread", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text } as never); drain();
    const context = access();
    return { name: "routes", refusal: "MEMORY_CONTEXT_REVOKED", go: extractor => memoryAgentRoute("/api/internal/memory/propose-correction",
      { id: f.recordId, version: 1, replacement: text, evidence: [{ sourceId: "correction-source", revision: 1, startByte: 0, endByte: Buffer.byteLength(text) }], idempotencyKey: "same-subject" }, context, f.bridge, undefined, extractor) };
  }],
  ["authority.ts grounded save commit (memoryAgentRoute /save, character canon)", () => {
    const f = routeFixture(), text = "In this fictional character, I grew up beside a lighthouse.", invitation = "Please invent a fictional childhood for your character.";
    captureSource(database(), { id: "canon-source", occurredAt: 2, threadId: "thread", kind: "text", speaker: "assistant", outcome: "recorded", text } as never);
    captureSource(database(), { id: "invitation", occurredAt: 1, threadId: "thread", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: invitation } as never); drain();
    const context = access();
    return { name: "authority", refusal: "MEMORY_CONTEXT_REVOKED", go: extractor => memoryAgentRoute("/api/internal/memory/save",
      { text, evidence: [{ sourceId: "canon-source", revision: 1, startByte: 0, endByte: Buffer.byteLength(text) }], ownerInvitation: { sourceId: "invitation", revision: 1, startByte: 0, endByte: Buffer.byteLength(invitation) }, claimType: "character-canon", idempotencyKey: "canon" },
      context, f.bridge, undefined, extractor) };
  }],
  ["consolidate.ts commit (consolidateMemorySource, support grounding)", () => {
    reconcileMemoryRoster(roster as never); setMemoryMode("capture");
    const quote = "I prefer short answers.";
    storeAnchorMessage(database(), "thread", "m-claim", quote);
    captureSource(database(), { id: "claim-src", threadId: "thread", messageId: "m-claim", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: quote } as never);
    const work = claimMemoryJob("w")!; publishMemoryWork(work, "w", captureWork(work));
    setMemoryMode("active");
    const extracted = JSON.stringify([{ text: "The owner prefers short answers.", quote, claimType: "owner-statement", subject: "owner", predicate: "answer-length", startByte: 0, endByte: Buffer.byteLength(quote) }]);
    return { name: "consolidate", refusal: "MEMORY_CONSOLIDATION_REVOKED", extracted, go: extractor => consolidateMemorySource(work.id, extractor, new AbortController().signal) };
  }],
];

/** What memory holds: every record with its state, and the data revision. A refused commit leaves this as it was. */
const held = () => JSON.stringify({
  records: database().prepare("SELECT id,version,state FROM memory_records ORDER BY id,version").all(),
  data: database().prepare("SELECT data_revision FROM memory_meta").get()!.data_revision,
});
/** The engine: answers the support check through the call's gate (the call is sent, memory is on), then `during` runs before the
 * answer is back with the caller. `grounded` counts the support checks that were sent. */
function engine(site: Site, during: () => Promise<void>) {
  const seen = { grounded: 0, atPause: "" };
  const extractor = (async (_text, _max, _signal, dispatch) => {
    if (!dispatch?.fence) throw new Error("no gate");
    return dispatch.fence.send(() => site.extracted ?? "[]");
  }) as TextOnlyExtractor;
  extractor.ground = async (_input, _max, _signal, fence) => {
    if (!fence) throw new Error("no gate");
    const reply = await fence.send(() => { seen.grounded++; return '{"supported":true}'; });
    if (seen.grounded === 1) { await during(); seen.atPause = held(); }
    return reply;
  };
  return { extractor, seen };
}
const ownerPauses = async () => { await memoryOwnerRoute("/api/memory/action", { action: "configure", mode: "paused" }, ownerMemoryTicket(), roster as never); };

it.each(SITES)("W-PAUSE-SITES %s: the owner pauses while the support check is out, and the commit writes nothing", async (_name, build) => {
  const site = build();
  const policyBefore = memoryState().policyRevision;
  const { extractor, seen } = engine(site, ownerPauses);
  const error = await site.go(extractor).then(() => "committed", (e: unknown) => String((e as Error).message ?? e));
  // setup (true on every sha that has the mode-only pause): the support check was sent, the pause landed, and it moved no revision
  expect({ site: site.name, grounded: seen.grounded > 0, mode: memoryState().mode, policyMoved: memoryState().policyRevision !== policyBefore })
    .toEqual({ site: site.name, grounded: true, mode: "paused", policyMoved: false });
  // behaviour: the commit is refused, and memory holds exactly what it held when the owner paused
  expect({ site: site.name, error }).toEqual({ site: site.name, error: site.refusal });
  expect(held(), `${site.name}: nothing was written after the pause`).toBe(seen.atPause);
});
it.each(SITES)("W-PAUSE-SITES-ON control %s: with no pause the same call commits", async (_name, build) => {
  const site = build();
  const { extractor, seen } = engine(site, async () => {});
  const error = await site.go(extractor).then(() => "committed", (e: unknown) => String((e as Error).message ?? e));
  expect({ site: site.name, grounded: seen.grounded > 0, error }).toEqual({ site: site.name, grounded: true, error: "committed" });
});
