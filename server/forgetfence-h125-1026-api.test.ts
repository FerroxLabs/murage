// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H125 (ledger, PRIVATE) under the Forget fence (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 items 1 and 9, ADDENDUM 3 item 5). Owners: this
// witness = q1026-landforget; the fixture = testing/liveforget-fixture.ts (cl-liveforget2); the fence = MC63. A line stored in the JSON
// layout of 1.0.25 ("Answers (JSON):" and [question, answer] pairs) holds a word at the start of a new line, which the raw JSON glues to
// an escaped "n" (…\nTamarind…). Sean's locked sentence keeps the owner's line byte-identical after a Forget, so the word must be found
// in the decoded answer and the line kept out of every later engine input. Through the Settings Forget (POST /api/memory/action) and the
// live word Forget, each followed by a full restart. Made-up words only.
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ANSWERS_JSON_PREFIX } from "../shared/questions.ts";
import { liveforgetFixture } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));

beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });

posixOnly("H125: a word at a line start in a 1.0.25 JSON answer is forgotten for the engine", () => {
  it.each([
    { route: "settings", word: "Tamarind", forget: (word: string) => lf.api("POST", "/api/memory/action", { action: "notes-forget", phrase: word, idempotencyKey: `${Date.now()}-h125-settings` }) },
    { route: "pasted", word: "Riverbank", forget: (word: string) => lf.forgetWords([word], "owner") },
    { route: "wordtool", word: "Quillmoss", forget: (word: string) => lf.forgetWords([word], "owner") },
  ])("H125-$route: the owner's line stays as it was and the next engine input after a restart holds none of the word", async ({ route, word, forget }) => {
    const bot = await lf.newBot(`H125 ${route}`);
    const answer = route === "pasted" ? `Label: {"text":"First line\\n${word} at line start"}` : ANSWERS_JSON_PREFIX + JSON.stringify([["Which label?", `First line\n${word} at line start`]]);
    const first = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, answer, `h125-${route}-answer`)).status).toBe(202);
    await lf.turnDone(bot, first);
    const second = lf.dump(bot.threadId).length;
    const clean = await lf.say(bot, "Fixture plan: paint the sign green", `h125-${route}-clean`);
    expect(clean.status, clean.text).toBe(202);
    await lf.turnDone(bot, second);
    const screen = async () => (await lf.messages(bot.threadId)).map(row => [row.id, row.role, row.kind, row.text]);
    const before = await screen();
    const reachedBefore = lf.dump(bot.threadId).some(row => row.text.includes(word));
    const forgot = await forget(word);
    await lf.fixture.stop();
    await lf.restart();
    const after = await screen();
    const turns = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, "What should we do next?", `h125-${route}-next`)).status).toBe(202);
    await lf.turnDone(bot, turns);
    const later = lf.dump(bot.threadId).slice(turns);
    const engine = later.some(row => row.text.includes(word) || (row.system ?? "").includes(word));
    const cleanKept = later.some(row => row.text.includes("paint the sign green") || (row.system ?? "").includes("paint the sign green"));
    console.info("H125-FENCE", JSON.stringify({ route, forgot: forgot.status, reachedBefore, engine, cleanKept, later: later.map(row => row.text.slice(0, 400)) }));
    expect({ forgot: forgot.status, reachedBefore, stored: before.some(row => String(row[3]) === answer) },
      "setup: the JSON answer was stored with the word at a line start and reached the engine, and the Forget ran").toEqual({ forgot: 200, reachedBefore: true, stored: true });
    expect(after, "the owner's lines are byte-identical after the Forget and a restart").toEqual(before);
    expect(engine, "the word at the line start reaches no later engine input").toBe(false);
    expect(cleanKept, "control: the replay after the restart still carries the chat's clean line, so the check reads real engine input").toBe(true);
  }, 240_000);
});
