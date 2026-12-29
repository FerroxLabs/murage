// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "What was checked" (designs/HEALTH-DOCTOR.md section 5): Fuigo and Flux Router first, the engines bots use, routines,
// backups, the background checks, and the engines no bot uses folded away. Tiles over the whole page while there is
// nothing else to say, one list beside the things to fix. A tick is drawn only for what was just read and is known.
import { FluxMark, FuigoMark } from "../ProviderIcons";
import { useId, useState, type ReactNode } from "react";
import { Activity, Brain, CalendarDays, Check, Cpu, DatabaseBackup, HardDrive, type LucideIcon } from "lucide-react";
import { useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useDesktopSurface } from "@/lib/use-surface";
import { Badge, type Tone } from "@/components/ui/Badge";
import { Card, CardSubhead } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Lead, Row, Rows } from "@/components/ui/Row";
import type { EngineHealthAnswer, EngineHealthRow } from "@/components/shell/shell-contract";
import { strongestHealthLevel, type HealthFold } from "../../../shared/health-levels";
import type { HealthIssue } from "../../../shared/sentinel-view";
import { isUnseenRoutineProblem } from "../../../shared/routine-problems";
import type { BackupReading } from "./health-backup";
import { checkArea, engineInUse, engineStateWord, fluxFindings, fluxPanelLine, otherEngines, usedEngines } from "./health-findings";
import { settingsPagesHere } from "./health-guide";
import { NO_CUT } from "./HealthIssues";

/** The areas only the background checks look at. Backups have a row of their own. */
const AREAS: readonly { area: number; label: LocaleKey; icon: LucideIcon }[] = [
  { area: 5, label: "ux.l2a.health.area.storage", icon: HardDrive },
  { area: 3, label: "ux.l2a.health.area.engines", icon: Activity },
  { area: 9, label: "ux.l2a.health.area.memory", icon: Brain },
];
const ENGINE_TONE: Readonly<Record<EngineHealthRow["state"], Tone | undefined>> = { ready: "ok", checking: undefined, "signed-out": "bad", off: "bad", missing: "bad", limit: "warn" };

/** "Fuigo 1.0.39 · Flux Router" with the version the server read from the install receipt; never a pinned number. */
export function fuigoCardTitle(version: string | null | undefined): string {
  const bare = version?.replace(/^fuigo\s+/i, "").trim();
  return bare ? t("ux.l2a.health.fluxCardVersion", { version: bare }) : t("ux.l2a.health.fluxCard");
}

/** The word at the right of a row. An all-good word is drawn only while it is known, and then with its tick. */
function word(tone: Tone | undefined, text: string): ReactNode {
  return <Badge tone={tone} icon={tone === "ok" ? Check : undefined}>{text}</Badge>;
}

export interface HealthPanelProps {
  answer: EngineHealthAnswer | null;
  folds: readonly HealthFold<HealthIssue>[];
  backup: BackupReading | null;
  /** The engines were just read, nothing is running and nothing changed since: a ready engine may carry its tick. */
  fresh: boolean;
  /** The background checks are complete and recent, so an area with nothing open is known to be normal. */
  covered: boolean;
  /** This computer runs no background checks (packaged Mac): the areas only they look at say so. */
  checksOff: boolean;
  /** The health checks could not be read: only what was read before is shown, with its age and no state words. */
  lastRead: string | null;
  /** When the background checks last ran, where the answer above does not say it. */
  time: string | null;
  tiles: boolean;
}

export function HealthPanel({ answer, folds, backup, fresh, covered, checksOff, lastRead, time, tiles }: HealthPanelProps) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const [othersOpen, setOthersOpen] = useState(false);
  const titleId = useId();
  const primaryId = answer ? answer.defaultId !== undefined ? answer.defaultId : answer.primary?.id ?? null : null;
  const engines = answer?.engines ?? [];
  const others = otherEngines(engines, primaryId);
  const openEngines = settingsPagesHere(desktop) ? () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" }) : undefined;
  const botsOf = (n: number | undefined) => (n ? n === 1 ? t("ux.l2a.health.botsOne") : t("ux.l2a.health.botsMany", { n }) : undefined);

  const engineBadge = (row: EngineHealthRow): ReactNode => {
    if (lastRead) return undefined;
    return word(row.state === "ready" && !fresh ? undefined : ENGINE_TONE[row.state], engineStateWord(row));
  };
  const fluxBadge = (): ReactNode => {
    if (!answer || lastRead) return undefined;
    const fuigo = engines.find((row) => row.fuigo && (row.state === "missing" || row.state === "off"));
    if (fuigo && engineInUse(fuigo, primaryId)) return engineBadge(fuigo);
    // Every finding about the key, the allowance or its end date shows here too.
    const found = fluxFindings(answer.flux, answer.fluxInfo, desktop === true, Date.now());
    if (found.length > 0) return found.some((finding) => finding.level === "act") ? word("bad", t("ux.l2a.health.area.act")) : word("warn", t("ux.l2a.health.area.watch"));
    // A Fuigo nobody uses is no trouble: its state is said without a colour.
    if (fuigo) return word(undefined, engineStateWord(fuigo));
    return answer.flux === "ok" && answer.fluxInfo && fresh ? word("ok", t("ux.l2a.health.word.working")) : undefined;
  };
  /** Something open in this area, in its colour. */
  const openBadge = (area: number): ReactNode => {
    const level = strongestHealthLevel(folds.filter((fold) => checkArea(fold.titleKey) === area));
    return level === "act" ? word("bad", t("ux.l2a.health.area.act")) : level === "watch" ? word("warn", t("ux.l2a.health.area.watch")) : undefined;
  };
  const areaBadge = (area: number): ReactNode => {
    const open = openBadge(area);
    if (open || lastRead || checksOff) return open;
    if (covered) return folds.some((fold) => checkArea(fold.titleKey) === area) ? undefined : word("ok", t("ux.l2a.health.word.normal"));
    return undefined;
  };
  const backupRow = (): ReactNode => {
    const open = openBadge(4);
    if (!open && !backup) return null;
    // The finding above already says why; here is only the word. An open backup check speaks for itself there, so what
    // the desktop knows besides (a restore holds the schedule, a backup could not run) is said here.
    const hold = backup?.state === "look" || backup?.state === "paused";
    const known = open ? hold ? backup.line : undefined : backup?.state === "look" ? undefined : backup?.line;
    const badge = open ?? (backup?.state === "look" ? word("warn", t("ux.l2a.health.area.watch")) : backup?.state === "onTime" ? word("ok", t("ux.l2a.health.word.onTime")) : undefined);
    return <Row key="backups" wrap lead={<Lead icon={DatabaseBackup} />} title={t("ux.l2a.health.area.backups")} meta={known} trail={badge}
      actions={backup?.state === "off" && settingsPagesHere(desktop) && <Button className="lk-small" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "backups" })}>{t("ux.face-g6c.health.turnOn")}</Button>} />;
  };
  const problems = state.routineRuns.filter(isUnseenRoutineProblem).length;

  const rows = <>
    {(answer || !lastRead) && <Row key="fuigo" wrap lead={<FuigoMark size={20} />} title={<>{fuigoCardTitle(answer?.fuigoVersion)} <FluxMark className="inline-block align-middle" /></>} meta={answer ? fluxPanelLine(answer.flux, answer.fluxInfo) : t("ux.l2a.health.flux.checking")} trail={fluxBadge()} />}
    {usedEngines(engines, primaryId).map((row) => <Row key={`engine:${row.id}`} wrap lead={<Lead icon={Cpu} />} title={row.label} meta={botsOf(row.usedBy)} trail={engineBadge(row)} />)}
    {state.routinesLoaded === true && <Row key="routines" wrap lead={<Lead icon={CalendarDays} />} title={t("ux.l2a.door.routines")}
      meta={problems ? t("ux.l2a.health.routinesLook", { n: problems }) : t("ux.l2a.health.routinesOk")} trail={problems ? word("warn", t("ux.l2a.health.area.watch")) : undefined} />}
    {backupRow()}
    {AREAS.map(({ area, label, icon }) => {
      const badge = areaBadge(area);
      return badge && <Row key={`area:${area}`} wrap lead={<Lead icon={icon} />} title={t(label)} trail={badge} />;
    })}
    {others.length > 0 && <Row key="others" wrap lead={<Lead icon={Cpu} />} title={t("ux.l2a.health.others")} meta={t("ux.l2a.health.othersMeta", { n: others.length })} expanded={othersOpen} onOpen={() => setOthersOpen(!othersOpen)} />}
  </>;
  // Engines no bot uses: their state in words, and the row itself opens Engines; never a dot, never red.
  const otherRows = othersOpen && others.length > 0 && <Rows label={t("ux.l2a.health.others")} tiles={tiles}>
    {others.map((row) => <Row key={row.id} wrap title={row.label} meta={engineStateWord(row)} onOpen={row.state !== "ready" && row.state !== "checking" ? openEngines : undefined} />)}
  </Rows>;

  const title = lastRead ? t("ux.l2a.health.lastRead", { age: lastRead }) : t("ux.l2a.health.checked");
  const when = time && <span className="lk-meta">{time}</span>;
  if (!tiles) return <Card title={title} aside={when} className={NO_CUT}><Rows>{rows}</Rows>{otherRows}</Card>;
  return <section aria-labelledby={titleId} className={`flex min-w-0 flex-col gap-3 ${NO_CUT}`}>
    <div className="flex flex-wrap items-center justify-between gap-x-3 [&_.lk-sub]:px-1 [&_.lk-sub]:pb-0"><div id={titleId}><CardSubhead>{title}</CardSubhead></div>{when}</div>
    <Rows tiles>{rows}</Rows>
    {otherRows}
  </section>;
}
