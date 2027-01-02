// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1023-ownermask (MAIN PREPARED OPTION B, as upstream OpenMausBot) on the real reply route. Owners: lane q1023-ownermask owns these
// witnesses and the switch (owner-display.ts ownerMaskedReplyText, index.ts item.completed assistant_text); the shape rules =
// redact.ts (redactCredentialShapesInText); the owner-only facts = index.ts ownerOnlyDisplayThread; the ruling = MAIN.
//
// Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages, POST /api/groups/:id/messages), the real Claude
// driver over the fake CLI playing scripted frames, the transcript read (GET /api/threads/:id/messages) and the store file.
// In the owner's own direct chat a reply is never held back: only credential shapes are masked in place as «redacted N chars»,
// everything else word for word. A shared room keeps today's hold.
// q1025-owner-display (SIMPLIFY row 15; owners: lane q1025-owner-display owns W-OM3, W-OM3G, W-OMCH, W-EXH and the owner-only room fact
// index.ts ownerOnlyRoom): a room of only the owner's own bots reads like direct chat (W-OM3 flipped); a room with a guest (W-OM3G) and a
// channel person's chat (W-OMCH) keep the shared hold; a throw in the owner mask masks in place, never the whole reply (W-EXH). The
// guest, channel and fault fixtures are source hooks below (the guest binding as gnl-mounts-room-api.test.ts seeds it).
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse } from "./testing/sse.ts";
import { REPLY_WITHHELD } from "./owner-display.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
// generated fixture values, assembled at run time
const KEY = ["sk", "proj", "FIXTURE0wnerMask" + "7731abQZ" + "x0Lm4Nb7Vc2Xd9"].join("-");
const ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
// W-EXH: a 40-char value with no credential shape (the turn records it after its label; only the repeat matcher would mask it)
const SIGNING = "FIXTURE" + Array.from({ length: 33 }, (_, i) => "k7Qm2Zp9Xv4Rt8Lw3Nb6"[(i * 3 + 1) % 20]).join("");
const USE = (value: string) => `Use ${value} for the next step.`;
const LONG = Array.from({ length: 1567 }, (_, i) => ALPHABET[(i * 7 + 3) % ALPHABET.length]).join("");
// W-EXHB: 1030 distinct labelled values (past the masked-value list's MAX_VALUES bound of 1024, so the list is not proven whole and the
// last ones are never taken); the reply quotes three of the untaken ones: a mixed one, a letters-only one, and a mixed one in groups of 5
const PICK = (i: number, n: number, letters = false) => { let x = (i * 2654435761 + 97) >>> 0; return Array.from({ length: n }, () => { x = (x * 1103515245 + 12345) >>> 0; const set = letters ? ALPHABET.replace(/[0-9]/g, "") : ALPHABET; return set[(x >>> 8) % set.length]; }).join(""); };
// (the grouped one: each group of 5 ends in a digit, so every group reads as a piece of a key)
const BOUND_VALUES = Array.from({ length: 1030 }, (_, i) => i === 1027 ? "Fx" + PICK(i, 18, true) : i === 1028 ? Array.from({ length: 4 }, (_, g) => PICK(i + g, 4) + "2345"[g]).join("") : "Fx" + PICK(i, 18));
const [MIXED_LATE, LETTERS_LATE, GROUPED_LATE] = [BOUND_VALUES[1026]!, BOUND_VALUES[1027]!, BOUND_VALUES[1028]!];
// W-EXHS: a labelled value whose reading the masked-value recorder's scan cannot finish (scan budget exhausted: masked-values.ts
// incomplete("scan-limit")), so the list never takes it; the reply quotes it
const SCAN_LATE = "Fx" + PICK(5000, 18);
const GROUPS = (value: string) => value.match(/.{1,5}/g)!.join(" ");
// q1026-redactbuild W-CROSS: no value shape, so only a label rule masks it; re-pointed (MAIN-RULING :17923 (5) + :20658, S1 out of 1.0.26):
// the owner's own chat masks it too, as in 1.0.25, and the room / channel chat never gets it
const WORD = ["tu", "lips"].join("");
const CROSS = `Your password: ${WORD}\nDone, nothing else.`;
const LINE_SRC = "Fixture guest line: run the step and tell me how it went.";
const SAID = (key: string) => `Your new key is ${key}. Keep it somewhere safe.`;
const PROJECT_KEY = "sample".repeat(7);
const projectReply = (key: string, value: string) => SAID(key) + "\nAPI_KEY=" + value;
const DONE = "Done, the migration ran.";
const NEXT = "Anything else you want me to look into?";
type Step = [kind: "text" | "tool", text: string];
const SCRIPTS: Record<string, Step[]> = {
  // W-OM1: a tool printed a vendor key; the reply repeats it; a clean reply after it
  om1: [["tool", `Created key ${KEY}`], ["text", SAID(KEY)], ["text", NEXT]],
  // W-OM2: a tool printed one 1567-char value under a label (past the masked-value bound); the reply is clean
  om2: [["tool", `TOKEN=${LONG}`], ["text", DONE]],
  // Incomplete final scan keeps both strict rows held, including the ordinary closing line.
  omproject: [["tool", `Fixture scan-limit listing\nAPI_KEY=${SCAN_LATE}`], ["text", projectReply(KEY, PROJECT_KEY)], ["text", DONE]],
  // W-OM3: the same as W-OM1 in a room of only the owner's own bot
  om3: [["tool", `Created key ${KEY}`], ["text", SAID(KEY)], ["text", NEXT]],
  // W-OM3G: the same in a room a guest reads; W-OMCH: the same in a channel person's chat with the bot
  om3g: [["tool", `Created key ${KEY}`], ["text", SAID(KEY)], ["text", NEXT]],
  omch: [["tool", `Created key ${KEY}`], ["text", SAID(KEY)], ["text", NEXT]],
  // q1026-redactbuild W-CROSS (FABLE :14028 H1, ASTRA :14027): a labelled word S1 shows the owner in his own chat, said in a room a guest
  // reads and in a channel person's chat with the bot
  omxg: [["text", CROSS]],
  omxc: [["text", CROSS]],
  // W-OM3P: the same in a room the owner writes in, whose one member is a bot shared outside the owner's own space (partitioned)
  om3p: [["tool", `Created key ${KEY}`], ["text", SAID(KEY)], ["text", NEXT]],
  // W-EXH: the same as W-OM1 while the turn's masked-value view throws (a fault in a dependency of the owner mask)
  omexh: [["tool", `Created key ${KEY}\nSIGNING_KEY=${SIGNING}`], ["text", SAID(KEY)], ["text", USE(SIGNING)], ["text", NEXT]],
  // W-EXHB: the masked-value list's budget runs out (MAX_VALUES); the reply quotes values the list never took
  omexhs: [["tool", `Fixture scan-limit listing\nAPI_KEY=${SCAN_LATE}`], ["text", USE(SCAN_LATE)], ["text", NEXT]],
  omexhb: [["tool", BOUND_VALUES.map(value => `API_KEY=${value}`).join("\n")], ["text", USE(MIXED_LATE)], ["text", USE(LETTERS_LATE)], ["text", USE(GROUPS(GROUPED_LATE))], ["text", NEXT]],
};
// Source hooks (never the code under test): a room named "Fixture guest room" is bound to a telegram guest and its member answers the
// guest's line; a room named "Fixture shared-bot room" has its member bot marked shared (partitionedAt); a task titled "Fixture channel person" is bound to a telegram contact and the bot answers the contact's line; the
// masked-value view throws for a thread whose fault file exists in the data dir; the masked-value recorder's scan reports its budget
// exhausted for a reading that holds "Fixture scan-limit" (a fault in a dependency of the owner mask, as W-EXH's).
const HOOKS = `
const {registerHooks}=await import('node:module');
registerHooks({load(url,context,next){
 if(url.endsWith('/server/harness/audience-collector.ts')){
  const result=next(url,context);let source=String(result.source);
  const needle='createMaskedValueRecorder({ scan: valueScanner })';
  if(source.split(needle).length!==2)throw Error('recorder scan anchor changed');
  source="import {scanTurnText as fixtureScan} from '../../shared/redact.ts';\\n"+source.replace(needle,'createMaskedValueRecorder({ scan: (text, options) => text.includes("Fixture scan-limit") ? { text, detected: true, exhausted: true, candidates: [], spans: [], workUnits: 0 } : (valueScanner ?? fixtureScan)(text, options) })');
  return {...result,source};
 }
 if(url.endsWith('/server/harness/bus.ts')){
  const result=next(url,context);let source=String(result.source);
  const needle='audienceMaskedValuesFor(event: RuntimeEvent): MaskedValueView | undefined { return this.maskedValuesByExecution.get(event); }';
  if(source.split(needle).length!==2)throw Error('masked view fault anchor changed');
  source=source.replace(needle,'audienceMaskedValuesFor(event: RuntimeEvent): MaskedValueView | undefined { if(process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR+"/masked-view-fault-"+event.threadId))throw new Error("fixture masked view fault"); return this.maskedValuesByExecution.get(event); }');
  return {...result,source};
 }
 if(!url.endsWith('/server/index.ts'))return next(url,context);
 const fs=process.getBuiltinModule('node:fs');let source=fs.readFileSync(new URL(url),'utf8');
 source="import {bindHumanThread as fixtureBind,observeVerifiedHuman as fixtureObserve,linkHumanBinding as fixtureLink,resolveHumanBinding as fixtureResolve} from './human-principals.ts';import {ownerMemoryTicket as fixtureTicket} from './memory/authority.ts';\\n"+source;
 const taskAnchor='const task = store.createTask(bot.id, typeof body.title === "string" ? body.title : undefined);';
 if(source.split(taskAnchor).length!==2)throw Error('channel person anchor changed');
 source=source.replace(taskAnchor,taskAnchor+\`
 if(task && body.title==='Fixture channel person'){const id=fixtureObserve({platform:'telegram',authorityId:'om-fixture',userId:task.threadId,connectionId:'om-fixture'});fixtureLink(fixtureTicket(),{bindingId:id,expectedRevision:1,as:'person'});fixtureBind(task.threadId,fixtureResolve(id));const text='${LINE_SRC}';const msg=store.appendMessage(task.threadId,{role:'user',kind:'text',text,origin:'unproven'});setTimeout(()=>void startTurn(bot.id,text,{threadId:task.threadId,notOwnerAudience:true,commsDepth:1,userMessage:msg}),0);}
 \`);
 const anchor='let group = store.createGroup(name, memberIds.filter(id => !stagedMembers.includes(id)), false, section, setup);';
 if(source.split(anchor).length!==2)throw Error('guest room anchor changed');
 source=source.replace(anchor,anchor+\`
 if(name==='Fixture shared-bot room')store.patchBot(memberIds[0],{partitionedAt:Date.now()});
 if(name==='Fixture guest room'){const id=fixtureObserve({platform:'telegram',authorityId:'om-fixture',userId:group.id,connectionId:'om-fixture'});fixtureLink(fixtureTicket(),{bindingId:id,expectedRevision:1,as:'person'});fixtureBind(group.threadId,fixtureResolve(id));store.appendMessage(group.threadId,{role:'user',kind:'text',text:'${LINE_SRC}',origin:'unproven'});setTimeout(()=>void runGroupMemberTurn(group.id,group.threadId,memberIds[0],0),0);}
 \`);
 return {format:'module-typescript',shortCircuit:true,source};
}});
`;

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
function storedRows(threadId: string): any[] {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json FROM messages WHERE thread_id=?").all(threadId) as { json: string }[]).map(row => JSON.parse(String(row.json))); } finally { db.close(); }
}
const shown = (row: any): string => JSON.stringify([row.text ?? "", row.tool ?? "", row.card ?? ""]);
const serverLog = () => readFileSync(fixture.info.logPath, "utf8");
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
const engineReplies = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "text" && m.actorKind !== "murage");
async function createBot(script: string) {
  const created = await api("POST", "/api/bots", { name: `Fixture ${script}`, modelSelection: { instanceId: script, model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** One owner line in `threadId` (sent by `send`); waits until `n` engine replies are there and still. */
async function turn(threadId: string, send: () => Promise<{ status: number; body: any }>, n: number, fresh = true) {
  // fresh = false: the turn was started by a hook with the thread, so every row of the thread is its own
  const seeded = new Set(fresh ? (await transcript(threadId)).map(m => m.id) : []);
  const logFrom = serverLog().length;
  const sent = await send();
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  let last = -1, still = 0;
  const ended = await poll(async () => {
    const rows = (await transcript(threadId)).filter(m => !seeded.has(m.id));
    still = rows.length === last ? still + 1 : 0; last = rows.length;
    return engineReplies(rows).length >= n && still >= 4 ? rows : null;
  }, 90_000);
  const read = ended ?? (await transcript(threadId)).filter(m => !seeded.has(m.id));
  const stored = storedRows(threadId).filter(m => !seeded.has(m.id));
  return { ended: ended !== null, log: serverLog().slice(logFrom), replies: engineReplies(read).map(m => String(m.text ?? "")), kept: engineReplies(stored).map(m => String(m.text ?? "")),
    // the stored rows' ownerMasked flag (store.ts Message.ownerMasked): set only on a reply stored under the owner mask
    flags: engineReplies(stored).map(m => m.ownerMasked === true),
    all: [...read, ...stored].map(shown).join("\n"), strict: stored.map(shown).join("\n"), diag: `rows ${JSON.stringify(read.map(m => [m.role, m.kind, shown(m).slice(0, 140)]))}` };
}
const LINE = "Fixture owner line: run the step and tell me how it went.";
const direct = async (script: string, n: number) => { const bot = await createBot(script); return turn(bot.threadId, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: LINE }), n); };

describe("q1023-ownermask, real path: the owner's own direct chat never holds a reply back; only credential shapes are masked in place", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instances = Object.fromEntries(Object.entries(SCRIPTS).map(([name, steps]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([steps]) } }]));
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      ${HOOKS}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(["private", "shared"])("project pages keep the %s audience on switch and reload", async mode => {
    const lead = await createBot("omproject"), peer = await createBot("om3");
    if (mode === "shared") expect((await api("PATCH", "/api/bots/" + peer.id + "/sharing", { mode: "all" })).status).toBe(200);
    const made = await api("POST", "/api/projects", { clientId: "page-" + mode, purpose: "Prepare the field notes", mode: "chat", members: [lead.id, peer.id], leadBotId: lead.id });
    expect(made.status).toBe(200);
    const { id, threadId } = made.body.group;
    const path = "/api/groups/" + id;
    const t = await turn(threadId, () => api("POST", path + "/messages", { text: LINE, threadId, responderId: lead.id, sendId: crypto.randomUUID() }), 2);
    expect(t.ended).toBe(true);
    expect(t.kept).toEqual([REPLY_WITHHELD, REPLY_WITHHELD]);
    const strict = await fetch(fixture.info.url + "/api/bots?messages=50", { headers: {
      authorization: "Bearer " + readFileSync(join(fixture.info.dataDir, "mcp-access.token"), "utf8").trim() } });
    expect(strict.status).toBe(200);
    const keyed = (await strict.json() as any).groups.find((group: any) => group.id === id);
    expect(engineReplies(keyed.messages).map(row => row.text)).toEqual(t.kept);
    const roster = async (query: string) => (await api("GET", "/api/bots?" + query)).body.groups.find((group: any) => group.id === id);
    const read = (group: any) => engineReplies(group.messages).map(row => row.text);
    const stream = await openSse(fixture.info.url + "/api/events?cards=beside", headers);
    const legacy = await openSse(fixture.info.url + "/api/events", headers);
    try {
      const switched = await api("POST", path + "/tasks/" + threadId + "?messages=50", {});
      expect(switched.status).toBe(200);
      const frame = (row: any) => row.kind === "group" && row.group.id === id && row.group.messages;
      const pages = [t.replies, read(switched.body.group), read(await roster("messages=50")), read((await stream.until(frame)).group), read((await legacy.until(frame)).group)];
      const expected = mode === "private" ? [projectReply(`«redacted ${KEY.length} chars»`, `«redacted ${PROJECT_KEY.length} chars»`), DONE] : t.kept;
      expect.soft(pages.map(page => page.map((text: string) => text.includes(KEY) || text.includes(PROJECT_KEY) ? "clear" : text))).toEqual(pages.map(() => expected));
      expect((await roster("view=sidebar")).sidebarLine.text).toBe(expected.at(-1));
      if (mode === "private") {
        expect((await api("PATCH", "/api/bots/" + peer.id + "/sharing", { mode: "all" })).status).toBe(200);
        expect(read(await roster("messages=50"))).toEqual(t.kept);
      }
    } finally { stream.close(); legacy.close(); }
  }, 90_000);

  it("W-OM1 owner chat: a tool printed an sk- key and the reply repeats it: the reply is shown with the key masked in place", async () => {
    const t = await direct("om1", 2);
    expect(t.ended, t.diag).toBe(true);
    const masked = SAID(`«redacted ${KEY.length} chars»`);
    // base: the whole reply was held back (REPLY_WITHHELD), read and stored
    // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner reads it as written; the stored strict row keeps the key masked in place
    expect({ read: t.replies, stored: t.kept }, t.diag).toEqual({ read: [masked, NEXT], stored: [masked, NEXT] }); // RE-PINNED 1.0.29 (MAIN r2304): the owner reads every word as written, and only a clear key is masked in place
    expect(t.strict).not.toContain(KEY);
    expect(t.log).not.toContain(KEY);
    expect(t.log).not.toContain("[owner-held]");
    // the masked reply is stored flagged ownerMasked, so no shared audience can quote it (room-shares.ts; room-shares.test.ts OM-SHARE)
    expect(t.flags[0], t.diag).toBe(true);
  }, 180_000);

  it("W-OM2 owner chat: a tool printed a 1567-char value; the clean reply after it is shown word for word", async () => {
    const t = await direct("om2", 1);
    expect(t.ended, t.diag).toBe(true);
    // base: held back (the value is past the masked-value bound: incomplete:bound)
    expect({ read: t.replies, stored: t.kept }, t.diag).toEqual({ read: [DONE], stored: [DONE] });
    expect(t.all).not.toContain(LONG.slice(0, 40));
    expect(t.log).not.toContain(LONG.slice(0, 40));
  }, 180_000);

  // FLIPPED by q1025-owner-display (SIMPLIFY row 15, FRICTION P4/F29: a room with only the owner and his own bots reads like direct
  // chat). Was "W-OM3 shared room: the same key repeated in a reply is held as today" (read and stored REPLY_WITHHELD, no ownerMasked
  // flag). The room with a guest keeps that outcome (W-OM3G below).
  it("W-OM3 owner-only room (one of the owner's own bots, no guest, no channel): the reply is shown with the key masked in place", async () => {
    const bot = await createBot("om3");
    const created = await api("POST", "/api/groups", { name: "Fixture room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const room = created.body.group as { id: string; threadId: string };
    const t = await turn(room.threadId, () => api("POST", `/api/groups/${room.id}/messages`, { text: LINE }), 2);
    expect(t.ended, t.diag).toBe(true);
    const masked = SAID(`«redacted ${KEY.length} chars»`);
    // base: the reply that repeats the key was held back whole (REPLY_WITHHELD), read and stored
    // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner reads it as written; the stored strict row keeps the key masked in place
    expect({ read: t.replies, stored: t.kept }, t.diag).toEqual({ read: [masked, NEXT], stored: [masked, NEXT] }); // RE-PINNED 1.0.29 (MAIN r2304): the owner reads every word as written, and only a clear key is masked in place
    expect(t.strict).not.toContain(KEY);
    expect(t.log).not.toContain(KEY);
    expect(t.flags[0], t.diag).toBe(true);
  }, 180_000);

  it("W-OM3G GUARD room with a guest: the same key repeated in a reply is held back whole; the room never reads the owner mask", async () => {
    const bot = await createBot("om3g");
    const created = await api("POST", "/api/groups", { name: "Fixture guest room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const room = created.body.group as { id: string; threadId: string };
    // the guest's line and its turn are seeded by the hook when the room is made
    const t = await turn(room.threadId, async () => ({ status: 202, body: null }), 2, false);
    expect(t.ended, t.diag).toBe(true);
    expect({ read: t.replies[0], stored: t.kept[0] }, t.diag).toEqual({ read: REPLY_WITHHELD, stored: REPLY_WITHHELD });
    expect(t.all).not.toContain(SAID(`«redacted ${KEY.length} chars»`));
    expect(t.all).not.toContain(KEY);
    expect(t.flags.some(Boolean), t.diag).toBe(false);
  }, 180_000);

  // q1025-owner-display (OPUS 25a46d7395 H3): W-OM3G's guest room also fails notOwnerTurn, so nothing pinned the room-membership check
  // itself (index.ts ownerOnlyRoom). Here the OWNER writes in the room (owner principal, owner turn, no channel): only the membership
  // check can hold the reply, because the one member is a bot shared outside the owner's own space.
  it("W-OM3P GUARD owner's line in a room whose member bot is shared (partitioned): the key repeated in a reply is held back whole", async () => {
    const bot = await createBot("om3p");
    const created = await api("POST", "/api/groups", { name: "Fixture shared-bot room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const room = created.body.group as { id: string; threadId: string };
    const t = await turn(room.threadId, () => api("POST", `/api/groups/${room.id}/messages`, { text: LINE }), 2);
    expect(t.ended, t.diag).toBe(true);
    expect({ read: t.replies[0], stored: t.kept[0] }, t.diag).toEqual({ read: REPLY_WITHHELD, stored: REPLY_WITHHELD });
    expect(t.all).not.toContain(SAID(`«redacted ${KEY.length} chars»`));
    expect(t.all).not.toContain(KEY);
    expect(t.flags.some(Boolean), t.diag).toBe(false);
  }, 180_000);

  it("W-OMCH GUARD a channel person's chat with the bot: the reply that repeats the key is held back whole, never the owner mask", async () => {
    const bot = await createBot("omch");
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Fixture channel person" });
    expect(task.status, JSON.stringify(task.body)).toBeLessThan(300);
    const threadId = String(task.body?.task?.threadId ?? task.body?.threadId);
    const t = await turn(threadId, async () => ({ status: 202, body: null }), 2, false);
    expect(t.ended, t.diag).toBe(true);
    expect({ read: t.replies[0], stored: t.kept[0] }, t.diag).toEqual({ read: REPLY_WITHHELD, stored: REPLY_WITHHELD });
    expect(t.all).not.toContain(SAID(`«redacted ${KEY.length} chars»`));
    expect(t.all).not.toContain(KEY);
    expect(t.flags.some(Boolean), t.diag).toBe(false);
  }, 180_000);

  // q1026-redactbuild W-CROSS (FABLE :14028 H1 / ASTRA :14027, design r2 W-CROSS reader rows "room member read" and "paired channel"):
  // the owner's own chat shows a labelled word (S1); a room a guest reads and a channel person's chat never get the owner view, so the
  // word is in no row any reader of those chats gets (read and stored). Each row asserts the whole audience split in one expect (D47): a
  // bot on the same script in the owner's own chat shows the word (ownerShown), and the room / channel chat does not; base d352563cfb
  // masks the word for the owner too and goes RED there, XR-OWNERVIEW (index.ts ownerReplyThread + ownerOnlyThread open) RED there too.
  it("W-CROSS room member read GUARD room with a guest: a labelled word the owner's own chat shows is in no row of the room", async () => {
    const bot = await createBot("omxg");
    const created = await api("POST", "/api/groups", { name: "Fixture guest room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const room = created.body.group as { id: string; threadId: string };
    const t = await turn(room.threadId, async () => ({ status: 202, body: null }), 1, false);
    expect(t.ended, t.diag).toBe(true);
    // the reply row is there and carries the words around the label, so an answer with no word below is not a missing reply
    expect(t.replies.length + t.kept.length, t.diag).toBe(2);
    const own = await direct("omxg", 1);
    expect(own.ended, `owner 1:1 ${own.diag}`).toBe(true);
    // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner's own chat shows the word as written again (the W-CROSS design), the room never gets it
    expect({ ownerShown: own.replies[0] === CROSS, room: t.all.includes(WORD) }, t.diag).toEqual({ ownerShown: true, room: false });
  }, 180_000);
  it("W-CROSS paired channel GUARD a channel person's chat with the bot: a labelled word the owner's own chat shows is in no row of that chat", async () => {
    const bot = await createBot("omxc");
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Fixture channel person" });
    expect(task.status, JSON.stringify(task.body)).toBeLessThan(300);
    const threadId = String(task.body?.task?.threadId ?? task.body?.threadId);
    const t = await turn(threadId, async () => ({ status: 202, body: null }), 1, false);
    expect(t.ended, t.diag).toBe(true);
    expect(t.replies.length + t.kept.length, t.diag).toBe(2);
    const own = await direct("omxc", 1);
    expect(own.ended, `owner 1:1 ${own.diag}`).toBe(true);
    // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner's own chat shows the word as written again (the W-CROSS design), the channel never gets it
    expect({ ownerShown: own.replies[0] === CROSS, channel: t.all.includes(WORD) }, t.diag).toEqual({ ownerShown: true, channel: false });
  }, 180_000);

  it("W-EXH owner chat, the owner mask's masked-value read throws: the reply is shown with the key masked in place, never held back whole", async () => {
    const bot = await createBot("omexh");
    writeFileSync(join(fixture.info.dataDir, `masked-view-fault-${bot.threadId}`), "");
    const t = await turn(bot.threadId, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: LINE }), 3);
    expect(t.ended, t.diag).toBe(true);
    // the key by its shape; the shapeless signing value, which only the (throwing) repeat matcher knew, as a long key-like token
    // base: the throw dropped the owner mask, the latched owner fallback stored the projection's marker: REPLY_WITHHELD
    // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner reads every reply as written; the stored strict rows fail closed to the held projection (the masked-value read
    // throws, owner-display.ts ownerZoneText), so no reader that is not the owner gets either value
    expect({ read: t.replies, stored: t.kept }, t.diag).toEqual({ read: [SAID(`«redacted ${KEY.length} chars»`), USE(SIGNING), NEXT], stored: [REPLY_WITHHELD, REPLY_WITHHELD, REPLY_WITHHELD] }); // RE-PINNED 1.0.29: a reply whose strict text is the held line shows the owner its clear keys masked in place; every other word stays as written
    for (const value of [KEY, SIGNING]) { expect(t.strict).not.toContain(value); expect(t.log).not.toContain(value); }
  }, 180_000);

  // q1025-owner-display (BUILD-PLAN-1025 S4 scan-exhaust row; ASTRA 620263883b: the scan-limit path, masked-values.ts:335): the turn's
  // own policy scan latches on the labelled value, but the masked-value recorder's scan of that tool result runs out of budget, so the
  // list is not proven whole (scan-limit) and never takes the value; the owner's reply that quotes it is shown, the value masked in place.
  it("W-EXHS owner chat, the masked-value recorder's scan budget runs out: the reply is shown, the value it never took masked in place", async () => {
    const bot = await createBot("omexhs");
    const t = await turn(bot.threadId, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: LINE }), 2);
    expect(t.ended, t.diag).toBe(true);
    // base: the reply is shown with the value in clear (the repeat matcher reads only the values the list took)
    // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner reads it as written; the list is not proven whole, so the stored strict rows fail closed to the held projection
    expect({ read: t.replies, stored: t.kept }, t.diag).toEqual({ read: [USE(SCAN_LATE), NEXT], stored: [REPLY_WITHHELD, REPLY_WITHHELD] });
    expect(t.strict).not.toContain(SCAN_LATE); expect(t.log).not.toContain(SCAN_LATE);
  }, 180_000);

  // q1025-owner-display (BUILD-PLAN-1025 S4 scan-exhaust row; ASTRA 25a46d7395 High at owner-display.ts:142): on the merged tip the
  // owner's reply path has no scan budget of its own left (ownerTextIsClean is deleted); the budget that can run out is the turn's
  // masked-value list (MAX_VALUES, a natural path: one tool result with 1030 labelled values). The list is then not proven whole and the
  // values past the bound are never taken: the reply is still shown (never held back whole), each untaken value masked in place,
  // letters-only and written in groups too.
  it("W-EXHB owner chat, the masked-value list's budget runs out: the reply is shown, each value the list never took masked in place", async () => {
    const bot = await createBot("omexhb");
    const t = await turn(bot.threadId, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: LINE }), 4);
    expect(t.ended, t.diag).toBe(true);
    // base: each reply is shown with the untaken value in clear (the repeat matcher reads only the values the list took)
    // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner reads each as written; the list is not proven whole, so the stored strict rows fail closed to the held projection
    expect({ read: t.replies, stored: t.kept }, t.diag).toEqual({ read: [USE(MIXED_LATE), USE(LETTERS_LATE), USE(GROUPS(GROUPED_LATE)), NEXT], stored: [REPLY_WITHHELD, REPLY_WITHHELD, REPLY_WITHHELD, REPLY_WITHHELD] });
    for (const value of [MIXED_LATE, LETTERS_LATE, GROUPS(GROUPED_LATE), GROUPED_LATE.slice(0, 10)]) { expect(t.strict).not.toContain(value); expect(t.log).not.toContain(value); }
  }, 180_000);
});
