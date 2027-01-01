// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The things to fix on the Health page (designs/HEALTH-DOCTOR.md, one look of 1.0.27): the most pressing one is the
// answer at the top, the others are rows under "Also to fix", each with exactly one fix and, where a bot can help, Ask
// your bot. health-findings.ts decides what is a finding and in what order.
import { leaveSettingsPage } from "@/lib/settings-leave";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Activity, ArrowRight, Brain, CircleAlert, Clock, Cpu, DatabaseBackup, HardDrive, LogIn, Power, RefreshCw, Zap, type LucideIcon } from "lucide-react";
import { api, useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { useDesktopSurface } from "@/lib/use-surface";
import { Answer } from "@/components/ui/Answer";
import { Button, type ButtonAction } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Lead, Row, Rows } from "@/components/ui/Row";
import { claimEngineChange, useEngineChanging } from "@/lib/engine-change";
import { answersRunning, askYourBot, backUpNow, readHealthLedger, recheckFlux, subscribeHealthLedger, switchEngineOn, withHealthAction } from "@/lib/health-actions";
import type { NextAction } from "../../../shared/sentinel-view";
import type { BackupWatch } from "./health-backup";
import { moreLine, type FindingEntry, type HealthFinding } from "./health-findings";
import { goLabel, healthGuide, settingsPagesHere } from "./health-guide";
import { FIT } from "./HealthNeedCard";
import { HealthFoldDetails, HealthFoldRow, NO_CUT } from "./HealthIssues";
import { useSettingsProblems } from "../settings/settings-problems";

/** The backup checks Back up now can clear on this computer (a backup that is not set up yet goes to Backups). */
export const BACKUP_NOW_TITLES: ReadonlySet<string> = new Set(["health.backup.overdue", "health.backup.capture-stalled"]);

/** Opens the Chief's chat with the question in the composer, never sent. */
export function AskBotButton({ question }: { question: string }) {
  const { state, dispatch } = useStore();
  const facts = useSettingsProblems();
  const bots = facts ? state.bots.filter(bot => facts.answering.has(bot.id)) : state.bots;
  if (!bots.some((bot) => !bot.hidden)) return null;
  return <Button kind="quiet" className={FIT}
    onClick={() => leaveSettingsPage(() => { if (state.appSettingsOpen) dispatch({ type: "toggleAppSettings", open: false }); askYourBot(question, bots, (id) => dispatch({ type: "select", id })); })}>
    {t("ux.l2a.health.askBot")}
  </Button>;
}

/** The ledger key of the action a finding's button runs (switch:<engine> or flux-recheck); null when it has none. */
export function findingActionKey(fix: HealthFinding["fix"], desktop: boolean | undefined): string | null {
  if (fix.kind === "do") return desktop === true ? `switch:${fix.engineId}` : null;
  return fix.kind === "step" && fix.then === "flux-recheck" ? "flux-recheck" : null;
}

const AREA_ICONS: Readonly<Record<number, LucideIcon>> = { 1: Zap, 2: Cpu, 3: Activity, 4: DatabaseBackup, 5: HardDrive, 9: Brain };
function entryIcon(entry: FindingEntry): LucideIcon {
  if (entry.kind === "check") return entry.fold.titleKey === "health.backup.overdue" ? Clock : AREA_ICONS[entry.area] ?? CircleAlert;
  const { area, fix, key } = entry.finding;
  if (key.startsWith("engine-signed-out")) return LogIn;
  if (key.startsWith("engine-limit")) return Clock;
  if (fix.kind === "do") return Power;
  return key.startsWith("engine-") ? Cpu : AREA_ICONS[area] ?? CircleAlert;
}
const entryTone = (entry: FindingEntry) => ((entry.kind === "finding" ? entry.finding.level : entry.fold.level) === "act" ? "bad" : "warn");

/** A button that does the fix. Its result is a sentence of its own (`line`), so the button itself never says it is done.
 * With a ledger `actionKey` (Check again, Switch on) it runs under the ledger: busy and the line come from it, so both
 * survive the row moving or the page being left. Back up now stays busy until the desktop says the backup has ended. */
interface Doing { label: string; working: string; icon: LucideIcon; run: () => Promise<string>; actionKey?: string; engineId?: string; holding?: boolean; ended?: string }

function useDoing(doing: Doing | null): { action: ButtonAction; line: string | null } {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const ledger = useSyncExternalStore(subscribeHealthLedger, readHealthLedger, readHealthLedger);
  const { actionKey, engineId } = doing ?? {};
  const changing = useEngineChanging(engineId);
  const isBusy = changing || doing?.holding === true || (actionKey ? ledger.pendingKeys.has(actionKey) : busy);
  // The work went on after the press and has ended now: how it ended takes the place of "started".
  const { holding = false, ended } = doing ?? {};
  const held = useRef(holding);
  useEffect(() => {
    if (held.current && !holding && ended) setSaid((was) => was && ended);
    held.current = holding;
  }, [holding, ended]);
  const run = async () => {
    if (!doing) return;
    if (actionKey) {
      if (!engineId) { await withHealthAction(actionKey, doing.run); return; }
      const release = claimEngineChange(engineId);
      if (release) await withHealthAction(actionKey, doing.run, release).finally(release);
      return;
    }
    setBusy(true); setSaid(null);
    await doing.run().then(setSaid).finally(() => setBusy(false));
  };
  return {
    action: { phase: isBusy ? "pending" : "idle", error: null, run: run as ButtonAction["run"], words: { working: doing?.working ?? "", done: doing?.label ?? "" } },
    line: actionKey ? ledger.results.get(actionKey)?.line ?? null : said,
  };
}

export interface FixProps { backup: BackupWatch; onGo: (to: NextAction) => void }

/** The one fix of an entry: its button, what to do in words where a button cannot do it, and how the press went. */
function useFix(entry: FindingEntry, { backup, onGo }: FixProps, primary: boolean): { button: ReactNode; step: string | null; line: ReactNode } {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const here = settingsPagesHere(desktop);
  const fix = entry.kind === "finding" ? entry.finding.fix : null;
  let doing: Doing | null = null;
  let go: { label: string; icon?: LucideIcon; open: () => void } | null = null;
  let step: string | null = null;
  if (entry.kind === "check") {
    const { action } = healthGuide(entry.fold.titleKey);
    const { bridge } = backup;
    if (bridge?.runNow && BACKUP_NOW_TITLES.has(entry.fold.titleKey)) doing = { label: t("ux.l2a.health.backUpNow"), working: t("ux.l2a.health.backingUp"), icon: DatabaseBackup, holding: backup.reading?.state === "running", ended: backup.reading?.say ?? backup.reading?.line, run: () => backUpNow(bridge).finally(backup.ask) };
    else if (action.kind === "go" && here) go = { label: goLabel(action.to), open: () => onGo(action.to) };
  } else if (fix?.kind === "do") {
    if (desktop === true) doing = { label: t("ux.l2a.health.switchOn"), working: t("ux.l2a.health.switchingOn"), icon: Power, run: () => switchEngineOn(fix.engineId, answersRunning(state), api), actionKey: `switch:${fix.engineId}`, engineId: fix.engineId };
    else step = t("ux.l2b.health.doc.engineOff.step");
  } else if (fix?.kind === "go") {
    // Pages a go button opens are desktop only: the phone says the step in words instead.
    if (here) go = { label: t(fix.label), icon: fix.label === "ux.l2a.health.signIn" ? LogIn : undefined, open: () => dispatch({ type: "toggleAppSettings", open: true, section: fix.section }) };
    else step = t(fix.step);
  } else if (fix?.kind === "step") {
    if (fix.then === "flux-recheck") doing = { label: t("ux.l2a.health.checkAgain"), working: t("ux.l2a.health.word.checking"), icon: RefreshCw, run: () => recheckFlux(api), actionKey: "flux-recheck" };
    // "Press Check again below" says no more than the button does.
    if (fix.step !== "ux.l2b.health.doc.fluxNotReady.step") step = t(fix.step);
  }
  const { action, line } = useDoing(doing);
  const kind = primary ? "primary" : "secondary";
  return {
    button: doing ? <Button kind={kind} className={FIT} icon={doing.icon} action={action} data-fix={doing.actionKey ?? "backup"}>{doing.label}</Button>
      : go ? <Button kind={kind} className={FIT} icon={primary ? go.icon : undefined} after={primary && go.icon ? undefined : ArrowRight} onClick={go.open}>{go.label}</Button> : undefined,
    step,
    line: line && <p role="status" className="lk-line">{line}</p>,
  };
}

const askOf = (entry: FindingEntry): string | undefined => entry.kind === "finding" ? entry.finding.ask
  : entry.fold.titleKey.startsWith("health.extraction.") ? t("ux.l2b.health.ask.extraction") : undefined;

/** The most pressing thing to fix, as the page's answer. `rest` is how many more the list under it holds; `alone` says
 * that everything else was checked and nothing else needs a look. */
export function LeadFinding({ entry, rest, alone, now, ...props }: FixProps & { entry: FindingEntry; rest: number; alone: boolean; now: number }) {
  const { button, step, line } = useFix(entry, props, true);
  const [open, setOpen] = useState(false);
  const guide = entry.kind === "check" ? healthGuide(entry.fold.titleKey) : null;
  const title = entry.kind === "finding" ? entry.finding.title : t(guide!.title);
  const matters = entry.kind === "finding" ? entry.finding.matters : t(guide!.matters);
  const ask = askOf(entry);
  return <Answer tone={entryTone(entry)} icon={entryIcon(entry)} title={title}
    text={[matters, step, moreLine(rest) ?? (alone ? t("ux.l2a.health.nothingElse") : null)].filter(Boolean).join(" ")} actions={button}>
    {line}
    {(ask || entry.kind === "check") && <div className="-ms-2.5 flex flex-wrap">
      {entry.kind === "check" && <Button kind="quiet" className={FIT} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t("ux.l2b.health.less") : t("ux.l2b.health.more")}</Button>}
      {ask && <AskBotButton question={ask} />}
    </div>}
    {entry.kind === "check" && open && <HealthFoldDetails fold={entry.fold} now={now} />}
  </Answer>;
}

function FindingRow({ entry, now, ...props }: FixProps & { entry: FindingEntry; now: number }) {
  const { button, step, line } = useFix(entry, props, false);
  const question = askOf(entry);
  const ask = question && <div className="-ms-2.5"><AskBotButton question={question} /></div>;
  const lead = <Lead icon={entryIcon(entry)} tone={entryTone(entry)} />;
  if (entry.kind === "check") return <HealthFoldRow fold={entry.fold} now={now} lead={lead} fix={button} extra={<>{line}{ask}</>} />;
  const { finding } = entry;
  return <Row wrap lead={lead} title={finding.title} meta={[finding.matters, step].filter(Boolean).join(" ")} actions={button}>{line}{ask}</Row>;
}

/** Every other thing to fix, in order. The count is the list's own length. */
export function HealthFindingList({ entries, now, ...props }: FixProps & { entries: readonly FindingEntry[]; now: number }) {
  return <Card title={t("ux.l2a.health.also")} count={entries.length} className={NO_CUT}>
    <Rows label={t("ux.l2a.health.findings")}>
      {entries.map((entry) => <FindingRow key={entry.kind === "finding" ? entry.finding.key : entry.fold.titleKey} entry={entry} now={now} {...props} />)}
    </Rows>
  </Card>;
}
