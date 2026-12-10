// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CHIEF-TRIAGE-1023 r2: witnesses for the ASTRA 668968b9a8 Highs (proposal eviction hang, hidden-thread visibility on the
// preview and the GET view). Fakes only the index reads; the proposal machine, judge, preview and view are the real code.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ApproveAllBatches } from "./approve-all.ts";
import { TRIAGE_MAX_PROPOSALS, TriageProposals, buildTriagePreview, triageView, type EntryDeps, type TriageEntry } from "./chief-triage.ts";
import type { Message } from "./store.ts";

const entry = (n: number, botId = "bot-b"): TriageEntry => ({ threadId: `th-${n}`, requestId: `rq-${n}`, digest: "d", botId });
function proposals(): TriageProposals {
  let n = 0;
  return new TriageProposals({ now: () => 1_000, chiefBinding: () => "b", patchClosed: () => {} }, () => `tp-${(n++).toString(16).padStart(32, "0")}`);
}
const issue = (ps: TriageProposals, chiefId: string, entries: TriageEntry[]) =>
  ps.issue({ id: ps.mintId(), chiefId, generation: "g", binding: "b", threadId: "t", messageId: "m", groups: [], note: "", entries });
/** Turns an endless eviction loop into a counted, asserted failure instead of a hung runner. */
function runawayGuard(ps: TriageProposals) {
  const real = ps.closeProposal.bind(ps);
  let calls = 0;
  ps.closeProposal = (id, reason) => { calls += 1; if (calls > 1000) throw new Error("runaway"); real(id, reason); };
  let tripped = false;
  return {
    issueExtra: () => { try { return issue(ps, "chief-extra", [entry(999)]); } catch { tripped = true; return { id: "none" } as never; } },
    runaway: () => tripped,
  };
}
const openRow = (n: number): Message => ({ id: `m-${n}`, at: 0, card: { requestId: `rq-${n}`, tool: "Bash", title: "secret title", summary: "secret summary" } } as unknown as Message);

function deps(visible: string[], unknownThreads: string[] = []): EntryDeps {
  return {
    sweepRows: (t) => (unknownThreads.includes(t) ? [] : [openRow(Number(t.slice(3)))]),
    lookupOne: (t) => (unknownThreads.includes(t) ? { unknown: true } : { absent: true }),
    scan: () => false, eligibility: () => ({ ok: true }) as never, digest: () => "d", botIdOf: () => "bot-b",
    mayReview: () => true, botName: (id) => (id === "bot-b" ? "Hidden Bot" : "Bot"), visibleThreads: new Set(visible), now: () => 1_000,
  };
}

describe("proposal eviction (Astra High: server hang)", () => {
  it("W-EVICT-1: issuing past the cap while the oldest proposals have an apply in flight returns, bounded", () => {
    const ps = proposals();
    const first: string[] = [];
    for (let i = 0; i < TRIAGE_MAX_PROPOSALS; i += 1) { first.push(issue(ps, `chief-${i}`, [entry(i)]).id); ps.beginApply(first[i]!); }
    // every held proposal is applying, so closeProposal defers and keeps it in the map: the loop must still end.
    // The spy turns an endless loop into a counted, asserted failure instead of a hung runner.
    const guard = runawayGuard(ps);
    const extra = guard.issueExtra();
    expect(guard.runaway()).toBe(false);
    expect(ps.get(extra.id)).toBeDefined();
    expect(ps.get(first[0]!)).toBeDefined();
  });
  it("W-EVICT-2: eviction closes the oldest settled proposal and never the new one", () => {
    const ps = proposals();
    const ids: string[] = [];
    for (let i = 0; i < TRIAGE_MAX_PROPOSALS; i += 1) ids.push(issue(ps, `chief-${i}`, [entry(i)]).id);
    ps.beginApply(ids[0]!); // oldest is mid-apply: skipped, the next oldest goes
    const guard = runawayGuard(ps);
    const extra = guard.issueExtra();
    expect(guard.runaway()).toBe(false);
    expect(ps.get(extra.id)).toBeDefined();
    expect(ps.get(ids[0]!)).toBeDefined();
    expect(ps.get(ids[1]!)).toBeUndefined();
  });
});

describe("door visibility (Astra High: hidden card data)", () => {
  it("W-VIS-1: preview names nothing of a card in a thread the door cannot see; it is only counted", () => {
    const ps = proposals();
    const p = issue(ps, "chief", [entry(1), entry(2)]);
    const out = buildTriagePreview(deps(["th-1"]), ps, new ApproveAllBatches(), { key: "k", deviceId: null }, p.id);
    expect(out.status).toBe(200);
    expect(JSON.stringify(out.body)).not.toMatch(/th-2|rq-2/);
    expect(out.body.excluded).toEqual([]);
    expect(out.body.more).toBe(1);
  });
  it("W-VIS-2: GET view of an index-unknown card in a hidden thread names no bot and counts as more", () => {
    const ps = proposals();
    const p = issue(ps, "chief", [entry(2)]);
    const out = triageView(deps([], ["th-2"]), ps, p.id);
    expect(out.status).toBe(200);
    expect(out.body.rows).toEqual([]);
    expect(out.body.more).toBe(1);
    expect(JSON.stringify(out.body)).not.toContain("Hidden Bot");
  });
  it("W-VIS-3: preview with an index-unknown hidden card does not 503 (no oracle on a thread the door cannot see)", () => {
    const ps = proposals();
    const p = issue(ps, "chief", [entry(1), entry(2)]);
    const out = buildTriagePreview(deps(["th-1"], ["th-2"]), ps, new ApproveAllBatches(), { key: "k", deviceId: null }, p.id);
    expect(out.status).toBe(200);
  });
});

describe("server start (Node type stripping)", () => {
  it("W-STRIP-1: the new server modules use no constructor parameter properties, which Node cannot strip and the server refuses to boot on", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    for (const file of ["chief-triage.ts", "owner-started.ts"]) {
      const source = readFileSync(join(dir, file), "utf8");
      expect(source.match(/constructor\([^)]*\b(?:private|public|protected|readonly)\s/g) ?? [], file).toEqual([]);
    }
  });
});
