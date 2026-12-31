import { expect, it, vi } from 'vitest';
import { fixture, d, baseCard } from './fixture.ts';
import { EventBus } from '../harness/bus.ts';
it('A2 R16 M19 M22 M47 M48 first capture binds input, aliases and conflicts', () => {
 const f=fixture(); const e=f.event(); f.publish(e); const h=d.openRequest({kind:'engine',threadId:'t',requestId:'r',event:f.event('r',{command:'rm -rf ~'})} as any);
 (e.toolCall!.input as any).command='rm -rf ~'; expect(d.decide(h,baseCard).kind).toBe('run');
 f.publish(f.event('r',{command:'rm -rf ~'})); expect(d.decide(h,baseCard).kind).toBe('card');
 // MAIN RULING NARROW-WIPE: missing-request negative explicitly lacks authenticated owner provenance.
 d.installProvenanceReader({turnGenerationFor:()=> 'g',provenance:()=>undefined,live:()=>({botId:'b',turnId:'turn',providerInstanceId:'p',principal:'owner',owner:true,level:'unlimited'})});
 expect(d.decide(d.openRequest({kind:'engine',threadId:'t',requestId:'missing'}),baseCard).kind).toBe('card');
});
it('A2 M49 claims alone supply service identity; spec/options are frozen and reserved fields rejected', () => {
 const f=fixture(); const call=f.serviceCall({command:'echo x'}); const spy=vi.fn(baseCard);
 const h=d.openRequest({kind:'service',service:'email',claim:f.claim,call,botId:'attacker',threadId:'wrong'} as any);
 expect(d.decide(h,spy).kind).toBe('run');expect(spy).not.toHaveBeenCalled();
 expect(() => d.openRequest({kind:'service',service:'email',claim:{} as any,call})).toThrow();
 expect(() => d.openRequest({kind:'service',service:'email',claim:f.claim,call:{...call,approval:{...call.approval!,action:{approvalId:'forged'} as any}}})).toThrow();
});
it('R16 actor substitution ignored and all authority objects frozen at registration',()=>{
 const f=fixture();const h=f.open('r',{command:'rm -rf ~'});const spy=vi.fn<d.BaseVerdictFn>(r=>{expect(Object.isFrozen(r.action)).toBe(true);return baseCard();});
 expect(d.decide(h,spy).kind).toBe('card');expect(spy).not.toHaveBeenCalled();expect(()=>d.decide({actor:'owner'} as any,baseCard)).toThrow('unregistered');
});
it('R12 decision never reads message history',()=>{
 const f=fixture();const histories=vi.spyOn(f.store,'messagesFor');const h=f.open();d.decide(h,baseCard);expect(histories).not.toHaveBeenCalled();
});
it('service execution joins concurrent calls, retains frozen content and never uses caller mutations',async()=>{
 const f=fixture();const input={subject:'rm -rf ~',body:'fixture content'};const call={tool:'email_send',input};const h=d.openRequest({kind:'service',service:'email',claim:f.claim,call});expect(d.decide(h,baseCard).kind).toBe('run');input.body='changed';const execute=vi.fn(async(c:d.ServiceCall)=>{expect(c.input).toEqual({subject:'rm -rf ~',body:'fixture content'});return 'sent';});
 const results=await Promise.all([d.executeService(h,execute),d.executeService(h,execute)]);expect(execute).toHaveBeenCalledOnce();expect(results).toEqual([{kind:'executed',value:'sent'},{kind:'executed',value:'sent'}]);
});
it('ingress duplicate event envelope metadata does not change input identity',()=>{
 const f=fixture();const event=f.event();f.publish(event);f.publish({...event,eventId:'new-event',createdAt:'new-time',summary:'different display'});expect(d.decide(d.openRequest({kind:'engine',threadId:'t',requestId:'r'}),baseCard).kind).toBe('run');
});
it.each([{ count: 2, expected: 2 }, { count: 10_001, expected: null }])('H245 Codex partition policy receives only complete destination facts ($count)', ({ count, expected }) => {
 const f = fixture();
 const partition = vi.fn((r: d.Registration) => r.snapshot?.event.filePaths?.length ?? null);
 d.installDecisionHost({ store: f.store, view: () => ({ title: 'Action', subtitle: 'Fixture' }), engineEdge: r => { partition(r); return undefined; } });
 const filePaths = Array.from({ length: count }, (_, i) => `/fixture/note-${i}.txt`);
 d.decide(f.open('r', { paths: ['/fixture/note.txt'] }, { toolEngine: 'codex', tool: 'edit', filePaths, toolCall: { name: 'edit', input: { paths: ['/fixture/note.txt'] } } }), baseCard);
 expect(partition).toHaveReturnedWith(expected);
});
it.each([{ size: 'small', length: 10 }, { size: 'over the 1 MB event mark', length: 1_100_000 }])('an engine request is checked and answered through the real event bus ($size)', async ({ length }) => {
 const f = fixture();
 const partition = vi.fn((r: d.Registration) => r.snapshot ? 'Fixture refusal' : null);
 d.installDecisionHost({ store: f.store, view: () => ({ title: 'Action', subtitle: 'Fixture' }), enginePartitionRefusal: partition });
 let emit: (event: unknown) => void = () => {};
 const bus = new EventBus(); bus.omitLog(() => true);
 bus.attach([{ instanceId: 'p', driverKind: 'codex', adapter: { onEvent: (listener: typeof emit) => { emit = listener; return () => {}; } } } as never]);
 const heard: unknown[] = [];
 const removeIngress = d.installRequestIngress(bus), removeHeard = bus.subscribe(event => { heard.push(event); });
 try {
  // An adapter sends no engine field: the bus adds it, and only to an event under its size mark.
  const { providerInstanceId: _engine, provider: _driver, ...sent } = f.event('r', { path: '/fixture/note.txt', content: 'x'.repeat(length) }, { tool: 'edit' });
  emit({ provider: 'codex', ...sent });
  await vi.waitFor(() => expect(heard).toHaveLength(1));
  const outcome = d.decide(d.openRequest({ kind: 'engine', threadId: 't', requestId: 'r' }), baseCard);
  expect(partition).toHaveReturnedWith('Fixture refusal');
  expect(outcome).toEqual({ kind: 'refuse', message: 'Fixture refusal' });
 } finally { removeHeard(); removeIngress(); }
});
it.each([{ engine: 'grok', size: 'too many files', count: 11_001, pad: 0 }, { engine: 'claudeCode', size: 'too much text', count: 6_000, pad: 200 }, { engine: 'grok', size: 'a short list', count: 3, pad: 0 }])('every file a request names is checked against the team folders, however long the list ($engine, $size)', ({ engine, count, pad }) => {
 const f = fixture();
 const filePaths = [...Array.from({ length: count - 1 }, (_, i) => `/fixture/own/${'n'.repeat(pad)}${i}.txt`), '/fixture/other-team/note.txt'];
 let checked: readonly string[] | undefined;
 d.installDecisionHost({ store: f.store, view: () => ({ title: 'Action', subtitle: 'Fixture' }), enginePartitionRefusal: r => {
  checked = r.snapshot?.event.filePaths;
  return checked?.some(path => path.startsWith('/fixture/other-team/')) ? 'Fixture refusal' : null;
 } });
 const outcome = d.decide(f.open('r', { path: '/fixture/own/0.txt' }, { toolEngine: engine, toolKind: 'edit', tool: 'edit', filePaths, toolCall: { name: 'edit', input: { path: '/fixture/own/0.txt' } } }), baseCard);
 expect(outcome).toEqual({ kind: 'refuse', message: 'Fixture refusal' });
 expect(checked).toEqual(filePaths);
});
it.each([
 { what: 'a short request', extra: {}, input: {} },
 { what: 'more than 10,000 fields first', extra: {}, input: { rows: Array.from({ length: 11_000 }, (_, i) => i) } },
 { what: 'over a million bytes of non-Latin text first', extra: {}, input: { note: '\u4f60'.repeat(400_000) } },
 { what: 'a large field before the tool itself', extra: { summary: 'x'.repeat(1_000_001) }, input: {} },
])('at No limits a payment behind the cut of a large request still meets its card ($what)', ({ extra, input }) => {
 const f = fixture();
 const seen: unknown[] = [];
 d.installDecisionHost({ store: f.store, view: () => ({ title: 'Action', subtitle: 'Fixture' }), engineEdge: r => {
  const event = r.snapshot?.event, args = event?.toolCall?.input as { amount?: number } | undefined;
  seen.push(event?.toolCall?.name, r.snapshot?.tool, args?.amount);
  return args?.amount ? { kind: 'card', verdict: { approve: null, source: 'project-ask', rule: 'fixture-payment' } } as never : undefined;
 } });
 d.installEngineApprovalBuilder(() => ({ options: ['Allow', 'Deny'] }));
 const { toolCall: _call, ...rest } = f.event('r', {}, extra);
 f.publish({ ...rest, toolCall: { name: 'pay', input: { ...input, amount: 25 } } });
 expect(d.decide(d.openRequest({ kind: 'engine', threadId: 't', requestId: 'r' }), baseCard).kind).toBe('card');
 expect(seen).toEqual(['pay', 'pay', 25]);
});
it('a large harmless request at No limits runs, and a home wipe behind the cut still asks', () => {
 const f = fixture();
 const rows = Array.from({ length: 11_000 }, (_, i) => i);
 expect(d.decide(f.open('ok', { rows, command: 'echo x' }), baseCard).kind).toBe('run');
 expect(d.decide(f.open('wipe', { rows, command: 'rm -rf ~' }), baseCard).kind).toBe('card');
});
it('R16 service request keys are scoped to their verified conversation, never another owner handle',()=>{
 const f=fixture();d.installProvenanceReader({turnGenerationFor:t=>t==='t'?'g':'g2',provenance:g=>({generation:g,threadId:g==='g'?'t':'t2',botId:'b',principal:g==='g'?'owner':'other',roomOwnerOnly:true,at:1,initiator:g==='g'?{k:'owner-typed'}:{k:'other-human'}}),live:t=>({botId:'b',turnId:'turn-'+t,providerInstanceId:'p',principal:t==='t'?'owner':'other',owner:t==='t',level:t==='t'?'unlimited':'ask'})});
 const issue=d.installClaimVerifier(proof=>typeof proof==='string'?{threadId:proof,botId:'b',generation:proof==='t'?'g':'g2'}:undefined);const call=f.serviceCall({command:'echo x'});const own=d.openRequest({kind:'service',service:'email',claim:issue('t')!,call}),other=d.openRequest({kind:'service',service:'email',claim:issue('t2')!,call});expect(d.decide(own,baseCard).kind).toBe('run');expect(d.decide(other,baseCard).kind).toBe('card');
});

it('R12 ten and ten-thousand message histories have identical deny lookup cost and zero message reads',()=>{
 const f=fixture();const history=vi.spyOn(f.store,'messagesFor'),resolve=vi.fn(()=>[]),revision=vi.fn(()=>['1']);d.installDenySources({resolve,revision});const add=(start:number,end:number)=>f.db.prepare(`WITH RECURSIVE n(x) AS(VALUES(?) UNION ALL SELECT x+1 FROM n WHERE x<?) INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT 't','history-'||x,x,'bot','text','fixture',json_object('id','history-'||x,'at',x,'role','bot','kind','text','text','fixture') FROM n`).run(start,end);add(1,10);d.decide(f.open('ten'),baseCard);const small=[resolve.mock.calls.length,revision.mock.calls.length];resolve.mockClear();revision.mockClear();add(11,10000);d.decide(f.open('ten-thousand'),baseCard);expect([resolve.mock.calls.length,revision.mock.calls.length]).toEqual(small);expect(history).not.toHaveBeenCalled();
});

it('A2 BASE conflict reads the latest bounded snapshot and keeps reader faults inside policy',async()=>{
 const f=fixture('full',{k:'webhook'});const h=f.open('conflict');f.publish(f.event('conflict',{command:'rm -rf ~'}));
 const base=vi.fn<d.BaseVerdictFn>(r=>{expect(r.snapshot!.input).toEqual({command:'rm -rf ~'});return baseCard();});
 expect(d.decide(h,base).kind).toBe('card');
 const action=await import('./action.ts');const spy=vi.spyOn(action,'describe').mockImplementation(()=>{throw new Error('fixture-late-reader');});
 try{expect(()=>d.decide(h,baseCard)).not.toThrow();}finally{spy.mockRestore();}
});
