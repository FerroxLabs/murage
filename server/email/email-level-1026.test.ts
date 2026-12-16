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
import { installFluxStartGate } from '../flux-start-gate.ts';
import { SpendGateRefusal } from '../spend-gate.ts';

type Level = 'ask' | 'auto' | 'full' | 'unlimited';
let root = '', runtime: EmailRuntime | undefined;
// the next Flux send answers (in order) before the default 'sent': 'reset' = the call's answer was lost (the row becomes unknown, owed a reconcile)
const postQueue: Array<'reset'> = [];
afterEach(() => { runtime?.stop(); if(root)removeTempDirSync(root); root=''; forgetAllEmailTurns(); forgetAllTurnMarks(); postQueue.length=0; });
const APPROVED='approved@example.test', NEW='newcontact@example.test';
const mail={id:'msg',thread_id:'mail-thread',direction:'inbound',from:APPROVED,subject:'Hello',text:'Body',preview:'Body',sender_authenticated:true,injection_scan:{status:'complete',verdict:'clear'}};

// H34 (MAIN-RULING :19967): what a send decided after its turn ended reads. `levelNow` is the bot's level now (index.ts botLevel); `turnLive` false = the turn ended.
type Later = { levelNow: () => Level | undefined; turnLive: boolean; skew: number; prove: boolean; gone?: boolean };
async function setup(level: Level, inboxPolicy: 'ask' | 'auto', initiator?: Parameters<typeof fixture>[1], later?: Later) {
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
  fake.always('GET', /\/approvals$/, {status:200,body:{data:[]}});
  fake.always('GET', /\/messages\/msg$/, {status:200,body:mail});
  fake.always('POST', /\/messages(?:\/msg\/reply)?$/, ()=>postQueue.shift() ?? {status:200,body:{status:'sent',message_id:'sent'}});
  // H82: a row whose own turn is gone is decided under the private cold authority (index.ts emailColdAuthority), never a later turn's
  const coldAuthority=<T,>(_botId:string,_threadId:string,_sendId:string,run:(authority:any)=>Promise<T>)=>run({claim:issue('cold')!,proof:'cold',identity:{threadId:'t',generation:'email-send:cold'}});
  const options:Parameters<typeof createMemoryEmailRuntime>[0]={authorityFor:authority,coldAuthority,offered:()=>true,accountKey:()=> 'account-fixture',database:()=>f.db,transaction:fn=>fn(),fetch:fake.fetch,
    apiBase:'https://api.flux.test',appBase:'https://app.flux.test',workspaceRoot:()=>root,bot:()=>bot,
    ...(later?{botLevel:()=>later.levelNow(),now:()=>Date.now()+later.skew}:{}),
    cardHost:{botName:()=> 'Fixture',threadExists:()=>true,card:()=>null,appendCard,patchCard:vi.fn(),outcome:vi.fn(),activity,notify:vi.fn()}};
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
it('W1 a send submitted after its turn authority ended is not reported as waiting for the owner (no card exists)', async () => {
  const later: Later = { levelNow: () => 'ask', turnLive: true, skew: 0, prove: true };
  const x = await setup('ask', 'auto', delegation, later);
  later.gone = true;
  const result = await x.call('email_send', SEND).then(value => JSON.stringify(value), (error: Error) => `threw ${error.message}`);
  expect({ waiting: /waiting for the owner/i.test(result), cards: d.openApprovals('t').length, posted: x.posted() }).toEqual({ waiting: false, cards: 0, posted: 0 });
});
