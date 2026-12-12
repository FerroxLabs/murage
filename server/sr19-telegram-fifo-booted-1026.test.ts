// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux CI only. SR19 Telegram, ASTRA :22385 (LATE High on 37e7e7b593): Pair's recovery of a damaged channel file re-read the file without
// the regular-file and 4 MiB checks of the channel loader, so a telegram/<bot id>.json that is a named pipe blocked the whole server on
// the read (every route, every channel). Pair must answer at once, refuse that file as before, leave it in place and keep the server up.
// Every step goes through the server's own HTTP routes; Telegram is testing/telegram-fetch-preload.mjs inside the server process.
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const TELEGRAM_PRELOAD = new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href;
/** Before index.ts runs: the fake Telegram's folder. */
const FAKE = `
  const fs=await import('node:fs');const path=await import('node:path');
  process.env.FAKE_TELEGRAM_DIR=path.join(process.env.MURAGE_DATA_DIR,'telegram-fixture');fs.mkdirSync(process.env.FAKE_TELEGRAM_DIR,{recursive:true});
  await import(${JSON.stringify(TELEGRAM_PRELOAD)});
`;

describe.skipIf(process.platform !== "linux")("SR19 Telegram on a booted server: a channel file that is a named pipe", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  let pipe = "";
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: FAKE });
    // the channel state file of Telegram bot 123 (@fixture_bot) is a named pipe (made after boot: the read under test is Pair's)
    mkdirSync(join(fixture.info.dataDir, "telegram"), { recursive: true });
    pipe = join(fixture.info.dataDir, "telegram", "123.json");
    execFileSync("mkfifo", ["-m", "600", pipe]);
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string }).secret };
  }, 60000);
  afterAll(async () => {
    // a server blocked on the pipe (the High) is let go by a writer, so it can shut down
    try { const fd = openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK); writeSync(fd, "x"); closeSync(fd); } catch { /* nobody is reading it */ }
    await fixture?.close();
  });
  /** One route call; a server that does not answer within 10 s reads as status "hung". */
  const call = async (method: string, path: string, body?: unknown) => {
    try {
      const response = await fetch(new URL(path, fixture.info.url), { method, signal: AbortSignal.timeout(10000), headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status as number | "hung", body: await response.json().catch(() => null) as any };
    } catch { return { status: "hung" as const, body: null }; }
  };

  it("Pair answers at once and refuses the pipe, the pipe stays in place and the server keeps answering", async () => {
    expect(lstatSync(pipe).isFIFO()).toBe(true);
    const instances = (await call("GET", "/api/instances")).body;
    const model = instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await call("POST", "/api/bots", { name: "Chief fixture", modelSelection: { instanceId: "verification", model } })).body.bot as { id: string };
    expect((await call("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
    expect((await call("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } })).status).toBe(200);
    // 37e7e7b593: the recovery read blocks on the pipe and the server never answers again
    const pair = await call("POST", "/api/telegram/pair", { targetBotId: bot.id });
    expect(pair.status).not.toBe("hung");
    expect(pair.status, JSON.stringify(pair.body)).not.toBe(200);
    // not a file that reads but is not JSON: never set aside
    expect(lstatSync(pipe).isFIFO()).toBe(true);
    expect(existsSync(join(fixture.info.dataDir, "telegram")) && (await call("GET", "/api/telegram/status")).status).toBe(200);
  }, 90000);
});
