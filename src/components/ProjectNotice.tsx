// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, CircleAlert, Clock, Info, Loader2, Monitor } from "lucide-react";
import type { Message } from "@/state/store";
import { localeCode, t } from "@/lib/i18n";
import type { ProjectBudget, ProjectRead, ProjectResult } from "@/lib/project-client";
import { projectClient, refreshProject } from "@/lib/use-project";
import { knownComputer } from "@/lib/surface";
import { useDesktopSurface } from "@/lib/use-surface";

type Mark = NonNullable<Message["murage"]>;
type Ask = NonNullable<Mark["answered"]>;
type Props = { message: Message; groupId: string; project?: ProjectRead | null; onSettings?: (budget?: ProjectBudget) => void };
const prefix = "This project now uses the new layout. Your old board is listed under Threads";
const plain = prefix + " and your files are in one folder.";

// Older marks used the same offer for a trusted folder and one that still asked.
function layout(message: Message, mark: Mark) {
  if (mark.otherFolders !== undefined) return mark;
  const text = message.text?.replace(/ This project has a limit of \d+ min \(\d+ used\)\.$/, "");
  if (text === prefix + ", your files are in one folder, and the bots now work in the project folder without asking.") return { folderWorks: true, otherFolders: 0 };
  if (text === plain) return { folderWorks: false, otherFolders: 0 };
  const n = / your ([1-9]\d*) other folder/.exec(text ?? "")?.[1];
  if (n && text === plain + ` Bots can work in this folder and your ${n} other folder${n === "1" ? "" : "s"} without asking once you turn it on.`) return { otherFolders: Number(n) };
  return null;
}

const action = "min-h-9 rounded-[10px] px-3 text-[0.8125rem] font-medium text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus max-sm:min-h-11 max-sm:w-full";
function Card({ title, children, alert }: { title: string; children: ReactNode; alert?: boolean }) {
  return <section role="group" aria-label={title} className={`w-full max-w-[560px] rounded-[14px] border bg-card pt-3.5 pr-3.5 pb-3 pl-4 text-[0.8125rem]/[1.1875rem] text-ink-secondary max-sm:text-[0.875rem] ${alert ? "border-warning/45" : "border-hairline/60"}`}>
    {!alert && <div className="mb-1.5 flex items-center gap-1.5 text-[0.75rem]/4 font-semibold"><Info size={15} aria-hidden />{t("projectNotice.from")}</div>}
    <h3 role={alert ? "alert" : undefined} className="flex items-start gap-2 text-[0.875rem]/5 font-semibold text-ink max-sm:text-[0.9375rem]">{alert && <CircleAlert size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden />}{title}</h3>
    {children}
  </section>;
}

function Choices({ busy, error, buttons }: { busy: boolean; error?: string; buttons: [string, () => void][] }) {
  const desktop = useDesktopSurface() && knownComputer() !== false;
  return <div className="mt-3 flex flex-wrap items-center gap-2">
    {desktop === false ? <><Monitor size={16} aria-hidden />{t("projectNotice.computer")}</> : busy
      ? <span role="status" className="flex min-h-9 items-center gap-2"><Loader2 size={16} className="animate-spin" aria-hidden />{t("searchSettings.saving")}</span>
      : desktop && buttons.map(([label, click], i) => <button key={label} type="button" className={action + (i ? "" : " border border-hairline bg-raised/40")} onClick={click}>{label}</button>)}
    {error && <p role="alert" className="w-full text-ink">{error}</p>}
  </div>;
}

function Line({ title, children, onSettings, focus, paused }: { title: string; children?: ReactNode; onSettings?: () => void; focus?: boolean; paused?: boolean }) {
  const link = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (focus) link.current?.focus(); }, [focus]);
  const Icon = paused ? Clock : Check;
  return <div role="status" className="flex items-start gap-2 py-0.5 pl-1 text-[0.8125rem]/[1.1875rem] text-ink-secondary">
    <Icon aria-hidden size={16} className={`mt-0.5 shrink-0 ${paused ? "text-warning" : "text-success"}`} />
    <span><b className="font-semibold text-ink">{title}</b> {children} {onSettings && <button type="button" ref={link} className="text-ink underline underline-offset-2" onClick={() => onSettings()}>{t("projects.page.settings")}</button>}</span>
  </div>;
}

function problem(result: Extract<ProjectResult<unknown>, { ok: false }>) {
  if (result.body?.error === "This project is not open.") return t("projectNotice.closed");
  return result.status === 500 && result.body?.error === "Murage could not save this choice. Nothing was changed." ? t("projectNotice.failure") : result.reason;
}

function LayoutNote({ message, project, groupId, onSettings }: Props) {
  const mark = message.murage!;
  const facts = layout(message, mark);
  const [choice, setChoice] = useState<Ask>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const answer = mark.answered ?? choice;
  const folders = project?.workFolders;
  const count = (folders?.length ?? 0) - 1;
  const works = project ? project.folderWorks : facts?.folderWorks;
  const ask = project?.settings.workProfile === "ask";
  const profiles = Object.values(project?.settings.effectiveProfiles ?? {});
  const automatic = profiles.length > 0 && profiles.every(p => p === "auto-in-roots");
  const board = t("projectNotice.board");
  const work = project?.folderWorks === undefined || project.folderTrusted === undefined || !project.settings.workProfile ? null
    : ask ? t("projectNotice.ask") : !automatic ? t("projectNotice.folderSetting")
    : works ? t("projectNotice.auto") : !project.folderTrusted ? t("projectNotice.until") : t("projectNotice.folderSetting");
  async function save(next: Ask) {
    if (busy) return;
    setBusy(true); setError(undefined);
    const result = await projectClient.ask(groupId, next, next === "turn-on" ? folders : undefined);
    if (!result.ok) setError(problem(result));
    else setChoice(result.data.choice);
    setBusy(false);
    void refreshProject(groupId);
  }
  if (answer || !mark.ask) return <Line title={t("projectNotice.short")} focus={!!choice} onSettings={onSettings}>
    {board} {work}
  </Line>;
  const turnOn = mark.ask === "turn-on";
  const missing = turnOn && folders?.filter(folder => !folder.identity);
  if (missing && missing.length) return <Line title={t("projectNotice.short")}>
    {board} {t("memoryPage.connection.reasonFallback")} {missing.map(folder => <bdi className="block" key={folder.path}>{folder.path}</bdi>)}
  </Line>;
  const offer = facts && (turnOn ? ask && works && project?.folderTrusted && count > 0 && project.lifecycle === "open" && !project.closing : !facts.otherFolders);
  if (turnOn && facts && !offer && project) return <Line title={t("projectNotice.short")}>{board} {work}</Line>;
  const summary = turnOn ? count === 1 ? t("projectNotice.one") : t("projectNotice.other", { n: count }) : work;
  return <Card title={t("projectNotice.layout")}>
    <ul className="mt-2 space-y-1"><li className="flex items-start gap-2"><Check className="mt-0.5 shrink-0" size={15} aria-hidden />{board}</li></ul>
    {!!offer && <>
      {summary && <p className="mt-3 border-t border-hairline/40 pt-2.5 text-[0.84375rem]/5 font-medium text-ink">{summary}</p>}
      {turnOn && <ul className="mt-1 list-inside list-disc">{folders?.map(folder => <li key={folder.path}><bdi>{folder.path}</bdi></li>)}</ul>}
      <Choices busy={busy} error={error} buttons={turnOn
        ? [[t("projectNotice.asking"), () => save("keep-asking")], [t("projectNotice.work"), () => save("turn-on")]]
        : [[t("approveAll.caution.gotIt"), () => save("ok")], [works ? t("projectNotice.first") : t("projectNotice.always"), () => save("keep-asking")]]} />
      {!error && <p className="mt-2.5 text-[0.78125rem]/[1.125rem]">{t("projectNotice.hint", { settings: t("projects.page.settings") })}</p>}
    </>}
  </Card>;
}

const unit = { day: "Day", week: "Week", month: "Month", goal: "Goal" } as const;
export function limitLabel(b: ProjectBudget) {
  return b.period && b.maxWorkMinutes ? t(`projectNotice.${b.period}`, { n: b.maxWorkMinutes }) : "";
}

export function limitUsage(b: ProjectBudget) {
  return b.period && b.workMs !== undefined && b.maxWorkMinutes
    ? t("projectNotice.spoken", { used: Math.floor(b.workMs / 60000), max: b.maxWorkMinutes, when: t(`projectNotice.used${unit[b.period]}`) }) : "";
}

function LimitNote({ message, project, groupId, onSettings, hasCrossing }: Props & { hasCrossing?: boolean }) {
  const mark = message.murage!;
  const [choice, setChoice] = useState<"kept" | "removed" | "wait">();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const answer = choice ?? mark.state;
  const budget = project?.budgets.find(b => mark.budgetId ? b.id === mark.budgetId : b.period !== "goal");
  const goal = (budget?.period ?? mark.period) === "goal";
  const paused = project?.settings.runState === "paused";
  if (error && (!budget?.active || mark.crossing && (mark.periodStart !== budget.periodStart || mark.budgetRevision !== budget.revision))) return <p role="alert">{error}</p>;
  if (answer === "removed" || (project && !budget)) {
    const free = project && !project.budgets.some(b => b.active) && !paused && project.lifecycle === "open";
    return <Line title={t("projectNotice.removed")} onSettings={onSettings} focus={!!choice}>
      {goal && project?.goal?.state === "paused" ? t("projectNotice.goalPaused") : free && t("projectNotice.free")}
    </Line>;
  }
  if (!budget?.period || !budget.maxWorkMinutes || budget.workMs === undefined) return null;
  const { period, maxWorkMinutes: max, workMs } = budget;
  const used = Math.floor(workMs / 60000);
  const percent = workMs / (60000 * max) * 100;
  const limit = limitLabel(budget);
  const when = t(`projectNotice.used${unit[period]}`);
  const summary = t("projectNotice.usage", { limit, used });
  const tokenBound = budget.maxTokens != null && (budget.tokens ?? 0) / budget.maxTokens * 100 > percent;
  if (mark.crossing && mark.periodStart !== budget.periodStart) return <Line title={t("projectNotice.reset")} onSettings={onSettings}>{paused && t("projectNotice.resume")}</Line>;
  if (mark.crossing === "warned") return <Line title={tokenBound ? t("projectNotice.usageCap") : t(goal ? "projectNotice.goalWarning" : "projectNotice.warning", { n: Math.floor(percent) })} onSettings={onSettings}>{summary}</Line>;
  const reached = budget.active && budget.state === "paused";
  if (mark.crossing && !reached || hasCrossing || answer === "kept" && !reached || !budget.active) {
    return <Line title={answer === "kept" ? t("projectNotice.kept") : limit} onSettings={onSettings} focus={!!choice}>{answer === "kept" && summary}</Line>;
  }
  // Local midnight on the first may still be the previous month in UTC.
  const month = new Date((budget.periodStart ?? message.at) + 86400000);
  month.setUTCMonth(month.getUTCMonth() + 1, 1);
  const date = month.toLocaleDateString(localeCode(), { day: "numeric", month: "long", timeZone: "UTC" });
  const starts = t("projectNotice.again", { when: period === "week" ? t("projectNotice.monday") : period === "day" ? t("projectNotice.tomorrow") : date });
  if (choice === "wait" && reached) return <Line title={tokenBound ? t("projectNotice.usageCapReached") : goal ? t("projectNotice.goalReached") : paused ? t("projectNotice.paused") : t("projectNotice.reached")} onSettings={onSettings} focus paused>
    {!tokenBound && t("projectNotice.limitUsed", { limit })} {!goal && starts}
  </Line>;
  async function keep() {
    if (busy || !budget) return;
    setBusy(true); setError(undefined);
    const result = await projectClient.limit(groupId, "keep", budget);
    const refreshed = await refreshProject(groupId);
    if (!result.ok) setError(refreshed && (result.status === 409 || result.status === 404) ? t("projects.activity.changed") : problem(result));
    else setChoice(result.data.choice);
    setBusy(false);
  }
  const change: [string, () => void] = [t("memoryPage.limit.change"), () => onSettings?.(budget)];
  const title = reached ? tokenBound ? t("projectNotice.usageCapReached") : t(goal ? "projectNotice.goalReached" : "projectNotice.reached") : t(goal ? "projectNotice.goalLimit" : "projectNotice.limit");
  return <Card title={title} alert={reached}>
    <p className="mt-0.5">{reached ? goal ? project?.goal?.state === "paused" && t("projectNotice.goalPaused") : <>{paused && t("projectNotice.paused")} {starts} {paused && t("projectNotice.resume")}</>
      : <>{t("projectNotice.allowance", { limit })} {!goal && t("projectNotice.resetInfo")}</>}</p>
    <div role="progressbar" aria-label={title} aria-valuetext={limitUsage(budget)} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(used, max)} className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-raised">
      <div className={`h-full rounded-full ${reached ? "bg-warning" : "bg-ink-secondary"}`} style={{ width: Math.min(percent, 100) + "%" }} />
    </div>
    <div className="mt-1.5 flex flex-wrap justify-between gap-x-3 text-[0.78125rem]/[1.125rem] tabular-nums">
      <span>{workMs ? <><b className="font-semibold text-ink">{t("projectNotice.minutes", { used, max })}</b> {when}</> : t(`projectNotice.none${unit[period]}`)}</span>
      <span>{t("projectNotice.left", { n: Math.max(0, max - used) })}</span>
    </div>
    {budget.maxTokens != null && <p className="mt-1.5">{t("projectNotice.usageCapInfo", { n: budget.maxTokens.toLocaleString(localeCode()) })}</p>}
    <Choices busy={busy} error={error} buttons={reached
      ? [change, [t(`projectNotice.wait${unit[period]}`, { date }), () => setChoice("wait")]]
      : [[t("projectNotice.keep"), keep], change]} />
  </Card>;
}

export function ProjectNotice(props: Props & { hasCrossing?: boolean }) {
  const mark = props.message.murage!;
  return <div data-testid="murage-row" className="flex min-w-0 flex-col items-start gap-4 [overflow-wrap:anywhere]">
    {!mark.crossing && <LayoutNote {...props} />}
    {(mark.state || mark.crossing) && <LimitNote {...props} />}
  </div>;
}
