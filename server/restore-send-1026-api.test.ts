// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 q1026-restoresend (owners: this witness = q1026-restoresend; the Forget stamp fence it exercises = q1026-forgetresend
// (memory/forget-stamp.ts, memcore/restore-forgets.ts carryCoreForgets); rulings = MAIN; OPEN NO-OWNER none). Made-up words only.
// RS1 RESTORE-RESEND: a send delivered AFTER a backup whose acknowledgement was lost stays in the page's outbox (renderer localStorage,
// lib/drafts.ts OUTBOX_KEY, which an installation restore does not touch: it lives in Electron userData, not the data folder). After the
// real restore of that backup (writeInstallationArchive, restoreInstallation, review and activation) the restored messages.db does not know
// the send id, so the send-store check alone would admit it as new (send-store.ts accept). The page's automatic retry carries the Forget
// stamp it held at the press (send-delivery.ts begin, store.tsx api() ?autoRetry=); every restore writes the restored folder a fresh stamp
// (restore-forgets.ts carryCoreForgets), so the page's own check no longer matches and the server refuses the retry 409 on its first tick
// (index.ts handleRequest A1) with nothing stored and no second turn: the words go back to the owner (send-delivery.ts finishFailed).
// RS2 NORMAL RETRY: after the same restore, a press whose first attempt never arrived is retried automatically with the stamp the page
// holds now, and is admitted and stored once.
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";

let server: VerificationServer, desktop: Record<string, string>;
const scratch = mkdtempSync(join(tmpdir(), "restoresend-"));

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${server.info.url}${path}`, {
    method, signal: AbortSignal.timeout(30_000),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...desktop },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: json };
}
async function signIn() {
  const secret = (await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}
const stamp = async (): Promise<string> => {
  const read = await call("GET", "/api/forget-stamp");
  expect(read.status, `set-up: the stamp read ${JSON.stringify(read.body)}`).toBe(200);
  expect(typeof read.body?.stamp, "set-up: the stamp is a string").toBe("string");
  return read.body.stamp;
};
/** The owner_sends rows holding this send id, read from the stopped-or-running server's messages.db. */
const rows = (sendId: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try { return Number((db.prepare("SELECT count(*) AS n FROM owner_sends WHERE send_id=?").get(sendId) as { n: number }).n); }
  finally { db.close(); }
};
const turnsWith = (text: string) => existsSync(server.fixtureDumpLogPath)
  ? readFileSync(server.fixtureDumpLogPath, "utf8").trim().split("\n").filter(Boolean)
    .filter((line) => { const { prompt } = JSON.parse(line); return (typeof prompt === "string" ? prompt : JSON.stringify(prompt ?? "")).includes(text); }).length
  : 0;
const waitIdle = (bot: { id: string }) =>
  expect.poll(async () => !(await call("GET", "/api/bots?messages=0")).body.bots.find((row: { id: string }) => row.id === bot.id)?.busy, { timeout: 15_000 }).toBe(true);
/** The page's POST of one outbox entry: the press (no stamp) or an automatic retry (?autoRetry=<the stamp held at the press>). */
const post = (bot: { id: string; threadId: string }, sendId: string, text: string, autoRetry?: string) =>
  call("POST", `/api/bots/${bot.id}/messages${autoRetry === undefined ? "" : `?autoRetry=${encodeURIComponent(autoRetry)}`}`, { text, threadId: bot.threadId, sendId });

let archive: { path: string; sha256: string } | undefined;
/** The real desktop backup of the stopped server's folder. */
async function backup() {
  await server.stop();
  const path = join(scratch, "backup.zip");
  archive = { path, sha256: (await writeInstallationArchive(server.info.dataDir, path)).sha256 };
  await server.restart();
  await signIn();
}
/** The real restore of that backup (restoreInstallation, its review and activation) into a new folder, whose prepared messages.db then
 *  replaces the fixture's, so the next real start serves the restored copy (the pattern of room-closing-drop.test.ts backupAndRestore). */
async function restore() {
  await server.stop();
  const target = join(scratch, "restored");
  await restoreInstallation(target, archive!.path, archive!.sha256, { requireNew: true });
  activateInstallation(target, reviewInstallation(target).reviewHash, { acknowledgedNotice: true });
  for (const side of ["", "-wal", "-shm"]) rmSync(join(server.info.dataDir, `messages.db${side}`), { force: true });
  for (const side of ["", "-wal", "-shm"]) if (existsSync(join(target, `messages.db${side}`))) copyFileSync(join(target, `messages.db${side}`), join(server.info.dataDir, `messages.db${side}`));
  await server.restart();
  await signIn();
}

beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { dumpLog: true });
  await signIn();
}, 120_000);
afterAll(async () => {
  await server?.close();
  rmSync(scratch, { recursive: true, force: true });
});

it("RS1/RS2: a send delivered after the backup whose ack was lost is never sent again by its automatic retry after the restore; a fresh press still retries", async () => {
  const made = await call("POST", "/api/bots", { name: "Fixture Restore Send" });
  expect(made.status, `set-up: bot ${JSON.stringify(made.body)}`).toBe(201);
  const bot = made.body.bot as { id: string; threadId: string };
  // The page learned the stamp before the backup (as every page start does); the backup carries it.
  const held = await stamp();
  await backup();
  expect(await stamp(), "set-up: the backup leaves the stamp as it was").toBe(held);

  // Delivered after the backup: the press is accepted and its turn runs; its answer is the acknowledgement the page never read.
  const text = "the copper wagtail words", sendId = randomUUID();
  const press = await post(bot, sendId, text);
  expect(press.status, `set-up: the press ${JSON.stringify(press.body)}`).toBe(202);
  await expect.poll(() => turnsWith(text), { timeout: 15_000 }).toBe(1);
  await waitIdle(bot);

  await restore();
  expect(rows(sendId), "set-up: the restored copy does not know the send id").toBe(0);

  // RS1: the outbox's automatic retry of the same entry, with the stamp the page held at its press.
  const now = await stamp();
  const late = await post(bot, sendId, text, held);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  expect({ pageCheckMatches: now === held, status: late.status, stored: rows(sendId), turns: turnsWith(text) }, "RS1")
    .toEqual({ pageCheckMatches: false, status: 409, stored: 0, turns: 1 });

  // RS2: a press made after the restore whose first attempt never arrived; its automatic retry carries the stamp held now.
  const fresh = "the slate kinglet words", freshId = randomUUID();
  const retried = await post(bot, freshId, fresh, now);
  expect({ status: retried.status, stored: rows(freshId) }, "RS2").toEqual({ status: 202, stored: 1 });
  await expect.poll(() => turnsWith(fresh), { timeout: 15_000 }).toBe(1);
}, 240_000);
