// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Ask sends a proposal request through the chat outbox. The paired phone keeps its draft-only handoff.
// "Pick a time" opens the full editor with the words as the instructions and
// the When read from the sentence (schedule-words.ts): "every Monday at 9"
// opens a weekly routine, Mondays at 09:00, for the owner to save. A sentence
// with no When the parser can read opens at the default moment, as before.

import "@/lib/face-g1b-words";
import { imeComposing } from "@/lib/composer-enter";
import { useCalendarLayer, type CalendarLayerProps } from "@/components/CalendarLayer";
import { LayerSurface } from "@/components/LayerSurface";
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { BotAvatar } from "@/components/Avatar";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "@/components/ui/BoxShell";
import { useDirtyBaseline } from "@/hooks/use-dirty-baseline";
import { botRole } from "@/lib/bot-role";
import { cn } from "@/lib/cn";
import { composeIo, type ComposeIo } from "@/lib/compose-link";
import { localeCode } from "@/lib/i18n";
import { t } from "@/lib/face-last2-words";
import { levelName } from "@/lib/fold-words";
import { Button, IconButton } from "../ui/Button";
import { Select, TextArea } from "../ui/Field";
import { PERMISSION_MODES } from "../PermissionModes";
import type { RoutineLevelChoice } from "../RoutineApprovals";
import { ownerBotPermissions, permissionModeOf } from "@/lib/permission-mode";
import { defaultOnceMoment } from "@/lib/routine-calendar";
import { routineInstructionsLimit } from "@/lib/routine-instructions-limit";
import { pickerKey, unavailableSelectionLabel } from "@/lib/provider-model-picker";
import type { RoutineRunOn, RoutineSchedule } from "@/lib/routines";
import { nextOccurrence, parseScheduleWords, scheduleFromWhen } from "@/lib/schedule-words";
import { findTask } from "@/lib/task-window";
import { api, useStore, type Bot, type ModelSelection } from "@/state/store";

/** Longest routine name the sheet makes from the task (the server takes 255). */
export const SENTENCE_NAME_MAX = 60;

const addBotFirst: Record<string, string> = {
  de: "Füge zuerst einen Bot hinzu und gib ihm dann eine Routine.",
  es: "Primero añade un bot y luego asígnale una rutina.",
  fr: "Ajoute d’abord un bot, puis donne-lui une routine.",
  hi: "पहले एक बॉट जोड़ें, फिर उसे एक रूटीन दें।",
  ja: "まずボットを追加してから、ルーティンを任せましょう。",
  "pt-BR": "Adicione um bot primeiro e depois atribua uma rotina a ele.",
  zh: "请先添加一个机器人，再给它安排例行任务。",
};

/** Who gets a sentence routine: the chat the owner came from, else the Chief, else the first visible bot. */
export function sentenceRoutineBot(bots: readonly Bot[], preferredId?: string | null): Bot | undefined {
  const visible = bots.filter((bot) => !bot.hidden);
  return (preferredId ? visible.find((bot) => bot.id === preferredId) : undefined)
    ?? visible.find((bot) => botRole(bot) === "chief")
    ?? visible[0];
}

/** A routine name from the task: its first line, cut at a word near 60 characters. */
export function sentenceRoutineName(task: string): string {
  const line = task.split("\n")[0]!.trim();
  if (line.length <= SENTENCE_NAME_MAX) return line;
  const cut = line.slice(0, SENTENCE_NAME_MAX);
  const space = cut.lastIndexOf(" ");
  return (space > 20 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "");
}

/** The sentence goes into that bot's main chat draft: an empty draft takes it, typed words stay with it after a blank line. Never sends. */
export function routeSentenceToChat(bot: Pick<Bot, "id" | "threadId">, sentence: string, io: ComposeIo = composeIo): void {
  const text = sentence.trim();
  if (!text) return;
  const draftId = `bot:${bot.id}:${bot.threadId}`;
  const existing = io.readDraft(draftId);
  if (!existing.trim()) io.setDraft(draftId, text);
  else if (!existing.includes(text)) io.setDraft(draftId, `${existing.replace(/\s+$/, "")}\n\n${text}`);
  io.focus(bot.id);
}

export interface SentenceChange {
  botId: string;
  permissionMode: RoutineLevelChoice;
  name: string;
  prompt: string;
  /** null: the sentence had no When the parser could read. */
  schedule: RoutineSchedule | null;
  at: number;
}

// The sheet holds a text field, so the backdrop is the visual viewport
// (--vvh, styles.css overlay convention), never `inset-0`: on a phone the
// software keyboard would otherwise cover the bottom-aligned sheet. Exported
// for phone-cards.human.spec.ts, which measures them with a keyboard up.
export const NEW_ROUTINE_BACKDROP = "overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-end justify-center bg-black/50 p-0 md:items-center md:p-3";
export const NEW_ROUTINE_BOX = "max-h-[min(85dvh,calc(var(--vvh,100dvh)-0.5rem))] w-full max-w-[560px] rounded-t-2xl md:max-h-[calc(var(--vvh,100dvh)-1.5rem)] md:rounded-2xl lk-dialog";

/** Routines follow the saved profile even when the owner has pinned the open chat. */
export function RoutineModel({ botId, runOn, setup, afterReset }: { botId?: string; runOn?: RoutineRunOn; setup?: ModelSelection | null; afterReset?: ModelSelection }) {
  const { state } = useStore();
  const bot = state.bots.find(candidate => candidate.id === botId);
  if (!bot?.modelSelection) return null;
  const label = ({ instanceId, model, connectionId }: ModelSelection) => {
    const engine = state.instances.find(item => item.instanceId === instanceId);
    const id = model || engine?.models?.default || "";
    const name = engine?.models?.options.find(option => option.id === id)?.label || unavailableSelectionLabel(id);
    const connection = connectionId && state.config?.modelConnections?.find(row => row.id === connectionId);
    return [name, engine?.displayName, connection && (connection.label || connection.preset)].filter(Boolean).join(" · ");
  };
  const cloud = runOn === "cloud" ? state.instances.find(item => item.driverKind === "boxAgent") : undefined;
  const backup = runOn !== "cloud" && bot.limitBackup?.routines ? bot.limitBackup.selection : undefined;
  const same = setup && !afterReset && pickerKey(setup) === pickerKey(bot.modelSelection);
  return <span className="mt-1 block break-words text-[12px] text-ink-secondary">
    {setup && <span className="block">{t(same ? "ux.face-g1b.setupAndRuns" : "ux.face-g1b.setupChat")} · {afterReset
      ? t("ux.face-g1b.setupBackup", { current: label(setup), next: label(afterReset) }) : label(setup)}</span>}
    {!same && <span className="block">{t(setup === undefined ? "settings.bot.model.title" : "ux.face-g1b.routineRuns")} · {runOn !== "cloud" ? label(bot.modelSelection)
      : cloud ? label({ instanceId: cloud.instanceId, model: cloud.models.default }) : "Box"}</span>}
    {backup && <span className="block">{t("slik.backupTitle")} · {label(backup)}</span>}
  </span>;
}

export function RoutineBotSelect({ bots, value, onChange, locked, label = t("ux.face-g1b.who") }: {
  bots: Bot[]; value?: string; onChange: (id: string) => void; locked?: boolean; label?: string;
}) {
  const bot = bots.find(candidate => candidate.id === value);
  return <div className="relative min-w-0">
    <Select label={label} value={value ?? ""} disabled={locked} onChange={e => onChange(e.target.value)}
      className={bot ? "[&>select]:pl-10" : ""}>
      {!bot && <option value="">{t("ux.face-g1b.chooseBot")}</option>}
      {bots.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
    </Select>
    {bot && <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"><BotAvatar bot={bot} state="idle" size={20} animated={false} /></span>}
  </div>;
}

export function NewRoutineSheet({ lifecycle, examples,
  preferredBotId,
  chatOnly = false,
  onClose,
  onChange,
  onAskInChat,
}: {
  preferredBotId?: string | null;
  examples?: boolean;
  /** A phone (UX L7): schedules are set on the computer, so the words go to the bot's chat only. */
  chatOnly?: boolean;
  onClose: () => void;
  /** "Pick a time": the full editor, with the words as the instructions. */
  onChange: (seed: SentenceChange) => void;
  /** Opens that bot's chat (the sentence is already in its draft). */
  onAskInChat: (botId: string) => void;
} & CalendarLayerProps) {
  const { state, dispatch } = useStore();
  const [sentence, setSentence] = useState("");
  const dialogRef = useRef<HTMLDivElement>(null);
  // A roster refresh must never redirect words written for another bot.
  const [picked, setPicked] = useState(() => sentenceRoutineBot(state.bots, preferredBotId ?? state.selectedId)?.id);
  const [permissionMode, setPermissionMode] = useState<RoutineLevelChoice>("inherit");
  const dirty = useDirtyBaseline({ sentence, picked, permissionMode });
  const layer = useCalendarLayer(dialogRef, "new-routine-sheet", () => dirty.closeWithAsk(onClose), lifecycle, "textarea");
  const visible = state.bots.filter(b => !b.hidden);
  const bot = visible.find(b => b.id === picked);
  // Only the turn resolver knows whether a saved pin will be restored or replaced.
  const previewUrl = bot && !chatOnly ? `/api/bots/${bot.id}?routineSetup=${encodeURIComponent(bot.threadId)}` : undefined;
  const [attempt, retry] = useState(0);
  const choice = JSON.stringify([previewUrl, bot?.modelSelection, findTask(bot, bot?.threadId)?.modelSelection, attempt]);
  const [preview, setPreview] = useState<{ choice: string; model?: ModelSelection; afterReset?: ModelSelection }>();
  useEffect(() => {
    setPreview(undefined);
    if (!previewUrl) return;
    let active = true;
    api(previewUrl).then(result => {
      if (active) setPreview({ choice, model: result.setupModel, afterReset: result.afterReset });
    }).catch(() => { if (active) setPreview({ choice }); });
    return () => { active = false; };
  }, [choice, previewUrl]);
  const current = preview?.choice === choice ? preview : undefined;
  const canAsk = chatOnly || Boolean(bot?.modelSelection && current?.model);
  const noBot = addBotFirst[localeCode()] ?? t("ux.face-last2.addBot");
  if (picked && !bot) setPicked(undefined);
  const level = bot ? levelName(permissionModeOf(ownerBotPermissions(bot, state.bots, state.config?.newBots?.permissionLevel))) : "";
  const task = sentence.trim();
  const limit = routineInstructionsLimit(task);
  const hasWords = task.length > 0;

  const pickTime = () => {
    if (!bot || !hasWords) return;
    const now = Date.now();
    const { when, task: rest } = parseScheduleWords(task, now);
    const schedule = when ? scheduleFromWhen(when) : null;
    const words = when && rest.trim() ? rest.trim() : task;
    onChange({ botId: bot.id, permissionMode, name: sentenceRoutineName(words), prompt: words, schedule, at: (schedule && nextOccurrence(schedule, now)) ?? defaultOnceMoment(now) });
  };

  const askInChat = () => {
    if (!bot || !canAsk || !hasWords || limit?.over) return;
    if (chatOnly) routeSentenceToChat(bot, sentence);
    else {
      const requested = permissionMode === "inherit" ? t("ux.face-g1b.same", { bot: bot.name, level }) : levelName(permissionMode);
      const request = t("ux.face-g1b.request", { bot: bot.name, level: requested });
      dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, text: `${request}\n\n${task}`, noSteer: true });
    }
    onAskInChat(bot.id);
  };

  return <LayerSurface handle={layer}><div className={NEW_ROUTINE_BACKDROP} data-phone-bottom-sheet onMouseDown={(event) => event.target === event.currentTarget && dirty.closeWithAsk(onClose)}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("ux.l5b.new.title")} data-new-routine-sheet className={cn(BOX_FRAME, NEW_ROUTINE_BOX)}>
        <BoxHead className="lk-dialog-head">
          <h2 className="lk-dialog-title">{t("ux.l5b.new.title")}</h2>
          <IconButton icon={X} name={t("ux.l5b.close")} onClick={() => dirty.closeWithAsk(onClose)} />
        </BoxHead>
        <BoxBody className="lk-dialog-body">
          {!visible.length && !sentence ? <p>{noBot}</p> : <div className="grid gap-4">
            <div>
              <p className="mb-1.5 text-[13px] font-medium">{t("ux.face-g1b.prompt")}</p>
              <TextArea label={t("ux.face-g1b.prompt")} value={sentence} onChange={event => setSentence(event.target.value)}
                onKeyDown={event => { if (event.key === "Enter" && !event.repeat && !imeComposing(event.nativeEvent) && !event.shiftKey && hasWords) { event.preventDefault(); askInChat(); } }}
                placeholder={t("ux.l5b.new.placeholder")} rows={3} className="min-h-[84px]" />
              <p role="status" className="mt-1.5 text-[12.5px] text-ink-secondary">{bot
                ? t(chatOnly ? "ux.face-g1b.draftHelp" : "ux.face-g1b.help", { bot: bot.name })
                : visible.length ? t("ux.face-g1b.chooseBot") : noBot}</p>
            </div>
            {examples && <div className="grid justify-items-start gap-1">
              {[t("ux.l5b.new.placeholder"), t("ux.face-g1b.example")].map(example =>
                <Button key={example} disabled={hasWords} onClick={() => setSentence(example)}>{example}</Button>)}
            </div>}
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <p className="mb-1.5 text-[13px] font-medium">{t("ux.face-g1b.who")}</p>
                <RoutineBotSelect bots={visible} value={bot?.id} locked={!visible.length} onChange={id => { setPicked(id); setPermissionMode("inherit"); }} />
                {bot && <div role="status">
                  {!canAsk && <span className="text-[12px]">{t("ux.face-g1b.setupChat")} · {current
                    ? <Button kind="quiet" onClick={() => retry(n => n + 1)}>{t("gatewayBusy.tryAgain")}</Button>
                    : t("common.checking")}</span>}
                  <RoutineModel botId={bot.id} setup={chatOnly ? undefined : current?.model ?? null} afterReset={current?.afterReset} />
                </div>}
              </div>
              {bot && <div>
                <p className="mb-1.5 text-[13px] font-medium">{t("ux.l5b.level.label")}</p>
                {chatOnly ? t("ux.l5b.level.follows", { bot: bot.name, level }) :
                  <Select label={t("ux.l5b.level.label")} value={permissionMode} onChange={e => setPermissionMode(e.target.value as RoutineLevelChoice)}>
                    <option value="inherit">{t("ux.face-g1b.same", { bot: bot.name, level })}</option>
                    {PERMISSION_MODES.map(entry => <option key={entry.mode} value={entry.mode}>{entry.label}</option>)}
                  </Select>}
              </div>}
            </div>
            {bot && permissionMode !== "inherit" && <p className="text-[12.5px] text-ink-secondary">{t("ux.face-g1b.manualLevel", { bot: bot.name })}</p>}
            {limit && <p className={cn("text-[12px]", limit.over ? "text-danger" : "text-ink-secondary")}>{limit.line}</p>}
          </div>}
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          {bot && !chatOnly && <Button kind="quiet" className="mr-auto" disabled={!hasWords} onClick={pickTime}>{t("ux.face-g1b.pick")}</Button>}
          <Button kind="quiet" onClick={() => dirty.closeWithAsk(onClose)}>{t("ux.face-g1b.cancel")}</Button>
          {bot && <Button kind="primary" disabled={!canAsk || !hasWords || Boolean(limit?.over)} onClick={askInChat}>{chatOnly ? t("ux.face-g1b.continue") : t("ux.l5b.new.ask", { bot: bot.name })}</Button>}
        </BoxFoot>
      </div>
    </div></LayerSurface>;
}
