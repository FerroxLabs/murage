// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27, on a booted server: the disk fills up right after a message to a bot was taken, so the turn cannot start and its failure cannot be
// written either (index.ts giveBackAdmittedTurn). Once there is room again the chat works without a restart: the bot is no longer busy, the
// owner sees that the message failed, and the next message is answered.
// (A message typed while the chat is still taken waits for the ended turn's release, which is not this file's: SendStore.drainable.)
import { expect, it } from "vitest";
import { DISK_FLOOR_OWNER_COPY } from "./db-busy.ts";
import { allowWrites, api, busy, endTurn, newBot, promptsWith, refusedCount, refuseWrites, registerOwedWritesFixture, send, sleep } from "./testing/owed-writes-fixture.ts";

registerOwedWritesFixture();

for (const kind of ["full", "lock"] as const) it(`${kind === "full" ? "a full disk" : "a held lock"} while a turn starts: the chat works again once writes go through`, async () => {
  endTurn();
  const bot = await newBot(`Start on ${kind}`), text = `fixture words while ${kind}`, next = `fixture words after ${kind}`;
  // the turn has its thread and its receipt; nothing can be written after that
  await refuseWrites({ id: kind, kind, all: true, after: true, pattern: "INSERT INTO send_attempt_bindings" });
  await send(bot, text, `start-${kind}-01`);
  await expect.poll(() => refusedCount(kind), { timeout: 15_000 }).toBeGreaterThan(0);
  await sleep(2_000);
  await allowWrites();
  // the owed settle is made by the server's 30 s sweep: the owner sees once that the first one failed, and writes again
  const failures = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[]).map(line => String(line.tool?.name ?? "")).filter(name => name.startsWith("error:"));
  await expect.poll(failures, { timeout: 45_000, interval: 250 }).toHaveLength(1);
  expect((await send(bot, next, `start-${kind}-02`)).status).toBe(202);
  await expect.poll(() => promptsWith(next).length, { timeout: 45_000, interval: 250 }).toBe(1);
  expect(await failures()).toEqual([expect.stringContaining(kind === "full" ? DISK_FLOOR_OWNER_COPY : "database is locked")]);
  await expect.poll(() => busy(bot), { timeout: 20_000 }).toBe(false);
  expect(promptsWith(text).length, "never sent twice").toBeLessThanOrEqual(1);
}, 180_000);

for (const kind of ["full", "lock"] as const) it(`${kind === "full" ? "a full disk" : "a held lock"} right after a failed start was settled: the failure still shows and the chat works again`, async () => {
  // the start fails on its own, its receipt is settled and the chat is let go; the line that says so and everything after it cannot be written
  endTurn();
  const bot = await newBot(`Card on ${kind}`), text = `fixture card words while ${kind}`, next = `fixture card words after ${kind}`, id = `card-${kind}`;
  await refuseWrites({ id, kind, all: true, once: "SET invocation_released=MAX", pattern: "INTO messages" });
  await send(bot, text, `${id}-01`);
  await expect.poll(() => refusedCount(id), { timeout: 15_000 }).toBeGreaterThan(1);
  await sleep(2_000);
  await allowWrites();
  const failures = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[]).map(line => String(line.tool?.name ?? "")).filter(name => name.startsWith("error:"));
  await expect.poll(failures, { timeout: 45_000, interval: 250 }).toHaveLength(1);
  await expect.poll(() => busy(bot), { timeout: 20_000 }).toBe(false);
  expect((await send(bot, next, `${id}-02`)).status).toBe(202);
  await expect.poll(() => promptsWith(next).length, { timeout: 45_000, interval: 250 }).toBe(1);
  expect(promptsWith(text).length, "never sent by itself").toBe(0);
}, 180_000);
