// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys)
// H221 on a booted server (MAIN-RULING :25571 on QUESTION :25539): a billable Flux speech request meets the owner's pause.
// Flux is a fake that records every request (globalThis.fetch in the server child); the owner's monthly limit is reached.
//   control  with the pause off, every row below does send its speech request (the rows reach the real transport)
//   outside a turn  POST /api/tts/speak: a voice preview, read aloud in each Flux voice list (OpenAI's, Grok's, ElevenLabs'),
//                   a bot on xAI's voices without an own xAI key; none sends, the clip takes the past-budget path (402 voice_budget_reached)
//                   and the desktop reply route (POST /api/tts/reply, tts/reply-provider.ts) reading a bot reply aloud
//   inside a turn   the voice note tool (POST /api/internal/voice-note) while the owner's turn runs: the pause is reached during the turn
//                   (a turn cannot start once it is); the note runs under the turn's own admission (entitled, :25571) and is spoken
//   lifted          the owner raises the limit: the server speaks every row again at once (a pause refusal leaves no server budget stop
//                   behind; the desktop's own 10-minute hold after any 402 voice_budget_reached is the existing past-budget path, D4)
//   stale piece     a long voice note outlives its turn while a later turn on the same thread is admitted: no piece speaks
//                   under the later turn's permission (Astra :25777)
//   call            a live call's reply audio (POST /api/tts/call/reply): no request while paused, the stream fails
//   retry           a clip whose first Flux attempt answers 5xx while the pause is reached: the one retry asks the gate again and
//                   does not leave (flux-speech.ts asks before every attempt, not only the first)
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import WebSocket from "ws";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";

const FAKE_FLUX = `
  const fs=await import('node:fs');const path=await import('node:path');
  const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  cfg.flux={...(cfg.flux||{}),apiKey:'sk-flux-verificationfixture'};cfg.spend={monthlyLimitUsd:100};fs.writeFileSync(file,JSON.stringify(cfg));
  const state=path.join(process.env.MURAGE_DATA_DIR,'spend-fixture.json');if(!fs.existsSync(state))fs.writeFileSync(state,JSON.stringify({spent:0}));
  const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  const {pathToFileURL}=await import('node:url');
  const speech=await import(pathToFileURL(path.resolve('server/tts/flux-speech.ts')).href);
  for(const row of speech.FLUX_VOICE_MOVES)
    Object.defineProperty(row,'proven',{get:()=>row.to==='ara' && fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'confirmed'))});
  let seq=0;const originalFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input instanceof Request?input.url:input));
    if(url.protocol!=='https:')return originalFetch(input,init);
    const method=String(init?.method??'GET').toUpperCase();
    let model='';try{model=JSON.parse(String(init?.body??'{}')).model??'';}catch{}
    fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'flux.log'),JSON.stringify({method,host:url.hostname,path:url.pathname,model})+'\\n');
    if(!/(^|\\.)fluxrouter\\.ai$/.test(url.hostname))throw new Error('External network is refused in this fixture');
    const p=url.pathname;
    if(p==='/v1/key/limits'){const row=JSON.parse(fs.readFileSync(state,'utf8'));const stamp=new Date(Date.UTC(2026,10,13,12,0,++seq)).toISOString();
      return json(200,{key_id:'fixture-key',key_monthly_budget_usd:null,key_monthly_token_limit:null,spent_usd_this_month:1,tokens_this_month:0,spend_basis:'customer_billed_sale',resets_at:'2026-12-01T00:00:00Z',as_of:stamp,account_id:'fixture-account',month:'2026-11',account_spent_usd_this_month:row.spent,account_as_of:stamp});}
    if(method==='POST'&&p.endsWith('/chat/completions')&&JSON.parse(String(init?.body??'{}')).stream)return new Response('data: '+JSON.stringify({choices:[{delta:{content:'A short call answer.'}}]})+'\\n\\ndata: [DONE]\\n\\n',{status:200,headers:{'content-type':'text/event-stream'}});
    if(method==='POST'&&p.endsWith('/audio/speech')){const hold=path.join(process.env.MURAGE_DATA_DIR,'speech-hold');while(fs.existsSync(hold))await new Promise(r=>setTimeout(r,50));}
    if(method==='POST'&&p.endsWith('/audio/speech')){const once=path.join(process.env.MURAGE_DATA_DIR,'speech-503');if(fs.existsSync(once)){fs.unlinkSync(once);return json(503,{error:'unavailable',message:'Fixture outage.'});}}
    if(method==='POST'&&p.endsWith('/audio/speech')){
      const {voice}=JSON.parse(init.body);
      fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'voices.log'),voice+'\\n');
      if(fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'refused')))return json(400,{error:{param:'voice',message:'provider detail'}});
    }
    if(method==='POST'&&p.endsWith('/audio/speech'))return new Response(new Uint8Array([0xff,0xf3,0x44,0xc4]),{status:200,headers:{'content-type':'audio/mpeg'}});
    return json(404,{error:'not_found',message:'Not in this fixture.'});
  };
`;

let f: VerificationServer;
let headers: Record<string, string>;
let model = "";
const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = headers) => {
  const response = await fetch(new URL(path, f.info.url), { method, headers: { "content-type": "application/json", ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = Buffer.from(await response.arrayBuffer()).toString("utf8");
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* audio */ }
  return { status: response.status, body: parsed };
};
const api = async (method: string, path: string, body?: unknown) => {
  const answer = await call(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const dump = () => { try { return existsSync(f.fixtureDumpPath) ? withTurnSecrets(JSON.parse(readFileSync(f.fixtureDumpPath, "utf8"))) : null; } catch { return null; } };
function agentsEnv(value: any): Record<string, string> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.env?.MURAGE_COMMS_TOKEN === "string" || typeof value.env?.MURAGE_CRED_FILE === "string") return value.env;
  for (const child of Object.values(value)) { const found = agentsEnv(child); if (found) return found; }
  return undefined;
}
const idle = async () => !(await api("GET", "/api/bots?messages=0")).bots.some((bot: any) => bot.busy);
async function holdTurn(bot: { id: string; threadId: string }, marker: string, during: (env: Record<string, string>) => Promise<void>) {
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const held = dump();
  try { await during(agentsEnv(held.mcpConfig)!); }
  finally {
    writeFileSync(join(f.fixtureFinishGateDir, String(held.pid)), "");
    await expect.poll(() => idle(), { timeout: 20000 }).toBe(true);
  }
}
/** Speech requests that left for Flux so far (POST .../audio/speech). */
const speechSends = (): string[] => {
  const file = join(f.info.dataDir, "flux.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.method === "POST" && entry.path.endsWith("/audio/speech")).map(entry => entry.model) : [];
};
const setSpent = async (spent: number) => {
  writeFileSync(join(f.info.dataDir, "spend-fixture.json"), JSON.stringify({ spent }));
  return (await api("POST", "/api/spend/check", {})).pause.held;
};

/** The desktop's event stream: its hello frame names the connection a reply session binds to (kept open for the test). */
let events: AbortController | undefined;
async function speechConnection(): Promise<string> {
  events = new AbortController();
  const response = await fetch(new URL("/api/events", f.info.url), { headers, signal: events.signal });
  const reader = response.body!.getReader();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error("event stream ended before hello");
    text += Buffer.from(value).toString("utf8");
    const id = /"kind":"hello"[^\n]*?"connectionId":"([^"]+)"/.exec(text)?.[1];
    if (id) { void (async () => { try { for (;;) { if ((await reader.read()).done) return; } } catch { /* closed */ } })(); return id; }
  }
}
let replySequence = 0;
/** Read the bot's last reply aloud through the desktop reply route (tts/reply-provider.ts). */
async function readReply(bot: { threadId: string }, sessionId: string): Promise<Answer> {
  const messages = (await api("GET", `/api/threads/${bot.threadId}/messages`)).messages as any[];
  const reply = [...messages].reverse().find(row => row.role === "bot" && row.kind === "text" && !row.widget && typeof row.text === "string" && row.text.trim());
  expect(reply, "a bot reply to read aloud").toBeTruthy();
  return call("POST", "/api/tts/reply", { sessionId, commandSequence: ++replySequence, threadId: bot.threadId, messageId: reply.id, action: "speak" });
}

/** One row per speech entry: what it sends and what the route answered. */
type Answer = { status: number; body: any };
type Row = { name: string; run: (bot: { id: string; threadId: string }, xaiBot: { id: string }) => Promise<Answer> };
const ROWS: Row[] = [
  { name: "voice preview, Grok list (speakFluxGrok)", run: async () => (await call("POST", "/api/tts/speak", { text: "Hello there.", voiceId: "eve", preview: true })) },
  { name: "read aloud, OpenAI list (speakHosted)", run: async () => (await call("POST", "/api/tts/speak", { text: "Hello there.", voiceId: "marin" })) },
  { name: "voice preview, ElevenLabs list (speakFluxEleven)", run: async () => (await call("POST", "/api/tts/speak", { text: "Hello there.", voiceId: "Aria", preview: true })) },
  { name: "read aloud, xAI bot without an own xAI key (speakXai)", run: async (_bot, xaiBot) => (await call("POST", "/api/tts/speak", { text: "Hello there.", voiceId: "eve", botId: xaiBot.id })) },
];

beforeAll(async () => {
  f = await launchVerificationServer(process.env, undefined, { qualifySpendPause: true, instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';${FAKE_FLUX}` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
  const instances = await api("GET", "/api/instances");
  model = instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60000);
afterAll(async () => { events?.abort(); await f?.close(); });

it.skipIf(process.platform !== "linux")("H221 with the owner's pause on, no Flux speech request leaves, outside a turn or inside one; with it off, each row sends", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Speech fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
  const xaiBot = (await api("POST", "/api/bots", { name: "Speech xai fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string };
  await api("PATCH", `/api/bots/${xaiBot.id}`, { voiceProvider: "xai" });
  const note = async (env: Record<string, string>, text = "A short note.") => (await call("POST", "/api/internal/voice-note", { text }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", env)}` })).status;

  // control: the pause is off, each row reaches Flux's speech endpoint (so a row that sends nothing below is the pause, not a dead row)
  expect(await setSpent(0)).toEqual([]);
  const control: Record<string, { status: number; sent: number }> = {};
  for (const row of ROWS) { const before = speechSends().length; const { status } = await row.run(bot, xaiBot); control[row.name] = { status, sent: speechSends().length - before }; }
  await holdTurn(bot, "SPEECH_CONTROL_TURN", async env => { const before = speechSends().length; const status = await note(env); control["voice note inside a turn"] = { status, sent: speechSends().length - before }; });
  // an ordinary settled bot reply for the reply route to read
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Say something short." });
  await expect.poll(() => idle(), { timeout: 20000 }).toBe(true);
  const sessionId = (await api("POST", "/api/tts/reply/session", { connectionId: await speechConnection(), threadId: bot.threadId })).sessionId as string;
  { const before = speechSends().length; const { status } = await readReply(bot, sessionId); control["desktop reply read aloud (reply-provider)"] = { status, sent: speechSends().length - before }; }
  for (const [name, row] of Object.entries(control)) expect({ name, ok: row.status < 300, sent: row.sent > 0 }).toEqual({ name, ok: true, sent: true });

  // inside a turn: the owner's turn is admitted, then the limit is reached while it runs (the month's figure never goes down,
  // so this row comes before the rows outside a turn)
  const paused: Record<string, { status: number; code?: string; sent: string[] }> = {}; let outsideThatTurn = { status: 0, sent: 0 };
  await holdTurn(bot, "SPEECH_PAUSED_TURN", async env => {
    expect(await setSpent(100)).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
    const before = speechSends().length;
    // two pieces (voice-notes.ts PIECE_CHARS 450): every piece of a note inside its live turn is entitled, not only the first
    const status = await note(env, "A sentence of a voice note that is spoken inside the owner's own admitted turn. ".repeat(7));
    paused["voice note inside a turn"] = { status, sent: speechSends().slice(before) }; { const at = speechSends().length; outsideThatTurn = { status: (await ROWS[0].run(bot, xaiBot)).status, sent: speechSends().length - at }; }
  });
  // outside a turn: the pause is still on
  expect(await setSpent(100)).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
  for (const row of ROWS) { const before = speechSends().length; const answer = await row.run(bot, xaiBot); paused[row.name] = { status: answer.status, code: answer.body?.code ?? answer.body?.error, sent: speechSends().slice(before) }; }
  { const before = speechSends().length; const answer = await readReply(bot, sessionId); paused["desktop reply read aloud (reply-provider)"] = { status: answer.status, code: answer.body?.code ?? answer.body?.error, sent: speechSends().slice(before) }; }
  console.log(`[H221] control ${JSON.stringify(control)}`);
  console.log(`[H221] paused ${JSON.stringify(paused)}`);
  // the behavioural assertion: while the pause held, no speech request left outside a turn; inside its admitted turn the note was entitled
  // soft: a run where these rows send (the pre-fix base) still reaches the refusal and lifted assertions below
  expect.soft(Object.fromEntries(Object.entries(paused).map(([name, row]) => [name, row.sent]))).toEqual(Object.fromEntries(Object.keys(paused).map(name => [name, name === "voice note inside a turn" ? ["flux-voice-speak-grok", "flux-voice-speak-grok"] : []])));
  expect.soft({ inTurn: paused["voice note inside a turn"].status, outsideThatTurn }).toEqual({ inTurn: 201, outsideThatTurn: { status: 402, sent: 0 } }); // entitled = the turn's own exception: at that moment a clip outside it is refused
  // and each refused clip took speech's past-budget path (no computer voice in this container: 402 voice_budget_reached)
  expect.soft([...ROWS.map(row => row.name), "desktop reply read aloud (reply-provider)"].map(name => ({ name, status: paused[name].status, code: paused[name].code })))
    .toEqual([...ROWS.map(row => row.name), "desktop reply read aloud (reply-provider)"].map(name => ({ name, status: 402, code: "voice_budget_reached" })));

  // lifted: the owner raises the limit; the next clip on every row is sent at once (nothing remembered the pause as a Flux budget stop)
  expect((await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 200 })).pause.held).toEqual([]);
  const lifted: Record<string, { status: number; sent: number }> = {};
  for (const row of ROWS) { const before = speechSends().length; const { status } = await row.run(bot, xaiBot); lifted[row.name] = { status, sent: speechSends().length - before }; }
  { const before = speechSends().length; const { status } = await readReply(bot, sessionId); lifted["desktop reply read aloud (reply-provider)"] = { status, sent: speechSends().length - before }; }
  console.log(`[H221] lifted ${JSON.stringify(lifted)}`);
  expect(Object.fromEntries(Object.entries(lifted).map(([name, row]) => [name, { pausedRefused: paused[name].status === 402, ok: row.status < 300, sent: row.sent > 0 }]))).toEqual(Object.fromEntries(Object.keys(lifted).map(name => [name, { pausedRefused: true, ok: true, sent: true }]))); // refused while paused, spoken once lifted
}, 180000);

it.skipIf(process.platform !== "linux")("H221 a voice note piece that outlives its turn never speaks under a later turn's permission (Astra :25777)", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Speech stale fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
  expect(await setSpent(150)).toEqual([]); // the limit is 200 since the first test; turn A is admitted
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "SPEECH_STALE_A\n__fixture_hold_authority__" });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("SPEECH_STALE_A"), { timeout: 20000 }).toBe(true);
  const turnA = dump();
  const hold = join(f.info.dataDir, "speech-hold");
  writeFileSync(hold, "");
  const before = speechSends().length;
  const text = Array.from({ length: 4 }, (_, i) => `Sentence ${i} of a voice note long enough to be spoken in more than one piece by the transport, one after the other.`).join(" ").repeat(3);
  const pending = call("POST", "/api/internal/voice-note", { text }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turnA.mcpConfig)!)}` });
  await expect.poll(() => speechSends().length - before, { timeout: 20000 }).toBe(1); // piece one is at Flux, held there
  writeFileSync(join(f.fixtureFinishGateDir, String(turnA.pid)), ""); // turn A ends while the note waits
  await expect.poll(() => idle(), { timeout: 20000 }).toBe(true);
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "SPEECH_STALE_B\n__fixture_hold_authority__" });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("SPEECH_STALE_B"), { timeout: 20000 }).toBe(true);
  const turnB = dump(); // turn B, same thread, admitted before the pause
  try {
    expect(await setSpent(200)).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
    unlinkSync(hold); // piece one comes back; the rest of the note asks for speech now
    const answer = await pending;
    const sent = speechSends().slice(before);
    console.log(`[H221] stale ${JSON.stringify({ status: answer.status, sent })}`);
    // the behavioural assertion: only the piece sent inside turn A left; nothing spoke under turn B's permission while paused
    expect(sent).toEqual(["flux-voice-speak-grok"]);
    expect(answer.status).toBe(409);
  } finally {
    if (existsSync(hold)) unlinkSync(hold);
    writeFileSync(join(f.fixtureFinishGateDir, String(turnB.pid)), "");
    await expect.poll(() => idle(), { timeout: 20000 }).toBe(true);
  }
}, 120000);

it.skipIf(process.platform !== "linux")("H221 a live call's reply audio sends no Flux speech request while the pause holds, and its stream fails", async () => {
  const bot = (await api("POST", "/api/bots", { name: "Speech call fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PUT", "/api/config", { tts: { provider: "flux" } });
  await api("PATCH", `/api/bots/${bot.id}`, { voiceProvider: "flux", voice: "marin" });
  expect((await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 400 })).pause.held).toEqual([]);
  const device = "desktop:fixture";
  const callId = (await api("POST", "/api/calls/sessions", { botId: bot.id, threadId: bot.threadId, device })).callId as string;
  const ticket = (await api("POST", `/api/calls/sessions/${callId}/ticket`, { device })).ticket as string;
  const socket = new WebSocket(f.info.url.replace("http:", "ws:") + `/api/calls/sessions/${callId}/live?ticket=${ticket}`, { headers });
  await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
  const callHeaders = { ...headers, "x-murage-call-id": callId };
  const identity = async () => {
    const answer = await fetch(new URL(`/api/bots/${bot.id}/voice-host`, f.info.url), { method: "POST", headers: { "content-type": "application/json", ...callHeaders }, body: JSON.stringify({ text: "hello", threadId: bot.threadId }) });
    const text = await answer.text();
    expect(answer.status, text).toBe(200);
    const audio = text.split("\n\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5))).find(event => event.type === "audio");
    expect(audio, text).toBeDefined();
    return { callSessionId: audio.callSessionId, replyId: audio.replyId, threadId: audio.threadId };
  };
  const play = async (id: unknown) => {
    const before = speechSends().length;
    const answer = await fetch(new URL("/api/tts/call/reply", f.info.url), { method: "POST", headers: { "content-type": "application/json", ...callHeaders }, body: JSON.stringify(id) });
    const frames = (await answer.text()).split("\n").filter(Boolean).map(line => JSON.parse(line)).map(frame => frame.type === "clip" ? { type: "clip" } : frame);
    return { status: answer.status, frames, sent: speechSends().slice(before) };
  };
  try {
    const control = await play(await identity()); // the pause off: the call's reply is spoken through Flux
    expect({ ...control, sent: control.sent.length > 0 }).toEqual({ status: 200, frames: [{ type: "clip" }, { type: "complete" }], sent: true });
    const next = await identity(); // the next reply is ready before the limit is reached
    expect(await setSpent(400)).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
    const paused = await play(next);
    console.log(`[H221] call ${JSON.stringify({ control, paused })}`);
    // the behavioural assertion: no Flux speech request left while paused
    expect.soft(paused.sent).toEqual([]); // soft: the pre-fix base also reaches the frame assertion below
    // and the stream ends on the call's existing past-budget failure: speakPastBudget throws SpeechBudgetReached, but leaving the
    // route's utterance loop closes the job first, so the route answers its plain failed frame (the same for a Flux budget stop;
    // call-reply-route.ts:74's coded frame is unreachable, reported OPEN in the lane's last.txt, not this lane's change)
    expect(paused.frames).toEqual([{ type: "failed" }]);
  } finally { socket.terminate(); }
}, 120000);

it.skipIf(process.platform !== "linux")("H221 the one retry after a Flux 5xx asks the gate again: the pause reached during the first attempt stops the retry", async () => {
  const hold = join(f.info.dataDir, "speech-hold"), outage = join(f.info.dataDir, "speech-503");
  const speak = () => call("POST", "/api/tts/speak", { text: "Hello there.", voiceId: "marin" });
  expect((await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 1000 })).pause.held).toEqual([]);
  // control: the pause off, the first attempt answers 503 and the retry is sent and spoken (so one send below is the gate, not a dead retry)
  writeFileSync(outage, "");
  const controlBefore = speechSends().length;
  const control = await speak();
  const controlSent = speechSends().length - controlBefore;
  expect({ status: control.status, sent: controlSent }).toEqual({ status: 200, sent: 2 });
  // the first attempt is at Flux (held) when the limit is reached; it then answers 503 and the retry is due
  writeFileSync(hold, ""); writeFileSync(outage, "");
  const before = speechSends().length;
  try {
    const pending = speak();
    await expect.poll(() => speechSends().length - before, { timeout: 20000 }).toBe(1);
    expect(await setSpent(1000)).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
    unlinkSync(hold);
    const answer = await pending;
    const sent = speechSends().length - before;
    console.log(`[H221] retry ${JSON.stringify({ control: { status: control.status, sent: controlSent }, paused: { status: answer.status, code: answer.body?.code ?? answer.body?.error, sent } })}`);
    // the behavioural assertion: only the first attempt left; the retry met the pause and the clip took the past-budget path
    expect({ status: answer.status, code: answer.body?.code ?? answer.body?.error, sent }).toEqual({ status: 402, code: "voice_budget_reached", sent: 1 });
  } finally { for (const file of [hold, outage]) if (existsSync(file)) unlinkSync(file); }
}, 120000);

it("saved Flux voices move on display and playback once per bot, and a refusal leaves the reply readable", async () => {
  const confirmed = join(f.info.dataDir, "confirmed"), refused = join(f.info.dataDir, "refused");
  const lastVoice = () => readFileSync(join(f.info.dataDir, "voices.log"), "utf8").trim().split("\n").at(-1);
  const create = async (name: string) => {
    const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, voiceProvider: "flux", voice: "marin" });
    return bot;
  };
  const lines = async (bot: { threadId: string }) => (await api("GET", `/api/threads/${bot.threadId}/messages`)).messages as any[];
  const notices = async (bot: { threadId: string }) => (await lines(bot)).filter(m => m.actorKind === "murage" && m.text?.includes("Maya")).map(m => m.text);
  const moved = "Nora was replaced by a similar voice, Maya, which you can change in Voice settings.";
  const reason = "Flux couldn’t use Maya, so this answer is available as text only.";
  await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 2000 });
  const a = await create("First reader"), b = await create("Second reader");
  const list = async () => (await api("GET", `/api/tts/voices?provider=flux&botId=${a.id}`)).voices as any[];
  const say = (voiceId: string) => call("POST", "/api/tts/speak", { botId: a.id, voiceId, text: "Hello." });
  expect((await list()).some(v => v.id === "marin")).toBe(true);
  expect(await notices(a)).toEqual([]);
  writeFileSync(confirmed, "");
  try {
    await list();
    const voices = await list();
    expect.soft(voices.some(v => v.id === "marin")).toBe(false);
    expect.soft(voices.find(v => v.id === "ara")).toMatchObject({ label: "Maya", replaces: ["marin"], description: "Warm, friendly, American" });
    expect(voices.some(v => v.id === "cedar")).toBe(true);
    expect.soft(await notices(a)).toEqual([moved]);
    expect((await say("marin")).status).toBe(200);
    expect.soft(lastVoice()).toBe("ara");
    expect.soft(await notices(a)).toEqual([moved]);
    await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "Say something short." });
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
    const reply = (await lines(b)).findLast(m => m.role === "bot" && m.kind === "text" && m.actorKind !== "murage");
    events?.abort();
    const { sessionId } = await api("POST", "/api/tts/reply/session", { connectionId: await speechConnection(), threadId: b.threadId });
    writeFileSync(refused, "");
    const before = speechSends().length;
    const result = await readReply(b, sessionId);
    expect(result.status).toBe(502);
    expect.soft(lastVoice()).toBe("ara");
    expect.soft(await notices(b)).toEqual([moved, reason]);
    expect((await lines(b)).find(m => m.id === reply.id)?.text).toBe(reply.text);
    const again = await say("marin");
    expect.soft(again.body?.error).toBe(reason);
    expect.soft(speechSends().length - before).toBe(2);
    expect(lastVoice()).toBe("marin");
    expect.soft(await notices(a)).toEqual([moved, reason]);
    expect((await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === a.id).voice).toBe("marin");
    unlinkSync(refused);
    expect((await say("cedar")).status).toBe(200);
    expect(lastVoice()).toBe("cedar");
  } finally { for (const file of [confirmed, refused]) if (existsSync(file)) unlinkSync(file); }
}, 60000);
