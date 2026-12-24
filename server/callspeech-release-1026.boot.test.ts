// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-ownerverb F1 S11 (_small/DESIGN-OWNERVERB-F1-1026.md S11: call speech is strict at the provider boundary; only the words the
// turn's end released are sealed for speech, and a reply that stays held closes without audio). Owners: build + witnesses =
// q1026-ownerverb, design = q1026-ownerverb-f1design. A BOOTED server: the owner's desktop call is open on his bot's thread
// (POST /api/calls/sessions + its live socket), an owner turn runs through POST /api/bots/:id/messages on the repository fake Claude
// CLI, the call gets call.speech.ready, and POST /api/tts/call/reply drains the sealed speech to a local Flux audio stub that records
// every /audio/speech input. Nothing leaves the machine.
// W-CALLSPEECH-LATE: the reply names a word and a tool of the SAME turn then prints that word as a password; the word is withheld from
// strict readers at the turn's end, so the speech provider never gets it. CONTROL: an ordinary reply is still spoken, word for word.
import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
// generated fixture word, assembled at run time
const WORD = ["orch", "ids"].join("");
const LATE_REPLY = `The word for today is ${WORD}.`;
const LATE_TOOL = `config dump:\n  password: ${WORD}\n`;
const PLAIN_REPLY = "Indigo waterfall over the golden garden.";
// GUARD-CALLSPEECH-HELD (design R4c; not a base-RED witness, base does not speak this turn either): a tool prints a value, then the reply writes it in two parts over two items; each part passes its own
// row check at item time, the join is the value, so the turn's end keeps both parts held: the call closes without audio
const SPLIT_PARTS = ["Qz4Wm8Rk2Tp6", "Yh3Nc9Lb5Vd7"];
// W-CALLSPEECH-HELDPART (Opus 7393d5f480 M1): one ordinary reply item that is released, then the two held parts above (the tool prints the
// value last). A reply that stays held closes the whole turn's speech without audio, so even the released ordinary item is not spoken.
const HELDPART_FIRST = "Silver herons rest by the quiet pond.";
// W-CALLSPEECH-RESTRICTED (Astra 4f97e10820 High): one turn, two reply items. The first is ordinary prose (speechDisposition "append"); the
// second streams a long prefix and then completes with different text, so its strict emission is a replacement marked
// speechDisposition "none" (redact-turn.ts release, replace = "none"). Only the first item may reach the speech provider.
const MIXED_FIRST = "Amber lanterns line the harbour wall.";
const MIXED_PREFIX = "Ordinary prose. ".repeat(40) + "\n";
const MIXED_REVISED = "Revised reply about copper kettles.";
// W-CALLSPEECH-SPEECHJOIN (Astra 7393d5f480 High): the reply writes a value's two halves in two ordinary items with a restricted (never
// spoken) item between them, and a tool of the same turn then prints the value. Each half is too short to repeat the value alone, and for
// strict readers the restricted item keeps them apart, so both halves are released; spoken without it they are neighbours and together
// the value, so the call's speech is read again as its own join and closes without audio.
const JOIN_PARTS = ["Vk7Rn", "2Hq9W"];
const SCRIPTS: Record<string, Array<[string, string]>> = {
  late: [["text", LATE_REPLY], ["tool", LATE_TOOL]],
  plain: [["text", PLAIN_REPLY]],
  mixed: [["text", MIXED_FIRST], ["delta", MIXED_PREFIX], ["text", MIXED_REVISED]],
  speechjoin: [["text", `The code starts ${JOIN_PARTS[0]}`], ["delta", MIXED_PREFIX], ["text", MIXED_REVISED], ["text", `${JOIN_PARTS[1]} ends it.`], ["tool", `config dump:\n  password: ${JOIN_PARTS.join("")}\n`]],
  heldpart: [["text", HELDPART_FIRST], ["text", `Here it comes: ${SPLIT_PARTS[0]}`], ["text", `${SPLIT_PARTS[1]} is the rest.`], ["tool", `config dump:\n  password: ${SPLIT_PARTS.join("")}\n`]],
  held: [["tool", `config dump:\n  password: ${SPLIT_PARTS.join("")}\n`], ["text", `Here it comes: ${SPLIT_PARTS[0]}`], ["text", `${SPLIT_PARTS[1]} is the rest.`]],
};

let fixture: VerificationServer;
let stub: Server;
const spoken: string[] = [];
const sockets: WebSocket[] = [];
let desktop: Record<string, string>;

beforeAll(async () => {
  stub = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => (raw += chunk));
    req.on("end", () => {
      if (req.url?.endsWith("/audio/speech")) {
        try { spoken.push(String(JSON.parse(raw).input ?? "")); } catch { spoken.push(""); }
        res.writeHead(200, { "content-type": "audio/mpeg" });
        res.end(Buffer.from([0xff, 0xf3, 0x44, 0xc4]));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "marin", name: "marin", model: "flux-voice-speak", entitlement: "open" }] }));
    });
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  const address = stub.address();
  if (!address || typeof address === "string") throw new Error("no stub port");
  const stubUrl = `http://127.0.0.1:${address.port}/v1`;
  chmodSync(FAKE_CLAUDE, 0o755);
  const instances = Object.fromEntries(Object.entries(SCRIPTS).map(([name, steps]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([steps]) } }]));
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
    process.env.MURAGE_VOICE_ROUTE_BASE = ${JSON.stringify(stubUrl)};
    process.env.MURAGE_FLUX_AUDIO_API = ${JSON.stringify(stubUrl)};
    process.env.FLUX_API_KEY = "sk-flux-stub-key";
    const fs = await import('node:fs'); const path = await import('node:path');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(cfg.instances, ${JSON.stringify(instances)});
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  desktop = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  expect((await api("PUT", "/api/config", { tts: { provider: "flux" } })).status).toBe(200);
}, 90_000);

afterAll(async () => {
  for (const socket of sockets) socket.terminate();
  await fixture?.close();
  await new Promise<void>(resolve => stub?.close(() => resolve()));
});

async function api(method: string, path: string, body?: unknown, headers = desktop): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: response.status, body: parsed, text };
}

/** The owner's desktop call on his bot's thread, one owner turn, and the speech the call drains to the provider (undefined = no audio). */
async function callTurn(script: string): Promise<{ spoken: string[] | undefined; ready: boolean; stored: string[] }> {
  const made = await api("POST", "/api/bots", { name: `Call fixture ${script}`, modelSelection: { instanceId: script, model: "claude-sonnet-5" } });
  expect(made.status, made.text).toBe(201);
  const bot = made.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const device = "desktop:fixture";
  const opened = await api("POST", "/api/calls/sessions", { botId: bot.id, threadId: bot.threadId, device });
  expect(opened.status, opened.text).toBe(200);
  const callId = opened.body.callId as string;
  const ticket = await api("POST", `/api/calls/sessions/${callId}/ticket`, { device });
  expect(ticket.status, ticket.text).toBe(200);
  const socket = new WebSocket(fixture.info.url.replace("http:", "ws:") + `/api/calls/sessions/${callId}/live?ticket=${ticket.body.ticket}`, { headers: desktop });
  sockets.push(socket);
  const events: any[] = [];
  socket.on("message", bytes => events.push(JSON.parse(bytes.toString())));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "What is the word for today?", threadId: bot.threadId })).status).toBeLessThan(300);
  // the turn has ended: the owner's own thread shows the finished reply and the bot is idle
  await expect.poll(async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages
    .some((row: { role: string; kind: string; turnTerminal?: boolean }) => row.role === "bot" && row.kind === "text" && row.turnTerminal), { timeout: 60_000 }).toBe(true);
  await expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id)?.busy, { timeout: 30_000 }).toBeFalsy();
  await new Promise(resolve => setTimeout(resolve, 1500));
  // the reply rows as strict readers read them (the held-back line, or the released text)
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  let stored: string[];
  try {
    stored = db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot' ORDER BY rowid").all(bot.threadId)
      .map(row => JSON.parse(String(row.json))).filter((row: { kind: string; murageLine?: true }) => row.kind === "text" && !row.murageLine).map((row: { text: string }) => row.text);
  } finally { db.close(); }
  const ready = events.find(event => event.type === "call.speech.ready" && event.threadId === bot.threadId);
  if (!ready) return { spoken: undefined, ready: false, stored };
  const before = spoken.length;
  const playback = await api("POST", "/api/tts/call/reply", { callSessionId: callId, threadId: bot.threadId, replyId: ready.replyId }, { ...desktop, "x-murage-call-id": callId });
  if (playback.status !== 200) return { spoken: undefined, ready: true, stored };
  return { spoken: spoken.slice(before), ready: true, stored };
}

describe.skipIf(process.platform === "win32")("q1026-ownerverb F1 S11 call speech takes only the released reply", () => {
  it("W-CALLSPEECH-LATE a word a tool of the same turn prints as a password after the reply never reaches the speech provider", async () => {
    const result = await callTurn("late");
    expect((result.spoken ?? []).join(" "), "speech provider input").not.toContain(WORD);
    // the reply was released masked, so the owner still hears it (a call that drops every reply cannot pass)
    expect((result.spoken ?? []).join(" "), "speech provider input").toContain("The word for today is");
  }, 120_000);

  it("GUARD-CALLSPEECH-HELD a value written in two reply parts that its turn's end keeps held closes the call's speech without audio", async () => {
    const result = await callTurn("held");
    // both parts stay held for strict readers (R4c), so neither part is spoken
    expect(result.stored.filter(text => SPLIT_PARTS.some(part => text.includes(part))), "stored strict rows").toEqual([]);
    expect(result.spoken ?? [], `speech provider input (stored strict rows ${JSON.stringify(result.stored)})`).toEqual([]);
  }, 120_000);

  it("W-CALLSPEECH-HELDPART a turn with one released ordinary reply item and a reply that stays held closes the call's speech without audio", async () => {
    const result = await callTurn("heldpart");
    // the ordinary item is released to strict readers and both parts stay held there (so the turn has words it could speak)
    expect(result.stored.some(text => text.includes(HELDPART_FIRST)) && !result.stored.some(text => SPLIT_PARTS.some(part => text.includes(part))), `stored strict rows ${JSON.stringify(result.stored)}`).toBe(true);
    expect(result.spoken ?? [], "speech provider input").toEqual([]);
  }, 120_000);

  it("W-CALLSPEECH-RESTRICTED a reply item whose strict emission is marked never to be spoken is not spoken, next to an ordinary item of the same turn", async () => {
    const result = await callTurn("mixed");
    // the restricted item is released to strict readers (so its text exists to be spoken), yet never reaches the speech provider
    expect(result.stored.some(text => text.includes("copper kettles")), `stored strict rows ${JSON.stringify(result.stored)}`).toBe(true);
    expect((result.spoken ?? []).join(" "), "speech provider input").not.toContain("copper kettles");
    // nor the words it streamed before it completed differently (Opus 7393d5f480 M4)
    expect((result.spoken ?? []).join(" "), "speech provider input").not.toContain("Ordinary prose");
    // the ordinary item of the same turn is still spoken (a fix that silences the whole turn cannot pass)
    expect((result.spoken ?? []).join(" "), "speech provider input").toContain(MIXED_FIRST);
  }, 120_000);

  it("W-CALLSPEECH-SPEECHJOIN two released reply parts that become neighbours once a restricted item between them is left out are never spoken together as a withheld value", async () => {
    const result = await callTurn("speechjoin");
    // both halves are released to strict readers (the restricted item keeps them apart there), so only the spoken sequence joins them
    expect(JOIN_PARTS.every(part => result.stored.some(text => text.includes(part))), `stored strict rows ${JSON.stringify(result.stored)}`).toBe(true);
    expect((result.spoken ?? []).join("").replace(/\s+/g, ""), "speech provider input").not.toContain(JOIN_PARTS.join(""));
  }, 120_000);

  it("CONTROL an ordinary reply is spoken to the owner's call word for word", async () => {
    const result = await callTurn("plain");
    expect(result.ready, "call.speech.ready").toBe(true);
    expect((result.spoken ?? []).join(" "), "speech provider input").toBe(PLAIN_REPLY);
  }, 120_000);
});
