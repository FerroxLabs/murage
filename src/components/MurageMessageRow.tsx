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
import { CircleAlert, Clock } from "lucide-react";
import { ProjectNotice } from "./ProjectNotice";
import { toolLabel } from "@/lib/pending-approval";
import type { ProjectBudget, ProjectRead } from "@/lib/project-client";
const BUTTON = "min-h-9 rounded-lg border border-hairline bg-card px-3 text-ink text-[13px] hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50";
export function MurageMessageRow({ message, group, members, disabledReason, project, onSettings, hasCrossing }: { project?: ProjectRead | null; onSettings?: (budget?: ProjectBudget) => void; hasCrossing?: boolean; message: Message; group: Group; members: Bot[]; disabledReason?: string | null }) {
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<string | null>(null);
  const [reassign, setReassign] = useState(false);
  const [assignee, setAssignee] = useState("");
  const requestId = message.murage?.retry?.requestId ?? message.requestId;
  const actions = !!message.murage?.retry || !!message.murage?.reassign;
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
  if (message.murage?.ask || message.murage?.state || message.murage?.crossing) {
    return <ProjectNotice message={message} groupId={group.id} project={project} onSettings={onSettings} hasCrossing={hasCrossing} />;
  }
  const tool = message.tool;
  const startFailure = tool?.ok === false ? murageStartFailureCopyKey(tool.name) : undefined;
  // LF01 (MAIN-RULING n4:24996 (1)): Murage's own recall lines (the owner's send refused at SR09's fence among them) read in the app's language
  const toolText = startFailure ? t(startFailure) : tool && (loopNoticeLabel(tool.name) ?? recallNoticeText(tool.name.replace(/^error:\s*/, "")) ?? localizedEngineClose(tool.name) ?? tool.name.replace(/^error:\s*/, ""));
  if (tool?.ok === false && !message.text && !message.murage && !actions && !startFailure && !tool.name.startsWith("error:") && toolText === tool.name && /^[\w.:-]+$/.test(tool.name)) {
    const bot = members.find(b => b.id === message.from?.botId)?.name ?? message.from?.name;
    const label = tool.name === "Bash" ? t("ux.l2b.door.wantsKind.command") : tool.name === "Read" ? t("projectNotice.read")
      : tool.name === "Write" ? t("projectNotice.write") : tool.name === "Edit" ? t("projectNotice.edit") : toolLabel(tool.name);
    return <div data-testid="murage-row" className="flex items-start gap-2 pl-1 text-[0.8125rem]/[1.1875rem] font-semibold text-ink [overflow-wrap:anywhere]">
      <CircleAlert className="mt-0.5 shrink-0 text-warning" size={16} aria-hidden />
      {t(bot ? "projectNotice.failed" : "projectNotice.step", { bot: bot ?? "", tool: label })}
    </div>;
  }
  const reminder = message.murage?.kind === "status" && toolText?.endsWith(": 1 thing needs your OK");
  const pending = reminder && message.replyToId && group.messages?.find(m => m.id === message.replyToId && m.card?.requestId && !m.card.answered && !m.card.dismissed && !m.card.expired && !m.card.orphaned);
  if (reminder && !pending) return null;
  const who = pending && (members.find(b => b.id === pending.from?.botId)?.name ?? pending.from?.name);
  const quiet = actions || missedRoutineId || reminder;
  return <div data-testid="murage-row" className={quiet ? "flex min-w-0 flex-wrap items-center gap-2 text-[0.8125rem] text-ink-secondary" : "min-w-0 rounded-lg border border-hairline/40 px-3 py-2 text-[13px] text-ink-secondary"}>
    {quiet ? <Clock size={16} aria-hidden /> : <span className="font-medium text-ink">Murage</span>}
    <p className="whitespace-pre-wrap break-words">{who ? t("projectNotice.waiting", { bot: who }) : message.text || toolText}</p>
    {pending && <button className={BUTTON} type="button" onClick={() => dispatch({ type: "focusMessage", threadId: group.threadId, messageId: pending.id })}>{t("projectNotice.show")}</button>}
    {actions && <div className="flex flex-wrap items-center gap-1">
      {message.murage?.retry && <button type="button" className={BUTTON} disabled={busy || !!disabledReason || !requestId} onClick={() => void retry()}>{t("projects.boardCard.retry")}</button>}
      {message.murage?.reassign && <button type="button" className={BUTTON} disabled={busy || !!disabledReason || !requestId} onClick={() => setReassign(!reassign)}>{t("projects.common.reassign")}</button>}
      {reassign && <form className="flex flex-wrap gap-1" onSubmit={(event) => { event.preventDefault(); void retry(); }}>
        <label>Assign to <select autoFocus value={assignee} onChange={(event) => setAssignee(event.target.value)} className="min-h-11 rounded-lg border border-hairline bg-app px-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"><option value="">Choose a member</option>{members.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}</select></label>
        <button type="submit" className={BUTTON} disabled={!assignee || busy}>Reassign request</button>
      </form>}
    </div>}
    {missedRoutineId && <div className="flex flex-wrap items-center gap-1">
      <button type="button" className={BUTTON} onClick={() => dispatch({ type: "runRoutine", routineId: missedRoutineId })}>{t("projectNotice.run")}</button>
    </div>}
    {actions && disabledReason && <p>{disabledReason}</p>}
    {reason && <p role="status">{reason}</p>}
  </div>;
}
