// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-port6b (ASTRA :37421 BLOCK on 96f9662fda, MAIN-RULING :37470): a steer whose line write meets another writer's lock is written later by
// the deferred callback (server/index.ts inOwnerLineUntilDone "steer line"). On 96f9662fda that line was not added to the run's inputs
// (directRunInputs), unlike a line written at once. When the engine then refuses the steer late, the refusal clears the line's steer mark, and
// the guard in reconcileLateSteer (patchMessage) tracks the run's other inputs by their own ids only for a line it finds in those inputs. So the
// interrupted owner message lost its tracking: after a crash, recovery read the requeued steer as the thread's only input, did not mark the
// owner turn interrupted, and the next request to the engine carried the interrupted owner message's words again.
//
// Real server (POST /api/bots/:id/messages), fake ACP engine as Grok behind a wrapper that answers each interject with an engine error 12.5 s
// late, a real second node:sqlite process holding messages.db's write lock at the steer's line write and letting go BEFORE the late refusal, then
// SIGKILL and a real restart of the same server and data folder (VerificationServer.restart) while the steer is queued. The state at the kill is
// proven first and logged in order. Expected after the restart: the next prompt the engine receives carries the steer and not the interrupted
// owner message; that message is kept, marked interrupted, and never sent again.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const newBot = async (name: string, instanceId: string) => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instanceId).models.options;
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: models[0].id } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};

const TURN_INTERRUPTED = "Murage closed while this was running, so there is no answer. Send it again when you want one.";
const queuedLine = (sendId: string) => {
  const db = new DatabaseSync(join(data(), "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT existing_message_id AS id FROM owner_sends WHERE send_id=?").get(sendId) as { id: string | null } | undefined)?.id ?? null; } finally { db.close(); }
};

posixOnly("port6b: a deferred steer line refused late, then a crash: the interrupted owner message is never sent again", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 50_200, span: 900 }, readyTimeoutMs: 90_000,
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
    if (lock && lock.exitCode === null) await waitForExit(lock, { signal: "SIGKILL" });
    await fixture.close();
  });

  it("the steer line lands after the lock clears, the engine refuses it late, Murage crashes and restarts: the next prompt holds only the steer", async () => {
    const bot = await newBot("P6bDeferred", "late");
    const route = `/api/bots/${bot.id}/messages`;
    const ownerText = "p6b owner words interrupted", steerText = "p6b deferred steer words", steerSend = "send-p6b-deferred-steer";
    // the owner turn holds at the prompt gate
    const sent = await api("POST", route, { text: ownerText, sendId: "send-p6b-deferred-owner" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(() => prompts(ownerText), { timeout: 30_000 }).toBe(1);
    // S is steered in; the engine says nothing within the steer wait, so S is uncertain and its line's write meets the held lock
    writeFileSync(join(hold(), "arm"), "");
    const sentAt = Date.now();
    const steered = await api("POST", route, { text: steerText, sendId: steerSend });
    const state: string[] = [];
    const note = (what: string) => { const row = sendRow(steerSend); state.push(`${Date.now() - sentAt}ms ${what} status=${row?.status} line=${row?.messageId ? "yes" : "no"}`); return row; };
    expect(existsSync(join(hold(), "held")), `the steer's line write never met the lock: ${JSON.stringify(steered)}`).toBe(true);
    const atReply = note("reply");
    // the busy write rolled back with its state: the row is still dispatched, with no line (the deferred callback takes dispatched or unconfirmed)
    expect({ reply: steered.status, status: atReply?.status, line: Boolean(atReply?.messageId) }).toEqual({ reply: 202, status: "dispatched", line: false });
    // the lock clears BEFORE the late refusal: the deferred callback writes S's line while the row is still unconfirmed
    writeFileSync(join(hold(), "let"), "");
    expect(await until(() => existsSync(join(hold(), "gone")), 5_000), "the holder never let go").toBe(true);
    expect(await until(() => Boolean(sendRow(steerSend)?.messageId), 3_000), "the deferred callback never wrote the line").toBe(true);
    const deferred = note("deferred-line");
    expect(Date.now() - sentAt, "the line landed after the late refusal").toBeLessThan(LATE_REFUSAL_MS);
    expect(deferred?.status).toBe("unconfirmed");
    const steerLineId = deferred!.messageId!;
    // the engine's late refusal puts S back in line from that line; the owner turn still runs at the gate
    expect(await until(() => sendRow(steerSend)?.status === "queued", LATE_REFUSAL_MS + 10_000), `never requeued: ${state.join(" | ")}`).toBe(true);
    await sleep(1_500);
    const atKill = note("kill");
    console.log(`P6B-STATE ${state.join(" | ")}`);
    expect({ status: atKill?.status, line: atKill?.messageId ?? queuedLine(steerSend) }).toEqual({ status: "queued", line: steerLineId });
    expect(lines(interjectLog()).filter((l) => String(l.text).includes(steerText))).toHaveLength(1);
    expect(prompts(steerText), "the steer ran before the crash").toBe(0);
    // Murage dies (no shutdown step) and starts again on the same data folder; the queued steer then runs
    rmSync(join(hold(), "arm"), { force: true });
    const seenBefore = lines(rpcLog()).length;
    await waitForExit(fixture.child, { signal: "SIGKILL" });
    await fixture.restart();
    await signIn();
    writeFileSync(promptGate(), "go");
    const after = () => lines(rpcLog()).slice(seenBefore).filter((r) => r.method === "session/prompt").map((r) => JSON.stringify(r.params ?? null));
    await expect.poll(() => after().some((p) => p.includes(steerText)), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    await sleep(1_000);
    const next = after()[0] ?? "";
    const thread = await messages(bot.threadId);
    const ownerAt = thread.findIndex((m) => m.role === "user" && m.text === ownerText);
    const interruptedAt = thread.findIndex((m, i) => i > ownerAt && m.role === "bot" && m.tool?.name === TURN_INTERRUPTED);
    const outcome = { nextHasSteer: next.includes(steerText), nextHasOwner: next.includes(ownerText), afterOwner: after().filter((p) => p.includes(ownerText)).length, ownerKept: ownerAt >= 0, interrupted: ownerAt >= 0 && interruptedAt > ownerAt, ownerPrompts: prompts(ownerText), steerPrompts: prompts(steerText) };
    console.log(`P6B-RESTART ${JSON.stringify(outcome)}`);
    expect(outcome, `${state.join(" | ")}\n${await dump(bot.threadId)}`).toEqual({ nextHasSteer: true, nextHasOwner: false, afterOwner: 0, ownerKept: true, interrupted: true, ownerPrompts: 1, steerPrompts: 1 });
  }, 240_000);
});
