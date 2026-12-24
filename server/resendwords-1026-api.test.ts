// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 resendwords: Send again in a room with no named bot starts from the older queue; the round's engines must be handed the owner's
// exact words, as with a named bot and as with an ordinary message, whatever memory is set to; and later turns read the line once an
// engine had it. The other half (what must stay out) is resendwords-withheld-1026-api.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { resendServer } from "./testing/resendwords-fixture.ts";

let server: Awaited<ReturnType<typeof resendServer>> | undefined;
afterEach(async () => { await server?.close(); server = undefined; });
const holds = (prompts: string[], words: string) => prompts.map(prompt => prompt.includes(words));

describe.skipIf(process.platform === "win32").each(["active", "paused", "never"] as const)("Send again in a room, memory %s", memory => {
  it("hands every engine of the round the owner's words, and later turns too", async () => {
    server = await resendServer(memory);
    const [everyone, member, named, waited] = [await server.room("everyone"), await server.room("member"), await server.room("member"), await server.room("everyone")];
    const chips = await server.chips([{ room: everyone, words: "Plum everyone words" }, { room: member, words: "Fig default words" }, { room: named, words: "Lime named words", responderId: named.bots[1] }]);
    const seen: Record<string, unknown> = {};
    for (const [index, name, count] of [[0, "everyone", 2], [1, "default answerer", 1], [2, "named bot", 1]] as const) {
      const chip = chips[index]!, from = server.prompts(chip.room).length;
      await server.again(chip);
      seen[name] = holds(await server.next(chip.room, from, count), chip.words); await server.settled(chip.room);
      const later = server.prompts(chip.room).length, plain = `Ordinary ${name} words`;
      await server.post(chip.room, plain);
      const after = await server.next(chip.room, later, count); await server.settled(chip.room);
      seen[`${name}, ordinary message`] = holds(after, plain); seen[`${name}, later turn`] = holds(after, chip.words);
    }
    // a message that simply waited in the older queue starts the same way
    await server.olderQueue(true);
    const tok = server.token(); await server.post(waited, `Earlier work ${tok}`); await server.held(tok);
    await server.post(waited, "Pear waiting words"); server.release(tok);
    seen["waited in the older queue"] = holds((await server.next(waited, 0, 4)).slice(-2), "Pear waiting words");
    expect(seen).toEqual({
      "everyone": [true, true], "everyone, ordinary message": [true, true], "everyone, later turn": [true, true],
      "default answerer": [true], "default answerer, ordinary message": [true], "default answerer, later turn": [true],
      "named bot": [true], "named bot, ordinary message": [true], "named bot, later turn": [true],
      "waited in the older queue": [true, true],
    });
  }, 180_000);
});

it.skipIf(process.platform === "win32")("Send again keeps the owner's words when the first bot's turn is prepared again", async () => {
  server = await resendServer("active");
  const room = await server.room("everyone"), [chip] = await server.chips([{ room, words: "Quince rebuilt words" }]), from = server.prompts(room).length;
  // memory is paused while the first bot is getting ready: that turn is refused before its engine is called and prepared once more
  const setup = server.hold(room, "setup");
  await server.again(chip!); await setup.reached(); await server.pauseMemory(); setup.go();
  expect(holds(await server.next(room, from, 2), chip!.words)).toEqual([true, true]);
}, 120_000);
