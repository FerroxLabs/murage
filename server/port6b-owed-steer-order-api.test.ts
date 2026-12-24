// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-port6b (MAIN-RULING :37592, item (5) of :37470): the hold on an unconfirmed steer whose late answer is owed (server/index.ts
// holdForLateAnswer(seq, true) when the late refusal's write meets the lock, server/steer-late.ts '!owed', send-store.ts releaseLateAnswer) keeps
// a later send behind that steer. While the owed write waits in the owner write line, a later send joins the line behind it, so the line alone
// keeps the order for the first 30 s. Past OWNER_SEND_QUEUE_MS (server/db-busy.ts) the owed write runs out and goes back in line BEHIND the
// later send (inOwnerLineUntilDone); when the lock clears the later send commits first, and only the hold (blockedByEarlier) keeps it queued.
//
// Real server (POST /api/bots/:id/messages), fake ACP engine as Grok behind a wrapper that answers each interject with an engine error 12.5 s
// late and logs every request it receives, in order. A real second node:sqlite process holds messages.db's write lock from before the late
// refusal until the owed write has run out once (its "still waiting for the write lock" line in the server log), after a later send joined.
// Expected: the next request the engine gets with either message carries the steer's own words, before the later send; the steer is not failed.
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
/** the owed write's line wait (OWNER_SEND_QUEUE_MS, server/db-busy.ts) */
const LINE_MS = 30_000;
const OWED_RAN_OUT = "[turn] late steer still waiting for the write lock";

// holds the write lock from "go" until the test writes "let" (at most 120 s)
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs"); const path = require("node:path");
const [file, dir] = [process.argv[1], process.argv[2]];
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (!fs.existsSync(path.join(dir, "go"))) nap(5);
const db = new DatabaseSync(file); db.exec("PRAGMA busy_timeout=600000"); db.exec("BEGIN IMMEDIATE");
fs.writeFileSync(path.join(dir, "held"), String(Date.now()));
for (const end = Date.now() + 120000; Date.now() < end && !fs.existsSync(path.join(dir, "let"));) nap(5);
db.exec("ROLLBACK"); db.close(); fs.writeFileSync(path.join(dir, "gone"), String(Date.now()));`;

let fixture: VerificationServer, headers: Record<string, string>, lock: ChildProcess | undefined;
const until = async (check: () => boolean, ms: number) => { for (const end = Date.now() + ms; Date.now() < end && !check(); await sleep(20)); return check(); };
const data = () => fixture.info.dataDir;
const hold = () => join(data(), "p6b-hold");
const promptGate = () => join(data(), "prompt-gate");
const engineLog = () => join(data(), "engine-in.jsonl");
const refusalLog = () => join(data(), "late-refusals.jsonl");
const serverLog = () => (existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, "utf8") : "");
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
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: string });
const newBot = async (name: string, instanceId: string) => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instanceId).models.options;
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: models[0].id } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};

posixOnly("port6b: an owed late refusal that runs out of its line wait still goes to the engine before a later send", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 51_100, span: 900 }, readyTimeoutMs: 90_000,
      instrumentationSource: `
      process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
      const fs=await import('node:fs');const path=await import('node:path');
      const data=process.env.MURAGE_DATA_DIR;const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const ready={FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized'};
      // the engine behind a wrapper: every request is logged in arrival order; every interject is held and answered with an engine error
      // ${LATE_REFUSAL_MS} ms later; the rest passes through
      const wrapper=path.join(data,'late-refuse-cli.mjs');
      fs.writeFileSync(wrapper,['#!/usr/bin/env node',
        "import { spawn } from 'node:child_process'; import { appendFileSync } from 'node:fs';",
        'const child = spawn(process.execPath, ['+JSON.stringify(${JSON.stringify(FAKE_ACP)})+', ...process.argv.slice(2)], { stdio: ["pipe", "pipe", "inherit"] });',
        'const lines = (stream, each) => { let buf = ""; stream.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\\\\n")) >= 0) { const line = buf.slice(0, i + 1); buf = buf.slice(i + 1); each(line); } }); };',
        'lines(child.stdout, (line) => process.stdout.write(line));',
        'lines(process.stdin, (line) => { let msg; try { msg = JSON.parse(line); } catch { child.stdin.write(line); return; }',
        '  if (typeof msg.method === "string") appendFileSync('+JSON.stringify(path.join(data,'engine-in.jsonl'))+', JSON.stringify({ method: msg.method, params: JSON.stringify(msg.params ?? null) }) + "\\\\n");',
        '  if (typeof msg.method === "string" && msg.method.endsWith("/interject")) {',
        '    setTimeout(() => { appendFileSync('+JSON.stringify(path.join(data,'late-refusals.jsonl'))+', JSON.stringify({ method: msg.method, params: String(Date.now()) }) + "\\\\n"); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "interjection refused" } }) + "\\\\n"); }, ${LATE_REFUSAL_MS}); return; }',
        '  child.stdin.write(line); });',
        'process.stdin.on("end", () => child.stdin.end()); process.on("SIGTERM", () => child.kill("SIGTERM")); child.on("exit", (code) => process.exit(code ?? 1));',
      ].join('\\n'));
      fs.chmodSync(wrapper,0o755);
      cfg.instances.late={driver:'grokAgent',displayName:'Late refusal fixture',environment:{...ready,FAKE_ACP_MODE:'gated-result:text',FAKE_ACP_PROMPT_GATE:path.join(data,'prompt-gate')},config:{cli:wrapper,fullAuto:true}};
      fs.writeFileSync(file,JSON.stringify(cfg));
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

  it("the lock is held past the owed write's 30 s while a later send joins: the steer still reaches the engine first and is not failed", async () => {
    const bot = await newBot("P6bOwedOrder", "late");
    const route = `/api/bots/${bot.id}/messages`;
    const ownerText = "p6b owner words running", steerText = "p6b steer words owed", laterText = "p6b later words sent after";
    const steerSend = "send-p6b-owed-steer", laterSend = "send-p6b-owed-later";
    const has = (r: { params: string }, text: string) => r.params.includes(text);
    // the owner turn holds at the prompt gate
    const sent = await api("POST", route, { text: ownerText, sendId: "send-p6b-owed-owner" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(() => lines(engineLog()).filter((r) => r.method === "session/prompt" && has(r, ownerText)).length, { timeout: 30_000 }).toBe(1);
    // S is steered in; the engine says nothing within the steer wait, so S is unconfirmed with its line written
    const sentAt = Date.now();
    const state: string[] = [];
    const note = (what: string) => {
      const s = sendRow(steerSend), l = sendRow(laterSend);
      state.push(`${Date.now() - sentAt}ms ${what} steer=${s?.status}${s?.messageId ? "+line" : ""} later=${l?.status ?? "none"}`);
    };
    const steered = await api("POST", route, { text: steerText, sendId: steerSend });
    note("steer-reply");
    expect({ reply: steered.status, status: sendRow(steerSend)?.status, line: Boolean(sendRow(steerSend)?.messageId) }, state.join(" | ")).toEqual({ reply: 202, status: "unconfirmed", line: true });
    expect(Date.now() - sentAt, "the steer reply came after the late refusal").toBeLessThan(LATE_REFUSAL_MS - 1_500);
    // another writer takes the lock BEFORE the late refusal comes
    writeFileSync(join(hold(), "go"), "");
    expect(await until(() => existsSync(join(hold(), "held")), 3_000), "the holder never took the lock").toBe(true);
    note("lock-held");
    expect(lines(refusalLog()), "the refusal came before the lock was held").toHaveLength(0);
    // the late refusal comes: its write meets the lock, so the answer is owed and waits in the owner write line
    expect(await until(() => lines(refusalLog()).length === 1, LATE_REFUSAL_MS + 5_000), "the engine never refused the steer").toBe(true);
    const refusedAt = Date.now();
    note("late-refusal");
    // a later send joins the line while the lock stays held (its own 30 s starts now, after the owed write's)
    await sleep(10_000);
    note("later-send");
    const later = api("POST", route, { text: laterText, sendId: laterSend });
    // the owed write runs out once and goes back in line, behind the later send
    expect(await until(() => serverLog().includes(OWED_RAN_OUT), LINE_MS + 15_000), `the owed write never ran out: ${state.join(" | ")}`).toBe(true);
    note("owed-ran-out");
    expect(Date.now() - refusedAt, "the owed write ran out after the later send's own line wait").toBeLessThan(10_000 + LINE_MS);
    const engineBefore = lines(engineLog()).length;
    // the lock is released before the later send's own 30 s ends
    writeFileSync(join(hold(), "let"), "");
    expect(await until(() => existsSync(join(hold(), "gone")), 5_000), "the holder never let go").toBe(true);
    note("lock-released");
    const laterReply = await later;
    note("later-reply");
    expect(laterReply.status, `${JSON.stringify(laterReply.body)} ${state.join(" | ")}`).toBe(202);
    expect(await until(() => sendRow(steerSend)?.status !== "unconfirmed", 10_000), `the owed answer never landed: ${state.join(" | ")}`).toBe(true);
    note("owed-landed");
    await sleep(1_500);
    note("before-gate");
    // the owner turn ends; whatever is waiting runs
    writeFileSync(promptGate(), "go");
    const after = () => lines(engineLog()).slice(engineBefore).filter((r) => has(r, steerText) || has(r, laterText));
    await expect.poll(() => after().some((r) => has(r, laterText)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => settled(bot.id), { timeout: 60_000 }).toBe(true);
    await sleep(1_000);
    note("settled");
    console.log(`P6B-ORDER-STATE ${state.join(" | ")}`);
    const next = after()[0];
    const nextText = next?.params ?? "";
    const thread = await messages(bot.threadId);
    const steerLine = thread.find((m) => m.role === "user" && m.text === steerText);
    const outcome = {
      nextHasSteer: nextText.includes(steerText),
      steerBeforeLater: nextText.includes(steerText) && (!nextText.includes(laterText) || nextText.indexOf(steerText) < nextText.indexOf(laterText)),
      steerFailed: sendRow(steerSend)?.status === "failed" || sendRow(steerSend)?.notice === "lateRefused",
      steerShown: Boolean(steerLine),
    };
    console.log(`P6B-ORDER ${JSON.stringify(outcome)} next=${next?.method} engine=${JSON.stringify(after().map((r) => `${r.method}:${has(r, steerText) ? "S" : ""}${has(r, laterText) ? "L" : ""}`))}`);
    expect(outcome, `${state.join(" | ")}\n${await dump(bot.threadId)}`).toEqual({ nextHasSteer: true, steerBeforeLater: true, steerFailed: false, steerShown: true });
  }, 240_000);
});
