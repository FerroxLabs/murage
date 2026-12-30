// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//

import "@/lib/face-g1b-words";
import { useCalendarLayer, type CalendarLayerProps } from "@/components/CalendarLayer";
import { LayerSurface } from "@/components/LayerSurface";
import { useRef, useState, type RefObject } from "react";
import { CalendarDays, Check, ChevronRight, CircleAlert, FileText, Pause, Play, Trash2 } from "lucide-react";
import { RoutineModel } from "./NewRoutineSheet";
import { BotAvatar } from "../Avatar";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "../ui/BoxShell";
import { Button } from "../ui/Button";
import { Badge } from "../ui/Badge";
import { Card } from "../ui/Card";
import { FormRow } from "../ui/FormRow";
import { Row, Rows } from "../ui/Row";
import { Sheet } from "../ui/Sheet";
import { routineErrorText } from "@/lib/routine-error";
import { startOfDay } from "@/lib/routine-calendar";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Routine, RoutineRun } from "@/lib/routines";
import {
  occurrenceWords,
  routineNeedsLook,
  routineOffLabel,
  routineSheetModel,
  runStatusWords,
  scheduleWords,
} from "@/lib/routine-sheet-model";
import { api, useStore, type Bot } from "@/state/store";

export function DeleteRoutine({ routine, onClose, onDeleted }: {
  routine: Routine; onClose: () => void; onDeleted: () => void;
}) {
  const { dispatch } = useStore();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const layer = useCalendarLayer(ref, "routine-delete", () => { if (!working) onClose(); });
  const remove = async () => {
    if (working) return;
    setWorking(true);
    try {
      await api(`/api/routines/${encodeURIComponent(routine.id)}`, { method: "DELETE" });
      dispatch({ type: "routineDeleted", routineId: routine.id });
      onDeleted();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setWorking(false);
    }
  };
  return <LayerSurface handle={layer}>
    <div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/50 p-3">
      <div ref={ref} tabIndex={-1} role="alertdialog" aria-modal="true" aria-label={t("ux.l5b.delete")}
        aria-describedby="routine-delete-question" className={cn(BOX_FRAME, "lk-dialog max-h-[85dvh] w-full max-w-[440px]")}>
        <BoxHead className="lk-dialog-head"><h2 className="lk-dialog-title">{t("ux.l5b.delete")}</h2></BoxHead>
        <BoxBody className="lk-dialog-body">
          <p id="routine-delete-question">{t("ux.l5b.deleteAsk", { name: routine.name })}</p>
          {error && <p role="alert" className="text-danger">{error}</p>}
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          <Button kind="quiet" disabled={working} onClick={onClose}>{t("ux.l5b.deleteKeep")}</Button>
          <Button kind="danger" disabled={working} onClick={remove}>{t("ux.l5b.delete")}</Button>
        </BoxFoot>
      </div>
    </div>
  </LayerSurface>;
}

function missingAssignment(routine: Routine, hasBot: boolean, hasRoom: boolean) {
  if (routine.target === "room-goal" && !hasRoom) return t("ux.face-g1b.noChannel");
  return hasBot ? null : t("ux.face-g1b.noBot");
}

export function RoutineSheet({ lifecycle, page,
  routine,
  canEdit,
  onClose,
  onEdit,
  onOpenRun,
}: {
  page?: RefObject<HTMLElement | null>;
  routine: Routine;
  /** The desktop app: change, pause and delete. Elsewhere Run now only. */
  canEdit: boolean;
  onClose: () => void;
  onEdit: (routine: Routine) => void;
  onOpenRun: (run: RoutineRun) => void;
} & CalendarLayerProps) {
  const { state, dispatch } = useStore();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [askDelete, setAskDelete] = useState(false);
  const now = Date.now();
  const model = routineSheetModel(routine, state.routineRuns, state.bots, state.groups, now);
  const modalRef = useRef<HTMLDivElement>(null);
  const layer = useCalendarLayer(page ?? modalRef, "routine-sheet", onClose, lifecycle, "[data-routine-sheet] button");
  const call = async (path: string, init: { method: string; body?: unknown }, after?: (response: { routine?: Routine; run?: RoutineRun }) => void) => {
    if (working) return;
    setWorking(true);
    setError("");
    setNotice("");
    try {
      const response = await api(path, { method: init.method, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
      if (response?.routine) dispatch({ type: "routinePatched", routine: response.routine });
      if (response?.run) dispatch({ type: "routineRunPatched", run: response.run });
      after?.(response ?? {});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  // A connected-app routine runs when its app event fires: the server refuses Run now and Edit for it.
  const appEvent = routine.schedule.type === "app_event";
  const runNow = () => void call(`/api/routines/${encodeURIComponent(routine.id)}/run`, { method: "POST" }, () => setNotice(t("ux.l5b.started.toast", { name: routine.name })));
  const togglePause = () => {
    if (!canEdit) return;
    const enabled = !routine.enabled;
    void call(`/api/routines/${encodeURIComponent(routine.id)}`, { method: "PATCH", body: { enabled } }, (response) => {
      const next = response.routine ?? { ...routine, enabled };
      const m = routineSheetModel(next, state.routineRuns, state.bots, state.groups, Date.now());
      setNotice(enabled
        ? t("ux.l5b.resumed.toast", { name: routine.name, when: m.nextAt === null ? m.whenText : occurrenceWords(m.nextAt, Date.now()) })
        : t("ux.l5b.paused.toast", { name: routine.name }));
    });
  };
  const who: Bot | undefined = state.bots.find(candidate => candidate.id === routine.botId);
  const missing = state.hydrated && missingAssignment(routine, !!who, state.groups.some(group => group.id === routine.groupId));
  const stopped = !routine.enabled && model.needsLook && !model.busy;
  const badge = <Badge tone={stopped ? "bad" : routine.enabled ? "ok" : undefined}>
    {stopped ? t("ux.l5b.run.cancelled") : model.offLabel ?? t("ux.face-g1b.on")}
  </Badge>;
  const actions = <>
    {canEdit && <Button kind="quiet" className="mr-auto" icon={Trash2} disabled={working} onClick={() => setAskDelete(true)}>{t("ux.l5b.delete")}</Button>}
    {canEdit && !appEvent && <Button disabled={working} onClick={() => onEdit(routine)}>{t("ux.l5b.edit")}</Button>}
    {canEdit && (routine.enabled || !missing) && <Button disabled={working} onClick={togglePause} icon={routine.enabled ? Pause : Play}>{routine.enabled ? t("ux.l5b.pause") : t("ux.face-g1b.turnOn")}</Button>}
    {!appEvent && !missing && <Button kind="primary" icon={Play} disabled={working || model.busy} onClick={runNow}>{t("ux.l5b.runNow")}</Button>}
  </>;
  const sheet = <div ref={modalRef} data-routine-sheet={routine.id} className="contents">
    <Sheet managedFocus title={routine.name} lead={<CalendarDays size={18} />} badge={badge} actions={actions} onClose={onClose}>
      {missing && <p role="status" className="text-warning">{missing}</p>}
      <dl className="mb-4">
        <FormRow readOnly label={t("ux.l5b.who.label")}>
          {who && <span className="flex items-center gap-2"><BotAvatar bot={who} state="idle" size={20} animated={false} />{who.name}</span>}
          {routine.target === "bot" && !routine.watch && <RoutineModel botId={routine.botId} runOn={routine.runOn} />}
        </FormRow>
        <FormRow readOnly label={t("ux.l5b.when.label")}>
          <span className="flex flex-wrap items-center gap-2">{model.whenText}
            {canEdit && !appEvent && <Button disabled={working} onClick={() => onEdit(routine)}>{t("ux.l5b.change")}</Button>}
          </span>
        </FormRow>
        {model.level.text && <FormRow readOnly label={t("ux.l5b.level.label")}>{model.level.text}</FormRow>}
        <FormRow readOnly label={t("ux.l5b.reports.label")}>{model.reportsTo}</FormRow>
        <FormRow readOnly label={t("ux.face-g1b.limit")}>{model.runLimitText}</FormRow>
      </dl>
      {model.instructions && <div className="mb-4">
        <h3 className="mb-1 text-[13px] font-medium">{who && routine.target === "bot" ? t("ux.face-g1b.instructions", { bot: who.name }) : t("ux.l5b.instructions.label")}</h3>
        <p data-routine-instructions className="whitespace-pre-wrap break-words text-ink">{model.instructions}</p>
      </div>}
      {model.attachments.length > 0 && <div>
        <h3>{t("ux.l5b.files.label")}</h3>
        <ul>{model.attachments.map(file => <li key={file.id} className="flex items-center gap-2 break-all"><FileText size={14} />{file.name}</li>)}</ul>
      </div>}
      <Card title={t("ux.l5b.runs.label")}>
        {model.lastRuns.length === 0
          ? <p className="px-4 pb-4 text-ink-secondary">{model.nextAt === null ? t("ux.l5b.runs.noneNoNext") : t("ux.l5b.runs.none", { when: occurrenceWords(model.nextAt, now) })}</p>
          : <Rows>{model.lastRuns.map(run => {
            const when = occurrenceWords(run.startedAt ?? run.scheduledFor, now);
            const status = runStatusWords(run.status);
            const ok = run.status === "completed";
            return <Row key={run.id} title={when}
              lead={<span className="grid size-7 place-items-center rounded-lg bg-inset" aria-label={status} role="img">
                {ok ? <Check size={16} className="text-success" /> : <CircleAlert size={16} className="text-warning" />}
              </span>}
              meta={run.attention ?? routineErrorText(run.error) ?? run.output?.trim().slice(0, 180) ?? status}
              actions={<Button data-routine-run-mark={run.id} aria-label={t("ux.l5b.runs.open", { when })} onClick={() => onOpenRun(run)}>{t("ux.face-g1b.open")}</Button>} />;
          })}</Rows>}
      </Card>
      {model.needsLook && <p className="text-danger">{t("ux.l5b.needsLook")}</p>}
      {model.carriesLastReport && <p>{t("routines.carryLastReport")}</p>}
      {model.healthNotes.map(note => <p key={note.text} data-routine-health className={note.tone === "danger" ? "text-danger" : "text-ink-secondary"}>{note.text}</p>)}
      {!canEdit && <p>{t("ux.l5b.desktopOnly")}</p>}
      {notice && <p role="status" className="text-success">{notice}</p>}
      {error && <p role="alert" className="text-danger">{error}</p>}
      {canEdit && askDelete && <DeleteRoutine routine={routine} onClose={() => setAskDelete(false)} onDeleted={onClose} />}
    </Sheet>
  </div>;
  return page ? sheet : <LayerSurface handle={layer}>{sheet}</LayerSurface>;
}

export function RoutineList({ routines, filter, botFilter, canEdit, onOpen, onOpenRoom }: {
  routines: Routine[]; filter: string; botFilter: string; canEdit: boolean;
  onOpen: (routine: Routine) => void; onOpenRoom: (id: string) => void;
}) {
  const { state, dispatch } = useStore();
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const now = Date.now();
  const turnOn = async (routine: Routine) => {
    if (!canEdit || working) return;
    setWorking(routine.id);
    setError("");
    try {
      const result = await api(`/api/routines/${encodeURIComponent(routine.id)}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
      dispatch({ type: "routinePatched", routine: result.routine });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setWorking(""); }
  };
  const sections = [
    { label: t("ux.face-g1b.on"), rows: [] as Routine[] },
    { label: t("ux.l5b.when.paused"), rows: [] as Routine[] },
    { label: t("ux.face-g1b.problem"), rows: [] as Routine[] },
    { label: t("ux.l5b.when.ranOnce"), rows: [] as Routine[] },
  ];
  const needle = filter.trim().toLocaleLowerCase();
  for (const routine of routines) {
    if (botFilter !== "all" && routine.botId !== botFilter) continue;
    const bot = state.bots.find(candidate => candidate.id === routine.botId);
    if (needle && ![routine.name, bot?.name].some(name => name?.toLocaleLowerCase().includes(needle))) continue;
    const issue = routineNeedsLook(routine, state.routineRuns);
    const fired = routineOffLabel(routine, state.routineRuns) === t("ux.l5b.when.ranOnce");
    sections[issue ? 2 : routine.enabled ? 0 : fired ? 3 : 1]!.rows.push(routine);
  }
  return <div data-routine-list>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {!state.routines.length && state.routinesLoaded && <p>{t("ux.l5b.list.empty")}</p>}
    {state.routines.length > 0 && sections.every(section => !section.rows.length) && <p>{t("ux.l5b.list.noMatch")}</p>}
    {sections.some(section => section.rows.length) && <Card>
      {sections.map(({ label, rows }, index) => rows.length > 0 && <section key={label} aria-label={label}>
        <h2 className="px-5 pt-4 text-[12px] font-semibold text-ink-secondary">{label}</h2>
        <Rows>{rows.map(routine => {
          const bot = state.bots.find(candidate => candidate.id === routine.botId);
          const room = routine.target === "room-goal" ? state.groups.find(group => group.id === routine.groupId) : undefined;
          const missing = missingAssignment(routine, !!bot, !!room);
          const last = routineSheetModel(routine, state.routineRuns, state.bots, state.groups, now).lastRuns[0];
          const issue = index === 2;
          const done = last?.status === "completed" && startOfDay(last.finishedAt ?? last.scheduledFor) === startOfDay(now);
          const reason = issue && (last?.attention ?? routineErrorText(last?.error) ?? t("ux.l5b.needsLook"));
          const off = routineOffLabel(routine, state.routineRuns);
          const canEnable = canEdit && !missing && off === t("ux.l5b.when.paused");
          const when = routine.nextRunAt && new Date(routine.nextRunAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          const status = issue && (last?.attention || !routine.enabled) ? <Badge tone="bad">{last?.attention ? t("ux.l5b.run.waiting") : t("ux.l5b.run.cancelled")}</Badge>
            : off ? <Badge>{off}</Badge> : done ? <Badge tone="ok">{t("ux.face-g1b.done")}</Badge>
              : when ? t("ux.face-g1b.rowNext", { time: when }) : issue ? t("ux.face-g1b.on") : null;
          return <Row key={routine.id} title={routine.name} onOpen={() => onOpen(routine)}
            lead={bot && <BotAvatar bot={bot} state={off ? "sleeping" : "idle"} size={36} animated={false} />}
            meta={[state.hydrated && missing, room?.name ?? bot?.name, scheduleWords(routine.schedule, now), reason].filter(Boolean).join(" · ")}
            trail={<span className="flex items-center gap-2">{status}<ChevronRight className="lk-ico" aria-hidden /></span>}
            actions={(room || canEnable) && <>
              {room && <Button onClick={() => onOpenRoom(room.id)}>Channel</Button>}
              {canEnable && <Button disabled={!!working} onClick={() => turnOn(routine)}>{t("ux.face-g1b.turnOn")}</Button>}
            </>} />;
        })}</Rows>
      </section>)}
    </Card>}
  </div>;
}
