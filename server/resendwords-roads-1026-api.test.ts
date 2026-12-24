// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 resendwords, the everyday roads to a chip with no bot named (MAIN r554, r556): the project ended or a backup was restored while the
// message waited, and the app started again. Send again hands every engine the words, and the next question's prompt has them too. Also with
// the newer room queue switched off.
import { afterEach, describe, expect, it } from "vitest";
import { resendServer } from "./testing/resendwords-fixture.ts";

let server: Awaited<ReturnType<typeof resendServer>> | undefined;
afterEach(async () => { await server?.close(); server = undefined; });
const holds = (prompts: string[], words: string) => prompts.map(prompt => prompt.includes(words));

describe.skipIf(process.platform === "win32")("Send again after an everyday cause", () => {
  it.each(["project ended", "backup restored"] as const)("%s while the message waited", async cause => {
    server = await resendServer("never");
    const room = await server.room("project"), [chip] = await server.chips([{ room, words: "Sloe road words" }], cause), from = server.prompts(room).length;
    await server.again(chip!);
    const round = await server.next(room, from, 1); await server.settled(room);
    const later = server.prompts(room).length; await server.post(room, "What did I just ask?");
    expect({ round: holds(round, chip!.words), later: holds(await server.next(room, later, 1), chip!.words) }).toEqual({ round: round.map(() => true), later: [true] });
  }, 150_000);

  it("with the newer room queue off, an ordinary message and Send again", async () => {
    server = await resendServer("never");
    const room = await server.room("everyone"), [chip] = await server.chips([{ room, words: "Medlar older words" }]);
    await server.olderQueue(true);
    const from = server.prompts(room).length; await server.again(chip!); const round = await server.next(room, from, 2); await server.settled(room);
    await server.post(room, "Rowan plain words"); const plain = await server.next(room, from + 2, 2);
    expect({ round: holds(round, chip!.words), plain: holds(plain, "Rowan plain words"), later: holds(plain, chip!.words) }).toEqual({ round: [true, true], plain: [true, true], later: [true, true] });
  }, 150_000);
});
