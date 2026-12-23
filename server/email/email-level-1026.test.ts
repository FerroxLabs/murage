// SPDX-License-Identifier: AGPL-3.0-or-later
// H34 (MAIN-RULING :19822 (7)): email send follows the bot's level. Ask holds every send that is not the owner's express send; Automatic
// keeps the per-inbox switch, which can only tighten; the owner's express send goes (Sean 12-09 owner-send rule) and is flagged when it
// reaches someone off the trusted list. Every row enters through the email tool dispatch (runtime.call) on the real send service.
import { createMemoryEmailRuntime } from "../testing/email-store-fixture.ts";
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, d } from '../decision/fixture.ts';
import { EmailRuntime } from './runtime.ts';
import { FakeFlux } from '../testing/fake-flux-email.ts';
import { forgetAllEmailTurns } from './email-turns.ts';
import { forgetAllTurnMarks, markTurnOutside, wireOutsideStore } from './external-marks.ts';
import { fileOutsideStore } from '../outside-store.ts';
import { removeTempDirSync } from '../testing/cleanup.ts';
import type { BotRecord } from '../store.ts';
import { OPEN_SEND_STATES } from './email-store.ts';
import { installFluxStartGate } from '../flux-start-gate.ts';
import { SpendGateRefusal } from '../spend-gate.ts';
import l2c from '../../src/locales/en-ux/l2c.json' with { type: 'json' };

type Level = 'ask' | 'auto' | 'full' | 'unlimited';
let root = '', runtime: EmailRuntime | undefined;
// the next Flux send answers (in order) before the default 'sent': 'reset' = the call's answer was lost (the row becomes unknown, owed a reconcile)
// MAIN-RULING :32047: or a scripted answer (a Flux 202 hold); `pending` is what Flux's pending-approvals list answers (the reconcile reads it)
const postQueue: Array<'reset' | { status: number; body: unknown }> = [], pending: Array<{ id: string }> = [];
afterEach(() => { runtime?.stop(); if(root)removeTempDirSync(root); root=''; forgetAllEmailTurns(); forgetAllTurnMarks(); postQueue.length=0; pending.length=0; });
const APPROVED='approved@example.test', NEW='newcontact@example.test';
// what the read email carries beyond `mail` (its To and Cc), set by a row before setup
let mailPatch: object = {};
const mail={id:'msg',thread_id:'mail-thread',direction:'inbound',from:APPROVED,subject:'Hello',text:'Body',preview:'Body',sender_authenticated:true,injection_scan:{status:'complete',verdict:'clear'}};

// H34 (MAIN-RULING :19967): what a send decided after its turn ended reads. `levelNow` is the bot's level now (index.ts botLevel); `turnLive` false = the turn ended.
type Later = { levelNow: () => Level | undefined; turnLive: boolean; skew: number; prove: boolean; gone?: boolean };
async function setup(level: Level, inboxPolicy: 'ask' | 'auto', initiator?: Parameters<typeof fixture>[1], later?: Later, extra: object = {}) {
  const f=fixture(level, initiator), fake=new FakeFlux();
  const issue=d.installClaimVerifier(proof=>proof==='trusted'?{threadId:'t',botId:'b',generation:'g'}:proof==='later'?{threadId:'t',botId:'b',generation:'g-later'}:proof==='cold'?{threadId:'t',botId:'b',generation:'email-send:cold'}:undefined);
  root=mkdtempSync(join(tmpdir(),'email-level-1026-'));
  // The outside-read marks are live (production wires them at boot); a clean turn reads as clean.
  expect(wireOutsideStore(fileOutsideStore(join(root,'outside-state.jsonl')))).toBe(true);
  const bot={id:'b',threadId:'t',name:'Fixture'} as BotRecord;
  // once the row's turn ended, the thread's authority is a later turn's (a row decided under it borrows neither its level nor its exemption)
  // gone: no turn holds the thread at all (index.ts authorityFor answers undefined once the turn ends)
  const authority=()=>later?.gone?undefined:later?.turnLive===false?({claim:issue('later')!,proof:'later',identity:{threadId:'t',generation:'g-later'}}):({claim:issue('trusted')!,proof:'trusted',identity:{threadId:'t',generation:'g'}});
  const appendCard=vi.fn(), activity=vi.fn();
  fake.always('GET', /\/capabilities$/, {status:200,body:{enabled:true,available:true}});
  fake.always('GET', /\/approvals$/, ()=>({status:200,body:{data:[...pending]}}));
  fake.always('GET', /\/messages\/msg$/, ()=>({status:200,body:{...mail,...mailPatch}}));
  fake.always('POST', /\/messages(?:\/msg\/reply)?$/, ()=>postQueue.shift() ?? {status:200,body:{status:'sent',message_id:'sent'}});
  // H82: a row whose own turn is gone is decided under the private cold authority (index.ts emailColdAuthority), never a later turn's
  const coldAuthority=<T,>(_botId:string,_threadId:string,_sendId:string,run:(authority:any)=>Promise<T>)=>run({claim:issue('cold')!,proof:'cold',identity:{threadId:'t',generation:'email-send:cold'}});
  const options:Parameters<typeof createMemoryEmailRuntime>[0]={authorityFor:authority,coldAuthority,offered:()=>true,accountKey:()=> 'account-fixture',database:()=>f.db,transaction:fn=>fn(),fetch:fake.fetch,
    apiBase:'https://api.flux.test',appBase:'https://app.flux.test',workspaceRoot:()=>root,bot:()=>bot,
    ...(later?{botLevel:()=>later.levelNow(),now:()=>Date.now()+later.skew}:{}),
    cardHost:{botName:()=> 'Fixture',threadExists:()=>true,card:()=>null,appendCard,patchCard:vi.fn(),outcome:vi.fn(),activity,notify:vi.fn()},...extra};
  const keys=(r:EmailRuntime)=>{r.secrets.setBotKey('b',{token:'bot-fixture',keyId:'bot-key'});r.secrets.setOwner({token:'owner-fixture',keyId:'owner-key'});};
  runtime=createMemoryEmailRuntime(options);
  await runtime.start(); runtime.stop();
  keys(runtime);
  const services=runtime.services()!;
  services.store.insertBinding({botId:'b',inboxId:'ibx',address:'fixture@murage.email',username:'fixture',displayName:'Fixture',emailKeyRef:'bot-key',fluxAccountId:null,state:'active',step:null,opId:null,opStartedAt:null,policy:inboxPolicy,failure:null,updatedAt:Date.now(),revision:1} as never);
  services.store.addTrusted('b',APPROVED,'allow','owner',Date.now());
  fake.always('GET', /\/inboxes\/ibx$/, { status: 200, body: { id: 'ibx', state: 'active' } });
  if(later?.prove!==false)expect(await services.bindings.proveOwner('b')).toBe('proven');
  // A proven owner routine run: the reader carries the run the provenance names (fixture() has no routine), as index.ts does.
  if(initiator?.k==='routine-run')d.installProvenanceReader({turnGenerationFor:()=>'g',provenance:()=>({generation:'g',threadId:'t',botId:'b',principal:'owner',roomOwnerOnly:true,at:1,initiator}),
    live:()=>({botId:'b',turnId:'turn',providerInstanceId:'p',principal:'owner',owner:true,level,routine:{sourceRunId:'run',sourceBotId:'b',recipientGeneration:'g',owner:true}})});
  const turn=initiator?.k==='routine-run'?{origin:undefined,automationThread:true,automationSource:'schedule'}
    :{origin:'desktop',automationThread:false};
  const input={driverKind:'claudeAgent',agentsMcp:true,surfacesForOwner:true,directOwnerAudience:true,...turn,bot,threadId:'t'};
  expect(runtime.mount('g',input as never)).toMatchObject({mounted:true});
  const live={bot:()=>bot,ownerSurface:()=>true,notOwnerAudience:()=>false,ownerThread:()=>true,boundRequest:()=>false};
  const call=(tool:string,body:unknown)=>runtime!.call(tool,{botId:'b',threadId:'t',generation:'g'},body,live);
  const posted=()=>fake.calls('POST',/\/messages(?:\/msg\/reply)?$/).length;
  // a restart: a NEW EmailRuntime (new send service, nothing in memory) on the same database, keys reloaded as the encrypted store hands them back
  const reboot=async()=>{const old=runtime!;old.stop();const fresh=createMemoryEmailRuntime(options);keys(fresh);runtime=fresh;await fresh.start();expect(fresh.services()!.send).not.toBe(old.services()!.send);return fresh;};
  return {services,call,posted,appendCard,activity,runtime:runtime!,reboot,fake};
}
const SEND={to:[APPROVED],subject:'Hi',text:'Hi'};
const NEW_SEND={to:[NEW],subject:'Hi',text:'Hi'};
const REPLY={message_id:'msg',text:'Thanks'};
const owner={k:'owner-typed'} as const;
const routine={k:'routine-run',form:'run',sourceRunId:'run',sourceBotId:'b',recipientGeneration:'g',trigger:'schedule'} as const;
const delegation={k:'delegation'} as const, peer={k:'peer',fromBotId:'other'} as const;
const webhook = { k: 'webhook' } as const, guest = { k: 'guest' } as const;
type Turn=typeof owner|typeof routine|typeof delegation|typeof peer;
// [row, bot level, inbox switch, turn, tool, body, sent?, before the call]
type Pre = 'read-email' | 'read-page' | 'blocked' | undefined;
const ROWS: Array<[string, Level, 'ask'|'auto', Turn, 'email_send'|'email_reply', object, boolean, Pre?]> = [
  ['A1 Ask level holds a reply to an approved first writer (inbox auto)', 'ask', 'auto', owner, 'email_reply', REPLY, false],
  ['A2 Ask level holds a routine send to an approved contact (inbox auto)', 'ask', 'auto', routine, 'email_send', SEND, false],
  ['A3 owner express send at Ask level goes (inbox auto)', 'ask', 'auto', owner, 'email_send', SEND, true],
  ['A4 owner express send goes under the inbox Ask override', 'auto', 'ask', owner, 'email_send', SEND, true],
  ['A5 owner express send to a new contact goes', 'auto', 'auto', owner, 'email_send', NEW_SEND, true],
  ['K1 Automatic keeps the inbox switch: approved reply goes', 'auto', 'auto', owner, 'email_reply', REPLY, true],
  ['K2 Automatic + inbox Ask override holds the reply', 'auto', 'ask', owner, 'email_reply', REPLY, false],
  ['K3 Full is Automatic: approved reply goes', 'full', 'auto', owner, 'email_reply', REPLY, true],
  ['K4 routine send to an approved contact at Automatic goes (inbox auto)', 'auto', 'auto', routine, 'email_send', SEND, true],
  ['K5 routine send to a new contact at Automatic still waits', 'auto', 'auto', routine, 'email_send', NEW_SEND, false],
  ['M1 owner send to a new contact after the turn read an email waits', 'auto', 'auto', owner, 'email_send', NEW_SEND, false, 'read-email'],
  ['M2 owner send at Ask level after the turn read a web page waits (approved contact)', 'ask', 'auto', owner, 'email_send', SEND, false, 'read-page'],
  ['M3 owner send to an address on the Never email list waits', 'auto', 'auto', owner, 'email_send', NEW_SEND, false, 'blocked'],
  // FABLE :19959 H2 / ASTRA :19961: a hand-off (delegated) turn is not the owner's express send, so at Ask it waits
  ['D1 hand-off (delegation) send at Ask level to an approved contact waits (inbox auto)', 'ask', 'auto', delegation, 'email_send', SEND, false],
  ['D2 bot-to-bot hand-off (peer) send at Ask level to an approved contact waits (inbox auto)', 'ask', 'auto', peer, 'email_send', SEND, false],
  ['D3 hand-off (delegation) send to an approved contact at Automatic goes (inbox auto)', 'auto', 'auto', delegation, 'email_send', SEND, true],
  // the owner's express send lifts the new-contact gate only: a long email (the attachment/length holds) skips them at inbox auto to approved contacts only (1024 owner-auto rule)
  ['C1 owner long send (9,000 chars) to a new contact waits (inbox auto)', 'auto', 'auto', owner, 'email_send', {to:[NEW],subject:'Hi',text:'a'.repeat(9_000)}, false],
  ['C2 owner long send under the inbox Ask override waits (approved contact)', 'auto', 'ask', owner, 'email_send', {to:[APPROVED],subject:'Hi',text:'a'.repeat(9_000)}, false],
  ['C3 owner long send to an approved contact at inbox auto goes (bot at Ask)', 'ask', 'auto', owner, 'email_send', {to:[APPROVED],subject:'Hi',text:'a'.repeat(9_000)}, true],
  ['K6 owner express send to more than 3 addresses still waits', 'ask', 'auto', owner, 'email_send', {to:[APPROVED,NEW,'c@example.test','e@example.test'],subject:'Hi',text:'Hi'}, false],
];
it.each(ROWS)('%s', async (_row, level, inboxPolicy, initiator, tool, body, sent, pre) => {
  const x=await setup(level, inboxPolicy, initiator);
  // The same marks index.ts sets when the turn's read tool returns outside content.
  if(pre==='read-email')markTurnOutside('t','email');
  if(pre==='read-page')markTurnOutside('t','web page');
  if(pre==='blocked')x.services.store.addTrusted('b',NEW,'block','owner',Date.now());
  const result=await x.call(tool, body);
  const text=String((result.body as {text?:unknown}|undefined)?.text ?? JSON.stringify(result));
  expect({sent:x.posted()===1, text:text.startsWith('Sent')}, text).toEqual({sent, text:sent});
  expect(d.openApprovals('t').length).toBe(sent?0:1);
});
const whys=(store:unknown)=>(store as {db:{prepare(sql:string):{all():Array<{why:string|null}>}}}).db.prepare('SELECT why FROM email_sends ORDER BY created_at, rowid').all().map(row=>row.why);
it('A5 flag: the owner express send off the trusted list says so to the bot and in Activity, every time, and earns no trust', async () => {
  const x=await setup('ask','auto',owner);
  const FLAG=/^Sent \(E-[A-Z0-9]{6}\)\. It went to an address that is not on the trusted list\.$/;
  expect((await x.call('email_send', NEW_SEND)).body).toEqual({text:expect.stringMatching(FLAG)});
  expect((await x.call('email_send', {...NEW_SEND,text:'Second'})).body).toEqual({text:expect.stringMatching(FLAG)});
  expect((await x.call('email_send', SEND)).body).toEqual({text:expect.stringMatching(/^Sent \(E-[A-Z0-9]{6}\)\.$/)});
  expect(whys(x.services.store)).toEqual(['owner_new_contact','owner_new_contact','trusted']);
  expect(x.posted()).toBe(3);
  // the owner's Activity rows, as the real send outcome reaches them (cards.ts outcome -> host.activity, which index.ts writes to Activity)
  const OWNER_FLAG='Sent: you asked for it; it went to an address not on the trusted list';
  await vi.waitFor(()=>expect(x.activity.mock.calls.length).toBe(3));
  expect(x.activity.mock.calls.map(([thread,line,ok])=>[thread,line===OWNER_FLAG,ok])).toEqual([['t',true,true],['t',true,true],['t',false,true]]);
  expect(x.services.store.isApproved('b',NEW)).toBe(false);
});

// H34 (MAIN-RULING :19967): a send decided after its turn ended follows the bot's level NOW, read through index.ts botLevel; "ask" when it
// cannot be read. Each row makes its send on a live owner turn at Automatic (to an approved contact, inbox auto) through runtime.call, the
// send is deferred (owner not yet proven, or the spend gate holds), the turn ends, the level moves, then the real later path decides it.
type Trigger = 'boot' | 'tick-after-proof' | 'spend-wake';
const LATER: Array<[string, Trigger, () => Level | undefined, boolean]> = [
  ['L1 boot re-decide, bot still Automatic: the send goes', 'boot', () => 'auto', true],
  ['L2 boot re-decide, bot lowered to Ask after prepare: a card', 'boot', () => 'ask', false],
  ['L3 tick resume after the owner proof, bot still Automatic: the send goes', 'tick-after-proof', () => 'auto', true],
  ['L4 tick resume after the owner proof, bot lowered to Ask after prepare: a card', 'tick-after-proof', () => 'ask', false],
  ['L5 pause/spend wake, bot still Automatic: the send goes', 'spend-wake', () => 'auto', true],
  ['L6 pause/spend wake, bot lowered to Ask after prepare: a card', 'spend-wake', () => 'ask', false],
  ['L7 level unreadable (no bot): a card', 'tick-after-proof', () => undefined, false],
  ['L8 level reader throws: a card', 'tick-after-proof', () => { throw new Error('unreadable'); }, false],
  ['L9 boot re-decide, level unreadable: a card', 'boot', () => undefined, false],
];
it.each(LATER)('%s', async (_row, trigger, levelNow, sent) => {
  const later: Later = { levelNow: () => 'auto', turnLive: true, skew: 0, prove: trigger === 'spend-wake' };
  let spendHeld = trigger === 'spend-wake';
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (spendHeld) throw new SpendGateRefusal([{ kind: 'limit' }]); } } as never);
  try {
    const x = await setup('auto', 'auto', owner, later);
    await x.call('email_send', SEND);
    // deferred, not decided: no Flux send and no card yet
    expect({ posted: x.posted(), cards: d.openApprovals('t').length, state: x.services.store.sendsInStates(['prepared']).length }).toEqual({ posted: 0, cards: 0, state: 1 });
    later.turnLive = false; later.levelNow = levelNow; spendHeld = false;
    if (trigger === 'boot') await x.reboot();
    else {
      if (trigger === 'tick-after-proof') expect(await x.services.bindings.proveOwner('b')).toBe('proven');
      later.skew = 31_000; await x.services.send.tick();
    }
    expect({ sent: x.posted() === 1, card: d.openApprovals('t').length === 1 }).toEqual({ sent, card: !sent });
  } finally { installFluxStartGate(null); }
});
// ASTRA :20032: a spend wake at Automatic after the owner switched the inbox to Ask (the Advanced override) while the send waited: a card
it('L11 pause/spend wake, bot still Automatic, inbox switched to Ask while waiting: a card', async () => {
  const later: Later = { levelNow: () => 'auto', turnLive: true, skew: 0, prove: true };
  let spendHeld = true;
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (spendHeld) throw new SpendGateRefusal([{ kind: 'limit' }]); } } as never);
  try {
    const x = await setup('auto', 'auto', owner, later);
    await x.call('email_send', SEND);
    expect(x.services.store.sendsInStates(['prepared']).length).toBe(1);
    const binding = x.services.store.getBinding('b')!;
    x.services.store.casBinding('b', binding.revision, { policy: 'ask' }, Date.now());
    later.turnLive = false; spendHeld = false; later.skew = 31_000; await x.services.send.tick();
    expect({ sent: x.posted() === 1, card: d.openApprovals('t').length === 1 }).toEqual({ sent: false, card: true });
  } finally { installFluxStartGate(null); }
});
// Self-review Critical: a spend wake at Ask with NO live turn (production after the turn ends) must not throw out of the wake (index.ts
// `void emailRuntime.replaySpendWaits()`, and tick awaits it first): the send keeps waiting, nothing goes, the tick completes.
// H82 (MAIN-RULING :20624, page r4 SPEND WAKE): with no turn at all the wake decides the row cold at the level now: Ask shows the card.
it('L10 pause/spend wake, bot lowered to Ask, no turn at all: a card, no send, the tick does not throw', async () => {
  const later: Later = { levelNow: () => 'auto', turnLive: true, skew: 0, prove: true };
  let spendHeld = true;
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (spendHeld) throw new SpendGateRefusal([{ kind: 'limit' }]); } } as never);
  try {
    const x = await setup('auto', 'auto', owner, later);
    await x.call('email_send', SEND);
    expect(x.services.store.sendsInStates(['prepared']).length).toBe(1);
    later.gone = true; later.levelNow = () => 'ask'; spendHeld = false; later.skew = 31_000;
    const wake = await x.services.send.tick().then(() => 'done', (error: Error) => error.message);
    expect({ wake, posted: x.posted(), cards: d.openApprovals('t').length, prepared: x.services.store.sendsInStates(['prepared']).length }).toEqual({ wake: 'done', posted: 0, cards: 1, prepared: 0 });
  } finally { installFluxStartGate(null); }
});
// MAIN r7 point 2: a send ordered at No limits that only leaves later (the spend wake, start-up, the tick) is decided by its stored origin and
// the LOWER of the level when it was ordered and the level now; an unknown level or origin is Ask. The send is a long email to a new contact
// (every level below No limits cards it, the owner's too), made on a live No limits turn through runtime.call while the spend gate holds its
// dispatch; the turn ends, the level moves, then the real later path decides it: the tick's spend wake, or a restart and then the tick.
const LONG_NEW = { to: [NEW], subject: 'Hi', text: 'a'.repeat(9_000) };
const NOLIMITS_LATER: Array<[string, Parameters<typeof fixture>[1], () => Level | undefined, boolean]> = [
  ['NL1 owner ordered at No limits, still No limits at the wake: sent once, no card', owner, () => 'unlimited', true],
  ['NL2 owner ordered at No limits, lowered to Automatic before the wake: a card, nothing sent', owner, () => 'auto', false],
  ['NL3 owner ordered at No limits, lowered to Ask before the wake: a card, nothing sent', owner, () => 'ask', false],
  ['NL4 owner ordered at No limits, level unreadable at the wake: a card, nothing sent', owner, () => undefined, false],
  // MAIN-RULING :32363: origin does not matter beyond the No limits receipt (a guest turn never gets one): a hand-off, a routine and a webhook
  // turn at No limits go while the level is still No limits, and card once it was lowered. NL5 was a card under :32047 (owner's order only).
  ['NL5 hand-off (delegation) turn at No limits, still No limits: sent once, no card', delegation, () => 'unlimited', true],
  ['NL8 routine turn at No limits, still No limits: sent once, no card', routine, () => 'unlimited', true],
  ['NL9 webhook turn at No limits, still No limits: sent once, no card', webhook, () => 'unlimited', true],
  ['NL10 hand-off (delegation) turn at No limits, lowered to Automatic before the wake: a card, nothing sent', delegation, () => 'auto', false],
];
it.each(NOLIMITS_LATER.flatMap(([row, ...rest]) => (['wake', 'restart'] as const).map(trigger => [`${row} (${trigger})`, trigger, ...rest] as const)))('%s', async (_row, trigger, initiator, levelNow, sent) => {
  const later: Later = { levelNow: () => 'unlimited', turnLive: true, skew: 0, prove: true };
  let spendHeld = true;
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (spendHeld) throw new SpendGateRefusal([{ kind: 'limit' }]); } } as never);
  try {
    const x = await setup('unlimited', 'auto', initiator, later);
    await x.call('email_send', LONG_NEW);
    // decided on its own No limits turn (no card), then the spend gate held the dispatch: the row waits on the spend hold
    const waiting = x.services.store.sendsInStates(['prepared']).map(row => row.code);
    expect({ posted: x.posted(), cards: d.openApprovals('t').length, waiting }).toEqual({ posted: 0, cards: 0, waiting: ['spend_limit'] });
    later.turnLive = false; later.levelNow = levelNow; spendHeld = false; later.skew = 31_000;
    if (trigger === 'restart') await (await x.reboot()).whenBooted();
    await runtime!.services()!.send.tick();
    await runtime!.services()!.send.tick();
    expect({ posted: x.posted(), card: d.openApprovals('t').length }).toEqual({ posted: sent ? 1 : 0, card: sent ? 0 : 1 });
    // a carded one is a plain card: it keeps no No limits receipt (that receipt would stop the card sync, send-service.ts syncApprovalNow)
    expect(runtime!.services()!.store.sendsInStates(['awaiting_owner']).filter(row => row.receipt !== null).length).toBe(0);
  } finally { installFluxStartGate(null); }
});
// Opus r7 High 1: the other way back to `prepared`. The owner's No limits order is refused locally just before it leaves (the bot is
// fenced after the spend gate's await, flux-email-client.ts:226 bot_archived), so landRefused puts it back; the turn ends, the fence lifts
// and the tick decides it: still No limits, so sent once with no card; lowered to Automatic, a card.
const REFUSED_LATER: Array<[string, () => Level | undefined, boolean]> = [
  ['NL6 owner ordered at No limits, refused locally before it left, still No limits at the tick: sent once, no card', () => 'unlimited', true],
  ['NL7 owner ordered at No limits, refused locally before it left, lowered to Automatic at the tick: a card, nothing sent', () => 'auto', false],
];
it.each(REFUSED_LATER)('%s', async (_row, levelNow, sent) => {
  const later: Later = { levelNow: () => 'unlimited', turnLive: true, skew: 0, prove: true };
  let fenced = false, armed = true;
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (armed) { armed = false; fenced = true; } } } as never);
  try {
    const x = await setup('unlimited', 'auto', owner, later, { botFenced: () => fenced });
    await x.call('email_send', LONG_NEW);
    expect({ posted: x.posted(), cards: d.openApprovals('t').length, waiting: x.services.store.sendsInStates(['prepared']).length }).toEqual({ posted: 0, cards: 0, waiting: 1 });
    fenced = false; later.turnLive = false; later.levelNow = levelNow; later.skew = 31_000;
    await x.services.send.tick();
    expect({ posted: x.posted(), card: d.openApprovals('t').length }).toEqual({ posted: sent ? 1 : 0, card: sent ? 0 : 1 });
  } finally { installFluxStartGate(null); }
});
// MAIN-RULING :32363 (corrects :32047; QUESTION :32045, ASTRA r7 High): a No limits send that Flux HOLDS (202) and that is approved later goes
// through the same one rule: released only while the level now is still No limits, whatever its turn's origin; anything else drops the
// receipt so the existing held card asks once, and the hold stays at Flux for the owner's Send (never lost). Every row is made on a live
// No limits turn through runtime.call; Flux holds it; the first approve after the call does not get through; the turn ends, the level moves,
// then the real later path re-approves: the spend wake (tick -> replaySpendWaits), a restart then the tick, tick E9 (a transient refusal),
// or the reconcile (the send's answer was lost; Flux lists the hold as pending).
// e9-live (ASTRA r8b), the rows still at No limits: tick E9 while the send's own turn is still live (a live turn reads its own level): sent once.
type HeldPath = 'wake' | 'restart' | 'e9' | 'reconcile' | 'e9-live';
const HELD_LATER: Array<[string, Parameters<typeof fixture>[1], () => Level | undefined, boolean]> = [
  ['HL1 owner ordered at No limits, Flux held it, still No limits: approved once, no card', owner, () => 'unlimited', true],
  ['HL2 owner ordered at No limits, Flux held it, lowered to Automatic: one held card, never approved', owner, () => 'auto', false],
  ['HL3 owner ordered at No limits, Flux held it, lowered to Ask: one held card, never approved', owner, () => 'ask', false],
  ['HL4 owner ordered at No limits, Flux held it, level unreadable: one held card, never approved', owner, () => undefined, false],
  // MAIN-RULING :32363: a hand-off, a routine and a webhook turn at No limits go exactly once while still No limits (HL5 was one held card
  // under :32047), and ask with one held card once the level was lowered
  ['HL5 hand-off (delegation) turn at No limits, Flux held it, still No limits: approved once, no card', delegation, () => 'unlimited', true],
  ['HL6 routine turn at No limits, Flux held it, still No limits: approved once, no card', routine, () => 'unlimited', true],
  ['HL7 webhook turn at No limits, Flux held it, still No limits: approved once, no card', webhook, () => 'unlimited', true],
  ['HL8 hand-off (delegation) turn at No limits, Flux held it, lowered to Automatic: one held card, never approved', delegation, () => 'auto', false],
  ['HL9 routine turn at No limits, Flux held it, lowered to Automatic: one held card, never approved', routine, () => 'auto', false],
  ['HL10 webhook turn at No limits, Flux held it, lowered to Ask: one held card, never approved', webhook, () => 'ask', false],
];
it.each(HELD_LATER.flatMap(([row, ...rest]) => (['wake', 'restart', 'e9', 'reconcile', ...(rest[2] ? ['e9-live'] : [])] as HeldPath[]).map(path => [`${row} (${path})`, path, ...rest] as const)))('%s', async (_row, path, initiator, levelNow, sent) => {
  const later: Later = { levelNow: () => 'unlimited', turnLive: true, skew: 0, prove: true };
  // the send call itself passes the spend gate; every later one meets `spendHeld`
  let open = 1, spendHeld = path === 'wake' || path === 'restart';
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (open > 0) { open--; return; } if (spendHeld) throw new SpendGateRefusal([{ kind: 'limit' }]); } } as never);
  try {
    const x = await setup('unlimited', 'auto', initiator, later);
    const store = () => runtime!.services()!.store;
    postQueue.push(path === 'reconcile' ? 'reset' : { status: 202, body: { status: 'pending_approval', held_id: 'hold-1', approval: { id: 'apr-1', held_ids: ['hold-1'], state: 'pending' } } });
    x.fake.always('GET', /\/approvals\/apr-1$/, () => {
      const row = store().sendsInStates(['held', 'unknown', 'approving'])[0];
      const held = row ? [{ id: 'hold-1', state: 'held', client_reference: row.sendId, to: LONG_NEW.to, cc: [], subject: LONG_NEW.subject, text: LONG_NEW.text, attachments: [] }] : [];
      return { status: 200, body: { id: 'apr-1', state: 'pending', held_ids: held.map(item => item.id), held } };
    });
    // e9: Flux answers the first approve 503 (transient), so the hold keeps its unused receipt for tick E9; then it approves
    if (path === 'e9' || path === 'e9-live') x.fake.on('POST', /\/approvals\/apr-1\/approve$/, { status: 503, body: { error: 'capability_unavailable', message: '' } });
    x.fake.always('POST', /\/approvals\/apr-1\/approve$/, { status: 200, body: { sends: [{ held_id: 'hold-1', status: 'sent', message_id: 'hold-1-sent' }] } });
    await x.call('email_send', LONG_NEW);
    const approved = () => x.fake.calls('POST', /\/approvals\/apr-1\/approve$/).filter((_call, index) => (path !== 'e9' && path !== 'e9-live') || index > 0).length;
    // decided on its own No limits turn (no card); Flux holds it with its receipt unused (or the answer was lost: unknown)
    const first = store().sendsInStates(['held', 'unknown'])[0];
    expect({ state: first?.state, unused: first?.receipt?.used, cards: d.openApprovals('t').length, approved: approved() })
      .toEqual({ state: path === 'reconcile' ? 'unknown' : 'held', unused: false, cards: 0, approved: 0 });
    if (path === 'reconcile') pending.push({ id: 'apr-1' });
    later.turnLive = path === 'e9-live'; later.levelNow = levelNow; spendHeld = false; later.skew = 31_000 + (path === 'reconcile' ? 120_000 : 0);
    if (path === 'restart') await (await x.reboot()).whenBooted();
    await runtime!.services()!.send.tick();
    await runtime!.services()!.send.tick();
    const row = store().getSend(first!.sendId)!;
    // (1) still No limits: approved once, never asked; (2) otherwise ONE held card, the hold kept, its receipt dropped
    expect({ approved: approved(), cards: d.openApprovals('t').length, state: row.state, receipt: row.receipt === null })
      .toEqual(sent ? { approved: 1, cards: 0, state: 'sent', receipt: false } : { approved: 0, cards: 1, state: 'held', receipt: true });
    if (sent) return;
    // Opus r8 High 1: the card keeps its Send through later wakes and ticks (it never waits on itself, nor becomes a spend wait again)
    await runtime!.services()!.send.tick();
    const kept = store().getSend(first!.sendId)!;
    expect({ actions: runtime!.services()!.cards!.view(kept).emailSend.actions, sibling: runtime!.services()!.send.approvalQueue().progressFor(kept.sendId).waitingSibling ?? null, approved: approved(), cards: d.openApprovals('t').length })
      .toEqual({ actions: ['send', 'edit', 'dont_send'], sibling: null, approved: 0, cards: 1 });
    // never lost: the owner's Send on that card approves the same hold once
    expect((await runtime!.services()!.send.ownerSend(kept.sendId, kept.revision)).row?.state).toBe('sent');
    expect({ approved: approved(), cards: d.openApprovals('t').length }).toEqual({ approved: 1, cards: 0 });
  } finally { installFluxStartGate(null); }
});
// OPUS r8b (cold dispatch at a lower level): the owner's own turn read an email, so its send to a new contact needed the owner and only its
// No limits ran it (the No limits receipt); the spend gate held the dispatch. The owner then approves the contact and lowers the bot to
// Automatic, so the wake (or a restart, then the tick) decides the row cold at Automatic and sends it with no card. Flux holds that call (202).
// The No limits receipt did not authorise this dispatch (Automatic did), so it is not carried to it: the hold asks with the existing held card
// and the owner's Send approves it once. Base f9e9ea6668 approved the hold at once on the old receipt (landSend, releasedFor).
// MAIN r11 item 1: the owner's Send goes through the card's own route (cards.resolve, what index.ts answerEmailCard calls for the card's
// button) with the email approval queue registered as index.ts registerQueue does (S1's wiring), re-registered on the new runtime after a
// restart. One message goes out; a second click sends nothing more; the same when the app restarts between the click and the send (the
// click meets a held spend gate, so the hold is approved only after the restart).
const CD1_ROWS = (['wake', 'restart'] as const).flatMap(trigger => (['now', 'restart'] as const).map(click => [trigger, click] as const));
it.each(CD1_ROWS)('CD1 owner ordered at No limits, lowered to Automatic, cold dispatch held by Flux: one held card, never approved; the card\'s Send sends once (%s, click then %s)', async (trigger, click) => {
  const later: Later = { levelNow: () => 'unlimited', turnLive: true, skew: 0, prove: true };
  let spendHeld = true;
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (spendHeld) throw new SpendGateRefusal([{ kind: 'limit' }]); } } as never);
  try {
    const x = await setup('unlimited', 'auto', owner, later);
    const store = () => runtime!.services()!.store;
    // the email approval queue answers the decision core's cards, as index.ts registerQueue installs it at every boot (S1)
    const wire = () => { disposeQueue?.(); const queue = runtime!.services()!.send.approvalQueue(); disposeQueue = d.installQueueSources([{ kind: 'email', pendingApprovals: () => queue.pendingApprovals(), base: queue.base, respond: (item, answer, options) => queue.respond(item, answer, options),
      cancel: (item, reason) => queue.cancel(item, reason), renew: (item, identity) => queue.renew(item, identity), reopen: item => ({ kind: 'service', service: 'email', claim: undefined as never, call: item.call }) }]); };
    wire();
    markTurnOutside('t', 'email');
    await x.call('email_send', NEW_SEND);
    const [waiting] = store().sendsInStates(['prepared']);
    // setup: decided on its own No limits turn (a No limits receipt), then the spend gate held the dispatch
    expect({ code: waiting?.code, noLimits: /^decision:no-limits:/.test(waiting?.receipt?.device ?? ''), posted: x.posted(), cards: d.openApprovals('t').length })
      .toEqual({ code: 'spend_limit', noLimits: true, posted: 0, cards: 0 });
    postQueue.push({ status: 202, body: { status: 'pending_approval', held_id: 'hold-1', approval: { id: 'apr-1', held_ids: ['hold-1'], state: 'pending' } } });
    x.fake.always('GET', /\/approvals\/apr-1$/, () => {
      const row = store().sendsInStates(['held', 'approving'])[0];
      const held = row ? [{ id: 'hold-1', state: 'held', client_reference: row.sendId, to: NEW_SEND.to, cc: [], subject: NEW_SEND.subject, text: NEW_SEND.text, attachments: [] }] : [];
      return { status: 200, body: { id: 'apr-1', state: 'pending', held_ids: held.map(item => item.id), held } };
    });
    x.fake.always('POST', /\/approvals\/apr-1\/approve$/, { status: 200, body: { sends: [{ held_id: 'hold-1', status: 'sent', message_id: 'hold-1-sent' }] } });
    const approved = () => x.fake.calls('POST', /\/approvals\/apr-1\/approve$/).length;
    store().addTrusted('b', NEW, 'allow', 'owner', Date.now());
    later.turnLive = false; later.levelNow = () => 'auto'; spendHeld = false; later.skew = 31_000;
    if (trigger === 'restart') { await (await x.reboot()).whenBooted(); wire(); }
    await runtime!.services()!.send.tick();
    await runtime!.services()!.send.tick();
    const row = store().getSend(waiting!.sendId)!;
    // setup: the cold decision at Automatic sent it with no card (an approved contact), and Flux held that call
    expect({ posted: x.posted(), heldIds: row.heldIds }).toEqual({ posted: 1, heldIds: ['hold-1'] });
    expect({ approved: approved(), state: row.state, receipt: row.receipt, cards: d.openApprovals('t').length }).toEqual({ approved: 0, state: 'held', receipt: null, cards: 1 });
    // MAIN-RULING r10 ADD (ASTRA on c622395f3d): the card offers Send (no longer a spend wait); c622395f3d kept spend_limit, so the card offered
    // Don't send only (cards.ts spendWait)
    expect(runtime!.services()!.cards!.view(row).emailSend.actions).toEqual(['send', 'edit', 'dont_send']);
    // never lost: the owner clicks Send on that card (its own route); 'restart': the spend gate holds that approve, the app restarts, the gate lifts
    const requestId = runtime!.services()!.cards!.view(row).requestId;
    const press = () => runtime!.services()!.cards!.resolve(requestId, 'send', { revision: row.revision, device: 'desktop' });
    spendHeld = click === 'restart';
    await press();
    // 'restart': the click was taken (the owner's Send is on the row) and nothing left before the restart
    const beforeRestart = click === 'restart' ? { approved: approved(), ownerSent: store().getSend(row.sendId)?.ownerSent } : { approved: 0, ownerSent: true };
    if (click === 'restart') {
      await (await x.reboot()).whenBooted(); wire(); spendHeld = false; later.skew += 31_000;
      await runtime!.services()!.send.tick();
      await runtime!.services()!.send.tick();
    }
    expect({ beforeRestart, approved: approved(), posted: x.posted(), state: store().getSend(row.sendId)?.state, cards: d.openApprovals('t').length })
      .toEqual({ beforeRestart: { approved: 0, ownerSent: true }, approved: 1, posted: 1, state: 'sent', cards: 0 });
    // a second click on the same card sends nothing more
    await press();
    await runtime!.services()!.send.tick();
    expect({ approved: approved(), posted: x.posted(), state: store().getSend(row.sendId)?.state }).toEqual({ approved: 1, posted: 1, state: 'sent' });
  } finally { installFluxStartGate(null); }
});
// H82 (MAIN-RULING :20624) replaces the H34 wait below: a turn-less prepared row is decided cold (here Automatic, so it is sent once) and the
// reconcile beside it still runs. Former H34 / MAIN-RULING :20172 (1): recover() and tick() decided a prepared row only while a turn held its thread (approvals.open needs one,
// narrow-denials.ts:188; index.ts authorityFor answers undefined once the turn ends). A turn-less prepared row keeps waiting, nothing throws,
// and the rest of the pass runs: here a row owed a reconcile (its send's answer was lost) is reconciled to Sent. Before the guard the
// prepared row threw first (due_at orders it ahead), so the reconcile never ran. Boot enters through EmailRuntime.start() on a NEW runtime
// over the same database (index.ts boot: emailRuntime.start()); the tick through send.tick() (the runtime's 30 s timer).
const NOTURN: Array<[string, 'boot' | 'tick']> = [
  ['R1 boot recovery: a turn-less prepared send is decided cold (sent once) and the reconcile owed next to it runs', 'boot'],
  ['R2 due tick: a turn-less prepared send is decided cold (sent once) and the reconcile owed next to it runs', 'tick'],
];
it.each(NOTURN)('%s', async (_row, trigger) => {
  const later: Later = { levelNow: () => 'auto', turnLive: true, skew: 0, prove: false };
  const x = await setup('auto', 'auto', owner, later);
  // 1: owner not yet proven, so the send is prepared and due again later (no Flux send, no card)
  await x.call('email_send', SEND);
  const [waiting] = x.services.store.sendsInStates(['prepared']);
  expect(waiting).toBeDefined();
  // 2: the owner is proven; a second send's answer is lost, so it is unknown and owed a reconcile (due after the prepared row)
  expect(await x.services.bindings.proveOwner('b')).toBe('proven');
  postQueue.push('reset');
  await x.call('email_send', { ...SEND, text: 'Second' });
  const [owed] = x.services.store.sendsInStates(['unknown']);
  expect(owed).toBeDefined();
  x.fake.always('GET', /\/inboxes\/ibx\/messages$/, request => ({ status: 200, body: { data: request.query.get('client_reference') === owed.sendId ? [{ id: 'm-reconciled', client_reference: owed.sendId }] : [] } }));
  // the turn ends (no turn holds the thread), both rows fall due
  later.gone = true; later.skew = 61_000;
  const posted = x.posted();
  let pass: string;
  if (trigger === 'boot') { const fresh = await x.reboot(); await fresh.whenBooted(); pass = 'done'; }
  else pass = await x.services.send.tick().then(() => 'done', (error: Error) => error.message);
  const store = runtime!.services()!.store;
  expect({ pass, owed: store.getSend(owed.sendId)?.state, waiting: store.getSend(waiting.sendId)?.state, posted: x.posted() - posted, cards: d.openApprovals('t').length })
    .toEqual({ pass: 'done', owed: 'sent', waiting: 'sent', posted: 1, cards: 0 });
});
// FABLE :20202 H1: the owner's Send on the card is consent the wake keeps. An Ask bot's card is answered Send while the spend gate holds, so
// the row goes back to prepared (spend_limit, ownerSent with its receipt); when the gate lifts, the wake dispatches it once as before, even
// with no turn on the thread and the bot still at Ask: no second card, never parked. The Send enters through the decision core's answer.
let disposeQueue: (() => void) | undefined;
afterEach(() => { disposeQueue?.(); disposeQueue = undefined; });
it('S1 owner Send on an Ask card under a held spend gate: the wake sends it once, no turn needed, no second card', async () => {
  const later: Later = { levelNow: () => 'ask', turnLive: true, skew: 0, prove: true };
  let spendHeld = true;
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (spendHeld) throw new SpendGateRefusal([{ kind: 'limit' }]); } } as never);
  try {
    const x = await setup('ask', 'auto', delegation, later);
    // the email approval queue answers the decision core's cards, as index.ts registerQueue installs it
    const queue = x.services.send.approvalQueue();
    disposeQueue = d.installQueueSources([{ kind: 'email', pendingApprovals: () => queue.pendingApprovals(), base: queue.base, respond: (item, answer, options) => queue.respond(item, answer, options),
      cancel: (item, reason) => queue.cancel(item, reason), renew: (item, identity) => queue.renew(item, identity), reopen: item => ({ kind: 'service', service: 'email', claim: undefined as never, call: item.call }) }]);
    await x.call('email_send', SEND);
    const [card] = d.openApprovals('t');
    const carded = card !== undefined;
    if (card) await d.answerApproval(card.ref, { behavior: 'allow' });
    await vi.waitFor(() => expect(x.services.store.sendsInStates(['prepared']).map(row => [row.code, row.ownerSent])).toEqual([['spend_limit', true]])).catch(() => undefined); const waiting = x.services.store.sendsInStates(['prepared']).map(row => [row.code, row.ownerSent]);
    const postedBefore = x.posted();
    later.gone = true; spendHeld = false; later.skew = 31_000;
    const wake = await x.services.send.tick().then(() => 'done', (error: Error) => error.message);
    expect({ carded, waiting, postedBefore, wake, posted: x.posted(), cards: d.openApprovals('t').length, sent: x.services.store.sendsInStates(['sent']).length }).toEqual({ carded: true, waiting: [['spend_limit', true]], postedBefore: 0, wake: 'done', posted: 1, cards: 0, sent: 1 });
  } finally { installFluxStartGate(null); }
});
// Self-review High (r5): the no-turn guard belongs to the later deciders only. A send submitted while its turn's authority is already gone (a Stop
// or turn end racing the tool call) must not be told "waiting for the owner" with no card behind it; it fails the call as before (base 2f72366213).
// MAIN-RULING :32363 (Sean 2026-11-12): a guest's thread on a No limits bot stays at Ask. The decision core's No limits branch never runs for a
// guest turn (no-limits-origin.ts noLimitsAppliesTo), so its send writes no No limits receipt: it asks, and a later tick at No limits sends nothing.
it('G1 guest thread on a No limits bot: Ask (a card, nothing sent, no No limits receipt), also after a later tick', async () => {
  const later: Later = { levelNow: () => 'unlimited', turnLive: true, skew: 0, prove: true };
  const x = await setup('unlimited', 'auto', guest, later);
  await x.call('email_send', SEND);
  const rows = () => x.services.store.sendsInStates([...OPEN_SEND_STATES, 'sent']);
  expect({ posted: x.posted(), cards: d.openApprovals('t').length, states: rows().map(row => row.state), noLimits: rows().filter(row => /^decision:no-limits/.test(row.receipt?.device ?? '')).length })
    .toEqual({ posted: 0, cards: 1, states: ['awaiting_owner'], noLimits: 0 });
  later.turnLive = false; later.skew = 31_000;
  await x.services.send.tick(); await x.services.send.tick();
  expect({ posted: x.posted(), sent: rows().filter(row => row.state === 'sent').length }).toEqual({ posted: 0, sent: 0 });
});
it('W1 a send submitted after its turn authority ended is not reported as waiting for the owner (no card exists)', async () => {
  const later: Later = { levelNow: () => 'ask', turnLive: true, skew: 0, prove: true };
  const x = await setup('ask', 'auto', delegation, later);
  later.gone = true;
  const result = await x.call('email_send', SEND).then(value => JSON.stringify(value), (error: Error) => `threw ${error.message}`);
  expect({ waiting: /waiting for the owner/i.test(result), cards: d.openApprovals('t').length, posted: x.posted() }).toEqual({ waiting: false, cards: 0, posted: 0 });
});

// MAIN r5 (Sean 12-09: owner orders are flagged, never blocked), narrowed by MAIN-RULING :31868 (O2 moved to the RA matrix below: the
// blind-copy reply-all cards below No limits): the owner expressly asks in chat for a reply to everyone. On the owner's own
// typed turn, email_reply with reply_all is decided exactly as the same reply with those people written as cc: never stricter. Each case runs
// twice on a fresh owner turn through runtime.call, once as the cc reply (base behaviour) and once as the reply-all, against one expected outcome.
const OTHER='colleague@example.test';
const REPLY_ALL: Array<[string, Level, object, string[], boolean]> = [
  ['O1 No limits, someone not approved on the email', 'unlimited', {to:['fixture@murage.email'],cc:[NEW]}, [NEW], true],
  ['O3 No limits, this inbox was only a blind copy, someone not approved', 'unlimited', {to:[NEW]}, [NEW], true],
  ['O4 Automatic, someone not approved: both wait on the same card', 'auto', {to:['fixture@murage.email'],cc:[NEW]}, [NEW], false],
];
const PAIRS = REPLY_ALL.flatMap(([row, level, patch, cc, sent]) => (['cc reply', 'reply-all'] as const).map(how => [`${row} (${how})`, level, patch, cc, sent, how] as const));
afterEach(() => { mailPatch = {}; });
it.each(PAIRS)('%s: the owner-ordered reply-all goes out exactly as the cc reply', async (_row, level, patch, cc, sent, how) => {
  mailPatch = patch;
  const x = await setup(level, 'auto', owner);
  x.services.store.addTrusted('b', OTHER, 'allow', 'owner', Date.now());
  const result = await x.call('email_reply', how === 'cc reply' ? { ...REPLY, cc } : { ...REPLY, reply_all: true });
  const text = String((result.body as { text?: unknown } | undefined)?.text ?? JSON.stringify(result));
  const rows = x.services.store.sendsOfBot('b', ['prepared', 'awaiting_owner', 'held', 'dispatching', 'sent', 'refused']);
  expect({ posted: x.posted(), card: d.openApprovals('t').length, states: rows.map(row => row.state), cc: rows.map(row => [...row.summary.cc].sort()) }, text)
    .toEqual({ posted: sent ? 1 : 0, card: sent ? 0 : 1, states: [sent ? 'sent' : 'awaiting_owner'], cc: [cc] });
});

// Opus r5 High 2: only the owner's own typed turn gets the cc-reply decision for a reply-all. A hand-off (delegation) or bot-to-bot (peer)
// turn, made through the same runtime.call, keeps H73: the blind-copy reply-all waits on a card, and at No limits a reply-all that would wait is refused.
const NOT_OWNER: Array<[string, Level, Turn, object, string]> = [
  ['N1 delegation, Automatic, this inbox was only a blind copy, everyone approved: a card', 'auto', delegation, {to:[OTHER]}, 'awaiting_owner'],
  ['N2 peer, Automatic, this inbox was only a blind copy, everyone approved: a card', 'auto', peer, {to:[OTHER]}, 'awaiting_owner'],
  ['N3 delegation, No limits, someone not approved: refused', 'unlimited', delegation, {to:['fixture@murage.email'],cc:[NEW]}, 'refused'],
  ['N4 peer, No limits, someone not approved: refused', 'unlimited', peer, {to:['fixture@murage.email'],cc:[NEW]}, 'refused'],
];
it.each(NOT_OWNER)('%s', async (_row, level, initiator, patch, state) => {
  mailPatch = patch;
  const x = await setup(level, 'auto', initiator);
  x.services.store.addTrusted('b', OTHER, 'allow', 'owner', Date.now());
  const result = await x.call('email_reply', { ...REPLY, reply_all: true });
  const rows = x.services.store.sendsOfBot('b', ['prepared', 'awaiting_owner', 'held', 'dispatching', 'sent', 'refused']);
  expect({ posted: x.posted(), card: d.openApprovals('t').length, states: rows.map(row => row.state) }, JSON.stringify(result.body))
    .toEqual({ posted: 0, card: state === 'awaiting_owner' ? 1 : 0, states: [state] });
});


// MAIN-RULING :31868 (r6): reply-all, turn origin x blind copy x approved x level, every row through runtime.call on the real send service.
// (1) people not yet approved: the owner's reply-all is decided as the owner's cc reply (a card below No limits, out at No limits, never refused).
// (2) this inbox was only a blind copy: the one-tap card below No limits on every turn, the owner's too; at No limits the owner's goes.
// (3) delegation, bot-to-bot, scheduled routine, incoming-mail (webhook) and an unreadable origin keep H73: at No limits a reply-all that
//     would wait at Automatic is refused. Unreadable origin = an owner-typed turn whose direct-origin check throws (send-service directOrigin).
const uncertain = { notDirect: () => { throw new Error('origin unreadable'); } };
const ORIGINS: Array<[string, Parameters<typeof fixture>[1], object, boolean]> = [
  ['owner', owner, {}, true], ['delegation', delegation, {}, false], ['peer', peer, {}, false], ['routine', routine, {}, false],
  ['incoming mail', webhook, {}, false], ['uncertain origin', owner, uncertain, false],
];
const SHAPES: Array<[string, boolean, boolean, object]> = [
  ['blind copy, everyone approved', true, true, { to: [OTHER] }],
  ['blind copy, someone not approved', true, false, { to: [NEW] }],
  ['not blind, everyone approved', false, true, { to: ['fixture@murage.email'], cc: [OTHER] }],
  ['not blind, someone not approved', false, false, { to: ['fixture@murage.email'], cc: [NEW] }],
];
const expectFor = (ownerTurn: boolean, blind: boolean, approved: boolean, level: Level): 'sent' | 'awaiting_owner' | 'refused' => {
  if (level === 'unlimited') return ownerTurn || (!blind && approved) ? 'sent' : 'refused';
  if (level === 'ask') return 'awaiting_owner';
  return !blind && approved ? 'sent' : 'awaiting_owner';
};
const RA = ORIGINS.flatMap(([origin, initiator, extra, ownerTurn]) => SHAPES.flatMap(([shape, blind, approved, patch]) => (['ask', 'auto', 'unlimited'] as Level[]).map(level =>
  [`RA ${origin}, ${level}, ${shape}`, initiator, extra, patch, level, blind, expectFor(ownerTurn, blind, approved, level)] as const)));
it.each(RA)('%s', async (_row, initiator, extra, patch, level, blind, state) => {
  mailPatch = patch;
  const x = await setup(level, 'auto', initiator, undefined, extra);
  x.services.store.addTrusted('b', OTHER, 'allow', 'owner', Date.now());
  const result = await x.call('email_reply', { ...REPLY, reply_all: true });
  const rows = x.services.store.sendsOfBot('b', ['prepared', 'awaiting_owner', 'held', 'dispatching', 'sent', 'refused']);
  const shown = JSON.stringify([x.appendCard.mock.calls, d.openApprovals('t')]);
  expect({ posted: x.posted(), card: d.openApprovals('t').length, states: rows.map(row => row.state) }, JSON.stringify(result.body))
    .toEqual({ posted: state === 'sent' ? 1 : 0, card: state === 'awaiting_owner' ? 1 : 0, states: [state] });
  // (2) the card says why: answering would show the others this inbox was only a blind copy
  if (state === 'awaiting_owner') expect(shown.includes(l2c['ux.l2c.email.blindCopyReplyAll'])).toBe(blind);
});

// Opus r5 High 1 (MAIN r6 item 3): a reply-all decided after its turn ended (the spend wake: the hold lifts, a later turn holds the thread,
// the row is decided cold) carries the origin it had when it was accepted (row.why), never the turn holding the thread now.
const WAKE: Array<[string, Parameters<typeof fixture>[1], object, number, number]> = [
  ['W-O owner, Automatic, not blind, everyone approved: the wake sends it', owner, { to: ['fixture@murage.email'], cc: [OTHER] }, 1, 0],
  ['W-D delegation, Automatic, not blind, everyone approved: the wake cards it (not the owner\'s origin: decided at Ask)', delegation, { to: ['fixture@murage.email'], cc: [OTHER] }, 0, 1],
  ['W-OB owner, Automatic, blind copy, everyone approved: the wake cards it', owner, { to: [OTHER] }, 0, 1],
];
it.each(WAKE)('%s', async (_row, initiator, patch, posted, card) => {
  const later: Later = { levelNow: () => 'auto', turnLive: true, skew: 0, prove: true };
  // r5's rows held the gate from the start, and the reply's own read of the email (GET /messages/msg) meets the same gate
  // (flux-email-client.ts:221-223): the tool failed before any row existed, for every origin alike. The hold starts after that read.
  let spendHeld = true, gateCalls = 0;
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (spendHeld && gateCalls++ > 0) throw new SpendGateRefusal([{ kind: 'limit' }]); } } as never);
  try {
    mailPatch = patch;
    const x = await setup('auto', 'auto', initiator, later);
    x.services.store.addTrusted('b', OTHER, 'allow', 'owner', Date.now());
    const result = await x.call('email_reply', { ...REPLY, reply_all: true });
    const rows = () => JSON.stringify(x.services.store.sendsOfBot('b', ['prepared', 'awaiting_owner', 'held', 'approved_unsent', 'dispatching', 'sent', 'refused', 'withdrawn', 'expired', 'declined']).map(row => [row.state, row.why, row.code]));
    const before = rows();
    expect({ posted: x.posted(), card: d.openApprovals('t').length }, `${JSON.stringify(result.body)} ${before}`).toEqual({ posted: 0, card: (patch as { to: string[] }).to[0] === OTHER ? 1 : 0 }); // the blind copy cards at once; the others wait on the spend hold
    later.turnLive = false; spendHeld = false; later.skew = 31_000;
    await x.services.send.tick();
    expect({ posted: x.posted(), card: d.openApprovals('t').length }, `before ${before} after ${rows()}`).toEqual({ posted, card });
  } finally { installFluxStartGate(null); }
});
