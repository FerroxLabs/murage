// 1.0.25 heldrebuild r6 (ASTRA :15809 High at index.ts:20211-20215, W2): a backup resend after an engine limit spends a SINGLE-USE
// authorization: dispatchSpendTurn claims it (claimOwnerLimitDispatch) before the invocation fence runs. If the invocation pre-check
// (assertProofsCurrent) then refuses a replay proof that went stale in the resend's setup, that refusal must never be handed to a rebuild:
// the rebuild could not claim the consumed authorization again. The owner's question goes to an engine at its limit, the owner answers
// the engine card with the backup (the explicit application: its resend carries the single-use authorization), the backup resend's
// setup is held at its session reset and there the owner reacts to a line it replays (stale proof at invocation). The turn ends with a
// refusal row or the question answered once by the backup, never neither, never written twice. (On 7cc35c9dd9 the pre-check handed the
// refusal to a rebuild whose second claim was refused: nothing written, no row. 865d2bb34e had no pre-check: sealed, a refusal row.)
// Real server (launchVerificationServer) + fake engines (fake-claude-cli at its limit, fake-late-terminal-driver as the backup); lines go
// in through POST /api/bots/:id/messages, the card is answered through POST /api/threads/:id/respond.
import { displayedLimitOptionIndex } from "./testing/approval-card.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// the lineage wall-clock budget is switched off in the server (a cold turn on a loaded host would otherwise reset; sl-ik-api.test.ts)
const LINEAGE_ALLOWANCE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "memory", "lineage-allowance.ts")).href;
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
const INSTANCE = "qsbak";
const sendHold = (n: number) => join(fixture.info.dataDir, `${INSTANCE}-hold-${n}`);
const resetHold = (n: number) => join(fixture.info.dataDir, `${INSTANCE}-reset-${n}`);
const dump = (): Array<Record<string, any>> => {
  const file = join(fixture.info.dataDir, `${INSTANCE}-dump`);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];

describe.skipIf(process.platform === "win32")("a backup resend whose replay proof goes stale in its setup never hands its consumed authorization to a rebuild", () => {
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
      (await import(${JSON.stringify(LINEAGE_ALLOWANCE)})).setLineageTimeBudgetForTest(null);
      const dir=process.env.MURAGE_DATA_DIR;
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const v=cfg.instances.verification;
      cfg.instances.limited={...v,displayName:'Limited fixture',environment:{...(v.environment||{}),FAKE_CLAUDE_MODE:'api-error',FAKE_CLAUDE_API_ERROR:'Claude AI usage limit reached|'+(Math.floor(Date.now()/1000)+7200)}};
      cfg.instances.${INSTANCE}={driver:'fakeLateTerminal',environment:{HOLD_PREFIX:'${INSTANCE}-hold-',HOLD_RESET:'${INSTANCE}-reset-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_STEER:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,'${INSTANCE}-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("the owner's question, moved to the backup from the engine card and its replay changed while the backup's setup is held, ends refused or answered once, never neither", async () => {
    // a model the fixture Claude lists (sl-ik-api.test.ts reads it from /api/instances)
    const claudeModel = "claude-sonnet-5-5";
    const backup = { instanceId: INSTANCE, model: "late-1" };
    const bot = (await api("POST", "/api/bots", { name: "Backup stale at invocation", modelSelection: backup })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const question = "the question the backup takes over";
    // every wait is let through; a setup held at its session reset while `armed` first gets the replay change (its replay proof is then stale)
    let sends = 0, resets = 0, armed = false, revokedInSetup = 0, pumping = false;
    const pump = setInterval(async () => {
      if (pumping) return; pumping = true;
      try {
        while (existsSync(`${resetHold(resets + 1)}.waiting`)) {
          if (armed) {
            armed = false;
            // the owner changes a line the backup resend replays (a reaction rewrites its row: the thread's replay epoch moves)
            const replayed = (await messages(bot.threadId)).find((m) => m.role === "user" && m.text === "an earlier question");
            expect((await api("POST", `/api/threads/${bot.threadId}/messages/${replayed.id}/reactions`, { emoji: "👍" })).status).toBeLessThan(300);
            revokedInSetup = resets + 1;
          }
          writeFileSync(resetHold(++resets), "");
        }
        while (existsSync(`${sendHold(sends + 1)}.waiting`)) writeFileSync(sendHold(++sends), "");
      } finally { pumping = false; }
    }, 100);
    // a line written as the line a frame answers: after the reply marker, else after the preamble (remembered context may quote it; not a write)
    const answers = (frame: string, line: string) => (frame.includes("[Now reply to the user's latest message:]") ? frame.split("[Now reply to the user's latest message:]") : frame.split("</where-i-belong>")).at(-1)!.includes(line);
    const written = () => dump().filter((entry) => entry.prompt === true && answers(String(entry.frame ?? ""), question)).length;
    // error rows after the backup took over (the engine at its limit ends its own turn with one before that line)
    const errorRows = async () => {
      const rows = await messages(bot.threadId);
      const tookOver = rows.findIndex((m) => m.role === "bot" && m.kind === "activity" && / took over until it resets$/.test(String(m.tool?.name ?? "")));
      expect(tookOver).toBeGreaterThanOrEqual(0);
      const refused = "fakeLateTerminal could not start, so it did not take over. Your message was not sent to it.";
      return rows.slice(tookOver + 1).filter((m) => m.role === "bot" && m.kind === "activity"
        && (String(m.tool?.name ?? "").startsWith("error:") || m.tool?.name === refused)).map((m) => {
        expect(m.tool).toMatchObject({ name: refused, ok: false });
        return m.tool.name as string;
      });
    };
    const idle = async () => (await api("GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).body.task?.busy === false;
    try {
      // a first answered turn on the backup engine (the line its resend replays), then the chat moves to the engine at its limit
      const first = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "an earlier question" });
      expect(first.status, JSON.stringify(first.body)).toBe(202);
      await until(async () => (await messages(bot.threadId)).some((m) => m.role === "bot" && m.text === "Hello from late"), "the first reply");
      await until(idle, "the thread idle");
      const limited = { instanceId: "limited", model: claudeModel };
      const moved = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: limited });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: limited })).status).toBe(200);
      // the question hits the limit: the owner answers the engine card with the backup (a single-use authorization for its resend)
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: question })).status).toBe(202);
      await until(async () => (await messages(bot.threadId)).some((m) => m.card?.tool === "murage_limit_offer"), "the engine card");
      await until(idle, "the limited turn ended");
      const card = (await messages(bot.threadId)).find((m) => m.card?.tool === "murage_limit_offer")!.card;
      const index = displayedLimitOptionIndex(card, INSTANCE);
      // the backup resend's setup reset is where the replay changes
      const resetsBefore = resets;
      armed = true;
      const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, limitOptionIndex: index });
      expect(answered, JSON.stringify(answered.body)).toMatchObject({ status: 200, body: { outcome: "switched" } });
      await until(async () => !armed && await idle(), "the backup resend settled", 90_000);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(revokedInSetup, "the replay changed in the backup resend's setup").toBeGreaterThan(resetsBefore);
      // never neither, never the consumed authorization spent twice: refused (a refusal row, nothing written) or answered once
      const end = { written: written(), errors: await errorRows() };
      const outcome = end.written === 1 && end.errors.length === 0 ? "answered once" : end.written === 0 && end.errors.length === 1 ? "refused" : `neither ${JSON.stringify(end)}`;
      expect(outcome).toMatch(/^(answered once|refused)$/);
      expect(end).toEqual({ written: 0, errors: ["fakeLateTerminal could not start, so it did not take over. Your message was not sent to it."] });
    } finally {
      clearInterval(pump);
      console.info(`[qsbak] sends=${sends} resets=${resets} revokedInSetup=${revokedInSetup} rows=${JSON.stringify((await messages(bot.threadId).catch(() => [])).map((m) => [m.role, m.kind, m.tool?.name, String(m.text ?? "").slice(0, 60)]))}`);
    }
  }, 240_000);
});
