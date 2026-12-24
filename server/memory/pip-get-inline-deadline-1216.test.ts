// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot's own memory_get of a PIP row (the brief, an owner commitment) is refused for good: PIP rows reach the bot only through the frame
// (readable.ts, PIP A1). At the base that refusal came after the write-time verdict, so it depended on a wall-clock deadline: writing the
// brief commits a soft revoke whose window ("checking") covers the bot's whole scope until the marker closes it, and the writer closes it
// inline within INLINE_REVOCATION.ms (8 ms, memory-revocation.ts). On a loaded box that deadline passes, the window stays open until the
// runner's next slice, and the get answered MEMORY_REPLAY_LIMIT ("not known now") instead of the refusal (pip-p2-b1 "agent get route"
// flaked on a loaded runner the same way). Both cases leave the window open the way load does: the inline deadline is gone (ms 0), or
// the writer's clock is starved (each read of it costs 5 ms).
// DESIGN-REVOKE-SIMPLE-1026 (D-3, D-4, P2, P3; ported by 1cc736932d2) deletes the window: the brief's write leaves no revoke window open
// under either clock, and the get is still refused (MAIN-RULING on q1026-fpfixC Q2: same scenario, SIMPLE's guarantee).
// Synthetic fixture text only.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { botIdentityRecordId, writeBotIdentity, type IdentityWrite } from "./identity.ts";
import { type IndexHit } from "./index.ts";
import { memoryAgentRoute } from "./routes.ts";
import { setMemoryMode } from "./repository.ts";
import { drainRevokeMarker, INLINE_REVOCATION } from "./memory-revocation.ts";
import { buildMemoryBundle } from "./bundle.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { ownerMemoryList } from "./owner-list.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const roster = { bots: [{ id: "moss", threadId: "private" }], groups: [] };
const ticket = ownerMemoryTicket();
const emptyBridge = { search: async () => ({ hits: [] as IndexHit[], vectorRows: 0 }) };
const inlineMs = INLINE_REVOCATION.ms;
const realNow = performance.now.bind(performance);

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster); setMemoryMode("active"); });
afterEach(() => { INLINE_REVOCATION.ms = inlineMs; performance.now = realNow; });

const write = (kind: "continuity-brief" | "commitment" | "self-trait", key: string, text: string): IdentityWrite =>
  ({ action: "identity-write", botId: "moss", kind, key, expectedVersion: 0, text, basis: kind === "continuity-brief" ? "fiction" : "owner-fact", audience: "owner-private" });
function access() {
  const registry = new InternalCapabilities(), generation = registry.begin("moss", "private");
  const token = registry.mint({ botId: "moss", threadId: "private", generation, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
}
/** Open revoke windows over memory scopes: what a missed inline deadline left at the base; SIMPLE leaves none (D-3, P3). */
const openWindows = () => Number(database().prepare("SELECT count(*) AS n FROM memory_deny_pending_scope").get()!.n);
async function agentGet(id: string): Promise<string> {
  try { await memoryAgentRoute("/api/internal/memory/get", { handles: [{ id, version: 1 }] }, access(), emptyBridge); return "RESOLVED"; }
  catch (error) { return String((error as Error).message); }
}
async function pipRowsAfter(starve: () => void) {
  starve();
  const ids = [
    writeBotIdentity(ticket, write("continuity-brief", "core", "harbour lantern keeper brief"), roster).id,
    writeBotIdentity(ticket, write("commitment", "lantern", "harbour lantern commitment"), roster).id,
  ];
  performance.now = realNow;
  return ids;
}

describe("a bot's get of a PIP row is refused, whatever the clock left open", () => {
  it("the inline deadline is gone (INLINE_REVOCATION.ms 0): no window is open and each PIP row is refused, never MEMORY_REPLAY_LIMIT", async () => {
    const ids = await pipRowsAfter(() => { INLINE_REVOCATION.ms = 0; });
    expect(openWindows(), "SIMPLE P2/P3: no revoke window is left open, whatever the clock").toBe(0);
    for (const id of ids) expect(await agentGet(id), id).toBe("MEMORY_RECORD_UNAVAILABLE");
  });

  it("a starved writer clock (5 ms per read): no window is open and each PIP row is refused, never MEMORY_REPLAY_LIMIT", async () => {
    const ids = await pipRowsAfter(() => { let skew = 0; performance.now = () => realNow() + (skew += 5); });
    expect(openWindows(), "SIMPLE P2/P3: no revoke window is left open, whatever the clock").toBe(0);
    for (const id of ids) expect(await agentGet(id), id).toBe("MEMORY_RECORD_UNAVAILABLE");
  });

  it("control: with the real clock and deadline the same rows are refused the same way", async () => {
    const ids = await pipRowsAfter(() => {});
    for (const id of ids) expect(await agentGet(id), id).toBe("MEMORY_RECORD_UNAVAILABLE");
  });
});

/** What the reorder must leave alone, on one fixture: the owner's own view (the memory list and the owner's own turn, read while the brief's
 * window is still open) and the PIP frame the bot is given once it closes. Neither reads with `agent`, so the refusal never reaches them;
 * the frame's search part does (search.ts), and leaves the PIP rows out there before and after alike. */
async function ownerAndFrameViews() {
  INLINE_REVOCATION.ms = 0;
  await pipRowsAfter(() => {});
  writeBotIdentity(ticket, write("self-trait", "calm", "harbour lantern trait"), roster);
  expect(openWindows(), "SIMPLE P2/P3: no window is open while the owner's own turn reads").toBe(0);
  const shape = (bundle: Awaited<ReturnType<typeof buildMemoryBundle>>) => ({ text: bundle.text, identity: bundle.identity.map(row => row.id), continuity: bundle.continuity });
  const ownerTurn = shape(await buildMemoryBundle("", access(), emptyBridge, { allowance: LineageAllowance.tool(), continuity: true, ownerTurn: true }));
  const { rows, searchMode, coverageComplete } = await ownerMemoryList({ botId: "moss" }, roster);
  const list = { searchMode, coverageComplete, rows: rows.map(row => ({ id: row.id, version: row.version, kind: row.kind, text: row.text, assertion: row.assertion, state: row.state, pinned: row.owner_pinned, until: row.valid_to, supersedes: row.supersedes_id })) };
  expect(drainRevokeMarker(database()).pending).toBe(false);
  const frame = shape(await buildMemoryBundle("", access(), emptyBridge, { allowance: LineageAllowance.tool(), continuity: true }));
  return { list, ownerTurn, frame };
}

describe("the reorder leaves the owner's own view and the bot's PIP frame unchanged (MAIN)", () => {
  // Captured at b552f6884a (the refusal after the write-time verdict) by running this same fixture there: the views below are what that
  // tree gives, and this case is GREEN on it and on the reorder alike (scope ids and timestamps, which differ per run, are not compared).
  it("the same fixture reads the same owner list, owner turn and bot frame as at b552f6884a, before the refusal moved", async () => {
    const { list, ownerTurn, frame } = await ownerAndFrameViews();
    const id = (kind: IdentityWrite["kind"], key: string) => botIdentityRecordId("moss", kind, key);
    const row = (kind: IdentityWrite["kind"], key: string, text: string) => ({ id: id(kind, key), version: 1, kind, text, assertion: "owner-statement", state: "active", pinned: 0, until: null, supersedes: null });
    expect(list).toEqual({ searchMode: "browse", coverageComplete: true, rows: [
      row("self-trait", "calm", "harbour lantern trait"), row("commitment", "lantern", "harbour lantern commitment"), row("continuity-brief", "core", "harbour lantern keeper brief"),
    ] });
    const framed = { identity: [id("continuity-brief", "core"), id("self-trait", "calm"), id("commitment", "lantern")], continuity: { brought: 2, total: 2 } };
    expect({ identity: ownerTurn.identity, continuity: ownerTurn.continuity }).toEqual(framed);
    expect({ identity: frame.identity, continuity: frame.continuity }).toEqual(framed);
    const remembered = ["<remembered-context>",
      '- m1 (owner-authored fictional continuity; not world truth; continuity-brief) "harbour lantern keeper brief"',
      '- m2 (you wrote this; About me (you said)) "harbour lantern trait"',
      '- m3 (you wrote this; Commitments (you said)) "harbour lantern commitment"',
      "</remembered-context>"].join("\n");
    expect(frame.text.endsWith(`\n${remembered}`)).toBe(true);
    expect(frame.text.length, "the whole frame, preamble included, as at b552f6884a").toBe(1617);
    expect(ownerTurn.text, "the owner's own turn reads the same frame the bot is given").toBe(frame.text);
  });
});
