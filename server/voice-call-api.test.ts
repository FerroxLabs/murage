import { createProxyHandler, createDeviceStreamUpgrade } from "../companion/src/proxy.ts";
import { cookieName, createBrowserHandler, createBrowserStreamUpgrade } from "../companion/src/browser.ts";
import WebSocket from "ws";
// The 0.1.59 call routes on the REAL harness (index.ts wiring, the store, the
// desktop gate), with the fast model and Flux audio pointed at a local stub so
// nothing leaves the machine. Unit tests cover the modules with injected
// dependencies; this proves the server hands them the right ones.
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

let fixture: VerificationServer;
let stub: Server;
let stubUrl = "";
let desktop: Record<string, string>;
const seen: Array<{ path: string; body: any }> = [];
/** Flux's GET /v1/audio/voices for the stub key, as flux-router master
 *  answers it: filtered to the key, each row tagged with its entitlement. */
const ELEVEN = ["Aria", "Roger", "Sarah", "Laura", "Charlie", "George", "Callum", "River", "Liam", "Alice", "Matilda", "Will", "Jessica", "Eric", "Chris", "Brian", "Daniel", "Lily", "Adam", "Bill"];
const voiceList = (eleven: string[], entitlement = "open") => ({
  object: "list",
  data: [{ id: "marin", model: "flux-voice-speak" }, ...eleven.map((id) => ({ id, model: "flux-voice-speak-eleven" }))].map((row) => ({ ...row, name: row.id, entitlement })),
});
let fluxVoiceList: unknown = voiceList(ELEVEN);
const callSockets: WebSocket[] = [];
const callHeaders = new Map<string, Record<string, string>>();
let speechRefusal: number | undefined;
const speechCanary = "fixture private speech metadata";
let hostRefusal: { status: number; body: string } | null = null;

beforeAll(async () => {
  // Stands in for Flux: records every request, answers chat with two SSE
  // sentences, and answers Flux's voice list from `fluxVoiceList`.
  stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body: any = null;
      try {
        body = JSON.parse(raw);
      } catch {}
      seen.push({ path: req.url ?? "", body });
      if (req.url?.endsWith("/chat/completions") && body?.stream) {
        if (hostRefusal) { res.writeHead(hostRefusal.status, { "content-type": "application/json" }); res.end(hostRefusal.body); return; }
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (body.messages.at(-1)?.content === "Check the notebook") {
          const tool_calls = [{ index: 0, function: { name: "hand_down", arguments: JSON.stringify({ request: "Blue notebook" }) } }];
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n\n`);
        }
        for (const content of ["Your board is ready. ", "Two approvals are waiting."]) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      if (req.method === "GET" && req.url?.endsWith("/audio/voices")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(fluxVoiceList));
        return;
      }
      if (req.url?.endsWith("/audio/speech")) {
        if (speechRefusal) {
          res.writeHead(speechRefusal, { "content-type": "application/json", "retry-after": "0.001" });
          res.end(JSON.stringify({ error: { message: speechCanary } }));
          return;
        }
        res.writeHead(200, { "content-type": "audio/mpeg" });
        res.end(Buffer.from([0xff, 0xf3, 0x44, 0xc4]));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const address = stub.address();
  if (!address || typeof address === "string") throw new Error("no stub port");
  stubUrl = `http://127.0.0.1:${address.port}/v1`;
  // The fixture passes almost no parent environment through; set the stub
  // endpoints inside the child before the server loads. The stub key must be
  // Flux-shaped (sk-flux-): any other value is never treated as a Flux key.
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: [
      `process.env.MURAGE_VOICE_ROUTE_BASE=${JSON.stringify(stubUrl)};`,
      `process.env.MURAGE_FLUX_AUDIO_API=${JSON.stringify(stubUrl)};`,
      `process.env.FLUX_API_KEY="sk-flux-stub-key";`,
      `const { DatabaseSync } = await import("node:sqlite"); const { existsSync } = await import("node:fs"); const { join } = await import("node:path");`,
      `const fs = await import("node:fs"), file = join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
       cfg.instances.caller = { ...cfg.instances.verification, environment: {
         FAKE_CLAUDE_REPLIES: JSON.stringify(Array(3).fill(["First task saved.", "Second task saved.", "Indigo waterfall.", "Golden garden."]).flat()),
         FAKE_CLAUDE_REPLY_STATE: join(process.env.MURAGE_DATA_DIR, "call-replies")
       } };
       // ASTRA e63c14abdf: a turn whose first item holds a short code, then waits while the test forgets the code's source line
       cfg.instances.forgetful = { ...cfg.instances.verification, environment: {
         FAKE_CLAUDE_SCRIPT: JSON.stringify([[["text", "Earlier fixture reply."]], [["text", "Noted."]], [["text", "Your code is Q7ZX4K."], ["gate", join(process.env.MURAGE_DATA_DIR, "forget-speech-gate")], ["text", "The fixture reply is ready."]], [["text", "Golden meadow."]]]),
         FAKE_CLAUDE_SCRIPT_STATE: join(process.env.MURAGE_DATA_DIR, "forget-speech-turn")
       } };
       fs.writeFileSync(file, JSON.stringify(cfg));`,
      `const prepare = DatabaseSync.prototype.prepare; DatabaseSync.prototype.prepare = function(sql) { const stmt = prepare.call(this, sql); if (sql.startsWith("INSERT INTO speech_threads(thread_id,revision) VALUES(?,1)")) { const run = stmt.run.bind(stmt); stmt.run = (...args) => { if (existsSync(join(process.env.MURAGE_DATA_DIR, "d24-write-fault"))) throw new Error("fixture durable write failure"); return run(...args); }; } return stmt; };`,
      `const { SseWriter } = await import(${JSON.stringify(new URL("./sse-buffer.ts", import.meta.url).href)}); const send = SseWriter.prototype.send; SseWriter.prototype.send = function(frame) { if (frame.includes('"speech.sessionClosed"') && existsSync(join(process.env.MURAGE_DATA_DIR, "d24-drop-control"))) return false; return send.call(this, frame); };`,

    ].join("\n"),
  });
  const proof = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret, "content-type": "application/json" };
}, 30_000);

afterAll(async () => {
  for (const socket of callSockets) socket.terminate();
  await fixture?.close();
  await new Promise<void>((resolve) => stub?.close(() => resolve()));
});

async function api<T = any>(method: string, path: string, body?: unknown, headers = desktop, url = fixture.info.url): Promise<{ status: number; body: T; text: string }> {
  const res = await fetch(url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed, text };
}

async function openCall(bot: { id: string; threadId: string }, caller = desktop, url = fixture.info.url) {
  const device = "desktop:fixture";
  const opened = await api("POST", "/api/calls/sessions", { botId: bot.id, threadId: bot.threadId, device }, caller, url);
  expect(opened.status).toBe(200);
  const callId = opened.body.callId;
  const ticket = await api("POST", `/api/calls/sessions/${callId}/ticket`, { device }, caller, url);
  expect(ticket.status).toBe(200);
  const socket = new WebSocket(url.replace("http:", "ws:") + `/api/calls/sessions/${callId}/live?ticket=${ticket.body.ticket}`, { headers: caller });
  callSockets.push(socket);
  const events: any[] = [];
  socket.on("message", bytes => events.push(JSON.parse(bytes.toString())));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const headers = { ...caller, "x-murage-call-id": callId };
  callHeaders.set(bot.id, headers);
  return { events, headers };
}

async function settledBot(): Promise<{ id: string; threadId: string }> {
  const { body } = await api("POST", "/api/bots", { name: "Sable", modelSelection: { instanceId: "verification", model: "fake" } });
  const bot = body.bot;
  await openCall(bot);
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "Pull today's board together.", threadId: bot.threadId });
  for (let i = 0; i < 100; i += 1) {
    const { body: thread } = await api("GET", `/api/threads/${bot.threadId}/messages`);
    if (thread.messages?.some((m: any) => m.role === "bot" && m.text === "hello from fake claude" && m.turnTerminal)) return bot;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("the fake engine never answered");
}

it("the voice host speaks from the bot's real thread, desktop only, and never writes to it", async () => {
  const bot = await settledBot();
  const call = { headers: callHeaders.get(bot.id)! };
  const before = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.length;

  const warm = await api("POST", `/api/bots/${bot.id}/voice-host`, { warm: true });
  expect(warm.status).toBe(202);

  const turn = await api("POST", `/api/bots/${bot.id}/voice-host`, { text: "What's on the board?", threadId: bot.threadId }, call.headers);
  expect(turn.status).toBe(200);
  const events = turn.text
    .split("\n\n")
    .filter((frame) => frame.startsWith("data:"))
    .map((frame) => JSON.parse(frame.slice(5)));
  expect(events).toEqual([
    { type: "sentence", text: "Your board is ready." },
    { type: "sentence", text: "Two approvals are waiting." },
    { type: "done" },
    { type: "audio", callSessionId: expect.any(String), threadId: bot.threadId, replyId: expect.any(String) },
  ]);
  const modelCall = seen.filter((s) => s.path.endsWith("/chat/completions") && s.body?.stream).at(-1)!;
  const system = modelCall.body.messages[0].content as string;
  expect(system).toContain("You are Sable");
  expect(system).toContain("Owner: Pull today's board together.");
  expect(system).toContain("You: hello from fake claude");
  expect(modelCall.body.messages.at(-1)).toEqual({ role: "user", content: "What's on the board?" });

  // read only: the host's turn added nothing to the transcript
  expect((await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.length).toBe(before);

  // not from a phone or any non-desktop surface: the snapshot includes the inbox
  const calls = seen.length;
  const remote = await api("POST", `/api/bots/${bot.id}/voice-host`, { text: "hi" }, { "content-type": "application/json" });
  expect(remote.status).toBeGreaterThanOrEqual(400);
  expect(seen.length).toBe(calls);
}, 60_000);

it("a call leaves one note in the thread, and an empty call leaves nothing", async () => {
  const bot = await settledBot();
  const count = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.length;
  const before = await count();
  const empty = await api("POST", `/api/bots/${bot.id}/call-note`, { threadId: bot.threadId, durationMs: 30_000, log: [] });
  expect(empty.body).toEqual({ ok: true, written: false });
  expect(await count()).toBe(before);

  const note = await api("POST", `/api/bots/${bot.id}/call-note`, {
    threadId: bot.threadId,
    durationMs: 3 * 60_000,
    log: [{ said: "What's on the board?", outcome: "answered", detail: "Your board is ready." }],
  });
  expect(note.body).toEqual({ ok: true, written: true });
  const messages = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
  // the owner's words as an owner row, then Murage's status line (LINEAGE-DESIGN-S6 rule 21); the call's answers are in neither
  expect(messages.length).toBe(before + 2);
  expect(messages.at(-2)).toMatchObject({ role: "user", kind: "text", text: "What's on the board?", actorKind: "owner" });
  expect(messages.at(-1).murage?.status).toEqual({ key: "call_ended", data: { minutes: 3 } });
  expect(messages.at(-1).text ?? messages.at(-1).tool?.name).toBe("The voice call ended after 3 min.");
  expect(JSON.stringify(messages.slice(-2))).not.toContain("Your board is ready");

  const remote = await api("POST", `/api/bots/${bot.id}/call-note`, { log: [{ said: "x", outcome: "answered" }] }, { "content-type": "application/json" });
  expect(remote.status).toBeGreaterThanOrEqual(400);
  expect(await count()).toBe(before + 2);
}, 60_000);

it("with Flux as the voice engine the 41 Flux voices (OpenAI and Grok) are listed, plus ElevenLabs' when Flux's voice list offers them", async () => {
  const put = await api("PUT", "/api/config", { tts: { provider: "flux" } });
  expect(put.status).toBe(200);
  const requests = seen.length;
  const voices = await api("GET", "/api/tts/voices");
  expect(voices.body.voices).toHaveLength(61);
  expect(voices.body.fluxEleven).toBe("on");
  // Grok voices lead the list, since they are what a bot starts with
  expect(voices.body.voices.slice(0, 28).every((v: { provider: string }) => v.provider === "grok")).toBe(true);
  expect(voices.body.voices.slice(41).every((v: { provider: string }) => v.provider === "elevenlabs")).toBe(true);
  expect(voices.body.voices.find((v: { id: string }) => v.id === "marin")).toMatchObject({ label: "Nora", gender: "female", provider: "openai" });
  expect(voices.body.voices.find((v: { id: string }) => v.id === "ara")).toMatchObject({ gender: "female", provider: "grok" });
  // the one request is Flux's free voice list; nothing is spoken to find out
  expect(seen.slice(requests).map((s) => s.path)).toEqual(["/v1/audio/voices"]);
  // kept: opening the list again does not ask Flux again
  await api("GET", "/api/tts/voices");
  expect(seen.length).toBe(requests + 1);
});

it("GET /api/tts/voices says why ElevenLabs' voices are missing (fluxEleven), and Check again reads Flux's list now", async () => {
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  try {
    fluxVoiceList = voiceList(ELEVEN, "premium_locked");
    // kept from the read before: unchanged until the owner checks again
    expect((await api("GET", "/api/tts/voices")).body.fluxEleven).toBe("on");
    const locked = await api("GET", "/api/tts/voices?recheck=1");
    expect(locked.body.fluxEleven).toBe("locked");
    expect(locked.body.voices).toHaveLength(41);

    fluxVoiceList = voiceList([]);
    const notOnKey = await api("GET", "/api/tts/voices?recheck=1");
    expect(notOnKey.body.fluxEleven).toBe("notOnKey");
    expect(notOnKey.body.voices.some((v: { provider: string }) => v.provider === "elevenlabs")).toBe(false);

    fluxVoiceList = voiceList(["Aria"]);
    const fixed = await api("GET", "/api/tts/voices?recheck=1");
    expect(fixed.body.fluxEleven).toBe("on");
    expect(fixed.body.voices.filter((v: { provider: string }) => v.provider === "elevenlabs").map((v: { id: string }) => v.id)).toEqual(["Aria"]);

    // another service's list carries no fluxEleven field
    const xai = await api("GET", "/api/tts/voices?provider=xai");
    expect(xai.body).not.toHaveProperty("fluxEleven");
  } finally {
    fluxVoiceList = voiceList(ELEVEN);
    await api("GET", "/api/tts/voices?recheck=1");
  }
});

it("each agent speaks with its own voice service, chosen on the agent", async () => {
  const { body } = await api("POST", "/api/bots", { name: "Rex", modelSelection: { instanceId: "verification", model: "fake" } });
  const bot = body.bot;
  const patched = await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "xai", voice: "rex" });
  expect(patched.status).toBe(200);
  // this workspace has no xAI key of its own but has Flux: xAI's voice
  // "rex" is spoken through Flux's xAI alias, not swapped for an OpenAI voice
  const before = seen.length;
  const spoke = await api("POST", "/api/tts/speak", { text: "Morning.", voiceId: "rex", botId: bot.id });
  expect(spoke.status).toBe(200);
  expect(seen.slice(before)).toEqual([{ path: "/v1/audio/speech", body: { model: "flux-voice-speak-grok", input: "Morning.", voice: "rex", response_format: "mp3" } }]);
  const voices = await api("GET", `/api/tts/voices?provider=xai`);
  expect(voices.body.voices).toHaveLength(28);
  const config = await api("GET", "/api/config");
  expect(config.body.tts.available).toMatchObject({ xai: true });
});


it.each([500, 501, 429])("speaking HTTP %i keeps provider metadata private", async (status) => {
  const configured = await api("PUT", "/api/config", { tts: { provider: "flux" } });
  expect(configured.status).toBe(200);
  const before = seen.length;
  speechRefusal = status;
  try {
    const result = await api("POST", "/api/tts/speak", { text: "Fixture utterance.", voiceId: "marin", call: true });
    expect(result.status).toBe(status === 429 ? 429 : 502);
    expect(seen.slice(before).filter(item => item.path.endsWith("/audio/speech"))).toHaveLength(status === 501 ? 1 : 2);
    expect(result.body).toEqual({ error: status === 429
      ? "Flux is rate-limiting this account. Wait a moment and try again."
      : `Speaking failed (${status})` });
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(speechCanary);
  } finally {
    speechRefusal = undefined;
  }
});

it("D24 phone code omission moves to the real prepare/speak provider boundary", async () => {
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  const prepared = await api("POST", "/api/tts/prepare", { text: "Hello.\n```\ncode\n```", voiceId: "marin" });
  expect(prepared.status).toBe(200);
  const before = seen.length;
  for (const text of prepared.body.utterances) {
    expect((await api("POST", "/api/tts/speak", { text, voiceId: "marin" })).status).toBe(200);
  }
  const payloads = seen.slice(before).filter((s) => s.path.endsWith("/audio/speech")).map((s) => s.body.input);
  expect(payloads.length).toBeGreaterThan(0);
  expect(payloads.join(" ")).toContain("Hello.");
  expect(payloads.join(" ").toLowerCase()).toContain("code omitted");
  expect(payloads.join(" ")).not.toContain("```");
});

it("a spoken sentence says when its words were replaced", async () => {
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  const reworded = async (text: string) => {
    const speech = await fetch(`${fixture.info.url}/api/tts/speak`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, voiceId: "marin" }) });
    expect(speech.status).toBe(200);
    await speech.arrayBuffer();
    return speech.headers.get("x-murage-reworded");
  };
  expect(await reworded("Create routine “<Daily>”?")).toBe("1");
  expect(await reworded("Create routine “Daily”, on Sept 14?")).toBeNull();
});

it.each([
  "```\npassword:\n```\nhunter2",
  "    password:\n\nhunter2",
  "<tool_output>password:</tool_output>\nhunter2",
  "| ![password](x): |\n| --- |\nhunter2",
  "```\n![password](x):\n```\nhunter2",
  "    ![password](x):\nhunter2",
  "| <img alt=\"password\">: |\n| --- |\nhunter2",
  "```\n<img alt=\"password\">:\n```\nhunter2",
  "    <img alt=\"password\">:\nhunter2",
  "![password](x): hunter2",
  "[password](https://example.test): hunter2",
  '<img alt="password">: hunter2',
])("D24 complete source reaches prepare before omission: %s", async (text) => {
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  const prepared = await api("POST", "/api/tts/prepare", { text, voiceId: "marin" });
  expect(prepared.status).toBe(200);
  expect(JSON.stringify(prepared.body.utterances)).not.toContain("hunter2");
  const before = seen.length;
  for (const utterance of prepared.body.utterances) {
    expect((await api("POST", "/api/tts/speak", { text: utterance, voiceId: "marin" })).status).toBe(200);
  }
  const payloads = seen.slice(before).filter((s) => s.path.endsWith("/audio/speech"));
  expect(payloads.length).toBeGreaterThan(0);
  expect(JSON.stringify(payloads)).not.toContain("hunter2");
});


it.each(["direct", "room"])("H-A3-1 %s phone action preserves raw source through Speaker and real routes", async (conversation) => {
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  const phone = { "content-type": "application/json", "x-murage-companion": "1", "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN! };
  const realFetch = globalThis.fetch;
  const prepared: string[] = [];
  // Load the browser helper through Vite, without adding DOM sources to the server tsc project.
  const { toggleReadAloud } = await import("../src/lib/" + "read-aloud.ts");
  const { Speaker } = await import("../src/lib/tts/" + "index.ts");
  const sp = new Speaker();
  sp.useOutput({ streams: false, play: async () => "ended", pause() {}, resume() {}, teardown() {} });
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (typeof input === "string" && (input.startsWith("/api/tts/") || input === "/api/config")) {
      if (input.endsWith("/prepare")) prepared.push(JSON.parse(String(init?.body)).text);
      return realFetch(fixture.info.url + input, { ...init, headers: phone });
    }
    return realFetch(input, init);
  });
  try {
    const phoneSurface = await import("../src/lib/" + "surface.ts");
    await phoneSurface.surface();
    expect(phoneSurface.knownComputer()).toBe(false);
    for (const text of ["Hello.\n```\ncode\n```", "```\npassword:\n```\nhunter2", "    password:\n\nhunter2", "<tool_output>password:</tool_output>\nhunter2"]) {
      const before = seen.length;
      toggleReadAloud(sp, { text, messageId: conversation + "-message", voiceId: "marin" });
      await vi.waitFor(() => expect(sp.state.status).toBe("idle"));
      expect(sp.state.error).toBeUndefined();
      expect(prepared.at(-1)).toBe(text);
      const payloads = seen.slice(before).filter((s) => s.path.endsWith("/audio/speech"));
      expect(payloads.length).toBeGreaterThan(0);
      expect(JSON.stringify(payloads)).not.toContain("hunter2");
      if (text.startsWith("Hello.")) expect(payloads.map((s) => s.body.input).join(" ")).toContain("code omitted");
    }
  } finally { sp.stop(); vi.restoreAllMocks(); }
});


it("L-FR33-1 real brief and ordinary routes log refusal metadata without response bodies", async () => {
  const { body } = await api("POST", "/api/bots", { name: "Refusal fixture", modelSelection: { instanceId: "verification", model: "fake" } });
  const call = await openCall(body.bot);
  try {
    for (const brief of [false, true]) for (const refusal of ["password: hst0001", JSON.stringify({ error: { message: "password: hst0001" } })]) {
      hostRefusal = { status: 400, body: refusal };
      let replyId: string | undefined;
      if (brief) {
        call.events.length = 0;
        await api("POST", `/api/bots/${body.bot.id}/messages`, { text: "A benign answer.", threadId: body.bot.threadId });
        await vi.waitFor(() => expect(call.events.some(event => event.type === "call.speech.ready")).toBe(true), { timeout: 10000 });
        replyId = call.events.find(event => event.type === "call.speech.ready").replyId;
      }
      const result = await api("POST", `/api/bots/${body.bot.id}/voice-host`, { text: "A benign answer.", brief, replyId }, call.headers);
      expect(result.status).toBe(200);
      expect(result.text).toContain('"type":"error"');
      expect(result.text).not.toMatch(/hst0001|password:/);
    }
    const log = readFileSync(fixture.info.logPath, "utf8");
    expect(log).toContain("refusal provider=flux status=400");
    expect(log).not.toMatch(/hst0001|password:/);
  } finally { hostRefusal = null; }
});


it("P-call-admission actual paired direct host audio, hidden revocation and phone room refusal", async () => {
  const phone = { "content-type": "application/json", "x-murage-companion": "1", "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN!, "x-murage-stream-principal": "companion:fixture:session" };
  const bot = (await api("POST", "/api/bots", { name: "Phone call fixture", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  const call = await openCall(bot, phone);
  const result = await api("POST", `/api/bots/${bot.id}/voice-host`, { text: "hello", threadId: bot.threadId }, call.headers);
  expect(result.status).toBe(200);
  const audio = result.text.split("\n\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))).find(event => event.type === "audio");
  expect(audio).toBeDefined();
  const { type: _type, ...identity } = audio;
  const other = { ...phone, "x-murage-stream-principal": "companion:other:session" };
  expect((await api("POST", "/api/tts/call/reply", identity, other)).status).toBe(404);
  const before = seen.filter(row => row.path.endsWith("/audio/speech")).length;
  const playback = await api("POST", "/api/tts/call/reply", identity, phone);
  expect(playback.status).toBe(200); expect(playback.text).toContain('"type":"complete"');
  expect(seen.filter(row => row.path.endsWith("/audio/speech")).length).toBeGreaterThan(before);
  const room = (await api("POST", "/api/groups", { name: "Phone room refusal", memberIds: [bot.id] })).body.group;
  expect((await api("POST", "/api/calls/sessions", { botId: room.id, threadId: room.threadId, device: "phone:fixture" }, phone)).status).toBe(404);
  expect((await api("POST", "/api/calls/sessions", { botId: bot.id, threadId: room.threadId, device: "phone:fixture" }, phone)).status).toBe(404);
  const pending = await api("POST", `/api/bots/${bot.id}/voice-host`, { text: "hello", threadId: bot.threadId }, call.headers);
  expect(pending.status).toBe(200);
  const next = pending.text.split("\n\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))).find(event => event.type === "audio");
  await api("PATCH", `/api/bots/${bot.id}`, { hidden: true });
  expect((await api("POST", "/api/tts/call/reply", { callSessionId: next.callSessionId, replyId: next.replyId, threadId: next.threadId }, phone)).status).toBe(404);
});

it("S-settle real engine dispatch records settlement, and idle owner Stop retires its automatic playback", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { join } = await import("node:path");
  const bot = await settledBot();
  await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  let events: SseRecorder | undefined;
  try {
    let settlement: Record<string, unknown> | undefined;
    await vi.waitFor(() => {
      settlement = db.prepare("SELECT s.*,g.state,g.prompt_id,g.provider_turn_id FROM speech_settlements s JOIN speech_generations g USING(generation_id) WHERE s.thread_id=?").get(bot.threadId);
      expect(settlement).toBeDefined();
    });
    expect(settlement).toMatchObject({ state: "completed", outcome: "completed" });
    expect(settlement!.prompt_id).toBeTruthy(); expect(settlement!.provider_turn_id).toBeTruthy();
    const messages = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
    expect(messages.find((message: any) => message.id === settlement!.message_id)).toMatchObject({ turnTerminal: true, speechGenerationId: settlement!.generation_id });
    events = await openSse(`${fixture.info.url}/api/events`, desktop);
    const hello = await events.until(event => event.kind === "hello");
    const session = await api("POST", "/api/tts/reply/session", { threadId: bot.threadId, connectionId: hello.connectionId });
    expect(session.status).toBe(200);
    const stopped = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    expect(stopped.status).toBe(200);
    // D24 r5.1 T2 retires automatic playback by bumping the revision while keeping settled history.
    const automatic = await api("POST", "/api/tts/reply", { sessionId: session.body.sessionId, threadId: bot.threadId,
      commandSequence: 1, messageId: settlement!.message_id, settlementId: settlement!.settlement_id });
    expect(automatic.status).toBe(204);
    expect(db.prepare("SELECT state FROM speech_generations WHERE generation_id=?").get(String(settlement!.generation_id))?.state).toBe("completed");
    expect(Number(db.prepare("SELECT revision FROM speech_threads WHERE thread_id=?").get(bot.threadId)?.revision)).toBeGreaterThan(Number(settlement!.revision));
  } finally { events?.close(); db.close(); }
});

it("D24 real desktop routes bind to live SSE, speak historical stored replies once, and close on stream loss", async () => {
  const bot = await settledBot();
  await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  let message: any;
  await vi.waitFor(async () => {
    message = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.find((m: any) => m.role === "bot" && m.turnTerminal && m.kind === "text");
    expect(message).toBeDefined();
  });
  const disconnect = new AbortController();
  const stream = await fetch(fixture.info.url + "/api/events", { headers: desktop, signal: disconnect.signal });
  const reader = stream.body!.getReader(); let raw = "";
  while (!raw.includes("\n\n")) { const chunk = await reader.read(); raw += new TextDecoder().decode(chunk.value); }
  const hello = JSON.parse(raw.split("\n\n")[0].slice(6)); expect(hello.connectionId).toEqual(expect.any(String));
  const session = await api("POST", "/api/tts/reply/session", { threadId: bot.threadId, connectionId: hello.connectionId }); expect(session.status).toBe(200);
  const target = { sessionId: session.body.sessionId, threadId: bot.threadId, messageId: message.id };
  const metadata = await api("POST", "/api/tts/reply/target", target); expect(metadata.status).toBe(200); expect(metadata.body.available).toBe(true);
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  const count = seen.filter(row => row.path.endsWith("/audio/speech")).length;
  const response = await fetch(fixture.info.url + "/api/tts/reply", { method: "POST", headers: desktop, body: JSON.stringify({ ...target, action: "speak", commandSequence: 1 }) });
  expect(response.status).toBe(200);
  const { ReplyFrameReader } = await import("../shared/reply-speech.ts"); const frames: string[] = []; const parser = new ReplyFrameReader(frame => frames.push(frame.type)); parser.push(new Uint8Array(await response.arrayBuffer())); parser.finish();
  expect(frames).toEqual(["start", "audio", "complete"]); expect(seen.filter(row => row.path.endsWith("/audio/speech"))).toHaveLength(count + 1);
  expect((await api("POST", "/api/tts/reply", { ...target, action: "speak", commandSequence: 1 })).status).toBe(200);
  expect(seen.filter(row => row.path.endsWith("/audio/speech"))).toHaveLength(count + 1);
  disconnect.abort(); await reader.cancel().catch(() => {});
  await vi.waitFor(async () => expect((await api("POST", "/api/tts/reply/target", target)).status).toBe(409));
  expect((await api("POST", "/api/tts/reply/session", { threadId: bot.threadId, connectionId: hello.connectionId })).status).toBe(409);
  expect((await api("POST", "/api/tts/reply/target", target, { "content-type": "application/json" })).status).toBe(404);
});

it.each([true, false])("S-db-remote actual phone Stop revokes a downloaded desktop player, control enqueue=%s, and recovery needs a fresh session", async delivered => {
  const bot = await settledBot(); await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  let message: any;
  await vi.waitFor(async () => { message = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages.find((m: any) => m.role === "bot" && m.turnTerminal && m.kind === "text"); expect(message).toBeDefined(); });
  const { ReplyController } = await import("../src/lib/tts/" + "reply-controller.ts");
  const players: any[] = [], bodies: any[] = [], controls: any[] = []; let sessionRevision = 0;
  const controller = new ReplyController({ enabled: true, post: async (path: string, body: unknown, signal?: AbortSignal) => { bodies.push({ path, body }); const response = await fetch(fixture.info.url + path, { method: "POST", headers: desktop, body: JSON.stringify(body), signal }); if (path.endsWith("/session") && response.ok) sessionRevision = Number((await response.clone().json() as { revision: number }).revision); return response; }, player: (_blob: unknown, ended: () => void) => { const player = { ended, play: vi.fn(async () => {}), stop: vi.fn() }; players.push(player); return player; } });
  controller.configure({ desktop: true, hydrated: true, threadId: bot.threadId, visible: true, call: false });
  const disconnect = new AbortController();
  const response = await fetch(fixture.info.url + "/api/events", { headers: desktop, signal: disconnect.signal });
  const reader = response.body!.getReader(); let hello: any;
  const pumping = (async () => {
    let pending = "";
    for (;;) {
      const part = await reader.read(); if (part.done) { controller.disconnect(); return; }
      pending += new TextDecoder().decode(part.value);
      for (;;) { const at = pending.indexOf("\n\n"); if (at < 0) break; const raw = pending.slice(0, at); pending = pending.slice(at + 2); const line = raw.split("\n").find(line => line.startsWith("data:")); if (!line) continue; const event = JSON.parse(line.slice(5));
        if (event.kind === "hello") { hello = event; controller.hello(event.connectionId, event.bootId); }
        else if (event.kind === "caught-up") controller.caughtUp();
        else { controls.push(event); controller.receive(event); }
      }
    }
  })().catch(() => controller.disconnect());
  const fault = join(fixture.info.dataDir, "d24-write-fault"), drop = join(fixture.info.dataDir, "d24-drop-control");
  try {
    await vi.waitFor(() => expect(controller.snapshot.status).toBe("idle"));
    controller.manual({ threadId: bot.threadId, messageId: message.id }); await vi.waitFor(() => expect(players).toHaveLength(1));
    const target = bodies.find(row => row.path === "/api/tts/reply/target").body;
    // A synthetic live candidate stands for the room's next member. No synthesis may ever launch for it.
    controller.receive({ kind: "speech.ready", threadId: bot.threadId, messageId: "queued-member", settlementId: "queued-settlement", revision: sessionRevision, bootId: hello.bootId });
    expect(controller.queue).toHaveLength(1);
    const sent = bodies.filter(row => row.path === "/api/tts/reply").length;
    writeFileSync(fault, "fixture only"); if (!delivered) writeFileSync(drop, "fixture only");
    const phone = { "content-type": "application/json", "x-murage-companion": "1", "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN! };
    const stopped = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }, phone); expect(stopped.status).toBe(503);
    await vi.waitFor(() => expect(players[0].stop).toHaveBeenCalledOnce()); if (delivered) expect(controls).toContainEqual(expect.objectContaining({ kind: "speech.sessionClosed", sessionId: target.sessionId, reason: "durable_stop_failed" }));
    else expect(controls.some(event => event.kind === "speech.sessionClosed")).toBe(false);
    expect(controller.snapshot.status).toBe("disconnected"); players[0].ended(); expect(bodies.filter(row => row.path === "/api/tts/reply")).toHaveLength(sent);
    expect((await api("POST", "/api/tts/reply/target", target)).status).toBe(409);
    expect((await api("POST", "/api/tts/reply/session", { connectionId: hello.connectionId, threadId: bot.threadId })).status).toBe(409);
    await new Promise(resolve => setTimeout(resolve, 1100)); // exercise a failed coordinator recovery tick
    expect((await api("POST", "/api/tts/reply/session", { connectionId: hello.connectionId, threadId: bot.threadId })).status).toBe(409);
    unlinkSync(fault);
    if (!delivered) return; // actual stream termination above already executed the same player/queue teardown
    let recovered: any;
    await vi.waitFor(async () => { recovered = await api("POST", "/api/tts/reply/session", { connectionId: hello.connectionId, threadId: bot.threadId }); expect(recovered.status).toBe(200); }, { timeout: 4000 });
    expect(recovered.body.sessionId).not.toBe(target.sessionId); expect((await api("POST", "/api/tts/reply/target", target)).status).toBe(409); expect(controller.snapshot.status).toBe("disconnected"); expect(players).toHaveLength(1);
  } finally { try { unlinkSync(fault); } catch {} try { unlinkSync(drop); } catch {} disconnect.abort(); await reader.cancel().catch(() => {}); await pumping; controller.disconnect(); }
}, 15_000);

it("H3 failed durable phone Stop tears down call playback and refuses outstanding call speech", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Call Stop fixture", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  const call = await openCall(bot);
  const socket = callSockets.at(-1)!;
  const identity = async () => {
    const result = await api("POST", `/api/bots/${bot.id}/voice-host`, { text: "hello", threadId: bot.threadId }, call.headers);
    expect(result.status).toBe(200);
    const audio = result.text.split("\n\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))).find(event => event.type === "audio");
    expect(audio).toBeDefined();
    return { callSessionId: audio.callSessionId, replyId: audio.replyId, threadId: audio.threadId };
  };
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  const playing = await identity();
  const { Speaker } = await import("../src/lib/tts/" + "index.ts");
  const speaker = new Speaker();
  let finish!: (result: "ended" | "cut") => void;
  const teardown = vi.fn(() => finish?.("cut"));
  const play = vi.fn(() => new Promise<"ended" | "cut">(resolve => { finish = resolve; }));
  speaker.useOutput({ play, teardown, pause() {}, resume() {}, streams: false });
  socket.on("message", data => { if (JSON.parse(String(data)).type === "call.speech.invalidated") speaker.stop(); });
  socket.on("close", () => speaker.stop());
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => realFetch(input.startsWith("/") ? fixture.info.url + input : input, { ...init, headers: { ...desktop, ...init?.headers } }));
  const fault = join(fixture.info.dataDir, "d24-write-fault");
  try {
    const playback = speaker.playCallReply(playing);
    await vi.waitFor(() => expect(play).toHaveBeenCalledOnce()); teardown.mockClear();
    const pending = await identity();
    writeFileSync(fault, "fixture only");
    const phone = { "content-type": "application/json", "x-murage-companion": "1", "x-murage-companion-token": process.env.MURAGE_TEST_DOOR_TOKEN! };
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }, phone)).status).toBe(503);
    await vi.waitFor(() => expect(teardown).toHaveBeenCalled()); await playback;
    expect((await api("POST", "/api/tts/call/reply", pending)).status).toBeGreaterThanOrEqual(400);
  } finally { try { unlinkSync(fault); } catch { /* fixture cleanup */ } speaker.stop(); vi.unstubAllGlobals(); }
});

// ASTRA e63c14abdf (call-coordinator.ts item/settle): a call keeps the turn's completed reply items and seals them at the turn's end. A
// short code in an item completed before its source line is forgotten must not reach the voice model after the Forget. The next turn
// is still spoken (the call is not left silent).
it("FORGET-CALL-SPEECH a reply item held for the call before its source is forgotten never reaches the voice model", async () => {
  const code = "Q7ZX4K";
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  const bot = (await api("POST", "/api/bots", { name: "Forget call fixture", modelSelection: { instanceId: "forgetful", model: "fake" } })).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  const rows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
  const answered = (text: string) => vi.waitFor(async () => expect((await rows()).some(m => m.role === "bot" && String(m.text ?? "").includes(text) && m.turnTerminal)).toBe(true), { timeout: 30_000 });
  // the task is named from its first line, so the code comes second (the title is not this witness's path)
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "Fixture greeting", threadId: bot.threadId });
  await answered("Earlier fixture reply.");
  await api("POST", `/api/bots/${bot.id}/messages`, { text: code, threadId: bot.threadId });
  await answered("Noted.");
  const source = (await rows()).find(m => m.role === "user" && m.text === code);
  expect(source?.id).toBeTruthy();
  const call = await openCall(bot);
  const events = await openSse(`${fixture.info.url}/api/events`, desktop);
  let start: number;
  try {
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Read my code back", threadId: bot.threadId });
    // the first item, with the code, was completed for the call before the Forget
    await events.until(frame => frame.kind === "runtime" && frame.event.threadId === bot.threadId && frame.event.type === "item.completed" && String(frame.event.text).includes(code));
    start = seen.length;
    expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${source.id}` })).status).toBe(200);
  } finally { events.close(); }
  writeFileSync(join(fixture.info.dataDir, "forget-speech-gate"), "go");
  await answered("The fixture reply is ready.");
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "Anything else?", threadId: bot.threadId });
  await answered("Golden meadow.");
  await vi.waitFor(() => expect(call.events.some(event => event.type === "call.speech.ready" && event.threadId === bot.threadId)).toBe(true), { timeout: 10_000 });
  for (const { replyId } of call.events.filter(event => event.type === "call.speech.ready" && event.threadId === bot.threadId)) {
    const brief = await api("POST", `/api/bots/${bot.id}/voice-host`, { threadId: bot.threadId, brief: true, replyId }, call.headers);
    const audio = brief.text.split("\n\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))).find(event => event.type === "audio");
    if (audio) await api("POST", "/api/tts/call/reply", { callSessionId: audio.callSessionId, replyId: audio.replyId, threadId: bot.threadId }, call.headers);
  }
  const sent = JSON.stringify(seen.slice(start));
  expect({ code: sent.includes(code), next: sent.includes("Golden meadow") }).toEqual({ code: false, next: true });
}, 90_000);

// ASTRA r9 precheck (store.ts titleTaskFromFirstMessage, voice-host-route.ts task title): a task is named from its first line. After
// that line is forgotten, the name must not show it in the task list or pass it to the voice model.
// Rows: a short code alone, and a line of several (OPUS r9 310ab5253c: the name is the first line, so it is not the whole source text).
it.each([["W8KJ3V", "W8KJ3V"], ["My bank PIN is 4821\nplease keep it handy", "4821"]])("FORGET-TASK-TITLE a task named from a forgotten first line is not shown or spoken by that name: %j", async (line, code) => {
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  const bot = (await api("POST", "/api/bots", { name: "Forget title fixture", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  const rows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
  await api("POST", `/api/bots/${bot.id}/messages`, { text: line, threadId: bot.threadId });
  await vi.waitFor(async () => expect((await rows()).some(m => m.role === "bot" && m.turnTerminal)).toBe(true), { timeout: 30_000 });
  // the task names only: the owner's own line stays in the chat (a Forget is of memory, not of the transcript)
  const named = async () => { const { body } = await api("GET", "/api/bots"); return JSON.stringify((body.bots ?? body).find((b: any) => b.id === bot.id)?.tasks?.map((t: any) => t.title)); };
  expect(await named(), "the task was named from its first line").toContain(code);
  const source = (await rows()).find(m => m.role === "user" && m.text === line);
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${source.id}` })).status).toBe(200);
  const call = await openCall(bot);
  const start = seen.length;
  const host = await api("POST", `/api/bots/${bot.id}/voice-host`, { text: "What is going on?", threadId: bot.threadId }, call.headers);
  expect(host.status).toBe(200);
  const asked = seen.slice(start).filter(s => s.path.endsWith("/chat/completions"));
  expect(asked.length, "the voice model was asked").toBeGreaterThan(0);
  expect({ voice: JSON.stringify(asked).includes(code), list: (await named()).includes(code) }).toEqual({ voice: false, list: false });
}, 90_000);

// r10 open note (store.ts untitleTasksHolding, the room loop): a room's task is named from its first line too (index.ts
// titleGroupTaskFromFirstMessage). After that line is forgotten, the room's task list must not show it. A room takes no call, so the
// list is the only place the name goes.
it("FORGET-TASK-TITLE-ROOM a room task named from a forgotten first line is not shown by that name", async () => {
  const code = "J5MW2T";
  await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  const bot = (await api("POST", "/api/bots", { name: "Forget room title fixture", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  const room = (await api("POST", "/api/groups", { name: "Forget room title", memberIds: [bot.id] })).body.group;
  const rows = async () => (await api("GET", `/api/threads/${room.threadId}/messages`)).body.messages as any[];
  expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: code })).status).toBeLessThan(300);
  await vi.waitFor(async () => expect((await rows()).some(m => m.role === "bot" && m.turnTerminal)).toBe(true), { timeout: 30_000 });
  const named = async () => { const { body } = await api("GET", "/api/bots"); return JSON.stringify(body.groups.find((g: any) => g.id === room.id)?.tasks?.map((t: any) => t.title)); };
  expect(await named(), "the room task was named from its first line").toContain(code);
  const source = (await rows()).find(m => m.role === "user" && m.text === code);
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${room.threadId}:${source.id}` })).status).toBe(200);
  expect({ list: (await named()).includes(code) }).toEqual({ list: false });
}, 90_000);

// ASTRA r9 pass 3 (call-coordinator.ts scope.history): what the owner said on a call, and what they heard, goes to the voice model
// again on every later turn of that call. After the line holding those words is forgotten, the next turn must not send them.
it("FORGET-CALL-HISTORY words said on a call before their source is forgotten are not sent to the voice model again", async () => {
  const code = "R4TN8P";
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  const bot = (await api("POST", "/api/bots", { name: "Forget history fixture", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  const rows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
  const answered = (count: number) => vi.waitFor(async () => expect((await rows()).filter(m => m.role === "bot" && m.turnTerminal).length).toBeGreaterThanOrEqual(count), { timeout: 30_000 });
  // the task is named from its first line, so the code comes second (the title is FORGET-TASK-TITLE's path)
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "Fixture greeting", threadId: bot.threadId });
  await answered(1);
  await api("POST", `/api/bots/${bot.id}/messages`, { text: code, threadId: bot.threadId });
  await answered(2);
  const source = (await rows()).find(m => m.role === "user" && m.text === code);
  expect(source?.id).toBeTruthy();
  const call = await openCall(bot);
  const turn = async (text: string) => {
    const start = seen.length;
    const host = await api("POST", `/api/bots/${bot.id}/voice-host`, { text, threadId: bot.threadId }, call.headers);
    expect(host.status).toBe(200);
    const asked = seen.slice(start).filter(s => s.path.endsWith("/chat/completions"));
    expect(asked.length, "the voice model was asked").toBeGreaterThan(0);
    return JSON.stringify(asked);
  };
  await turn(`The locker code is ${code}`);
  // the call's history carries the owner's words to the next turn (this is the path under test)
  expect((await turn("What is going on?")).includes(code), "the call history holds the code before the Forget").toBe(true);
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${source.id}` })).status).toBe(200);
  expect({ voice: (await turn("Anything else?")).includes(code) }).toEqual({ voice: false });
}, 90_000);

// ASTRA 1e381cb411 (index.ts call-note record): when the call ends, the app posts what the owner said on it and the server stores it as
// a new owner row, which memory and later calls read. A line said before its source was forgotten on that call must not come back as
// a new row; a line without the forgotten words is still kept, so the note is not just dropped.
// Rows: a code said in a line, and a two-line source said as two lines (ASTRA 7693deb5f3: the note joins its lines).
it.each([
  ["N6PD3X", ["The locker code is N6PD3X"]],
  ["My locker note is in the drawer\nits code is K8TF4M", ["My locker note is in the drawer", "its code is K8TF4M"]],
])("FORGET-CALL-NOTE words said on a call before their source is forgotten are not stored again when the call ends: %j", async (source, lines) => {
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  const bot = (await api("POST", "/api/bots", { name: "Forget note fixture", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  const rows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
  const answered = (count: number) => vi.waitFor(async () => expect((await rows()).filter(m => m.role === "bot" && m.turnTerminal).length).toBeGreaterThanOrEqual(count), { timeout: 30_000 });
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "Fixture greeting", threadId: bot.threadId });
  await answered(1);
  await api("POST", `/api/bots/${bot.id}/messages`, { text: source, threadId: bot.threadId });
  await answered(2);
  const row = (await rows()).find(m => m.role === "user" && m.text === source);
  expect(row?.id).toBeTruthy();
  const call = await openCall(bot);
  const startedAt = Date.now();
  for (const said of lines) expect((await api("POST", `/api/bots/${bot.id}/voice-host`, { text: said, threadId: bot.threadId }, call.headers)).status).toBe(200);
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${row.id}` })).status).toBe(200);
  const before = new Set((await rows()).map(m => m.id));
  const note = await api("POST", `/api/bots/${bot.id}/call-note`, { threadId: bot.threadId, durationMs: Date.now() - startedAt + 1_000,
    log: [...lines.map(said => ({ said, outcome: "answered" })), { said: "Thanks, that is all", outcome: "answered" }] });
  expect(note.status).toBe(200);
  const added = (await rows()).filter(m => !before.has(m.id) && m.role === "user").map(m => String(m.text ?? ""));
  expect({ stored: added.some(text => text.includes(source)), kept: added.some(text => text.includes("Thanks, that is all")) }).toEqual({ stored: false, kept: true });
}, 90_000);

// FABLE 2b6bb4781c (index.ts call-note record): a hand-down's row is the host's wording of what the owner said (CallView sendFromCall
// sends event.request; the log entry keeps the owner's speech as said and the request as detail). When that row is forgotten during the
// call, the owner's differently worded line holding the same code must not come back as a new owner row when the call ends.
// Rows: the hand-down as logged, and (ASTRA 2e3d997164) one whose turn then failed: the app relogs it not_started with the failure
// reason as its detail (CallView.tsx:2235-2242), so the row's wording is no longer in the log.
it.each([["handed_down", true], ["not_started", false]] as const)("FORGET-CALL-NOTE-HANDDOWN a line handed down in the host's words is not stored again after its row is forgotten: %s", async (outcome, withRequest) => {
  const code = "R4VB9N";
  const request = `Set a reminder for tonight: the gate code is ${code}`;
  const said = `Remind me tonight that ${code} opens the gate`;
  await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  const bot = (await api("POST", "/api/bots", { name: "Forget hand-down fixture", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  const rows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
  const answered = (count: number) => vi.waitFor(async () => expect((await rows()).filter(m => m.role === "bot" && m.turnTerminal).length).toBeGreaterThanOrEqual(count), { timeout: 30_000 });
  const startedAt = Date.now();
  // the hand-down: the app sends the host's request as the owner's message
  await api("POST", `/api/bots/${bot.id}/messages`, { text: request, threadId: bot.threadId });
  await answered(1);
  const row = (await rows()).find(m => m.role === "user" && m.text === request);
  expect(row?.id).toBeTruthy();
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${row.id}` })).status).toBe(200);
  const before = new Set((await rows()).map(m => m.id));
  const note = await api("POST", `/api/bots/${bot.id}/call-note`, { threadId: bot.threadId, durationMs: Date.now() - startedAt + 1_000,
    log: [{ said, outcome, detail: withRequest ? request : "The model is not available right now" }, { said: "Thanks, that is all", outcome: "answered" }] });
  expect(note.status).toBe(200);
  const added = (await rows()).filter(m => !before.has(m.id) && m.role === "user").map(m => String(m.text ?? ""));
  expect({ stored: added.some(text => text.includes(code)), kept: added.some(text => text.includes("Thanks, that is all")) }).toEqual({ stored: false, kept: true });
}, 90_000);

// ASTRA 1e381cb411 (index.ts replay withdraw read runtime frames only): a task named from its first line went out in "bot" frames, and
// the replay buffer kept them. After that line is forgotten, a desktop that reconnects from before must not be sent the old name.
it("FORGET-TASK-TITLE-REPLAY a reconnecting desktop is not sent a task name from a forgotten first line", async () => {
  const code = "H2LC7W";
  await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  const bot = (await api("POST", "/api/bots", { name: "Forget replay title fixture", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  const rows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as any[];
  const stream = await openSse(`${fixture.info.url}/api/events`, desktop);
  let cursor: string;
  try { cursor = (stream.frames.find(frame => frame.kind === "hello") ?? await stream.until(frame => frame.kind === "hello")).cursor; } finally { stream.close(); }
  await api("POST", `/api/bots/${bot.id}/messages`, { text: code, threadId: bot.threadId });
  await vi.waitFor(async () => expect((await rows()).some(m => m.role === "bot" && m.turnTerminal)).toBe(true), { timeout: 30_000 });
  const titles = (frame: any) => frame.kind === "bot" && frame.bot?.id === bot.id ? (frame.bot.tasks ?? []).map((t: any) => String(t.title)) : [];
  const source = (await rows()).find(m => m.role === "user" && m.text === code);
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${source.id}` })).status).toBe(200);
  const replay = await openSse(`${fixture.info.url}/api/events?since=${encodeURIComponent(cursor)}`, desktop);
  try {
    const hello = replay.frames.find(frame => frame.kind === "hello") ?? await replay.until(frame => frame.kind === "hello");
    // resumed: the missed frames come from the replay buffer, up to the rename; not resumed: the app reloads the stored list
    if (hello.resumed) await replay.until(frame => titles(frame).includes("New task"));
    expect({ replay: replay.frames.some(frame => titles(frame).some((title: string) => title.includes(code))) }).toEqual({ replay: false });
  } finally { replay.close(); }
}, 90_000);

// A demo pairing is never the owner (companion/src/routes.ts ownerProofToken) and only the owner calls a bot: no call opens for it, on
// the same bot whose call the owner's own phone opens.
it("TS-CALL a phone paired with the demo code opens no call; the owner's own phone does", async () => {
  const phone = { harnessPort: Number(new URL(fixture.info.url).port), companionToken: process.env.MURAGE_TEST_DOOR_TOKEN!, redeem: () => ({ error: "unused" as const }), serverName: () => "Fixture",
    authenticate: (t?: string) => t === "own" || t === "demo" ? { id: t, cloudDesktopAccess: false, ...(t === "demo" ? { demo: true as const } : {}) } : null };
  const door = createServer(createProxyHandler(phone)).on("upgrade", createDeviceStreamUpgrade(phone));
  await new Promise<void>(resolve => door.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(door.address() as { port: number }).port}`, start = callSockets.length;
  try {
    const bot = (await api("POST", "/api/bots", { name: "Orchard", modelSelection: { instanceId: "caller", model: "fake" } })).body.bot;
    await api("PUT", "/api/config", { tts: { provider: "flux" } });
    await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
    const caller = (who: string) => ({ authorization: `Bearer ${who}`, "content-type": "application/json" });
    const refused = await api("POST", "/api/calls/sessions", { botId: bot.id, threadId: bot.threadId, device: "desktop:fixture" }, caller("demo"), url);
    expect([refused.status, refused.body.error]).toEqual([404, "no such route"]);
    expect(callSockets.length).toBe(start);
    await openCall(bot, caller("own"), url);
    expect(callSockets.length).toBeGreaterThan(start);
  } finally {
    for (const socket of callSockets.slice(start)) socket.terminate();
    door.closeAllConnections();
    door.close();
  }
}, 90_000);

it.each(["phone", "browser"] as const)("TS-CALL %s separates snapshots, hand-downs and live replies", async reader => {
  const harnessPort = Number(new URL(fixture.info.url).port);
  const companionToken = process.env.MURAGE_TEST_DOOR_TOKEN!;
  const phone = { harnessPort, companionToken, redeem: () => ({ error: "unused" as const }), serverName: () => "Fixture",
    authenticate: (t?: string) => t === reader ? { id: reader, cloudDesktopAccess: false } : null };
  const browser = { harnessPort, companionToken, identity: () => ({ scheme: "http" as const, hosts: new Set(["127.0.0.1"]) }),
    devices: {
      redeem: phone.redeem, openSession: () => null, closeSession: () => false, renewSession: () => null, signOutDevice: () => null,
      issuePushTokens: () => null, pushBinding: () => null, authenticatePush: () => null, approvalIdentity: () => null,
      resolveSession: (value: string | undefined) => value === reader ? {
        device: { id: reader, name: "Fixture", cloudDesktopAccess: false }, session: { expiresAt: Date.now() + 600_000 }, sessionId: "fixture",
      } : null, sessionDeadline: () => Date.now() + 600_000,
    } };
  const door = reader === "browser" ? createServer(createBrowserHandler(browser)).on("upgrade", createBrowserStreamUpgrade(browser))
    : createServer(createProxyHandler(phone)).on("upgrade", createDeviceStreamUpgrade(phone));
  await new Promise<void>(resolve => door.listen(0, "127.0.0.1", resolve));
  const address = door.address();
  if (!address || typeof address === "string") throw new Error("no call port");
  const url = `http://127.0.0.1:${address.port}`;
  const caller: Record<string, string> = reader === "browser" ? { cookie: `${cookieName("http")}=${reader}`, origin: url } : { authorization: `Bearer ${reader}` };
  caller["content-type"] = "application/json";
  const unsigned = { "content-type": "application/json", "x-murage-companion": "1", "x-murage-door-token": companionToken, "x-murage-companion-token": companionToken };
  const bot = (await api("POST", "/api/bots", { name: "Orchard", modelSelection: { instanceId: "caller", model: "fake" } })).body.bot;
  const path = `/api/bots/${bot.id}`;
  const send = async (threadId: string, text: string, own: boolean, reply: string) => {
    const sent = await api("POST", path + "/messages", { text, threadId }, own ? caller : unsigned, own ? url : fixture.info.url);
    expect(sent.status, sent.text).toBe(202);
    let id = "";
    await vi.waitFor(async () => {
      const rows = (await api("GET", `/api/threads/${threadId}/messages`)).body.messages;
      const at = rows.findIndex((m: any) => m.text === text);
      id = at < 0 ? "" : rows.slice(at + 1).find((m: any) => m.text === reply && m.turnTerminal)?.id;
      expect(id).toBeTruthy();
    }, { timeout: 20_000 });
    return id;
  };
  const start = callSockets.length;
  try {
    await send(bot.threadId, "Hidden valley", false, "First task saved.");
    const second = (await api("POST", path + "/tasks", {})).body.task;
    await send(second.threadId, "Quiet coast", true, "Second task saved.");
    const { threadId } = (await api("POST", path + "/tasks", {})).body.task;
    await api("PUT", "/api/config", { tts: { provider: "flux" } });
    await api("PATCH", path, { voiceProvider: "flux", voice: "marin" });
    const call = await openCall({ id: bot.id, threadId }, caller, url);
    const union = await openCall({ id: bot.id, threadId });
    const host = async (body: object, local = false) => {
      const before = seen.length;
      const result = await api("POST", path + "/voice-host", { threadId, ...body }, local ? union.headers : call.headers, local ? fixture.info.url : url);
      expect(result.status, result.text).toBe(200);
      const messages = seen.slice(before).find(s => s.path.endsWith("/chat/completions") && s.body?.stream)?.body.messages;
      expect(messages).toBeDefined();
      return { prompt: JSON.stringify(messages), events: result.text.split("\n\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))) };
    };
    const first = await host({ text: "Check the notebook" });
    const handed = first.events.find(event => event.type === "hand_down");
    expect(handed).toBeDefined();
    const handDowns = [{ ...handed, at: Date.now(), state: "accepted" }];
    const foreign = await send(threadId, handed.request, false, "Indigo waterfall.");
    const status = await host({ text: "Any news?", handDowns });
    const mine = await send(threadId, "Yellow folder", true, "Golden garden.");
    const ready = (events: any[]) => events.filter(event => event.type === "call.speech.ready");
    await vi.waitFor(() => expect(ready(union.events).map(e => e.messageId)).toEqual([foreign, mine]), { timeout: 10_000 });
    const local = await host({ text: "Read both" }, true);
    const last = await host({ text: "What is new?" });
    const replies = ready(call.events);
    const briefs = [];
    for (const { replyId, messageId } of replies) {
      const brief = await host({ brief: true, replyId });
      const { callSessionId, replyId: audioId } = brief.events.find(event => event.type === "audio");
      const playback = await api("POST", "/api/tts/call/reply", { callSessionId, replyId: audioId, threadId }, call.headers, url);
      expect(playback.text).toContain('"type":"complete"');
      briefs.push([messageId === mine ? "mine" : messageId === foreign ? "foreign" : "unknown", brief.prompt.includes("Indigo waterfall"), brief.prompt.includes("Golden garden")]);
    }
    expect({
      desktop: ["Hidden valley", "Quiet coast", handed.request, "Yellow folder", "Indigo waterfall", "Golden garden"].every(word => local.prompt.includes(word)),
      foreign: [status, last].some(snapshot => snapshot.prompt.includes("Indigo waterfall") || snapshot.prompt.includes("Owner: " + handed.request)),
      otherTasks: ["Hidden valley", "Quiet coast"].map(title => first.prompt.includes(title)),
      current: last.prompt.includes("Current task: " + handed.request),
      recent: last.prompt.includes("Owner: Yellow folder"),
      waiting: status.prompt.includes("has not started yet"),
      briefs,
    }).toEqual({ desktop: true, foreign: false, otherTasks: [false, true], current: false, recent: true, waiting: true, briefs: [["mine", false, true]] });
  } finally {
    for (const socket of callSockets.slice(start)) socket.terminate();
    door.closeAllConnections();
    door.close();
  }
}, 90_000);
