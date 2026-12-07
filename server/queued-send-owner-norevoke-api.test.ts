// 1.0.25 heldrebuild (MAIN-RULING 2026-12-05T09:44:56Z): the owner's own direct turn is asked the send-replay checks again, so a revoke
// refuses it before the write and it is rebuilt (queued-send-held-rebuild-api.test.ts). Two more owner turns, both with NO revoke, in both
// places the send can wait (setup: before the engine took the turn; late: at the session gate before the late write):
//   plain:   nothing changes while it waits: it is NOT refused and NOT rebuilt (one engine turn, the question written once, answered once).
//   steered: the owner's own line is steered into it while it waits: the question still reaches the engine once as the line it answers,
//            before the steered line (on 865d2bb34e it never reached the engine: the persistence gate sealed it on SEND_REPLAY_CHANGED).
// Real server (launchVerificationServer) + the fixture engine with steering (FAKE_LATE_STEER); lines go in through POST /api/bots/:id/messages.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const until = async (probe: () => boolean | Promise<boolean>, what: string, timeoutMs = 60_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`${what} never happened.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};
// one engine instance per case: the setup hold count is per instance
type Row = { id: "setup" | "late"; instance: string; steer: boolean };
const ROWS: Row[] = [{ id: "setup", instance: "qsheld", steer: false }, { id: "late", instance: "qslate", steer: false },
  { id: "setup", instance: "qsheldsteer", steer: true }, { id: "late", instance: "qslatesteer", steer: true }];
const holdFile = (row: Row, n: number) => row.id === "late" ? join(fixture.info.dataDir, `${row.instance}-gate`) : join(fixture.info.dataDir, `${row.instance}-hold-${n}`);
/** the send is waiting: at the engine's hold point (setup), or at its session gate before the late write (late; the gate is taken again per send) */
const waiting = (row: Row, n: number) => existsSync(`${holdFile(row, n)}.waiting`);
const dump = (row: Row): Array<Record<string, any>> => {
  const file = join(fixture.info.dataDir, `${row.instance}-dump`);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
/** lets the n-th send of the instance through once it waits at its hold point, landing a revoke on the bot first when asked */
const pass = async (row: Row, n: number, botId?: string, revoke?: string) => {
  await until(() => waiting(row, n), `send ${n} at the hold point`);
  if (botId && revoke) expect((await api("PATCH", `/api/bots/${botId}`, { section: revoke })).status).toBeLessThan(300);
  writeFileSync(holdFile(row, n), "");
};

describe.skipIf(process.platform === "win32")("the owner's own turn with no revoke is sent as built: not refused, not rebuilt", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const driver=makeLateTerminalDriver();
      // every sendTurn of the instance waits, after its prompt was built and before the engine submits it, for <prefix><n>
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        if(!input.environment.HOLD_PREFIX)return instance;
        const send=instance.adapter.sendTurn.bind(instance.adapter); let n=0;
        instance.adapter.sendTurn=async turn=>{
          const base=path.join(process.env.MURAGE_DATA_DIR,input.environment.HOLD_PREFIX+(++n));
          fs.writeFileSync(base+'.waiting',turn.threadId);
          await new Promise(resolve=>{const poll=setInterval(()=>{if(!fs.existsSync(base))return;clearInterval(poll);resolve();},20);});
          return send(turn);
        };
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const dir=process.env.MURAGE_DATA_DIR;
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      for(const late of ['qslate','qslatesteer'])cfg.instances[late]={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_GATE_EACH:'1',FAKE_LATE_SESSION:'1',FAKE_LATE_SESSION_GATE:path.join(dir,late+'-gate'),FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_STEER:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,late+'-dump')}};
      for(const held of ['qsheld','qsheldsteer'])cfg.instances[held]={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:held+'-hold-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_STEER:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,held+'-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  for (const row of ROWS) it(`${row.id} ${row.steer ? "steered" : "plain"}: the owner's question, no revoke, is written once as the line it answers`, async () => {
    const steer = row.steer;
    const bot = (await api("POST", "/api/bots", { name: `Owner ${steer ? "steer" : "plain"} ${row.id}`, modelSelection: { instanceId: row.instance, model: "late-1" } })).body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const typed = `typed into the owner's turn ${row.id}`, question = `the owner's question sent as built ${row.id} ${steer}`;
    // this thread's engine entries; a turn start is the entry the engine writes before its fence, a prompt is written only past it
    const entries = () => dump(row).filter((entry) => entry.threadId === bot.threadId);
    const asked = (line: string) => entries().filter((entry) => entry.prompt === true && String(entry.frame ?? "").trimEnd().endsWith(line)).length;
    const turnStarts = () => entries().filter((entry) => entry.turnId && !entry.prompt && !entry.steered && !entry.tool).length;
    const replies = async () => (await messages(bot.threadId)).filter((m) => m.role === "bot" && m.text === "Hello from late").length;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" })).status).toBe(202);
    await pass(row, 1);
    await until(async () => (await replies()) === 1, "the first reply");
    await until(async () => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body.task?.busy === false, "the thread idle");
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: question })).status).toBe(202);
    await until(() => waiting(row, 2), "the question waiting to be written");
    if (steer) {
      const steered = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: typed });
      expect(steered.status, JSON.stringify(steered.body)).toBe(202);
      expect(steered.body.steered, JSON.stringify(steered.body)).toBe(true);
    }
    // no revoke: the send is let through as it is; any later send is let through too, so a refusal shows as another engine turn, never a hang
    await pass(row, 2);
    let released = 2;
    const pump = setInterval(() => {
      if (row.id === "late") { if (waiting(row, 0) && !existsSync(holdFile(row, 0))) writeFileSync(holdFile(row, 0), ""); return; }
      while (waiting(row, released + 1)) writeFileSync(holdFile(row, ++released), "");
    }, 100);
    try {
      await expect.poll(() => asked(question), { timeout: 30_000, interval: 200, message: "the question reached the engine as the line it answers" }).toBe(1);
      if (steer) await expect.poll(() => asked(typed), { timeout: 30_000, interval: 200, message: "the steered line answered after it" }).toBe(1);
      await until(async () => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body.task?.busy === false, "the thread idle again");
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(asked(question), JSON.stringify(entries().map(({ frame, ...rest }) => rest))).toBe(1);
      const shown = await messages(bot.threadId);
      expect(shown.filter((m) => m.role === "user" && m.text === question)).toHaveLength(1);
      expect(shown.filter((m) => /SEND_REPLAY_CHANGED|MEMORY_CONTEXT_REVOKED/.test(String(m.text ?? "")))).toHaveLength(0);
      if (steer) {
        const at = (line: string) => entries().findIndex((entry) => entry.prompt === true && String(entry.frame ?? "").trimEnd().endsWith(line));
        expect(at(question)).toBeLessThan(at(typed));
      } else {
        // not refused, not rebuilt: the question took one engine turn (the earlier question the other), and was answered once
        expect(turnStarts(), JSON.stringify(entries().map(({ frame, ...rest }) => rest))).toBe(2);
        expect(await replies()).toBe(2);
      }
    } finally { clearInterval(pump); }
  }, 240_000);
});
