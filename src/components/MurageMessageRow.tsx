// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { useState } from "react";
import { useStore, type Bot, type Group, type Message } from "@/state/store";
import { projectClient, refreshProject } from "@/lib/use-project";
import { projectEvents } from "@/lib/project-events";
import { loopNoticeLabel } from "@/lib/loop-notice";
import { recallNoticeText } from "@/lib/recall-copy";
import { t } from "@/lib/i18n";
import { localizedEngineClose } from "@/lib/plain-error";
import { murageStartFailureCopyKey } from "../../shared/murage-start-failure";
const BUTTON = "min-h-11 rounded-lg px-3 text-[13px] hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50";
export function MurageMessageRow({ message, group, members, disabledReason }: { message: Message; group: Group; members: Bot[]; disabledReason?: string | null }) {
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<string | null>(null);
  const [reassign, setReassign] = useState(false);
  const [assignee, setAssignee] = useState("");
  const requestId = message.murage?.retry?.requestId ?? message.requestId;
  const actions = !!message.murage?.retry || !!message.murage?.reassign;
  // G03 A4: the 1.0.26 update line names the project's limit; the owner keeps it or removes it (server/project-updates.ts chooseProjectLimit)
  const limit = message.murage?.kind === "budget" ? message.murage.state : undefined;
  const [limitChoice, setLimitChoice] = useState<"kept" | "removed" | null>(null);
  const limitAnswer = limitChoice ?? (limit === "open" ? null : limit);
  // design r4 5 rule 5: the update line's work sentence offers [Keep asking] [OK] (switched) or [Turn on] [Keep asking] (it lists other
  // folders) until the owner answers (server/project-updates.ts chooseProjectAsk)
  const askOffer = message.murage?.ask;
  const [askChoice, setAskChoice] = useState<"keep-asking" | "ok" | "turn-on" | null>(null);
  const askAnswer = askChoice ?? message.murage?.answered ?? null;
  // P04 step 0 item 3 (design r4 6.7 ii): "<Routine> was due during the update and did not run. [Run now]"; Run now is the routine's own
  // manual trigger, the same action as Run again (store runRoutine -> POST /api/routines/:id/run)
  const missedRoutineId = message.murage?.kind === "status" ? message.murage.routineId : undefined;
  const { dispatch } = useStore();
  async function retry() {
    if (!requestId || busy || disabledReason) return;
    setBusy(true); setReason(null);
    const result = await projectClient.retry(group.id, requestId, reassign ? assignee : undefined);
    if (!result.ok) setReason(result.reason);
    else { setReassign(false); setReason("New attempt queued"); }
    setBusy(false);
    if (group.channelProject) void refreshProject(group.id);
    projectEvents.frame({ kind: "room.requests", groupId: group.id, threadId: group.threadId });
  }
  async function chooseLimit(choice: "keep" | "remove") {
    if (busy) return;
    setBusy(true); setReason(null);
    const result = await projectClient.limit(group.id, choice);
    if (!result.ok) setReason(result.reason);
    else setLimitChoice(result.data.choice);
    setBusy(false);
    void refreshProject(group.id);
  }
  async function chooseAsk(choice: "keep-asking" | "ok" | "turn-on") {
    if (busy) return;
    setBusy(true); setReason(null);
    const result = await projectClient.ask(group.id, choice);
    if (!result.ok) setReason(result.reason);
    else setAskChoice(result.data.choice);
    setBusy(false);
    void refreshProject(group.id);
  }
  const tool = message.tool;
  const startFailure = tool?.ok === false ? murageStartFailureCopyKey(tool.name) : undefined;
  // LF01 (MAIN-RULING n4:24996 (1)): Murage's own recall lines (the owner's send refused at SR09's fence among them) read in the app's language
  const toolText = startFailure ? t(startFailure) : tool && (loopNoticeLabel(tool.name) ?? recallNoticeText(tool.name.replace(/^error:\s*/, "")) ?? localizedEngineClose(tool.name) ?? tool.name.replace(/^error:\s*/, ""));
  return <div data-testid="murage-row" className="min-w-0 rounded-lg border border-hairline/40 px-3 py-2 text-[13px] text-ink-secondary">
    <span className="font-medium text-ink">Murage</span>
    <p className="whitespace-pre-wrap break-words">{message.text || toolText}</p>
    {actions && <div className="flex flex-wrap items-center gap-1">
      {message.murage?.retry && <button type="button" className={BUTTON} disabled={busy || !!disabledReason || !requestId} onClick={() => void retry()}>Retry</button>}
      {message.murage?.reassign && <button type="button" className={BUTTON} disabled={busy || !!disabledReason || !requestId} onClick={() => setReassign(!reassign)}>Reassign</button>}
      {reassign && <form className="flex flex-wrap gap-1" onSubmit={(event) => { event.preventDefault(); void retry(); }}>
        <label>Assign to <select autoFocus value={assignee} onChange={(event) => setAssignee(event.target.value)} className="min-h-11 rounded-lg border border-hairline bg-app px-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"><option value="">Choose a member</option>{members.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}</select></label>
        <button type="submit" className={BUTTON} disabled={!assignee || busy}>Reassign request</button>
      </form>}
    </div>}
    {limit && !limitAnswer && <div className="flex flex-wrap items-center gap-1">
      <button type="button" className={BUTTON} disabled={busy} onClick={() => void chooseLimit("keep")}>Keep</button>
      <button type="button" className={BUTTON} disabled={busy} onClick={() => void chooseLimit("remove")}>Remove limit</button>
    </div>}
    {askOffer && !askAnswer && <div className="flex flex-wrap items-center gap-1">
      {askOffer === "turn-on" && <button type="button" className={BUTTON} disabled={busy} onClick={() => void chooseAsk("turn-on")}>Turn on</button>}
      <button type="button" className={BUTTON} disabled={busy} onClick={() => void chooseAsk("keep-asking")}>Keep asking</button>
      {askOffer === "switched" && <button type="button" className={BUTTON} disabled={busy} onClick={() => void chooseAsk("ok")}>OK</button>}
    </div>}
    {limitAnswer === "removed" && <p role="status">Limit removed</p>}
    {missedRoutineId && <div className="flex flex-wrap items-center gap-1">
      <button type="button" className={BUTTON} onClick={() => dispatch({ type: "runRoutine", routineId: missedRoutineId })}>Run now</button>
    </div>}
    {actions && disabledReason && <p>{disabledReason}</p>}
    {reason && <p role="status">{reason}</p>}
  </div>;
}
