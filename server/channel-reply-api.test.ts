// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const guidance = "This reply goes to a chat app. Keep it under about 120 words unless the person asks for more; offer the rest in Murage.";
const reply = "one ".repeat(299) + "end";
const channels = ["telegram", "slack", "discord", "whatsapp", "signal"] as const;
const wait = { timeout: 25_000, interval: 200 };
const preload = (file: string) => `await import(${JSON.stringify(new URL("./testing/" + file + ".mjs", import.meta.url).href)})`;

it.skipIf(process.platform !== "linux").each(channels)("%s asks for a short reply only in the system prompt and delivers all 300 words", async channel => {
  const instrumentationSource = channel === "telegram"
    ? `process.env.FAKE_TELEGRAM_DIR = process.env.MURAGE_DATA_DIR; ${preload("telegram-fetch-preload")};`
    : channel === "whatsapp" || channel === "signal"
      ? `await (${preload("channel-reply-preload")}).${channel}();`
      : preload(channel + "-sdk-preload");
  const server = await launchVerificationServer(process.env, undefined, { instrumentationSource, turnLog: { replies: [reply] }, dumpLog: true });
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
    const sent: string[] = [];
    server.child.on("message", (m: any) => { if (m?.op === "send") sent.push(m.text); });
    const status = () => api("GET", `/api/${channel}/status`);
    const deliver = (id: number, text: string) => {
      if (channel === "telegram") {
        const path = join(dataDir, "updates.json");
        writeFileSync(path + ".tmp", JSON.stringify([{ update_id: id, message: { message_id: id, date: 1, text,
          from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }]));
        renameSync(path + ".tmp", path);
      } else if (channel === "slack") {
        server.child.send({ kind: "slack-fixture-event", body: { type: "event_callback", team_id: "TEAM", api_app_id: "APP",
          event_id: "Ev" + id, event_time: Math.floor(Date.now() / 1000), authorizations: [{ team_id: "TEAM", user_id: "UBOT", is_bot: true }],
          event: { type: "message", channel_type: "im", channel: "DOWNER", user: "UOWNER", text } } });
      } else if (channel === "discord") {
        server.child.send({ kind: "discord-fixture-event", body: { id: String(id), channelId: "14", channel: { type: 1 },
          author: { id: "13", bot: false }, guildId: null, webhookId: null, type: 0, content: text,
          createdTimestamp: Date.now(), attachments: { size: 0 }, components: [] } });
      } else server.child.send({ kind: channel + "-note", text });
    };
    if (channel === "whatsapp" || channel === "signal") {
      await api("POST", `/api/${channel}/link`, {});
      await expect.poll(async () => (await status()).state, wait).toBe(channel === "signal" ? "linked" : "connected");
    } else {
      const settings = {
        telegram: { botToken: "123:" + "a".repeat(30) },
        slack: { appToken: "xapp-fixture", botToken: "xoxb-fixture", teamId: "TEAM", appId: "APP", ownerUserId: "UOWNER" },
        discord: { botToken: "discord-fixture", applicationId: "11", ownerUserId: "13" },
      };
      await api("PATCH", channel === "telegram" ? "/api/config" : "/api/config?secretStorage=external", { [channel]: settings[channel] });
      const pair = await api("POST", `/api/${channel}/pair`, { targetBotId: bot.id });
      deliver(1, "/pair " + pair.code);
      await expect.poll(async () => (await status()).paired, wait).toBe(true);
      const [binding] = (await api("POST", "/api/memory/action", { action: "humans" })).bindings;
      await api("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
    }

    const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    const turn = (text: string) => lines(server.fixtureDumpLogPath).find(dump => JSON.stringify(dump.prompt).includes(text));
    const note = "Please summarize the " + channel + " example";
    deliver(2, note);
    await expect.poll(() => !!turn(note), wait).toBe(true);
    const { prompt, systemPrompt } = turn(note);
    const tag = "UNTRUSTED " + channel.toUpperCase() + " CHANNEL MESSAGE";
    expect(JSON.stringify(prompt)).toContain(`[${tag}]\\n${note}\\n[/${tag}]`);
    expect(JSON.stringify(prompt)).not.toContain(guidance);
    expect(systemPrompt).not.toContain(note);
    const delivered = () => channel === "telegram" ? lines(join(dataDir, "sent.jsonl")).at(-1)?.text : sent.at(-1);
    await expect.poll(() => delivered()?.startsWith("one "), wait).toBe(true);
    expect(delivered()).toBe(reply);

    const chat = "Continue this example in the desktop app";
    await api("POST", `/api/bots/${bot.id}/messages`, { text: chat, threadId: bot.threadId });
    await expect.poll(() => !!turn(chat), wait).toBe(true);
    expect(turn(chat).systemPrompt).toBeTypeOf("string");
    expect(turn(chat).systemPrompt).not.toContain(guidance);
    expect(JSON.stringify(turn(chat).prompt)).not.toContain(guidance);
    expect(systemPrompt.includes(guidance), guidance).toBe(true);
  } finally { await server.close(); }
}, 120_000);
