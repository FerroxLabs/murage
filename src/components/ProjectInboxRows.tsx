// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { t } from "@/lib/i18n";
import { useState } from "react";
import { requestKey, type ProjectInboxRow, type InboxLink } from "../../shared/inbox";
import { api, type Message, type OptionCardData } from "@/state/store";
import { InboxRequestAnswer, inlineAnswerKind, isOwnWriteCard } from "./InboxRequest";
import { OwnWriteCard } from "./LazyChatCards";
// A write that met a newer version (the row is gone, or the server answers 409 "changed") hands its line to the Inbox, which reloads
// the rows and shows the line only once that read has landed (SWEEP-1210 SE28).
const STALE=Symbol("stale");
const isStale=(cause:unknown)=>(cause as {[STALE]?:boolean})?.[STALE]===true||(cause as {status?:number;body?:{error?:unknown}})?.status===409&&(cause as {body?:{error?:unknown}}).body?.error==="changed";
const stale=()=>Object.assign(new Error(),{[STALE]:true});
const button="min-h-11 rounded-lg border border-hairline px-3 py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50";
/** Which card a row is about: "Card 3: Book the hall", the number alone when the title was forgotten. */
const cardName=(item:ProjectInboxRow["deadWaitCards"][number])=>item.number?<p className="break-words font-medium">{t("projects.common.cardLabel",{number:item.number})}{item.title?`: ${item.title}`:""}</p>:null;
/** The request Today's Review named: its project unfolds and focus goes to it, once, when it is drawn or named. */
const openRequest=(request:HTMLLIElement|null,opened?:()=>void)=>{const fold=request?.closest("details");if(!request||!fold)return;fold.open=true;request.focus();opened?.();};
export default function ProjectInboxRows({rows,openRequestKey,onOpened,onSettled,onStale,onOpen}:{rows:ProjectInboxRow[];/** the request to open its project on (Today's Review), by its chat and message (requestKey) */openRequestKey?:string;/** it stands open now: not asked for again */onOpened?:()=>void;onSettled:()=>void;onStale:(line:string)=>void;onOpen:(link:InboxLink)=>void}) {
  const [busy,setBusy]=useState<string|null>(null);const [error,setError]=useState<string|null>(null);const [confirm,setConfirm]=useState<string|null>(null);
  async function cardAction(groupId:string,cardId:string,action:"done"|"cancel") {
    if(busy)return;setBusy(cardId);setError(null);
    try {
      const board=await api(`/api/groups/${groupId}/board`) as {cards:Array<{id:string;revision:number}>};
      const card=board.cards.find(card=>card.id===cardId);if(!card)throw stale();
      await api(`/api/groups/${groupId}/board/cards/${cardId}`,{method:"PATCH",body:JSON.stringify({expectedRevision:card.revision,action,...(action==="done"?{confirm:true}:{})})});setConfirm(null);onSettled();
    }catch(cause){if(isStale(cause)){setConfirm(null);onStale(t("projects.inbox.stepChanged"));}else setError(cause instanceof Error?cause.message:t("projects.inbox.stepFailed"));}finally{setBusy(null);}
  }
  async function goalAction(row:ProjectInboxRow,goalId:string,action:string) {
    if(busy)return;setBusy(goalId);setError(null);
    try{const read=await api(`/api/groups/${row.groupId}/project`) as {goal:{id:string;revision:number}};
      if(read.goal?.id!==goalId)throw stale();
      await api(`/api/groups/${row.groupId}/project/goals/${goalId}`,{method:"PATCH",body:JSON.stringify({expectedRevision:read.goal.revision,action,note:"Please revise this."})});onSettled();
    }catch(cause){if(isStale(cause)){onStale(t("projects.common.goalChanged"));}else setError(cause instanceof Error?cause.message:t("projects.inbox.answerFailed"));}finally{setBusy(null);}
  }
  return <section aria-label={t("projects.inbox.aria")} className="space-y-3">
    {error&&<p role="alert">{error}</p>}
    {rows.map(row=><details key={row.groupId} className="rounded-lg border border-hairline p-3"><summary className="min-h-11 cursor-pointer font-medium">{row.sentence}</summary>
      <ul className="space-y-3">{row.approvals.map(item=><li key={item.requestId} data-project-request={item.messageId} tabIndex={-1} ref={requestKey(item)===openRequestKey?(request:HTMLLIElement|null)=>openRequest(request,onOpened):undefined}><p>{item.summary}</p>{/* q1026-carried-b H58: a bot's own-settings change is its writer card here too */isOwnWriteCard(item.card as OptionCardData)?<OwnWriteCard threadId={item.threadId} message={{id:item.messageId,card:item.card} as Message} onSettled={onSettled}/>:inlineAnswerKind(item.card as OptionCardData)?<InboxRequestAnswer threadId={item.threadId} card={item.card as OptionCardData} details onSettled={onSettled}/>:<button className={button} onClick={()=>onOpen({threadId:item.threadId,messageId:item.messageId})}>{t("projects.inbox.open")}</button>}</li>)}
      {row.goals.map(goal=><li key={goal.goalId}><p>{goal.state==="awaiting_plan_ok"?t("projects.inbox.planOk"):t("projects.inbox.resultOk")}</p><button className={button} disabled={!!busy} onClick={()=>void goalAction(row,goal.goalId,goal.state==="awaiting_plan_ok"?"approve_plan":"sign_off")}>{t("projects.inbox.approve")}</button>{" "}<button className={button} disabled={!!busy} onClick={()=>void goalAction(row,goal.goalId,goal.state==="awaiting_plan_ok"?"change_plan":"send_back")}>{t("projects.common.sendBack")}</button></li>)}
      {row.deadWaitCards.map(item=><li key={item.cardId}>{cardName(item)}<p>{item.waitingKind==="restart"?t("projects.inbox.restartStep"):t("projects.inbox.needsAnswer")}</p><button className={button} disabled={!!busy} onClick={()=>setConfirm(item.cardId)}>{t("projects.inbox.skip")}</button>{" "}<button className={button} disabled={!!busy} onClick={()=>void cardAction(row.groupId,item.cardId,"cancel")}>{t("projects.inbox.cancelStep")}</button>
        {confirm===item.cardId&&<div role="group" aria-label={t("projects.inbox.confirmSkip")}>{cardName(item)}<p>{t("projects.inbox.markDone")}</p><button className={button} disabled={!!busy} onClick={()=>void cardAction(row.groupId,item.cardId,"done")}>{t("projects.common.doneWithoutReview")}</button>{" "}<button className={button} onClick={()=>setConfirm(null)}>{t("projects.inbox.keepStep")}</button></div>}
      </li>)}</ul>
    </details>)}
  </section>;
}
