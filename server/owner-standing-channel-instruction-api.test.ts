// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { OWNER_INSTRUCTION_READER } from "./testing/owner-instruction-reader.ts";

// MAIN-RULING :24539 and H-OWNERWORDS2: a channel run cannot inherit an older desktop instruction.
// The navigation checker reads the admitted turn. The fixture route exposes the production reader.
const wait = { timeout: 30_000, interval: 200 };
const preload = (file: string) => `await import(${JSON.stringify(new URL("./testing/" + file + ".mjs", import.meta.url).href)})`;

it.skipIf(process.platform !== "linux")("a channel run's line after an older owner desktop line: the navigation has no owner instruction", async () => {
  const server = await launchVerificationServer(process.env, undefined, {
    env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" },
    instrumentationSource: `process.env.FAKE_TELEGRAM_DIR = process.env.MURAGE_DATA_DIR; ${preload("telegram-fetch-preload")};\n${OWNER_INSTRUCTION_READER}`,
  });
  try {
    const { dataDir, url } = server.info;
    const { secret } = await (await fetch(new URL("/api/desktop-secret", url))).json() as { secret: string };
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(new URL(path, url), { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret } });
      const value = await response.json() as any;
      expect(response.ok, path + " " + value?.error).toBe(true);
      return value;
    };
    const deliver = (id: number, text: string) => {
      const path = join(dataDir, "updates.json");
      writeFileSync(path + ".tmp", JSON.stringify([{ update_id: id, message: { message_id: id, date: 1, text, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }]));
      renameSync(path + ".tmp", path);
    };
    // the stored lines, as the server's reader sees them (the transcript route may show a channel line differently)
    const userLines = async (threadId: string) => {
      const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
      try {
        return (db.prepare("SELECT json FROM messages WHERE thread_id=? AND role='user' AND kind='text' ORDER BY at, rowid").all(threadId) as { json: string }[]).map(row => JSON.parse(row.json));
      } finally { db.close(); }
    };
    const idle = (botId: string) => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === botId)?.busy, wait).toBe(false);

    const model = (await api("GET", "/api/instances")).instances.find((v: any) => v.instanceId === "verification").models.options[0].id;
    const { bot } = await api("POST", "/api/bots", { name: "Channel owner", modelSelection: { instanceId: "verification", model } });
    await api("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace", computer: "off", composio: false });
    await api("PATCH", "/api/config", { telegram: { botToken: "123:" + "a".repeat(30) } });
    const pair = await api("POST", "/api/telegram/pair", { targetBotId: bot.id });
    deliver(1, "/pair " + pair.code);
    await expect.poll(async () => (await api("GET", "/api/telegram/status")).paired, wait).toBe(true);
    const [binding] = (await api("POST", "/api/memory/action", { action: "humans" })).bindings;
    await api("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });

    // the owner's first channel note opens the owner's channel conversation
    deliver(2, "Channel note one");
    const channelRun = async (text: string) => {
      for (const run of (await api("GET", "/api/routines")).runs as any[]) {
        if (run.triggerSource !== "channel" || run.botId !== bot.id || !run.threadId) continue;
        if ((await userLines(run.threadId)).some(line => String(line.text).includes(text))) return run.threadId as string;
      }
      return undefined;
    };
    let threadId: string | undefined;
    await expect.poll(async () => (threadId = await channelRun("Channel note one")), wait).toBeTruthy().catch(async error => {
      const runs = ((await api("GET", "/api/routines")).runs as any[]).map(run => ({ t: run.triggerSource, s: run.status, th: run.threadId, b: run.botId === bot.id }));
      const lines = runs[0]?.th ? ((await api("GET", `/api/threads/${runs[0].th}/messages?limit=200`)).messages as any[]).map(line => ({ r: line.role, k: line.kind, text: String(line.text).slice(0, 60), origin: line.origin, keys: Object.keys(line).join(",") })) : [];
      throw new Error(`setup: no channel run line ${JSON.stringify({ runs, lines })}`, { cause: error });
    });
    await idle(bot.id);

    // the owner types on the desktop in that conversation: an owner line that names a site
    const ownerWords = "__fixture_hold_authority__ Please open https://owner-named.test/report and read it";
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: ownerWords });
    await expect.poll(async () => (await userLines(threadId!)).some(line => line.text === ownerWords && line.origin === "desktop"), wait).toBe(true);
    await expect.poll(async () => (await api("GET", `/api/fixture/owner-instruction?thread=${threadId}`)).instruction?.text, wait).toBe(ownerWords);
    let ownerEnginePid: number | undefined;
    await expect.poll(() => {
      try {
        const dump = JSON.parse(readFileSync(server.fixtureDumpPath, "utf8")) as { pid: number; prompt: unknown };
        if (JSON.stringify(dump.prompt).includes(ownerWords)) ownerEnginePid = dump.pid;
      } catch { /* the engine has not written its dump yet */ }
      return ownerEnginePid;
    }, wait).toBeTypeOf("number");
    writeFileSync(join(server.fixtureFinishGateDir, String(ownerEnginePid)), "finish");
    await idle(bot.id);
    expect((await api("GET", `/api/fixture/owner-instruction?thread=${threadId}`)).instruction).toBeNull();

    // a later channel message lands in the same conversation as a channel run's line, with no owner origin
    const channelWords = "__fixture_hold_authority__ Channel note two";
    deliver(3, channelWords);
    await expect.poll(async () => (await userLines(threadId!)).some(line => String(line.text).includes("Channel note two")), wait).toBe(true);
    await expect.poll(() => existsSync(server.fixtureDumpPath) && readFileSync(server.fixtureDumpPath, "utf8").includes(channelWords), wait).toBe(true);
    const newest = (await userLines(threadId!)).at(-1);
    expect(String(newest?.text)).toContain("Channel note two");
    expect(newest?.origin === "desktop" || newest?.origin === "companion").toBe(false);
    expect((await api("GET", `/api/fixture/owner-instruction?thread=${threadId}`)).instruction, "a channel run's line reached back to an older owner line").toBeNull();
  } finally { await server.close(); }
}, 180_000);
