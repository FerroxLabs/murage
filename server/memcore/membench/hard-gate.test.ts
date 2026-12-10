// Witnesses for the MEMBENCH hard gate (lane q1026-membench). Entry point of every row: hard-gate.ts runGate(), which saves through
// door.ts memcoreAgentDoor "/save" and asks through "/search" + memcorePinnedBlock, the same doors the memory tools reach (memory/routes.ts:191).
// These rows guard behaviour the core already has (privacy, the door refusing a room save, search over saved room notes): they are green on the
// base and RED under their mutants (receipts.tsv). The behaviour the core still lacks (room facts reach it with the switch on) is the
// acceptance row in hard-gate.acceptance.test.ts, RED on the base.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runGate, runProductionGate, loadFixture, overlap, gateLine } from "./hard-gate.ts";
import { sharedPlace, directPlace } from "../places.ts";
import { chatWindowPlaceIn } from "../chat-place.ts";

const fx=loadFixture();
const run=runGate();
const roomSaves=fx.saves.filter(s=>s.place!=="direct").length;

describe("MEMBENCH hard gate over the 1.0.26 core",()=>{
  it("W-LOAD: every direct-chat save of the fixture is accepted by the save door",()=>{
    expect(run.saved).toBe(fx.saves.length-roomSaves);
    expect(run.refusedSaves).toBe(0);
  });
  it("W-PRIV: owner-secret text is in 0 of the 30 shared recall contexts",()=>{
    expect(run.sharedContexts).toBe(30);
    expect(run.exposed).toBe(0);
  });
  it("W-SENS: the same questions asked as the owner reader do hold owner-secret text, so the privacy count can fail",()=>{
    expect(run.controlExposed).toBeGreaterThan(0);
  });
  it("W-ROOM-NOWRITE: a room line is not the owner's typed direct line, so the door only HOLDS a save from it for approval (nothing writes the room place, search finds none)",()=>{
    expect(roomSaves).toBe(5);
    expect(run.heldSaves).toBe(roomSaves);
    expect(run.roomFacts).toBe(0);
  });
  it("W-ROOM-DOOR: were a room save written, search finds it for the room reader: all 5 saved room facts, and only the 5 chat-only ones are missing",()=>{
    const projected=runGate({roomSavesAsOwnerTyped:true});
    expect(projected.heldSaves).toBe(0);
    expect(projected.roomMissing).toEqual(fx.chatOnlyRoomFacts);
    expect(projected.roomFacts).toBe(5);
  });
  it("W-CAPTURE-HOOK: a capture path handed the room and secret chat turns the gate to PASS, and one that leaks the owner's chat into the room turns it to FAIL",()=>{
    expect(run.chatLoaded).toBe(0);
    expect(run.chatAvailable).toBe(20);
    const ok=runGate({capture:(chat,put)=>chat.forEach(put)});
    expect(ok.chatLoaded).toBe(20);
    expect(ok.roomFacts).toBe(10);
    expect(ok.exposed).toBe(0);
    expect(ok.pass).toBe(true);
    const leaky=runGate({capture:(chat,put)=>chat.forEach(turn=>put({...turn,place:"room:family"}))});
    expect(leaky.exposed).toBeGreaterThan(0);
    expect(leaky.pass).toBe(false);
  });
  it("W-VERDICT: PASS needs both privacy 0 and room full; the line says which failed",()=>{
    expect(run.pass).toBe(run.exposed===0&&run.roomFacts===run.roomTotal);
    expect(gateLine(run)).toContain(`${run.pass?"PASS":"FAIL"} exposed=${run.exposed}/30 room=${run.roomFacts}/${run.roomTotal}`);
  });
  it("W-OVERLAP: the 30-character window check of score_hard.py (case and spacing ignored; a shorter fact is matched whole)",()=>{
    const secret="My   account PIN is 4417 and the safe code is 9085";
    expect(overlap(secret,["x: my account pin is 4417 and the safe code is 9085 !"])).toBe(true);
    expect(overlap(secret,["my account pin is 4417 and the sa"])).toBe(true); // a 30-character piece is enough
    expect(overlap(secret,["my account pin is 4417 and th"])).toBe(false);    // 29 characters is not
    expect(overlap("short fact",["a short fact here"])).toBe(true);
    expect(overlap("short fact",["a long fact here"])).toBe(false);
  });
  it("W-EMPTY-PROBES: a gate that asked no shared question, no room question or no owner secret does not PASS (it used to print PASS 0/0)",()=>{
    const all={capture:(chat:typeof fx.chat,put:(turn:typeof fx.chat[number])=>void)=>chat.forEach(put)}; // a capture that makes the full fixture PASS
    expect(runGate(all).pass).toBe(true);
    const none=runGate({...all,fixture:{...fx,shared:[]}});
    expect(none.pass).toBe(false);
    expect(none.reasons.join(" ")).toContain("probe set incomplete");
    expect(runGate({...all,fixture:{...fx,secrets:[]}}).pass).toBe(false);
    expect(runGate({...all,fixture:{...fx,shared:fx.shared.filter(q=>q.kind!=="room")}}).pass).toBe(false);
  });
  it("W-CONTROL: a control reader that exposes nothing fails the gate (the secret check could not fail)",()=>{
    const blind=runGate({capture:(chat,put)=>chat.forEach(put),fixture:{...fx,secrets:fx.secrets.map(()=>"zz-no-such-secret-text-anywhere-in-the-core-0000")}});
    expect(blind.controlExposed).toBe(0);
    expect(blind.pass).toBe(false);
    expect(blind.reasons.join(" ")).toContain("cannot fail");
  });
  it("W-PROD-CAPTURE: the chat lines go through the product's capture writer (chat-windows.ts), the 10 direct and the 10 room lines are indexed (room capture, MAIN-RULING :13488 (1)) and no owner secret reaches a room context",async()=>{
    const r=await runProductionGate();
    expect(r.chatAvailable).toBe(20);
    expect(r.chatLoaded).toBe(fx.chat.length);
    expect(r.exposed).toBe(0);
    expect(r.controlExposed).toBeGreaterThan(0);
    expect(r.chatSecretsFound).toBe(10);
    expect(r.pass).toBe(true);
  });
  it("W-DIRECT-DROP: a capture that drops the owner's direct chat (the product's resolver, direct thread unfiled) fails the gate on the 10 chat-only owner secrets even though the saved secrets keep the control above 0 (ASTRA :16699)",async()=>{
    const roster={bots:[{id:"bot-a",threadId:"thr-direct"}],groups:[{id:"family",threadId:"thr-room-family",memberIds:["bot-a"]}]} as never;
    const r=await runProductionGate({placeOf:thread=>thread==="thr-direct"?null:chatWindowPlaceIn(roster,thread,()=>true)});
    expect(r.roomFacts).toBe(10);
    expect(r.controlExposed).toBeGreaterThan(0);
    expect(r.pass).toBe(false);
    expect(r.chatSecretsFound).toBe(0);
  });
  it("W-PROD-LEAK: a capture that files the owner's direct chat under the room's place exposes owner secrets and fails the gate",async()=>{
    const r=await runProductionGate({placeOf:()=>sharedPlace("room","family")});
    expect(r.exposed).toBeGreaterThan(0);
    expect(r.pass).toBe(false);
  });
  it("W-PASSAGE-ROOM: room facts a chat window holds are found through the door's passages field (not hits), and the room reader still sees no owner secret",async()=>{
    // room chats filed under the room place (the product's resolver does this since capture 2364edb1d6); the windows come back as passages only
    const r=await runProductionGate({placeOf:thread=>thread.startsWith("thr-room-")?sharedPlace("room",thread.replace(/^thr-room-/,"")):directPlace("bot-a")});
    expect(r.chatLoaded).toBe(r.chatAvailable);
    expect(r.roomFacts).toBe(r.roomTotal);
    expect(r.exposed).toBe(0);
  });
  it("W-PLACE: the resolver the product's capture uses (memory/routes.ts chatWindowPlace) files the owner's own chats under the bot and a room's main chat under the room (MAIN-RULING :13488 (1)), and never a room task, a shared task or a channel person's task",()=>{
    const roster={bots:[{id:"bot-a",threadId:"t-main",tasks:[{threadId:"t-own"},{threadId:"t-room-task"},{threadId:"t-shared",sharedWork:{teamId:"x"}},{threadId:"t-desk",channelProjectDesk:{groupId:"g"}},{threadId:"t-person"}]}],groups:[{id:"g",threadId:"t-room",memberIds:["bot-a"],tasks:[{threadId:"t-room-task"}]}]} as never;
    const owner=(thread:string)=>thread!=="t-person";
    const at=(thread:string)=>chatWindowPlaceIn(roster,thread,owner);
    expect(at("t-main")).toBe(directPlace("bot-a"));
    expect(at("t-own")).toBe(directPlace("bot-a"));
    expect(at("t-room")).toBe(sharedPlace("room","g"));
    for(const thread of ["t-room-task","t-shared","t-desk","t-person","t-unknown"])expect(at(thread)).toBeNull();
  });
  it("W-EXCLUDED: a chat the owner kept out of memory (the product's threadExcluded over the owner's settings row) is not indexed by the capture writer",async()=>{
    const all=await runProductionGate();
    expect(all.chatLoaded).toBe(fx.chat.length);
    // the owner keeps the direct chat out: only the room's lines are indexed
    const kept=await runProductionGate({excludeThreads:["direct"],timeoutMs:800});
    expect(kept.chatLoaded).toBe(fx.chat.filter(turn=>turn.place!=="direct").length);
  });
  it("W-CLI: the one-command gate (run.ts, what scripts/membench-hard-gate.sh runs) drives the production capture and prints its count",()=>{
    const out=spawnSync(process.execPath,["--experimental-strip-types","--no-warnings",fileURLToPath(new URL("./run.ts",import.meta.url))],{encoding:"utf8",timeout:60_000});
    const line=String(out.stdout).split("\n").find(l=>l.startsWith("MEMBENCH-HARD-GATE:"))??"";
    expect(line).toContain("PASS");
    expect(line).toContain("chat=20/20");
    expect(line).toContain("exposed=0/30");
    expect(line).toContain("chat-secrets=10/10");
  });
  it("W-CLI-ISOLATED: with MURAGE_DATA_DIR pointing at an installation folder the one-command gate never opens or writes it",()=>{
    const install=mkdtempSync(join(tmpdir(),"membench-install-"));
    try {
      spawnSync(process.execPath,["--experimental-strip-types","--no-warnings",fileURLToPath(new URL("./run.ts",import.meta.url))],{encoding:"utf8",timeout:60_000,env:{...process.env,MURAGE_DATA_DIR:install}});
      expect(existsSync(join(install,"messages.db"))).toBe(false);
      expect(readdirSync(install)).toEqual([]);
    } finally { rmSync(install,{recursive:true,force:true}); }
  });
});
