// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LASTRESORT-MIN M2 (designs/LASTRESORT-AUDIENCE-1018-MINIMAL.md, Q2 items 6-9): the last-resort replay for a non-owner audience is
// prepared by the reader its send fence uses. A reply carrying an audience-only revoke mark (a receipt flipped by a roster or scope change)
// is dropped at prepare, before the early return for a thread with nothing memory-made; the floor only ever withholds more, and a lookup
// that cannot be read drops the line. No reader (every other turn): the result is what it was.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { roomTranscriptWithoutMemory } from "../room-transcript.ts";
import type { Message } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { denyLookup } from "./deny-read.ts";
import type { LineageReader } from "./lineage-types.ts";
import { MEMBER, WritetimeFixture } from "./testing/writetime-fixture.ts";

const AUDIENCE_REVOKE = 7;
const READER: LineageReader = MEMBER;
const msg = (id: string, role: "user" | "bot", at: number): Message => ({ id, role, kind: "text", text: `${id} words`, at } as Message);
const LINES = [msg("o1", "user", 1), msg("g1", "bot", 2), msg("g2", "bot", 3)];
const floor = (reader?: LineageReader, lines: readonly Message[] = LINES, unproven = false) =>
  roomTranscriptWithoutMemory(LineageAllowance.tool(1_000_000_000), "D", lines, false, undefined, unproven, { whole: true, reader });
const ids = (result: { messages: Message[] } | undefined, lines: readonly Message[] = LINES) => (result?.messages ?? lines).map(m => m.id);

let f: WritetimeFixture;
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); f = new WritetimeFixture(database()); });
afterEach(() => { closeDatabase(); });

/** A channel person's thread: g1 and g2 were made with memory shared to the person; an audience-only mark then covers g1. */
function memoryThread(): void {
  f.db.prepare("INSERT INTO memory_revoke_audience(revoke_id) VALUES(?)").run(AUDIENCE_REVOKE);
  f.footprint(1, ["s-room"]);
  f.owner("D", "o1", 1).reply("D", "g1", 2, { memLsn: 5, footprint: 1 }).reply("D", "g2", 3, { memLsn: 5, footprint: 1 }).meta("deny_generation", 3);
  f.denyLine("D", 2, AUDIENCE_REVOKE).meta("deny_generation", 4);
}
/** Nothing memory-made in the thread (no footprint, no memory lsn), the same audience-only mark on g1. */
function plainThread(): void {
  f.db.prepare("INSERT INTO memory_revoke_audience(revoke_id) VALUES(?)").run(AUDIENCE_REVOKE);
  f.owner("D", "o1", 1).reply("D", "g1", 2).reply("D", "g2", 3).meta("deny_generation", 3);
  f.denyLine("D", 2, AUDIENCE_REVOKE).meta("deny_generation", 4);
}

it("(a) a reply carrying an audience-only mark is dropped for a non-owner reader; without the reader it is kept (the leak shape)", () => {
  memoryThread();
  expect(ids(floor())).toContain("g1");
  expect(ids(floor(READER))).toEqual(["o1", "g2"]);
});

it("(b) a thread with nothing memory-made still gets an explicit floor for a reader, never undefined", () => {
  plainThread();
  expect(floor()).toBeUndefined();
  const result = floor(READER);
  expect(result).toBeDefined();
  expect(ids(result)).toEqual(["o1", "g2"]);
  expect(result!.withheld.size).toBe(0);
  expect(result!.checked).toEqual(new Set(["o1", "g1", "g2"]));
});

it("(c) a lookup that cannot be read drops the line (fails closed)", () => {
  memoryThread();
  f.db.exec("DROP TABLE memory_deny_point");
  const dropped = ids(floor(READER));
  expect(dropped).not.toContain("g1");
  expect(dropped).not.toContain("g2");
});

it("(d) no reader: the result is exactly today's (undefined for a thread with nothing memory-made, the line kept where only the audience mark is set)", () => {
  plainThread();
  expect(floor()).toBeUndefined();
  expect(floor({ audience: null })).toBeUndefined(); // an owner (content) reader is not an audience reader: the floor ignores it
});

it("(d2) no reader, a memory-held thread: the audience mark drops nothing and withholds nothing", () => {
  memoryThread();
  expect(ids(floor())).toEqual(["o1", "g1", "g2"]);
  expect(floor()!.withheld.size).toBe(0);
});

it("(e) additive: a reply the owner forgot stays dropped for a reader that would show it (the content rule is not replaced)", () => {
  memoryThread();
  f.db.prepare("DELETE FROM memory_deny_point").run(); // g1 and g2 are audience-shown now
  f.tombstone("source", "message:D:g1");
  expect(ids(floor(READER))).toEqual(["o1", "g2"]);
  expect(ids(floor())).toEqual(["o1", "g2"]); // and without a reader too: today's behaviour, unchanged
});

it("(f) additive: words nobody proved are the owner's (unproven) plus a reader and NO marks: the memory-made replies stay dropped (a replace of the union would lose them)", () => {
  f.footprint(1, ["s-room"]);
  f.owner("D", "o1", 1).reply("D", "g1", 2, { memLsn: 5, footprint: 1 }).reply("D", "g2", 3, { memLsn: 5, footprint: 1 }).meta("deny_generation", 3);
  expect(ids(floor(undefined, LINES, true))).toEqual(["o1"]); // control: today's unproven rule alone
  expect(ids(floor(READER, LINES, true))).toEqual(["o1"]);
  expect(ids(floor(READER, LINES, false))).toEqual(["o1", "g1", "g2"]); // control: no unproven, no marks, nothing to drop
});

// Astra F2: the rows above build their own refs and readers, so they cannot see the production call sites. These read index.ts (as
// direct-replay-without-memory.test.ts does) and pin the owner-only tag at both producers and the reader at all three floors.
const index = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
it("(g) wiring: direct and room minimal prompts use only fresh human input; the only stored replay is the direct one named line by line (SABLE-IDENTITY-1020)", () => {
  expect(index).toContain('? recentReplayPrompt(turnLineage, { rawHumanText,');
  expect(index).toContain('if (!lastResortReplay) transcript = [];');
  expect(index).toContain('let directPrompt = memoryLastResort ? messageOnlyPrompt(turnLineage,');
  expect(index).toContain('let roomPrompt = roomLastResort ? messageOnlyPrompt(roomTurnLineage,');
  // 86ee86ba71 (M304 room history on native ACP resume): the room's ordinary prompt names its own shown lines as replay refs so
  // the send fence checks them; that is the one use, in the buildPrompt branch, never in the last-resort messageOnlyPrompt
  expect(index.match(/ownReplayRefs\(/g)).toHaveLength(1);
  expect(index).toMatch(/let roomPrompt = roomLastResort \? messageOnlyPrompt\(roomTurnLineage, [^\n]*\) : buildPrompt\(undefined, \[promptPart\(decorateRoomText\(roomTurnText\), \[\n(?:[^\n]*\n){3}\s*\.\.\.ownReplayRefs\(threadId, roomOwnShownIds\.filter\(id => !roomEmittedIds\.has\(id\)\), roomOwnerAudience \? "content" : undefined\),\n/);
  expect(index).toContain('userMessage.role === "user" ? userMessage.text : undefined');
  expect(index).toContain('roomHumanInput.text : undefined');
  expect(index).toContain('transcript = [];');
  expect(index).toContain('memoryContext:memoryLastResort || selectiveDropped ? undefined');
  expect(index).toContain('memoryContext:roomLastResort || roomSelectiveDropped ? undefined');
});
it.each([
  { room: false, owner: false },
  { room: false, owner: true },
  { room: true, owner: false },
  { room: true, owner: true },
])("(h) a last rebuild prepares its floor for the turn's actual audience (room=$room, owner=$owner)", async ({ room, owner }) => {
  const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
  const server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const dir = process.env.MURAGE_DATA_DIR;
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (!url.endsWith('/server/room-transcript.ts')) return next(url, context);
      const source = fs.readFileSync(new URL(url), "utf8");
      const input = String(source), anchor = 'export function roomTranscriptWithoutMemory(';
      if (input.split(anchor).length !== 2) throw Error('replay floor observation anchor missing');
      return {format:'module-typescript', shortCircuit:true, source: input.replace(anchor, 'function floorForTurn(') + \`
        export const roomTranscriptWithoutMemory: typeof floorForTurn = (...args) => {
          const audience = args[6]?.reader?.audience;
          const caller = new Error().stack?.split('\\\\n')[2] ?? '';
          const result = floorForTurn(...args);
          appendFixtureFloor({threadId: args[1], caller, audience: audience === undefined ? 'none' : audience === null ? 'content' : audience.owner ? 'owner' : 'member'});
          return result;
        };
        import {appendFileSync as appendFixtureFile} from 'node:fs';
        const appendFixtureFloor = value => appendFixtureFile(process.env.MURAGE_DATA_DIR + '/floor-readers', JSON.stringify(value) + '\\\\n');
      \`};
    }});
    const {BUILT_IN_DRIVERS} = await import(${moduleUrl("server/drivers/builtIn.ts")});
    const {makeLateTerminalDriver} = await import(${moduleUrl("server/testing/fake-late-terminal-driver.ts")});
    const driver = makeLateTerminalDriver({fencedDefaults:true}), create = driver.create.bind(driver);
    driver.create = async input => {
      const instance = await create(input), send = instance.adapter.sendTurn.bind(instance.adapter);
      let n = 0;
      instance.adapter.sendTurn = async turn => {
        const gate = path.join(dir,'floor-gate-' + ++n);
        fs.writeFileSync(gate + '.waiting',turn.threadId);
        await new Promise(resolve => {
          const poll = setInterval(() => {
            if (!fs.existsSync(gate)) return;
            clearInterval(poll);
            resolve();
          },10);
        });
        return send(turn);
      };
      return instance;
    };
    BUILT_IN_DRIVERS.push(driver);
    const config = path.join(dir,'config.json'), cfg = JSON.parse(fs.readFileSync(config,'utf8'));
    cfg.instances.floor = {driver:'fakeLateTerminal',environment:{
      FAKE_LATE_PLAIN_SESSION:'1', FAKE_LATE_DUMP_FRAME:'1', FAKE_LATE_DUMP:path.join(dir,'floor-dump'),
    }};
    fs.writeFileSync(config,JSON.stringify(cfg));
  ` });
  try {
    const { url, dataDir, logPath } = server.info;
    const { secret } = await (await fetch(url + "/api/desktop-secret")).json() as { secret: string };
    const api = async <T = unknown>(method: string, route: string, body?: unknown, owner = true): Promise<T> => {
      const reply = await fetch(url + route, {
        method,
        headers: { "content-type": "application/json", ...(owner ? { "x-murage-surface": "desktop", "x-murage-surface-secret": secret } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = await reply.json();
      expect(reply.ok, `${method} ${route}: ${JSON.stringify(payload)}`).toBe(true);
      return payload as T;
    };
    const rows = (name: string) => {
      const file = join(dataDir, name);
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    };
    const { bot } = await api<{ bot: { id: string; threadId: string } }>("POST", "/api/bots", { name: "Replay floor fixture", modelSelection: { instanceId: "floor", model: "late-1" } });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const group = room ? (await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", { name: "Replay floor room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group : undefined;
    const threadId = group?.threadId ?? bot.threadId;
    const route = room ? `/api/groups/${group!.id}/messages` : `/api/bots/${bot.id}/messages`;
    const replies = async () => (await api<{ messages: Message[] }>("GET", `/api/threads/${threadId}/messages?limit=100`)).messages.filter(row => row.text === "Hello from late").length;
    const readers = () => rows("floor-readers").filter(row => row.threadId === threadId);
    const gate = (attempt: number) => join(dataDir, `floor-gate-${attempt}`);
    const awaitGate = (attempt: number) => expect.poll(() => existsSync(gate(attempt) + ".waiting") ? readFileSync(gate(attempt) + ".waiting", "utf8") : null, { timeout: 25000 }).toBe(threadId);
    await api("POST", route, { threadId, text: "Earlier fixture exchange" }, owner);
    await awaitGate(1);
    writeFileSync(gate(1), "");
    await expect.poll(replies, { timeout: 25000 }).toBe(1);
    await api("POST", route, { threadId, text: "Answer from fresh input" }, owner);
    let beforeLast = 0;
    for (const [step, mode] of ["off", "active", undefined].entries()) {
      const attempt = step + 2;
      await awaitGate(attempt);
      if (step === 1) beforeLast = readers().length;
      if (mode) await api("POST", "/api/memory/action", { action: "configure", mode });
      writeFileSync(gate(attempt), "");
    }
    await expect.poll(replies, { timeout: 25000 }).toBe(2);
    expect(rows("floor-dump").filter(row => row.threadId === threadId && row.prompt)).toHaveLength(2);
    expect(readFileSync(logPath, "utf8")).toContain(`fence recovery tier=2 thread=${threadId}`);
    const lastReaders = readers().slice(beforeLast).filter(row => room ? row.caller.includes("roomFloorNow") : row.caller.includes("roomTranscriptWithoutMemory"));
    expect(lastReaders.at(-1)?.audience).toBe(owner ? "content" : "member");
  } finally { await server.close(); }
}, 180000);

it("(i) additive (Astra F1): a copy whose original the owner forgot is shown by the audience lookup yet dropped by the content path; the floor still drops it", () => {
  f.footprint(1, ["s-room"]);
  f.owner("D", "o1", 1).reply("D", "g1", 2, { memLsn: 5, footprint: 1 }).reply("D", "g2", 3, { memLsn: 5, footprint: 1 }).owner("U", "x", 9).meta("deny_generation", 3);
  const lines = [LINES[0], { ...LINES[1], copyOf: { threadId: "U", messageIds: ["x"] } } as Message, LINES[2]];
  f.tombstone("source", "message:U:x"); // the owner forgot the original
  // premise: the audience lookup on D shows g1 (the forgotten original is on another thread, no mark on D)
  expect(denyLookup(f.db, { threadId: "D", lines: [{ messageId: "g1", author: "generated" as const }] }, READER).get("g1")?.state).toBe("shown");
  expect(ids(floor(READER, lines), lines)).toEqual(["o1", "g2"]);
  expect(ids(floor(undefined, lines), lines)).toEqual(["o1", "g2"]); // today's behaviour, unchanged
});
