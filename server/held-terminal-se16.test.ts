// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE16 (1.0.26): the sibling held-item refusals of SE03 ("needs its original conversation authority", card off the branch,
// work-card item, audience changed) were parked with internal words and a Retry continuation that re-ran the same check forever. Now each
// is terminal like an ended run: no Retry (the retry route refuses it), plain words, and the owner's Dismiss clears the row. One row per
// site of SITES.md, each driven through the owner's real Retry (POST .../retry runs walkHeldContinuations) on a real server; the seam
// only seeds the held item in the shape its holder writes (no plain API seeds one) and reads the queue row back. Site B forks the
// conversation with the real edit route.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { writeWhole } from "./testing/whole-file.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
const href = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
const lines = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8").split("\n").filter(Boolean) : [];
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
let seq = 0;
const seam = async (op: string, ...args: unknown[]): Promise<any> => {
  const id = `${op}-${++seq}`;
  writeWhole(at(`seam-cmd-${id}`), JSON.stringify({ id, op, args }));
  let answer: any;
  for (const end = Date.now() + 30000; !(answer = lines("seam-out").map(line => JSON.parse(line)).find(row => row.id === id)); ) {
    if (Date.now() > end) throw new Error(`seam ${op}: no answer in 30 s`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (!answer.ok) throw new Error(`seam ${op}: ${answer.error}`);
  return answer.value;
};

const seamSource = `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${href("server/drivers/builtIn.ts")});
      const {makeLateTerminalDriver}=await import(${href("server/testing/fake-late-terminal-driver.ts")});
      const dir=process.env.MURAGE_DATA_DIR; const at=name=>path.join(dir,name);
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        const out=next(url,context);
        if(!url.endsWith('/server/index.ts'))return out;
        const anchor='const heldDispatches = new Set<string>();';
        const source=String(out.source);
        if(source.split(anchor).length!==2)throw new Error('missing held dispatch anchor');
        return {...out,shortCircuit:true,source:source.replace(anchor,anchor+\`
          globalThis.__se16Seam={
            hold:(botId,threadId,id,text,extra)=>{store.holdTaskContinuation(botId,threadId,text,{id,botId,dispatcher:"direct",principal:JSON.stringify(threadHumanPrincipal(threadId)),
              ...extra,options:{continuationPermissionMode:botPermissionMode(store.bot(botId)),...(extra.options??{})}});noteHeldQueue(botId,threadId);},
            ready:()=>roomEngine.ready,
            busy:(botId,threadId)=>!!store.taskByThread(botId,threadId)?.busy,
            path:threadId=>store.activePath(threadId).map(m=>({id:m.id,role:m.role,kind:m.kind,text:m.text})),
            onBranch:(threadId,id)=>store.branchMembership(threadId)(id),
            held:(botId,threadId)=>store.continuationHolder(botId,threadId)?.heldContinuations??[],
            queueRow:(botId,threadId)=>{const id=store.continuationHolder(botId,threadId)?.heldQueueRowId;return id?store.messageById(threadId,id)?.murage?.held??null:null;},
          };\`)};
      }});
      setInterval(()=>{
        const seam=globalThis.__se16Seam; if(!seam)return;
        for(const name of fs.readdirSync(dir).filter(name=>name.startsWith('seam-cmd-'))){
          const cmd=JSON.parse(fs.readFileSync(at(name),'utf8')); fs.rmSync(at(name),{force:true});
          const out=row=>fs.appendFileSync(at('seam-out'),JSON.stringify({id:cmd.id,...row})+'\\n');
          Promise.resolve().then(()=>seam[cmd.op](...cmd.args)).then(value=>out({ok:true,value:value??null}),error=>out({ok:false,error:String(error?.message??error)}));
        }
      },25).unref();
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      const file=at('config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.se16={driver:'fakeLateTerminal',environment:{FAKE_LATE_DUMP:at('dump')}};
      cfg.instances.se16gate={driver:'fakeLateTerminal',environment:{FAKE_LATE_DUMP:at('dump'),FAKE_LATE_TWO_FENCES:'1',FAKE_LATE_SESSION_GATE:at('gate')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    `;

const idle = async (botId: string, threadId: string) => {
  for (const end = Date.now() + 30000; await seam("busy", botId, threadId); ) { if (Date.now() > end) throw new Error("bot still busy"); await new Promise(resolve => setTimeout(resolve, 50)); }
};
const newBot = async (name: string, instanceId = "se16") => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.bot as { id: string; threadId: string };
};

/** SITES.md rows A-D: the walk's refusal a retry cannot change, the held item that reaches it, and the owner's words now shown. */
const SITES: Array<{ site: string; line: string; held: (bot: { id: string; threadId: string }) => Promise<Record<string, unknown>> }> = [
  { site: "A conversation authority", line: "This item was saved before this conversation changed, so it can't continue here. Dismiss it and ask again.",
    held: async () => ({ principal: JSON.stringify({ kind: "se16-earlier-principal" }) }) },
  { site: "B card off the branch", line: "The message this item came from is no longer in this version of the conversation. Dismiss it and ask again.",
    held: async bot => {
      // the owner asks, the bot answers (that answer is the item's card), then the owner edits the question: a new branch
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "first question", threadId: bot.threadId })).status).toBeLessThan(300);
      await idle(bot.id, bot.threadId);
      const before = await seam("path", bot.threadId) as Array<{ id: string; role: string; text: string }>;
      const question = before.find(m => m.role === "user" && m.text === "first question")!, card = before.findLast(m => m.role === "bot")!;
      expect(card, JSON.stringify(before)).toBeTruthy();
      expect((await api("POST", `/api/bots/${bot.id}/messages/${question.id}/edit`, { text: "edited question", threadId: bot.threadId })).status).toBe(202);
      await idle(bot.id, bot.threadId);
      expect(await seam("onBranch", bot.threadId, card.id), "the edit moved the card off the branch").toBe(false);
      return { cardId: card.id };
    } },
  { site: "C work card item", line: "This item can only continue from its work card, not from here. Continue it there, or Dismiss it.",
    held: async () => ({ options: { sharedWorkRun: true } }) },
  { site: "D audience changed", line: "The people in this conversation changed since this item was saved, so it can't continue. Dismiss it and ask again.",
    held: async bot => {
      // a real room with this bot as its member: the item is held on the room thread, where the room transcript shows its row
      const room = await api("POST", "/api/groups", { name: "Held room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
      expect(room.status, JSON.stringify(room.body)).toBeLessThan(300);
      return { thread: room.body.group.threadId, dispatcher: "room", options: { roomAudience: "se16-earlier-audience" } };
    } },
];

describe.skipIf(process.platform === "win32")("SE16 held items refused for a reason a retry cannot change", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: seamSource });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    for (const end = Date.now() + 30000; !(await seam("ready")); ) { if (Date.now() > end) throw new Error("server not ready"); await new Promise(resolve => setTimeout(resolve, 100)); }
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  it.each(SITES)("SE16 $site: the owner's Retry parks it terminal (no Retry, plain words), a second Retry is refused, Dismiss clears it", async ({ site, line, held }) => {
    const bot = await newBot(`Held ${site}`);
    const id = `se16-${site[0]}`;
    const { thread, ...extra } = await held(bot);
    const threadId = (thread as string | undefined) ?? bot.threadId;
    await seam("hold", bot.id, threadId, id, "Carry on with the plan", extra);
    const first = await api("POST", `/api/bots/${bot.id}/held-continuations/${id}/retry`, { threadId });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const row = await seam("queueRow", bot.id, threadId);
    const item = row?.items?.find((item: { id: string }) => item.id === id);
    expect({ state: item?.state, ended: item?.ended, error: item?.error }, `${site}: ${JSON.stringify(row)}`).toEqual({ state: undefined, ended: true, error: line });
    const again = await api("POST", `/api/bots/${bot.id}/held-continuations/${id}/retry`, { threadId });
    expect({ status: again.status, error: again.body?.error }, `${site}: a second Retry`).toEqual({ status: 409, error: line });
    const dismissed = await api("POST", `/api/bots/${bot.id}/held-continuations/${id}/dismiss`, { threadId });
    expect(dismissed.status, `${site}: Dismiss ${JSON.stringify(dismissed.body)}`).toBe(200);
    expect(await seam("held", bot.id, threadId)).toEqual([]);
  }, 60000);

  /** The lines an earlier version parked sites A-D with, each mapped to that site's new words. */
  const LEGACY = [
    ["This item needs its original conversation authority before it can continue.", SITES[0].line],
    ["The original card is no longer on this conversation branch.", SITES[1].line],
    ["Open the original work card to continue this item.", SITES[2].line],
    ["The audience for the original request has changed. Open the original card to continue.", SITES[3].line],
  ];
  it.each(LEGACY)("SE16 upgrade: an item an earlier version parked with %j shows the new words, no Retry, and Dismiss clears it", async (old, line) => {
    const bot = await newBot("Held upgrade");
    await seam("hold", bot.id, bot.threadId, "se16-old", "Carry on", { state: "authority", error: old });
    const item = (await seam("queueRow", bot.id, bot.threadId))?.items?.[0];
    expect({ state: item?.state, ended: item?.ended, error: item?.error }).toEqual({ state: undefined, ended: true, error: line });
    expect((await api("POST", `/api/bots/${bot.id}/held-continuations/se16-old/retry`, { threadId: bot.threadId })).status).toBe(409);
    expect((await api("POST", `/api/bots/${bot.id}/held-continuations/se16-old/dismiss`, { threadId: bot.threadId })).status).toBe(200);
  }, 60000);

  it("SE16 an item that can still continue is not dismissed (Dismiss is for terminal items only) and a recovery item keeps Authorize", async () => {
    const bot = await newBot("Held live");
    await seam("hold", bot.id, bot.threadId, "se16-live", "Carry on", { state: "retry", error: "The engine was busy.", retryAt: Date.now() + 60_000 });
    const live = await api("POST", `/api/bots/${bot.id}/held-continuations/se16-live/dismiss`, { threadId: bot.threadId });
    expect({ status: live.status, held: (await seam("held", bot.id, bot.threadId)).length }).toEqual({ status: 409, held: 1 });
    // a terminal item the boot migration turned into "recovery" is offered Authorize again, not Dismiss
    await seam("hold", bot.id, bot.threadId, "se16-recovered", "Carry on", { state: "recovery", terminal: true, error: "Authorize this saved continuation." });
    const recovered = (await seam("queueRow", bot.id, bot.threadId))?.items?.find((item: { id: string }) => item.id === "se16-recovered");
    expect({ state: recovered?.state, ended: recovered?.ended }).toEqual({ state: "recovery", ended: undefined });
  }, 60000);

  // ASTRA pass 2 (88c17c5fa0): the owner's Authorize of that recovery item starts it afresh. The engine is handed the turn and holds it
  // (its launch fence passed, the session gate shut), so the turn's submission check has parked the item as sent once, a park the owner
  // may retry. An Authorize that kept the earlier terminal mark showed that park as ended: Dismiss only, the owner's Retry refused.
  it("SE16 an Authorized recovery item drops its terminal mark: parked again for a reason that can change, it keeps its Retry", async () => {
    const bot = await newBot("Held authorized", "se16gate");
    await seam("hold", bot.id, bot.threadId, "se16-auth", "Carry on", { state: "recovery", terminal: true, error: "Authorize this saved continuation." });
    const authorized = api("POST", `/api/bots/${bot.id}/held-continuations/se16-auth/retry`, { threadId: bot.threadId });
    for (const end = Date.now() + 30000; !existsSync(at("gate.waiting")); ) { if (Date.now() > end) throw new Error("the engine was never handed the turn"); await new Promise(resolve => setTimeout(resolve, 25)); }
    const parked = (await seam("queueRow", bot.id, bot.threadId))?.items?.find((item: { id: string }) => item.id === "se16-auth");
    expect({ state: parked?.state, ended: parked?.ended, error: parked?.error }, JSON.stringify(parked)).toEqual({ state: "authority", ended: undefined,
      error: "This item was sent to the engine once and its reply was not confirmed. Open the original card to continue." });
    writeFileSync(at("gate"), "");
    expect((await authorized).status).toBe(200);
  }, 60000);
});
