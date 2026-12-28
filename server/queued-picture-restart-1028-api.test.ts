// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A picture belongs to its waiting message from the moment the message is accepted, so a restart does not take it away.
import { expect, it } from "vitest";
import { api, fixture, headers, idle, lines, newBot, registerTurnTruthFixture, send, signIn, started } from "./testing/turn-truth-1028.ts";

registerTurnTruthFixture();

it.each(["waiting", "stopped"] as const)("a %s message keeps its picture across a restart", async state => {
  const bot = await newBot(`Pictures ${state}`), sendId = `picture-send-${state}-01`;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII=", "base64");
  expect((await send(bot, `__fixture_hold_authority__ busy words ${state}`)).status).toBe(202);
  await started(`busy words ${state}`);
  const uploaded = await fetch(`${fixture.info.url}/api/attachments?threadId=${bot.threadId}`, { method: "POST", headers: { ...headers, "content-type": "image/png" }, body: png });
  expect(uploaded.status).toBe(201);
  const saved = await uploaded.json() as { path: string; mime: string };
  const text = `look at this picture ${state}\n<attached-image path="${saved.path}" />`;
  expect((await send(bot, text, { sendId })).body).toMatchObject({ ok: true, queued: true });
  // Stop holds what waits as a chip: only the owner's Send again runs it
  if (state === "stopped") expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId, queueIds: [] })).status).toBe(200);

  await fixture.restart();
  await signIn();
  if (state === "stopped") {
    const chip = (await api("GET", "/api/bots?messages=0")).body.pendingSends?.[bot.threadId]?.find((item: any) => item.sendId === sendId);
    expect(chip).toMatchObject({ state: "refused" });
    expect((await send(bot, text, { sendId, resend: true, actionId: "picture-again-01", ...(chip.stopGen ? { stopGen: chip.stopGen } : {}) })).status).toBe(202);
  }
  await expect.poll(async () => (await lines(bot.threadId)).filter(m => m.role === "user" && m.text === text).length, { timeout: 45_000 }).toBe(1);
  const line = (await lines(bot.threadId)).find(m => m.role === "user" && m.text === text);
  expect(line.attachments).toEqual([{ kind: "image", path: saved.path, mime: saved.mime }]);
  await idle(bot.id);
}, 180_000);
