// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SWEEP-1210 SC05: instructions the owner writes on the General card (PUT /api/section-context?section=, the empty key) reach a bot
// with no team, in its own chat and in a plain room, exactly as its instructions view says they do. Real server over HTTP with the
// isolated fake Claude CLI; the witness is the system prompt the engine was given. Owners: fix + witness = q1026-fix-configs1.
import { readFileSync, rmSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const BRIEF = "GENERAL_BRIEF_CANARY always answer in Spanish";
let fixture: VerificationServer;
let headers: Record<string, string> = {};
let model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as any };
};
const dump = () => { try { return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return null; } };
const newBot = async (name: string) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect(created.body.bot.section ?? "", "the bot has no team").toBe("");
  return created.body.bot;
};
/** Send one owner message to `path` and return the system prompt the engine got for it. */
const turn = async (path: string, text: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  const sent = await api("POST", path, { text });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
  return String(dump()?.systemPrompt ?? "");
};

beforeAll(async () => {
  fixture = await launchVerificationServer({ FAKE_CLAUDE_DUMP_EACH_TURN: "1" });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  const written = await api("PUT", "/api/section-context?section=", { text: BRIEF });
  expect(written.status, JSON.stringify(written.body)).toBe(200);
  expect(written.body.label).toBe("General");
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("SC05 direct: a no-team bot's own chat carries the General brief", async () => {
  const bot = await newBot("Solo Helper");
  expect(await turn(`/api/bots/${bot.id}/messages`, "direct hello SC05")).toContain(BRIEF);
}, 60_000);

it("SC05 room: a no-team bot's turn in a plain room carries the General brief", async () => {
  const bot = await newBot("Room Helper");
  const room = await api("POST", "/api/groups", { name: "Plain room", memberIds: [bot.id] });
  expect(room.status, JSON.stringify(room.body)).toBe(201);
  const id = (room.body.group ?? room.body.channel).id;
  expect((await api("PATCH", `/api/groups/${id}/setup`, { action: "skip" })).status).toBe(200);
  expect(await turn(`/api/groups/${id}/messages`, `@${bot.name} room hello SC05`)).toContain(BRIEF);
}, 60_000);
