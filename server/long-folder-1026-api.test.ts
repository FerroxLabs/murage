// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN r281 (5), through the real server on Windows: a bot whose folder path is longer than Windows starts a program in. The failed start
// left `read ENOTCONN` on the engine's pipes with nobody listening, and the server's one top-level catch raises such an error again. The
// server must outlive the send, the other bot must still answer, and the person must read the true reason.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const SENTENCE = "This folder's path is too long for Windows. Move it to a shorter one.";
const windows = process.platform === "win32";
let fixture: VerificationServer, root: string, model: string;
let headers: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as any };
};
/** A real folder whose whole path has exactly `length` characters. */
function folderOf(length: number): string {
  let path = root;
  while (length - path.length > 1) {
    const left = length - path.length - 1;
    path = join(path, "d".repeat(left > 121 ? 120 : left));
  }
  mkdirSync(path, { recursive: true });
  expect(path).toHaveLength(length);
  return path;
}
async function botIn(name: string, cwd: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const patched = await api("PATCH", `/api/bots/${created.body.bot.id}`, { composio: false, computer: "off", browser: false, cwd });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}
const serverEnded = () => fixture.child.exitCode !== null || fixture.child.signalCode !== null;
const lastLog = () => readFileSync(fixture.info.logPath, "utf8").slice(-1500);
/** Everything the chat shows after one send whose turn has ended. */
async function shownAfterSend(bot: { id: string; threadId: string }): Promise<string> {
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "say hello", threadId: bot.threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  const until = Date.now() + 30_000;
  for (;;) {
    expect(serverEnded(), `the server ended after the send: ${serverEnded() ? lastLog() : ""}`).toBe(false);
    const bots = await api("GET", "/api/bots?messages=0").catch(() => null);
    const task = bots?.body.bots.find((row: any) => row.id === bot.id)?.tasks.find((row: any) => row.threadId === bot.threadId);
    const messages = task && !task.busy ? (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`).catch(() => null))?.body.messages as any[] | undefined : undefined;
    const after = messages?.slice(messages.findIndex((row) => row.text === "say hello") + 1);
    if (after?.some((row) => row.role !== "user")) return JSON.stringify(after);
    expect(Date.now(), "the turn never ended").toBeLessThan(until);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// A server of its own for each case: on the fault the first one ends it.
beforeEach(async () => {
  if (!windows) return;
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "lp-")));
  fixture = await launchVerificationServer(process.env);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 180_000);
afterEach(async () => { await fixture?.close(); if (root) removeTempDirSync(root); });

// 258 characters is the longest folder Windows starts in: it must not be refused.
it.runIf(windows)("a bot in a folder past the Windows limit: the server stays up, the reason is true, the other bot answers", async () => {
  const short = await botIn("Short folder", folderOf(258));
  const long = await botIn("Long folder", folderOf(300));
  const shown = await shownAfterSend(long);
  await new Promise((resolve) => setTimeout(resolve, 2_000)); // a late pipe error ends the server after the turn's own ending
  expect(serverEnded(), `the server ended after the turn: ${serverEnded() ? lastLog() : ""}`).toBe(false);
  expect(shown).toContain(SENTENCE);
  expect(shown).not.toContain("reinstall Murage");
  expect(await shownAfterSend(short)).toContain("hello from fake claude");
}, 90_000);

it.runIf(windows)("a project in a folder past the Windows limit: the server stays up and the project says the true reason", async () => {
  const member = await botIn("Project member", folderOf(200));
  const made = await api("POST", "/api/groups", { name: "Long project", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const room = made.body.group as { id: string; threadId: string };
  const moved = await api("PATCH", `/api/groups/${room.id}`, { cwd: folderOf(300) });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "say hello" })).status).toBe(202);
  let shown = "";
  for (const until = Date.now() + 30_000; Date.now() < until && !shown.includes(SENTENCE); await new Promise((resolve) => setTimeout(resolve, 200))) {
    expect(serverEnded(), `the server ended after the project send: ${serverEnded() ? lastLog() : ""}`).toBe(false);
    shown = JSON.stringify((await api("GET", `/api/threads/${room.threadId}/messages?limit=200`).catch(() => null))?.body ?? "");
  }
  expect(shown).toContain(SENTENCE);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  expect(serverEnded(), `the server ended after the project turn: ${serverEnded() ? lastLog() : ""}`).toBe(false);
}, 90_000);
