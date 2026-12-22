// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (a fake password-shaped value)
//
// H53c Q2 (MAIN-RULING :35078): channels are a non-owner origin, so a bot voice note whose text holds a secret-shaped value is refused
// at the tool call in a channel run, even when the sender is linked as the owner (only the owner's own typed turn may send it, with a flag).
// Real server, real telegram channel route (fake Telegram updates), the sender linked as the owner through the real memory route; the
// channel run's own turn is held by FAKE_CLAUDE_HOLD_MARKER and calls the real /api/internal/voice-note route with its own credential.
// A loopback server stands in for Flux speech (as in server/voice/voice-notes-kept.e2e.test.ts), so a clean note from the same turn is made:
// the refusal is the value, not a missing voice or a dead turn.
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const wait = { timeout: 30_000, interval: 200 };
const preload = (file: string) => `await import(${JSON.stringify(new URL("./testing/" + file + ".mjs", import.meta.url).href)})`;
const HOLD = "CHANNELVOICE-HOLD";
// a secret-shaped value the shared redactor masks (shared/redact.ts), never a real credential
const SECRET = ["pass" + "word", "fixture-pass-7"].join(": ");
const REFUSED_NOTE = "This voice note holds what looks like a password, key or token, so it was not sent. Take that out and try again.";

it.skipIf(process.platform !== "linux")("a linked owner's channel run voice-notes a secret-shaped value: refused with the reason; a clean note from the same turn is made", async () => {
  const speech: Server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the request */ }
    if (req.url?.endsWith("/audio/voices")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "marin", model: "flux-voice-speak", entitlement: "open" }] })); return; }
    res.writeHead(200, { "content-type": "audio/mpeg" });
    res.end(Buffer.from([0xff, 0xf3, 0x44, 0xc4]));
  });
  await new Promise<void>(resolve => speech.listen(0, "127.0.0.1", resolve));
  const port = (speech.address() as { port: number }).port;
  const scratch = mkdtempSync(join(tmpdir(), "channel-voice-"));
  const gate = join(scratch, "gate");
  const server = await launchVerificationServer(process.env, undefined, {
    dumpLog: true,
    env: { FAKE_CLAUDE_HOLD_MARKER: HOLD, FAKE_CLAUDE_HOLD_GATE: gate } as any,
    instrumentationSource: `process.env.FAKE_TELEGRAM_DIR = process.env.MURAGE_DATA_DIR; ${preload("telegram-fetch-preload")};
      process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
      process.env.MURAGE_FLUX_AUDIO_API=${JSON.stringify(`http://127.0.0.1:${port}/v1`)};
      process.env.FLUX_API_KEY=["sk","flux","fixture","voice"].join("-");`,
  });
  try {
    const { dataDir, url } = server.info;
    const { secret } = await (await fetch(new URL("/api/desktop-secret", url))).json() as { secret: string };
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }) => {
      const response = await fetch(new URL(path, url), { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { "content-type": "application/json", ...headers } });
      return { status: response.status, body: await response.json().catch(() => null) as any };
    };
    const api = async (method: string, path: string, body?: unknown) => {
      const answer = await call(method, path, body);
      expect(answer.status < 300, path + " " + answer.body?.error).toBe(true);
      return answer.body;
    };
    const deliver = (id: number, text: string) => {
      const path = join(dataDir, "updates.json");
      writeFileSync(path + ".tmp", JSON.stringify([{ update_id: id, message: { message_id: id, date: 1, text, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }]));
      renameSync(path + ".tmp", path);
    };

    const model = (await api("GET", "/api/instances")).instances.find((v: any) => v.instanceId === "verification").models.options[0].id;
    const { bot } = await api("POST", "/api/bots", { name: "Channel voice", modelSelection: { instanceId: "verification", model } });
    await api("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace", computer: "off", composio: false, browser: false, voiceProvider: "flux", voice: "marin" });
    await api("PATCH", "/api/config", { telegram: { botToken: "123:" + "a".repeat(30) } });
    const pair = await api("POST", "/api/telegram/pair", { targetBotId: bot.id });
    deliver(1, "/pair " + pair.code);
    await expect.poll(async () => (await api("GET", "/api/telegram/status")).paired, wait).toBe(true);
    const [binding] = (await api("POST", "/api/memory/action", { action: "humans" })).bindings;
    await api("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });

    // the linked owner's channel message: its run's turn is held live, and its tool route credential is read from the engine dump
    deliver(2, `${HOLD} please send me a voice note`);
    let turn: any;
    await expect.poll(() => {
      try { turn = readFileSync(server.fixtureDumpLogPath, "utf8").trim().split("\n").map(row => JSON.parse(row)).find(row => JSON.stringify(row.prompt ?? "").includes(HOLD)); }
      catch { turn = undefined; }
      return Boolean(turn);
    }, wait).toBe(true);
    const runs = (await api("GET", "/api/routines")).runs as any[];
    // setup: the held turn is a channel run of this bot (a linked owner's message is a channel origin)
    expect(runs.some(run => run.triggerSource === "channel" && run.botId === bot.id && run.status === "running"), JSON.stringify(runs.map(run => [run.triggerSource, run.status]))).toBe(true);
    const auth = { authorization: `Bearer ${withTurnSecrets(turn).mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN}` };

    // control: a clean note from the same turn is made (the voice works and the turn is live)
    const clean = await call("POST", "/api/internal/voice-note", { text: "A plain spoken line" }, auth);
    expect([clean.status, clean.body?.sent], JSON.stringify(clean.body)).toEqual([201, true]);
    const refused = await call("POST", "/api/internal/voice-note", { text: `Read this out: ${SECRET}` }, auth);
    expect([refused.status, refused.body?.error], "a linked owner's channel run sent a secret-shaped voice note").toEqual([422, REFUSED_NOTE]);
  } finally {
    writeFileSync(gate, "open");
    await server.close();
    speech.closeAllConnections();
    await new Promise<void>(resolve => speech.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  }
}, 180_000);
