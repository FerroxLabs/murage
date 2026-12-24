// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-ownerverb F1 design r5 S12 (:90, "routine output ... and channels: apply the released result before run completion, including
// buffered channel delivery"): a paired Telegram message runs as a channel-triggered routine run (index.ts enqueueWebhook with
// telegramConnectionId, triggerSource "channel"). Its reply repeats a value a LATER tool of the same turn prints (RF order), so only the
// turn's end knows it. The reply the chat app receives is the released result, never the item-time text with the value in clear.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

// a plain-words fixture value (no credential shape), so only the turn's recorded list can hold it back
const VALUE = ["maplestoneri", "verlanternow"].join("");
const REPLY = `The ledger code is ${VALUE}, keep it safe.`;
const wait = { timeout: 25_000, interval: 200 };

it.skipIf(process.platform !== "linux")("W-CHANNEL-ROUTINE a channel-triggered run delivers the released reply, never a value a later tool of the turn printed", async () => {
  const instrumentationSource = `process.env.FAKE_TELEGRAM_DIR = process.env.MURAGE_DATA_DIR; await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    const {ClaudeDriver}=await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
    const createClaude=ClaudeDriver.create;
    ClaudeDriver.create=async function(input){
      const instance=await createClaude.call(this,input);
      const adapter=instance.adapter,onEvent=adapter.onEvent.bind(adapter);
      // after the reply item, the same turn's engine tool prints the value as a password (RF order: the reply is written first)
      adapter.onEvent=listener=>onEvent((event,source)=>{listener(event,source);
        if(event.type==='item.completed'&&event.itemType==='assistant_text'&&String(event.text??'').includes(${JSON.stringify(VALUE)}))
          listener({eventId:event.eventId+'-tool',provider:event.provider,providerInstanceId:event.providerInstanceId,threadId:event.threadId,turnId:event.turnId,createdAt:event.createdAt,
            type:'item.started',itemType:'tool',origin:'engine',itemId:'fixture-tool',title:'Read',summary:['password:',${JSON.stringify(VALUE)}].join(' ')},source);});
      return instance;
    };`;
  const server = await launchVerificationServer(process.env, undefined, { instrumentationSource, turnLog: { replies: [REPLY] }, dumpLog: true });
  try {
    const { dataDir, url } = server.info;
    const { secret } = await (await fetch(new URL("/api/desktop-secret", url))).json() as { secret: string };
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(new URL(path, url), { method, body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret } });
      const value = await response.json() as any;
      expect(response.ok, path + " " + value?.error).toBe(true);
      return value;
    };
    const model = (await api("GET", "/api/instances")).instances.find((v: any) => v.instanceId === "verification").models.options[0].id;
    const { bot } = await api("POST", "/api/bots", { name: "Channel fixture", modelSelection: { instanceId: "verification", model } });
    await api("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace", computer: "off", browser: false, composio: false });
    const deliver = (id: number, text: string) => {
      const path = join(dataDir, "updates.json");
      writeFileSync(path + ".tmp", JSON.stringify([{ update_id: id, message: { message_id: id, date: 1, text, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }]));
      renameSync(path + ".tmp", path);
    };
    await api("PATCH", "/api/config", { telegram: { botToken: "123:" + "a".repeat(30) } });
    const pair = await api("POST", "/api/telegram/pair", { targetBotId: bot.id });
    deliver(1, "/pair " + pair.code);
    await expect.poll(async () => (await api("GET", "/api/telegram/status")).paired, wait).toBe(true);
    const [binding] = (await api("POST", "/api/memory/action", { action: "humans" })).bindings;
    await api("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });

    const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    const sent = () => lines(join(dataDir, "sent.jsonl")).map(line => String(line.text ?? ""));
    const before = sent().length;
    const note = "What is the ledger code?";
    deliver(2, note);
    // the engine ran this turn and the run delivered a reply to the chat, so the check below does not read an empty chat
    await expect.poll(() => lines(server.fixtureDumpLogPath).some(dump => JSON.stringify(dump.prompt).includes(note)), wait).toBe(true);
    await expect.poll(() => sent().length > before, wait).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 2000));
    expect(sent().slice(before).filter(text => text.includes(VALUE)), "what the chat app received").toEqual([]);
  } finally { await server.close(); }
}, 120_000);
