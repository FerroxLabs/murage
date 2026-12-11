// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CHIEF-TRIAGE-1023 r7, W-VIS-2S/3S: the hidden-door clause of judge() (chief-triage.ts:314) on a REAL Store, with the open-card index built and
// with it cleared (the state an upgrade leaves, made the way approve-all-thread.test.ts M4 makes it). Nothing is injected: triageEntryDeps reads the
// production Store adapter. r8 W-VIS-UNK-S reaches the index-unknown clause (:311) the same way: the card sits under more than a sweep's worth of
// later rows, so with the index cleared the sweep misses it and Store.openCardForRequest answers {unknown:true}. HEADLESS: throwaway data dir.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { ApproveAllBatches } from "./approve-all.ts";
import { TriageProposals, buildTriagePreview, triageEntryDeps, triageView, type TriageEntry } from "./chief-triage.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { database } from "./database.ts";
import { Store, TURN_SCAN_ROWS } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { openFixtureApproval } from "./testing/approval-card.ts";
import { threadCardsReady } from "./transcript-backfill.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const HIDDEN_NAME = "Hidden Mate";
let store: Store;
let hidden: { id: string; threadId: string };
let entry: TriageEntry;

beforeEach(() => {
  removeTempDirSync(DATA_DIR);
  store = new Store(selection);
  const bot = store.createBot();
  store.patchBot(bot.id, { name: HIDDEN_NAME });
  hidden = { id: bot.id, threadId: bot.threadId };
  store.appendMessage(hidden.threadId, openFixtureApproval(database(), hidden.threadId, {
    id: randomUUID(), role: "bot", kind: "options", text: "May I?", at: 1_700_000_000_000,
    card: { title: "Approval needed", subtitle: "ls -la", options: ["Allow", "Deny"], requestId: "rq-hidden", tool: "bash" },
  }) as never);
  entry = { threadId: hidden.threadId, requestId: "rq-hidden", digest: "d", botId: hidden.id };
});

/** `later` rows written after the card. No log-maintenance worker runs in this file, so the fixture folds the write-ahead log back itself
 *  (the worker's job on a running server) when the Store refuses a write over its size ("Busy for a moment"), then sends the row again. */
function bury(later: number) {
  for (let i = 0; i < later; i++) {
    for (let attempt = 0; ; attempt++) {
      try { store.appendMessage(hidden.threadId, { role: "bot", kind: "text", text: `later ${i}`, at: 1_700_000_001_000 + i } as never); break; }
      catch (error) {
        if (attempt >= 3 || !/Busy for a moment/.test(String((error as Error)?.message))) throw error;
        database().exec("PRAGMA wal_checkpoint(TRUNCATE)");
      }
    }
  }
}
function view(unbuilt: boolean, buried = false, visible = false) {
  if (buried) for (let i = 0; i < 620; i++) store.appendMessage(hidden.threadId, { role: "bot", kind: "text", text: `later ${i}`, at: 1_700_000_001_000 + i } as never);
  if (unbuilt) {
    database().exec("DELETE FROM open_card; DELETE FROM transcript_index_state WHERE name='open_card'");
    store = new Store(selection);
    expect(threadCardsReady(database(), hidden.threadId)).toBe(false);
  }
  let n = 0;
  const ps = new TriageProposals({ now: () => 1_000, chiefBinding: () => "b", patchClosed: () => {} }, () => `tp-${(n++).toString(16).padStart(32, "0")}`);
  const p = ps.issue({ id: ps.mintId(), chiefId: "chief", generation: "g", binding: "b", threadId: "t", messageId: "m", groups: [], note: "", entries: [entry] });
  // the door sees no thread at all: the card's thread is hidden from it
  const deps = triageEntryDeps(store as never, new Set(visible ? [hidden.threadId] : []), () => true, () => 1_000);
  return { ps, p, deps };
}

describe("W-VIS-2S hidden-door clause over a real Store, index built and cleared", () => {
  it("control: with the index built, a hidden card is counted and never named", () => {
    const { ps, p, deps } = view(false);
    const out = triageView(deps, ps, p.id);
    expect(out.body.rows).toEqual([]);
    expect(out.body.more).toBe(1);
  });
  it("W-VIS-2S: with the index cleared the hidden card is still counted and never named", () => {
    const { ps, p, deps } = view(true);
    const out = triageView(deps, ps, p.id);
    expect(out.status).toBe(200);
    expect(out.body.rows).toEqual([]);
    expect(out.body.more).toBe(1);
    expect(JSON.stringify(out.body)).not.toContain(HIDDEN_NAME);
    expect(JSON.stringify(out.body)).not.toContain(hidden.id);
  });
  it("W-VIS-3S: the preview with the index cleared names no hidden card", () => {
    const { ps, p, deps } = view(true);
    const out = buildTriagePreview(deps, ps, new ApproveAllBatches(), { key: "k", deviceId: null }, p.id);
    expect(out.status).toBe(200);
    expect(JSON.stringify(out.body)).not.toContain(hidden.id);
  });
});

describe("W-VIS-UNK-S index-unknown clause (chief-triage.ts:311) over a real Store, card buried under later rows, index cleared", () => {
  it("precondition: the real Store itself answers unknown for the buried card", () => {
    view(true, true);
    expect(store.openCardForRequest(hidden.threadId, "rq-hidden")).toEqual({ unknown: true });
  });
  it("W-VIS-UNK-S hidden door: GET counts the entry as more and names nothing", () => {
    const { ps, p, deps } = view(true, true);
    const out = triageView(deps, ps, p.id);
    expect(out.status).toBe(200);
    expect(out.body.rows).toEqual([]);
    expect(out.body.more).toBe(1);
    expect(out.body.own).toBe(0);
    expect(JSON.stringify(out.body)).not.toContain(HIDDEN_NAME);
    expect(JSON.stringify(out.body)).not.toContain(hidden.id);
  });
  it("W-VIS-UNK-S hidden door: the preview is a plain 200 that does not announce an unseen chat", () => {
    const { ps, p, deps } = view(true, true);
    const out = buildTriagePreview(deps, ps, new ApproveAllBatches(), { key: "k", deviceId: null }, p.id);
    expect(out.status).toBe(200);
    expect(out.body.code).not.toBe("preview_unavailable");
    expect(JSON.stringify(out.body)).not.toContain(hidden.id);
  });
  it("control: a VISIBLE thread with the same unknown index is shown as an own row, never read as closed", () => {
    const { ps, p, deps } = view(true, true, true);
    const out = triageView(deps, ps, p.id);
    expect(out.body.own).toBe(1);
    expect(out.body.more).toBe(0);
    const prev = buildTriagePreview(deps, ps, new ApproveAllBatches(), { key: "k", deviceId: null }, p.id);
    expect(prev.status).toBe(503);
  });
});

// r11 (ASTRA 888be12300): the depth at which ONLY :311 answers. Past TURN_SCAN_ROWS the fallback scan of resolveCard (approve-all-thread.ts) finds no
// row either, so with :311 gone the entry has no row, reads as closed and drops out of the count; inside the scan (620 rows) :314 still hides the row
// and the deletion survives. One row per depth, each driven through GET (triageView) and the preview (buildTriagePreview) over the real Store.
describe("W-VIS-UNK-DEEP index-unknown clause (chief-triage.ts:311) over a real Store, inside and past the fallback scan", () => {
  const DEPTHS = [{ later: 620, scanFinds: true }, { later: TURN_SCAN_ROWS + 40, scanFinds: false }];
  it.each(DEPTHS)("precondition at $later later rows: the Store answers unknown and the fallback scan finds the row = $scanFinds", ({ later, scanFinds }) => {
    bury(later);
    view(true);
    expect(store.openCardForRequest(hidden.threadId, "rq-hidden")).toEqual({ unknown: true });
    expect(store.scanNewest(hidden.threadId, (message) => message.card?.requestId === "rq-hidden")).toBe(scanFinds);
  }, 120_000);
  it.each(DEPTHS)("W-VIS-UNK-DEEP hidden door at $later later rows: GET counts the entry as more and names nothing", ({ later }) => {
    bury(later);
    const { ps, p, deps } = view(true);
    const out = triageView(deps, ps, p.id);
    expect.soft({ status: out.status, named: [HIDDEN_NAME, hidden.id].filter((key) => JSON.stringify(out.body).includes(key)), rows: out.body.rows }).toEqual({ status: 200, named: [], rows: [] });
    expect.soft({ more: out.body.more, own: out.body.own }).toEqual({ more: 1, own: 0 });
  }, 120_000);
  it.each(DEPTHS)("W-VIS-UNK-DEEP hidden door at $later later rows: the preview is a 200 that counts the entry and names nothing", ({ later }) => {
    bury(later);
    const { ps, p, deps } = view(true);
    const out = buildTriagePreview(deps, ps, new ApproveAllBatches(), { key: "k", deviceId: null }, p.id);
    expect.soft({ status: out.status, code: out.body.code, named: [HIDDEN_NAME, hidden.id].filter((key) => JSON.stringify(out.body).includes(key)) }).toEqual({ status: 200, code: undefined, named: [] });
    expect.soft({ more: out.body.more, eligible: out.body.eligible }).toEqual({ more: 1, eligible: [] });
  }, 120_000);
});
