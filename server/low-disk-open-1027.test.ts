// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27, real server starts that pass the start check (128 MB free) and then meet a write the disk has no room for. The failed step rolls back and
// gives its space back, so base a9df3402e4 ended each start with 74, met the same write at the next one, and the app never opened. The full disk
// is SQLite's own error (errcode 13) out of the one statement named here; every other write works, as on a disk with some room left.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { downgradeMemorySchema } from "./memory/schema.ts";
import { FULL_DISK_PRELOAD, desktopHeaders, healthOk, startServer, type Run } from "./testing/strict-fs.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

describe.skipIf(process.platform === "win32")("a start whose own write meets a full disk", () => {
  const root = mkdtempSync(join(tmpdir(), "low-disk-open-")), preload = join(root, "full.mjs"), runs: Run[] = [];
  writeFileSync(preload, FULL_DISK_PRELOAD);
  const begin = (home: string, port: number, fullAt?: string) => {
    const run = startServer(home, port, fullAt ? { FULL_AT: fullAt, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } : {}); runs.push(run); return run;
  };
  const stop = (run: Run) => waitForExit(run.child, { signal: "SIGTERM" });
  afterAll(async () => { for (const run of runs) if (run.exited() === undefined) await stop(run); rmSync(root, { recursive: true, force: true }); });
  const call = async (port: number, method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: await desktopHeaders(port), body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const names = async (port: number) => (await call(port, "GET", "/api/bots?messages=0")).body.bots.map((bot: { name: string }) => bot.name);
  /** A data folder with one bot, its memory tables in the format of the version before. */
  const olderFolder = async (name: string, port: number) => {
    const home = join(root, name), data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = begin(home, port);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    expect((await call(port, "POST", "/api/bots", { name: "Fixture One" })).status).toBe(201);
    await stop(first);
    const db = new DatabaseSync(join(data, "messages.db")); downgradeMemorySchema(db, 15); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    return { home, data };
  };
  /** What one Forget would leave half done: the saved line, and its words in the lists an older version searched with (a leftover view). */
  const word = "plainlanternlowdisk", saved = `The fixture gate word is ${word}.`;
  const rememberWithLeftovers = async (port: number) => {
    const kept = await call(port, "POST", "/api/memory/action", { action: "remember", actionId: "low-disk-remember-01", text: saved });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    return kept.body.record as { id: string; version: number };
  };
  const seedLeftovers = (data: string, record: { id: string; version: number }) => {
    const db = new DatabaseSync(join(data, "messages.db"));
    db.exec("INSERT INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES('view-0','g1',0,0,'building',1,'fixture',0,0)");
    db.prepare("INSERT INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('view-0','g1',?,1,?,?)").run(word, record.id, record.version);
    db.exec("UPDATE memory_recall_views SET state='ready'"); db.close();
  };
  const held = (data: string, record: { id: string }) => {
    const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try {
      return { text: (db.prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC").get(record.id) as { text: string } | undefined)?.text,
        terms: (db.prepare("SELECT count(*) AS n FROM memory_recall_view_terms WHERE record_id=?").get(record.id) as { n: number }).n };
    } finally { db.close(); }
  };
  /** The five ways Settings starts a Forget (memory/settings.ts FORGET_STAMP_ACTIONS). */
  const forgets = (record: { id: string; version: number }) => [
    { action: "forget", kind: "record", id: record.id, revision: record.version }, { action: "forget-pip", id: record.id, expectedVersion: record.version },
    { action: "notes-forget", phrase: word }, { action: "lines-forget", noteIds: [record.id] }, { action: "forget-retry" }];
  const noRoom = "Your disk is almost full, so memory is set aside for now. Nothing was deleted. Free some space, then restart Murage.";
  const version = (data: string) => { const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true }); try { return (db.prepare("SELECT schema_version AS v FROM memory_meta").get() as { v: number }).v; } finally { db.close(); } };

  it("an update of the memory tables that does not fit: the app opens without memory, chats take changes, and the next start with room finishes it", { timeout: 180_000 }, async () => {
    const port = await freePortBlock([0, 1], 21_031, 200), { home, data } = await olderFolder("update", port);
    for (const attempt of [1, 2]) {
      const run = begin(home, port, "UPDATE memory_revocation_index_build SET ready=0,cursor=NULL,done=0,total");
      expect(await healthOk(port, run), `start ${attempt}: ${run.out().slice(-4000)}`).toBe(true);
      expect(run.out()).toContain("[startup] memory set aside: could not open memory (LOW_DISK)");
      expect((await call(port, "GET", "/api/health")).body.diskLow, "the start is not read-only").toBeUndefined();
      const made = await call(port, "POST", "/api/bots", { name: `During ${attempt}` });
      expect(made.status).toBe(201);
      // deleting takes the chat's memory with it, so it waits for memory; the owner is told why and what to do
      expect(await call(port, "DELETE", `/api/bots/${made.body.bot.id}`)).toEqual({ status: 409, body: { code: "deletion_held",
        error: "Your disk is almost full, so Murage could not open its memory and cannot delete anything yet. Nothing was changed. Free some space, then restart Murage." } });
      expect(JSON.stringify((await call(port, "GET", "/api/memory/status")).body)).toContain("Your disk is almost full, so memory is set aside for now. Nothing was deleted. Free some space, then restart Murage.");
      await stop(run);
      expect(version(data), "undone whole").toBe(15);
    }
    expect([...readdirSync(home), ...readdirSync(data)].filter(name => /rescue/i.test(name)), "nothing is damaged, so no copy is made on a full disk").toEqual([]);
    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    expect(again.out()).not.toContain("memory set aside");
    const during = (await call(port, "GET", "/api/bots?messages=0")).body.bots.find((bot: { name: string }) => bot.name === "During 1");
    expect((await call(port, "DELETE", `/api/bots/${during.id}`)).status, "deleting works again").toBe(200);
    expect(await names(port)).toContain("Fixture One");
    await stop(again);
    expect(version(data)).toBeGreaterThan(15);
  });

  it("a Forget waits for room while a full disk holds memory: every way to ask for one is refused in plain words, and nothing of it is done", { timeout: 180_000 }, async () => {
    const port = await freePortBlock([0, 1], 21_071, 200), home = join(root, "forget"), data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = begin(home, port);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    const record = await rememberWithLeftovers(port);
    await stop(first);
    seedLeftovers(data, record);
    const db = new DatabaseSync(join(data, "messages.db")); downgradeMemorySchema(db, 15); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    expect(held(data, record), "fixture").toEqual({ text: saved, terms: 1 });

    const run = begin(home, port, "UPDATE memory_revocation_index_build SET ready=0,cursor=NULL,done=0,total");
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect(run.out()).toContain("[startup] memory set aside: could not open memory (LOW_DISK)");
    for (const body of forgets(record)) {
      const answer = await call(port, "POST", "/api/memory/action", body);
      expect({ action: body.action, status: answer.status, error: answer.body?.error, ...held(data, record) }).toEqual({ action: body.action, status: 409, error: noRoom, text: saved, terms: 1 });
    }
    await stop(run);

    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    const done = await call(port, "POST", "/api/memory/action", forgets(record)[0]);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await stop(again);
    expect(held(data, record), "with room the same Forget goes through whole").toEqual({ text: "", terms: 0 });
  });

  it("deleting waits for a full disk's hold on a folder of this version too", { timeout: 180_000 }, async () => {
    const port = await freePortBlock([0, 1], 21_091, 200), home = join(root, "current"), data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = begin(home, port);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    const bot = (await call(port, "POST", "/api/bots", { name: "Fixture One" })).body.bot as { id: string };
    await stop(first);
    // the lists an older version searched with are still owed their removal, and the disk has no room for it
    const db = new DatabaseSync(join(data, "messages.db")), current = version(data);
    db.exec("DELETE FROM transcript_index_state WHERE name='recall_views_1022'"); db.close();
    const run = begin(home, port, "UPDATE transcript_index_state SET done=");
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect({ version: version(data), aside: run.out().includes("memory set aside: could not open memory (LOW_DISK)") }).toEqual({ version: current, aside: true });
    expect(await call(port, "DELETE", `/api/bots/${bot.id}`)).toEqual({ status: 409, body: { code: "deletion_held",
      error: "Your disk is almost full, so Murage could not open its memory and cannot delete anything yet. Nothing was changed. Free some space, then restart Murage." } });
    expect(await names(port)).toContain("Fixture One");
    await stop(run);
    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    expect((await call(port, "DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
    await stop(again);
  });

  it("memory set aside for damage, and the disk is full by the time a chat is deleted: the answer names the disk", { timeout: 180_000 }, async () => {
    const port = await freePortBlock([0, 1], 21_111, 200), home = join(root, "damaged"), data = join(home, ".murage"); mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
    const first = begin(home, port);
    expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
    const bot = (await call(port, "POST", "/api/bots", { name: "Fixture One" })).body.bot as { id: string };
    await stop(first);
    const db = new DatabaseSync(join(data, "messages.db")); db.exec("DELETE FROM memory_meta; PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    const run = begin(home, port, "INTO memory_deny\\(kind,id,epoch,created_at\\) VALUES\\('thread'");
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect({ aside: run.out().includes("memory set aside"), forDisk: run.out().includes("(LOW_DISK)") }, "setup: damage, not the disk").toEqual({ aside: true, forDisk: false });
    expect(await call(port, "DELETE", `/api/bots/${bot.id}`)).toEqual({ status: 409, body: { code: "deletion_held",
      error: "Your disk is almost full, so Murage could not open its memory and cannot delete anything yet. Nothing was changed. Free some space, then restart Murage." } });
    expect(await names(port)).toContain("Fixture One");
    await stop(run);
    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    expect((await call(port, "DELETE", `/api/bots/${bot.id}`)).status, "with room the same chat goes").toBe(200);
    await stop(again);
  });

  it("any other write of the open that does not fit: the same start goes on read-only and the chats are read", { timeout: 180_000 }, async () => {
    const port = await freePortBlock([0, 1], 21_051, 200), { home, data } = await olderFolder("other", port);
    const run = begin(home, port, "CREATE TABLE IF NOT EXISTS inbox");
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    expect((await call(port, "GET", "/api/health")).body.diskLow?.mode).toBe("read-only");
    expect(await names(port)).toContain("Fixture One");
    await stop(run);
    const again = begin(home, port);
    expect(await healthOk(port, again), again.out().slice(-4000)).toBe(true);
    expect((await call(port, "POST", "/api/bots", { name: "After" })).status).toBe(201);
    await stop(again);
    expect(JSON.parse(readFileSync(join(data, "bots.json"), "utf8")).map((bot: { name: string }) => bot.name)).toEqual(expect.arrayContaining(["Fixture One", "After"]));
  });
});
