// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memtruth (ASTRA-MEMCLAIMS rows 3 and 4).
// Row 3: when the owner's pins do not all fit the frame, the prompt limit is kept, and every pin left out stays addressable: the bundle
// gives the bot its id and version, and memory_get reads it through the same scoped checks. Bundles are built by buildMemoryBundle,
// the builder turn dispatch calls, with the availableContextTokens server/index.ts computes.
// Row 4: an engine session that is fresh or reset and gets only part of the history (an omitted-lines notice) is told to recover
// durable facts through the same scoped lookup and to say so when it cannot. buildTurnContext is what dispatch sends the engine.
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { buildMemoryBundle, pinBudget } from "./bundle.ts";
import { memoryAgentRoute } from "./routes.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { buildTurnContext, replayMetadata, type TranscriptEntry } from "../turn-context.ts";
import { lineSource } from "../testing/bot-row.ts";

const roster = { bots: [{ id: "moss", threadId: "private" }], groups: [] };
const bridge = { search: async () => ({ hits: [], vectorRows: 0 }) };
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); reconcileMemoryRoster(roster); });
function access() {
  const registry = new InternalCapabilities(), generation = registry.begin("moss", "private");
  const token = registry.mint({ botId: "moss", threadId: "private", generation, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
}
function scopeId() { return String((database().prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key='moss'").get() as any).id); }
/** An active owner-statement fact the owner pinned, as an install already holding pins has it. */
function pinnedFact(text: string) {
  const id = randomUUID();
  database().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',1,?,NULL,NULL,?)").run(id, scopeId(), text, Date.now(), Date.now());
  return id;
}
const line = (topic: string) => `Standing instruction about ${topic}: ` + `keep the ${topic} notes short, dated and in the shared folder; `.repeat(6);

describe("W3 owner pins the frame has no room for stay addressable", () => {
  it("a 4K model leaves pins out of the frame, and each one left out is named by id and version and read back by memory_get", async () => {
    const ids = ["invoices", "meetings", "travel", "hiring", "backups"].map(topic => pinnedFact(line(topic)));
    const built = await buildMemoryBundle("What should I do next?", access(), bridge, { allowance: LineageAllowance.tool(), availableContextTokens: 4096 });
    const dropped = built.droppedPins ?? [];
    expect(dropped.length).toBeGreaterThan(0);
    expect(built.pinned.length + dropped.length).toBe(ids.length);
    // the frame keeps its limit, the lookup line included: the pin share is never passed, and the left-out pins' words are not in the prompt
    expect(built.tokenCount).toBeLessThanOrEqual(pinBudget(4096));
    for (const pin of dropped) expect(built.text).not.toContain(String(database().prepare("SELECT text FROM memory_records WHERE id=?").get(pin.id)!.text).slice(0, 60));
    // every pin left out is addressable from the prompt the bot reads
    expect(dropped.filter(pin => !built.text.includes(JSON.stringify({ id: pin.id, version: pin.version })))).toEqual([]);
    // and the address reads it through the same scoped lookup
    const read = await memoryAgentRoute("/api/internal/memory/get", { handles: dropped.map(pin => ({ id: pin.id, version: pin.version })) }, access(), bridge) as { records: Array<{ id: string; text: string }> };
    expect(read.records.map(record => record.id)).toEqual(dropped.map(pin => pin.id));
  });

  it("W3b many short pins leave little room: the lookup line still fits the share, naming what fits and counting the rest", async () => {
    const ids = Array.from({ length: 12 }, (_, n) => pinnedFact(`Pinned rule ${n}: file the weekly notes by Friday.`));
    const built = await buildMemoryBundle("What should I do next?", access(), bridge, { allowance: LineageAllowance.tool(), availableContextTokens: 4096 });
    const dropped = built.droppedPins ?? [];
    expect(dropped.length).toBeGreaterThan(1);
    expect(built.pinned.length + dropped.length).toBe(ids.length);
    expect(built.tokenCount).toBeLessThanOrEqual(pinBudget(4096));
    const named = dropped.filter(pin => built.text.includes(JSON.stringify({ id: pin.id, version: pin.version }))).length;
    const more = Number(/(\d+) more that memory_search finds/.exec(built.text)?.[1] ?? 0);
    expect(named + more).toBe(dropped.length);
  });

  it("a model with room for every pin adds no address line", async () => {
    pinnedFact(line("invoices"));
    const built = await buildMemoryBundle("What should I do next?", access(), bridge, { allowance: LineageAllowance.tool(), availableContextTokens: 200_000 });
    expect(built.droppedPins).toBeUndefined();
    expect(built.text).not.toContain("left out of this frame");
  });
});

const u = (text: string): TranscriptEntry => ({ role: "user", text, source: lineSource(text) });
const a = (text: string): TranscriptEntry => ({ role: "assistant", text, source: lineSource(text) });
const RECOVERY = /^\[This engine session was given only part of the conversation\. Murage keeps the full record: before relying on an earlier detail that is not shown, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history\.\]$/;

describe("W4 an engine session that gets only part of the history recovers through lookup and says so", () => {
  const transcript = [u("q1"), a("a1"), u("q2"), a("a2")];
  const ROWS: Array<{ name: string; input: Partial<Parameters<typeof buildTurnContext>[0]>; partial: boolean }> = [
    { name: "fresh session (engine switch), 12 lines left out", input: { fresh: true, omitted: 12 }, partial: true },
    { name: "session reset by Murage, older rows exist uncounted", input: { fresh: true, sessionRestarted: true, omittedMore: true }, partial: true },
    { name: "rewind, 3 lines left out", input: { rewound: true, omitted: 3 }, partial: true },
    { name: "transcript-replay driver (replays natively), 5 lines left out", input: { fresh: true, replaysNatively: true, omitted: 5 }, partial: true },
    { name: "fresh session with the whole history", input: { fresh: true, omitted: 0 }, partial: false },
  ];
  for (const row of ROWS) it(row.name, () => {
    const out = buildTurnContext({ text: "now", transcript, currentInstanceId: "inst-a", rewound: false, fresh: false, externallyUpdated: false, replaysNatively: false, ...row.input } as Parameters<typeof buildTurnContext>[0]);
    const lines = out.turnText.split("\n");
    expect(lines.filter(text => RECOVERY.test(text)).length).toBe(row.partial ? 1 : 0);
    // the recovery line comes right after the line that says what was left out
    if (row.partial) expect(lines[lines.findIndex(text => RECOVERY.test(text)) - 1]).toMatch(/not shown\.\]$/);
  });
  it("the session-recovery metadata the drivers replay carries it after the notice", () => {
    expect(replayMetadata(7, true).split("\n").slice(1)).toEqual(["[7 earlier lines of this conversation are not shown.]", expect.stringMatching(RECOVERY)]);
    expect(replayMetadata(0, true).split("\n")).toHaveLength(1);
  });
});
