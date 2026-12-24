// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 resendwords (MAIN r557): a bot busy in another room answers the resent line later and is handed all of it,
// also when the owner named that bot, and later turns have it even when the app closed while the bot was busy; and a line an engine
// has written is recorded as delivered although that engine hands its turn id back only after a Stop, or never (the app was killed).
import { afterEach, describe, expect, it } from "vitest";
import { resendServer } from "./testing/resendwords-fixture.ts";

let server: Awaited<ReturnType<typeof resendServer>> | undefined;
afterEach(async () => { await server?.close(); server = undefined; });
const holds = (prompts: string[], words: string) => prompts.map(prompt => prompt.includes(words));

describe.skipIf(process.platform === "win32")("Send again, delivery", () => {
  it.each(["member", "everyone"] as const)("the first bot is busy in another room (%s)", async responder => {
    server = await resendServer("never");
    const elsewhere = await server.room("member"), room = await server.room(responder, elsewhere.bots[0]);
    const words = `Damson start ${"and one more detail, ".repeat(45)}Damson end`, [chip] = await server.chips([{ room, words }]);
    const engine = server.hold(elsewhere, "engine"), from = server.prompts(room).length, others = responder === "everyone" ? 1 : 0;
    await server.post(elsewhere, "Work in the other room"); await engine.reached();
    await server.again(chip!);
    const now = others ? await server.next(room, from, others) : []; await server.settled(room);
    const early = server.prompts(room).length - from;
    engine.go();
    const all = await server.next(room, from, others + 1); await server.settled(room);
    const later = server.prompts(room).length; await server.post(room, "What did I just ask?");
    expect({ early, now: holds(now, words), busy: holds(all.slice(others), words), later: holds(await server.next(room, later, others + 1), words) })
      .toEqual({ early: others, now: now.map(() => true), busy: [true], later: responder === "everyone" ? [true, true] : [true] });
  }, 150_000);

  it.each(["one named bot, answered later", "one named bot, app closed while it waits", "no bot named, app closed while it waits"])("%s", async how => {
    server = await resendServer("never");
    const elsewhere = await server.room("member"), room = await server.room("member", elsewhere.bots[0]), closes = how.includes("closed");
    const words = `Quince start ${"and one more detail, ".repeat(45)}Quince end`, [chip] = await server.chips([{ room, words, ...(how.startsWith("one named") ? { responderId: room.bots[0] } : {}) }]);
    const engine = server.hold(elsewhere, "engine"), from = server.prompts(room).length;
    await server.post(elsewhere, "Work in the other room"); await engine.reached();
    await server.again(chip!); await server.settled(room);
    expect(server.prompts(room).length).toBe(from);
    if (closes) { await server.kill(); engine.go(); await server.start(); } else { engine.go(); expect(holds(await server.next(room, from, 1), words)).toEqual([true]); }
    await server.settled(room);
    const later = server.prompts(room).length; await server.post(room, "What did I just ask?");
    expect(holds(await server.next(room, later, 1), words)).toEqual([true]);
  }, 150_000);

  it("a resent note nobody is asked to answer is there when a bot is asked", async () => {
    server = await resendServer("never");
    const room = await server.room("mentions"), [chip] = await server.chips([{ room, words: "Loquat note words" }]), from = server.prompts(room).length;
    await server.again(chip!); await server.settled(room);
    expect(server.prompts(room).length).toBe(from);
    await server.post(room, "What does the note say?", room.bots[0]);
    expect(holds(await server.next(room, from, 1), chip!.words)).toEqual([true]);
  }, 150_000);

  it("the named bot's engine is off: the line is there when it is on again", async () => {
    server = await resendServer("never");
    const room = await server.room("member"), [chip] = await server.chips([{ room, words: "Tamarind named words", responderId: room.bots[0] }]), from = server.prompts(room).length;
    await server.engineOn(false); await server.again(chip!); await server.settled(room); await server.engineOn(true);
    expect(server.prompts(room).length).toBe(from);
    await server.post(room, "What did I just ask?");
    expect(holds(await server.next(room, from, 1), chip!.words)).toEqual([true]);
  }, 150_000);

  it("Stop after the engine has the prompt and before it hands its turn id back", async () => {
    server = await resendServer("never");
    const room = await server.room("member"), [chip] = await server.chips([{ room, words: "Mulberry written words" }]);
    const written = server.hold(room, "written"), from = server.prompts(room).length;
    await server.again(chip!); await written.reached();
    const stopping = server.stop(room); await server.settled(room); written.go(); await stopping; await server.settled(room);
    await server.post(room, "What did I just ask?");
    expect(holds(await server.next(room, from + 1, 1), chip!.words)).toEqual([true]);
  }, 150_000);

  it("the app is killed after the engine has the prompt of a turn it named: as for a line to one named bot", async () => {
    server = await resendServer("never");
    const plain = await server.room("member"), named = await server.room("member");
    const chips = await server.chips([{ room: plain, words: "Bilberry plain words" }, { room: named, words: "Bilberry named words", responderId: named.bots[0] }]), from = chips.map(chip => server!.prompts(chip.room).length);
    for (const chip of chips) { const written = server.hold(chip.room, "written-named"); await server.again(chip); await written.reached(); }
    await server.kill(); await server.start(); const seen: boolean[][] = [];
    for (const [index, chip] of chips.entries()) {
      server.hold(chip.room, "written-named").go(); await server.settled(chip.room); await server.post(chip.room, "What did I just ask?");
      seen.push(holds((await server.next(chip.room, from[index]! + 1, 1)).slice(-1), chip.words));
    }
    expect(seen).toEqual([[true], [true]]);
  }, 150_000);
});
