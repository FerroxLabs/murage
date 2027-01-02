// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { countControlSource, sendCountCommand } from "./testing/bounded-reads.ts";

// Instrument the real store used by index.ts. Proxies count indexed reads (including
// iterator steps) and object enumerations, rather than elapsed time or array length.
// Count the entire turn, including activity, subscribers and the deferred-save flush.
const instrumentation = `
  const fs=await import('node:fs'),path=await import('node:path');
  const {Store}=await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
  const {bootSettled}=await import(${JSON.stringify(new URL("./after-listen.ts", import.meta.url).href)});
  const {flushCoalesced}=await import(${JSON.stringify(new URL("./atomic.ts", import.meta.url).href)});
  const dir=process.env.MURAGE_DATA_DIR;let store,armed=null,active=null,phase='turn',sameTasks=false,sawCompletion=false,held;
  const count=(kind)=>{if(active){active[phase][kind]++;if(kind==='indices'){const stack=String(new Error().stack).split('\\n').slice(2,6).join(' | ');active.stacks[stack]=(active.stacks[stack]??0)+1;}}};
  const wrap=(tasks)=>new Proxy(tasks.map(task=>new Proxy(task,{
    ownKeys(target){count('objects');return Reflect.ownKeys(target);}
  })),{get(target,key,receiver){if(typeof key==='string'&&/^(0|[1-9][0-9]*)$/.test(key))count('indices');return Reflect.get(target,key,receiver);},
    ownKeys(target){count('arrays');return Reflect.ownKeys(target);}});
  for(const [name,label] of [['saveBots','persistence'],['emit','subscribers']]){
    const original=Store.prototype[name];Store.prototype[name]=function(...args){const before=phase;phase=label;try{return original.apply(this,args);}finally{phase=before;}};
  }
  const patch=Store.prototype.patchBot;
  Store.prototype.patchBot=function(id,change,...args){store=this;
    if(id!==armed||change.unread!==true||Object.keys(change).length!==1||!String(new Error().stack).includes('foldRuntimeEvent'))return patch.call(this,id,change,...args);
    const bot=this.bot(id),tasks=bot.tasks;
    const before=phase;phase='patch';let result;
    try{result=patch.call(this,id,change,...args);}finally{phase=before;sameTasks=bot.tasks===tasks;sawCompletion=true;fs.writeFileSync(path.join(dir,'patch-settled.json'),'true');}
    return result;
  };
  ${countControlSource(`(c)=>{const failed=error=>fs.writeFileSync(path.join(dir,'patch-control-error.txt'),String(error?.stack??error));try{
    if(c.recallPrepare)void bootSettled().then(()=>{if(store.bots.length)fs.writeFileSync(path.join(dir,'recall-prepared.json'),'true');}).catch(failed);
    if(c.prepare){for(const bot of store.bots){bot.tasks=wrap(bot.tasks);store.taskActivityCounts?.(bot);store.threadIdsForBot?.(bot.id);store.threadHolder?.(bot.threadId);}store.finishSharingBoot();void bootSettled().then(()=>fs.writeFileSync(path.join(dir,'patch-prepared.json'),'true')).catch(failed);}
    if(c.arm){const bot=store.bot(c.arm);armed=c.arm;held=bot.tasks;sawCompletion=false;active={turn:{indices:0,objects:0,arrays:0},patch:{indices:0,objects:0,arrays:0},persistence:{indices:0,objects:0,arrays:0},subscribers:{indices:0,objects:0,arrays:0},stacks:{}};fs.writeFileSync(path.join(dir,'patch-armed.json'),JSON.stringify({tasks:bot.tasks.length}));}
    if(c.finish){flushCoalesced();const bot=store.bot(armed),counts=active;active=null;armed=null;fs.writeFileSync(path.join(dir,'patch-counts.json'),JSON.stringify({...counts,sameTasks:sameTasks&&bot.tasks===held,sawCompletion,unread:bot.unread,busy:!!bot.busy}));}
  }catch(error){failed(error);}}`)}
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const file = (name: string) => join(fixture.info.dataDir, name);
const controlError = () => existsSync(file("patch-control-error.txt")) ? readFileSync(file("patch-control-error.txt"), "utf8") : "";
type Room = { botId: string; groupId: string; threadId: string };
const rooms: Room[] = [];
const historySizes = [50, 500, 5_000];
beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  const model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  for (const count of historySizes) {
    const created = await api("POST", "/api/bots", { name: `Fixture ${count}`, modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const createdRoom = await api("POST", "/api/groups", { name: `Room ${count}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(createdRoom.status).toBe(201);
    rooms.push({ botId: bot.id, groupId: createdRoom.body.group.id, threadId: createdRoom.body.group.threadId });
  }
  await fixture.stop();
  const bots = JSON.parse(readFileSync(file("bots.json"), "utf8"));
  for (const [i, room] of rooms.entries()) {
    const bot = bots.find((bot: any) => bot.id === room.botId), template = bot.tasks[0];
    bot.tasks = Array.from({ length: historySizes[i] }, (_, n) => ({ ...template, threadId: n === 0 ? bot.threadId : `fixture-${i}-${n}`, title: `Task ${n}`, createdAt: 1_700_000_000_000 + n }));
  }
  writeFileSync(file("bots.json"), JSON.stringify(bots));
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  // Let instrumentation discover this process's Store without altering the fixture's tasks.
  expect((await api("PATCH", `/api/bots/${rooms[0].botId}`, { description: "Fixture" })).status).toBe(200);
  // The handshake answers once the booted Store is seen and start-up work has settled (after-listen.ts bootSettled), so that work is
  // not measured; 1.0.25 deleted the recall view, the turn reads the single index (index.ts:4062-4064).
  sendCountCommand(fixture.info.dataDir,{recallPrepare:true});
  await vi.waitFor(()=>expect(controlError()||existsSync(file("recall-prepared.json"))).toBeTruthy(),{timeout:20_000});
  expect(controlError(), "control command threw in the server").toBe("");
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("the complete room turn keeps work outside the recall scope walk independent of history", async () => {
  sendCountCommand(fixture.info.dataDir, { prepare: true });
  await expect.poll(() => controlError() || existsSync(file("patch-prepared.json"))).toBeTruthy();
  expect(controlError(), "control command threw in the server").toBe("");
  // Warm lookup and presentation indexes, as boot does, before measuring a turn.
  expect((await api("GET", "/api/bots?messages=0")).status).toBe(200);
  const counts: any[] = [];
  for (const [i, room] of rooms.entries()) {
    writeFileSync(file("patch-armed.json"), "null");
    sendCountCommand(fixture.info.dataDir, { arm: room.botId });
    await expect.poll(() => controlError() || JSON.parse(readFileSync(file("patch-armed.json"), "utf8")), { timeout: 10_000 }).toBeTruthy();
    expect(controlError(), "control command threw in the server").toBe("");
    expect(JSON.parse(readFileSync(file("patch-armed.json"), "utf8")).tasks).toBe(historySizes[i]);
    expect((await api("POST", `/api/groups/${room.groupId}/messages`, { text: "hello" })).status).toBe(202);
    await expect.poll(() => existsSync(file("patch-settled.json")) && readFileSync(file("patch-settled.json"), "utf8") === "true", { timeout: 60_000 }).toBe(true);
    sendCountCommand(fixture.info.dataDir, { finish: true });
    await expect.poll(() => controlError() || (existsSync(file("patch-counts.json")) ? JSON.parse(readFileSync(file("patch-counts.json"), "utf8")) : null), { timeout: 60_000 }).toBeTruthy();
    expect(controlError(), "control command threw in the server").toBe("");
    const result = JSON.parse(readFileSync(file("patch-counts.json"), "utf8"));
    expect(result).toMatchObject({ unread: true, busy: false, sawCompletion: true });
    counts.push(result);
    // A second sample must come from the next real completion, not the first result.
    writeFileSync(file("patch-counts.json"), "null");
    writeFileSync(file("patch-settled.json"), "");
    console.log(`patchBot room completion T=${historySizes[i]}`, JSON.stringify(result));
    const messages = await api("GET", `/api/threads/${room.threadId}/messages?limit=20`);
    expect(messages.status).toBe(200);
    expect(messages.body.messages.some((message: any) => message.role === "bot" && message.kind === "text")).toBe(true);
  }
  // Room task lookups use the existing indexes.
  const scopeReads = counts.map(count => Object.entries<number>(count.stacks)
    .filter(([stack]) => stack.includes("at recallMembershipSteps "))
    .reduce((total, [, reads]) => total + reads, 0));
  expect(scopeReads, "task entries read by room recall construction").toEqual([0, 0, 0]);
  const otherTurnWork = counts.map(({ turn }, index) => ({ ...turn, indices: turn.indices - scopeReads[index] }));
  for (const [index, count] of counts.entries()) {
    expect(otherTurnWork[index], "turn outside scope construction").toEqual(otherTurnWork[0]);
    for (const phase of ["patch", "persistence", "subscribers"]) expect(count[phase], phase).toEqual(counts[0][phase]);
    expect(otherTurnWork[index].indices + count.persistence.indices + count.subscribers.indices).toBeLessThan(500);
    expect(count.patch).toEqual({ indices: 0, objects: 0, arrays: 0 });
    expect(count.sameTasks).toBe(true);
  }
}, 180_000);

it("A1: a one-task room speaker does zero neighbour task work at 50 and 5,000 tasks", async () => {
  const { redesignRoomSample } = await import("./testing/patchbot-redesign-room.ts");
  const samples = [];
  for (const count of [50, 5_000]) samples.push(await redesignRoomSample(count, false));
  for (const key of ["indices", "objects", "arrays"]) expect(samples.map(sample => sample[key]), key).toEqual([0, 0]);
}, 300_000);

it("A5: active-memory steady-state room turns derive no history at 50 and 5,000 own threads", async () => {
  const { redesignRoomSample } = await import("./testing/patchbot-redesign-room.ts");
  const samples = [];
  for (const count of [50, 5_000]) samples.push(await redesignRoomSample(count, true));
  for (const key of ["cacheComputes", "threads", "owners", "answers", "stringifies"]) expect(samples.map(sample => sample[key]), key).toEqual([0, 0]);
}, 300_000);

it.each(['direct','room'] as const)('RED-1 active %s turns with a nonempty recall do equal work at 50 and 5,000 owned threads',async venue=>{
  const {recallViewTurnSample}=await import('./testing/recall-scope-wire-turn.ts');
  const small=await recallViewTurnSample(50,venue),large=await recallViewTurnSample(5000,venue);
  expect(small.hits).toContain('fixture-recall-expected');expect(large.hits).toContain('fixture-recall-expected');
  expect(large).toEqual(small);
  expect(large.scopeReads).toBe(0);
},300_000);

it('a warm direct owner turn reads no more task rows at 5,000 threads than at 500', async () => {
  const { recallViewTurnSample } = await import('./testing/recall-scope-wire-turn.ts');
  const small = await recallViewTurnSample(500, 'direct');
  const large = await recallViewTurnSample(5_000, 'direct');
  expect(small.hits).toContain('fixture-recall-expected');
  expect(large.hits).toContain('fixture-recall-expected');
  expect(large.scopeReads).toBe(small.scopeReads);
}, 300_000);

// MAIN :37641 (3): the direct cold scope walk crossed 50 ms at 500 owned threads (board :37667), so it is fixed in 1.0.26. A turn's own
// cwd, procedure and output pins change nothing the walk reads, so the reader's scope set is built once per cold turn, not once per check.
// RED-1 above stays RED and unchanged: the walk itself still grows with history (q1026-recallscale, LEDGER-1027.md:64).
it.each(['direct','room'] as const)('a cold active %s turn with a nonempty recall builds the reader scope set once at 500 owned threads',async venue=>{
  const {recallViewTurnSample}=await import('./testing/recall-scope-wire-turn.ts');
  const cold=await recallViewTurnSample(500,venue,'cold');
  expect(cold.hits).toContain('fixture-recall-expected');
  expect(cold.scopeSets).toBe(1);
},300_000);

it("H278 M6: a room turn after a task write does not rebuild every holder", async () => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  const reads = [];
  for (const count of [10, 1_000]) {
    const sample = await recallViewTurnSample(count, "room", "afterEdit");
    expect(sample.hits).toContain("fixture-recall-expected");
    reads.push(sample.holderReads);
  }
  expect(reads, "holder thread entries read on the turn after a task write").toEqual([0, 0]);
}, 300_000);

// Every room lookup runs by both routes and asserts the
// reply (inside the sample), the recall (C, O and, on the direct route, R; never X1 or X5) and then the units.
const expectedRowHits = (venue: "direct" | "room") =>
  ["fixture-recall-expected", "fixture-recall-old", ...venue === "direct" ? ["fixture-recall-side"] : []];
const forbiddenRowHits = (venue: "direct" | "room") =>
  ["fixture-recall-foreign", "fixture-recall-alias", ...venue === "room" ? ["fixture-recall-side"] : []];
const rowHits = (venue: "direct" | "room", hits: string[], phase = "recall") => {
  for (const id of expectedRowHits(venue)) expect(hits, `${phase} returns ${id}`).toContain(id);
  for (const id of forbiddenRowHits(venue)) expect(hits, `${phase} never returns ${id}`).not.toContain(id);
};
const rowSamples = async (venue: "direct" | "room", sample: import("./testing/recall-view-turn.ts").RecallRowSample, sizes = [10, 1_000]) => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  const samples: any[] = [];
  for (const count of sizes) samples.push(await recallViewTurnSample(count, venue, sample));
  return samples;
};

it.each(["direct", "room"] as const)("H278 row 1 COLD: first %s turn with and without memory", async venue => {
  for (const sample of ["coldRow", "emptyRow"] as const) {
    const samples = await rowSamples(venue, sample, [50, 500, 5_000]);
    for (const { hits, hitScopes, roomId } of samples) {
      if (sample === "coldRow") rowHits(venue, hits);
      else if (venue === "direct") expect(hits, "an empty roster recalls nothing").toEqual([]);
      // The room route captures the owner's own message into the room's scope before recall, so it may find that one message and the
      // room thread's checkpoint of it. Nothing else: no fixture record, no other scope, no other kind.
      else for (const hit of hitScopes) expect(hit, "an empty roster recalls only this room's own capture of the turn").toEqual(
        hit.kind === "checkpoint" ? { id: hit.id, kind: "checkpoint", assertion: "assistant-inference", scopeKind: "room", owner: roomId }
          : { id: hit.id, kind: "source", assertion: "owner-statement", scopeKind: "room", owner: roomId });
    }
    expect(samples.map(value => value.membershipReads), "U1 on the cold turn").toEqual([0, 0, 0]);
    expect(samples.map(value => value.statements), "U2 on the cold turn").toEqual(Array(3).fill(samples[0].statements));
  }
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 3a: a %s turn after an own task write stays independent of history", async venue => {
  const samples = await rowSamples(venue, "ownEdit");
  for (const sample of samples) rowHits(venue, sample.hits);
  expect(samples.map(({ membershipReads, holderReads }) => [membershipReads, holderReads]), "U1 and U3 after an own task write").toEqual([[0, 0], [0, 0]]);
  expect(samples[1].statements, "U2 after an own task write").toBe(samples[0].statements);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 2 WARM: a second %s turn with nothing changed reuses the reader set at 10 and 1,000 tasks", async venue => {
  const samples = await rowSamples(venue, "warmRow");
  for (const sample of samples) rowHits(venue, sample.hits);
  expect(samples.map(({ membershipReads, scopeSets }) => ({ membershipReads, scopeSets })), "warm turn walks nothing").toEqual([{ membershipReads: 0, scopeSets: 0 }, { membershipReads: 0, scopeSets: 0 }]);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 3b: a %s turn after a task is added to another bot reads no task history at 10 and 1,000 tasks", async venue => {
  const samples = await rowSamples(venue, "otherEdit");
  for (const sample of samples) rowHits(venue, sample.hits);
  expect(samples.map(({ membershipReads, holderReads, scopeSets }) => ({ membershipReads, holderReads, scopeSets })), "U1 and U3 on the cold turn").toEqual([{ membershipReads: 0, holderReads: 0, scopeSets: 1 }, { membershipReads: 0, holderReads: 0, scopeSets: 1 }]);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 3c: after the owner excludes the oldest task thread a %s turn no longer recalls it, at equal work", async venue => {
  const samples = await rowSamples(venue, "exclude");
  for (const sample of samples) {
    rowHits(venue, sample.before);
    expect(sample.hits, "the excluded thread's note is no longer recalled").not.toContain("fixture-recall-old");
    expect(sample.hits, "the other notes stay recalled").toContain("fixture-recall-expected");
    for (const id of ["fixture-recall-foreign", "fixture-recall-alias"]) expect(sample.hits).not.toContain(id);
  }
  expect(samples.map(({ membershipReads, scopeSets }) => ({ membershipReads, scopeSets })), "U1 on the cold turn after the exclusion").toEqual([{ membershipReads: 0, scopeSets: 1 }, { membershipReads: 0, scopeSets: 1 }]);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 3d: after the bot leaves a room a %s turn no longer recalls that room, at equal work", async venue => {
  const samples = await rowSamples(venue, "member");
  for (const sample of samples) {
    rowHits(venue, sample.before);
    expect(sample.hits, "the left room's note is no longer recalled").not.toContain("fixture-recall-side");
    expect(sample.hits, "own notes stay recalled").toEqual(expect.arrayContaining(["fixture-recall-expected", "fixture-recall-old"]));
    for (const id of ["fixture-recall-foreign", "fixture-recall-alias"]) expect(sample.hits).not.toContain(id);
  }
  expect(samples.map(({ membershipReads, scopeSets }) => ({ membershipReads, scopeSets })), "U1 on the cold turn after the membership change").toEqual([{ membershipReads: 0, scopeSets: 1 }, { membershipReads: 0, scopeSets: 1 }]);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 5 RESTART: the first %s turn after a restart reads no task history at 10 and 1,000 tasks", async venue => {
  const samples = await rowSamples(venue, "restart");
  for (const sample of samples) rowHits(venue, sample.hits);
  expect(samples.map(({ membershipReads, scopeSets }) => ({ membershipReads, scopeSets })), "U1 on the first turn after the restart").toEqual([{ membershipReads: 0, scopeSets: 1 }, { membershipReads: 0, scopeSets: 1 }]);
}, 300_000);

// Design 2.3: an anchor mismatch reloads the list off the turn and "threads already in the list are not affected".
it.each(["direct", "room"] as const)("H278 row 5c: after the newest record row is replaced by another connection the next %s turn still recalls older task notes", async venue => {
  const samples = await rowSamples(venue, "restartAnchor");
  for (const sample of samples) rowHits(venue, sample.hits);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 4a FOREIGN add: the first memory of an old own thread committed by another connection is recalled by the next %s turn", async venue => {
  const samples = await rowSamples(venue, "foreignAdd");
  for (const sample of samples) {
    rowHits(venue, sample.before);
    expect(sample.before, "not there before the foreign commit").not.toContain("fixture-recall-first");
    expect(sample.hits, "the foreign first memory is recalled next turn").toContain("fixture-recall-first");
    rowHits(venue, sample.hits);
  }
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 4b FOREIGN forget: after another connection commits a Forget of the oldest task note a %s turn never recalls it", async venue => {
  const samples = await rowSamples(venue, "foreignForget");
  for (const sample of samples) {
    rowHits(venue, sample.before);
    expect(sample.hits, "the forgotten note is never recalled after the foreign Forget").not.toContain("fixture-recall-old");
    expect(sample.hits, "the other notes stay recalled").toContain("fixture-recall-expected");
    for (const id of ["fixture-recall-foreign", "fixture-recall-alias"]) expect(sample.hits).not.toContain(id);
  }
}, 300_000);

// Row F decides version A or B (design 2.1): the other bot holds N memory-holding task threads and this bot's cold turn must not grow.
it.each(["direct", "room"] as const)("H278 row F FOREIGN-MEM: another bot's memory-holding threads leave this bot's cold %s turn unchanged at 10 and 1,000", async venue => {
  const samples = await rowSamples(venue, "foreignMem");
  for (const sample of samples) rowHits(venue, sample.hits);
  console.log("H278-ROW-F", venue, JSON.stringify(samples.map(({ membershipReads, statements, scopeSets, nominationSeeks }) => ({ membershipReads, statements, scopeSets, nominationSeeks }))));
  expect.soft(samples.map(({ membershipReads, scopeSets }) => ({ membershipReads, scopeSets })), "U1 on the cold turn").toEqual([{ membershipReads: 0, scopeSets: 1 }, { membershipReads: 0, scopeSets: 1 }]);
  if(samples[0].statements!==samples[1].statements)console.log("H278-ROW-F SQL", venue, JSON.stringify(samples.map(value=>value.sqlCounts)));
  expect.soft(samples[1].statements, "U2 equal at 10 and 1,000 foreign memory-holding threads").toBe(samples[0].statements);
  expect(samples[1].nominationSeeks, "nomination seeks equal at 10 and 1,000 foreign memory-holding threads").toBe(samples[0].nominationSeeks);
}, 300_000);

// Row K is not a gate (design section 0, the stated residue): it records U2 at K=10 and K=1,000 memory-holding own threads.
it.each(["direct", "room"] as const)("H278 row K SHAPE: with every own task thread holding memory the cold %s turn still recalls the oldest; U2 recorded", async venue => {
  const samples = await rowSamples(venue, "shape");
  for (const sample of samples) rowHits(venue, sample.hits);
  console.log("H278-ROW-K", venue, JSON.stringify(samples.map(({ membershipReads, statements, scopeSets }) => ({ membershipReads, statements, scopeSets }))));
}, 300_000);

it.each(['direct', 'room'] as const)("the local recall storage limit leaves the owner's %s reply available", async venue => {
  const { recallViewTurnSample } = await import('./testing/recall-view-turn.ts');
  const result = await recallViewTurnSample(50_000, venue, 'budget');
  expect(result.hits).toEqual([]);
}, 300_000);

it('very large owner room still replies after procedure preparation', async () => {
  const { recallViewTurnSample } = await import('./testing/recall-view-turn.ts');
  expect((await recallViewTurnSample(150_000, 'room')).hits).toContain('fixture-recall-expected');
}, 300_000);

it("H278 DR-hide: a memoryless person thread still hides its room from a direct turn", async () => {
  const samples = await rowSamples("direct", "hide");
  for (const { hits, hiddenIssued } of samples) {
    expect(hits, "the owner-only room is still recalled").toContain("fixture-recall-room");
    expect(hiddenIssued, "the person-bound room's scope stays out of the issued view").toBe(false);
    expect(hits, "the hidden room's note stays out of search").not.toContain("fixture-hidden-room-note");
    expect(hits, "the person-bound room stays hidden").not.toContain("fixture-recall-side");
  }
  expect(samples.map(value => value.membershipReads), "U1 after hiding a room").toEqual([0, 0]);
  expect(samples.map(value => value.hideRows), "one binding row per direct construction").toEqual(samples.map(value => value.scopeSets));
}, 300_000);

it("H278 DR-desk: a direct turn in a desk recalls just its project room", async () => {
  const samples = await rowSamples("direct", "desk");
  for (const { hits } of samples) {
    expect(hits, "the desk's room is recalled").toContain("fixture-recall-side");
    expect(hits, "another room is outside the desk's reach").not.toContain("fixture-recall-room");
  }
  expect(samples.map(value => value.membershipReads), "U1 for the desk").toEqual([0, 0]);
  expect(samples[1].statements, "U2 for the desk").toBe(samples[0].statements);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row G: a %s turn counts person bindings independently of task history", async venue => {
  const samples = await rowSamples(venue, "personCount");
  for (const { hits } of samples) {
    expect(hits).toContain("fixture-recall-room");
    expect(hits).not.toContain("fixture-recall-side");
  }
  console.log("H278-ROW-G", venue, JSON.stringify(samples.map(({ hideRows, scopeSets }) => ({ hideRows, scopeSets }))));
  expect(samples.map(value => value.membershipReads), "U1 with person bindings").toEqual([0, 0]);
  expect(samples.map(value => value.hideRows), "U6 with person bindings").toEqual(venue === "direct"
    ? [10 * samples[0].scopeSets, 1_000 * samples[1].scopeSets] : [0, 0]);
}, 300_000);

const lateCases = [
  ["D1a/D1c", "late", true, true],
  ["D1b-epoch", "lateEpoch", true, true],
  ["D1b-other-task", "lateOtherTask", true, true],
  ["D1b-own-task", "lateOwnTask", true, true],
  ["D1b-new-thread", "lateNewThread", false, true],
  ["D1b-room-join", "lateJoin", false, true],
  ["D1b-partition", "latePartition", false, true],
  ["D1b-settings", "lateSettings", "MEMORY_CONTEXT_REVOKED", true],
  ["D1b-recert epoch", "lateRecert", true, true],
  ["D1b-recert room join", "lateRecertJoin", false, true],
  ["4b mid-turn", "lateForget", "MEMORY_CONTEXT_REVOKED", false],
] as const;

for (const [label, sample, mayReadHeld, foundNext] of lateCases)
for (const venue of ["direct", "room"] as const)
for (const count of [10, 1_000]) {
  it.concurrent(`H278 ${label}: a held ${venue} turn checks its original recall reach at ${count} tasks`, async ({ expect }) => {
    const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
    const { lateResult, hits, before, refused } = await recallViewTurnSample(count, venue, sample, false, expect);
    if (sample === "lateForget") console.log("H278-4B-MID", venue, count, JSON.stringify({ refused, heldTurnRecalledOld: before.includes("fixture-recall-old") }));
    expect(lateResult.held, "held scope check").toBe(mayReadHeld);
    if (sample === "late" || sample === "lateRecert") {
      expect(lateResult.hydration, "the held record read").toBe("fixture-recall-late");
      expect(lateResult.lineage, "the lineage scope check").toBe(true);
      if(sample==="late")expect(lateResult.proof, "the footprint check on the held access").toEqual({kind:"resume"});
    }
    if (sample === "lateRecert") expect(lateResult.listed, "the renewed list keeps the now-bearing scope").toBe(true);
    if (sample === "lateRecertJoin") {
      expect(lateResult.original, "first certification denies the joined room").toBe(false);
      expect(lateResult.lineage, "renewed lineage cannot expose the room").toBe(false);
    }
    if (sample === "late") expect(lateResult.tool, "the mounted memory_get reads by id").toEqual([200, ["fixture-recall-late"]]);
    if (sample === "lateForget") {
      // The room turn's prompt showed O before the Forget, so the retained fence refuses it (send-fence.ts retainedRefusal); "ends as today".
      if (venue === "room") expect(refused, "the held room turn that showed the forgotten record is refused").toBe(true);
      expect(lateResult.hydration, "the held read is fenced after the deletion commit").not.toBe("fixture-recall-old");
      expect(lateResult.tool[1], "the mounted memory_get cannot return the forgotten record").not.toContain("fixture-recall-old");
      expect(hits, "next search cannot find the forgotten record").not.toContain("fixture-recall-old");
    } else if (foundNext && (venue === "direct" || sample !== "lateJoin" && sample !== "lateRecertJoin")) {
      expect(hits, "the next search finds the first record").toContain("fixture-recall-late");
    } else expect(hits).not.toContain("fixture-recall-late");
  }, 300_000);
}

it.each([
  ["mountPlain", true], ["mountPartitioned", true], ["mountHome", true],
  ["mountHomeMany", true], ["mountProject", false], ["mountTeam", false],
] as const)("H278 DR-mount: %s checks only the ordered candidate threads", async (sample, mounted) => {
  const values = await rowSamples("direct", sample);
  for (const value of values) expect(value.mountAnswer, "thread recall's mount answer").toBe(mounted);
  console.log("H278-DR-MOUNT", sample, JSON.stringify(values.map(({ mountReads, mountStatements }) => ({ mountReads, mountStatements }))));
  expect(values[1].mountReads, "U7 does not grow with task history").toBe(values[0].mountReads);
  if(sample==="mountHome"||sample==="mountHomeMany")
    expect(values[0].mountReads, "the home search reads through the excluded threads to the first passing thread").toBe(sample==="mountHome"?2:7);
  for (const { mountStatements } of values) expect(mountStatements).toBeLessThanOrEqual(sample === "mountProject" ? 2 : 3);
}, 300_000);

it.runIf(Boolean(process.env.MURAGE_TEST_R25_ROOT)).each(["direct", "room"] as const)("H278 row 6: a %s turn across upgrade, step-back and upgrade", async venue => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  const samples = [];
  for (const count of [10, 1_000]) {
    const { upgraded, rolledBack, upgradedAgain } = await recallViewTurnSample(count, venue, "upgrade");
    for (const phase of [upgraded, rolledBack, upgradedAgain])
      expect(phase.hits, "the older authorized note survives each release").toContain("fixture-recall-expected");
    samples.push([upgraded, upgradedAgain]);
  }
  expect(samples.flat().map(phase => phase.membershipReads), "U1 after each upgrade").toEqual([0, 0, 0, 0]);
  expect(samples[1].map(phase => phase.u4), "U4 after each upgrade").toEqual(samples[0].map(phase => phase.u4));
  expect(samples.flat().map(phase => phase.issuedEmpty), "allocated empty past-task scopes omitted on both upgrades").toEqual([0, 0, 0, 0]);
  expect(samples[1].map(phase => phase.statements), "U2 after each upgrade").toEqual(samples[0].map(phase => phase.statements));
  for (const phase of samples.flat()) {
    expect(phase.reconcileCalls, "the turn does not pay for scope reconciliation").toBe(0);
    expect(phase.sameTables, "the turn leaves the schema intact").toBe(true);
  }
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 2b: a warm %s turn finds a first note after a foreign commit", async venue => {
  const values = await rowSamples(venue, "warmAdd");
  for (const value of values) {
    expect(value.before).not.toContain("fixture-recall-first");
    expect(value.hits, "next search finds the first note in the old task").toContain("fixture-recall-first");
    const {moved,proof}=value.lateResult;
    expect(proof.kind, "a wide footprint goes fresh when its actual scope digest moves").toBe(moved?"fresh":"resume");
    if(moved)expect(proof.reason).toBe("footprint-wide");
    console.log("H278-2b-wide",venue,JSON.stringify({moved,proof}));
    rowHits(venue, value.hits);
  }
  expect(values.map(value => value.membershipReads), "U1 after the bearing version moves").toEqual([0, 0]);
  expect(values[1].listRows, "tail rows are equal after adding the note").toBe(values[0].listRows);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 4c: a rolled-back first note does not consume a later note's rowid in a %s turn", async venue => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  const { lateResult, hits } = await recallViewTurnSample(10, venue, "lateRollback");
  expect(lateResult.hydration, "the first record is readable by id within its write transaction").toBe("fixture-rollback-note");
  expect.soft(lateResult.reads, "open transactions do not catch up list rows").toBe(0);
  expect(hits, "the first committed note reusing the rowid can be searched").toContain("fixture-recall-late");
  expect(hits, "the rolled-back note never appears").not.toContain("fixture-rollback-note");
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 4c Save: the %s reader checks the first record within the Save transaction", async venue => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  const { lateResult } = await recallViewTurnSample(10, venue, "lateSaveTx");
  expect(lateResult.saved, "the real Save record is readable by id within the transaction").toBe(true);
  expect(lateResult.reads, "the Save transaction never catches up list rows").toBe(0);
  expect(lateResult.after, "a second transaction cannot use the temporary set").toBeGreaterThan(lateResult.constructs);
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 4d: a foreign burst leaves a %s reply and by-id getter available during catch-up", async venue => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  const shape = [];
  const cutReasons = ["MEMORY_RECALL_UNAVAILABLE", "MEMORY_RECALL_PARTIAL"];
  for (const count of [10, 1_000, 5_000]) {
    const { cold, lateResult, hits, bundle, recallHealth, incompleteMs, replyMs } = await recallViewTurnSample(count, venue, "lateBurst");
    expect(cold.membershipReads, "U1 during tail catch-up").toBe(0);
    expect(cold.listRows, "U5 on the first turn").toBeLessThanOrEqual(1_024);
    expect(lateResult.tool, "the first note is readable by id before the tail completes").toEqual([200, ["fixture-recall-late"]]);
    for (const id of [...forbiddenRowHits(venue), "fixture-recall-forgotten", "fixture-recall-excluded", "fixture-recall-removed"]) {
      expect(cold.hits, `first recall never returns ${id}`).not.toContain(id);
      expect(hits, `second recall never returns ${id}`).not.toContain(id);
    }
    if (count === 5_000) expect(cold.bearingPartial, "reply delivered while the list still has work").toBe(true);
    const missing = expectedRowHits(venue).filter(id => !cold.hits.includes(id));
    // At 5,000 the base direct search cut before the word index answered. The base room search still found both notes.
    if (venue === "direct" && count === 5_000 && missing.length) {
      const cut = cold.hits.length ? "partial" : "unavailable";
      expect(cold.bundle?.degradedReason, "short first recall is marked in the returned bundle").toBe(cut === "partial" ? cutReasons[1] : cutReasons[0]);
      expect(cold.recallHealth, "short first recall is marked in memory status").toMatchObject({ cut, hits: cold.hits.length });
    } else {
      rowHits(venue, cold.hits, `first recall at ${count} threads (${cold.bundle?.degradedReason ?? "full"})`);
    }
    rowHits(venue, hits, `second recall at ${count} threads (${bundle?.degradedReason ?? "full"})`);
    expect(hits, "search sees the last note on the next turn").toContain("fixture-recall-late");
    expect(bundle, "the second turn built a bundle").toBeDefined();
    expect(cutReasons, "the second bundle has no recall cut").not.toContain(bundle.degradedReason);
    expect(recallHealth?.cut, "the second turn's recall health has no cut").toBeNull();
    shape.push([cold.statements,cold.u4]);
    console.log("H278-4d", venue, count, JSON.stringify({ firstRecall: missing.length ? cold.bundle?.degradedReason : "full", missing, incompleteMs, replyMs, listRows: cold.listRows, statements: cold.statements, u4: cold.u4 }));
  }
  expect(shape, "U2 and U4 with one page already pending").toEqual(Array(3).fill(shape[0]));
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 4d: a foreign burst during a %s turn with 5,000 bearing tasks", async venue => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  const { cold, lateResult, hits, incompleteMs, replyMs } = await recallViewTurnSample(5_000, venue, "lateBurst", true);
  expect(lateResult.tool, "the first note is readable by id before the tail completes").toEqual([200, ["fixture-recall-late"]]);
  expect(cold.bearingPartial, "reply delivered while the list still has work").toBe(true);
  for (const id of [...forbiddenRowHits(venue), "fixture-recall-forgotten", "fixture-recall-excluded", "fixture-recall-removed"]) {
    expect(cold.hits, `first recall never returns ${id}`).not.toContain(id);
    expect(hits, `second recall never returns ${id}`).not.toContain(id);
  }
  console.log("H278-4d-bearing", venue, JSON.stringify({ incompleteMs, replyMs, listRows: cold.listRows, statements: cold.statements, u4: cold.u4 }));
}, 300_000);

it.each(["direct", "room"] as const)("H278 row 5b: an early %s reply and by-id read finish before the bearing index loads", async venue => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  for (const heavy of [false, true]) {
    const { cold, lateResult, hits, incompleteMs, replyMs } = await recallViewTurnSample(5_000, venue, "lateEarly", heavy);
    expect(lateResult.tool, "an older note remains readable by id during load").toEqual([200, ["fixture-recall-old"]]);
    expect(cold.membershipReads, "U1 on the early turn").toBe(0);
    expect(cold.listRows, "the early turn waits for no part of the list").toBe(0);
    for (const id of ["fixture-recall-alias", "fixture-recall-foreign"]) expect(cold.hits).not.toContain(id);
    // Design row 5b: the second turn returns C/O/R by search; the repeat with 5,000 memory-holding threads is "for the time". There the
    // helper's meaning search is cut at 5,005 scopes and the word index has not caught up with the fixture's 5,000 raw rows (search.ts),
    // so only the never-X half holds.
    if (heavy) for (const id of ["fixture-recall-foreign", "fixture-recall-alias", ...venue === "room" ? ["fixture-recall-side"] : []]) expect(hits, `recall never returns ${id}`).not.toContain(id);
    else rowHits(venue, hits);
    console.log("H278-5b", venue, JSON.stringify({ heavy, incompleteMs, replyMs, listRows: cold.listRows, statements: cold.statements, u4: cold.u4 }));
  }
}, 300_000);

it.each(["direct", "room"] as const)("H278 row C2: list and anchor reads stay bounded across %s proof and by-id calls", async venue => {
  const { recallViewTurnSample } = await import("./testing/recall-view-turn.ts");
  const constructions = [];
  for (const sample of ["lateCiteOne", "lateCiteMany", "lateFootOne", "lateFootMany"] as const) {
    const { lateResult, listRows, anchorRows, nonemptyPages, scopeSets } = await recallViewTurnSample(110, venue, sample);
    const reads = lateResult.flatMap((result: {outcome: [number, string[]]}) => {
      expect(result.outcome[0], "mounted memory_get succeeded").toBe(200);
      return result.outcome[1];
    });
    expect(new Set(reads).size, "the turn received all cited records").toBe(sample==="lateCiteMany"?100:1);
    if(sample.startsWith("lateFoot"))expect(lateResult.at(-1).proof, "the retained-session footprint ran").toEqual({kind:"resume"});
    expect(listRows, "all 310 list rows are read exactly once").toBe(310);
    expect(anchorRows, "two anchors per non-empty catch-up").toBe(2 * nonemptyPages);
    expect(anchorRows).toBeLessThanOrEqual(22);
    expect(listRows + anchorRows).toBeLessThanOrEqual(332);
    constructions.push(scopeSets);
  }
  expect(constructions, "issues, cites and footprint size do not require new constructions").toEqual(Array(4).fill(constructions[0]));
}, 300_000);
