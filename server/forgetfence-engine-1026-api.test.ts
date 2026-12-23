// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE WITNESS through a started server (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 9, ADDENDUM 3 item 6, PLACE-4 as rewritten by
// ADDENDUM 1). Owners: this witness = MC63 (cl-fencebuild1); the fixture = testing/liveforget-fixture.ts (cl-liveforget2); the live word
// Forget = q1025-memraw-forget. Sean's locked sentence: "Forget removes this memory. Your bots stop using it at once and it leaves their
// notebooks. Your chats are not changed: delete a chat to remove its messages."
// The owner's first line names the chat (its automatic title). After the live word Forget and a full restart, the chat's lines and its
// title read exactly as before on screen, and the next turn's engine input (its text and system prompt, as the engine got them) holds
// none of the words. Made-up words only.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));

beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });

posixOnly("the Forget fence keeps the owner's chat and keeps the words out of engine input", () => {
  it("FENCE-ENGINE after the live word Forget and a full restart: lines and title unchanged on screen, none of the words in the next engine input", async () => {
    const word = "Brindlecove";
    const bot = await lf.newBot("Fence engine");
    const first = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, `Book ${word} for the shop sign`, "fence-engine-first")).status).toBe(202);
    await lf.turnDone(bot, first);
    const second = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, "Fixture plan: paint the sign green", "fence-engine-second")).status).toBe(202);
    await lf.turnDone(bot, second);
    const screen = async () => ({
      lines: (await lf.messages(bot.threadId)).map(row => [row.id, row.role, row.kind, row.text]),
      title: ((await lf.api("GET", "/api/bots?messages=0")).body.bots.find((item: any) => item.id === bot.id)?.tasks ?? []).map((task: any) => task.title),
    });
    const before = await screen();
    const reachedBefore = lf.dump(bot.threadId).slice(second).some(row => row.text.includes(word) || (row.system ?? "").includes(word));
    const forgot = await lf.forgetWords([word], bot);
    await lf.fixture.stop();
    await lf.restart();
    const after = await screen();
    const turns = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, "What should we do next?", "fence-engine-next")).status).toBe(202);
    await lf.turnDone(bot, turns);
    const later = lf.dump(bot.threadId).slice(turns);
    const engine = later.some(row => row.text.includes(word) || (row.system ?? "").includes(word));
    const cleanKept = later.some(row => row.text.includes("paint the sign green") || (row.system ?? "").includes("paint the sign green"));
    console.info("FENCE-ENGINE", JSON.stringify({ forgot, reachedBefore, before, after, engine, cleanKept, later: later.map(row => row.text.slice(0, 400)) }));
    expect({ forgot: forgot.status, titled: JSON.stringify(before.title).includes(word) }, "setup: the Forget ran and the title came from the first line").toEqual({ forgot: 200, titled: true });
    expect(after, "the owner's lines and title are byte-identical after the Forget and a restart").toEqual(before);
    expect(engine, "none of the forgotten words reach the next engine input").toBe(false);
    expect(cleanKept, "control: the replay after the restart still carries the chat's clean line, so the check reads real engine input").toBe(true);
  }, 240_000);

  // WORD-PROMPT-1026 (REOPEN :40600): a second task of the same bot whose title the owner gave holds the word, while its own lines do not.
  // After the word Forget and a restart, another thread's working context names that task by its neutral fallback ("A task") only. The
  // title is not the automatic cut of the task's first line, so only the Forget-named branch (working-context.ts label) can hide it.
  // A new task becomes the bot's direct chat, so the turns run in a third task made after the named one.
  it("FENCE-TITLE a second task named with the word reads as \"A task\" in another thread's engine input after the word Forget and a restart", async () => {
    const word = "Quillmarsh";
    const bot = await lf.newBot("Fence title");
    const newTask = async (title: string) => {
      const created = await lf.api("POST", `/api/bots/${bot.id}/tasks`, { title });
      expect(created.status, `setup: the owner made the task "${title}"`).toBe(201);
      return created.body.task as { threadId: string; title: string };
    };
    const turn = async (threadId: string, text: string, sendId: string) => {
      const before = lf.dump(threadId).length;
      expect((await lf.api("POST", `/api/bots/${bot.id}/messages`, { threadId, text, sendId })).status).toBe(202);
      await expect.poll(() => lf.dump(threadId).length, { timeout: 30_000 }).toBeGreaterThan(before);
      await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
      const engine = lf.dump(threadId).slice(before).map(row => `${row.text}\n${row.system ?? ""}`).join("\n");
      const block = engine.split("<working-context>")[1]?.split("</working-context>")[0] ?? "";
      return { engine, listed: block.split("\n").filter(line => line.startsWith("- ")) };
    };
    const named = await newTask(`${word} sign order`);
    await turn(named.threadId, "Fixture plan: paint the sign green", "fence-title-task");
    const here = await newTask("Fixture follow-up");
    const before = await turn(here.threadId, "Fixture check: is the sign plan saved?", "fence-title-before");
    const forgot = await lf.forgetWords([word], bot);
    await lf.fixture.stop();
    await lf.restart();
    const after = await turn(here.threadId, "What should we do next?", "fence-title-next");
    const tasks = ((await lf.api("GET", "/api/bots?messages=0")).body.bots.find((item: any) => item.id === bot.id)?.tasks ?? []) as Array<{ threadId: string; title: string }>;
    console.info("FENCE-TITLE", JSON.stringify({ forgot, before: before.listed, after: after.listed }));
    expect({ forgot: forgot.status, title: tasks.find(task => task.threadId === named.threadId)?.title }, "setup: the Forget ran and the owner still sees the task's title").toEqual({ forgot: 200, title: `${word} sign order` });
    expect(before.listed.filter(line => line.startsWith(`- Task "${word} sign order",`)).length, "control: before the Forget, the other thread's working context names the task by its title").toBe(1);
    expect(after.listed.length, "control: after the restart the same threads are listed, so the label path ran for the named task").toBe(before.listed.length);
    expect(after.engine.includes(word), "the forgotten word in the task's title never reaches another thread's engine input").toBe(false);
    expect(after.listed.filter(line => line.startsWith("- A task,")).length, "the named task reads as its neutral fallback").toBe(before.listed.filter(line => line.startsWith("- A task,")).length + 1);
  }, 240_000);
});
