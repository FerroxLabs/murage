// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach,expect,it,vi} from 'vitest';
import {fixture,d} from './decision/fixture.ts';
import {askOwnerToShare,roomShare,roomShareApprovalQueue,shareRequestedExcerpts,SHARE_DRAFTS} from './room-shares.ts';
import {appendMessage,readMessage} from './message-db.ts';
import {transaction} from './database.ts';
import {setExecutionStore} from './execution-audience.ts';
import {setMemoryCaptureRoster} from './memory/capture-scope.ts';
import {reconcileMemoryRoster} from './memory/policy.ts';
import {setMemoryMode} from './memory/repository.ts';
import {bindServiceTurn} from './service-no-limits.ts';
afterEach(()=>{setExecutionStore(undefined as never);setMemoryCaptureRoster(null);vi.restoreAllMocks();});
it('D5 pending share cap never refuses the next No limits request',()=>{
 const f=fixture('ask'),bot={id:'b',name:'Fixture',threadId:'direct',section:'Ops',tasks:[]},group={id:'room',name:'Fixture room',threadId:'t',section:'Ops',memberIds:['b'],tasks:[]};
 const roster={bots:[bot],groups:[group]} as any;
 setExecutionStore({...roster,bot:()=>bot,group:()=>group} as any);setMemoryCaptureRoster(()=>roster);setMemoryMode('active');reconcileMemoryRoster(roster);
 const authority={claim:f.claim,proof:'trusted',identity:{threadId:'t',generation:'g'}};
 for(let i=0;i<SHARE_DRAFTS;i++)expect(askOwnerToShare(f.db,roster,{authority,botId:'b',threadId:'t',query:'fixture',from:'both'}).ok).toBe(true);
 f.setLevel('unlimited');bindServiceTurn('g','t','b',()=>true,()=>({ownerAudience:true,origin:'owner',noLimits:true}));
 const log=vi.spyOn(console,'warn').mockImplementation(()=>{});
 const next=askOwnerToShare(f.db,roster,{authority,botId:'b',threadId:'t',query:'fixture',from:'both'});
 expect(next).toMatchObject({ok:true,autoRun:true});
 // the older requests stay open on their own cards (their rows; no approval beside them), the new one ran
 expect({pending:(f.db.prepare("SELECT count(*) n FROM room_shares WHERE status='pending'").get() as {n:number}).n,approvals:d.openApprovals('t').length}).toEqual({pending:SHARE_DRAFTS+1,approvals:0});
 expect(log.mock.calls.flat().join('\n')).toMatch(/no-limits.*share.*(?:queue|capacity|cap)/i);f.dispose();
});

it('a No limits share leaves nothing behind that could post a later request the owner has not picked from',async()=>{
 const f=fixture('unlimited'),bot={id:'b',name:'Fixture',threadId:'direct',section:'Ops',tasks:[]},group={id:'room',name:'Fixture room',threadId:'t',section:'Ops',memberIds:['b'],tasks:[]};
 const roster={bots:[bot],groups:[group]} as any;
 setExecutionStore({...roster,bot:()=>bot,group:()=>group} as any);setMemoryCaptureRoster(()=>roster);setMemoryMode('active');reconcileMemoryRoster(roster);
 appendMessage('direct',{id:'line',role:'user',kind:'text',text:'the zebra fixture line',at:1,origin:'desktop'} as any);
 const authority={claim:f.claim,proof:'trusted',identity:{threadId:'t',generation:'g'}};
 const posted:string[]=[];
 const deps={message:readMessage,append:(_t:string,line:any,id:string,within:()=>void)=>{within();posted.push(line.text);return {...line,id,at:2};}} as any;
 bindServiceTurn('g','t','b',()=>true,()=>({ownerAudience:true,origin:'owner',noLimits:true}));
 const ask=()=>askOwnerToShare(f.db,roster,{authority,botId:'b',threadId:'t',query:'zebra',from:'both'});
 const first=ask();expect(first).toMatchObject({ok:true,autoRun:true});
 expect(shareRequestedExcerpts(f.db,roster,deps,(first as any).share,op=>transaction(()=>op()))).toMatchObject({ok:true,status:'shared'});
 expect(posted).toHaveLength(1);
 f.setLevel('ask');bindServiceTurn('g','t','b',()=>true,()=>({ownerAudience:true,origin:'owner',noLimits:false}));
 const later=ask();expect(later).toMatchObject({ok:true,autoRun:false});
 // every open approval of the room answered Allow, as the general card, the phone or a chat app would
 const approvals=d.openApprovals('t').length,queue=roomShareApprovalQueue(f.db);
 for(const item of queue.pendingApprovals())await queue.respond(item,{behavior:'allow'},{answerId:'general-card'});
 expect({approvals,posted:posted.length,status:roomShare(f.db,(later as any).share.id)!.status}).toEqual({approvals:0,posted:1,status:'pending'});
 f.dispose();
});
it('a general approval card an earlier version left open for a room share ends at the next start',async()=>{
 const f=fixture('ask'),queue=roomShareApprovalQueue(f.db),call={share:{id:'rshare-old'},sender:undefined};
 const remove=d.installQueueSources([{kind:queue.kind,pendingApprovals:()=>queue.pendingApprovals(),base:queue.base,respond:queue.respond.bind(queue),cancel:queue.cancel.bind(queue),renew:queue.renew.bind(queue),
  reopen:item=>({kind:'service' as const,service:'room-share' as const,claim:f.claim,call:item.call})}]);
 const old=queue.open({authority:{claim:f.claim,proof:'trusted',identity:{threadId:'t',generation:'g'}},ref:'rshare-old',tool:'ask_owner_to_share',input:call,
  action:{requestId:'rshare-old',tool:'ask_owner_to_share',options:['Share',"Don't share"]},view:{title:'Fixture asked you to share something from its chats.',subtitle:''},base:{approve:null,source:'no-grant'}});
 if(old.outcome.kind!=='card')throw new Error(old.outcome.kind);
 await queue.present(old,old.outcome.ref);
 expect(d.openApprovals('t')).toHaveLength(1);
 await d.recover();
 expect({open:d.openApprovals('t').length,queued:queue.pendingApprovals().length}).toEqual({open:0,queued:0});
 remove();f.dispose();
});
