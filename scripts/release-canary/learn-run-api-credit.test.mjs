// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// learn-run-api.test.mjs, part 3 of 4 (split by run time): H114 teaching credit through the runner's adapter on a booted server, and
// the owner's Reflection status under managed settings. Synthetic text only.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import de from "../../src/locales/de.json" with { type: "json" };
import { pipEpisodeId } from "../../server/memory/pip-kinds.ts";
import { listed, scenario, teach, withServer } from "./learn-run-api-fixture.mjs";
import { hasFact, learnRun } from "./learn-scenario.mjs";

const idleHost = `await import(${JSON.stringify(new URL("../../server/testing/idle-load-preload.mjs", import.meta.url).href)});`;

it.skipIf(process.platform !== "linux").each(["checkpoint", "trace"])("H114 does not credit a real %s containing an owner fact", async source => {
  await withServer(async (app, call, home) => {
    const bot = await app.makeBot("Learning canary");
    await app.setLearning(bot, true);
    const made = await call("POST", `/api/bots/${bot}/tasks`, { title: "Green canvas bag" });
    expect(made.status).toBe(201);
    const chat = made.json.task.threadId;
    const closing = (await teach(app, bot, chat)).at(-1);
    const trace = source === "trace";
    if (trace) writeFileSync(join(home, "clock-skew"), "2880");
    const kind = trace ? "episode" : "checkpoint";
    const traceId = pipEpisodeId(bot, "trace", new Date(closing.at).toISOString().slice(0, 10));
    let rows;
    await expect.poll(async () => {
      rows = await listed(call, bot, [kind]);
      return rows.some(row => (!trace || row.id === traceId) && scenario.facts.some(fact => hasFact(row.text, fact)));
    }, { timeout: 90_000, interval: 500 }).toBe(true);
    const status = (await call("POST", "/api/memory/action", { action: "pip-reflect-status", botId: bot })).json;
    expect(status.dailyRuns).toBe(0);
    expect((await app.learnedRecords(bot, chat, closing.id)).filter(row => row.by === "reflection"), "an owner fact in this row is not model reflection").toEqual([]);
    expect(await app.hasModelEpisode(bot), "a deterministic row is not a model write").toBe(false);
  }, { managed: true, serverProbe: idleHost });
}, 180_000);

it.skipIf(process.platform !== "linux")("H114 credits only the model episode for the exact teaching chat and owner boundary, and Forget removes it", async () => {
  const summary = "The owner packs a green canvas bag for trips, drinks ginger tea after noon, and asks neighbor Tarvo to feed the cat.";
  let modelRuns = 0;
  const provider = createServer(async (req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (body.response_format?.json_schema?.name !== "pip_reflection") { res.writeHead(400); return res.end(); }
    modelRuns++;
    const { turns } = JSON.parse(body.messages.find(message => message.role === "user").content);
    const content = JSON.stringify({ proposals: [], stance: [], episode: { text: summary, sourceIds: turns.filter(turn => turn.from === "owner").map(turn => turn.sourceId) } });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    await withServer(async (app, call, home) => {
      const reflectionRoute = async (bot, chat) => {
        expect((await call("PATCH", `/api/bots/${bot}/tasks/${chat}`, {
          modelSelection: { instanceId: "reflection", model: "fixture-model" },
        })).status).toBe(200);
      };
      const controls = [];
      for (const learning of [false, "memory-paused"]) {
        const owner = await app.makeBot("Learning control");
        await app.setLearning(owner, learning);
        const thread = await app.newChat(owner);
        controls.push({ owner, thread, learning, boundary: (await teach(app, owner, thread)).at(-1).id });
        await reflectionRoute(owner, thread);
      }
      let bot, chat, closing, episode, elapsed = 0;
      const clock = { now: () => elapsed, async sleep(ms) {
        elapsed += ms;
        if (episode) return;
        const messages = await call("GET", `/api/threads/${chat}/messages?limit=200`);
        const owner = messages.json.messages.filter(row => row.role === "user");
        expect(owner.map(row => row.text)).toEqual(scenario.teach.map(line => line.text));
        closing = owner.at(-1).id;
        episode = pipEpisodeId(bot, chat, closing);
        const otherChat = await app.newChat(bot);
        // The scripted Claude fixture completes owner turns. The loopback model answers background reflection.
        await reflectionRoute(bot, chat);
        writeFileSync(join(home, "clock-skew"), "45");
        await expect.poll(async () => (await listed(call, bot, ["episode"])).some(row => row.id === episode),
          { timeout: 100_000, interval: 500 }).toBe(true);
        expect(modelRuns).toBeGreaterThan(0);
        const credited = async (thread, boundary) => (await app.learnedRecords(bot, thread, boundary)).some(row => row.id === episode && row.by === "reflection");
        expect.soft(await credited(otherChat, closing), "an episode from a different chat earns no credit").toBe(false);
        expect.soft(await credited(chat, owner.at(-2).id), "an episode from a different owner boundary earns no credit").toBe(false);
        expect.soft(await credited(chat, undefined), "an absent owner boundary earns no credit").toBe(false);
      } };
      const run = await learnRun({ scenario, clock, app: { ...app, async newChat(id) {
        const thread = await app.newChat(id);
        if (!chat) { bot = id; chat = thread; }
        return thread;
      } } });
      expect(run.learned, "the model episode proves all three facts").toEqual(scenario.facts.map(fact => fact.id));
      for (const { owner, thread, learning, boundary } of controls) {
        const state = await call("POST", "/api/memory/action", { action: "pip-reflect-status", botId: owner });
        expect(state.json.dailyRuns).toBe(0);
        expect.soft((await app.learnedRecords(owner, thread, boundary)).some(row => row.by === "reflection"), `learning off (${learning}) earns no model proof`).toBe(false);
      }
      expect((await listed(call, bot, ["episode"])).some(row => row.id === episode), "owner Forget removes the real model episode").toBe(false);
      expect((await app.learnedRecords(bot, chat, closing)).filter(row => row.by === "reflection")).toEqual([]);
    }, { reflectionUrl: `http://127.0.0.1:${provider.address().port}/v1`, serverProbe: idleHost });
  } finally { await new Promise(resolve => provider.close(resolve)); }
}, 240_000);

it.skipIf(process.platform !== "linux").each([
  { language: "en", copy: "Reflection is off on this computer because {engine} has managed settings here. This bot keeps its record and brief. Reflection starts again when those settings are removed." },
  { language: "de", copy: de["reflection.managedSettings"] },
])("H114w owner Reflection status explains managed settings without their path ($language)", async ({ language, copy }) => {
  await withServer(async (app, call, home) => {
    const bot = await app.makeBot("Managed reflection canary");
    await app.setLearning(bot, true);
    const chat = await app.newChat(bot);
    for (const text of ["I tend a small garden.", "The tulips are growing.", "I planted them last spring."]) {
      expect((await app.turn(bot, chat, text)).outcome).toBe("completed");
    }
    writeFileSync(join(home, "clock-skew"), "\n");
    let status;
    await expect.poll(async () => {
      const result = await call("POST", "/api/memory/action", { action: "pip-reflect-status", botId: bot });
      status = result.json;
      return status.support?.reason;
    }, { timeout: 90_000, interval: 500 }).toMatch(/^managed-config:/);
    expect(status.support.copy).toBe(copy.replace("{engine}", status.engine));
    expect([status.support.status, status.dailyRuns, status.running]).toEqual(["unsupported", 0, false]);
  }, { managed: true, language });
}, 180_000);
