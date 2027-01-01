// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 steerlate5 round 4 (ASTRA :15892 / FABLE :15893 Medium 1, MAIN round-4 item 1): a steer whose line write met a lock and that the
// engine accepts LATE gets its line from reconcileLateSteer (index.ts, delivered with no line). That line named no turn, and its row none
// either, so startup (send-store.ts requeueUnstamped) read it as a steer no turn ever ran: a restart before the engine's first text line put
// it back in line and the engine got the words twice. Fix: the late line names the turn that took the words (the attempt the steer went
// into: dispatchedIn now, or stamped when acceptance names the turn), as the on-time line does.
//
// Setup as roomsend6c-late-steer-accept-api.test.ts (real server, POST /api/bots/:id/messages, fake ACP engine as Grok behind a wrapper that
// answers each interject "queued" 12.5 s late, a real second node:sqlite process holding messages.db's write lock at the steer's close),
// then a crash (SIGKILL) and a real restart of the same server and data folder (VerificationServer.restart) while the owner turn is still held at the prompt gate,
// so the engine has written no text after the steer. Expected: one line that says the bot may not have got it, and no prompt carries the steer.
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
  try { return db.prepare("SELECT status, turn_id AS turnId FROM owner_sends WHERE send_id=?").get(sendId) as { status: string; turnId: string | null } | undefined; } finally { db.close(); }
};
const lineBinding = (threadId: string, sendId: string) => {
  const db = new DatabaseSync(join(data(), "messages.db"), { readOnly: true });
  try {
    return db.prepare("SELECT json_extract(json,'$.dispatchedIn') AS turnId FROM messages WHERE thread_id=? AND role='user' AND json_extract(json,'$.sendId')=?").all(threadId, sendId);
  } finally { db.close(); }
};
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method?: string; params?: unknown; text?: string });
const prompts = (text: string) => lines(rpcLog()).filter((r) => r.method === "session/prompt" && JSON.stringify(r.params ?? null).includes(text)).length;

posixOnly("steerlate5 r4: a late-accepted line-less steer is never sent again by a restart before the engine wrote anything", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 49_300, span: 900 }, readyTimeoutMs: 90_000,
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
        '    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { status: "queued" } }) + "\\\\n"), ${LATE_REFUSAL_MS}); return; }',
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

  it("the steer's line write meets a lock, the engine accepts it late, Murage crashes and restarts before the engine's first text line: never sent again", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "late").models.options;
    const created = await api("POST", "/api/bots", { name: "Sl5LateRestart", modelSelection: { instanceId: "late", model: models[0].id } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const route = `/api/bots/${bot.id}/messages`;
    const ownerText = "sl5 r4 owner turn", steerText = "sl5 r4 late steer words", steerSend = "send-sl5-r4-steer", ownerSend = "send-sl5-r4-owner";
    // the owner turn holds at the prompt gate: the engine writes no text until the gate opens
    expect((await api("POST", route, { text: ownerText, sendId: ownerSend })).status).toBe(202);
    await expect.poll(() => prompts(ownerText), { timeout: 30_000 }).toBe(1);
    // S is steered in; the engine says nothing within the steer wait, so S is uncertain and its line's write meets the held lock
    writeFileSync(join(hold(), "arm"), "");
    const sentAt = Date.now();
    const steered = await api("POST", route, { text: steerText, sendId: steerSend });
    const held = existsSync(join(hold(), "held"));
    await sleep(Math.max(0, sentAt + LATE_REFUSAL_MS + 2_500 - Date.now()));
    writeFileSync(join(hold(), "let"), "");
    expect(held, `the steer's close never met the lock: ${JSON.stringify(steered)}`).toBe(true);
    expect(lines(interjectLog()).filter((l) => String(l.text).includes(steerText))).toHaveLength(1);
    // the engine's late acceptance writes S's line with the delivered state
    for (const end = Date.now() + LATE_REFUSAL_MS + 10_000; Date.now() < end && sendRow(steerSend)?.status !== "delivered"; await sleep(50));
    const steerLines = async () => (await messages(bot.threadId)).filter((m) => m.role === "user" && String(m.text ?? "").includes(steerText)).length;
    const before = { final: sendRow(steerSend)?.status, lines: await steerLines() };
    const ownerBinding = lineBinding(bot.threadId, ownerSend);
    expect(ownerBinding).toEqual([{ turnId: expect.any(String) }]);
    // Murage dies (a crash: no shutdown step runs) while the owner turn is still at the gate (no text of the engine's after S), and starts again
    rmSync(join(hold(), "arm"), { force: true });
    await waitForExit(fixture.child, { signal: "SIGKILL" });
    await fixture.restart();
    await signIn();
    // startup has decided S's row by now; the gate opens so the owner turn ends and anything put back in line runs
    writeFileSync(promptGate(), "go");
    for (const end = Date.now() + 8_000; Date.now() < end && prompts(steerText) === 0; await sleep(50));
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    await sleep(1_500);
    const outcome = { reply: steered.status, before, final: sendRow(steerSend)?.status, prompts: prompts(steerText), lines: await steerLines() };
    console.log(`SL5-R4-RESTART ${JSON.stringify(outcome)}`);
    expect(outcome, `${JSON.stringify(steered.body)}\n${await dump(bot.threadId)}`).toEqual({ reply: 202, before: { final: "delivered", lines: 1 }, final: "unconfirmed", prompts: 0, lines: 1 });
    // the turn that took it died with Murage: whether it was answered is not known, so the line says that the bot may not have got it (1.0.29)
    expect((await messages(bot.threadId)).filter((m) => m.role === "user" && m.text === steerText).map((m) => m.steerUnconfirmed)).toEqual([true]);
    expect(lineBinding(bot.threadId, steerSend)).toEqual(ownerBinding);
    expect(sendRow(steerSend)?.turnId).toBe(ownerBinding[0]!.turnId);
  }, 240_000);
});
