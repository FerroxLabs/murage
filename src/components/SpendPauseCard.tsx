// SPDX-License-Identifier: AGPL-3.0-or-later
import { activeWorkThread } from "@/lib/shared-teams";
import { useMonthReading, type NoticeMonth } from "./today/MonthCard";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PlanWithRoomChoice } from "./PlanWithRoomChoice";
import { api, useStore, visibleNotificationThread, type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import { opensPurchasePages } from "@/lib/native-shell";
import { actionReason } from "@/lib/use-action";
import { pauseActions, pauseLines } from "@/lib/spend-pause";
import type { SpendPauseStatus } from "../../shared/spend-pause";

const secondary = "min-h-11 rounded-lg border border-hairline/50 px-3 py-2 text-[13px] text-ink hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const primary = "min-h-11 rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";

const noticeKey = "murage.fluxNoticeMonth";
let shownMonth = "";

function MonthlyNotice({ month, resetsAt }: NoticeMonth) {
  const marker = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (visible) {
      let timer: ReturnType<typeof setTimeout>;
      const expire = () => {
        const left = resetsAt - Date.now();
        if (left <= 0) setVisible(false);
        else timer = setTimeout(expire, Math.min(left, 2_147_483_647));
      };
      expire();
      return () => clearTimeout(timer);
    }
    const node = marker.current;
    if (!node || month <= shownMonth) return;
    let inView = false;
    const show = () => {
      if (!inView || !node.isConnected || node.closest("[inert]") || document.hidden || !document.hasFocus() || Date.now() >= resetsAt || month <= shownMonth) return;
      try {
        if (month <= (localStorage.getItem(noticeKey) ?? "")) return;
        localStorage.setItem(noticeKey, month);
      } catch { /* Keep one notice per window if storage is blocked. */ }
      shownMonth = month;
      setVisible(true);
    };
    const observer = new IntersectionObserver(entries => {
      inView = entries[entries.length - 1]!.isIntersecting;
      show();
    });
    observer.observe(node);
    // Cloud keeps the desktop laid out, so uncovering it need not change intersection.
    const desktop = node.closest("[data-app-under-cloud]");
    const cover = new MutationObserver(show);
    if (desktop) cover.observe(desktop, { attributeFilter: ["inert"] });
    window.addEventListener("focus", show);
    document.addEventListener("visibilitychange", show);
    return () => {
      inView = false;
      observer.disconnect();
      cover.disconnect();
      window.removeEventListener("focus", show);
      document.removeEventListener("visibilitychange", show);
    };
  }, [month, resetsAt, visible]);
  if (!visible) return <div ref={marker} />;
  return <div role="status" className="flex items-center justify-between gap-2 text-[13px] text-ink">
    {t("spend.monthlyNotice")}
    <button type="button" className={secondary} onClick={() => setVisible(false)}>{t("ux.l2c.pause.capabilityOff.ok")}</button>
  </div>;
}

/** One obvious next action; a check always keeps the card until the server
 * actually clears its holds. All links use our fixed owner destination. */
export function SpendPauseCard({ status, onOpenUsage, onRefresh, noticeMonth, plan }: { plan?: ReactNode; noticeMonth?: NoticeMonth; status: SpendPauseStatus | null; onOpenUsage: () => void; onRefresh: () => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  if (!status || (!status.held.length && !status.headsUpOnlyNotice)) return noticeMonth ? <MonthlyNotice key={noticeMonth.month} {...noticeMonth} /> : null;
  const act = async (path: string) => {
    if (pending) return;
    setPending(true); setError("");
    try { await api(path, { method: "POST", body: "{}" }); onRefresh(); }
    catch (e) { setError(actionReason(e, t("ux.l2c.headsUp.leaveFailed"))); }
    finally { setPending(false); }
  };
  // A global hold is shown once, rather than once per configured credential.
  const account = status.held.find(row => row.credentialId === "account");
  const rows = status.held.filter(row => !account || row === account || JSON.stringify(row.holds) !== JSON.stringify(account.holds));
  return <div data-spend-pause role="status" className="rounded-xl border border-warning/30 bg-warning/[0.06] p-3 text-[13px]">
    {status.headsUpOnlyNotice && <div>
      <p className="font-medium text-ink">{t("ux.l2c.pause.capabilityOff.title")}</p>
      <p className="mt-1 text-ink-secondary">{t("ux.l2c.pause.capabilityOff.body")}</p>
      <button type="button" className={secondary} disabled={pending} onClick={() => void act("/api/spend/notice/dismiss")}>{t("ux.l2c.pause.capabilityOff.ok")}</button>
    </div>}
    {rows.map((row, index) => {
      const actions = pauseActions(row.holds);
      return <div key={row.credentialId} className="my-1">
        {pauseLines(row.holds, status.limitUsd, row.botName, row.emailOnly).map((line, i) => <p key={i} className={i === 0 ? "font-medium text-ink" : "mt-1 text-ink-secondary"}>{line}</p>)}
        {!row.emailOnly && <p className="mt-1 text-ink-secondary">{t("ux.l2c.pause.waiting")}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {actions.includes("raise") && <button type="button" className={index === 0 ? primary : secondary} onClick={onOpenUsage}>{t("ux.l2c.pause.raise")}</button>}
          {index === 0 && plan}
          <button type="button" className={index === 0 && actions[0] === "check" ? primary : secondary} disabled={pending} onClick={() => void act("/api/spend/check")}>{t(pending ? "common.checking" : "ux.l2c.pause.check")}</button>
          {opensPurchasePages() && actions.includes("openFlux") && <a className={secondary} href="https://fluxrouter.ai" target="_blank" rel="noreferrer">{t("ux.l2c.pause.openFlux")}</a>}
        </div>
      </div>;
    })}
    {error && <p role="alert" className="mt-2 text-danger">{error}</p>}
  </div>;
}

/** The one place a chat stopped at the monthly limit can move to a plan: inside that chat, while it is on screen.
 *  Today writes to a bot through the same composer and shows no chat, so it has no plan button. */
function PlanForChat({ bot }: { bot: Bot }) {
  const [open, setOpen] = useState(false);
  if (visibleNotificationThread(useStore().state) !== bot.threadId) return null;
  return <>
    <button type="button" className={secondary} onClick={() => setOpen(true)}>{t("ux.l2c.warnings.usePlan", { name: bot.name })}</button>
    {open && <PlanWithRoomChoice bot={bot} onClose={() => setOpen(false)} />}
  </>;
}

/** The composer shows only holds on its current billing credential. */
export function ComposerSpendPause({ bot, model, connectionId, onOpenUsage }: { bot?: Parameters<typeof activeWorkThread>[0] | Bot; model: string; connectionId?: string; onOpenUsage(): void }) {
  const { pause, refresh, noticeMonth } = useMonthReading();
  const credentialId = connectionId && connectionId !== "legacy-flux" ? `bank:${connectionId}` : /^flux(?:-|::)/.test(model) || connectionId === "legacy-flux" ? "account" : null;
  const held = credentialId ? pause?.held.filter(row => row.credentialId === credentialId) ?? [] : [];
  const plan = bot && "id" in bot && held.some(row => row.holds.some(hold => hold.kind === "limit")) && <PlanForChat key={`${bot.id}:${bot.threadId}`} bot={bot} />;
  return <SpendPauseCard plan={plan} noticeMonth={bot && activeWorkThread(bot) ? undefined : noticeMonth} status={pause && held.length ? { ...pause, held, headsUpOnlyNotice: false } : null} onOpenUsage={onOpenUsage} onRefresh={refresh} />;
}
