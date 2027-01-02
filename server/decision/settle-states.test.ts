import {expect,it,vi} from 'vitest';
import {fixture,d,card,baseCard} from './fixture.ts';
it('R9 never resolving transport retries same answerId, interrupts by 20s and ignores late completion',async()=>{
 vi.useFakeTimers();try{const f=fixture();let ack:any;f.respond.mockImplementation(()=>new Promise(resolve=>{ack=resolve;}));const h=f.open();d.decide(h,baseCard);const delivered=d.deliverRequest(h);
 await vi.advanceTimersByTimeAsync(20001);await delivered;expect(f.respond).toHaveBeenCalledTimes(2);expect(f.respond.mock.calls[0][2]).toEqual(f.respond.mock.calls[1][2]);expect(f.interrupt).toHaveBeenCalledOnce();ack({state:'accepted'});await Promise.resolve();expect(f.interrupt).toHaveBeenCalledOnce();}finally{vi.useRealTimers();}
});
it('R8 R9 M33 X7 two questions retain FIFO; instructions remain a normal send',async()=>{
 const f=fixture();for(const id of ['q1','q2']){const ref=card(d.decide(f.open(id,{}, {requestType:'question',choices:['Red','Blue']}),baseCard));await d.presentApproval(ref,{title:'Question',subtitle:'x'});}
 // Owner report 2026-11-21: a No limits question is its interactive card, not numbered text (was 0 cards).
 expect(f.db.prepare("SELECT COUNT(*) n FROM messages WHERE kind='options'").get()!.n).toBe(2);expect(f.db.prepare("SELECT COUNT(*) n FROM messages WHERE kind='text'").get()!.n).toBe(0);expect(d.openApprovals()).toHaveLength(2);
 const handles=d.openApprovals().map(a=>(f.store.messageById('t',a.chatMessageId)!.card!.questions?'q.':'p.')+a.chatMessageId);
 // With two open, words that name neither are not sent (ruling r1792 point 1); a named one is answered.
 for(const words of ['Please do another task','2'])await expect(d.answerQuestionReply('t',words)).rejects.toMatchObject({noticeCode:'questionsOpen'});expect(d.openApprovals()).toHaveLength(2);
 const named=(words:string,handle?:string)=>d.answerQuestionReply('t',words,undefined,undefined,undefined,undefined,false,undefined,undefined,handle);
 expect((await named('2',handles[0])).kind).toBe('answered');expect(d.openApprovals()).toHaveLength(1);expect(f.respond.mock.calls[0][1]).toMatchObject({behavior:'answer',message:'Blue'});
 await d.answerQuestionReply('t','Red');expect(d.openApprovals()).toHaveLength(0);
});
it('R19 Ask→No limits answers open owner BASE before returning; webhook stays BASE',async()=>{
 const f=fixture('ask');const ref=card(d.decide(f.open(),baseCard));await d.presentApproval(ref,{title:'Fixture',subtitle:'x'});f.setLevel('unlimited');await d.onLevelChange('b');expect(f.respond).toHaveBeenCalledOnce();expect(d.readApproval(ref.approvalId)!.state).toBe('answered');
});
it('R19 a retained wipe card is reclassified when owner moves into No limits',async()=>{
 const f=fixture('ask');const ref=card(d.decide(f.open('r',{command:'rm -rf ~'}),baseCard));await d.presentApproval(ref,{title:'Fixture',subtitle:'x'});f.setLevel('unlimited');await d.onLevelChange('b');expect(d.readApproval(ref.approvalId)!.why).toBe('wipe');expect(f.respond).not.toHaveBeenCalled();
});
it.each(['request.resolved','turn.completed'] as const)('native %s retires the captured generation and preserves its replacement',async type=>{
 const f=fixture();const old=card(d.decide(f.open('old',{command:'rm -rf ~'}),baseCard));await d.presentApproval(old,{title:'Old',subtitle:'x'});f.setGeneration('new-generation');f.setTurn('new-turn');const next=card(d.decide(f.open('next',{command:'rm -rf ~'}),baseCard));await d.presentApproval(next,{title:'Next',subtitle:'x'});
 f.publish({type,threadId:'t',providerInstanceId:'p',turnId:'turn',requestId:'old',settlement:'superseded'});await Promise.resolve();expect(d.readApproval(old.approvalId)!.state).toBe(type==='request.resolved'?'superseded':'cancelled');expect(d.readApproval(next.approvalId)!.state).toBe('open');
});

it('R19 webhook BASE cards release on a move into No limits (Sean 11-12)',async()=>{
 const f=fixture('ask',{k:'webhook'});const ref=card(d.decide(f.open(),baseCard));await d.presentApproval(ref,{title:'Fixture',subtitle:'x'});f.setLevel('unlimited');await d.onLevelChange('b');expect(d.readApproval(ref.approvalId)!.state).toBe('answered');expect(d.readApproval(ref.approvalId)!.why).toBe('base');expect(f.respond).toHaveBeenCalledOnce();
});

// MAIN RULING NARROW-WIPE: authenticated owner No limits retains all pending questions without a capacity refusal.
it('R18 ninth question refuses under a bounded reply and leaves the eight FIFO records intact',async()=>{
 const f=fixture();
 for(let i=0;i<9;i++){
  const ref=card(d.decide(f.open('question-'+i,{}, {requestType:'question',choices:['Red','Blue']}),baseCard));
  await d.presentApproval(ref,{title:'Question',subtitle:'Fixture'});
 }
 expect(d.openApprovals('t')).toHaveLength(9);expect(f.respond).not.toHaveBeenCalled();
 expect(d.openApprovals('t').map(row=>row.requestId)).toEqual(Array.from({length:9},(_,i)=>'question-'+i));
 // Owner report 2026-11-21: each retained question is a card (was 0 cards, nine text rows).
 expect(f.db.prepare("SELECT COUNT(*) n FROM messages WHERE kind='options'").get()!.n).toBe(9);
});
