// App settings → Usage: what every bot has used, in plain numbers, and what
// memory learning has read and written this month against its limit. Bot
// figures are banked per settled turn on each task (server/store.ts
// addTaskUsage) into a bucket per local calendar month, read here for this month; the learning figures are the memory
// ledger's own (status.learning.ceiling). Tokens only.
import { useEffect, useState } from "react";
import { api, useStore } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { ActionButton } from "./ActionButton";
import { Card } from "./SettingsPrimitives";
import { PlanUsageCard } from "./PlanUsageCard";
import { Anchor } from "./SettingsAnchor";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { usageMonthKey } from "../../shared/usage-month";
import type { LocaleKey } from "@/locales";
import { useAction } from "@/lib/use-action";
import { learningConnectionLabel } from "@/lib/memory-learning";
import { LEARNING_LIMIT_ANCHOR, ceilingPercent, readLine, writtenLine } from "@/lib/learning-limit";
import { formatTokens, monthCountingStart, monthUsageRows, usageCsv } from "@/lib/usage";
import { monthRoutineUsage } from "@/lib/usage-routines";
import { SpendLimitCard } from "./SpendLimitCard";
import { useDesktopSurface } from "@/lib/use-surface";

export { usageCsv };
import type { LearningCeilingStatus } from "../../shared/memory-learning-contract";

const button = "min-h-10 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";

/** One bar: the label, the percent, and the fill. */
function LimitBar({ label, used, limit }: { label: string; used: number; limit: number }) {
  const percent = ceilingPercent(used, limit);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-3 text-[13px] text-ink-secondary">
        <span>{label}</span>
        <span className="tabular-nums">{percent}%</span>
      </div>
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="meter-track h-2 overflow-hidden rounded">
        <div className="h-full bg-accent" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

type MonthTokens = { input: number; output: number; cachedInput?: number };

/** The table shows new tokens once any engine reported a cache split (upstream #1878). */
export function monthTokensLabelKey(rows: ReadonlyArray<MonthTokens>): "settings.l6.usage.colNewTokens" | "settings.l6.usage.colTokens" {
  return rows.some((r) => typeof r.cachedInput === "number") ? "settings.l6.usage.colNewTokens" : "settings.l6.usage.colTokens";
}

/** What the new-token total leaves out, and everything that went through the model. Null with nothing cached. */
export function monthCacheNote(rows: ReadonlyArray<MonthTokens>): { cached: number; total: number } | null {
  let cached = 0, total = 0;
  for (const r of rows) {
    cached += typeof r.cachedInput === "number" ? Math.min(Math.max(0, r.cachedInput), r.input) : 0;
    total += r.input + r.output;
  }
  return cached > 0 ? { cached, total } : null;
}

const detail = (input: number, output: number, cached?: number) =>
  `${formatTokens(input)} in${typeof cached === "number" ? ` (${formatTokens(Math.min(cached, input))} cached)` : ""} \u00b7 ${formatTokens(output)} out`;

/** This month by bot (usage.by-bot): replies and tokens per bot, with the CSV export. */
interface UsageTableProps {
  payer?: (botId: string) => string;
  advanced?: boolean;
}

export function UsageByBotCard({ payer, advanced = false }: UsageTableProps = {}) {
  const { state } = useStore();
  const shown = state.bots.filter((b) => !b.hidden);
  const rows = monthUsageRows(shown);
  const total = rows.reduce((sum, r) => ({ replies: sum.replies + r.replies, tokens: sum.tokens + r.tokens }), { replies: 0, tokens: 0 });
  const [all, setAll] = useState(false);
  const tokensVisible = !payer || advanced;
  if (payer) rows.sort((a, b) => b.replies - a.replies);
  const visible = payer && !all ? rows.slice(0, 5) : rows;
  const columns = `grid items-center gap-x-3 ${tokensVisible
    ? payer ? "grid-cols-[minmax(0,1.25fr)_auto_minmax(0,1fr)_auto]" : "grid-cols-[minmax(0,1fr)_auto_auto]"
    : "grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"}`;
  const countingFrom = monthCountingStart(rows);
  const cacheNote = monthCacheNote(rows);
  const exportCsv = useAction(
    async () => {
      const csv = usageCsv(rows.map((row) => ({ name: row.bot.name, replies: row.replies, tokens: row.tokens })));
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = "usage-this-month.csv";
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    },
    { idle: t("settings.l6.usage.export"), pending: t("settings.l6.usage.exporting"), success: t("settings.l6.usage.exported"), failure: t("settings.l6.usage.exportFailed") },
  );

  return (
      <Card title={payer ? sw("settings.usagePage.byBot") : t("settings.l6.usage.byBot")} subtitle={t("settings.l6.usage.byBotHint")}>
        {rows.length === 0 ? (
          <div className="text-[13px] text-ink-secondary">{t("settings.l6.usage.empty")}</div>
        ) : (
          <div className="flex flex-col">
            <div className="mb-2 flex justify-end">
              <ActionButton data-setting-control="usage-heading" action={exportCsv} className={button}>{t("settings.l6.usage.export")}</ActionButton>
            </div>
            <div className={`${columns} border-b border-hairline/40 pb-2 text-[11.5px] font-medium text-ink-secondary`}>
              <span>{t("settings.l6.usage.colBot")}</span>
              <span className="text-right">{t("settings.l6.usage.colReplies")}</span>
              {payer && <span className="text-right">{sw("settings.usagePage.paidToday")}</span>}
              {tokensVisible && <span className="text-right">{t(monthTokensLabelKey(rows))}</span>}
            </div>
            {visible.map(({ bot, replies, tokens, input, output, cachedInput }) => (
              <div key={bot.id} className={`${columns} border-b border-hairline/20 py-2 text-[13px]`}>
                <span className="flex min-w-0 items-center gap-2 text-ink">
                  <BotAvatar bot={bot} state="idle" size={22} animated={false} />
                  <span className="truncate">{bot.name}</span>
                </span>
                <span className="text-right tabular-nums text-ink-secondary">{replies}</span>
                {payer && <span className="break-words text-right text-ink-secondary">{payer(bot.id)}</span>}
                {tokensVisible && <span className="text-right tabular-nums text-ink" title={detail(input, output, cachedInput)}>
                  {formatTokens(tokens)}
                </span>}
              </div>
            ))}
            <div className={`${columns} pt-2.5 text-[13px] font-medium text-ink`}>
              <span>{t("settings.l6.usage.allBots")}</span>
              <span className="text-right tabular-nums">{total.replies}</span>
              {payer && <span />}
              {tokensVisible && <span className="text-right tabular-nums">{formatTokens(total.tokens)}</span>}
            </div>
            {payer && rows.length > 5 && <button type="button" className="lk-btn mt-3 self-start" data-kind="quiet" aria-expanded={all} onClick={() => setAll(!all)}>
              {sw(all ? "settings.usagePage.topFive" : "settings.usagePage.showBots", { n: rows.length })}
            </button>}
            {tokensVisible && cacheNote && (
              <div className="mt-3 text-[12px] leading-relaxed text-ink-secondary">
                {t("settings.l6.usage.cachedNote", { cached: formatTokens(cacheNote.cached), total: formatTokens(cacheNote.total) })}
              </div>
            )}
            {tokensVisible && countingFrom !== null && (
              <div className="mt-3 text-[12px] leading-relaxed text-ink-secondary">
                {t("settings.l6.usage.sinceNote", { date: new Date(countingFrom).toLocaleDateString(undefined, { month: "long", day: "numeric" }) })}
              </div>
            )}
          </div>
        )}
      </Card>
  );
}

/** This month by routine: a plain line when no routine ran this month (the card is never left out). */
export function UsageByRoutineCard({ payer, advanced = false }: UsageTableProps = {}) {
  const { state } = useStore();
  const shown = state.bots.filter((b) => !b.hidden);
  const now = Date.now();
  const rows = monthUsageRows(shown, now);
  const byRoutine = monthRoutineUsage(shown, now);
  const month = usageMonthKey(now);
  const title = payer ? sw("settings.usagePage.byRoutine") : t("settings.l6.usage.byRoutine");
  const columns = `grid items-center gap-x-3 ${!payer || advanced ? "grid-cols-[minmax(0,1.25fr)_auto_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"}`;
  if (!byRoutine) return <Card title={title}><p className="text-[13px] text-ink-secondary">{t("settings.usage.noRoutine")}</p></Card>;
  const source = (id: string, name: string | null) => {
    if (!payer || !id || name === null) return sw("settings.usagePage.varies");
    const labels = new Set(shown.filter((bot) => (bot.usageRoutineMonths?.[month]?.[id]?.replies ?? 0) > 0).map((bot) => payer(bot.id)));
    return labels.size === 1 ? [...labels][0] : sw("settings.usagePage.varies");
  };
  if (payer) byRoutine.rows.sort((a, b) => Number(a.name === null) - Number(b.name === null) || b.replies - a.replies);
  return (
    <Card title={title}>
      <div className="flex flex-col" data-usage-by-routine="">
        <div className={`${columns} border-b border-hairline/40 pb-2 text-[11.5px] font-medium text-ink-secondary`}>
          <span>{t("settings.l6.usage.colRoutine")}</span>
          <span className="text-right">{t("settings.l6.usage.colReplies")}</span>
          <span className="text-right">{payer ? sw("settings.usagePage.paidToday") : t(monthTokensLabelKey(rows))}
            {payer && advanced && <span className="block">{t(monthTokensLabelKey(rows))}</span>}
          </span>
        </div>
        {[...byRoutine.rows, { id: "", name: "", replies: byRoutine.rest.replies, tokens: byRoutine.rest.tokens }].map((row) => (
          <div key={row.id || "rest"} className={`${columns} border-b border-hairline/20 py-2 text-[13px] last:border-b-0`}>
            <span className={`break-words ${row.id ? "text-ink" : "text-ink-secondary"}`}>
              {row.id ? (row.name ?? t("settings.l6.usage.otherRoutines")) : t("settings.l6.usage.notRoutine")}
            </span>
            <span className="text-right tabular-nums text-ink-secondary">{row.replies}</span>
            <span className="break-words text-right text-ink-secondary">
              {payer && source(row.id, row.name)}
              {(!payer || advanced) && <span className="block tabular-nums text-ink">{formatTokens(row.tokens)}</span>}
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** Memory learning this month (usage.learning): distinguish a pending read, a failed read and an unavailable surface. */
export function UsageLearningCard() {
  const { dispatch } = useStore();
  const desktop = useDesktopSurface();
  const [ceiling, setCeiling] = useState<LearningCeilingStatus | null>(null);
  const [connection, setConnection] = useState<string>("");
  const [readState, setReadState] = useState<"loading" | "ready" | "failed" | "unavailable">("loading");
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [readVersion, setReadVersion] = useState(0);
  const refresh = () => { setReadState("loading"); setReadVersion((version) => version + 1); };
  useEffect(() => {
    if (desktop === undefined) return;
    const controller = new AbortController();
    api(desktop ? "/api/memory/status" : "/api/memory/learning-usage", { signal: controller.signal })
      .then((status) => {
        const learning = (status as { learning?: { ceiling?: LearningCeilingStatus; connection?: { label?: string; source?: string } } } | null)?.learning;
        if (controller.signal.aborted) return;
        setCeiling(learning?.ceiling ?? null);
        setConnection(learning?.connection?.source && learning.connection.source !== "none" ? learningConnectionLabel(learning.connection.label ?? "") : "");
        setCheckedAt(learning?.ceiling ? Date.now() : null);
        setReadState(learning?.ceiling ? "ready" : "unavailable");
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        const status = (cause as { status?: number } | null)?.status;
        if (status === 403 || status === 404 || status === 410) {
          setCeiling(null);
          setConnection("");
          setCheckedAt(null);
          setReadState("unavailable");
        } else {
          // A failed refresh leaves the last successful snapshot and its timestamp visible.
          setReadState("failed");
        }
      });
    return () => controller.abort();
  }, [readVersion, desktop]);

  return (
    <Card title={t("settings.l6.usage.learningTitle")}>
      {readState === "loading" && <p role="status" className="text-[13px] text-ink-secondary">{t("memoryPage.loading")}</p>}
      {readState === "failed" && <div role="alert" className="space-y-1 text-[13px] text-ink-secondary">
        <p>{t("settings.usage.learningLoadFailed" as LocaleKey)}</p>
        {ceiling && checkedAt !== null && <p>{t("settings.usage.learningStale" as LocaleKey, { time: new Date(checkedAt).toLocaleString() })}</p>}
      </div>}
      {readState === "unavailable" && <p className="text-[13px] text-ink-secondary">{t("settings.usage.learningUnavailable" as LocaleKey)}</p>}
      {ceiling && (
        <div className="flex flex-col gap-3">
          <LimitBar label={readLine(ceiling)} used={ceiling.inputUsed} limit={ceiling.input} />
          <LimitBar label={writtenLine(ceiling)} used={ceiling.outputUsed} limit={ceiling.output} />
          {ceiling.paused && <div className="text-[13px] text-ink">{t("settings.l6.usage.paused")}</div>}
          <div className="text-[13px] leading-relaxed text-ink-secondary">
            {connection ? `${t("settings.l6.usage.runsOn", { connection })} ` : ""}{t("settings.l6.usage.guard")}
          </div>
          {desktop === true && <div>
            <button
              type="button"
              className="text-[13px] text-accent underline hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
              data-setting-control="usage-learning-heading"
              onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage", anchor: LEARNING_LIMIT_ANCHOR })}
            >
              {t("settings.l6.usage.changeLimit")}
            </button>
          </div>}
        </div>
      )}
      {readState !== "unavailable" && <button type="button" className={`${button} mt-3 min-h-11`} disabled={readState === "loading"} onClick={refresh}>
        {t(readState === "failed" ? "providerError.retry" : "memoryPage.refresh")}
      </button>}
    </Card>
  );
}

export function UsageSection() {
  return (
    <>
      <SpendLimitCard />
      <PlanUsageCard />
      <UsageByBotCard />
      <UsageByRoutineCard />
      <Anchor id="usage-learning-heading"><UsageLearningCard /></Anchor>
    </>
  );
}
