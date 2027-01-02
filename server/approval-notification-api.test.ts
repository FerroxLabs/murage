import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse } from "./testing/sse.ts";

let fixture: VerificationServer, headers: Record<string,string>;
type BotResponse = { bot: { id: string; threadId: string } };
async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res=await fetch(fixture.info.url+path,{method,headers:{...headers,"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
  expect(res.ok).toBe(true); return res.json() as Promise<T>;
}
beforeAll(async()=>{
  // Existing in-process fixture driver: replace its normal reply with a
  // normalized pending permission, then use the real server event fold/SSE.
  // Its respondToRequest returns unavailable, exercising auto-mode fallback.
  const source=[
    "const fs=await import('node:fs');const path=await import('node:path');const {registerHooks}=await import('node:module');",
    "registerHooks({load(url,ctx,next){if(!url.endsWith('/fake-late-terminal-driver.ts'))return next(url,ctx);let source=fs.readFileSync(new URL(url),'utf8');",
    "const old='emit({ type: \"item.completed\", itemType: \"assistant_text\", origin: \"engine\", text: \"Hello from late\", threadId: turn.threadId, turnId });';if(!source.includes(old))throw Error('fixture anchor changed');",
    // split/join, not replace(): fake-late-terminal-driver gained a second emit site (FAKE_LATE_HANDBACK) ahead of the original, and replace(string) hits only the first
    "source=source.split(old).join('emit({ type: \"request.opened\", requestType: \"permission\", tool: \"Read\", toolEngine: \"claude\", toolCall: { name: \"Read\", input: { file_path: \"notes.txt\" } }, summary: \"Read fixture notes\", requestId: turnId + \"-approval\", threadId: turn.threadId, turnId }); return;');return{format:'module-typescript',shortCircuit:true,source};}});",
    "const {BUILT_IN_DRIVERS}=await import("+JSON.stringify(new URL("./drivers/builtIn.ts",import.meta.url).href)+");",
    "const {makeLateTerminalDriver}=await import("+JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts",import.meta.url).href)+");",
    "const {withRequestDelivery}=await import("+JSON.stringify(new URL("./drivers/request-delivery.ts",import.meta.url).href)+");",
    "const driver=makeLateTerminalDriver(); BUILT_IN_DRIVERS.push({...driver,async create(input){",
    "  const instance=await driver.create(input), respond=instance.adapter.respondToRequest.bind(instance.adapter);",
    "  instance.adapter.respondToRequest=async (threadId,requestId,answer)=>{",
    "    const outcome=await respond(threadId,requestId,answer);",
    "    fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,threadId+'.reply'),JSON.stringify({requestId,behavior:answer.behavior,outcome}));",
    "    return outcome;",
    "  };return withRequestDelivery(instance);}});",
    "const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));cfg.instances.alert={driver:'fakeLateTerminal'};fs.writeFileSync(file,JSON.stringify(cfg));",
  ].join("\n");
  fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:source});
  const proof=await(await fetch(fixture.info.url+"/api/desktop-secret")).json();
  if (!proof || typeof proof !== "object" || !("secret" in proof) || typeof proof.secret !== "string") throw new Error("Missing fixture desktop proof");
  headers={"x-murage-surface":"desktop","x-murage-surface-secret":proof.secret};
},30000);
afterAll(async()=>{await fixture?.close();});

// autoApprove=true: the fixture engine answers the automatic Allow with `unavailable`, so it no longer holds the ask and no card is raised (u1, #1170; tested below).
it.each([false])("human approval includes stable identity with autoApprove=%s",async autoApprove=>{
  const {bot}=await api<BotResponse>("POST","/api/bots",{name:"Approval fixture",modelSelection:{instanceId:"alert",model:"late-1"}});
  await api("PATCH",`/api/bots/${bot.id}`,{notifications:true,autoApprove,autoReview:"off",computer:"off"});
  const stream=await openSse(fixture.info.url+"/api/events",headers);
  try{
    await stream.until(frame=>frame.kind==="hello");
    await api("POST",`/api/bots/${bot.id}/messages`,{text:"Approval fixture",threadId:bot.threadId});
    const frame=await stream.until(frame=>frame.kind==="notify"&&frame.notification?.botId===bot.id&&frame.notification.kind==="approval");
    const {messages}=await api<{ messages: Array<{ id: string; card: { requestId: string; answered?: string; held?: string } }> }>("GET",`/api/threads/${bot.threadId}/messages`);
    const card=messages.find(message=>message.id===frame.notification.messageId)!;
    expect((card.card as any).requestHandle).toBe(`p.${frame.notification.messageId}`);
    expect(card.card.requestId).toBeUndefined();
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      const records = db.prepare('SELECT request_id FROM approval_records WHERE thread_id=? AND chat_message_id=?').all(bot.threadId, card.id);
      expect(records).toHaveLength(1);
      expect(records[0].request_id).toBe(frame.notification.requestId);
    } finally { db.close(); }
    expect(frame.notification.threadId).toBe(bot.threadId);
    expect(frame.notification.requestTurnId).toMatch(/^late-turn-/);
    expect(card.card.answered).toBeUndefined();
    if(autoApprove)expect(card.card.held).toBe("Auto mode couldn't answer this one.");
    await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.threadId});
  }finally{stream.close();}
},20000);

it("an automatic Allow the engine no longer holds raises no card and no notification (#1170)",async()=>{
  const {bot}=await api<BotResponse>("POST","/api/bots",{name:"Closed ask",modelSelection:{instanceId:"alert",model:"late-1"}});
  await api("PATCH",`/api/bots/${bot.id}`,{notifications:true,autoApprove:true,autoReview:"off",computer:"off"});
  const stream=await openSse(fixture.info.url+"/api/events",headers);
  try{
    await stream.until(frame=>frame.kind==="hello");
    await api("POST",`/api/bots/${bot.id}/messages`,{text:"Approval fixture",threadId:bot.threadId});
    await stream.until(frame=>frame.kind==="runtime"&&frame.event?.type==="request.opened"&&frame.event?.threadId===bot.threadId);
    await new Promise(resolve=>setTimeout(resolve,1000));
    expect(stream.frames.filter(frame=>frame.kind==="notify"&&frame.notification?.botId===bot.id)).toEqual([]);
    const {messages}=await api<{ messages: Array<{ card?: { requestId?: string; requestHandle?: string; answered?: string } }> }>("GET",`/api/threads/${bot.threadId}/messages`);
    expect(messages.filter(message=>(message.card?.requestHandle||message.card?.requestId)&&!message.card.answered)).toEqual([]);
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir,bot.threadId+".reply"),"utf8"))).toEqual({
      requestId: expect.stringMatching(/^late-turn-\d+-approval$/), behavior: "allow", outcome: "unavailable",
    });
    await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.threadId});
  }finally{stream.close();}
},20000);

it("suppressed bot approvals remain pending without a notification",async()=>{
  const {bot}=await api<BotResponse>("POST","/api/bots",{name:"Quiet approval",modelSelection:{instanceId:"alert",model:"late-1"}});
  await api("PATCH",`/api/bots/${bot.id}`,{notifications:false,autoApprove:false,autoReview:"off",computer:"off"});
  const stream=await openSse(fixture.info.url+"/api/events",headers);
  try{
    await stream.until(frame=>frame.kind==="hello");
    await api("POST",`/api/bots/${bot.id}/messages`,{text:"Approval fixture",threadId:bot.threadId});
    await stream.until(frame=>frame.kind==="message"&&frame.threadId===bot.threadId&&frame.message?.card?.requestHandle);
    await api("PATCH",`/api/bots/${bot.id}`,{name:"Quiet observed"});
    await stream.until(frame=>frame.kind==="bot"&&frame.bot?.name==="Quiet observed");
    expect(stream.frames.filter(frame=>frame.kind==="notify"&&frame.notification?.botId===bot.id)).toEqual([]);
    await api("POST",`/api/bots/${bot.id}/interrupt`,{threadId:bot.threadId});
  }finally{stream.close();}
},20000);

it("wires harness-native producers through the same pending-card notification gate",()=>{
  // Source wiring only; provider/SSE and peer callback behavior are tested above.
  const source=readFileSync(new URL("./index.ts",import.meta.url),"utf8");
  expect(source).toContain("onApproval: notifyApproval");
  // design1019-approval-attention (attniso-race fix): the image and publish `waiting` hooks no longer call notifyApproval
  // directly; both route through the attention service, whose notify port is the one place that calls notifyApproval.
  expect(source).toContain('serviceCardWaiting(approvalAttention, "image", { owner: askingBot');
  expect(source).toContain('serviceCardWaiting(approvalAttention, "publish", { owner: askingBot');
  expect(source).toContain('notifyApproval(ask.botId, ask.threadId, ask.requestId, ask.messageId ?? "", ask.notice?.requestTurnId)');
  expect(source).toContain("notifyApproval(args.botId, args.threadId, requestId, messageId)");
  expect(source).toContain("notifyApproval(from.id, fromThreadId, proposed.requestId, proposed.messageId)");
  expect(source).toContain("notifyApproval(owner.id, owner.threadId, proposal.requestId, proposal.messageId)");
  expect(source).toContain("card.requestId !== requestId || card.answered || card.dismissed");
});

it("TS-APPROVAL the delayed approval body stays with the card", async () => {
  const { bot } = await api<BotResponse>("POST", "/api/bots", { name: "Review notes", modelSelection: { instanceId: "alert", model: "late-1" } });
  await api("PATCH", `/api/bots/${bot.id}`, { notifications: true, autoApprove: false, autoReview: "off", computer: "off" });
  const token = String(process.env.MURAGE_TEST_DOOR_TOKEN);
  const other = { "x-murage-companion": "1", "x-murage-door-token": token };
  const url = fixture.info.url + "/api/events";
  const owner = await openSse(url, headers);
  const paired = await openSse(url, { ...other, "x-murage-paired-profile": token });
  const demo = await openSse(url, other);
  try {
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Review notes", threadId: bot.threadId });
    const approval = (f: any) => f.kind === "notify" && f.notification?.botId === bot.id && f.notification.kind === "approval";
    const body = (await owner.until(approval)).notification.body;
    expect(body.length).toBeGreaterThan(0);
    const { bot: end } = await api<BotResponse>("POST", "/api/bots", { name: "After approval" });
    const read = async (stream: typeof owner) => {
      await stream.until(f => f.kind === "bot" && f.bot?.id === end.id);
      return stream.frames.filter(approval).map(f => f.notification.body);
    };
    expect([await read(paired), await read(demo)]).toEqual([[body], []]);
  } finally { owner.close(); paired.close(); demo.close(); }
}, 60000);
