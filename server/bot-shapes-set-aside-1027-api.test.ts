// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory set aside at this start (memory/open-set-aside.ts): "What shapes <bot>" still opens, as bots and settings are promised to, and shows
// no notes, because a turn is given none then. Real server, real routes; only pages of the stopped folder's messages.db are torn.
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
/** Bytes that are no page at all over the first page of a table (a torn write after a power cut). */
function tearTable(table: string): void {
  const file = join(fixture!.info.dataDir, "messages.db"), db = new DatabaseSync(file);
  const root = Number((db.prepare("SELECT rootpage FROM sqlite_schema WHERE name=?").get(table) as { rootpage: number }).rootpage);
  const size = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
  const fd = openSync(file, "r+");
  try { writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (root - 1) * size); } finally { closeSync(fd); }
}

it.each([["memory_records"], ["memory_records", "memory_tombstones"], ["memory_meta"]])("What shapes a bot opens while memory is set aside (torn: %s %s)", async (...tables) => {
  fixture = await launchVerificationServer(process.env);
  const call = async (path: string, method = "GET", body?: unknown) => {
    const { secret } = await (await fetch(`${fixture!.info.url}/api/desktop-secret`)).json() as { secret: string };
    const answer = await fetch(fixture!.info.url + path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: answer.status, body: await answer.json().catch(() => null) as any };
  };
  const bot = (await call("/api/bots", "POST", { name: "Moss" })).body.bot as { id: string };
  const before = await call(`/api/bots/${bot.id}/shapes`);
  const notes = (view: any) => view.rows.find((row: any) => row.id === "memory")?.text;
  expect(notes(before.body), "control: with memory on its notes are there").toMatch(/MEMORY\.md/);
  await fixture.stop(); for (const table of tables) if (table) tearTable(table); await fixture.restart();
  expect((await call("/api/health")).body.memoryIntegrity?.hold).toBe("MEMORY_UNREADABLE_AT_OPEN");
  const held = await call(`/api/bots/${bot.id}/shapes`);
  expect({ status: held.status, notes: held.body?.rows && notes(held.body), rows: held.body?.rows?.map((row: any) => row.id), error: held.body?.error })
    .toEqual({ status: 200, notes: "", rows: before.body.rows.map((row: any) => row.id), error: undefined });
}, 240_000);
