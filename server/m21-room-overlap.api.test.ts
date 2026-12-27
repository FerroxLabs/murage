// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SOCKET TEST (real server, real HTTP), GUARD: M21 in a room (NEXT #1, self-review H3: recordTurnObject writerBotId at the save route in
// index.ts). Two members' turns are open in one room at once, started the way the room starts each member (runGroupMemberTurn) by a
// fixture seam at room creation. The internal tools have one owner per thread (index.ts internalTurnOwners): starting the newer member's
// turn retires the older member's token, so the older member's save is refused (401) and writes nothing, and every save the route accepts
// is the current owner's, which is also the room's newest open turn. Keyed by writerBotId or by the newest turn, the save lands on the
// same turn, so this row passes on the build before writerBotId too: it is a guard, not a witness (r24 evidence in the lane's job dir).
// The saving member's block goes with its forgotten reply (the save, the forget and the library reads are the production routes).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const instrumentation = `
process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
const {registerHooks}=await import('node:module');
registerHooks({load(url,context,next){
 if(!url.endsWith('/server/index.ts'))return next(url,context);
 const fs=process.getBuiltinModule('node:fs');let source=fs.readFileSync(new URL(url),'utf8');
 const anchor='let group = store.createGroup(name, memberIds.filter(id => !stagedMembers.includes(id)), false, section, setup);';
 if(!source.includes(anchor))throw Error('room overlap seed anchor missing');
 source=source.replace(anchor,anchor+\`
 if(name==='M21 overlap room'){
   store.appendMessage(group.threadId,{role:'user',kind:'text',text:'Go on. __fixture_hold_authority__ M21_ROOM_OVERLAP'});
   // Wait for the first engine's dump so the newer turn cannot retire it before launch.
   const fs = process.getBuiltinModule('node:fs'), history = process.env.FAKE_CLAUDE_DUMP_HISTORY;
   fs.watchFile(history, {interval:100}, current => {
     if(!current.size) return;
     fs.unwatchFile(history);
     void runGroupMemberTurn(group.id,group.threadId,memberIds[1],0);
   });
   setTimeout(()=>void runGroupMemberTurn(group.id,group.threadId,memberIds[0],0),1500);
 }
 \`);
 return {format:'module-typescript',shortCircuit:true,source};
}});
`;

let fixture: VerificationServer | undefined, desktop: Record<string, string> = {};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) => {
  const response = await fetch(`${fixture!.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
type Dump = { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
const envOf = (turn: Dump) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env ?? {}).find(env => env.MURAGE_COMMS_TOKEN) ?? {};
/** The open turn of one member (by the name the room prompt gives it) for a tag, from the dump log (one JSON line per dumped turn). */
const turnOf = async (tag: string, member: string): Promise<Dump> => {
  for (const started = Date.now(); Date.now() - started < 30_000; await sleep(100)) {
    try {
      for (const line of readFileSync(fixture!.fixtureDumpLogPath, "utf8").trim().split("\n").reverse()) {
        if (!line.includes(tag) || !line.includes(member)) continue;
        return withTurnSecrets(JSON.parse(line)) as Dump;
      }
    } catch { /* not yet */ }
  }
  let seen = "no dump log";
  try { seen = readFileSync(fixture!.fixtureDumpLogPath, "utf8").trim().split("\n").map(line => { const dump = JSON.parse(line) as Dump & { prompt?: unknown }; return `${line.includes(tag)}:${JSON.stringify(dump.prompt ?? "").slice(-90)}`; }).join(" | "); } catch { /* none */ }
  let log = "";
  try { log = readFileSync(fixture!.info.logPath, "utf8").split("\n").filter(text => /error|refus|room|group|turn/i.test(text)).slice(-25).join("\n"); } catch { /* none */ }
  throw new Error(`no turn of ${member} for ${tag} (dumped turns: ${seen.slice(0, 1500)}) server log: ${log.slice(-3000)}`);
};
const auth = (turn: Dump) => ({ authorization: `Bearer ${envOf(turn).MURAGE_COMMS_TOKEN}` });
type Line = { id: string; role: string; kind: string; text?: string };
const botLines = async (threadId: string) => (((await call("GET", `/api/threads/${threadId}/messages`)).body?.messages ?? []) as Line[]).filter(line => line.role === "bot" && line.kind === "text");
const captured = (sourceId: string) => {
  const db = new DatabaseSync(join(fixture!.info.dataDir, "messages.db"), { readOnly: true });
  try { return Boolean(db.prepare("SELECT 1 AS x FROM memory_sources WHERE id=?").get(sourceId)); } finally { db.close(); }
};
const finish = (turn: Dump) => writeFileSync(join(fixture!.fixtureFinishGateDir, String(turn.pid)), "finish");
const replyAfter = async (threadId: string, before: number) => {
  let replies: Line[] = [];
  for (const until = Date.now() + 30_000; Date.now() < until && replies.length <= before; await sleep(150)) replies = await botLines(threadId);
  expect(replies.length, "the member's turn should reply").toBeGreaterThan(before);
  return replies[replies.length - 1]!;
};

afterEach(async () => { await fixture?.close(); fixture = undefined; });

it.skipIf(process.platform === "win32")("M21 booted room (guard): with two members' turns open in a room only the newest can save, and its block goes with its forgotten reply", async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation, dumpLog: true });
  const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const a = (await call("POST", "/api/bots", { name: "Ada" })).body.bot as { id: string; threadId: string };
  const b = (await call("POST", "/api/bots", { name: "Bea" })).body.bot as { id: string; threadId: string };
  expect((await call("PATCH", "/api/config?secretStorage=external", { imageGen: { key: "fixture-image-key" } })).status).toBe(200);
  expect((await call("POST", "/api/images/settings", { enabled: true, connectionId: "openai", model: "gpt-image-2.6-flare" })).body?.selected).toEqual({ connectionId: "openai", model: "gpt-image-2.6-flare" });
  const turns: Dump[] = [];
  try {
    const made = await call("POST", "/api/groups", { name: "M21 overlap room", memberIds: [a.id, b.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    const turnA = await turnOf("M21_ROOM_OVERLAP", "as Ada"); turns.push(turnA);
    const turnB = await turnOf("M21_ROOM_OVERLAP", "as Bea"); turns.push(turnB);
    // both members' turns are open in the room now (neither finished). The internal tools have ONE owner per thread (index.ts
    // internalTurnOwners): the newer member's start retired the older member's token, so the older member cannot save at all while the
    // newer turn is open, and a save is always the current owner's.
    const refused = await call("POST", "/api/internal/image-prompt-blocks", { name: "room-look-older", text: "M21_ROOM_OLDER_WORDS" }, auth(turnA));
    expect({ status: refused.status, body: refused.body }).toEqual({ status: 401, body: { error: "internal turn owner is unavailable" } });
    const saved = await call("POST", "/api/internal/image-prompt-blocks", { name: "room-look", text: "M21_ROOM_CANARY_WORDS" }, auth(turnB));
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    finish(turnB);
    const replyB = await replyAfter(room.threadId, 0);
    const sourceId = `message:${room.threadId}:${replyB.id}`;
    for (const until = Date.now() + 30_000; Date.now() < until && !captured(sourceId); await sleep(150)) { /* not yet */ }
    expect(captured(sourceId), "B's reply is a memory source before the owner forgets it").toBe(true);
    const forgot = await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: sourceId });
    expect(forgot.status, JSON.stringify(forgot.body)).toBeLessThan(300);
    // B's next turn (its own chat) reads its library: the block its forgotten room turn saved is gone; the older member's refused save left nothing
    expect((await call("POST", `/api/bots/${b.id}/messages`, { text: "Go on. __fixture_hold_authority__ M21_ROOM_CHECK" })).status).toBeLessThan(300);
    const check = await turnOf("M21_ROOM_CHECK", "M21_ROOM_CHECK"); turns.push(check);
    const list = (await call("GET", "/api/internal/image-prompt-blocks", undefined, auth(check))).body?.blocks as Array<{ name: string }>;
    expect(list.map(block => block.name), "the block B's forgotten room turn saved leaves B's library").not.toContain("room-look");
    const got = await call("GET", "/api/internal/image-prompt-block?name=room-look", undefined, auth(check));
    expect(got.status).toBe(404);
    expect(JSON.stringify(got.body)).not.toContain("M21_ROOM_CANARY_WORDS");
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { expect(db.prepare("SELECT name FROM image_prompt_blocks WHERE name LIKE 'room-look%'").all().map(row => (row as { name: string }).name)).toEqual(["room-look"]); } finally { db.close(); }
  } finally {
    for (const turn of turns) { try { finish(turn); } catch { /* gone */ } }
  }
}, 180_000);
