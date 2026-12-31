// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { localeCode, t } from "@/lib/i18n";
import { showComputerNotice } from "@/lib/notify";
import { planWindowLabel } from "@/lib/plan-usage-view";
import { formatDollars } from "@/lib/spend-meter";
import { chatTitle } from "@/lib/all-chats";
import { api, openNotificationTarget, useStore, visibleNotificationThread } from "@/state/store";
import { quietHoursActive } from "../../shared/notification-preferences";
import type { LimitWarning, LimitWarningBatch, LimitWarningPreferences, StoppedLimitChat } from "../../shared/limit-warnings";
import { FluxMark, PresetProviderMark } from "./ProviderIcons";
import { Button, IconButton } from "./ui/Button";

function noticeTitle(notice: LimitWarning): string {
  if (notice.kind === "flux") return t(notice.threshold === 100 ? "ux.l2c.warnings.fluxReached" : "ux.l2c.warnings.fluxClose");
  return t(notice.threshold === 100 ? "ux.l2c.warnings.planReached" : "ux.l2c.warnings.planClose", { plan: notice.provider });
}

function noticeLine(notice: LimitWarning): string {
  if (notice.kind === "flux") return [
    t("ux.l2c.warnings.fluxUsed", { spent: formatDollars(notice.spentUsd), limit: formatDollars(notice.limitUsd) }),
    notice.stopped ? t("ux.l2c.warnings.stopped") : notice.willPause && (notice.threshold === 95 || notice.threshold === 90) ? t("ux.l2c.warnings.almost") : "",
  ].filter(Boolean).join(" ");
  const used = notice.usedPercent === null ? "" : `${planWindowLabel(notice)} · ${t("settings.l6.usage.plan.used", { percent: Math.floor(notice.usedPercent) })}`;
  const starts = notice.resetsAt === null ? t("settings.l6.usage.plan.resetUnknown") : t("ux.l2c.warnings.planReset", {
    time: new Intl.DateTimeFormat(localeCode(), { dateStyle: "medium", timeStyle: "short" }).format(notice.resetsAt),
  });
  return [used, starts].filter(Boolean).join(" ");
}

const required = (notice: LimitWarning) => notice.kind === "flux" && notice.stopped;
const chatOf = (notice: LimitWarning) => notice.kind === "flux" ? notice.chat : undefined;
const hasWindowFocus = () => document.hasFocus() && document.visibilityState === "visible";
const liveWarning = (notice: LimitWarning, preferences: LimitWarningPreferences | undefined, limit: number | null): boolean =>
  (required(notice) || preferences?.enabled === true) && (notice.kind !== "flux" || notice.limitUsd === limit) &&
  (notice.resetsAt === null || notice.resetsAt > Date.now());

export function LimitNotices() {
  const { state, dispatch } = useStore();
  const [notices, setNotices] = useState<LimitWarning[]>([]);
  const [focused, setFocused] = useState(false);
  const [windowFocused, setWindowFocused] = useState(hasWindowFocus);
  const outsideFocus = useRef<HTMLElement | null>(null);
  const prefs = state.config?.spend?.warnings;
  const limit = state.config?.spend?.monthlyLimitUsd ?? null;
  const fluxKey = state.config?.spend?.keyFingerprint ?? null;
  /** The Flux key this window knew when it last asked. */
  const [readKey, setReadKey] = useState<string | null>(null);
  const latest = useRef({ prefs, limit, fluxKey, notifications: state.config?.notifications });
  latest.current = { prefs, limit, fluxKey, notifications: state.config?.notifications };
  const furtherRead = useRef<() => void>(() => {});
  const openUsage = useCallback((anchor: string) => dispatch({ type: "toggleAppSettings", open: true, section: "usage", anchor }), [dispatch]);

  useEffect(() => {
    let mounted = true;
    let pending = false;
    let again = false;
    let account: string | null | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const asked = latest.current;
      if (!mounted || !asked.prefs) return;
      if (pending) { again = true; return; }
      pending = true;
      try {
        const batch: LimitWarningBatch = await api("/api/spend/warnings", {
          method: "POST", body: JSON.stringify({ limitUsd: asked.limit, ...asked.prefs, focused: hasWindowFocus() }),
        }, undefined, undefined, () => mounted);
        if (!mounted) return;
        const { prefs, limit, notifications } = latest.current;
        const live = (warning: LimitWarning) => liveWarning(warning, batch.preferences.enabled ? prefs : undefined, limit);
        const arrived = batch.notices.filter(live);
        const otherAccount = account !== undefined && account !== batch.fluxAccount;
        account = batch.fluxAccount;
        setReadKey(asked.fluxKey);
        setNotices(previous => {
          const keep = previous.filter(warning => {
            if (otherAccount && warning.kind === "flux") return false;
            if (!live(warning) || !required(warning)) return live(warning);
            const chat = chatOf(warning);
            return batch.stopped?.limitUsd === limit && batch.stopped.resetsAt === warning.resetsAt && (!chat || batch.stopped.chats.includes(chat.threadId));
          });
          if (!arrived.length) return keep.length === previous.length ? previous : keep;
          // New early warnings take the place of old ones. Each stopped chat keeps its own notice; a chat's says all the general one did.
          return [...arrived, ...keep.filter(warning => required(warning) && (chatOf(warning) || !arrived.some(required)))];
        });
        const banners = batch.computer.filter(live);
        if (banners.length && !quietHoursActive(notifications, new Date())) {
          const title = notifications?.previewContent === false ? t("ux.l2c.warnings.title")
            : banners.length === 1 ? noticeTitle(banners[0]!) : t("ux.l2c.warnings.several");
          showComputerNotice({ title,
            body: t("ux.l2c.warnings.computerBody") }, "murage:limit-warning",
          () => openUsage(banners.some(warning => warning.kind === "flux") ? "spend-limit-heading" : "plan-usage-heading"));
        }
      } catch {
        // A sleeping or reconnecting computer tries again on the next poll.
      } finally {
        pending = false;
        if (again) { again = false; void poll(); }
      }
    };
    const request = () => {
      clearTimeout(timer);
      timer = setTimeout(poll, 0);
    };
    const focusChanged = () => {
      setWindowFocused(hasWindowFocus());
      request();
    };
    furtherRead.current = request;
    request();
    const interval = setInterval(() => void poll(), 60_000);
    window.addEventListener("focus", focusChanged);
    window.addEventListener("blur", focusChanged);
    document.addEventListener("visibilitychange", focusChanged);
    window.addEventListener("murage-spend-refresh", request);
    return () => {
      mounted = false;
      clearTimeout(timer);
      clearInterval(interval);
      window.removeEventListener("focus", focusChanged);
      window.removeEventListener("blur", focusChanged);
      document.removeEventListener("visibilitychange", focusChanged);
      window.removeEventListener("murage-spend-refresh", request);
    };
  }, [openUsage]);

  useEffect(() => { furtherRead.current(); }, [prefs?.enabled, prefs?.thresholds, limit, fluxKey, state.config?.spend?.pauseFingerprint]);

  // After a Flux key change a Flux note waits for an answer read under the new key, like the monthly figure does.
  const showing = notices.filter(warning => liveWarning(warning, prefs, limit) && (warning.kind !== "flux" || readKey === fluxKey));
  const stop = showing.find(required);
  const first = stop ?? showing[0];
  const flux = showing.some(warning => warning.kind === "flux");
  const chats = showing.map(chatOf).filter(chat => chat !== undefined);
  const onScreen = visibleNotificationThread(state);
  useEffect(() => {
    if (!notices.length || focused || !windowFocused) return;
    const timer = setTimeout(() => setNotices(previous => previous.filter(required)), 14_000);
    return () => clearTimeout(timer);
  }, [notices, focused, windowFocused]);
  const dismiss = () => {
    setNotices([]);
    setFocused(false);
    outsideFocus.current?.focus();
  };
  const visit = (anchor: string) => {
    openUsage(anchor);
    setNotices([]);
    setFocused(false);
  };
  const openChat = (chat: StoppedLimitChat) => {
    openNotificationTarget(dispatch, chat, state);
    setNotices(previous => previous.filter(warning => chatOf(warning)?.threadId !== chat.threadId));
    setFocused(false);
  };

  return first ? <aside data-limit-notice="" className={`fixed end-4 bottom-14 z-[70] max-h-[min(55vh,32rem)] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border bg-card p-4 text-[13px] text-ink shadow-xl ${stop ? "border-warning/60" : "border-hairline"}`}
      onFocus={event => {
        if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget instanceof HTMLElement) outsideFocus.current = event.relatedTarget;
        setFocused(true);
      }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
      onKeyDown={event => { if (event.key === "Escape" && !stop) { event.stopPropagation(); dismiss(); } }}>
      <div className="flex items-start gap-2">
        <span aria-hidden="true" className="mt-1 shrink-0">{first.kind === "flux" ? <FluxMark className="size-5" />
          : <PresetProviderMark preset={first.provider === "Claude" ? "anthropic" : "openai"} size={20} />}</span>
        <div role={stop ? "alert" : "status"} className="min-w-0 flex-1">
          <h2 className="font-semibold">{noticeTitle(first)}</h2>
          <p className="mt-1 break-words leading-relaxed text-ink-secondary">{noticeLine(first)}</p>
          {showing.filter(warning => !required(warning) && warning !== first).map((warning, index) => <p key={index} className="mt-2 break-words leading-relaxed text-ink-secondary">
            <strong className="text-ink">{noticeTitle(warning)}</strong> {noticeLine(warning)}
          </p>)}
          {chats.length === 1 && <p className="mt-2 break-words leading-relaxed">{t("ux.l2c.warnings.chatStopped", { chat: chatTitle(chats[0]!.title), name: chats[0]!.botName })}</p>}
          {chats.length > 1 && <details className="mt-2">
            <summary className="min-h-11 cursor-pointer py-2 font-medium">{t("ux.l2c.warnings.chatsStopped", { count: chats.length })}</summary>
            <ul>{chats.map(chat => <li key={chat.threadId}>
              <button type="button" className="min-h-11 w-full break-words rounded-lg py-2 text-start text-ink underline hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                onClick={() => openChat(chat)}>{[chatTitle(chat.title), chat.botName].join(" · ")}</button>
            </li>)}</ul>
          </details>}
        </div>
        {!stop && <IconButton icon={X} name={t("projects.dialog.close")} onClick={dismiss} />}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {flux && <Button kind="primary" onClick={() => visit("spend-limit-heading")}>{t("ux.l2c.pause.raise")}</Button>}
        {chats.length === 1 && chats[0]!.threadId !== onScreen && <Button onClick={() => openChat(chats[0]!)}>{t("ux.l2c.warnings.openChat")}</Button>}
        {stop ? <Button kind="quiet" onClick={dismiss}>{t("ux.l2c.warnings.wait")}</Button>
          : <Button onClick={() => visit(flux ? "spend-limit-heading" : "plan-usage-heading")}>{t("ux.l2c.warnings.usage")}</Button>}
      </div>
    </aside> : null;
}
