// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// roomsend6 A2 (arbiter table URGENT-1025-roomsend6-ARB, MAIN-RULING 2026-12-05T10:35:20Z (2)): as A4 (roomsend6c-late-steer-api.test.ts), but
// the other writer still holds the lock when the engine's late refusal arrives, so the late update itself meets the lock. On v5 + the A4 fix the
// update threw inside steer-late.ts and was swallowed: the row stayed "dispatched" and the words never ran. Fix: the late answer is owed
// (lock-wait.ts waitOutLock) and applied once the lock clears.
//
// A4 text kept for the shared setup: roomsend6 A4 (arbiter table roomsend5-ARB): a steer the engine has not answered within the steer wait is "uncertain" and its line is written
// unconfirmed. When that write meets another writer's lock, the line is owed (send-close.ts closeTaken) and the steer's `message` stays
// undefined, so the engine's later refusal (lateApply) named no line: steer-late.ts returned early and the words were never put back in line.
// Fix 16b8effae7: lateApply re-reads the steer's line by queueId. On 1.0.25 v5 (865d2bb34e, no owed line) the write's lock left the row
// "dispatched" with no line and the POST answered 409, which the app takes as a refusal to send again; fix/1025-steerlate: the late refusal
// puts the row back in line from its own words, and the POST answers as queued (the row runs once, never offered again).
//
// Real server, fake ACP engine (Grok's `_x.ai/interject`) behind a small wrapper that holds each interject and answers it with an engine error
// after the 8 s steer wait (a late refusal). A real second node:sqlite process takes messages.db's write lock when the steer's close reaches its
// BEGIN IMMEDIATE (armed by the test, matched by the settleWithLine frame), and lets go once the send has answered. Expected: after the late
// refusal the words go back in line and reach the engine as a prompt of their own, once.
//
// ASTRA :15794 (MAIN, 419b448734), one more row on the same route, with its own engine (own prompt gate) and its own lock holder:
// EXISTING LINE: the steer's line was written; the late refusal meets the lock. The answer is owed until the lock clears, and the row keeps
// holding later sends back meanwhile (steer-late.ts), so a message sent right after the lock clears waits behind it: the steer's words run
// once, before it. On 419b448734 the hold was released while the answer was still owed: the later message passed it and the owed answer then
// refused the steer (passed by a later message), so its words never ran. On 865d2bb34e the refusal was swallowed: the words never ran.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { waitForExit } from "./testing/cleanup.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** the engine's refusal comes this long after the interject: past the steer wait (ACP_STEER_READY_WAIT_MS 8 s), inside the ack budget (15 s) */
const LATE_REFUSAL_MS = 12_500;

// holds the write lock from "go" until the test writes "let" (at most 30 s)
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs"); const path = require("node:path");
const [file, dir] = [process.argv[1], process.argv[2]];
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (!fs.existsSync(path.join(dir, "go"))) nap(5);
const db = new DatabaseSync(file); db.exec("PRAGMA busy_timeout=600000"); db.exec("BEGIN IMMEDIATE");
fs.writeFileSync(path.join(dir, "held"), String(Date.now()));
for (const end = Date.now() + 30000; Date.now() < end && !fs.existsSync(path.join(dir, "let"));) nap(5);
db.exec("ROLLBACK"); db.close(); fs.writeFileSync(path.join(dir, "gone"), String(Date.now()));`;

let fixture: VerificationServer, headers: Record<string, string>, lock: ChildProcess | undefined;
const holders: Array<{ dir: string; child: ChildProcess }> = [];
/** a lock holder of its own, waiting for `<dir>/go` */
const spawnHolder = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  const child = spawn(process.execPath, ["-e", HOLDER, join(data(), "messages.db"), dir], { stdio: "ignore" });
  holders.push({ dir, child });
  return dir;
};
const until = async (check: () => boolean, ms: number) => { for (const end = Date.now() + ms; Date.now() < end && !check(); await sleep(20)); return check(); };
const data = () => fixture.info.dataDir;
const hold = () => join(data(), "rs6c-hold");
const promptGate = () => join(data(), "prompt-gate");
const rpcLog = () => join(data(), "late-rpc.jsonl");
const interjectLog = () => join(data(), "late-interjects.jsonl");
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const dump = async (threadId: string) => (await messages(threadId)).map((m) => `${m.role}/${m.kind}${m.steered ? "/steered" : ""}${m.steerUnconfirmed ? "/unconfirmed" : ""}${m.queued ? "/queued" : ""} ${String(m.tool?.name ?? m.text ?? "").slice(0, 90)}`).join("\n");
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy === true;
const settled = async (id: string) => { for (let quiet = 0; quiet < 10; quiet++) { if (await busy(id)) return false; await sleep(100); } return true; };
const sendRow = (sendId: string) => {
  const db = new DatabaseSync(join(data(), "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT status, message_id AS messageId, notice FROM owner_sends WHERE send_id=?").get(sendId) as { status: string; messageId: string | null; notice: string | null } | undefined; } finally { db.close(); }
};
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method?: string; params?: unknown; text?: string });
const prompts = (text: string) => lines(rpcLog()).filter((r) => r.method === "session/prompt" && JSON.stringify(r.params ?? null).includes(text)).length;
/** every prompt the engines received, in order, as one text: a batch of drained lines is one prompt, its lines in their order */
const promptStream = () => lines(rpcLog()).filter((r) => r.method === "session/prompt").map((r) => JSON.stringify(r.params ?? null)).join("\n");
const newBot = async (name: string, instanceId: string) => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instanceId).models.options;
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: models[0].id } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};

posixOnly("A2: a steer refused late while another writer still holds the lock goes back in line once the lock clears", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 48_300, span: 900 }, readyTimeoutMs: 90_000,
      instrumentationSource: `
      process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
      Error.stackTraceLimit=60;
      const fs=await import('node:fs');const path=await import('node:path');
      const data=process.env.MURAGE_DATA_DIR;const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const ready={FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized'};
      // the engine behind a wrapper: every interject is held and answered with an engine error ${LATE_REFUSAL_MS} ms later; the rest passes through
      const wrapper=path.join(data,'late-refuse-cli.mjs');
      fs.writeFileSync(wrapper,['#!/usr/bin/env node',
        "import { spawn } from 'node:child_process'; import { appendFileSync } from 'node:fs';",
        'const child = spawn(process.execPath, ['+JSON.stringify(${JSON.stringify(FAKE_ACP)})+', ...process.argv.slice(2)], { stdio: ["pipe", "pipe", "inherit"] });',
        'const lines = (stream, each) => { let buf = ""; stream.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\\\\n")) >= 0) { const line = buf.slice(0, i + 1); buf = buf.slice(i + 1); each(line); } }); };',
        'lines(child.stdout, (line) => process.stdout.write(line));',
        'lines(process.stdin, (line) => { let msg; try { msg = JSON.parse(line); } catch { child.stdin.write(line); return; }',
        '  if (typeof msg.method === "string" && msg.method.endsWith("/interject")) { appendFileSync('+JSON.stringify(path.join(data,'late-interjects.jsonl'))+', JSON.stringify({ text: String(msg.params?.text ?? "") }) + "\\\\n");',
        '    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "interjection refused" } }) + "\\\\n"), ${LATE_REFUSAL_MS}); return; }',
        '  child.stdin.write(line); });',
        'process.stdin.on("end", () => child.stdin.end()); process.on("SIGTERM", () => child.kill("SIGTERM")); child.on("exit", (code) => process.exit(code ?? 1));',
      ].join('\\n'));
      fs.chmodSync(wrapper,0o755);
      cfg.instances.late={driver:'grokAgent',displayName:'Late refusal fixture',environment:{...ready,FAKE_ACP_MODE:'gated-result:text',FAKE_ACP_PROMPT_GATE:path.join(data,'prompt-gate'),FAKE_ACP_RPC_FULL_LOG:path.join(data,'late-rpc.jsonl')},config:{cli:wrapper,fullAuto:true}};
      // one more engine, behind its own prompt gate
      cfg.instances.lateEx={driver:'grokAgent',displayName:'Late refusal fixture ex',environment:{...ready,FAKE_ACP_MODE:'gated-result:text',FAKE_ACP_PROMPT_GATE:path.join(data,'prompt-gate-ex'),FAKE_ACP_RPC_FULL_LOG:path.join(data,'late-rpc.jsonl')},config:{cli:wrapper,fullAuto:true}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      // armed by the test: the first BEGIN IMMEDIATE under settleWithLine after <hold>/arm asks the holder to take the lock first
      const {DatabaseSync}=await import('node:sqlite');const exec=DatabaseSync.prototype.exec;const dir=path.join(data,'rs6c-hold');let fired=false;
      const nap=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
      DatabaseSync.prototype.exec=function(sql,...rest){
        if(!fired&&sql==='BEGIN IMMEDIATE'&&fs.existsSync(path.join(dir,'arm'))&&new Error().stack.includes('settleWithLine')){
          fired=true;fs.writeFileSync(path.join(dir,'go'),String(Date.now()));
          for(const end=Date.now()+10000;Date.now()<end&&!fs.existsSync(path.join(dir,'held'));)nap(5);
        }
        return exec.call(this,sql,...rest);
      };
    ` });
    mkdirSync(hold(), { recursive: true });
    lock = spawn(process.execPath, ["-e", HOLDER, join(data(), "messages.db"), hold()], { stdio: "ignore" });
    await signIn();
  }, 120_000);
  afterAll(async () => {
    if (!fixture) return;
    writeFileSync(join(hold(), "let"), ""); writeFileSync(promptGate(), "go");
    writeFileSync(join(data(), "prompt-gate-ex"), "go");
    for (const holder of holders) writeFileSync(join(holder.dir, "let"), "");
    if (lock && lock.exitCode === null) await waitForExit(lock, { signal: "SIGKILL" });
    for (const holder of holders) if (holder.child.exitCode === null) await waitForExit(holder.child, { signal: "SIGKILL" });
    await fixture.close();
  });

  it("the engine refuses the steer late while the lock is still held: once it clears, the words reach the engine as their own prompt, once", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "late").models.options;
    const created = await api("POST", "/api/bots", { name: "Rs6cLate", modelSelection: { instanceId: "late", model: models[0].id } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const route = `/api/bots/${bot.id}/messages`;
    const ownerText = "rs6c a4 owner turn", steerText = "rs6c a4 steer words", steerSend = "send-rs6c-a4-steer";
    // the owner turn holds at the prompt gate
    expect((await api("POST", route, { text: ownerText, sendId: "send-rs6c-a4-owner" })).status).toBe(202);
    await expect.poll(() => prompts(ownerText), { timeout: 30_000 }).toBe(1);
    // S is steered in; the engine says nothing within the steer wait, so S is uncertain and its line's write meets the held lock
    writeFileSync(join(hold(), "arm"), "");
    const steered = await api("POST", route, { text: steerText, sendId: steerSend });
    const held = existsSync(join(hold(), "held"));
    // the lock outlives the engine's late refusal (about 4.5 s after the POST answers): the late update meets it too
    await sleep(LATE_REFUSAL_MS);
    const stillHeld = !existsSync(join(hold(), "gone"));
    writeFileSync(join(hold(), "let"), "");
    expect(stillHeld, "the lock was gone before the late refusal").toBe(true);
    expect(held, `the steer's close never met the lock: ${JSON.stringify(steered)}`).toBe(true);
    expect(lines(interjectLog()).filter((l) => String(l.text).includes(steerText))).toHaveLength(1);
    // the engine's refusal arrives; then the owner turn ends, so a put-back line can run
    const seen = new Set<string>();
    for (const end = Date.now() + 3_000; Date.now() < end; await sleep(50)) seen.add(String(sendRow(steerSend)?.status));
    writeFileSync(promptGate(), "go");
    for (const end = Date.now() + 20_000; Date.now() < end && prompts(steerText) === 0; await sleep(50)) seen.add(String(sendRow(steerSend)?.status));
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    seen.add(String(sendRow(steerSend)?.status));
    const outcome = { reply: steered.status, statuses: [...seen], final: sendRow(steerSend)?.status, prompts: prompts(steerText) };
    console.log(`RS6C-A2 ${JSON.stringify(outcome)}`);
    expect({ prompts: outcome.prompts, final: outcome.final, reply: outcome.reply }, `${JSON.stringify(outcome)} ${JSON.stringify(steered.body)}\n${await dump(bot.threadId)}`).toEqual({ prompts: 1, final: "delivered", reply: 202 });
  }, 180_000);

  it("EXISTING LINE: the late refusal meets the lock: the row holds later sends until its owed answer runs, so the steer runs once, before the next message", async () => {
    const bot = await newBot("Rs6cLateEx", "lateEx");
    const route = `/api/bots/${bot.id}/messages`;
    const ownerText = "rs6c ex owner turn", steerText = "rs6c ex steer words", laterText = "rs6c ex later words", steerSend = "send-rs6c-ex-steer";
    const exHold = spawnHolder(join(data(), "rs6c-hold-ex"));
    expect((await api("POST", route, { text: ownerText, sendId: "send-rs6c-ex-owner" })).status).toBe(202);
    await expect.poll(() => prompts(ownerText), { timeout: 30_000 }).toBe(1);
    // S is steered in; the engine says nothing within the steer wait: S is uncertain and its line is written (no lock yet)
    const sentAt = Date.now();
    const steered = await api("POST", route, { text: steerText, sendId: steerSend });
    const written = sendRow(steerSend);
    expect({ status: written?.status, line: Boolean(written?.messageId) }, JSON.stringify(steered)).toEqual({ status: "unconfirmed", line: true });
    // another writer takes the lock and holds it past the engine's late refusal
    writeFileSync(join(exHold, "go"), "");
    expect(await until(() => existsSync(join(exHold, "held")), 5_000), "the holder never took the lock").toBe(true);
    await sleep(Math.max(0, sentAt + LATE_REFUSAL_MS + 2_500 - Date.now()));
    const stillHeld = !existsSync(join(exHold, "gone"));
    writeFileSync(join(exHold, "let"), "");
    expect(stillHeld, "the lock was gone before the late refusal").toBe(true);
    expect(lines(interjectLog()).filter((l) => String(l.text).includes(steerText))).toHaveLength(1);
    // the moment the lock clears, before the owed answer's next pass, the owner sends again
    expect(await until(() => existsSync(join(exHold, "gone")), 5_000)).toBe(true);
    const later = api("POST", route, { text: laterText, sendId: "send-rs6c-ex-later" });
    await sleep(3_000);
    writeFileSync(join(data(), "prompt-gate-ex"), "go");
    const laterReply = await later;
    for (const end = Date.now() + 30_000; Date.now() < end && (prompts(steerText) === 0 || prompts(laterText) === 0); await sleep(100));
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    const outcome = { steerPrompts: prompts(steerText), laterPrompts: prompts(laterText), steerFirst: promptStream().indexOf(steerText) >= 0 && promptStream().indexOf(steerText) < promptStream().indexOf(laterText), steer: sendRow(steerSend), laterReply: laterReply.status };
    console.log(`RS6C-EX ${JSON.stringify(outcome)}`);
    expect({ steerPrompts: outcome.steerPrompts, laterPrompts: outcome.laterPrompts, steerFirst: outcome.steerFirst }, `${JSON.stringify(outcome)}\n${await dump(bot.threadId)}`).toEqual({ steerPrompts: 1, laterPrompts: 1, steerFirst: true });
  }, 180_000);
});
