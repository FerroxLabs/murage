// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The engine acknowledges a steer during setup. Setup then fails, a second writer blocks the put-back,
// and the fixture is killed. Boot preserves the one line and shows uncertainty without replaying it.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog } from "./testing/lock-after-commit.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// holds the write lock from "go" until "let" (at most 30 s)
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
const hold = () => join(data(), "sl5-boot-hold");
const rpcLog = () => join(data(), "boot-rpc.jsonl");
const acceptGate = () => join(data(), "sl5-accept");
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
  try { return db.prepare("SELECT status FROM owner_sends WHERE send_id=?").get(sendId) as { status: string } | undefined; } finally { db.close(); }
};
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method?: string; params?: unknown });
const prompts = (text: string) => lines(rpcLog()).filter((r) => r.method === "session/prompt" && JSON.stringify(r.params ?? null).includes(text)).length;

posixOnly("a crash interrupts an unstamped steer's outcome", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 49_300, span: 900 }, readyTimeoutMs: 90_000,
      instrumentationSource: `${LOCK_AFTER_COMMIT_SOURCE}
      process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
      const fs=await import('node:fs');const path=await import('node:path');
      const data=process.env.MURAGE_DATA_DIR;const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const ready={FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized'};
      // the engine takes every interject (answers "queued" and echoes it); the owner turn carries __fixture_cancel_ack__ (held, "cancelled" on Stop)
      cfg.instances.bootRequeue={driver:'grokAgent',displayName:'Boot requeue',environment:{...ready,FAKE_ACP_INTERJECT:'fallback',FAKE_ACP_LATE_ECHO_MS:'300',FAKE_ACP_RPC_FULL_LOG:path.join(data,'boot-rpc.jsonl')},config:{cli:${JSON.stringify(FAKE_ACP)},fullAuto:true}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      // armed by the test: when the server reads the steers of the turn that ended, right before the transaction that puts one back, the holder takes the lock first
      const {DatabaseSync}=await import('node:sqlite');const prepare=DatabaseSync.prototype.prepare;const dir=path.join(data,'sl5-boot-hold');let fired=false;
      const nap=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
      DatabaseSync.prototype.prepare=function(sql,...rest){
        if(!fired&&typeof sql==='string'&&sql.startsWith("SELECT * FROM owner_sends WHERE thread_id=? AND status IN ('dispatched',")&&fs.existsSync(path.join(dir,'arm'))){
          fired=true;fs.writeFileSync(path.join(dir,'go'),String(Date.now()));
          for(const end=Date.now()+10000;Date.now()<end&&!fs.existsSync(path.join(dir,'held'));)nap(5);
        }
        return prepare.call(this,sql,...rest);
      };
      const exec=DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec=function(sql,...rest){
        if(!fired&&sql==='BEGIN IMMEDIATE'&&(
          fs.existsSync(path.join(dir,'arm'))&&new Error().stack.includes('holdFollowUp') ||
          fs.existsSync(path.join(dir,'arm-line'))&&new Error().stack.includes('settleWithLine'))){
          fired=true;fs.writeFileSync(path.join(dir,'go'),String(Date.now()));
          for(const end=Date.now()+10000;Date.now()<end&&!fs.existsSync(path.join(dir,'held'));)nap(5);
        }
        return exec.call(this,sql,...rest);
      };
      globalThis.__sl5HoldReceipt=resume=>{
        const delay=path.join(dir,'delay-line');
        if(!fs.existsSync(delay))return false;
        fs.rmSync(delay);
        const wait=setInterval(()=>{
          if(!fs.existsSync(path.join(dir,'commit-line')))return;
          clearInterval(wait);
          resume();
        },20);
        wait.unref();
        return true;
      };
      // the direct turn holds at its acceptance while the gate file exists; released with "fail" it throws there (its setup failed)
      globalThis.__sl5Accept=async()=>{
        const gate=path.join(data,'sl5-accept');
        if(!fs.existsSync(gate))return;
        fs.writeFileSync(gate+'.waiting','');
        while(!fs.existsSync(gate+'.released'))await new Promise(resolve=>setTimeout(resolve,10));
        fs.rmSync(gate,{force:true});
        if(fs.readFileSync(gate+'.released','utf8')==='fail')throw new Error('sl5: the turn setup failed at its acceptance');
      };
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        if(!url.endsWith('/server/index.ts'))return next(url,context);
        let source=fs.readFileSync(new URL(url),'utf8');
        const at='}, recordHandOver(threadId, dispatchClaimId, instance.adapter)).finally(acceptedNow);';
        if(source.split(at).length!==2)throw Error('sl5 fixture anchor moved');
        source=source.replace(at,'}, async (accepted, record) => { acceptedNow(); await globalThis.__sl5Accept(); return recordHandOver(threadId, dispatchClaimId, instance.adapter)(accepted, record); }).finally(acceptedNow);');
        const writer='function inOwnerLineUntilDone(what: string, write: () => void, done: () => void = () => {}): void {';
        source=source.replace(writer,writer+
          ' if (what === "steer line" && globalThis.__sl5HoldReceipt(() => inOwnerLineUntilDone(what, write, done))) return;');
        return {format:'module-typescript',shortCircuit:true,source};
      }});
    ` });
    mkdirSync(hold(), { recursive: true });
    lock = spawn(process.execPath, ["-e", HOLDER, join(data(), "messages.db"), hold()], { stdio: "ignore" });
    await signIn();
  }, 120_000);
  afterAll(async () => {
    if (!fixture) return;
    writeFileSync(join(hold(), "let"), "");
    if (lock && lock.exitCode === null) await waitForExit(lock, { signal: "SIGKILL" });
    await fixture.close();
  });

  it("shows uncertainty after restart when the steer was accepted but its turn never committed", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "bootRequeue").models.options;
    const created = await api("POST", "/api/bots", { name: "Sl5BootRequeue", modelSelection: { instanceId: "bootRequeue", model: models[0].id } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const route = `/api/bots/${bot.id}/messages`;
    const ownerText = "sl5 r4 boot owner turn __fixture_cancel_ack__", steerText = "sl5 r4 boot steer words", steerSend = "send-sl5-r4-boot-steer";
    // a first turn runs to its end, so the thread has a session the next turn's steers can go into
    expect((await api("POST", route, { text: "sl5 r4 boot first turn", sendId: "send-sl5-r4-boot-first" })).status).toBe(202);
    await expect.poll(() => prompts("sl5 r4 boot first turn"), { timeout: 30_000 }).toBe(1);
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    // the owner turn reaches the engine and holds at its acceptance (no turn named yet)
    writeFileSync(acceptGate(), "");
    expect((await api("POST", route, { text: ownerText, sendId: "send-sl5-r4-boot-owner" })).status).toBe(202);
    await expect.poll(() => existsSync(acceptGate() + ".waiting"), { timeout: 30_000 }).toBe(true);
    // S is steered in and taken: its line names no turn
    const steered = await api("POST", route, { text: steerText, sendId: steerSend });
    const taken = { reply: steered.status, row: sendRow(steerSend)?.status, dispatchedIn: (await messages(bot.threadId)).find((m) => m.role === "user" && m.text === steerText)?.dispatchedIn ?? null };
    // the setup fails at the acceptance; its put-back of S meets the second writer's lock
    writeFileSync(join(hold(), "arm"), "");
    writeFileSync(acceptGate() + ".released", "fail");
    const locked = await expect.poll(() => existsSync(join(hold(), "held")), { timeout: 20_000 }).toBe(true).then(() => true, () => false);
    await sleep(1_500);
    // Murage dies while the move is owed (no shutdown step runs), the lock goes, and the same server starts again
    rmSync(join(hold(), "arm"), { force: true });
    await waitForExit(fixture.child, { signal: "SIGKILL" });
    const beforeRestart = sendRow(steerSend)?.status;
    writeFileSync(join(hold(), "let"), "");
    if (locked) { for (const end = Date.now() + 10_000; Date.now() < end && !existsSync(join(hold(), "gone")); await sleep(20)); }
    else if (lock && lock.exitCode === null) await waitForExit(lock, { signal: "SIGKILL" });
    await fixture.restart();
    await signIn();
    for (const end = Date.now() + 15_000; Date.now() < end && prompts(steerText) === 0; await sleep(50));
    await sleep(3_000);
    const outcome = { taken, locked, beforeRestart, afterBoot: sendRow(steerSend)?.status,
      lines: (await messages(bot.threadId)).filter((m) => m.role === "user" && m.text === steerText).map((m) => m.steerUnconfirmed),
      cards: (await api("GET", "/api/bots")).body.pendingSends?.[bot.threadId]?.map((card: any) => [card.text, card.state, card.notice]) ?? [],
      prompts: prompts(steerText) };
    expect(outcome, `${JSON.stringify(steered.body)}\n${await dump(bot.threadId)}`).toEqual({ taken: { reply: 202, row: "delivered", dispatchedIn: null },
      locked: true, beforeRestart: "delivered", afterBoot: "refused", lines: [true], cards: [[steerText, "refused", "notConfirmed"]], prompts: 0 });
  }, 240_000);

  it("binds an owed steer to the setup it reached before a crash at its receipt commit", async () => {
    if (lock && lock.exitCode === null && lock.signalCode === null) await waitForExit(lock, { signal: "SIGKILL" });
    for (const name of ["go", "held", "let", "gone"]) rmSync(join(hold(), name), { force: true });
    for (const name of [".waiting", ".released"]) rmSync(acceptGate() + name, { force: true });
    lock = spawn(process.execPath, ["-e", HOLDER, join(data(), "messages.db"), hold()], { stdio: "ignore" });
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "bootRequeue").models.options;
    const made = await api("POST", "/api/bots", { name: "Receiving turn fixture", modelSelection: { instanceId: "bootRequeue", model: models[0].id } });
    expect(made.status).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const route = `/api/bots/${bot.id}/messages`, steerSend = "fixture-setup-owed", ownerSend = "fixture-setup-anchor";
    const ownerText = "Owner input held during acceptance __fixture_cancel_ack__", steerText = "Steer taken by that setup";
    expect((await api("POST", route, { text: "Warm the fixture session" })).status).toBe(202);
    await expect.poll(() => prompts("Warm the fixture session"), { timeout: 30_000 }).toBe(1);
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    writeFileSync(acceptGate(), "");
    expect((await api("POST", route, { text: ownerText, sendId: ownerSend })).status).toBe(202);
    await expect.poll(() => existsSync(acceptGate() + ".waiting"), { timeout: 30_000 }).toBe(true);
    writeFileSync(join(hold(), "arm-line"), "");
    writeFileSync(join(hold(), "delay-line"), "");
    const steered = await api("POST", route, { text: steerText, sendId: steerSend });
    expect(existsSync(join(hold(), "held"))).toBe(true);
    writeFileSync(join(hold(), "let"), "");
    writeFileSync(acceptGate() + ".released", "accept");
    const bindings = (id: string) => {
      const db = new DatabaseSync(join(data(), "messages.db"), { readOnly: true });
      try {
        return db.prepare("SELECT json_extract(json,'$.dispatchedIn') AS turnId FROM messages WHERE thread_id=? AND role='user' AND json_extract(json,'$.sendId')=?")
          .all(bot.threadId, id).map(row => row.turnId);
      } finally { db.close(); }
    };
    await expect.poll(() => bindings(ownerSend), { timeout: 30_000 }).toEqual([expect.any(String)]);
    const acceptingTurn = bindings(ownerSend);
    armLockAfterCommit(data(), "UPDATE owner_sends SET status=\\?,message_id=\\? WHERE seq=\\?", -1, "steer-receipt", "settleWithLine");
    await sleep(100);
    writeFileSync(join(hold(), "commit-line"), "");
    for (const end = Date.now() + 8_000; Date.now() < end && fixture.child.signalCode !== "SIGKILL";) await sleep(50);
    const cutAtReceipt = lockAfterCommitLog(data()).includes("killed steer-receipt");
    if (fixture.child.signalCode !== "SIGKILL") await waitForExit(fixture.child, { signal: "SIGKILL" });
    rmSync(join(data(), "lock-after-commit.json"), { force: true });
    rmSync(join(hold(), "arm-line"), { force: true });
    await fixture.restart();
    await signIn();
    await expect.poll(() => settled(bot.id), { timeout: 30_000 }).toBe(true);
    // the turn that took it died with Murage: the line names that turn and says that the bot may not have got it
    expect({ reply: steered.status, status: sendRow(steerSend)?.status, bindings: bindings(steerSend), prompts: prompts(steerText) })
      .toEqual({ reply: 202, status: "unconfirmed", bindings: acceptingTurn, prompts: 0 });
    expect(cutAtReceipt).toBe(true);
  }, 240_000);
});
