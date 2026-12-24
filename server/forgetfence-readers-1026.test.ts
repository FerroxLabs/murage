// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, the readers with no witness of their own (cl-fencebuild1b OPEN; DESIGN-FORGET-FENCE-1216 ADDENDUM 3 item 3). Owners: these
// witnesses and forget-refs.ts = MC63 (cl-fencebuild2); memory/fence-recovery.ts and memcore/chat-windows.ts = q1025-memraw-forget;
// working-context.ts = its module owner. OPEN NO-OWNER: none.
//   READ-RECOVERY the last-resort rebuild (fence-recovery.ts recentReplayPrompt) refuses a line a Forget recorded; a clean line builds
//   READ-WINDOWS  a memcore chat window is cut without a recorded line; its clean neighbour stays searchable
//   READ-CARD     a word Forget records a project card whose title holds the words, and an engine reads that title as "a card"
//   READ-CARD-PATH the same through the real paths (cl-fencebuild4, mutants M8/M9): the store's word Forget reads the card titles from
//                 project_work_items itself (store.ts projectCardTitles) and the bot's working-context card line (working-context.ts
//                 projectCardLines) labels the recorded card "a card"; the board row keeps its title, an unmatched card keeps its own
// The refs are written as rows of transcript_index_state in the stored shape (forget-refs.ts), so the file runs unchanged on the base.
// Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { appendMessage, forgetWordsInMessages } from "./message-db.ts";
import { recentReplayPrompt } from "./memory/fence-recovery.ts";
import * as windows from "./memcore/chat-windows.ts";
import { openSqlite } from "./sqlite-open.ts";
import { Store, type Message } from "./store.ts";
import { setExecutionStore } from "./execution-audience.ts";
import { channelToProjectRows } from "./project-settings.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { workingContextPrompt } from "./working-context.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const STATE_DDL = "CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID";
const refName = (threadId: string, kind: string, id: string) => `forget_ref:${threadId}\u0001${kind}\u0001${id}`;
const refsModule = await import("./forget-refs.ts").catch(() => null) as { engineTitle?(db: unknown, threadId: string, kind: "card", title: string, options: { cardId: string }): string;
  forgottenForEngine?(db: unknown, threadId: string): { card?(id: string): boolean } } | null;

async function closeAll() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterAll(async () => { await closeAll(); });

it("READ-RECOVERY the last-resort rebuild refuses a line a word Forget recorded, and builds from a clean one", async () => {
  appendMessage("t-rec", { id: "m-rec-gone", at: 1, role: "user", kind: "text", text: "Fixture: the Thimblecrest code is 4471." } as unknown as Message);
  appendMessage("t-rec", { id: "m-rec-clean", at: 2, role: "user", kind: "text", text: "Fixture: paint the gate." } as unknown as Message);
  database().prepare("INSERT INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, 1, 0)").run(refName("t-rec", "message", "m-rec-gone"));
  await closeAll(); // the record outlives a reopen
  const build = (messageId: string) => { try { recentReplayPrompt(undefined, { rawHumanText: "go on", frame: "frame", now: "now", history: "User: a line", lines: [{ threadId: "t-rec", messageId }] }); return "built"; }
    catch (error) { return (error as Error).message; } };
  expect({ forgotten: build("m-rec-gone"), clean: build("m-rec-clean") }).toEqual({ forgotten: "MEMORY_CONTEXT_REVOKED", clean: "built" });
});

it("READ-WINDOWS a memcore chat window is cut without a recorded line; its clean neighbour stays searchable", () => {
  vi.useFakeTimers();
  const core = openSqlite(":memory:"), messages = openSqlite(":memory:");
  const gone: Message = { id: "m-win-gone", role: "user", kind: "text", text: "marrowglint", at: 1 };
  const kept: Message = { id: "m-win-kept", role: "user", kind: "text", text: "copperfern", at: 2 };
  try {
    messages.exec("CREATE TABLE messages(thread_id TEXT, seq INTEGER, json TEXT)");
    messages.exec(STATE_DDL);
    messages.prepare("INSERT INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, 1, 0)").run(refName("chat", "message", gone.id));
    const insert = messages.prepare("INSERT INTO messages VALUES('chat',?,?)");
    windows.setChatWindowHost({ core: () => core, messages: () => messages, placeOf: () => "place", excluded: () => false, shown: () => true });
    insert.run(1, JSON.stringify(gone)); windows.chatRowCommitted("chat", 1, true);
    insert.run(2, JSON.stringify(kept)); windows.chatRowCommitted("chat", 2, true);
    vi.advanceTimersByTime(100);
    const search = (query: string) => windows.searchWindows(query, ["place"], 1, "reader").map(hit => hit.text);
    expect({ gone: search("marrowglint"), kept: search("copperfern") }).toEqual({ gone: [], kept: ["Owner: copperfern"] });
  } finally { windows.setChatWindowHost(null); messages.close(); core.close(); vi.useRealTimers(); }
});

it("READ-CARD a word Forget records a project card whose title holds the words; an engine reads it as \"a card\", the owner's title is unchanged", () => {
  appendMessage("t-proj", { id: "m-proj", at: 1, role: "user", kind: "text", text: "Fixture: the board." } as unknown as Message);
  const title = "Ship the Wexhollow crate";
  forgetWordsInMessages(["Wexhollow"], null, [], [{ kind: "card", threadId: "t-proj", id: "card-1", title }] as never);
  const db = database();
  const recorded = Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(refName("t-proj", "card", "card-1")));
  const engine = refsModule?.engineTitle ? refsModule.engineTitle(db, "t-proj", "card", title, { cardId: "card-1" }) : title;
  const other = refsModule?.engineTitle ? refsModule.engineTitle(db, "t-proj", "card", "Paint the gate", { cardId: "card-2" }) : "Paint the gate";
  expect({ recorded, engine, other }).toEqual({ recorded: true, engine: "a card", other: "Paint the gate" });
});

it("READ-CARD-PATH the store's word Forget records a matched card from the board, and the bot's working context reads it as \"a card\"", () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  setExecutionStore(store);
  const bot = store.createBot({ name: "Card reader fixture", section: "Cards" });
  const room = store.createGroup("Board fixture", [bot.id]);
  const db = database();
  channelToProjectRows(db, { groupId: room.id, bulletin: "", leadBotId: bot.id, now: 1 });
  const card = db.prepare(`INSERT INTO project_work_items(id, group_id, number, title, assignee_bot_id, state, position, created_by, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, 'todo', ?, 'owner', 1, 1)`);
  card.run("card-path-gone", room.id, 1, "Ship the Wexhollow crate", bot.id, 1);
  card.run("card-path-kept", room.id, 2, "Paint the gate", bot.id, 2);
  const read = () => workingContextPrompt(LineageAllowance.tool(1_000_000_000), true, { botId: bot.id, currentThreadId: "none", bots: [{ id: bot.id, threadId: bot.threadId }],
    groups: [{ id: room.id, name: "Board fixture", threadId: room.threadId, memberIds: [bot.id] }], routines: [], now: Date.now() + 1, venueKinds: new Map([[room.id, "project" as const]]) });
  // the bot's line for card #n on the record (working-context.ts projectCardLines)
  const cardLine = (text: string, number: number) => text.split("\n").find(line => line.includes(`on record: #${number} `));
  // setup guard: before the Forget the bot reads both cards by their titles
  expect(cardLine(read(), 1)).toContain("Wexhollow");
  store.forgetWordsInChats(["Wexhollow"], null);
  const after = read();
  console.info("READ-CARD-PATH", JSON.stringify({ one: cardLine(after, 1), two: cardLine(after, 2) }));
  const titles = db.prepare("SELECT id, title FROM project_work_items WHERE group_id=? ORDER BY number").all(room.id) as Array<{ id: string; title: string }>;
  // (cl-fencebuild5) the store's Forget also has memory withhold the matched card (deny-read), so its line may be left out whole: either
  // way the bot never reads the words, and never the card under its title
  const one = cardLine(after, 1);
  expect({
    recorded: Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(refName(room.threadId, "card", "card-path-gone"))),
    words: after.includes("Wexhollow"), label: one === undefined || one.includes("\"a card\""), kept: cardLine(after, 2)?.includes("Paint the gate"),
    board: titles.map(row => row.title),
  }).toEqual({ recorded: true, words: false, label: true, kept: true, board: ["Ship the Wexhollow crate", "Paint the gate"] });
  // M9 through the real reader: a card the Forget record names while memory still shows it (no deny row for it) is labelled "a card" by the
  // working-context card line itself (working-context.ts projectCardLines), and the board keeps its title
  card.run("card-path-ref", room.id, 3, "Stack the Quorrindell logs", bot.id, 3);
  expect(cardLine(read(), 3), "setup: memory shows the card").toContain("Quorrindell");
  db.prepare("INSERT INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, 1, 0)").run(refName(room.threadId, "card", "card-path-ref"));
  const labelled = read();
  expect({ line: cardLine(labelled, 3), words: labelled.includes("Quorrindell") }).toEqual({ line: expect.stringContaining("#3 [not started] \"a card\""), words: false });
});
