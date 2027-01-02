// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// learn-run-api.test.mjs, part 4 of 4 (split by run time): the H114 run-ID fallback episode on a booted server. Synthetic text only.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { pipEpisodeId } from "../../server/memory/pip-kinds.ts";
import { listed, scenario, teach, withServer } from "./learn-run-api-fixture.mjs";
import { MINUTE, judgeLearn, learnRun } from "./learn-scenario.mjs";

it.skipIf(process.platform !== "linux").each([
  [true, "attribution"],
  [false, "removed after first poll"],
  ["memory-paused", "retained"],
  [false, "during fresh recall"],
])("H114 run-ID fallback episode (learning=%s, %s)", async (learning, arrival) => {
  const { DatabaseSync } = await import("node:sqlite");
  const summary = learning === true
    ? "The owner packs a green canvas bag for trips, drinks ginger tea after noon, and asks neighbor Tarvo to feed the cat."
    : "The owner plans to sketch mountains, bake bread, and sort old pictures.";
  let readRun, writingRun;
  const provider = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (body.response_format?.json_schema?.name !== "pip_reflection") { res.writeHead(400); return res.end(); }
    const { turns } = JSON.parse(body.messages.find(message => message.role === "user").content);
    writingRun = readRun();
    const episode = { text: summary, sourceIds: turns.filter(turn => turn.from === "owner").map(turn => turn.sourceId) };
    res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ proposals: [], stance: [], episode }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  // The pager skips absent IDs, so omit them at admission while preserving the stored sources and the production writer.
  const serverProbe = `
    await import(${JSON.stringify(new URL("../../server/testing/idle-load-preload.mjs", import.meta.url).href)});
    import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith("/server/memory/pip-admission.ts")) return loaded;
      const source = String(loaded.source);
      const idProjection = 'messageId: r.message_id === null ? null : String(r.message_id), threadId: q.threadId';
      if (source.split(idProjection).length !== 3) throw Error("fixture expected two admission projections");
      return { ...loaded, source: source.replaceAll(idProjection, 'messageId: null, threadId: q.threadId') };
    } });
  `;
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    await withServer(async (app, call, home) => {
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
      const writeFallback = async (bot, chat, closing) => {
        expect((await call("PATCH", `/api/bots/${bot}/tasks/${chat}`, {
          modelSelection: { instanceId: "reflection", model: "fixture-model" },
        })).status).toBe(200);
        readRun = () => JSON.parse(db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(`pip-reflect:${bot}`).intent).run;
        writeFileSync(join(home, "clock-skew"), "45");
        let fallback;
        await expect.poll(async () => {
          if (writingRun) fallback = pipEpisodeId(bot, chat, writingRun.runId);
          const rows = await listed(call, bot, ["episode"]);
          const { json: status } = await call("POST", "/api/memory/action", { action: "pip-reflect-status", botId: bot });
          return { called: Boolean(writingRun), closingPresent: Boolean(writingRun?.toMessageId), count: rows.length, refusal: status.refusals.at(0)?.reason,
            fallbackWritten: rows.some(row => row.id === fallback && row.text === summary) };
        }, { timeout: 65_000, interval: 500 }).toMatchObject({ called: true, closingPresent: false, fallbackWritten: true });
        expect(writingRun).toMatchObject({ threadId: chat, toMessageId: null });
        expect(fallback).not.toBe(pipEpisodeId(bot, chat, closing));
        return fallback;
      };
      try {
        if (learning === true) {
          const bot = await app.makeBot("Reflection fallback");
          await app.setLearning(bot, true);
          const chat = await app.newChat(bot);
          const closing = (await teach(app, bot, chat)).at(-1).id;
          const fallback = await writeFallback(bot, chat, closing);
          const rows = await app.learnedRecords(bot, chat, closing);
          expect(rows.find(row => row.id === fallback)?.by, "the real run-ID fallback episode earns no teaching credit").toBe("other");
          return;
        }

        const state = async bot => ({
          continuity: (await call("GET", "/api/bots?messages=0")).json.bots.find(item => item.id === bot).continuity === true,
          paused: (await call("GET", "/api/memory/status")).json.learning.settings.botsPaused.includes(bot),
        });
        const off = { continuity: learning === "memory-paused", paused: learning === "memory-paused" };
        let bot, chat, fallback, elapsed = 0;
        const writeUnexpected = async () => {
          expect(await state(bot)).toEqual(off);
          const messages = (await call("GET", `/api/threads/${chat}/messages?limit=200`)).json.messages;
          const owner = messages.filter(row => row.role === "user");
          expect(owner.map(row => row.text)).toEqual(scenario.teach.map(line => line.text));
          // Trigger a real write, then restore the off setting before the runner looks.
          expect((await call("POST", "/api/memory/action", { action: "pip-reflect-exclude", botId: bot, threadId: chat, excluded: true })).status).toBe(200);
          await app.setLearning(bot, true);
          if (off.paused) {
            const { learning: status } = (await call("GET", "/api/memory/status")).json;
            expect((await call("POST", "/api/memory/action", { action: "learning-bot", botId: bot, enabled: true, learningRevision: status.revision })).status).toBe(200);
          }
          const writerChat = await app.newChat(bot);
          let closing;
          for (const text of ["I plan to sketch mountains.", "I am going to bake bread.", "I want to sort old pictures."]) {
            const turn = await app.turn(bot, writerChat, text);
            expect(turn.outcome).toBe("completed");
            closing = turn.ownerLine.id;
          }
          fallback = await writeFallback(bot, writerChat, closing);
          await app.setLearning(bot, learning);
          expect(await state(bot)).toEqual(off);
          expect((await listed(call, bot, ["episode"])).find(row => row.id === fallback)).toMatchObject({ state: "active", text: summary });
        };
        const clock = { now: () => elapsed, async sleep(ms) {
          elapsed += ms;
          if (arrival === "during fresh recall") return;
          if (!fallback) await writeUnexpected();
          else if (arrival === "removed after first poll" && elapsed === (scenario.wait.start_looking_after_minutes + 1) * MINUTE) {
            await app.forget(bot);
            expect((await listed(call, bot, ["episode"])).some(row => row.id === fallback)).toBe(false);
          }
        } };
        const run = await learnRun({ scenario, clock, learning, app: { ...app, async newChat(id) {
          if (chat && arrival === "during fresh recall") await writeUnexpected();
          const thread = await app.newChat(id);
          if (!chat) { bot = id; chat = thread; }
          return thread;
        } } });
        expect(run.learned).toEqual([]);
        expect(run.teachCompleted).toBe(true);
        expect(run.fresh.filter(row => row.id !== "c1")).toEqual(scenario.facts.map(({ id }) =>
          expect.objectContaining({ id, completed: true, known: false, reached: false })));
        const verdict = judgeLearn(scenario, [], learning === false ? run : undefined, {
          sha: "", engine: "claude", pausedCounter: off.paused ? run : undefined,
        });
        expect(verdict.why, `${arrival}: a model write fails the learning-off control even with zero teaching credit`)
          .toContain(off.paused ? "c2 Memory-screen switch" : "c2 counter test");
      } finally { db.close(); }
    }, { reflectionUrl: `http://127.0.0.1:${provider.address().port}/v1`, serverProbe });
  } finally { await new Promise(resolve => provider.close(resolve)); }
}, 180_000);
