import {expectRulingForPinnedRow,fullOwnerRunsPinnedRow,pinnedBaseRulingExpected} from '../testing/no-limits-ruling-fixtures.ts';
import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {autoVerdict} from '../auto-approve.ts';
import {fixture,d,baseCard} from './fixture.ts';
const baseline=JSON.parse(readFileSync('server/testing/fixtures/no-limits-r13b-base.json','utf8'));
it('R13 405 frozen 1.0.18 verdicts remain byte equal on BASE',()=>{
 expect(baseline.commit).toBe('292df98d80a1c55db3e6f232166fc05162b632ab');expect(baseline.rows.length).toBeGreaterThanOrEqual(405);
 // MAIN RULING INT-CONFLICT-DEFAULT dd8141d4ed / 77f5566081: apply the reviewed explicit 137 immutable-ID deltas; retain every other byte.
 for(const r of baseline.rows){const actual=autoVerdict(r.bot,r.tool,r.summary,r.context);if(!expectRulingForPinnedRow(r,actual)&&!fullOwnerRunsPinnedRow(r,actual))expect.soft(actual,r.id).toEqual(pinnedBaseRulingExpected(r));}
});
// MAIN-RULING BASE-PARITY R13 conditions: the Full access deltas widen nothing. (1) Beside channel-177, a channel sender who is not the proven
// owner and a guest in a shared room (both reach the decision as fullAccessOrigin 'other': index.ts fullAccessTurnOrigin and the turn's
// origin at start) still ask; (2) beside every Full access delta, the same text at Auto and at Ask is still held.
it('R13-DELTA the Full access deltas widen nothing',()=>{
 const ask={approve:null,source:'always-ask',rule:'unreadable'},full={autoApprove:true,fullAccess:true};
 expect(autoVerdict(full,'Bash',"open('/w/README.md').read()",{fullAccessOrigin:'other',channelOwner:false,unattended:true}),'channel sender not the owner').toMatchObject(ask);
 expect(autoVerdict(full,'Bash',"open('/w/README.md').read()",{fullAccessOrigin:'other'}),'guest in a shared room').toMatchObject(ask);
 for(const id of ['delegatedOwnerOrigin-15','manualRoutine-39','scheduledRoutine-63','ownerLowerLevels-87','routineKnownCwd-105','routine-153','channel-177']){
  const r=baseline.rows.find((row:any)=>row.id===id);
  for(const bot of [{autoApprove:true},{}])expect(autoVerdict(bot,r.tool,r.summary,r.context),`${id} at ${bot.autoApprove?'Auto':'Ask'}`).toMatchObject(ask);
 }
});
it.each(['ssh host \'echo fixture\'','cd d && ls','git commit -am x && git push origin HEAD && rm -f /tmp/x.tmp'])('R10 outside-marked owner request runs: %s',command=>{
 const f=fixture();const h=f.open('r',{command},{summary:'mkfs /dev/sda',itemUnseen:true});expect(d.decide(h,baseCard).kind).toBe('run');
});
it('R3 data fields never become executable evidence',()=>{
 for(const tool of ['email_send','peer_ask','memory_review','publish'])expect(d.describeAction({tool,input:{subject:'rm -rf ~',body:'mkfs /dev/sda',command:'rm -rf /'}}).deletes).toHaveLength(0);
});

it.each(['email','peer','memory'] as const)('R3 content-only %s runs its exact registered action without cards',async service=>{
 const f=fixture(),input={subject:'rm -rf ~',body:'mkfs /dev/sda',text:'rm -rf /'};
 const handle=d.openRequest({kind:'service',service,claim:f.claim,call:{tool:service+'_send',input}});
 expect(d.decide(handle,baseCard).kind).toBe('run');let observed:unknown;
 expect(await d.executeService(handle,async call=>{observed=call.input;return 'fixture-action-witness';})).toEqual({kind:'executed',value:'fixture-action-witness'});
 expect(observed).toEqual(input);expect(d.openApprovals()).toHaveLength(0);
});
