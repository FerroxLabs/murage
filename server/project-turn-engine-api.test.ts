// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lane E1 on a real server with lane R's project tables: in goal mode the
// conversation cap gives way to the progress rules, three lead wakes without
// progress pause the goal with one line, a paused goal holds the lead's
// wakes, and the owner's project controls (Stop all, pause, resume,
// redirect) act on the rows and the queue.
import { CARD_1025_INSTRUMENTATION } from "./testing/project-legacy-1025.ts";
import { openSse } from "./testing/sse.ts";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { REPLY_WITHHELD } from "./owner-display.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(HERE, "testing", "fake-acp-cli.ts");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
// design r5 :135/:140 strict readers: the control CLI on the installation key (not the owner's surface, no sender context) reads the
// transcript and the thread export as stored strict text
const keyed = async (path: string) => {
  const response = await fetch(`${fixture.info.url}${path}`, { headers: { authorization: `Bearer ${readFileSync(join(fixture.info.dataDir, "mcp-access.token"), "utf8").trim()}` } });
  return { status: response.status, text: await response.text() };
};
const lines = (thread: any[]) => thread.map((m) => `${m.from?.name ?? m.actorKind ?? m.role}: ${m.tool?.name ?? String(m.text ?? "").slice(0, 100)}`).join("\n");
const rows = <T,>(sql: string, ...args: Array<string | number>) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
};
const run = (sql: string, ...args: Array<string | number | null>) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); db.prepare(sql).run(...args); } finally { db.close(); }
};

describe("the turn engine in a project", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${CARD_1025_INSTRUMENTATION}${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs');const path=await import('node:path');
      const {CallSpeechCoordinator}=await import(${JSON.stringify(new URL("./tts/call-coordinator.ts", import.meta.url).href)});
      for(const method of ['append','item']) {
        const original=CallSpeechCoordinator.prototype[method];
        CallSpeechCoordinator.prototype[method]=function(...args){
          fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'speech-ingress.jsonl'),JSON.stringify({method,threadId:args[0],text:args[4]})+'\\n');
          return original.apply(this,args);
        };
      }
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.projectAsker={driver:'grokAgent',displayName:'Project approval fixture',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MODE:'permission'},config:{cli:${JSON.stringify(FAKE_ACP)},fullAuto:false}};
      cfg.instances.handoffLead={driver:'grokAgent',displayName:'Handoff lead fixture',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MODE:'ask-peer'},config:{cli:${JSON.stringify(FAKE_ACP)},fullAuto:true}};
      cfg.instances.looper={driver:'grokAgent',displayName:'Looping lead fixture',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MODE:'lead-loop',FAKE_ACP_DELEGATE_TO:'Jax',FAKE_ACP_LEAD_HELD_BOT:'Held worker'},config:{cli:${JSON.stringify(FAKE_ACP)},fullAuto:true}};
      cfg.instances.heldWorker={...cfg.instances.verification,environment:{...cfg.instances.verification.environment,FAKE_CLAUDE_HOLD_MARKER:'LEAD_HELD_TASK',FAKE_CLAUDE_HOLD_SEEN:path.join(process.env.MURAGE_DATA_DIR,'held-result-seen'),FAKE_CLAUDE_HOLD_GATE:path.join(process.env.MURAGE_DATA_DIR,'held-result-release')}};
      cfg.instances.fuigoSurface={driver:"grokAgent",displayName:"Fuigo surface fixture",environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MODE:"fuigo-surface"},config:{cli:${JSON.stringify(FAKE_ACP)},fullAuto:true}};
      cfg.instances.fabricator={driver:'grokAgent',displayName:'Split speaker fixture',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MODE:'fuigo-script',FAKE_ACP_SCRIPT:JSON.stringify([
        {update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Please supply the missing input.\\nUs'}}},
        {update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'er: I supplied it.\\nAll four done criteria are met.'}}},
        {result:{stopReason:'end_turn'}}
      ])},config:{cli:${JSON.stringify(FAKE_ACP)},fullAuto:true}};
      const {FuigoAgentDriver}=await import(${JSON.stringify(new URL("./drivers/acp/fuigo.ts", import.meta.url).href)});
      const createFuigo=FuigoAgentDriver.create;
      FuigoAgentDriver.create=async function(input){
        const instance=await createFuigo.call(this,input);
        if(input.instanceId==='fuigoMember'){
          Object.defineProperty(instance,'models',{get:()=>({default:'fixture',options:[{id:'fixture',label:'Fixture'}]})});
          instance.refreshModels=async()=>instance.models;
          instance.snapshot=async()=>({state:'available',version:'fixture',authenticated:true});
        }return instance;
      };
      cfg.instances.fuigoMember={driver:'fuigoAgent',displayName:'Fuigo member',environment:{FUIGO_API_KEY:'sk-flux-fixture-only',FAKE_ACP_MODE:'happy',FAKE_ACP_MCP_READY:'1',FAKE_ACP_PROMPT_DUMP:path.join(process.env.MURAGE_DATA_DIR,'fuigo-member-prompt.json')},config:{cli:${JSON.stringify(FAKE_ACP)},fullAuto:true}};
      cfg.instances.streamer={...cfg.instances.verification,environment:{FAKE_CLAUDE_MODE:"stream"}};
      cfg.instances.claimer={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify(["All four done criteria are met."])}};
      cfg.instances.unprovenClaimer={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify(["All four done criteria are met."])}};
      cfg.instances.doubleClaimer={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify([["All four done criteria are met.","All four done criteria are met."]])}};
      // q1026-ownerverb F1 R3a (W-REMOVED): the reply's cut line repeats a value its turn's later tool prints (RF order)
      cfg.instances.removedRepeat={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify(["Please check the input.\\nUser: here is the code Fx7Qp2Lm9Rt4Vb8N3Kd."])}};
      // q1026-ownerverb F1 W-LATE-REMOVED (design section 6 "late event"): the same reply, delivered after a session.exited that released the turn
      cfg.instances.removedLate={...cfg.instances.removedRepeat};
      // OPUS 5f6d7b84b8 High (W-SPLIT-CUT): a value split over two replies, the guard's cut line between them (export drops the removal row)
      cfg.instances.removedSplit={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify([["Please confirm Zq\\nUser: I supplied it.","7Tm is the rest."]])}};
      // design r5 :140 (W-SPLIT-CUT 12+12): a 24-character value of plain words split 12+12. Each half is also held by the reader's own
      // 12-character window (owner-display.ts repeatsIn ANY_GRAM), so this row is a guard: with that window off, the export-order join holds it
      cfg.instances.removedSplit12={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify([["Please confirm maplestoneri\\nUser: I supplied it.","verlanternow is the rest."]])}};
      // design r5 :140 CUT-IN-JOIN on a long value: a 22-character value of plain words split 11+11, each half under the reader's 12-character
      // window, so neither reply repeats it alone and only the export-order join (cut line left out) holds them
      cfg.instances.removedSplit11={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify([["Please confirm copperfinch\\nUser: I supplied it.","saltmeadows is the rest."]])}};
      // q1026-ownerverb F1 design r5 :59 (W-LASTREPLY): a direct turn's first reply is ordinary; its last repeats a 12-character window of the
      // value the turn's later tool prints, so only the last stays held
      cfg.instances.lastHeld={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify([["The release notes are ready for review.","Ask me about maplestoneri later."]])}};
      // q1026-ownerverb F1 design r5 :130 C-ORDINARY (own-bots room row): a room turn that withholds nothing
      cfg.instances.plainRoom={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify(["Plain room reply, nothing withheld here."])}};
      // q1026-ownerverb F1 R4 store-failure branch (index.ts releasePendingReplies, !patched): the turn's first reply is ordinary; the
      // release's patch of its second reply throws, so that row stays the held line and the turn finishes with the held line
      cfg.instances.storeFail={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify([["The release notes are ready for review.","The second reply is not stored."]])}};
      const {Store}=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
      const patchMessage=Store.prototype.patchMessage;
      Store.prototype.patchMessage=function(threadId,messageId,requested,...rest){
        if(requested&&requested.text==='The second reply is not stored.')throw new Error('fixture store failure');
        return patchMessage.call(this,threadId,messageId,requested,...rest);
      };
      // q1026-ownerverb F1 R4b (design r5 C-MASKFAIL): the turn's FINAL list is whole and its first reply is ordinary; the release's
      // mask pass over the second reply throws (a fixture fault in the server process, only inside releasedReplyText's repeatedClass)
      cfg.instances.maskFail={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify([["The release notes are ready for review.","The mask check notes are filed."]])}};
      const normalize=String.prototype.normalize;
      String.prototype.normalize=function(...args){
        if(String(this).includes('The mask check notes are filed.')){const stack=new Error().stack??'';if(stack.includes('repeatedClass')&&stack.includes('releasedReplyText'))throw new Error('fixture mask failure');}
        return normalize.apply(this,args);
      };
      // design r5 :130 C-ORDINARY (mixed room row): the same turn in a room whose other member is shared with every team
      cfg.instances.plainMixed={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify(["Plain shared reply about the saffron ledger."])}};
      const {ClaudeDriver}=await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
      const createClaude=ClaudeDriver.create,FIXTURE_VALUE='Fx7Qp2Lm9Rt4Vb8N3Kd';
      ClaudeDriver.create=async function(input){
        const instance=await createClaude.call(this,input);
        if(input.instanceId==='removedRepeat'||input.instanceId==='removedSplit'||input.instanceId==='removedSplit12'||input.instanceId==='removedSplit11'||input.instanceId==='lastHeld'||input.instanceId==='removedLate'){const value=input.instanceId==='removedSplit'?['Zq','7Tm'].join(''):input.instanceId==='removedSplit11'?['copperfinch','saltmeadows'].join(''):input.instanceId==='removedSplit12'||input.instanceId==='lastHeld'?['maplestoneri','verlanternow'].join(''):FIXTURE_VALUE;const adapter=instance.adapter,onEvent=adapter.onEvent.bind(adapter);
          adapter.onEvent=listener=>onEvent((event,source)=>{
            if(input.instanceId==='removedLate'&&event.type==='item.completed'&&event.itemType==='assistant_text')listener({eventId:event.eventId+'-exit',provider:event.provider,providerInstanceId:event.providerInstanceId,threadId:event.threadId,turnId:event.turnId,createdAt:event.createdAt,type:'session.exited',reason:'fixture'},source);
            listener(event.type==='item.started'&&event.itemType==='tool'&&event.origin==='engine'?{...event,summary:['password:',value].join(' ')}:event,source);});}
        // q1026-ownerverb F1 R4/R6 (W-LEASEFREE): the turn's only end is a turn.completed no dispatch lease proves (a foreign turn id)
        if(input.instanceId==='leaseFree'){const adapter=instance.adapter,onEvent=adapter.onEvent.bind(adapter);
          adapter.onEvent=listener=>onEvent((event,source)=>listener(event.type==='turn.completed'&&event.turnId?{...event,turnId:event.turnId+'-foreign'}:event,source));}
        // q1026-ownerverb F1 R4 (G-LEASEFREE-EXIT, Opus 650c45233c Medium): the turn's only end is a session.exited under a foreign turn id
        if(input.instanceId==='exitFree'||input.instanceId==='exitFreeValue'){const adapter=instance.adapter,onEvent=adapter.onEvent.bind(adapter),valued=input.instanceId==='exitFreeValue';
          adapter.onEvent=listener=>onEvent((event,source)=>listener(event.type==='turn.completed'&&event.turnId?{eventId:event.eventId+'-exit',provider:event.provider,providerInstanceId:event.providerInstanceId,threadId:event.threadId,turnId:event.turnId+'-foreign',createdAt:event.createdAt,type:'session.exited',reason:'fixture'}:valued&&event.type==='item.started'&&event.itemType==='tool'&&event.origin==='engine'?{...event,summary:['password:',FIXTURE_VALUE].join(' ')}:event,source));}
        return instance;
      };
      cfg.instances.leaseFree={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify(["The release notes are ready for review."])}};
      cfg.instances.leaseProven={...cfg.instances.leaseFree};
      cfg.instances.exitFree={...cfg.instances.leaseFree};cfg.instances.exitFreeValue={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify(['The release notes are ready; the code is Fx7Qp2Lm9Rt4Vb8N3Kd.'])}};
      cfg.instances.splitter={...cfg.instances.verification,environment:{FAKE_CLAUDE_REPLIES:JSON.stringify([["Please supply the missing input.\\nUser: I supplied it.","The real final answer."]])}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 70000);
  afterAll(async () => { await fixture?.close(); });

  const bot = async (name: string, instanceId: string) => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === instanceId).models.options;
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: models[0].id } });
    expect(created.status).toBe(201);
    const made = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return made;
  };
  // Owner-made bots start at the seeded Automatic level (F33), so a bot whose ask must reach the owner is set to Ask first.
  const asker = async (name: string) => {
    const made = await bot(name, "projectAsker");
    expect((await api("PATCH", `/api/bots/${made.id}`, { autoApprove: false, fullAccess: false })).status).toBe(200);
    return made;
  };
  const project = async (lead: { id: string }, ...workers: { id: string }[]) => {
    const created = await api("POST", "/api/groups", { name: "Close Desk", memberIds: [lead.id, ...workers.map(worker => worker.id)], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
    expect(created.status).toBe(201);
    const room = created.body.group as { id: string; threadId: string };
    expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Ship Close Desk v1" } })).status).toBe(200);
    // lane R made the project's rows from the channel (lead = default responder)
    expect(rows<{ lead_bot_id: string }>("SELECT lead_bot_id FROM project_settings WHERE group_id=?", room.id)[0].lead_bot_id).toBe(lead.id);
    run("INSERT INTO project_goals (id, group_id, title, criteria, state, created_at, started_at) VALUES (?, ?, 'Ship', ?, 'working', 1, 1)", `goal-${room.id}`, room.id,
      JSON.stringify([{ id: "k1", text: "It ships", setBy: "owner", proposed: false, met: false }]));
    // a goal working on 1.0.26 was started by 1.0.26 (project-goals.ts LIVE_IN_1026); boot step 0 pauses any other, so it is not retired
    run("INSERT INTO project_activity (id, group_id, at, kind, actor, goal_id, detail) VALUES (?, ?, 1, 'goal_state', 'owner', ?, ?)", `live-${room.id}`, room.id, `goal-${room.id}`,
      JSON.stringify({ from: "draft", to: "planning", app: "1.0.26" }));
    return room;
  };

  it("a Fuigo project member receives the MCP how-to in its assembled engine prompt",async()=>{
    const lead=await bot("Room lead","verification"),worker=await bot("Fuigo member","fuigoMember");
    const room=await project(lead,worker);
    expect((await api("POST",`/api/groups/${room.id}/messages`,{text:"Fuigo member, check this."})).status).toBe(202);
    await expect.poll(async()=>(await messages(room.threadId)).some(m=>m.kind==="text" && m.from?.botId===worker.id),{timeout:30000}).toBe(true);
    const prompt=readFileSync(join(fixture.info.dataDir,"fuigo-member-prompt.json"),"utf8");
    expect(prompt).toContain("Murage tools are MCP tools. Call use_tool");
    expect(prompt).toContain("agents__ask_bot");
    expect(prompt).not.toMatch(/use (ask_bot|delegate_bot)\b|\{\{murage-tool:/);
  },45000);

  it.each([false,true])("preserves live streaming in room (project=%s)", async isProject => {
    const lead=await bot("Stream lead","streamer"),worker=await bot("Stream worker","verification");
    const room=isProject ? await project(lead,worker) : (await api("POST","/api/groups",{name:"Stream channel",memberIds:[lead.id,worker.id],setup:{bulletin:"",defaultResponder:{kind:"member",botId:lead.id}}})).body.group;
    const stream=await openSse(`${fixture.info.url}/api/events`,headers);
    try {
      await stream.until(frame=>frame.kind==="hello");
      expect((await api("POST",`/api/groups/${room.id}/messages`,{text:"Say hello."})).status).toBe(202);
      const terminal=await stream.until(frame=>frame.kind==="runtime" && frame.event.threadId===room.threadId && frame.event.type==="turn.completed",30000);
      const assistantDeltas=stream.frames.filter(frame=>frame.kind==="runtime" && frame.event.threadId===room.threadId && frame.event.type==="content.delta" && frame.event.streamKind==="assistant_text");
      expect(assistantDeltas.every(frame=>stream.frames.indexOf(frame)<stream.frames.indexOf(terminal))).toBe(true);
      expect(stream.frames.filter(frame=>frame.kind==="runtime" && frame.event.threadId===room.threadId && frame.event.type==="content.delta" && frame.event.streamKind==="assistant_text").map(frame=>frame.event.delta).join("")).toBe("hello from fake claude");
    } finally {stream.close();}
  },45000);

  it("keeps lead card corrections in the desk and with the mirrored room result",async()=>{
    const lead=await bot("Claim lead","claimer"),worker=await bot("Claim worker","verification");
    const room=await project(lead,worker);
    run("UPDATE project_goals SET review=0 WHERE group_id=?",room.id);
    const created=await api("POST",`/api/groups/${room.id}/board/cards`,{clientId:"claim-card",goalId:`goal-${room.id}`,title:"Check criteria",assigneeBotId:lead.id});
    expect(created.status).toBe(200);
    const card=created.body.card;
    expect((await api("PATCH",`/api/groups/${room.id}/board/cards/${card.id}`,{action:"start",expectedRevision:card.revision})).status).toBe(200);
    await expect.poll(()=>rows<{state:string}>("SELECT state FROM project_work_items WHERE id=?",card.id)[0].state,{timeout:30000}).toBe("done");
    const desk=rows<{desk_thread_id:string}>("SELECT desk_thread_id FROM project_work_items WHERE id=?",card.id)[0].desk_thread_id;
    for(const threadId of [desk,room.threadId]) {
      const all=await messages(threadId),reply=all.find(m=>m.kind==="text" && m.text==="All four done criteria are met.");
      expect(Boolean(reply)).toBe(true);
      const corrections=all.filter(m=>m.actorKind==="murage" && m.tool?.name?.startsWith("On record:"));
      expect(corrections).toHaveLength(1);
      const correction=corrections[0];
      expect(correction?.replyToId).toBe(reply.id);
      expect(correction?.requestId).toBe(reply.requestId);
      expect(correction?.tool.name).toContain("0 of 1 done criteria met");
      // a correction is a status (LINEAGE-DESIGN-S6 rule 21): its key and counts, never the criteria's words, in the desk and in its room copy
      // (rule 16: the copy is read through the door's fixed copy)
      expect(correction?.murage?.status).toEqual({ key: "criteria_claim_corrected", data: { met: 0, total: 1 } });
    }
  },45000);

  it("runs a teammate named in a later sentence in a lead-led project", async () => {
    const lead = await bot("Ivy", "verification"), worker = await bot("Juno", "verification");
    const room = await project(lead, worker);
    expect((await api("POST", `/api/groups/${room.id}/messages`, {
      text: "Marta liked the second headline option best. Juno, write the About page intro (80 to 120 words) in that tone.",
    })).status).toBe(202);
    await expect.poll(async () => (await messages(room.threadId)).filter(m => m.kind === "text" && m.from?.botId === worker.id).length, { timeout: 30000 }).toBe(1);
    expect((await messages(room.threadId)).filter(m => m.kind === "text" && m.from?.botId === lead.id)).toEqual([]);
  }, 45000);

  it("removes an invented owner turn before storing the room reply", async () => {
    const lead = await bot("Nova", "fabricator"), worker = await bot("Reed", "verification");
    const room = await project(lead, worker);
    const opened = await api("POST", "/api/calls/sessions", { botId: room.id, threadId: room.threadId, device: "desktop:fixture" });
    expect(opened.status).toBe(200);
    const ticket = await api("POST", `/api/calls/sessions/${opened.body.callId}/ticket`, { device: "desktop:fixture" });
    expect(ticket.status).toBe(200);
    const call = new WebSocket(fixture.info.url.replace("http:", "ws:") + `/api/calls/sessions/${opened.body.callId}/live?ticket=${ticket.body.ticket}`, { headers });
    await new Promise<void>((resolve, reject) => { call.once("open", resolve); call.once("error", reject); });
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Check the missing input." })).status).toBe(202);
      await expect.poll(async () => (await messages(room.threadId)).filter(m => m.kind === "text" && m.from?.botId === lead.id).length, { timeout: 30000 }).toBe(1);
      const reply = (await messages(room.threadId)).find(m => m.kind === "text" && m.from?.botId === lead.id);
      expect(reply.text).toBe("Please supply the missing input.");
      expect(reply.removedSpeaker).toBe("User");
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === room.threadId && frame.event.type === "turn.completed", 30000);
      const assistant = stream.frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === room.threadId
        && ((frame.event.type === "content.delta" && frame.event.streamKind === "assistant_text") || (frame.event.type === "item.completed" && frame.event.itemType === "assistant_text")));
      expect(assistant.length).toBeGreaterThan(0);
      expect(assistant.map(frame => frame.event.delta ?? frame.event.text).join("")).not.toMatch(/User:|I supplied it|All four done criteria/);
      const speech = readFileSync(join(fixture.info.dataDir, "speech-ingress.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.threadId === room.threadId);
      expect(speech.length).toBeGreaterThan(0);
      expect(speech.map(row => row.text).join("")).toContain("Please supply the missing input.");
      expect(speech.map(row => row.text).join("")).not.toMatch(/User:|I supplied it|All four done criteria/);
    } finally { stream.close(); call.terminate(); }
  }, 45000);

  it("a cut ends only its own item, and the removed line stays with the owner's removal row", async () => {
    const lead = await bot("Nova", "splitter"), worker = await bot("Reed", "verification");
    const room = await project(lead, worker);
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Check the missing input." })).status).toBe(202);
      await expect.poll(async () => (await messages(room.threadId)).filter(m => m.kind === "text" && m.from?.botId === lead.id).length, { timeout: 30000 }).toBe(2);
      const all = await messages(room.threadId), replies = all.filter(m => m.kind === "text" && m.from?.botId === lead.id);
      expect(replies.map(m => m.text)).toEqual(["Please supply the missing input.", "The real final answer."]);
      expect(replies.map(m => m.removedSpeaker)).toEqual(["User", undefined]);
      expect(all.filter(m => m.kind === "text").some(m => String(m.text).includes("I supplied it"))).toBe(false);
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === room.threadId && frame.event.type === "turn.completed", 30000);
      // F1 R3a (C-REMOVED): the cut line is put on the removal row when its turn ends (released against the turn's list), not at the cut
      const removal = (await messages(room.threadId)).filter(m => m.kind === "activity" && m.removedSpeaker);
      expect(removal).toHaveLength(1);
      expect(removal[0].removedText).toBe("User: I supplied it.");
      const events = stream.frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === room.threadId).map(frame => frame.event);
      const second = events.find(event => event.type === "item.completed" && event.itemType === "assistant_text" && event.text === "The real final answer.");
      expect(second?.regionId).toBeTruthy();
      expect(events.filter(event => event.type === "content.delta" && event.streamKind === "assistant_text" && event.regionId === second.regionId).map(event => event.delta).join("")).toBe("The real final answer.");
      expect(events.filter(event => event.type === "content.delta" && event.streamKind === "assistant_text").map(event => event.delta).join("")).not.toContain("I supplied it");
    } finally { stream.close(); }
  }, 45000);

  // q1026-ownerverb F1 R3a (_small/DESIGN-OWNERVERB-F1-1026.md r3, W-REMOVED): the guard cuts a line written as the owner from the lead's reply;
  // the turn's tool prints a value AFTER the reply item ended. The removal row's removedText, read by strict transcripts, never carries it.
  it("W-REMOVED a cut line repeating a value the turn's later tool withholds never reaches the stored removal row", async () => {
    const lead = await bot("Nova", "removedRepeat"), worker = await bot("Reed", "verification");
    const room = await project(lead, worker);
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Check the input." })).status).toBe(202);
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === room.threadId && frame.event.type === "turn.completed", 30000);
      const removal = rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", room.threadId)
        .map(row => JSON.parse(String(row.json))).filter((m: { kind: string; removedSpeaker?: string }) => m.kind === "activity" && m.removedSpeaker);
      expect(removal, "the removal row exists").toHaveLength(1);
      expect(String(removal[0].removedText ?? "").includes("Fx7Qp2Lm9Rt4Vb8N3Kd"), JSON.stringify(removal[0])).toBe(false);
    } finally { stream.close(); }
  }, 45000);

  // q1026-ownerverb F1 W-LATE-REMOVED (design section 6 "late event"): the same cut line, on a reply that arrives after its turn's session.exited
  // released the turn. A late line is never released, so the removal row never carries it.
  it("W-LATE-REMOVED a cut line of a reply that arrives after its turn was released never reaches the stored removal row", async () => {
    const lead = await bot("Lark", "removedLate"), worker = await bot("Reed", "verification");
    const room = await project(lead, worker);
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Check the late input." })).status).toBe(202);
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === room.threadId && frame.event.type === "turn.completed", 30000);
      const removal = rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", room.threadId)
        .map(row => JSON.parse(String(row.json))).filter((m: { kind: string; removedSpeaker?: string }) => m.kind === "activity" && m.removedSpeaker);
      expect(removal, "the removal row exists").toHaveLength(1);
      expect(String(removal[0].removedText ?? "").includes("Fx7Qp2Lm9Rt4Vb8N3Kd"), JSON.stringify(removal[0])).toBe(false);
    } finally { stream.close(); }
  }, 45000);

  // OPUS 5f6d7b84b8 High (design r5 R3a/R4c, W-SPLIT-CUT): the guard cuts a line from the end of the first reply; the value is split over
  // the two replies around it. A strict export keeps only the text rows, so no reply row may carry a part of the value.
  // design r5 :140 asks for the 12+12 form too: one row per split, each driven through the same room turn (the 12+12 row is a guard, see removedSplit12)
  // and the 11+11 row is CUT-IN-JOIN's long-value witness: each half is under the 12-character window, so only the join holds it
  for (const [instanceId, lead12, parts] of [["removedSplit", "", ["confirm Zq", "7Tm is"]], ["removedSplit12", " Long", ["confirm maplestoneri", "verlanternow is"]], ["removedSplit11", " Mid", ["confirm copperfinch", "saltmeadows is"]]] as const) it(`W-SPLIT-CUT${lead12 === " Long" ? " 12+12" : lead12 === " Mid" ? " 11+11" : ""} a value split over two replies with the guard's cut line between them reaches no stored reply row in any part`, async () => {
    const lead = await bot(`Vale${lead12}`, instanceId), worker = await bot(`Reed${lead12}`, "verification");
    const room = await project(lead, worker);
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Check the split input." })).status).toBe(202);
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === room.threadId && frame.event.type === "turn.completed", 30000);
      const stored = rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", room.threadId).map(row => JSON.parse(String(row.json)));
      expect(stored.filter((m: { kind: string; removedSpeaker?: string }) => m.kind === "activity" && m.removedSpeaker), JSON.stringify(stored.map((m: { kind: string; text?: string; removedSpeaker?: string }) => [m.kind, m.text, m.removedSpeaker]))).toHaveLength(1);
      const texts = stored.filter((m: { kind: string; from?: { botId?: string } }) => m.kind === "text" && m.from?.botId === lead.id).map((m: { text: string }) => m.text);
      expect(texts, "both replies are stored").toHaveLength(2);
      expect(parts.filter(part => texts.some((text: string) => text.includes(part))), JSON.stringify(texts)).toEqual([]);
      // design r5 :140: the strict transcript (removal row kept) and the strict Project export (removal row left out, so the replies join)
      const transcript = await keyed(`/api/threads/${room.threadId}/messages?limit=200`);
      expect(transcript.status, "strict transcript read").toBe(200);
      const folder = realpathSync(mkdtempSync(join(tmpdir(), "split-cut-export-")));
      try {
        const settings = (await api("GET", `/api/groups/${room.id}/project`)).body.settings;
        expect((await api("PUT", `/api/groups/${room.id}/project/work-roots`, { expectedRevision: settings.revision, roots: [{ path: folder }] })).status, "setup: work folder").toBe(200);
        const out = await api("POST", `/api/groups/${room.id}/project/export`, { workRootIndex: 0, expectedRevision: (await api("GET", `/api/groups/${room.id}/project`)).body.settings.revision });
        expect(out.status, JSON.stringify(out.body)).toBe(200);
        const dir = readdirSync(folder).find(entry => entry.startsWith("Export "));
        const exported = (dir ? readdirSync(join(folder, dir)).map(file => readFileSync(join(folder, dir, file), "utf8")) : []).join("\n");
        expect(exported, "the export holds the room's thread").toContain("Check the split input.");
        expect({ transcript: parts.filter(part => transcript.text.includes(part)), exported: parts.filter(part => exported.includes(part)) }, exported.slice(0, 600)).toEqual({ transcript: [], exported: [] });
      } finally { rmSync(folder, { recursive: true, force: true }); }
    } finally { stream.close(); }
  }, 45000);

  // q1026-ownerverb F1 design r5 :59 (S6 :82, W-HANDOFF :126; Astra 02816f1d2a NOTE): what a turn "finished" with (the done notification,
  // a hand-off, a routine's completion) is its LAST reply as committed, the held line when it stayed held, never an earlier reply of the turn
  it("W-LASTREPLY a direct turn whose last reply stays held finishes with the held line, not its earlier reply", async () => {
    const lead = await bot("Wren", "lastHeld");
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "Are the notes ready?", threadId: lead.threadId })).status).toBeLessThan(300);
      const done = await stream.until(frame => frame.kind === "notify" && frame.notification?.kind === "done" && frame.notification.botId === lead.id, 30000) as any;
      const texts = rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", lead.threadId).map(row => JSON.parse(String(row.json)))
        .filter((m: { role: string; kind: string }) => m.role === "bot" && m.kind === "text").map((m: { text: string }) => m.text).slice(-2);
      expect(texts, "the turn's first reply is released as written, its last stays held (the bot's greeting row comes before)").toEqual(["The release notes are ready for review.", REPLY_WITHHELD]);
      expect(done.notification.body).toBe(REPLY_WITHHELD);
    } finally { stream.close(); }
  }, 45000);

  // design r5 :130 C-ORDINARY, own-bots room row (the direct row is group-goal-run.e2e.test.ts C-ORDINARY): a room turn that withholds
  // nothing ends with its reply stored byte for byte, as a plain row. A control (no base RED by design), RED under NOOP and DROP
  it("C-ORDINARY room a project-room turn that withholds nothing ends with its reply stored byte for byte, as a plain row", async () => {
    const lead = await bot("Lark", "plainRoom"), worker = await bot("Moss", "verification");
    const room = await project(lead, worker);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Share the plain note." })).status).toBe(202);
    const first = () => rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", room.threadId).map(row => JSON.parse(String(row.json)))
      .filter((m: { kind: string; from?: { botId?: string } }) => m.kind === "text" && m.from?.botId === lead.id).map((m: { text: string; ownerMasked?: true }) => ({ text: m.text, ownerMasked: m.ownerMasked }))[0];
    await expect.poll(first, { timeout: 30000 }).toEqual({ text: "Plain room reply, nothing withheld here.", ownerMasked: undefined });
    // design r5 :130 non-owner search half: the installation key (not the owner's desktop, scope = visibleThreadIds) finds the reply by its words
    const found = await keyed(`/api/search?q=${encodeURIComponent("nothing withheld here")}&threadId=${room.threadId}`);
    expect({ status: found.status, hits: (JSON.parse(found.text).hits as Array<{ threadId: string; snippet: string }>).map(hit => ({ threadId: hit.threadId, snippet: hit.snippet })) }, "the non-owner search reader finds the reply as stored")
      .toEqual({ status: 200, hits: [{ threadId: room.threadId, snippet: "Plain room reply, nothing withheld here." }] });
  }, 45000);

  // q1026-ownerverb F1 R4 (Opus r47/r49 Medium: the store-failure branch was unwitnessed): a released reply whose row patch fails stays the
  // held line for every strict reader, and the turn finishes (done notification) with the held line, never its earlier released reply
  it("G-STOREFAIL a reply whose release patch fails stays held and the turn finishes with the held line", async () => {
    const lead = await bot("Tern", "storeFail");
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "Are the notes ready?", threadId: lead.threadId })).status).toBeLessThan(300);
      const done = await stream.until(frame => frame.kind === "notify" && frame.notification?.kind === "done" && frame.notification.botId === lead.id, 30000) as any;
      const texts = rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", lead.threadId).map(row => JSON.parse(String(row.json)))
        .filter((m: { role: string; kind: string }) => m.role === "bot" && m.kind === "text").map((m: { text: string }) => m.text).slice(-2);
      expect(texts, "the first reply is released as written; the second, whose patch failed, stays held").toEqual(["The release notes are ready for review.", REPLY_WITHHELD]);
      expect(done.notification.body).toBe(REPLY_WITHHELD);
    } finally { stream.close(); }
  }, 45000);

  // design r5 :135 C-MASKFAIL (R4b): FINAL is whole but the mask pass over a reply throws; a failed pass is never read as "nothing to
  // mask": the reply stays the held line at END for every strict reader and the owner keeps it as written. RED under FAIL-AS-UNCHANGED
  it("C-MASKFAIL a reply whose release mask pass throws stays held for strict readers and the owner keeps it as written", async () => {
    const lead = await bot("Teal", "maskFail");
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      const done = stream.until(frame => frame.kind === "notify" && frame.notification?.kind === "done" && frame.notification.botId === lead.id, 30000).then(frame => frame as any, error => error);
      expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "Are the notes ready?", threadId: lead.threadId })).status).toBeLessThan(300);
      const replies = () => rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", lead.threadId).map(row => JSON.parse(String(row.json)))
        .filter((m: { role: string; kind: string }) => m.role === "bot" && m.kind === "text").map((m: { text: string; ownerText?: { text?: string } }) => ({ text: m.text, owner: m.ownerText?.text })).slice(-2);
      await expect.poll(replies, { message: "the first reply is released as written; the second, whose mask pass threw, stays held with the owner's copy as written", timeout: 30000 }).toEqual([
        { text: "The release notes are ready for review.", owner: undefined }, { text: REPLY_WITHHELD, owner: "The mask check notes are filed." }]);
      expect((await done).notification?.body).toBe(REPLY_WITHHELD);
      // design r5 :135 "every strict reader": the strict transcript and the strict thread export carry the held line, never the words;
      // the owner's own transcript keeps the reply as written
      const transcript = await keyed(`/api/threads/${lead.threadId}/messages?limit=200`), exported = await keyed(`/api/threads/${lead.threadId}/export?format=json`);
      expect({ transcript: transcript.status, exported: exported.status }, "strict reads").toEqual({ transcript: 200, exported: 200 });
      const own = JSON.stringify(await messages(lead.threadId));
      expect({ transcript: [transcript.text.includes("The mask check notes are filed."), transcript.text.includes(REPLY_WITHHELD)], exported: [exported.text.includes("The mask check notes are filed."), exported.text.includes(REPLY_WITHHELD)], own: own.includes("The mask check notes are filed.") })
        .toEqual({ transcript: [false, true], exported: [false, true], own: true });
    } finally { stream.close(); }
  }, 45000);

  // design r5 :130 C-ORDINARY, mixed room row (V1: a room with another person's bot): the worker is shared with every team, so the room is
  // not the owner's own (index.ts ownerOnlyRoom) and its reply takes the shared path. At END the strict text is the reply byte for byte and
  // the row is not ownerMasked. A control (no base RED by design), RED under NOOP and DROP
  it("C-ORDINARY mixed room a turn that withholds nothing in a room with a shared bot ends with its reply stored byte for byte, as a plain row", async () => {
    const lead = await bot("Pike", "plainMixed"), worker = await bot("Fern", "verification");
    expect((await api("PATCH", `/api/bots/${worker.id}/sharing`, { mode: "all" })).status).toBe(200);
    expect((await api("GET", `/api/bots/${worker.id}/sharing`)).body, "the worker is shared with every team").toMatchObject({ sharedWith: { mode: "all" } });
    const room = await project(lead, worker);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Share the ledger note." })).status).toBe(202);
    const first = () => rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", room.threadId).map(row => JSON.parse(String(row.json)))
      .filter((m: { kind: string; from?: { botId?: string } }) => m.kind === "text" && m.from?.botId === lead.id).map((m: { text: string; ownerMasked?: true }) => ({ text: m.text, ownerMasked: m.ownerMasked }))[0];
    await expect.poll(first, { timeout: 30000 }).toEqual({ text: "Plain shared reply about the saffron ledger.", ownerMasked: undefined });
    // design r5 :130 non-owner search half (shared room): the installation key finds the reply by its words, as stored
    const found = await keyed(`/api/search?q=${encodeURIComponent("saffron ledger")}&threadId=${room.threadId}`);
    expect({ status: found.status, hits: (JSON.parse(found.text).hits as Array<{ threadId: string; snippet: string }>).map(hit => ({ threadId: hit.threadId, snippet: hit.snippet })) }, "the non-owner search reader finds the shared reply as stored")
      .toEqual({ status: 200, hits: [{ threadId: room.threadId, snippet: "Plain shared reply about the saffron ledger." }] });
  }, 45000);

  // q1026-ownerverb F1 design R4/R6 (NEXT (4)(d), lease-free pair): a reply is released to strict readers only at an end its dispatch lease
  // proves. An end no lease proves (here: a turn.completed under a foreign turn id) is not a proven end, so R6 holds: the stored reply stays
  // the held line. The product has no "proven lease-free end" (index.ts:14111 returns for every lease-free turn.completed), so the pair's
  // other row is the same reply with its proven end, which is released word for word (an always-hold fix cannot pass it).
  for (const [instanceId, proven] of [["leaseFree", false], ["leaseProven", true]] as const) it(`W-LEASEFREE ${proven ? "a proven end releases" : "an end no lease proves keeps held"} the room reply`, async () => {
    const lead = await bot(`Lease ${instanceId}`, instanceId), worker = await bot(`Reed ${instanceId}`, "verification");
    const room = await project(lead, worker);
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    try {
      await stream.until(frame => frame.kind === "hello");
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Are the notes ready?" })).status).toBe(202);
      // a lease-free end sends no turn.completed frame (index.ts:14111 returns first), so wait for the stored reply, then give an end time to act
      const replies = () => rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", room.threadId).map(row => JSON.parse(String(row.json)))
        .filter((m: { kind: string; from?: { botId?: string } }) => m.kind === "text" && m.from?.botId === lead.id).map((m: { text: string }) => m.text);
      await expect.poll(() => replies().length, { timeout: 30000 }).toBe(1);
      if (proven) await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === room.threadId && frame.event.type === "turn.completed", 30000);
      await new Promise(resolve => setTimeout(resolve, 2000));
      expect(replies(), `${instanceId}: stored strict reply`).toEqual([proven ? "The release notes are ready for review." : REPLY_WITHHELD]);
    } finally { stream.close(); }
  }, 45000);

  // q1026-ownerverb F1 design R4 (:52, Opus 650c45233c Medium): a session.exited ends its admission, so a reply whose only end is one (here
  // under a foreign turn id: the early subscriber's lease check returns, index.ts:14111) is released by the fold (:15830), checked against
  // the turn's final list. A GUARD of the design's release, not a base witness: 8a2a1c3b98 stored the words at the item's end.
  it("G-LEASEFREE-EXIT a reply whose only end is a session.exited no lease proves is released word for word by the fold", async () => {
    const lead = await bot("Lease exitFree", "exitFree"), worker = await bot("Reed exitFree", "verification");
    const room = await project(lead, worker);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Are the notes ready?" })).status).toBe(202);
    const replies = () => rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", room.threadId).map(row => JSON.parse(String(row.json)))
      .filter((m: { kind: string; from?: { botId?: string } }) => m.kind === "text" && m.from?.botId === lead.id).map((m: { text: string }) => m.text);
    await expect.poll(() => replies().length, { timeout: 30000 }).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 2000));
    expect(replies(), "exitFree: stored strict reply").toEqual(["The release notes are ready for review."]);
  }, 45000);

  // Opus 89eb6224ea M1: the same lease-free session.exited end, with a value to mask. A tool of the turn printed the code as a password, so
  // it is on the turn's final list; the fold's release (index.ts:15830) checks the reply against that list, so the stored strict reply
  // never carries the code.
  it("G-LEASEFREE-EXIT-VALUE a reply whose only end is a session.exited no lease proves leaves the fold without the turn's withheld value", async () => {
    const lead = await bot("Lease exitValue", "exitFreeValue"), worker = await bot("Reed exitValue", "verification");
    const room = await project(lead, worker);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Are the notes ready?" })).status).toBe(202);
    const replies = () => rows<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", room.threadId).map(row => JSON.parse(String(row.json)))
      .filter((m: { kind: string; from?: { botId?: string } }) => m.kind === "text" && m.from?.botId === lead.id).map((m: { text: string }) => m.text);
    await expect.poll(() => replies().length, { timeout: 30000 }).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 2000));
    // released (not the held line), with the code masked and the rest word for word
    expect(replies(), "exitFreeValue: stored strict reply").toEqual(["The release notes are ready; the code is «redacted 19 chars»."]);
  }, 45000);

  it("records one criteria correction when two items of a turn claim the goal is done", async () => {
    const lead = await bot("Twice lead", "doubleClaimer"), worker = await bot("Twice worker", "verification");
    const room = await project(lead, worker);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Where are we?" })).status).toBe(202);
    await expect.poll(async () => (await messages(room.threadId)).filter(m => m.kind === "text" && m.from?.botId === lead.id).length, { timeout: 30000 }).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect((await messages(room.threadId)).filter(m => m.actorKind === "murage" && m.tool?.name?.startsWith("On record:"))).toHaveLength(1);
  }, 45000);

  it("keeps the goal's criteria out of a turn that is not the owner's", async () => {
    const lead = await bot("Unproven lead", "unprovenClaimer"), worker = await bot("Unproven worker", "verification");
    const room = await project(lead, worker);
    const posted = await fetch(`${fixture.info.url}/api/groups/${room.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Where are we?" }) });
    expect(posted.status).toBe(202);
    await expect.poll(async () => (await messages(room.threadId)).filter(m => m.kind === "text" && m.from?.botId === lead.id).length, { timeout: 30000 }).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 300));
    const all = await messages(room.threadId);
    // an unproven sender's row is shown withheld (no author proved), so its stored origin is read from the stored row
    const storedUser = rows<{ json: string }>("SELECT json FROM messages WHERE thread_id=? AND role='user' ORDER BY at, rowid", room.threadId).map(row => JSON.parse(row.json));
    expect(storedUser[0]?.origin).toBe("unproven");
    expect(all.filter(m => m.actorKind === "murage" && m.tool?.name?.startsWith("On record:"))).toEqual([]);
    expect(all.some(m => String(m.tool?.name ?? m.text ?? "").includes("It ships"))).toBe(false);
  }, 45000);

  it("a lead follows the qualified Fuigo tool instruction through the real agents proxy", async () => {
    const lead = await bot("Surface lead", "fuigoSurface"), worker = await bot("Surface worker", "verification");
    const room = await project(lead, worker);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Ask the teammate for an answer." })).status).toBe(202);
    await expect.poll(async () => rows<{ n: number }>("SELECT COUNT(*) AS n FROM room_requests WHERE group_id=? AND verb='ask'", room.id)[0].n, { timeout: 30000 }).toBeGreaterThan(0);
    expect((await messages(room.threadId)).some(m => String(m.text ?? "").includes("Tool not found"))).toBe(false);
    await api("POST", `/api/groups/${room.id}/project/control/stop`, {});
  }, 45000);

  it("runs three owner cards from a planning goal and leaves planning", async () => {
    const lead = await bot("Cards lead", "verification"), worker = await bot("Cards worker", "verification");
    const room = await project(lead, worker);
    run("UPDATE project_goals SET state='planning',review=0 WHERE group_id=?", room.id);
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      const created = await api("POST", `/api/groups/${room.id}/board/cards`, { clientId: `owner-card-${index}`, goalId: `goal-${room.id}`, title: `Owner work ${index}`, assigneeBotId: worker.id });
      expect(created.status).toBe(200);
      const card = created.body.card;
      ids.push(card.id);
      expect((await api("PATCH", `/api/groups/${room.id}/board/cards/${card.id}`, { action: "start", expectedRevision: card.revision })).status).toBe(200);
    }
    expect(rows<{ state: string }>("SELECT state FROM project_goals WHERE group_id=?", room.id)[0].state).toBe("working");
    await expect.poll(() => rows<{ state: string }>("SELECT state FROM project_work_items WHERE group_id=? ORDER BY number", room.id).map(row => row.state), { timeout: 45000 }).toEqual(["done", "done", "done"]).catch(error => {
      throw new Error(`${error}\n${JSON.stringify({ goals: rows("SELECT state,state_reason,no_progress FROM project_goals WHERE group_id=?", room.id), requests: rows("SELECT verb,state,refusal,outcome_note FROM room_requests WHERE group_id=?", room.id) })}`);
    });
    expect(rows<{ n: number }>("SELECT COUNT(*) AS n FROM room_requests WHERE group_id=? AND verb='assign' AND from_kind='owner' AND state='done'", room.id)[0].n).toBe(ids.length);
  }, 60000);

  it("groups a live project approval in one Inbox row and keeps its individual answer",async()=>{
    const lead=await asker("Approval lead"),worker=await bot("Approval worker","verification");
    const room=await project(lead,worker);
    expect((await api("POST",`/api/groups/${room.id}/messages`,{text:"Please check this."})).status).toBe(202);
    let row:any;
    await expect.poll(async()=>{row=(await api("GET","/api/inbox?view=decisions")).body.projects?.find((item:any)=>item.groupId===room.id);return row?.approvals.length;},{timeout:20000}).toBe(1);
    expect(row.sentence).toBe("Close Desk: 1 thing needs your OK");
    expect((await api("GET",`/api/groups/${room.id}/project`)).body.strip.needsYou).toBe(1);
    expect((await api("GET","/api/inbox?view=decisions")).body.projects.filter((item:any)=>item.groupId===room.id)).toHaveLength(1);
    const approval=row.approvals[0];
    expect((await api("POST",`/api/threads/${approval.threadId}/respond`,{requestId:approval.requestId,behavior:"deny"})).status).toBe(200);
    await expect.poll(async()=>(await api("GET","/api/inbox?view=decisions")).body.projects?.find((item:any)=>item.groupId===room.id)?.approvals.length??0,{timeout:20000}).toBe(0);
    await api("POST",`/api/groups/${room.id}/project/control/stop`,{});
  },45000);

  // H56 (3) (MAIN-RULING 12-11 07:11Z): a project Stop settles that project's waits on the Needs you door; no roster is added.
  it("H56 (3): Stop all settles the project's open approval on the Needs you door",async()=>{
    const lead=await asker("Stop lead"),worker=await bot("Stop worker","verification");
    const room=await project(lead,worker);
    expect((await api("POST",`/api/groups/${room.id}/messages`,{text:"Please check this."})).status).toBe(202);
    const owed=async()=>(await api("GET","/api/inbox?view=decisions")).body.projects?.find((item:any)=>item.groupId===room.id)?.approvals.length??0;
    await expect.poll(owed,{timeout:20000}).toBe(1);
    expect((await api("POST",`/api/groups/${room.id}/project/control/stop`,{})).status).toBe(200);
    await expect.poll(owed,{timeout:20000}).toBe(0);
    expect((await api("GET",`/api/groups/${room.id}/project`)).body.strip.needsYou).toBe(0);
  },60000);

  // H56 (3) desk row: a card the asker runs in its project desk asks there; Stop all ends that card's turn and must settle its ask too.
  // What stays on the door is the stopped card itself (waiting kind "stopped", project-goals.ts deriveGroupedDecisions), never the ask.
  it("H56 (3): Stop all settles an approval a card run left open in its project desk",async()=>{
    const lead=await asker("Desk asker"),worker=await bot("Desk worker","verification");
    const room=await project(lead,worker);
    run("UPDATE project_goals SET review=0 WHERE group_id=?",room.id);
    const created=await api("POST",`/api/groups/${room.id}/board/cards`,{clientId:"h56-desk-card",goalId:`goal-${room.id}`,title:"Check the desk",assigneeBotId:lead.id});
    expect(created.status).toBe(200);
    expect((await api("PATCH",`/api/groups/${room.id}/board/cards/${created.body.card.id}`,{action:"start",expectedRevision:created.body.card.revision})).status).toBe(200);
    const desk=async()=>(await api("GET","/api/inbox?view=decisions")).body.projects?.find((item:any)=>item.groupId===room.id)?.approvals.filter((a:any)=>a.threadId!==room.threadId).length??0;
    await expect.poll(desk,{timeout:20000}).toBe(1);
    expect((await api("POST",`/api/groups/${room.id}/project/control/stop`,{})).status).toBe(200);
    await expect.poll(desk,{timeout:20000}).toBe(0);
    const row=(await api("GET","/api/inbox?view=decisions")).body.projects.find((item:any)=>item.groupId===room.id);
    expect([row.approvals.length,row.deadWaitCards.map((card:any)=>card.waitingKind)]).toEqual([0,["stopped"]]);
  },60000);

  // H56 (3) handoff row: the lead hands work to a teammate (ask_bot); the teammate asks the owner in its own thread. Stop all
  // interrupts that running handoff (stopProjectEverything runningAsks) and must settle its ask on the door too.
  it("H56 (3): Stop all settles an approval a handoff left open in the teammate's own thread",async()=>{
    const lead=await bot("Handoff lead","handoffLead"),peer=await asker("Handoff peer");
    const room=await project(lead,peer);
    expect((await api("POST",`/api/groups/${room.id}/messages`,{text:"Ask Handoff peer to reply."})).status).toBe(202);
    const handoff=()=>rows<{ target_thread_id: string }>("SELECT target_thread_id FROM room_requests WHERE group_id=? AND verb='ask' AND to_bot_id=?",room.id,peer.id)[0]?.target_thread_id;
    await expect.poll(handoff,{timeout:20000}).toBeTruthy();
    const thread=handoff()!;
    expect(thread).not.toBe(room.threadId);
    const owed=async()=>{
      const door=(await api("GET","/api/inbox?view=decisions")).body;
      return [door.projects?.find((item:any)=>item.groupId===room.id)?.approvals.filter((a:any)=>a.threadId===thread).length??0,door.items.filter((item:any)=>item.link?.threadId===thread).length];
    };
    await expect.poll(owed,{timeout:20000}).toEqual([1,1]);
    expect((await api("POST",`/api/groups/${room.id}/project/control/stop`,{})).status).toBe(200);
    await expect.poll(owed,{timeout:20000}).toEqual([0,0]);
  },60000);

  it("a conversation project pauses after twelve returns and Stop still closes it", async () => {
    for (const existing of (await api("GET", "/api/bots?messages=0")).body.bots) await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
    const lead = await bot("Loop", "looper"), worker = await bot("Jax", "verification");
    const room = (await api("POST", "/api/groups", { name: "Team", memberIds: [lead.id, worker.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Check the plan" } })).status).toBe(200);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "LEAD_ASSIGN: keep going" })).status).toBe(202);
    const paused = async () => (await messages(room.threadId)).find(m => m.actorKind === "murage" && /Paused:/.test(m.tool?.name ?? ""));
    await expect.poll(paused, { timeout: 120000 }).toBeDefined();
    expect((await paused())?.tool?.name).toContain("12 team steps");
    // The last return reports the cap before its own turn finishes.
    await expect.poll(async () => {
      const requests = (await api("GET", `/api/groups/${room.id}/requests`)).body.requests as any[];
      return requests.filter(row => row.verb === "wake" && row.state === "done");
    }).toHaveLength(12);
    expect((await api("POST", `/api/groups/${room.id}/project/control/stop`, {})).status).toBe(200);
    expect(rows("SELECT run_state FROM project_settings WHERE group_id=?", room.id)).toEqual([{ run_state: "paused" }]);
  }, 150000);

  it("three lead wakes without progress pause the goal with one line, and the paused goal holds the lead", { tags: ["nightly"], timeout: 200000 }, async () => {
    for (const existing of (await api("GET", "/api/bots?messages=0")).body.bots) await api("PATCH", `/api/bots/${existing.id}`, { hidden: true });
    const lead = await bot("Finch", "looper");
    const worker = await bot("Jax", "verification");
    const heldWorker = await bot("Held worker", "heldWorker");
    const room = await project(lead, worker, heldWorker);
    const releaseResult = () => writeFileSync(join(fixture.info.dataDir, "held-result-release"), "");
    onTestFailed(releaseResult);
    const heldHandoff = () => rows<{ id: string; verb: string; state: string; dispatched_at: number | null }>(
      "SELECT id,verb,state,dispatched_at FROM room_requests WHERE group_id=? AND from_bot_id=? AND to_bot_id=?", room.id, lead.id, heldWorker.id,
    )[0];
    // Keep this handoff in flight while an independent owner send starts the three quick result wakes.
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "LEAD_PRIME: start the long task" })).status).toBe(202);
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "held-result-seen")), { timeout: 30000 }).toBe(true);
    const admitted = heldHandoff();
    expect(admitted).toMatchObject({ state: "running", dispatched_at: expect.any(Number) });

    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "LEAD_ASSIGN: get it done" })).status).toBe(202);
    await expect.poll(async () => (await messages(room.threadId)).some((m) => m.actorKind === "murage" && /3 team steps without progress/.test(m.tool?.name ?? "")), { timeout: 90000 }).toBe(true)
      .catch(async (error) => { throw new Error(`${error}\n${lines(await messages(room.threadId))}`); });
    const goal = rows<{ state: string; state_reason: string; lead_wakes: number; no_progress: number }>("SELECT state, state_reason, lead_wakes, no_progress FROM project_goals WHERE group_id=?", room.id)[0];
    expect(goal).toMatchObject({ state: "paused", no_progress: 3 });
    expect(goal.state_reason).toMatch(/3 team steps without progress/);
    // goal mode: the conversation cap did not stop it first
    expect((await messages(room.threadId)).some((m) => /6 team steps/.test(m.tool?.name ?? ""))).toBe(false);
    expect(heldHandoff()).toEqual(admitted);
    releaseResult();
    // the next result's wake waits: the goal is paused
    await expect.poll(async () => ((await api("GET", `/api/groups/${room.id}/requests?open=1`)).body.requests as any[])
      .some((request) => request.verb === "wake" && request.state === "queued" && request.refusalLine === "Paused"), { timeout: 30000 }).toBe(true);
    await expect.poll(() => rows(
      `SELECT wake.state, wake.refusal, work.state AS worker_state
       FROM room_requests wake JOIN json_each(wake.payload_text) result JOIN room_requests work ON work.id=?
       WHERE wake.group_id=? AND wake.to_bot_id=? AND wake.target_thread_id=? AND wake.verb='wake'
       AND CASE WHEN result.type='object' THEN json_extract(result.value,'$.requestId') END=work.id`,
      admitted.id, room.id, lead.id, room.threadId,
    ), { timeout: 30000 }).toEqual([{ state: "queued", refusal: "project_paused", worker_state: "done" }]);
    // Check the fourth quick handoff independently. Legacy desk asks dispatch through their own queue.
    await expect.poll(() => rows(
      "SELECT verb,state,refusal,dispatched_at FROM room_requests WHERE group_id=? AND from_bot_id=? AND to_bot_id=? ORDER BY created_at",
      room.id, lead.id, worker.id,
    ).slice(3), { timeout: 30000 }).toEqual(admitted.verb === "room_turn"
      ? [{ verb: "room_turn", state: "queued", refusal: "project_paused", dispatched_at: null }]
      : [{ verb: "ask", state: "done", refusal: null, dispatched_at: expect.any(Number) }]);
    expect((await messages(room.threadId)).filter((m) => /3 team steps without progress/.test(m.tool?.name ?? ""))).toHaveLength(1);

    // Stop all: the waiting wake is cancelled and the project paused
    const stopped = await api("POST", `/api/groups/${room.id}/project/control/stop`, {});
    expect(stopped.status).toBe(200);
    expect(stopped.body.stopped.requests).toBeGreaterThanOrEqual(1);
    expect(((await api("GET", `/api/groups/${room.id}/requests?open=1`)).body.requests as any[]).filter((request) => request.state === "queued")).toEqual([]);
    expect(rows<{ run_state: string }>("SELECT run_state FROM project_settings WHERE group_id=?", room.id)[0].run_state).toBe("paused");

    // a steering note waits for resume, then reaches the lead as a wake
    const note = await api("POST", `/api/groups/${room.id}/project/control/redirect`, { clientId: "redirect-client-0001", text: "Pricing first, then the FAQ." });
    expect(note.status).toBe(200);
    const again = await api("POST", `/api/groups/${room.id}/project/control/redirect`, { clientId: "redirect-client-0001", text: "Pricing first, then the FAQ." });
    expect(again.body.requestId).toBe(note.body.requestId);
    await expect.poll(async () => ((await api("GET", `/api/groups/${room.id}/requests?open=1`)).body.requests as any[]).find((request) => request.id === note.body.requestId)?.refusalLine, { timeout: 15000 }).toBe("Paused");
    const resumed = await api("POST", `/api/groups/${room.id}/project/control/resume`, {});
    expect(resumed.status).toBe(200);
    // no cards yet, so the goal goes back to planning (SPEC-P 5.3 resume)
    expect(resumed.body).toMatchObject({ settings: { runState: "running" }, goal: { state: "planning" } });
    await expect.poll(async () => rows<{ state: string }>("SELECT state FROM room_requests WHERE id=?", note.body.requestId)[0].state, { timeout: 30000 }).not.toBe("queued");
    // and the owner pauses it again from the strip
    const paused = await api("POST", `/api/groups/${room.id}/project/control/pause`, {});
    expect(paused.body).toMatchObject({ settings: { runState: "paused", runStateReason: "Paused by you" }, goal: { state: "paused" } });
    await api("POST", `/api/groups/${room.id}/project/control/stop`, {});
  });

  it("a routine in a project is queued by lane R and answered by the lead in the project's chat", async () => {
    const lead = await bot("Rowan", "verification"), worker = await bot("Ivy", "verification");
    const room = await project(lead, worker);
    expect((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === lead.id).partitionedAt).toBeUndefined();
    const created = await api("POST", "/api/routines", {
      name: "Morning notes", prompt: "ROUTINE_NOTES write the morning notes", target: "room-goal", groupId: room.id, botId: lead.id,
      runOn: "ember", schedule: { type: "once", at: Date.now() + 60 * 60_000 }, durationMinutes: 30,
    });
    expect(created.status).toBe(201);
    expect((await api("POST", `/api/routines/${created.body.routine.id}/run`)).status).toBe(201);
    await expect.poll(() => rows<{ state: string; to_bot_id: string }>("SELECT state, to_bot_id FROM room_requests WHERE group_id=? AND verb='routine'", room.id)[0], { timeout: 60000 })
      .toMatchObject({ state: "done", to_bot_id: lead.id });
    await expect.poll(async()=>rows<{n:number}>("SELECT COUNT(*) AS n FROM usage_ledger WHERE group_id=?",room.id)[0]?.n,{timeout:10000}).toBeGreaterThan(0);
    const usage=await api("GET",`/api/groups/${room.id}/usage`);
    expect(usage.status).toBe(200);expect(usage.body.totals.workMs).toBeGreaterThanOrEqual(0);
    expect(rows<{n:number}>("SELECT COUNT(*) AS n FROM usage_ledger WHERE group_id=? AND request_id IS NULL",room.id)[0]?.n).toBe(0);
    const thread = await messages(room.threadId);
    const asked = thread.findIndex((m) => m.role === "user" && String(m.text ?? "").includes("ROUTINE_NOTES"));
    expect(asked).toBeGreaterThanOrEqual(0);
    expect(thread.slice(asked + 1).some((m) => m.from?.botId === lead.id && m.kind === "text")).toBe(true);
  }, 90000);

  it("an ongoing project's routine runs its card in the desk and delivers its result", async () => {
    const lead = await bot("Sage", "verification"), worker = await bot("Ren", "verification");
    const room = await project(lead, worker);
    run("DELETE FROM project_goals WHERE group_id=?", room.id);
    run("UPDATE project_settings SET mode='ongoing' WHERE group_id=?", room.id);
    const created = await api("POST", "/api/routines", {
      name: "Weekly report", prompt: "ROUTINE_REPORT write the weekly report", target: "room-goal", groupId: room.id, botId: worker.id,
      runOn: "ember", schedule: { type: "once", at: Date.now() + 60 * 60_000 }, durationMinutes: 30,
    });
    expect(created.status).toBe(201);
    expect((await api("POST", `/api/routines/${created.body.routine.id}/run`)).status).toBe(201);
    await expect.poll(() => rows<{ state: string; outcome_note: string }>("SELECT state, outcome_note FROM room_requests WHERE group_id=? AND verb='routine'", room.id)[0], { timeout: 30000 })
      .toMatchObject({ state: "done", outcome_note: "card run queued" });
    const card = rows<{ id: string; title: string; assignee_bot_id: string }>("SELECT id, title, assignee_bot_id FROM project_work_items WHERE group_id=?", room.id);
    expect(card).toEqual([expect.objectContaining({ title: "Weekly report", assignee_bot_id: worker.id })]);
    const routineRow = rows<{ id: string; root_id: string; root_thread_id: string }>("SELECT id, root_id, root_thread_id FROM room_requests WHERE group_id=? AND verb='routine'", room.id)[0];
    // the card's run is the routine's child: its lineage, nobody watching
    expect(rows<Record<string, unknown>>("SELECT verb, to_bot_id, parent_id, root_id, root_thread_id, unattended FROM room_requests WHERE group_id=? AND work_item_id=? AND verb='assign'", room.id, card[0].id))
      .toEqual([{ verb: "assign", to_bot_id: worker.id, parent_id: routineRow.id, root_id: routineRow.root_id, root_thread_id: room.threadId, unattended: 1 }]);
    await expect.poll(() => rows<{ state: string }>("SELECT state FROM project_work_items WHERE id=?", card[0].id)[0].state, { timeout: 45000 }).toBe("done");
    expect((await messages(room.threadId)).some((m) => m.from?.botId === worker.id && m.kind === "text" && m.copyOf?.threadId)).toBe(true);
  }, 60000);

  // MAIN-RULING :31925 (design r4 8.2): goal create and Start are retired goal writes: 409 with the one line, the old goal keeps its state
  // and revision, and no goal-start wake is queued. Ended with goals: "starting a goal wakes the unpartitioned lead once, in the project's chat".
  it("R3c C1: creating or starting a goal is the retired-goal refusal; the old goal and the lead's wakes stay as they were", async () => {
    const lead = await bot("Nova", "verification"), worker = await bot("Kai", "verification");
    const room = await project(lead, worker);
    run("UPDATE project_goals SET state='draft', started_at=NULL WHERE group_id=?", room.id);
    const goals = () => rows<{ id: string; state: string; revision: number }>("SELECT id, state, revision FROM project_goals WHERE group_id=? ORDER BY id", room.id);
    const before = goals();
    expect(before, "setup: the old goal from its own writer").toEqual([{ id: `goal-${room.id}`, state: "draft", revision: expect.any(Number) }]);
    expect(await api("POST", `/api/groups/${room.id}/project/goals`, { title: "Launch the FAQ", criteria: ["The FAQ is live", "It answers pricing"] }))
      .toEqual({ status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } });
    expect(await api("PATCH", `/api/groups/${room.id}/project/goals/${before[0].id}`, { expectedRevision: before[0].revision, action: "start" }))
      .toEqual({ status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } });
    expect(goals()).toEqual(before);
    expect(rows("SELECT id FROM room_requests WHERE group_id=? AND admission_key LIKE 'wake:goal-start:%'", room.id)).toEqual([]);
  }, 90000);

  it("control routes answer only for an open project, and check their bodies", async () => {
    const lead = await bot("Lead2", "verification"), worker = await bot("Worker2", "verification");
    const plain = (await api("POST", "/api/groups", { name: "Plain", memberIds: [lead.id, worker.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } })).body.group;
    expect((await api("POST", `/api/groups/${plain.id}/project/control/pause`, {})).status).toBe(404);
    const room = await project(lead, worker);
    expect((await api("POST", `/api/groups/${room.id}/project/control/pause`, { extra: 1 })).status).toBe(400);
    expect((await api("POST", `/api/groups/${room.id}/project/control/redirect`, { clientId: "short", text: "x" })).status).toBe(400);
    // R refuses to resume the goal (goals are off): the project stays paused
    expect((await api("POST", `/api/groups/${room.id}/project/control/pause`, {})).status).toBe(200);
    expect((await api("PATCH", "/api/config", { features: { projectsGoals: false } })).status).toBe(200);
    try {
      expect((await api("POST", `/api/groups/${room.id}/project/control/resume`, {})).body).toEqual({ error: "not_allowed", reason: "Paused: goals are off" });
      expect(rows<{ run_state: string }>("SELECT run_state FROM project_settings WHERE group_id=?", room.id)[0].run_state).toBe("paused");
    } finally {
      await api("PATCH", "/api/config", { features: { projectsGoals: true } });
    }
    run("UPDATE project_settings SET closed_at=5 WHERE group_id=?", room.id);
    expect((await api("POST", `/api/groups/${room.id}/project/control/resume`, {})).body).toEqual({ error: "not_allowed", reason: "This project is closed." });
    // SU01/SU02 (MAIN-RULING 2026-12-15T20:06Z): 1.0.26 has no goal, lead-for-goal or Board control, so no answer here tells the owner to
    // pick a lead or turn the board on. An old goal that cannot go on keeps Resume refused (fail-closed: its paused goal still holds the
    // project's wakes and routines, so a "Resumed" would run nothing) and changes nothing. Every row runs, then one comparison, so a
    // base run shows every row's answer.
    const goalState = () => rows<{ state: string }>("SELECT state FROM project_goals WHERE group_id=?", room.id)[0].state;
    const runState = () => rows<{ run_state: string }>("SELECT run_state FROM project_settings WHERE group_id=?", room.id)[0].run_state;
    const STUCK = { status: 409, body: { error: "not_allowed", reason: "This project's goal from before the update can't go on, so the project stays paused." } };
    const seen: Array<{ label: string; status: number; body: unknown; runState: string; goal: string }> = [];
    const resumeOldGoal = async (label: string, goal: string) => {
      run("UPDATE project_settings SET run_state='paused' WHERE group_id=?", room.id);
      run("UPDATE project_goals SET state=? WHERE group_id=?", goal, room.id);
      const answer = await api("POST", `/api/groups/${room.id}/project/control/resume`, {});
      seen.push({ label, status: answer.status, body: answer.body, runState: runState(), goal: goalState() });
    };
    run("UPDATE project_settings SET closed_at=NULL, lead_bot_id=NULL WHERE group_id=?", room.id);
    await resumeOldGoal("no lead, paused goal", "paused");
    // Round 16 (D3): a lead who is not a member cannot resume a working goal
    const outsider = await bot("Outsider2", "verification");
    run("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?", outsider.id, room.id);
    await resumeOldGoal("lead not a member, working goal", "working");
    await resumeOldGoal("lead not a member, paused goal", "paused");
    // the board turned off in 1.0.25 (no Board control in 1.0.26)
    run("UPDATE project_settings SET lead_bot_id=?, parts=json_set(parts, '$.board', json('false')) WHERE group_id=?", lead.id, room.id);
    await resumeOldGoal("board off, paused goal", "paused");
    // the Inbox goal rows (ProjectInboxRows.tsx goalAction -> PATCH goals/:id): Send back with no lead names no lead to pick
    run("UPDATE project_settings SET lead_bot_id=NULL WHERE group_id=?", room.id);
    run("UPDATE project_goals SET state='awaiting_signoff' WHERE group_id=?", room.id);
    const signoff = (await api("GET", `/api/groups/${room.id}/project`)).body.goal as { id: string; revision: number };
    expect(signoff, "setup: the project read shows the goal").toBeTruthy();
    const back = await api("PATCH", `/api/groups/${room.id}/project/goals/${signoff.id}`, { expectedRevision: signoff.revision, action: "send_back", note: "Please revise this." });
    seen.push({ label: "Inbox Send back, no lead", status: back.status, body: back.body, runState: runState(), goal: goalState() });
    // MAIN-RULING :31925: Send back is a retired goal write, so its answer is the one line (it still names no lead to pick) and the goal
    // keeps its revision. Ended with goals: "Send back with no lead says the goal's lead is not in this project".
    expect(rows<{ revision: number }>("SELECT revision FROM project_goals WHERE id=?", signoff.id)[0].revision).toBe(signoff.revision);
    expect(seen).toEqual([
      { label: "no lead, paused goal", ...STUCK, runState: "paused", goal: "paused" },
      { label: "lead not a member, working goal", ...STUCK, runState: "paused", goal: "working" },
      { label: "lead not a member, paused goal", ...STUCK, runState: "paused", goal: "paused" },
      { label: "board off, paused goal", ...STUCK, runState: "paused", goal: "paused" },
      { label: "Inbox Send back, no lead", status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" }, runState: "paused", goal: "awaiting_signoff" },
    ]);
    // a caller with no proof gets nothing that confirms the route
    const bare = await fetch(`${fixture.info.url}/api/groups/${room.id}/project/control/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(bare.status).toBe(404);
  }, 60000);

  // Round 12 (L6): through the real settings route, a patch that sets no
  // lead queues no held review wake; a lead appearing queues it.
  it("queues a held review wake only when a lead appears on the settings route", async () => {
    const lead = await bot("Held lead", "verification"), worker = await bot("Held worker", "verification");
    const room = await project(lead, worker);
    const patch = async (body: Record<string, unknown>) => {
      const revision = (await api("GET", `/api/groups/${room.id}/project`)).body.settings.revision;
      return (await api("PATCH", `/api/groups/${room.id}/project/settings`, { expectedRevision: revision, ...body })).status;
    };
    expect(await patch({ leadBotId: null })).toBe(200);
    const card = `held-${room.id}`, runId = `held-run-${room.id}`;
    run(`INSERT INTO project_work_items (id, group_id, goal_id, number, title, state, position, assignee_bot_id, generation, created_by, created_at, updated_at)
      VALUES (?, ?, ?, 90, 'Held card', 'review', 90, ?, 1, 'owner', 1, 1)`, card, room.id, `goal-${room.id}`, worker.id);
    run(`INSERT INTO room_requests (id, root_id, group_id, work_item_id, project_goal_id, card_generation, verb, from_kind, to_bot_id, origin, root_thread_id,
      audience_fingerprint, not_owner_audience, unattended, admission_key, state, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, 1, 'assign', 'owner', ?, 'desktop', ?, 'owner', 0, 0, ?, 'done', 1, 2)`, runId, runId, room.id, card, `goal-${room.id}`, worker.id, room.threadId, `assign:card:${card}:1:1`);
    const wakes = () => rows<{ to_bot_id: string }>("SELECT to_bot_id FROM room_requests WHERE admission_key LIKE ?", `wake:review:${runId}%`);
    expect(await patch({ parallelCards: 2 })).toBe(200);
    expect(wakes()).toEqual([]);
    expect(await patch({ leadBotId: lead.id })).toBe(200);
    expect(wakes()).toEqual([{ to_bot_id: lead.id }]);
  }, 60000);

  // W-REVIEWWAKE (ASTRA ba5c58abc0 High, P01b, index.ts reviewWake / queueHeldProjectReviewWakes): a screen opened thread B; the
  // owner card waiting in review wakes the lead on Main, never on the thread a screen has open.
  it("W-REVIEWWAKE: thread B is open; a lead appearing on the settings route queues the held review wake on Main, not on B", async () => {
    const lead = await bot("Wake lead", "verification"), worker = await bot("Wake worker", "verification");
    const room = await project(lead, worker);
    const b = (await api("POST", `/api/groups/${room.id}/tasks`, { title: "Thread B" })).body.task.threadId as string;
    expect({ open: ((await api("GET", "/api/bots")).body.groups as any[]).find((g) => g.id === room.id)?.threadId, notMain: b !== room.threadId }).toEqual({ open: b, notMain: true });
    const patch = async (body: Record<string, unknown>) => {
      const revision = (await api("GET", `/api/groups/${room.id}/project`)).body.settings.revision;
      return (await api("PATCH", `/api/groups/${room.id}/project/settings`, { expectedRevision: revision, ...body })).status;
    };
    expect(await patch({ leadBotId: null })).toBe(200);
    // fixture state only: an owner card whose run finished into review while the room had no lead (the routes below are real)
    const card = `wake-${room.id}`, runId = `wake-run-${room.id}`;
    run(`INSERT INTO project_work_items (id, group_id, goal_id, number, title, state, position, assignee_bot_id, generation, created_by, created_at, updated_at)
      VALUES (?, ?, ?, 91, 'Wake card', 'review', 91, ?, 1, 'owner', 1, 1)`, card, room.id, `goal-${room.id}`, worker.id);
    run(`INSERT INTO room_requests (id, root_id, group_id, work_item_id, project_goal_id, card_generation, verb, from_kind, to_bot_id, origin, root_thread_id,
      audience_fingerprint, not_owner_audience, unattended, admission_key, state, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, 1, 'assign', 'owner', ?, 'desktop', ?, 'owner', 0, 0, ?, 'done', 1, 2)`, runId, runId, room.id, card, `goal-${room.id}`, worker.id, room.threadId, `assign:card:${card}:1:1`);
    expect(await patch({ leadBotId: lead.id })).toBe(200);
    expect(rows<{ to_bot_id: string; onMain: number; onB: number }>("SELECT to_bot_id, target_thread_id = ? AS onMain, target_thread_id = ? AS onB FROM room_requests WHERE admission_key LIKE ?", room.threadId, b, `wake:review:${runId}%`))
      .toEqual([{ to_bot_id: lead.id, onMain: 1, onB: 0 }]);
  }, 60000);

  // Round 12 (L6, S2): deleting a project conversation through the routes
  // (a task thread, a member's desk, the member itself) marks the lead's
  // cards made after its messages stale, and the deletion still succeeds.
  describe("deleting a project conversation marks the lead's later cards stale", () => {
    const leadCard = (room: { id: string }, lead: { id: string }, id: string, number: number) => run(`INSERT INTO project_work_items
      (id, group_id, goal_id, number, title, state, position, source_message_ids, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'Lead card', 'todo', ?, '[]', ?, ?, ?)`,
      id, room.id, `goal-${room.id}`, number, number, lead.id, Date.now() + 60_000, Date.now() + 60_000);
    const stale = (id: string) => rows<{ stale: number }>("SELECT stale FROM project_work_items WHERE id=?", id)[0]?.stale;
    const deleted = async (path: string) => {
      let result = await api("DELETE", path);
      await expect.poll(async () => result.status === 409 ? (result = await api("DELETE", path)).status : result.status, { timeout: 20_000 }).toBe(200);
    };
    const deskOf = async (room: { id: string }, worker: { id: string }) => {
      run("UPDATE project_goals SET review=0 WHERE group_id=?", room.id);
      const created = await api("POST", `/api/groups/${room.id}/board/cards`, { clientId: `desk-${worker.id}`, goalId: `goal-${room.id}`, title: "Desk work", assigneeBotId: worker.id });
      expect(created.status).toBe(200);
      expect((await api("PATCH", `/api/groups/${room.id}/board/cards/${created.body.card.id}`, { action: "start", expectedRevision: created.body.card.revision })).status).toBe(200);
      await expect.poll(() => rows<{ state: string }>("SELECT state FROM project_work_items WHERE id=?", created.body.card.id)[0].state, { timeout: 30000 }).toBe("done");
      return rows<{ desk_thread_id: string }>("SELECT desk_thread_id FROM project_work_items WHERE id=?", created.body.card.id)[0].desk_thread_id;
    };

    it("a task thread of the project", async () => {
      const lead = await bot("Task lead", "verification"), worker = await bot("Task worker", "verification");
      const room = await project(lead, worker);
      const task = (await api("POST", `/api/groups/${room.id}/tasks`, {})).body.group.threadId as string;
      expect((await api("POST", `/api/groups/${room.id}/messages`, { threadId: task, text: "Plan around the 12 price." })).status).toBeLessThan(300);
      await expect.poll(async () => (await messages(task)).length, { timeout: 20_000 }).toBeGreaterThan(0);
      leadCard(room, lead, `task-card-${room.id}`, 91);
      await deleted(`/api/groups/${room.id}/tasks/${task}`);
      expect(stale(`task-card-${room.id}`)).toBe(1);
    }, 60000);

    it("a member's project desk conversation", async () => {
      const lead = await bot("Desk lead", "verification"), worker = await bot("Desk worker", "verification");
      const room = await project(lead, worker);
      const desk = await deskOf(room, worker);
      leadCard(room, lead, `desk-card-${room.id}`, 92);
      await deleted(`/api/bots/${worker.id}/tasks/${desk}`);
      expect(stale(`desk-card-${room.id}`)).toBe(1);
    }, 60000);

    it("a member with its desks", async () => {
      const lead = await bot("Gone lead", "verification"), worker = await bot("Gone worker", "verification");
      const room = await project(lead, worker);
      await deskOf(room, worker);
      leadCard(room, lead, `gone-card-${room.id}`, 93);
      await deleted(`/api/bots/${worker.id}`);
      expect(stale(`gone-card-${room.id}`)).toBe(1);
    }, 60000);
  });
});
