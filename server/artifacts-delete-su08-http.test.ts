// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SU08 (SWEEP-1210 uideadend) through the booted server: DELETE /api/artifacts/<id> as the desktop removes the saved file's row and
// its stored copy (server/index.ts /api/artifacts route -> artifactsRequest); a remote or companion caller is refused and the file stays;
// a storage folder replaced by a symlink is refused, so the unlink never follows it to another folder.
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, desktop: Record<string, string> = {}, data = "";
const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: response.status, body: parsed };
};
let bot: { id: string; threadId: string }, workspace = "";
const save = async (name: string, words: string) => {
  writeFileSync(join(workspace, name), words);
  const saved = await call("POST", "/api/artifacts/register", desktop, { botId: bot.id, threadId: bot.threadId, relativePath: name });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  return saved.body.artifact as { id: string; sha256: string };
};
const stored = (folder = join(data, "artifact-files")) => readdirSync(folder);

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined);
  data = realpathSync.native(fixture.info.dataDir);
  const proof = await call("GET", "/api/desktop-secret");
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 60_000);
afterAll(async () => { await fixture?.close(); });
// The bot and its working folder, made inside the first test (expect.poll runs only inside a test).
let made: Promise<void> | undefined;
const ready = () => made ??= (async () => {
  const model = (await call("GET", "/api/instances", desktop)).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  const created = await call("POST", "/api/bots", desktop, { name: "Files fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  bot = created.body.bot;
  // One ordinary turn: dispatch creates and pins the managed task workspace.
  expect((await call("POST", `/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text: "files fixture turn" })).status).toBe(202);
  await expect.poll(async () => (await call("GET", "/api/bots?messages=0", desktop)).body.bots.find((item: any) => item.id === bot.id)?.tasks?.find((task: any) => task.threadId === bot.threadId)?.busy, { timeout: 20_000 }).toBe(false);
  workspace = realpathSync.native(join(data, "workspaces", bot.id, "threads", bot.threadId));
  mkdirSync(workspace, { recursive: true });
})();

it("SU08: the desktop deletes one saved file through the real route; remote and companion callers cannot", async () => {
  await ready();
  const saved = await save("su08-report.md", "# su08 report, delete me");
  expect(stored()).toHaveLength(1);
  // Not the desktop: refused before anything is touched.
  for (const headers of [{}, { ...desktop, "x-murage-companion": "1" }]) {
    expect((await call("DELETE", `/api/artifacts/${saved.id}`, headers)).status, JSON.stringify(headers)).toBe(404);
  }
  expect((await call("GET", `/api/artifacts/${saved.id}`, desktop)).status).toBe(200);
  expect(stored()).toHaveLength(1);
  // The desktop: row and stored copy gone, the original in the working folder kept.
  const removed = await call("DELETE", `/api/artifacts/${saved.id}`, desktop);
  expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  expect((await call("GET", `/api/artifacts/${saved.id}`, desktop)).status).toBe(404);
  expect((await call("GET", `/api/artifacts?botId=${bot.id}`, desktop)).body.total).toBe(0);
  expect(stored()).toHaveLength(0);
  expect(existsSync(join(workspace, "su08-report.md"))).toBe(true);
}, 60_000);

it("SU08: a storage folder swapped for a symlink is refused; the copy it points at stays", async () => {
  await ready();
  const saved = await save("su08-linked.md", "# su08 linked, keep me");
  const folder = join(data, "artifact-files"), elsewhere = join(data, "artifact-files-elsewhere");
  renameSync(folder, elsewhere); symlinkSync(elsewhere, folder, "dir");
  const kept = stored(elsewhere);
  expect(kept.length).toBeGreaterThan(0);
  const refused = await call("DELETE", `/api/artifacts/${saved.id}`, desktop);
  expect(refused.status, JSON.stringify(refused.body)).toBe(409);
  expect(stored(elsewhere)).toEqual(kept);
  expect((await call("GET", `/api/artifacts/${saved.id}`, desktop)).status).toBe(200);
}, 60_000);
