// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { ConversationDeletions, runConversationDeletion } from "../conversation-deletion.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { Store } from "../store.ts";
import { readApart } from "../testing/read-apart.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { closeMemoryIndexReader, indexCleanupOwed } from "./index-reader.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { runRevocationJobsNow, stopMemoryRevocation } from "./memory-revocation.ts";
import { rebuildSearchIndex } from "./model-adoption.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { pendingProjectionRecord, pendingProjectionRecords } from "./projection.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

const forgotten = "elmquartz", chat = "lindenopal", botWord = "mapleonyx", kept = "cedaragate";

function checkIndex(phase: string, ...remaining: string[]) {
  // Read before closing the writer so a last-close checkpoint cannot hide leftover WAL bytes.
  const files = readdirSync(DATA_DIR).filter(name => name.startsWith("memory-index.db"));
  expect(files).toContain("memory-index.db");
  const bytes = readApart(files.map(name => join(DATA_DIR, name)));
  const index = new DatabaseSync(join(DATA_DIR, "memory-index.db"), { readOnly: true });
  try {
    for (const word of [forgotten, chat, botWord, kept]) {
      const present = remaining.includes(word);
      const copies = files.filter((_, i) => bytes[i]?.includes(word));
      expect(copies.length > 0, `${phase} ${word} in ${copies.join(", ")}`).toBe(present);
      for (const query of ["entries WHERE instr(text, ?) > 0", "postings WHERE term = ?", "lexical WHERE lexical MATCH ?"]) {
        expect(!!index.prepare(`SELECT 1 FROM ${query}`).get(word), `${phase} ${word} in ${query}`).toBe(present);
      }
    }
  } finally { index.close(); }
}

it("Forget, Delete chat and Delete bot erase indexed words through restart and re-index while an archived note keeps its word", async () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  setMemoryMode("active");
  const deletions = new ConversationDeletions({ dataDir: DATA_DIR, database });
  const action = (body: unknown) => memoryOwnerRoute("/api/memory/action", body, ownerMemoryTicket(), store);
  async function remember(word: string) {
    const saved = await action({ action: "remember", actionId: `fixture-${word}`, text: `Remember the word ${word}` });
    if (!("record" in saved) || !saved.record) throw new Error("Missing saved note");
    return saved.record;
  }

  let helper: MemoryWorkerController | undefined;
  function start() {
    helper = new MemoryWorkerController({ startHoldMs: 0 });
    helper.start();
    helper.warmForIntent();
  }
  async function check(phase: string, ...remaining: string[]) {
    await vi.waitFor(() => {
      expect(helper?.status().ready).toBe(true);
      expect(pendingProjectionRecords(database(), 1)).toEqual([]);
      expect(indexCleanupOwed()).toBe(false);
    }, { timeout: 15_000 });
    checkIndex(phase, ...remaining);
  }
  async function stop() {
    await helper?.stop();
    helper = undefined;
    closeMemoryIndexReader();
  }

  try {
    const bot = store.createBot({ name: "Fixture" });
    const task = store.createTask(bot.id, "Fixture chat", false)!;
    reconcileMemoryRoster(store);
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: `My favorite word is ${chat}.` });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: `My favorite word is ${botWord}.` });
    for (let n = 0; n < 50; n++) {
      const work = claimMemoryJob("fixture");
      if (!work) break;
      publishMemoryWork(work, "fixture", captureWork(work));
    }
    const note = await remember(forgotten);
    const { id, version } = await remember(kept);
    expect(await action({ action: "archive", id, version })).toMatchObject({ record: { state: "archived" } });
    start();
    await check("indexed", forgotten, chat, botWord, kept);

    expect(await action({ action: "list", view: "search", query: forgotten })).toMatchObject({
      records: expect.arrayContaining([expect.objectContaining({ id: note.id })]),
    });
    const snapshot = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      db.exec("BEGIN");
      process.send(Boolean(db.prepare("SELECT 1 FROM lexical WHERE lexical MATCH ?").get(process.argv[2])));
      process.on("disconnect", () => db.close());
    `, join(DATA_DIR, "memory-index.db"), forgotten], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exit = once(snapshot, "exit");
    try {
      expect(await Promise.race([
        once(snapshot, "message").then(([found]) => found),
        exit.then(([code]) => { throw new Error(`Index snapshot exited: ${code}`); }),
      ])).toBe(true);
      await action({ action: "forget", kind: "record", id: note.id });
      transaction(runRevocationJobsNow);
      expect(await action({ action: "list", view: "search", query: forgotten })).toMatchObject({ records: [] });
      await vi.waitFor(() => {
        expect(pendingProjectionRecords(database(), 1)).toEqual([]);
        expect(indexCleanupOwed()).toBe(true);
      }, { timeout: 15_000 });
    } finally {
      if (snapshot.connected) snapshot.disconnect();
      await exit;
    }
    await check("Forget", chat, botWord, kept);

    const chatDelete = await runConversationDeletion(deletions, { threadIds: [task.threadId] }, () => store.deleteTask(bot.id, task.threadId));
    expect(chatDelete.result).toBeTruthy();
    expect(chatDelete.report.failed).toEqual([]);
    transaction(runRevocationJobsNow);
    await check("Delete chat", botWord, kept);

    const botDelete = await runConversationDeletion(deletions, { threadIds: [bot.threadId], botIds: [bot.id] }, () => store.deleteBot(bot.id));
    expect(botDelete.result).toBe(true);
    expect(botDelete.report.failed).toEqual([]);
    transaction(runRevocationJobsNow);
    await check("Delete bot", kept);

    await stop();
    start();
    await check("restart", kept);

    await stop();
    const rebuild = rebuildSearchIndex({ revision: "fixture" });
    expect(rebuild.started).toBe(true);
    await rebuild.done;
    expect(pendingProjectionRecord(database(), id, version)).toMatchObject([{ state: "archived", text: expect.stringContaining(kept) }]);
    start();
    await check("re-index", kept);
    expect(await action({ action: "restore-archive", id, version })).toMatchObject({ record: { state: "active", text: expect.stringContaining(kept) } });
    await check("restored", kept);
  } finally {
    await stop();
    deletions.dispose();
    stopMemoryRevocation();
    closeDatabase();
    await stopWalMaintenance();
  }
});
