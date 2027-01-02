// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's Stop names the turn it was drawn for (its start, as the roster gave it): a later turn in the same chat runs on. And a
// chat nobody has written in says itself that it is idle, so no Stop is offered on it for what its bot does elsewhere.
import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string> = {}, modelSelection: object;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const answer = (await response.json()) as any;
  expect(response.ok, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(true);
  return answer;
};
const task = async (botId: string, threadId: string) => (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId).tasks.find((entry: any) => entry.threadId === threadId);
const newBot = async (name: string) => (await api("POST", "/api/bots", { name, modelSelection })).bot;
const hold = async (path: string, threadId: string, words: string) => {
  await api("POST", path, { threadId, text: `__fixture_hold_authority__ ${words}` });
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(words), { timeout: 15_000 }).toBe(true);
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret };
  modelSelection = { instanceId: "verification", model: (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id };
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("a Stop that names an ended turn leaves the next turn in that chat running; one that names this turn ends it", async () => {
  const bot = await newBot("Two turns"), stop = (turnStartedAt: number) => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId, queueIds: [], turnStartedAt });
  const busy = async () => (await task(bot.id, bot.threadId)).busy;
  await hold(`/api/bots/${bot.id}/messages`, bot.threadId, "the first turn");
  const first = (await task(bot.id, bot.threadId)).turnStartedAt as number;
  await stop(first);
  await expect.poll(busy).toBe(false);
  await hold(`/api/bots/${bot.id}/messages`, bot.threadId, "the second turn");
  const second = (await task(bot.id, bot.threadId)).turnStartedAt as number;
  expect(second).toBeGreaterThan(first);
  expect(await stop(first)).toEqual({ ok: true, stopped: false });
  expect(await busy()).toBe(true);
  await stop(second);
  await expect.poll(busy).toBe(false);
}, 60_000);

it("a bot's untouched first chat says it is idle while the bot works in a room", async () => {
  const bot = await newBot("Room worker"), other = await newBot("Second");
  const room = (await api("POST", "/api/groups", { name: "Work room", memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
  await hold(`/api/groups/${room.id}/messages`, room.threadId, "the room's work");
  expect((await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id).busy).toBe(true);
  expect(await task(bot.id, bot.threadId)).toMatchObject({ busy: false, activity: "idle" });
  await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
}, 60_000);

// STOPGEN-1029. The Stops that reach a room's run: the room's own (Cancel turn on a card), a call's (one member only), and the bot's
// route with the room's thread ("End that run" on the Backups page).
it.each([
  ["the room's Stop", "room", {}], ["a call's stop of one member", "room", { speakerOnly: true }], ["End that run", "bot", {}],
])("%s that names an ended run leaves the next run in that room working; one that names this run ends it", async (_which, route, more) => {
  const bot = await newBot("Room worker"), other = await newBot("Second");
  const room = (await api("POST", "/api/groups", { name: "Two runs", memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
  const run = async () => (await api("GET", "/api/bots?messages=0")).groups.find((entry: any) => entry.id === room.id).workingThreads[room.threadId]?.startedAt as number | undefined;
  const stop = (turnStartedAt: number) => api("POST", route === "room" ? `/api/groups/${room.id}/interrupt` : `/api/bots/${bot.id}/interrupt`, { threadId: room.threadId, turnStartedAt, ...more });
  await hold(`/api/groups/${room.id}/messages`, room.threadId, `first run by ${_which}`);
  const first = (await run())!;
  await stop(first);
  await expect.poll(run, { timeout: 15_000 }).toBeUndefined();
  await hold(`/api/groups/${room.id}/messages`, room.threadId, `second run by ${_which}`);
  const second = (await run())!;
  expect(second).toBeGreaterThan(first);
  expect(await stop(first)).toEqual({ ok: true, stopped: false });
  expect(await run()).toBe(second);
  await stop(second);
  await expect.poll(run, { timeout: 15_000 }).toBeUndefined();
}, 60_000);
