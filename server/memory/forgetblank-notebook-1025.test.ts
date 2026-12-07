// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank r3 (owner: q1025-forgetblank; ruling MAIN :17070 (2) e/f; the notebook sweep itself: workspace.ts forgetNotebookLines,
// its owed rows: settings.ts drainNotebookForgets). Entered through the Memory screen's route (memoryOwnerRoute "/api/memory/action" forget).
// (e) an owed row is never dropped unfinished: a row older than a week is still retried and its words leave the notebook.
// (f) a short forgotten line (under 8 characters) leaves the notebook when a line equals it; a longer line holding it stays.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { resetDataRootsForTest } from "../data-roots.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { readMemoryFile, writeMemoryFile } from "../workspace.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { initializeNotebookForgetOwed } from "./notebook-forget-owed.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryOwnerRoute } from "./settings.ts";

const NOW = Date.now() - 3_600_000;
const THREAD = "finch-direct";
const roster: MemoryRoster = { bots: [{ id: "finch", threadId: THREAD }], groups: [] };
useOutsideStoreFixture();
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
  setMemoryCaptureRoster(() => roster); setMemoryMode("active"); reconcileMemoryRoster(roster);
});
afterEach(() => closeDatabase());

function say(id: string, text: string) {
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(THREAD, id, NOW, text, JSON.stringify({ id, role: "user", kind: "text", text, at: NOW }));
  captureSource(database(), { id: `message:${THREAD}:${id}`, threadId: THREAD, messageId: id, kind: "text", speaker: "owner", outcome: "recorded", text });
}
const forget = (body: Record<string, unknown>) => memoryOwnerRoute("/api/memory/action", { action: "forget", ...body }, ownerMemoryTicket(), roster);
const notebookLines = () => readMemoryFile("finch").text.split("\n").filter(line => line.startsWith("- "));

it("(e) words owed to a notebook for more than a week are still removed by the next Forget, not dropped unfinished", async () => {
  writeMemoryFile("finch", "# Memory\n\n- The spare key is under the green pot.\n- The plant on my desk is a fern.\n");
  // a Forget eight days ago whose notebook rewrite never finished (the bot's notebook could not be saved then): its row is still owed
  initializeNotebookForgetOwed(database());
  database().prepare("INSERT INTO notebook_forget_owed(words,created_at) VALUES(?,?)").run(JSON.stringify(["The spare key is under the green pot."]), Date.now() - 8 * 24 * 60 * 60 * 1000);
  // today's Forget of another memory drains the owed rows
  say("m-fern", "The plant on my desk is a fern.");
  await forget({ kind: "source", id: `message:${THREAD}:m-fern` });
  // the behavioural assertion: the week-old owed words left the notebook too, and the row is done
  expect(notebookLines()).toEqual([]);
  expect(Number(database().prepare("SELECT count(*) AS n FROM notebook_forget_owed").get()!.n)).toBe(0);
});

it("(f) a short forgotten line leaves the notebook when a line equals it; a longer line holding it stays", async () => {
  writeMemoryFile("finch", "# Memory\n\n- No nuts.\n- No nuts in the kitchen cupboard on Sundays.\n");
  say("m-nuts", "No nuts");
  await forget({ kind: "source", id: `message:${THREAD}:m-nuts` });
  // the behavioural assertion: the equal short line went, the longer line stayed
  expect(notebookLines()).toEqual(["- No nuts in the kitchen cupboard on Sundays."]);
});
