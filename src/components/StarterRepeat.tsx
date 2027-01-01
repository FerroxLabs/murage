// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useRef, useState } from "react";
import { CalendarClock, Check, Repeat2 } from "lucide-react";
import { useStoreActions, useStoreSelector, type AppState } from "@/state/store";
import { localeCode, t } from "@/lib/i18n";
import { changeStarterRoutine, repeatStarter, starterRequest, starterSchedule, word } from "@/lib/ember-start";
import { kinds } from "@/lib/ember-starters";
import { scheduleWords } from "@/lib/routine-sheet-model";
import type { Routine, RoutineSchedule } from "@/lib/routines";
import { RoutinePayer, pressAsShown, routinePayer, usePayerWords } from "./RoutinePayer";

type Daily = Extract<RoutineSchedule, { type: "daily" }>;
const offers = kinds.flatMap(kind => kind.points.filter(point => point.repeat).map(point => ({kind, point})));

export function StarterRepeat({ botId, request }: { botId: string; request: string }) {
  const offer = offers.find(({kind,point}) => request === starterRequest(kind,point));
  const routine = useStoreSelector(state => state.routines.find(row => row.botId === botId && row.prompt === request));
  const words = usePayerWords();
  const seen = useRef<AppState>(undefined);
  const payer = useStoreSelector(state => { seen.current = state; return words ? routinePayer(state, botId, routine) : undefined; });
  const { dispatch } = useStoreActions();
  const [edit, setEdit] = useState<Daily>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [later, dismiss] = useState(false);
  if (!offer || !offer.point.repeat || later || routine && routine.schedule.type !== "daily") return null;
  const { kind, point } = offer;
  const schedule = routine?.schedule.type === "daily" ? routine.schedule : starterSchedule(point);
  const day = (n:number, weekday:"short" | "long") => new Date(2026,0,4+n).toLocaleDateString(localeCode(),{weekday});
  const run = async (action: () => Promise<Routine | undefined>) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const row = await action();
      if (!row) throw new Error();
      dispatch({type:"routinePatched",routine:row});
      setEdit(undefined);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  /** A press that starts scheduled runs: only as the card shows them. */
  const begin = (action: (payer: string) => Promise<Routine | undefined>) => void run(() => pressAsShown(seen.current!, dispatch, botId, routine, action));
  return <section className="ember-repeat mt-4 w-full max-w-lg rounded-2xl border border-hairline bg-raised p-4" aria-label={t("nav.routines")}>
    <div className="flex items-center gap-3">
      <span className="rounded-xl bg-accent/10 p-3 text-accent">{routine?.enabled ? <Check /> : <CalendarClock />}</span>
      <div className="min-w-0">
        <h3 className="font-semibold">{word(point.id)}</h3>
        <p className="text-sm text-ink-secondary">{[routine && !routine.enabled && t("ux.l5b.when.paused"), scheduleWords(schedule, Date.now())].filter(Boolean).join(" · ")}</p>
        <RoutinePayer words={payer} />
      </div>
    </div>
    <fieldset disabled={busy} className="mt-3 flex min-w-0 flex-wrap items-center gap-3 text-sm">
      {!routine ? <>
        <button disabled={!payer} className="flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-accent px-4 font-semibold text-white hover:brightness-95 active:brightness-90 disabled:opacity-50"
          onClick={() => begin(payer => repeatStarter(botId, kind, point, payer))}>
          <Repeat2 size={18} />{t("ux.face-g1b.save")}
        </button>
        <button className="min-h-11 px-2" onClick={() => dismiss(true)}>{t("ux.l6a.connect.notNow")}</button>
      </> : edit ? <>
        <input type="time" aria-label={t("ux.face-g1b.when")} className="rounded-lg bg-control p-2" value={edit.time}
          onChange={event => setEdit({...edit,time:event.target.value})} />
        <div className="flex flex-wrap gap-1">
          {[1,2,3,4,5,6,0].map(n => <button key={n} className="min-h-10 rounded-lg px-2 aria-pressed:bg-accent/15 aria-pressed:text-accent"
            aria-label={day(n,"long")} aria-pressed={edit.weekdays.includes(n)} onClick={() => {
              const weekdays = edit.weekdays.includes(n) ? edit.weekdays.filter(d => d !== n) : [...edit.weekdays,n].sort();
              setEdit({...edit,weekdays});
            }}>{day(n,"short")}</button>)}
        </div>
        <button disabled={!edit.time || !edit.weekdays.length} onClick={() => void run(() => changeStarterRoutine(routine.id,{schedule:edit}))}>{t("markdownEditor.save")}</button>
        <button onClick={() => setEdit(undefined)}>{t("workspacePane.add.cancel")}</button>
      </> : <>
        {routine.enabled && <button onClick={() => setEdit(schedule)}>{t("workspacePane.edit")}</button>}
        <button disabled={!routine.enabled && !payer} onClick={() => routine.enabled ? void run(() => changeStarterRoutine(routine.id,{enabled:false}))
          : begin(payer => changeStarterRoutine(routine.id,{enabled:true,shown:{payer,schedule}}))}>
          {routine.enabled ? t("chatHeader.stopShort") : t("ux.l5a.undo")}
        </button>
      </>}
    </fieldset>
    {failed && <p role="alert">{word("failed")}</p>}
  </section>;
}
