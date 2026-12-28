// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An effort press sends the effort alone (1.0.28). The server lays it over the model it holds at that moment, for a bot and for a
// chat, so a press made while a pick was being saved never brings the earlier model, engine or payer back.
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown, over: Record<string, string> = headers) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...over, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
beforeAll(async () => {
  fixture = await launchVerificationServer({});
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it.each(["the bot", "a chat"])("%s: the effort lands on the model saved now, clears with nothing, and cannot carry a model", async (where) => {
  const { instances } = (await api("GET", "/api/instances")).body;
  const engine = instances.find((row: any) => row.capabilities?.effortLevels?.length);
  const [effort] = engine.capabilities.effortLevels;
  const bot = (await api("POST", "/api/bots", { name: "Effort", modelSelection: { instanceId: engine.instanceId, model: "first" } })).body.bot;
  const path = where === "the bot" ? `/api/bots/${bot.id}` : `/api/bots/${bot.id}/tasks/${bot.threadId}`;
  const scope = where === "the bot" ? { settingsScope: "defaults" } : {};
  const saved = async () => { const now = (await api("GET", `/api/bots/${bot.id}`)).body.bot; return where === "the bot" ? now.modelSelection : now.tasks.find((task: any) => task.threadId === bot.threadId).modelSelection; };
  // the pick of another window, or the one still on its way when the effort was pressed
  expect((await api("PATCH", path, { modelSelection: { instanceId: engine.instanceId, model: "second" }, ...scope })).status).toBe(200);
  expect((await api("PATCH", path, { modelEffort: { effort }, ...scope })).status).toBe(200);
  expect(await saved()).toEqual({ instanceId: engine.instanceId, model: "second", effort });
  expect((await api("PATCH", path, { modelEffort: {}, ...scope })).status).toBe(200);
  expect(await saved()).toEqual({ instanceId: engine.instanceId, model: "second" });
  for (const wrong of [{ modelEffort: { effort, model: "first" } }, { modelEffort: "high" }, { modelEffort: { effort }, modelSelection: { instanceId: engine.instanceId, model: "first" } }, { modelEffort: { effort: "no-such-level" } }])
    expect((await api("PATCH", path, { ...wrong, ...scope })).status).toBe(400);
  // a paired phone is refused, as it is for a model
  expect((await api("PATCH", path, { modelEffort: { effort }, ...scope }, { "x-murage-companion": "1" })).status).not.toBe(200);
  expect(await saved()).toEqual({ instanceId: engine.instanceId, model: "second" });
}, 60_000);
