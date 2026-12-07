// 1.0.25 heldrebuild r6 (ASTRA :15809 High at index.ts:20210, W1): the invocation pre-check (assertProofsCurrent, memory/fresh-replay-session.ts:114)
// also runs for an UNPROVEN send (POST with no desktop or phone proof: origin "unproven", run unattended; index.ts:40823-40835, its attempt
// batch at :16406). The unproven question waits at its send, a revoke lands (refused at the send fence for its audience, held for its
// rebuild), the rebuild's setup is held at its session reset and there the owner reacts to the earlier unproven line the rebuild replays
// (its row is rewritten: the proof captured before the await is stale at invocation). The stale proof is never committed and never sealed:
// the pre-check refuses it for the next rebuild, which is written once and answered, with no error card.
// (On 865d2bb34e the invocation gate sealed it: a raw "error: SEND_REPLAY_CHANGED" card, nothing written, no answer.)
// Real server (launchVerificationServer) + the fixture engine (fake-late-terminal-driver); lines go in through POST /api/bots/:id/messages.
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
const INSTANCE = "qsunp";
const sendHold = (n: number) => join(fixture.info.dataDir, `${INSTANCE}-hold-${n}`);
const resetHold = (n: number) => join(fixture.info.dataDir, `${INSTANCE}-reset-${n}`);
const dump = (): Array<Record<string, any>> => {
  const file = join(fixture.info.dataDir, `${INSTANCE}-dump`);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
// no desktop or phone proof: the route takes it as an unproven send
const unproven = async (path: string, body: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];

describe.skipIf(process.platform === "win32")("an unproven send whose replay proof goes stale during its rebuild's setup is refused for a rebuild, never committed on the stale proof", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const driver=makeLateTerminalDriver();
      // every sendTurn waits for <HOLD_PREFIX><n> (after the invocation), every resetSession for <HOLD_RESET><n> (setup, before it)
      const hold=async base=>{fs.writeFileSync(base+'.waiting','');await new Promise(resolve=>{const poll=setInterval(()=>{if(!fs.existsSync(base))return;clearInterval(poll);resolve();},20);});};
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        if(!input.environment.HOLD_PREFIX)return instance;
        const send=instance.adapter.sendTurn.bind(instance.adapter); let n=0;
        instance.adapter.sendTurn=async turn=>{await hold(path.join(process.env.MURAGE_DATA_DIR,input.environment.HOLD_PREFIX+(++n)));return send(turn);};
        const reset=instance.adapter.resetSession.bind(instance.adapter); let r=0;
        instance.adapter.resetSession=async (...args)=>{await hold(path.join(process.env.MURAGE_DATA_DIR,input.environment.HOLD_RESET+(++r)));return reset(...args);};
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const dir=process.env.MURAGE_DATA_DIR;
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.${INSTANCE}={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:'${INSTANCE}-hold-',HOLD_RESET:'${INSTANCE}-reset-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_STEER:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,'${INSTANCE}-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("an unproven question, refused once and its replay changed again while its rebuild's setup is held before invocation, is rebuilt and answered, never sealed", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Unproven stale at invocation", modelSelection: { instanceId: INSTANCE, model: "late-1" } })).body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const question = "the unproven question whose setup goes stale";
    // every wait is let through; a setup held at its session reset while `armed` first gets the replay change (its replay proof is then stale)
    let earlierId = "";
    let sends = 0, resets = 0, armed = false, revokedInSetup = 0, pumping = false, heldSend = 0;
    const pump = setInterval(async () => {
      if (pumping) return; pumping = true;
      try {
        while (existsSync(`${resetHold(resets + 1)}.waiting`)) {
          if (armed) {
            armed = false;
            // the owner changes the line the unproven rebuild replays (a reaction rewrites the earlier unproven line's row: its replay epoch moves)
            expect((await api("POST", `/api/threads/${bot.threadId}/messages/${earlierId}/reactions`, { emoji: "👍" })).status).toBeLessThan(300);
            revokedInSetup = resets + 1;
          }
          writeFileSync(resetHold(++resets), "");
        }
        while (sends + 1 !== heldSend && existsSync(`${sendHold(sends + 1)}.waiting`)) writeFileSync(sendHold(++sends), "");
      } finally { pumping = false; }
    }, 100);
    // every prompt the engine was given (one per committed write)
    const prompts = () => dump().filter((entry) => entry.prompt === true);
    const errorRows = async () => (await messages(bot.threadId)).filter((m) => m.role === "bot" && m.kind === "activity" && String(m.tool?.name ?? "").startsWith("error:"));
    try {
      // a first answered turn, sent unproven too (the line the unproven rebuild replays)
      const earlier = await unproven(`/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
      expect(earlier.status).toBe(202);
      earlierId = earlier.body.message.id;
      await until(async () => (await messages(bot.threadId)).some((m) => m.role === "bot" && m.text === "Hello from late"), "the first reply");
      await until(async () => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body.task?.busy === false, "the thread idle");
      const promptsBefore = prompts().length;
      // the unproven question waits at its send; a revoke lands; it is let through (refused before its write, held for its rebuild)
      heldSend = sends + 1;
      const sent = await unproven(`/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: question });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await until(() => existsSync(`${sendHold(heldSend)}.waiting`), "the unproven question waiting to be written");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { section: `Revoke before the ${INSTANCE} submission` })).status).toBeLessThan(300);
      const resetsBefore = resets;
      armed = true; heldSend = 0;
      await until(async () => !armed && (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body.task?.busy === false, "the turn settled", 90_000);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      // the replay changed in the rebuild's setup, at its session reset (before that rebuild invoked the engine)
      expect(revokedInSetup).toBeGreaterThan(resetsBefore);
      // never committed on the stale proof, never sealed: one write (the rebuild after the pre-check's refusal), answered, no raw error card
      expect({ written: prompts().length - promptsBefore, errors: (await errorRows()).map((m) => m.tool?.name) }).toEqual({ written: 1, errors: [] });
      expect((await messages(bot.threadId)).filter((m) => m.role === "bot" && m.text === "Hello from late")).toHaveLength(2);
    } finally {
      clearInterval(pump);
      console.info(`[qsunp] sends=${sends} resets=${resets} revokedInSetup=${revokedInSetup} rows=${JSON.stringify((await messages(bot.threadId).catch(() => [])).map((m) => [m.role, m.kind, m.tool?.name, String(m.text ?? "").slice(0, 50)]))}`);
    }
  }, 240_000);
});
