// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux CI only. SR19 (SWEEP-1210) Telegram on a booted server: the data folder holds a damaged telegram/<bot id>.json (a crash
// mid-write or a disk error). Revoke left it in place and every Pair of the same Telegram bot answered "Telegram channel state is
// invalid or unavailable" for good. Every step goes through the server's own HTTP routes (PATCH /api/config, POST /api/telegram/revoke,
// POST /api/telegram/pair, GET /api/telegram/status); Telegram is testing/telegram-fetch-preload.mjs inside the server process.
import { existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const TELEGRAM_PRELOAD = new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href;
/** Before index.ts runs: the fake Telegram's folder, and the channel state file of Telegram bot 123 (@fixture_bot) cut off mid-write. */
const DAMAGED = `
  const fs=await import('node:fs');const path=await import('node:path');
  process.env.FAKE_TELEGRAM_DIR=path.join(process.env.MURAGE_DATA_DIR,'telegram-fixture');fs.mkdirSync(process.env.FAKE_TELEGRAM_DIR,{recursive:true});
  fs.mkdirSync(path.join(process.env.MURAGE_DATA_DIR,'telegram'),{recursive:true});
  fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'telegram','123.json'),'{"version":1,"botIdentityId":',{mode:0o600});
  await import(${JSON.stringify(TELEGRAM_PRELOAD)});
`;

describe.skipIf(process.platform !== "linux")("SR19 Telegram on a booted server: a damaged channel file", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: DAMAGED });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string }).secret };
  }, 60000);
  afterAll(async () => { await fixture?.close(); });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(new URL(path, fixture.info.url), { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };

  it("Revoke completes, a new pairing of the same Telegram bot works, and the damaged file is kept aside", async () => {
    const telegramDir = join(fixture.info.dataDir, "telegram");
    expect(existsSync(join(telegramDir, "123.json"))).toBe(true);
    // Telegram pairs only with the workspace Chief: a bot made Chief, as the owner does in Settings
    const instances = (await call("GET", "/api/instances")).body;
    const model = instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await call("POST", "/api/bots", { name: "Chief fixture", modelSelection: { instanceId: "verification", model } })).body.bot as { id: string };
    expect((await call("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
    expect((await call("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } })).status).toBe(200);
    const revoked = await call("POST", "/api/telegram/revoke");
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    // the owner's Pair (base: "Telegram channel state is invalid or unavailable", on every press)
    const pair = await call("POST", "/api/telegram/pair", { targetBotId: bot.id });
    expect(pair.status, JSON.stringify(pair.body)).toBe(200);
    expect(pair.body).toMatchObject({ code: expect.any(String) });
    // the owner sends /pair <code> to the Telegram bot: the channel is paired
    const staged = join(fixture.info.dataDir, "telegram-fixture", "updates.json.tmp");
    writeFileSync(staged, JSON.stringify([{ update_id: 1, message: { message_id: 1, date: 1, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" }, text: `/pair ${pair.body.code}` } }]));
    renameSync(staged, join(fixture.info.dataDir, "telegram-fixture", "updates.json"));
    await expect.poll(async () => (await call("GET", "/api/telegram/status")).body.paired, { timeout: 15000, interval: 200 }).toBe(true);
    // the damaged file is kept for support under a dated name, never deleted; a fresh state file replaces it
    expect(readdirSync(telegramDir).some(name => name.startsWith("123.json.damaged-"))).toBe(true);
    await call("POST", "/api/telegram/revoke");
  }, 90000);
});
