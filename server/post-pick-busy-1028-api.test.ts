// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A message with a Post in… pick that cannot start now is refused; it never waits in line or joins the running turn without its pick.
import { expect, it } from "vitest";
import { finish, idle, lines, newBot, registerTurnTruthFixture, room, send, sends, started } from "./testing/turn-truth-1028.ts";

registerTurnTruthFixture();

it("a message with a Post in… pick sent while the bot works is refused with nothing recorded, and the same message goes to the picked place once the bot is done", async () => {
  const bot = await newBot("Posts"), venue = await room("Launch week", bot.id);
  const pick = { sendId: "post-pick-send-000001", postTo: { venueId: venue.id } };
  expect((await send(bot, "__fixture_hold_authority__ first words")).status).toBe(202);
  const running = await started("first words");
  const before = sends(bot.threadId);

  const refused = await send(bot, "post these words", pick);
  expect({ status: refused.status, queued: refused.body.queued }).toEqual({ status: 409, queued: undefined });
  expect(refused.body.error).toContain("Your message and your pick are still here");
  expect(sends(bot.threadId)).toEqual(before);
  expect((await lines(bot.threadId)).filter(m => m.text === "post these words")).toEqual([]);
  // without the pick it is taken as always
  expect(await send(bot, "plain words behind it")).toMatchObject({ status: 202, body: { ok: true } });
  expect((await send(bot, "post these words", pick)).status).toBe(409);

  finish(running);
  await idle(bot.id);
  // the box presses Send again under the same id: it starts now, and its turn holds the pick
  expect((await send(bot, "post these words", pick)).status).toBe(202);
  const env = (await started("post these words")).mcpConfig.mcpServers.agents.env;
  expect(JSON.parse(env.MURAGE_VENUE_POST_PICK)).toEqual({ venueId: venue.id });
  expect((await lines(bot.threadId)).filter(m => m.text === "post these words")).toHaveLength(1);
  // a repeat of the recorded send gets that send, busy or not
  await idle(bot.id);
  expect((await send(bot, "__fixture_hold_authority__ later words")).status).toBe(202);
  const later = await started("later words");
  expect((await send(bot, "post these words", pick)).status).toBe(202);
  expect((await lines(bot.threadId)).filter(m => m.text === "post these words")).toHaveLength(1);
  finish(later);
  await idle(bot.id);
}, 120_000);

it("a typed stop still stops the bot while a Post in… pick is set", async () => {
  const bot = await newBot("Stops"), venue = await room("Reviews", bot.id);
  expect((await send(bot, "__fixture_hold_authority__ long work")).status).toBe(202);
  await started("long work");
  expect((await send(bot, "stop", { sendId: "post-pick-stop-000001", typedStop: true, postTo: { venueId: venue.id } })).body).toMatchObject({ ok: true, stopped: true });
  await idle(bot.id);
}, 120_000);
