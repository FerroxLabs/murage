// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.20 redact2. Owners: redact2-1020 builder owns the stored assistant row's owner view (owner-display.ts ownerReplyText and its one
// index.ts call, item.completed assistant_text); the harness owns the collector (harness/audience-collector.ts) and its fence mask.
//
// Live shape (owner report, routine thread, Run now): Murage left stored context out of the turn, the memory fence refused and the turn
// was re-prepared (a new admission on the same thread), and the bot's progress messages still in flight from the replaced source, or
// relayed with no source, reached the collector as an invalid source. It projects those as the bare marker, and index.ts stored
// `displayField("text") ?? "«redacted»"` as the row: the owner's chat showed «redacted» bubbles for his bot's own words.
// Real EventBus and collector; the row text is computed by the same expression index.ts stores.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ProviderInstance, RuntimeEvent, SourceContext } from "./contracts.ts";
import { EventBus } from "./harness/bus.ts";
import { ownerStoredReplyText, REPLY_WITHHELD, sharedReplyText } from "./owner-display.ts";
import { sanitizeBotDisplayMessage } from "./transcript-page.ts";

const MARK = "«redacted»";
const THREAD = "routine-thread-fixture";
const PROGRESS = "Still sweeping the operators table; two sources checked so far.";
const FIXTURE_SECRET = "api_key=" + "FIXTURESECRET123456";
let seq = 0;

function harness() {
  let emitFn: ((event: RuntimeEvent, source?: SourceContext) => void) | undefined;
  const instance = { instanceId: "claude-fixture", driverKind: "fake", tracksKeyRejection: true,
    adapter: { onEvent(listener: (event: RuntimeEvent, source?: SourceContext) => void) { emitFn = listener; return () => { emitFn = undefined; }; } } };
  const bus = new EventBus(() => {});
  bus.attach([instance as unknown as ProviderInstance]);
  const emit = (text: string, source?: SourceContext) => {
    const event = { type: "item.completed", itemType: "assistant_text", itemId: `item-${++seq}`, eventId: `e-${seq}`, provider: "fake",
      threadId: THREAD, turnId: "routine-turn", createdAt: new Date().toISOString(), text } as unknown as RuntimeEvent;
    let seen: RuntimeEvent | undefined;
    const off = bus.subscribe(e => { if (e.eventId === event.eventId) seen = e; });
    emitFn!(event, source);
    off?.();
    const execution = seen ?? event;
    const displayed = bus.audienceFor(execution).map(e => e.event).find(e => e.type === "item.completed") as { text?: string } | undefined;
    return { execution, displayed: displayed?.text, masked: bus.audienceMaskedFor(execution), secret: bus.audienceSecretMaskedFor(execution), view: () => bus.audienceMaskedValuesFor(execution) };
  };
  return { bus, emit };
}

/** What index.ts stores as the row (item.completed assistant_text) for the owner's own direct thread or a shared audience. */
// q1025-owner-display: ownerReplyText is deleted; this is the index.ts expression (the owner's chat masks in place)
// the stored row's `text` as index.ts item.completed assistant_text builds it. q1026-redactbuild Q4 Rec A (MAIN-RULING
// 2026-12-03T00:15:18Z): the stored strict text is the 1.0.25 owner pipeline (ownerStoredReplyText, index.ts:14696-14697); the owner's
// own S1 view (ownerMaskedReplyText) is kept beside it as ownerText and is not what this row text is
const rowText = (r: ReturnType<ReturnType<typeof harness>["emit"]>, raw: string, ownerOnly: boolean) =>
  ownerStoredReplyText(r.displayed, raw, () => ownerOnly, r.view) ?? sharedReplyText(r.displayed);

describe("1.0.20 redact2: an owner's bot's own words are never stored as a «redacted» bubble", () => {
  it("re-prepare after a fence refusal: an in-flight progress message of the replaced source is stored as the bot's words", () => {
    const { bus, emit } = harness();
    const first = bus.admitNewTurn("claude-fixture", THREAD);
    expect(rowText(emit("Approved 18 steps; starting the sweep now.", first), "Approved 18 steps; starting the sweep now.", true)).toBe("Approved 18 steps; starting the sweep now.");
    // context revoked during dispatch; re-preparing (1 of 2): a new admission on the same thread replaces the first
    bus.admitNewTurn("claude-fixture", THREAD);
    const late = emit(PROGRESS, first);
    // the collector withholds the stale source (a fence, not a finding about the words)
    expect(late.masked).toBe(true);
    expect(late.secret).toBe(false);
    expect(late.displayed ?? MARK).toBe(MARK);
    const stored = rowText(late, PROGRESS, true);
    expect(stored).toBe(PROGRESS);
    expect(stored).not.toContain(MARK);
  });

  it("a progress message relayed with no source (unowned) is stored as the bot's words in the owner's thread", () => {
    const { emit } = harness();
    const r = emit(PROGRESS);
    expect(r.masked).toBe(true);
    expect(rowText(r, PROGRESS, true)).toBe(PROGRESS);
  });

  it("a masked message whose own words do not scan clean is a plain one-line notice, never the bare marker", () => {
    const { emit } = harness();
    const words = `Found the config: ${FIXTURE_SECRET}`;
    const r = emit(words);
    const stored = rowText(r, words, true);
    // FLIPPED by q1025-owner-display (SIMPLIFY row 15, DEEPDIVE-display row 4; Sean owner-chat-no-holds, MAIN PREPARED OPTION B): the owner's chat never holds a reply back; was REPLY_WITHHELD (the deleted ownerReplyText latch): the words with the key masked in place; a shared audience keeps the held-back line
    expect(stored).toContain("Found the config: ");
    expect(rowText(r, words, false)).toBe(REPLY_WITHHELD);
    expect(stored).not.toContain(MARK);
    expect(stored).not.toContain("FIXTURESECRET");
  });

  it("a turn its own secret scan latched never shows raw words to the owner, and never a bare marker either", () => {
    const { bus, emit } = harness();
    const source = bus.admitNewTurn("claude-fixture", THREAD);
    const hit = emit(`Here it is: ${FIXTURE_SECRET}`, source);
    expect(hit.secret).toBe(true);
    const later = emit(PROGRESS, source);
    const stored = rowText(later, PROGRESS, true);
    // FLIPPED by q1025-owner-display (SIMPLIFY row 15, DEEPDIVE-display row 4; Sean owner-chat-no-holds, MAIN PREPARED OPTION B): the owner's chat never holds a reply back; was REPLY_WITHHELD (the deleted ownerReplyText latch): the clean progress line is shown; a shared audience does not get it raw
    expect(stored).toBe(PROGRESS);
    expect(rowText(later, PROGRESS, false)).not.toBe(PROGRESS);
    expect(stored.replaceAll(MARK, "").trim()).not.toBe("");
    expect(rowText(hit, `Here it is: ${FIXTURE_SECRET}`, true)).not.toContain("FIXTURESECRET");
  });

  // Was "a shared audience keeps the marker (rooms, channel people, guests)": flipped by MAIN-RULING 2026-11-23T00:58:16Z redact-marker
  // ("a marker-only reply renders as the fixed held-back sentence for EVERY reader"). The shared audience still never gets the raw words.
  it("a shared audience gets the held-back sentence for a marker-only reply, never the raw words (rooms, channel people, guests)", () => {
    const { emit } = harness();
    expect(rowText(emit(PROGRESS), PROGRESS, false)).toBe(REPLY_WITHHELD);
  });

  it("index.ts stores the assistant row through ownerMaskedReplyText, else sharedReplyText, never a bare marker fallback", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(source).not.toContain('displayField("text") ?? "«redacted»"');
    // cause22-E (b), MAIN-RULING 2026-11-22T18:02:24Z (1): "an owner fallback never shows an unchecked chunk". The fallback's latch is
    // now the turn's secret latch OR its withheld-unscanned fact (one helper, used by all three owner fallback sites).
    // redact-marker (MAIN-RULING 2026-11-23T00:58:16Z): the owner-only callback also notes a shared audience for the held-back log line
    // q1025-owner-display (SIMPLIFY row 15): the owner fallback and its latch are deleted; the reply row is the owner mask, else the
    // shared projection whose marker-only form is the held-back sentence
    // q1026-redactbuild Q4 Rec A (MAIN-RULING 2026-12-03T00:15:18Z): the stored strict text is the 1.0.25 owner pipeline's (was
    // `ownerMasked ?? sharedReplyText(...)`, ownerMasked now builds only the owner's own view)
    expect(source).toContain('const projection = typeof projected === "string" ? forgetReply(projected) : projected;');
    expect(source).toContain('const storedMasked = ownerStoredReplyText(projection, text, () => ownerReplyThread(event.threadId), maskedValues);');
    expect(source).toContain('const replyText = storedMasked ?? sharedReplyText(projection);');
    expect(source).not.toContain("ownerReplyText(");
  });

  // Was "... for the owner alone" with the shared read keeping MARK: flipped by MAIN-RULING 2026-11-23T00:58:16Z redact-marker ("drop the
  // owner-only condition at transcript-page.ts so already-saved replies repair on load").
  // q1026-ownerverb r20 (Opus r19 NOTE, owner-display.ts ownerMaskedReplyText): a clean projection that is not the reply as written
  // (the turn's projection reshaped the text) keeps the strict row on that projection; the owner's stored copy never rebuilds it from raw
  it("a clean projection that differs from the reply as written stores nothing of its own for the owner", () => {
    const raw = `Your key is ${["sk", "proj", "FIXTURE0wnerVerb20abQZx0Lm4Nb7Vc2Xd9"].join("-")}.`;
    expect(ownerStoredReplyText("A clean projection.", raw, () => true)).toBeUndefined();
    expect(ownerStoredReplyText(raw, raw, () => true)).toBeDefined();
  });

  it("a row already stored as the bare marker (the routine thread's two bubbles) reads as a plain line for every reader", () => {
    const row = { id: "row-1", role: "bot", kind: "text", text: MARK, turnId: "routine-turn" };
    expect(sanitizeBotDisplayMessage(row, { authorship: "bot", ownerOnly: true }).text).toBe(REPLY_WITHHELD);
    expect(sanitizeBotDisplayMessage(row, { authorship: "bot", ownerOnly: false }).text).toBe(REPLY_WITHHELD);
    // an inline redaction inside real words keeps the words
    const inline = { id: "row-2", role: "bot", kind: "text", text: `Checked the table. ${MARK} Two left.`, turnId: "routine-turn" };
    expect(sanitizeBotDisplayMessage(inline, { authorship: "bot", ownerOnly: true }).text).toContain("Two left.");
  });
});
