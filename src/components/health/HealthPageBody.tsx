// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Health screen (Sean 10-30, 11-01). Needs you shows only what the owner must act on; everything else about how
// Murage is doing lives here: the status, the engines, and every open issue with what it means and what to do.
// One look (1.0.27): the page opens with the answer and one button. What else is to fix and what was checked follow, and
// the page arranges itself by what there is to say and by the room it has.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowRight, CalendarX, Check, CircleHelp, Clock, Loader2, LogIn, RefreshCw, WifiOff } from "lucide-react";
import { api, useStore } from "@/state/store";
import { answerDefaultId, currentEngineHealthAnswer, refreshEngineHealthAnswer, useEngineHealthAnswer, useEngineReading } from "@/components/today/use-engine-health";
import { healthEngine } from "@/lib/today-model";
import { clearHealthResults, healthReadExited, readHealthLedger, subscribeHealthLedger, type HealthSnapshot } from "@/lib/health-actions";
import { t } from "@/lib/i18n";
import { activityTime } from "@/lib/project-activity";
import { useDesktopSurface } from "@/lib/use-surface";
import { Answer } from "@/components/ui/Answer";
import { BoxBody, BoxHead } from "@/components/ui/BoxShell";
import { ActionLine, Button, useButtonAction } from "@/components/ui/Button";
import { Notice, QuietLine } from "@/components/ui/Notice";
import { Columns, PageArea } from "@/components/ui/PageArea";
import { Skeleton } from "@/components/ui/Skeleton";
import { OpenBotListButton } from "@/components/OpenBotListButton";
import type { EngineHealthAnswer, HealthPageProps } from "@/components/shell/shell-contract";
import { strongestHealthLevel, type HealthFold } from "../../../shared/health-levels";
import { isUnseenRoutineProblem } from "../../../shared/routine-problems";
import { HEALTH_COPY, HEALTH_STALE_MS, healthStateLine, recoveredLine, type HealthIssue, type HealthSummaryResponse, type NextAction } from "../../../shared/sentinel-view";
import { healthFromEngines, healthWithChecks, healthWithRoutines } from "./health-status";
import { healthDestination, settingsPagesHere } from "./health-guide";
import { healthFindings, leadAndRest, usedEngines } from "./health-findings";
import { useBackup } from "./health-backup";
import { HEALTH_BODY, HEALTH_FRAME, HEALTH_HEAD, HEALTH_MENU, HealthHeadTop } from "./HealthExit";
import { HealthClosed, HealthDigestView, HealthNotes, healthFolds, readHealthIssuesAt } from "./HealthIssues";
import { HealthFindingList, LeadFinding, findingActionKey } from "./HealthFindings";
import { FIT, OWN } from "./HealthNeedCard";
import { HealthPanel } from "./HealthPanel";
import { SettingsProblemsScope, useSettingsProblems } from "../settings/settings-problems";
import { SettingsProblemRows } from "../settings/SettingsProblemRows";
import { newSettingsPages } from "@/lib/settings-new-pages";

/** One READING's longest life: a hung read ends the READING as unavailable instead of leaving the page waiting. */
export const HEALTH_READING_BOUND_MS = 30_000;
/** The one retry after a CHECKING or UNAVAILABLE exit (never re-armed by itself, never for a 404). */
export const HEALTH_RETRY_MS = 10_000;

type Exit = "SETTLED" | "CHECKING" | "UNAVAILABLE";
type TriggerKind = "mount" | "epoch" | "owedRev" | "onChanged" | "engine" | "retry";
interface Shown { summary: HealthSummaryResponse | null; folds: HealthFold<HealthIssue>[]; alert: boolean; lastExit: Exit | null; accepted: { epoch: number; engineKey: string } | null }
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T,>(p: Promise<T>): Promise<Settled<T>> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const statusOf = (error: unknown): number | undefined => (error as { status?: number } | null)?.status;

/** What a read of the engines says, for deciding whether the page must read again: the level and the finding keys. */
export function engineKey(answer: EngineHealthAnswer | null, desktop: boolean, now: number): string {
  if (!answer) return "none";
  const primaryId = answerDefaultId(answer);
  const level = healthFromEngines(healthEngine(answer.engines, primaryId), answer.flux, true).level;
  const keys = healthFindings({ engines: answer.engines, primaryId, flux: answer.flux, fluxInfo: answer.fluxInfo, folds: [], desktop, now })
    .map((entry) => (entry.kind === "finding" ? entry.finding.key : entry.fold.titleKey)).sort();
  return `${level}|${keys.join(",")}`;
}

/** The summary says every check ran lately: complete coverage, a running scanner, a fresh heartbeat, not retired. It does
 * not read openCount: an open note adds no colour, and act/watch issues are already excluded by the folds. */
export function coverageOk(summary: HealthSummaryResponse, now: number): boolean {
  const view = summary.view?.summary;
  return summary.status === "ready" && !!view && !summary.backgroundChecksRetired && view.coverage === "complete" && view.scanner === "running"
    && view.lastCheckedAt !== null && now - view.lastCheckedAt <= HEALTH_STALE_MS;
}

export function HealthPageBody(props: HealthPageProps) {
  return <SettingsProblemsScope><HealthContent {...props} /></SettingsProblemsScope>;
}

function HealthContent({ onLeave }: HealthPageProps) {
  const { state, dispatch } = useStore();
  const server = useEngineHealthAnswer();
  const reading = useEngineReading();
  const ledger = useSyncExternalStore(subscribeHealthLedger, readHealthLedger, readHealthLedger);
  const desktop = useDesktopSurface();
  const shared = useSettingsProblems();
  const settingsProblems = newSettingsPages(desktop) ? shared?.problems ?? [] : [];
  const now = Date.now();
  const idle = ledger.pending === 0;
  const [shown, setShown] = useState<Shown>(() => ({ summary: ledger.lastSnapshot?.summary ?? null, folds: ledger.lastSnapshot?.folds ?? [], alert: false, lastExit: null, accepted: null }));
  const [trigger, setTrigger] = useState<{ n: number; kind: TriggerKind }>({ n: 0, kind: "mount" });
  const bump = useCallback((kind: TriggerKind) => setTrigger((previous) => ({ n: previous.n + 1, kind })), []);
  const backup = useBackup(desktop, state.appSettingsOpen);
  const reread = useCallback(() => bump("onChanged"), [bump]);
  // Try again and Check again end when the READING they asked for has exited, and only a read that settled is a success.
  const asked = useRef<((settled: boolean) => void)[]>([]);
  const askedAgain = useButtonAction(() => Promise.all([backup.ask(), new Promise<void>((resolve, reject) => {
    asked.current.push((settled) => (settled ? resolve() : reject(new Error())));
    reread();
  })]), { working: t("ux.l2a.health.word.checking"), done: t("settings.l6.usage.plan.refreshed"), failed: t("ux.l2b.health.do.checkFailed") });
  // One READING at a time. `lastKey` is the engine key of the engine answer the last READING itself read ("none" for
  // none): the engine trigger compares the live answer with it, so an unchanged tick never reads again.
  const run = useRef({ reading: null as object | null, lastKey: null as string | null, retry: 0, first: true, n: 0, owed: state.owedRev, desktop: desktop === true, now, shown });
  run.current.desktop = desktop === true; run.current.now = now; run.current.shown = shown;

  useEffect(() => {
    const r = run.current;
    const kind: TriggerKind = r.first ? "mount" : trigger.n !== r.n ? trigger.kind : state.owedRev !== r.owed ? "owedRev" : "epoch";
    r.first = false; r.n = trigger.n; r.owed = state.owedRev;
    const controller = new AbortController();
    const { signal } = controller;
    const epoch = ledger.epoch;
    const pair = async () => {
      const [summary, issues] = await Promise.all([settle(api("/api/sentinel/summary", { signal }) as Promise<HealthSummaryResponse>), settle(readHealthIssuesAt("open", signal))]);
      return { summary, issues };
    };
    if (!idle) {
      // ACTING. On a remount show what is open at once: one display-only pair that never decides anything.
      if (kind === "mount") void pair().then(({ summary, issues }) => {
        if (signal.aborted || !summary.ok) return;
        const view = summary.value.view;
        if (summary.value.status === "ready" && view) { if (!issues.ok || issues.value.storeRevision !== view.storeRevision) return; }
        setShown((previous) => ({ ...previous, summary: summary.value, folds: issues.ok ? healthFolds(issues.value.items) : previous.folds }));
      });
      return () => controller.abort();
    }
    window.clearTimeout(r.retry);
    const token = {};
    r.reading = token;
    const startExitSeq = ledger.exitSeq;
    const independent = kind === "owedRev" || kind === "onChanged" || kind === "engine" || kind === "retry";
    let own: EngineHealthAnswer | null | undefined;
    let done = false;
    const stale = () => done || signal.aborted || r.reading !== token || readHealthLedger().epoch !== epoch || readHealthLedger().pending > 0;
    const finish = (apply: (previous: Shown) => Shown, key: string, accepted?: HealthSnapshot, retry = false): boolean => {
      if (stale()) return false;
      done = true; window.clearTimeout(bound); r.reading = null;
      setShown(apply); r.lastKey = key; healthReadExited(accepted);
      // An answer that says the checks cannot be read has settled too, but it is not a success.
      const next = apply(r.shown);
      const readable = accepted !== undefined && !next.alert && next.summary?.status !== "unavailable";
      for (const answered of asked.current.splice(0)) answered(readable);
      if (retry && kind !== "retry") r.retry = window.setTimeout(() => bump("retry"), HEALTH_RETRY_MS);
      // A real change published while this READING ran starts one more (its own answer is then the latest publish).
      if (engineKey(currentEngineHealthAnswer(), r.desktop, r.now) !== key) bump("engine");
      return true;
    };
    const failClosed = (key: string, retry: boolean) => finish((previous) => ({ ...previous, summary: { status: "unavailable", view: null }, alert: true, lastExit: "UNAVAILABLE" }), key, undefined, retry);
    const bound = window.setTimeout(() => {
      // No engine answer (hung, or null): nothing arms a retry, and the key is the live one so the exit recheck cannot loop.
      if (own === undefined) failClosed(engineKey(currentEngineHealthAnswer(), r.desktop, r.now), false);
      else if (own === null) failClosed("none", false);
      else failClosed(engineKey(own, r.desktop, r.now), true);
      controller.abort();
    }, HEALTH_READING_BOUND_MS);
    void (async () => {
      const engineRead = refreshEngineHealthAnswer().then((value) => { own = value; return value; }, () => { own = null; return null; });
      for (let attempt = 0; attempt < 3; attempt++) {
        const [engine, { summary, issues }] = await Promise.all([engineRead, pair()]);
        if (stale()) return;
        const key = engineKey(engine, r.desktop, r.now);
        if (!engine) { failClosed("none", false); return; }
        if (!summary.ok) { failClosed(key, statusOf(summary.error) !== 404); return; }
        // Checks this app has read before cannot be "not set up yet": their files are gone, and that is a problem to show.
        if (summary.value.status === "waiting" && !summary.value.backgroundChecksRetired && readHealthLedger().lastSnapshot?.summary.view) { failClosed(key, true); return; }
        if (summary.value.status !== "ready" || summary.value.view === null) {
          // Not set up (or no view yet): the summary decides. Its sentence is the answer; never an all-clear.
          // With no checker files there are no issues to read either: the route's 503 then says the same, not a failure.
          const nothingToRead = summary.value.status === "waiting" && !issues.ok && statusOf(issues.error) === 503;
          const folds = issues.ok ? healthFolds(issues.value.items) : r.shown.folds;
          if (finish((previous) => ({ ...previous, summary: summary.value, folds, alert: !issues.ok && !nothingToRead, lastExit: "SETTLED", accepted: { epoch, engineKey: key } }), key, { epoch, summary: summary.value, folds, engineKey: key }) && independent) clearHealthResults((_, line) => startExitSeq > line.atExit);
          return;
        }
        if (!issues.ok && statusOf(issues.error) !== 409) { failClosed(key, statusOf(issues.error) !== 404); return; }
        if (issues.ok && issues.value.storeRevision === summary.value.view.storeRevision) {
          const folds = healthFolds(issues.value.items);
          if (finish(() => ({ summary: summary.value, folds, alert: false, lastExit: "SETTLED", accepted: { epoch, engineKey: key } }), key, { epoch, summary: summary.value, folds, engineKey: key }) && independent) clearHealthResults((_, line) => startExitSeq > line.atExit);
          return;
        }
        // The two reads are from different moments: read the pair again, at most twice more.
        if (attempt === 2) { finish((previous) => ({ ...previous, alert: false, lastExit: "CHECKING" }), key, undefined, true); return; }
      }
    })();
    return () => { controller.abort(); window.clearTimeout(bound); if (r.reading === token) r.reading = null; };
    // The READING is keyed on the ledger's epoch, whether anything is pending, and the explicit triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ledger.epoch, idle, trigger.n, state.owedRev]);

  // The engine trigger: the live answer differs from the one the last READING read (and nothing is running).
  const liveKey = engineKey(server, desktop === true, now);
  useEffect(() => {
    const r = run.current;
    if (idle && r.reading === null && r.lastKey !== null && liveKey !== r.lastKey) bump("engine");
  }, [liveKey, idle, bump]);
  // Leaving the page: result lines go (those of an action still running stay), and the pending retry with them.
  useEffect(() => () => { window.clearTimeout(run.current.retry); const pending = readHealthLedger().pendingKeys; clearHealthResults((key) => !pending.has(key)); }, []);

  // A backup that ended may have cleared a check, or failed: read again.
  const backingUp = useRef(false);
  const running = backup.reading?.state === "running";
  useEffect(() => {
    if (backingUp.current && !running) bump("onChanged");
    backingUp.current = running;
  }, [running, bump]);

  const { summary, folds } = shown;
  // The last engines the page saw, kept for when they cannot be read any more.
  const seen = useRef<EngineHealthAnswer | null>(null);
  if (server) seen.current = server;
  const status = healthWithRoutines(healthWithChecks(healthFromEngines(reading.health, reading.flux, reading.fromServer || state.instances.length > 0), strongestHealthLevel(folds)), state.routineRuns);
  const checks = summary ? healthStateLine(summary.status, summary.view?.summary ?? null, now) : null;
  const checksOff = summary?.backgroundChecksRetired === true;
  const checksLine = checksOff ? null : checks?.sentence ?? null;
  const time = checksOff ? null : checks?.time ?? null;
  // The engine actually chosen as the default; an older server only sends the fallback it names on Today.
  const defaultId = server ? answerDefaultId(server) : null;
  // Every finding in order of impact, from what the page already holds. The first to act on is the answer, the others the list.
  const entries = healthFindings({ engines: server?.engines ?? [], primaryId: defaultId, flux: server?.flux ?? reading.flux, fluxInfo: server?.fluxInfo, folds, backup: backup.reading?.state === "look" ? backup.reading.line : null, desktop: desktop === true, now });
  const { lead, rest } = leadAndRest(entries);
  const notes = folds.filter((fold) => fold.level === "note");
  const unread = shown.alert || summary?.status === "unavailable";
  // A press that failed is over once a later read went well: the button does not go on saying Try again.
  const readAgain = askedAgain.phase === "error" && !unread && shown.lastExit === "SETTLED" ? { ...askedAgain, phase: "idle" as const, error: null } : askedAgain;
  // One finished snapshot: every action ended, then the engines, the summary and the open issues were read as one, and
  // the live engines are still those it read. Only then is anything on this page known, and only then does it get a tick.
  const settled = idle && !unread && shown.lastExit === "SETTLED" && shown.accepted?.epoch === ledger.epoch && server !== null && liveKey === shown.accepted.engineKey;
  const covered = settled && summary !== null && coverageOk(summary, now);
  const backupKnown = !backup.waiting && (!backup.reading || backup.reading.state === "onTime" || backup.reading.state === "look");
  const keyWorks = server?.flux === "ok" && !!server.fluxInfo;
  const keyKnown = keyWorks || server?.flux === "none";
  const affirmative = covered && backupKnown && keyKnown && status.level === "ok" && lead === null;
  // Not everything was checked, but the engines and the key were: that much is said, and what was not is named under it.
  const used = server ? usedEngines(server.engines, defaultId) : [];
  const enginesWork = settled && status.level === "ok" && lead === null && (keyWorks || (server.flux === "none" && used.length > 0)) && used.every((row) => row.state === "ready");
  const routineProblems = state.routineRuns.filter(isUnseenRoutineProblem).length;

  // A result line shows with its finding while that is there; one whose finding is gone is said here instead.
  const shownKeys = new Set(entries.map((entry) => (entry.kind === "finding" ? findingActionKey(entry.finding.fix, desktop) : null)));
  const strays = Array.from(ledger.results).filter(([key]) => !shownKeys.has(key));
  const go = (to: NextAction) => { const place = healthDestination(to); if (place) dispatch({ type: "toggleAppSettings", open: true, section: place.section }); };
  const recovered = summary?.view?.summary.recoveredCount ?? 0;
  const loading = server === null && shown.lastExit === null && lead === null && status.level === "unknown";
  const fixes = { backup, onGo: go };

  const again = <Button className={`${FIT} ${OWN}`} data-own={t("ux.l2a.health.checkAgain")} icon={RefreshCw} action={readAgain}>{t("ux.l2a.health.checkAgain")}</Button>;
  const tryAgain = (primary: boolean) => <Button kind={primary ? "primary" : "secondary"} className={FIT} icon={RefreshCw} action={readAgain}>{t("ux.l2a.health.tryAgain")}</Button>;
  // The line takes room only when it has something to show, so a press moves nothing under it.
  const line = <div className="[&>.lk-line]:mt-0 [&>.lk-line]:min-h-0"><ActionLine action={readAgain} /></div>;
  const words = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" ") || undefined;
  /** The answer: what must be done, else what could not be read, else how much is known to be well. `level` is that, in one word. */
  const answer = (): { level: "act" | "watch" | "ok" | "partial" | "unread" | "unknown"; timed?: boolean; block: ReactNode } => {
    if (lead) {
      const level = lead.kind === "finding" ? lead.finding.level : lead.fold.level;
      const alone = covered && backupKnown && (keyKnown || (lead.kind === "finding" && lead.finding.area === 1)) && routineProblems === 0 && notes.length === 0;
      return { level: level === "act" ? "act" : "watch", block: <LeadFinding key={lead.kind === "finding" ? lead.finding.key : lead.fold.titleKey} entry={lead} rest={rest.length} alone={alone} now={now} {...fixes} /> };
    }
    if (status.level === "act" || status.level === "watch") {
      const open = routineProblems > 0 && status.level === "watch"
        ? <Button kind="primary" className={FIT} after={ArrowRight} onClick={() => dispatch({ type: "showRoutines" })}>{t("ux.l2a.today.openRoutines")}</Button>
        : settingsPagesHere(desktop) && <Button kind="primary" className={FIT} after={ArrowRight} onClick={() => go("engines")}>{t("ux.l2a.health.openEngines")}</Button>;
      return { level: status.level, block: <Answer tone={status.level === "act" ? "bad" : "warn"} icon={routineProblems > 0 && status.level === "watch" ? CalendarX : status.level === "act" ? LogIn : Clock} title={status.line} actions={open} /> };
    }
    if (unread) return { level: "unread", block: <Answer icon={WifiOff} title={HEALTH_COPY.unavailableTitle} text={HEALTH_COPY.unavailableMore} actions={tryAgain(true)}>{line}</Answer> };
    const checking = shown.lastExit === null || backup.waiting || backup.reading?.state === "checking" || used.some(row => row.state === "checking");
    if (checking) return { level: settled && enginesWork ? "partial" : "unknown", block: <div className="[&_.lk-ico]:motion-safe:animate-spin"><Answer icon={Loader2} title={t("ux.face-g6c.health.checking")} text={t("ux.face-g6c.health.wait")} /></div> };
    const paused = backup.reading?.state === "off" ? t("ux.face-g6c.health.backupsOff") : backup.reading?.say;
    if (notes.length > 0 && settled) return { level: affirmative ? "ok" : "unknown", timed: true, block: <Answer tone={affirmative ? "ok" : undefined} icon={affirmative ? Check : Clock} title={t("ux.l2b.health.lineNote")} text={words(paused, time && `${time}.`)} actions={again}>{line}</Answer> };
    if (affirmative) return { level: "ok", timed: true, block: <Answer tone="ok" icon={Check} title={t("ux.l2a.health.ok")} text={words(time && `${time}.`)} actions={again}>{line}</Answer> };
    if (checksOff && settled && !summary?.view?.summary.openCount) {
      const known = enginesWork && backup.reading?.state !== "failed";
      return { level: known ? "partial" : "unknown", timed: true, block: <Answer icon={known ? Check : CircleHelp}
        title={t(known ? "ux.face-g6c.health.clear" : "ux.face-g6c.health.incomplete")}
        text={words(known && t("ux.face-g6c.health.checkedNow"), paused)} actions={again}>{line}</Answer> };
    }
    const missing = checksLine === HEALTH_COPY.noIssues ? null : checksLine;
    if (enginesWork) return { level: "partial", timed: true, block: <Answer tone="ok" icon={Check} title={t(keyWorks ? "ux.l2a.health.partial" : "ux.l2a.health.partialEngines")} text={words(paused, missing, time && `${time}.`)} actions={again}>{line}</Answer> };
    const said = settled && checksLine && checksLine !== HEALTH_COPY.noIssues ? checksLine : t("ux.l2a.health.unknown");
    return { level: "unknown", timed: true, block: <Answer icon={settled ? CircleHelp : Clock} title={said} text={words(paused, time && `${time}.`)} actions={again}>{line}</Answer> };
  };
  const { level, timed, block } = answer();
  const first = rest.length > 0 || notes.length > 0 ? <>
    {rest.length > 0 && <HealthFindingList entries={rest} now={now} {...fixes} />}
    {notes.length > 0 && <HealthNotes folds={notes} now={now} onChanged={reread} />}
  </> : null;
  const engines = server ?? (unread ? seen.current : null);
  return (
    <main aria-labelledby="health-page-title" className={HEALTH_FRAME}>
      <BoxHead className={HEALTH_HEAD}>
        {/* The way out (Sean 11-02): the same header as while loading (HealthExit.tsx), Back and close on every screen. */}
        <HealthHeadTop onLeave={onLeave} menu={<OpenBotListButton className={HEALTH_MENU} />} />
      </BoxHead>
      <BoxBody className={HEALTH_BODY}>
        <PageArea narrow>
          {settingsProblems.length > 0 && <SettingsProblemRows problems={settingsProblems} />}
          {(!settingsProblems.length || level === "act" || level === "watch" || level === "unread") && <div data-health-level={level}>{block}</div>}
          {settingsProblems.length > 0 && level !== "act" && level !== "watch" && level !== "unread" && <div>{again}{line}</div>}
          {loading ? <Skeleton shape="tiles" label={t("ux.l2a.health.loading")} count={6} /> : <>
            {unread && level !== "unread" && <div data-health-unread><Notice tone="warn" icon={WifiOff} title={HEALTH_COPY.unavailableTitle} text={HEALTH_COPY.unavailableMore} action={tryAgain(false)}>{line}</Notice></div>}
            {strays.map(([key, entry]) => <Notice key={key} title={entry.line} />)}
            <Columns first={first} second={<HealthPanel answer={engines} folds={folds} backup={backup.reading} fresh={settled} covered={covered} checksOff={checksOff && !unread}
              lastRead={server === null && engines ? activityTime(engines.checkedAt, now) : null} time={timed ? null : time} tiles={first === null} />} />
            {checksOff && !unread && <QuietLine icon={CircleHelp}>{t("ux.face-g6c.health.areas")}</QuietLine>}
            {recovered > 0 && <QuietLine icon={Check}>{recoveredLine(recovered)}</QuietLine>}
            {summary?.digest && <HealthDigestView digest={summary.digest} now={now} />}
            {summary !== null && summary.status !== "waiting" && shown.lastExit !== null && <HealthClosed now={now} revision={shown.summary?.view?.storeRevision ?? 0} />}
          </>}
        </PageArea>
      </BoxBody>
    </main>
  );
}
