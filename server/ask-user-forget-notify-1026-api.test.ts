// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-t2fix (owners: this guard and the notification quote = q1026-t2fix; the REWRITE + HOLD rule = MAIN-RULING :33963; the Forget
// promise = Sean). ROUTE GUARD, not a fix witness: it is green on the base too. The question notification of a card that the bot asks for
// (server/index.ts openAnswerAsSendCard) is sent after queue.present, and quotes the card as shown (round 10). A Settings phrase Forget
// that lands in the await between queue.open and queue.present (saveContinuation) stops the asking turn first (memory/forget-one.ts
// forgetPhraseStopped -> stopFirst), and a card whose turn ended in that await is never shown (decision-question-presentation-missing,
// before the notification). This guard keeps it so through the real server: a bot reply with a ```murage-question fence (the
// assistant-text fold, materialiseQuestionFences), POST /api/memory/action {notes-forget, phrase} and the /api/events frames. If a later
// change shows that card, its notification and the card must still carry no forgotten words. The only fixture point is a one-shot pause
// after saveContinuation in openAnswerAsSendCard, so the Forget lands inside that await. (The ask_user route ends the same way: its
// stopped turn's request is refused, consuming-turn-response.ts denyConsumingHttp.) Made-up words only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const WORDS = "zorblat quintex";
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const askDir = () => join(fixture.info.dataDir, "ask");
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};

beforeAll(async () => {
  // the anchor is the await between queue.open and queue.present in openAnswerAsSendCard (the only saveContinuation of a bound turn's generation)
  const anchor = "await saveContinuation(proof, { threadId, generation: bound.generation });";
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');const {registerHooks}=await import('node:module');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    process.env.MURAGE_MEMCORE='1';
    const anchor=${JSON.stringify(anchor)};
    registerHooks({ load(url, context, nextLoad) {
      if (!url.endsWith('/server/index.ts')) return nextLoad(url, context);
      const loaded=nextLoad(url, context); const source=String(loaded.source);
      if (source.split(anchor).length !== 2) throw new Error('ask-forget fixture anchor changed');
      // one-shot: with ask/pause-save present, the card request waits after its save until the test writes ask/save-go
      return { ...loaded, source: source.replace(anchor, anchor + "{const fs=process.getBuiltinModule('node:fs');const d=process.env.MURAGE_DATA_DIR+'/ask/';if(fs.existsSync(d+'pause-save')){fs.rmSync(d+'pause-save');fs.writeFileSync(d+'saving','');while(!fs.existsSync(d+'save-go'))await new Promise(r=>setTimeout(r,20));}}") };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.text={driver:'fakeAsk',displayName:'Text only',environment:{FAKE_ASK_DIR:askDir}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  mkdirSync(askDir(), { recursive: true });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

describe.skipIf(process.platform === "win32")("route guard: a Settings phrase Forget inside the question card await leaves no words in a card or notification", () => {
  it("a Forget that lands between queue.open and queue.present: no question card or notification carries the forgotten words", async () => {
    const created = await api("POST", "/api/bots", { name: "Notify fixture", modelSelection: { instanceId: "text", model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { notifications: true, computer: "off", browser: false, composio: false })).status).toBe(200);
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      writeFileSync(join(askDir(), "pause-save"), "");
      const fence = JSON.stringify({ questions: [{ question: `Should I keep the ${WORDS} copy?`, options: [{ label: "Yes" }, { label: "No" }] }] });
      writeFileSync(join(askDir(), "reply.txt"), `Before I tidy up:\n\n\`\`\`murage-question\n${fence}\n\`\`\`\n`);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fence__ tidy up" })).status).toBe(202);
      await expect.poll(() => existsSync(join(askDir(), "saving")), { timeout: 15_000 }).toBe(true);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id)?.busy, { timeout: 20_000 }).toBe(false);
      // the owner's Settings phrase Forget (memory/settings.ts: every turn stopped first, then every bot's list and every chat)
      const forgot = await api("POST", "/api/memory/action", { action: "notes-forget", phrase: WORDS, idempotencyKey: `${Date.now()}-notify` });
      writeFileSync(join(askDir(), "save-go"), "");
      expect(forgot.status, `control: the Forget was done (${JSON.stringify(forgot.body)})`).toBe(200);
      // the fenced card settles: shown (a question notification) or not shown (the fold's refusal in the server log)
      const notified = () => stream.frames.filter((frame: any) => frame.kind === "notify" && frame.notification?.botId === bot.id && frame.notification.kind === "question");
      await expect.poll(() => notified().length > 0 || readFileSync(fixture.info.logPath, "utf8").includes("[decision] question fence failed"), { timeout: 15_000 }).toBe(true);
      const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
      expect(JSON.stringify(messages), "control: the bot's fenced reply is in the chat").toContain("murage-question");
      expect(JSON.stringify(messages.filter(message => message.card?.answerAsSend)), "no question card shown carries the forgotten words").not.toContain("quintex");
      expect(JSON.stringify(notified()), "no question notification carries the forgotten words").not.toContain("quintex");
    } finally { stream.close(); }
  }, 60_000);
});
