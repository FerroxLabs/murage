// 1.0.25 heldrebuild (MAIN-RULING 2026-12-05, Astra d1925ecebe High at the persistence gate): the owner's question whose replay proof goes
// stale DURING async setup (after the proof was captured, before the engine is invoked) is refused for its rebuild, never sealed at the
// invocation gate (a raw SEND_REPLAY_CHANGED card, the question never sent). The setup is held where the server awaits the engine before
// invoking it: the memory rebuild's session reset (the fixture engine's resetSession). The question is refused once (the owner's line
// steered in and a revoke while its send waits: held for its rebuild, queued-send-held-rebuild-api.test.ts), its rebuild is held at the
// session reset, and there the owner changes a line the rebuild replays (a reaction rewrites that row; the thread's replay epoch moves, so
// the proof captured before the await is stale at the invocation gate). The question must still reach the engine, exactly once, as the
// line it answers. (On 865d2bb34e the first refusal already sealed the turn: same assertion, the question never written.)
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
const INSTANCE = "qsinv";
const sendHold = (n: number) => join(fixture.info.dataDir, `${INSTANCE}-hold-${n}`);
const resetHold = (n: number) => join(fixture.info.dataDir, `${INSTANCE}-reset-${n}`);
const dump = (): Array<Record<string, any>> => {
  const file = join(fixture.info.dataDir, `${INSTANCE}-dump`);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];

describe.skipIf(process.platform === "win32")("a replay proof that goes stale during setup refuses the turn for its rebuild, never seals it at invocation", () => {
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

  it("the owner's question, refused once and revoked again while its rebuild's setup is held before invocation, reaches the engine once", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Stale at invocation", modelSelection: { instanceId: INSTANCE, model: "late-1" } })).body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const question = "the question whose setup goes stale";
    // every wait is let through; a setup held at its session reset while `armed` first gets the revoke (its replay proof is then stale)
    let sends = 0, resets = 0, armed = false, revokedInSetup = 0, pumping = false, heldSend = 0;
    const pump = setInterval(async () => {
      if (pumping) return; pumping = true;
      try {
        while (existsSync(`${resetHold(resets + 1)}.waiting`)) {
          if (armed) {
            armed = false;
            // the owner changes a line the rebuild replays (a reaction rewrites its row: the thread's replay epoch moves)
            const replayed = (await messages(bot.threadId)).find((m) => m.role === "user" && m.text === "an earlier question");
            expect((await api("POST", `/api/threads/${bot.threadId}/messages/${replayed.id}/reactions`, { emoji: "👍" })).status).toBeLessThan(300);
            revokedInSetup = resets + 1;
          }
          writeFileSync(resetHold(++resets), "");
        }
        while (sends + 1 !== heldSend && existsSync(`${sendHold(sends + 1)}.waiting`)) writeFileSync(sendHold(++sends), "");
      } finally { pumping = false; }
    }, 100);
    // a line written as the line a frame answers: after the reply marker, else after the preamble (remembered context may quote it; not a write)
    const answers = (frame: string, line: string) => (frame.includes("[Now reply to the user's latest message:]") ? frame.split("[Now reply to the user's latest message:]") : frame.split("</where-i-belong>")).at(-1)!.includes(line);
    const written = () => dump().filter((entry) => entry.prompt === true && answers(String(entry.frame ?? ""), question));
    try {
      // a first answered turn
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" })).status).toBe(202);
      await until(async () => (await messages(bot.threadId)).some((m) => m.role === "bot" && m.text === "Hello from late"), "the first reply");
      await until(async () => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body.task?.busy === false, "the thread idle");
      // the question waits at its send; a revoke lands; it is let through (refused before its write, held for its rebuild)
      heldSend = sends + 1;
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: question })).status).toBe(202);
      await until(() => existsSync(`${sendHold(heldSend)}.waiting`), "the question waiting to be written");
      const steered = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "typed into the question's turn" });
      expect(steered.status, JSON.stringify(steered.body)).toBe(202);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { section: `Revoke before the ${INSTANCE} submission` })).status).toBeLessThan(300);
      const resetsBefore = resets;
      armed = true; heldSend = 0;
      await expect.poll(() => written().length, { timeout: 45_000, interval: 200, message: "the question reached the engine" }).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(written()).toHaveLength(1);
      // the second revoke landed in the rebuild's setup, at its session reset (before that rebuild invoked the engine)
      expect(revokedInSetup).toBeGreaterThan(resetsBefore);
      // answered, and so is the line steered into its first attempt (requeued as its own turn); no error card in either
      await until(async () => (await messages(bot.threadId)).filter((m) => m.role === "bot" && m.text === "Hello from late").length === 3, "the question and the steered line answered");
      expect((await messages(bot.threadId)).filter((m) => m.role === "bot" && m.kind === "activity" && String(m.tool?.name ?? "").startsWith("error:"))).toEqual([]);
      // settled: exactly those three answers, and the steered line sent once as the line it answers (never twice, never dropped)
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect((await messages(bot.threadId)).filter((m) => m.role === "bot" && m.text === "Hello from late")).toHaveLength(3);
      expect(dump().filter((entry) => entry.prompt === true && answers(String(entry.frame ?? ""), "typed into the question's turn"))).toHaveLength(1);
    } finally { clearInterval(pump); console.info(`[qsinv] sends=${sends} resets=${resets} revokedInSetup=${revokedInSetup}`); }
  }, 240_000);
});
