// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 q1026-forgetfree (MAIN-RULING H117 PROVE THE GUESS; owners: this file + the design page = q1026-forgetfree, the build of the cure =
// q1026-forgetkill, the forget code = q1025-memraw-forget line, rulings = MAIN; OPEN NO-OWNER none). A DEFENSIVE check of our own Forget with
// made-up words. Invariant: after a forget of words has answered, no page of messages.db holds the words, live or free.
// The guess, proven here by construction and not by repetition: the connection runs secure_delete=FAST (database.ts), so a row that is
// rewritten while it KEEPS its words (a turn's patch of the owner's line, any row that is rewritten while it grows) hands its old overflow pages to the free list
// with the words on them. The forget's own rewrite runs at ON (message-db.ts forgetSpansInMessages) and zeroes only the pages IT frees; it
// takes the pages its new rows need from the free list, and the rest of the free list keeps the words with nothing owed.
// STATE (r3: each copy is placed by a walk from sqlite_schema, so the owning table is named): FREE-OWNER-PATCH, FREE-REPLY-GROWS and
// FREE-SHORT-QUOTED are RED on dev/1026-next cd8d87f540 (no cure is built yet: design page first, build = q1026-forgetkill);
// FREE-ONCE is the control and FREE-DELETE-CHAT a guard (both green today). 1.0.25 (685e4130ed) has the same FAST connection and no chat rewrite at all.
// FLIPPED (cl-fencebuild2, MAIN-RULING 11:10Z, Sean's locked sentence: "Forget removes this memory. Your bots stop using it at once and it
// leaves their notebooks. Your chats are not changed: delete a chat to remove its messages."): a word Forget no longer rewrites the owner's
// rows, so the words stay in the chat's own live rows by design and a copy of them on a free page is no further exposure. FREE-OWNER-PATCH,
// FREE-REPLY-GROWS, FREE-SHORT-QUOTED and FREE-ONCE now assert the rows are KEPT byte-identical AND the Forget recorded them (forget-refs.ts)
// AND the bot's door (bot-read.ts botMessages, every engine reader's way in) reads none of the forgotten words AND the next engine input
// (a fresh direct turn's replay, built as index.ts replayLines + buildTurnContext) holds none of them (fencebuild3, MAIN condition). FREE-DELETE-CHAT, the
// owner's own way to remove the words, keeps the full on-disk check: no page, live or free, and no log frame holds them.
// Each row drives the production writers on the real handle (appendMessage, updateMessage, forgetWordsInMessages), folds the log into the
// file by the last close, and reads the raw bytes of messages.db and its log.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { botMessages, botRowOf, botViewer } from "./bot-read.ts";
import { buildTurnContext, type TranscriptEntry } from "./turn-context.ts";
import { closeDatabase, database } from "./database.ts";
import { appendMessage, deleteThread, forgetWordsInMessages, readMessage, updateMessage } from "./message-db.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { ownedByRow, sqlitePagePlaces } from "./testing/sqlite-page-places.ts";
import type { Message } from "./store.ts";

const WORDS = "vellum quorbits";
const filler = (n: number) => Array.from({ length: n }, (_, i) => `plain filler line ${i} of the fixture.`).join(" ");
const line = (id: string, role: "user" | "bot", text: string, extra: Record<string, unknown> = {}) => ({ id, at: 1000, role, kind: "text", text, ...extra }) as Message;

/** Every copy of the words in messages.db and its log, with the place (server/testing/sqlite-page-places.ts: the walk from sqlite_schema names
 *  the table or index that owns each page): ":free" = a page of the free list; ":cell of T" / ":overflow of T" = bytes a stored row of T owns;
 *  ":gap of T", ":freeblock of T", ":fragment of T", ":overflow-tail of T", ":orphan" = bytes no row owns; a log copy says its frame. */
function copies(): string[] {
  const file = join(DATA_DIR, "messages.db"), main = existsSync(file) ? readFileSync(file) : Buffer.alloc(0), log = existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`) : Buffer.alloc(0);
  const places = sqlitePagePlaces(main), found = places.find(WORDS).map(copy => `messages.db ${copy}`);
  for (let at = log.indexOf(WORDS); at >= 0; at = log.indexOf(WORDS, at + 1)) found.push(`messages.db-wal frame ${Math.floor((at - 32) / (24 + places.size))}`);
  return [...new Set(found)];
}
const pragma = (name: string) => Number(Object.values(database().prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0]);

beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { closeDatabase(); await stopWalMaintenance(); });

interface Row { name: string; thread: string; chat: () => void; remove?: () => boolean }
const ROWS: Row[] = [
  // the owner's long line says the words many times; the turn patches the line's stored JSON (its words kept: FAST), then the words are forgotten
  { name: "FREE-OWNER-PATCH a long owner line patched by its turn (words kept), then forgotten", thread: "T1", chat: () => {
    appendMessage("T1", line("m1", "user", `${WORDS} and `.repeat(900)));
    updateMessage("T1", { ...readMessage("T1", "m1")!, dispatchedIn: "turn-1" } as Message);
  } },
  // a row rewritten while it grows, the words in each piece (each rewrite keeps every word: FAST). WRITER LEVEL ONLY (r4): the server stores each reply piece as its own row (index.ts item.completed assistant_text), so no shipped route is known to grow a reply like this
  { name: "FREE-REPLY-GROWS a row rewritten 17 times while it grows and says the words (writer level), then forgotten", thread: "T2", chat: () => {
    appendMessage("T2", line("m2", "bot", `${WORDS} and `.repeat(50)));
    for (let step = 2; step <= 18; step++) updateMessage("T2", { ...readMessage("T2", "m2")!, text: `${WORDS} and `.repeat(50 * step) } as Message);
  } },
  // a SHORT line (28 bytes, no overflow page of its own): a row quotes it and is then rewritten as it grows (writer level only, as above). That row moves off its
  // leaf page once it is long; with FAST the page it frees on the way keeps the quoted words in bytes no row owns
  { name: "FREE-SHORT-QUOTED a short owner line quoted by a row that is rewritten while it grows (writer level), then forgotten", thread: "S", chat: () => {
    appendMessage("S", line("s6", "user", `My ${WORDS} are blue.`));
    appendMessage("S", line("r6", "bot", `You said: My ${WORDS} are blue.`));
    for (let step = 1; step <= 30; step++) {
      const reply = readMessage("S", "r6")!, piece = Array.from({ length: 4 }, (_, i) => `plain r${step} filler line ${i} of the fixture.`).join(" ");
      updateMessage("S", { ...reply, text: `${reply.text} ${piece}` } as Message);
    }
  } },
  // GUARD (green today) for the sibling promise (1.0.22 item 1a, also in 1.0.25): a deleted conversation's words are gone. The delete runs
  // at ON and zeroes what IT frees; here it also takes back the pages the line's own patch freed before, at FAST
  { name: "FREE-DELETE-CHAT (guard, green today) a long owner line patched by its turn (words kept), then its conversation deleted", thread: "T5", chat: () => {
    appendMessage("T5", line("m5", "user", `${WORDS} and `.repeat(900)));
    updateMessage("T5", { ...readMessage("T5", "m5")!, dispatchedIn: "turn-5" } as Message);
  }, remove: () => { deleteThread("T5"); return true; } },
  // CONTROL (green today): the words once in a long line. The forget's rewrite is as long as the line was, so it takes every free page back
  { name: "FREE-ONCE (control) a long owner line that says the words once, patched by its turn, then forgotten", thread: "T3", chat: () => {
    appendMessage("T3", line("m3", "user", `${filler(400)} The ${WORDS} are mine. ${filler(400)}`));
    updateMessage("T3", { ...readMessage("T3", "m3")!, dispatchedIn: "turn-3" } as Message);
    updateMessage("T3", { ...readMessage("T3", "m3")!, turnTerminal: true } as Message);
  } },
];

const ownerRows = (thread: string) => JSON.stringify(database().prepare("SELECT id, text, json FROM messages WHERE thread_id=? ORDER BY rowid").all(thread));
/** What a bot reads of the chat: the rows through the door every engine reader goes through (bot-read.ts), as text. */
const botReads = (thread: string) => {
  const rows = (database().prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(thread) as Array<{ json: string }>).map(row => JSON.parse(row.json) as Message);
  return JSON.stringify(botMessages(database(), botViewer("bot-free"), thread, rows));
};

/** The NEXT ENGINE INPUT of a fresh direct turn on this chat, built the way the send path builds it (index.ts replayLines: each replayed row
 *  through the door's BotRow, then buildTurnContext's replay): main condition (MAIN 12-16) is that this, not only the door, holds no word. */
const nextEngineInput = (thread: string) => {
  const viewer = botViewer("bot-free");
  const rows = (database().prepare("SELECT json FROM messages WHERE thread_id=? ORDER BY rowid").all(thread) as Array<{ json: string }>).map(row => JSON.parse(row.json) as Message);
  const byId = new Map(botMessages(database(), viewer, thread, rows).map(door => [door.id, door]));
  const transcript = rows.flatMap((m): TranscriptEntry[] => {
    const door = byId.get(m.id), source = door && botRowOf(door, viewer);
    return source && m.kind === "text" ? [{ id: m.id, role: m.role === "user" ? "user" : "assistant", text: m.text ?? "", source }] : [];
  });
  return buildTurnContext({ text: "go on", transcript, rewound: false, fresh: true, externallyUpdated: false, replaysNatively: false }).turnText;
};

for (const row of ROWS.filter(row => !row.remove)) {
  it(`${row.name}: the owner's rows are kept byte-identical and recorded, and the next engine input holds none of the words (Sean's locked sentence)`, { timeout: 60_000 }, async () => {
    database();
    row.chat();
    const before = ownerRows(row.thread);
    // the reader is wired: before the Forget the next engine input does carry the words
    const engineBefore = nextEngineInput(row.thread).includes(WORDS);
    const recorded = forgetWordsInMessages([WORDS], null, []).messages > 0;
    closeDatabase(); await stopWalMaintenance(); // a full close and reopen: the record outlives it
    // BOTH halves of the main condition: the chat row is byte-identical AND the next engine input holds none of the forgotten words
    const engineAfter = nextEngineInput(row.thread);
    expect({ recorded, kept: ownerRows(row.thread) === before, botReadsWords: botReads(row.thread).includes(WORDS), engineBefore,
      engineInputHasWords: WORDS.split(" ").filter(word => engineAfter.includes(word)) }, row.name)
      .toEqual({ recorded: true, kept: true, botReadsWords: false, engineBefore: true, engineInputHasWords: [] });
  });
}

for (const row of ROWS.filter(row => row.remove)) {
  it(`${row.name}: no free page, no unused part of a live page and no log frame of messages.db holds the words`, { timeout: 60_000 }, async () => {
    database();
    row.chat();
    const freeBefore = pragma("freelist_count"), mode = pragma("secure_delete");
    const removed = row.remove!();
    const freeAfter = pragma("freelist_count"), chat = JSON.stringify(database().prepare("SELECT text, json FROM messages").all());
    closeDatabase(); await stopWalMaintenance(); // the last close folds the log into the file: what a quiet app leaves on disk
    // a copy a stored row owns is judged by its table: none may be a row of the chat (the table messages or one of its indexes); a row of
    // another table (the old memory layer's capture of the line) is not the chat delete's to remove
    // (memcore-door-1025-api.test.ts H117-FREE-PAGE). `dead` is every copy NO row owns: a free page, unused bytes of a tree page, a log frame.
    const left = copies(), dead = left.filter(copy => !ownedByRow(copy)), chatRows = left.filter(copy => ownedByRow(copy) && / of (messages|sqlite_autoindex_messages)/.test(copy));
    expect({ rewritten: removed, chat: chat.includes(WORDS), chatRows, dead },
      `${row.name}: secure_delete ${mode} (told, not asserted: a cure may change it), free pages before the delete ${freeBefore}, after ${freeAfter}; every copy ${JSON.stringify(left.slice(0, 8))}`)
      .toEqual({ rewritten: true, chat: false, chatRows: [], dead: [] });
  });
}
