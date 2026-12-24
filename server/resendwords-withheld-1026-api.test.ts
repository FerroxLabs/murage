// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 resendwords, what stays out: only the round an owner line started reads that line as on its way. A message waiting behind it is
// not in that round's prompts, and a Send again stopped before any engine had it is read by no later round, resent or ordinary.
import { afterEach, describe, expect, it } from "vitest";
import { resendServer } from "./testing/resendwords-fixture.ts";

let server: Awaited<ReturnType<typeof resendServer>> | undefined;
afterEach(async () => { await server?.close(); server = undefined; });
const holds = (prompts: string[], words: string) => prompts.map(prompt => prompt.includes(words));

describe.skipIf(process.platform === "win32").each(["active", "paused", "never"] as const)("Send again in a room, memory %s", memory => {
  it("keeps a waiting message and a stopped Send again out of the round", async () => {
    server = await resendServer(memory);
    const room = await server.room("everyone"), other = await server.room("everyone");
    const [first, stopped, resent] = await server.chips([{ room, words: "Kiwi first words" }, { room: other, words: "Corn stopped words" }, { room: other, words: "Beet resent words" }]);
    // a second message arrives while the resent one is with the first bot; the second bot starts after it arrived
    const from = server.prompts(room).length;
    const engine = server.hold(room, "engine");
    await server.again(first!); await engine.reached(); await server.post(room, "Date second words"); engine.go();
    const round = await server.next(room, from, 4);
    // Stop while the first bot is still getting ready: no engine is called
    const before = server.prompts(other).length;
    const setup = server.hold(other, "setup");
    await server.again(stopped!); await setup.reached();
    await server.stop(other); setup.go(); await server.settled(other);
    const called = server.prompts(other).length - before;
    await server.again(resent!);
    const next = await server.next(other, before, 2); await server.settled(other);
    await server.post(other, "Nut ordinary words");
    const later = await server.next(other, before + 2, 2);
    expect({
      own: holds(round.slice(0, 2), first!.words), waiting: holds(round.slice(0, 2), "Date second words"), secondRound: holds(round.slice(2, 4), "Date second words"),
      called, resent: holds(next, resent!.words), stoppedInResent: holds(next, stopped!.words), stoppedLater: holds(later, stopped!.words), later: holds(later, "Nut ordinary words"),
    }).toEqual({
      own: [true, true], waiting: [false, false], secondRound: [true, true],
      called: 0, resent: [true, true], stoppedInResent: [false, false], stoppedLater: [false, false], later: [true, true],
    });
  }, 180_000);
});
