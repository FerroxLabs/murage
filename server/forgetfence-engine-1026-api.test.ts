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
});
