// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { readChromeSettings, useChromeOffer } from "@/lib/chrome-settings";
import { builtInBrowserEnabled } from "@/lib/feature-flags";
import { useOnCall } from "@/lib/call";
import { useOnline } from "@/lib/first-run";
import { usePageVisible } from "@/lib/page-visible";
import { useSettingsMode } from "@/lib/settings-mode";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useStore, viewedTaskBot } from "@/state/store";
import { offerUndo, UNDO_WINDOW_MS } from "@/lib/undo";
import { openHelper } from "@/lib/helper-actions";
import { eligible, pickHelper, silent, START_QUIET, type Helper, type HelperFacts } from "@/lib/helpers";
import { changeHelpers, localDay, useHelpersRecord } from "@/lib/helpers-record";

interface SlotProps {
  startedAt: number;
  desktop: boolean | undefined;
  approval: boolean;
  hidden: boolean;
  whatsNew: boolean;
}

// These surfaces include portals. Read their presence, never message or input text.
const update = '[data-testid="update-button"],[data-testid="update-indicator"],[data-testid="update-stale-notice"],[data-testid="update-popup"],[data-testid="update-card"]';
const announcement = "[data-announcement-card],[data-announcement-banner],[data-whats-new-card]";
const answer = '[data-answer-card]:not([hidden])';
const other = '[role="alert"]:not(:empty),[role="alertdialog"],[data-offline-band],[data-slow-band],[data-undo-toast],dialog[open],[aria-modal="true"]';
function surfaces() {
  return {
    update: !!document.querySelector(update),
    announcement: !!document.querySelector(announcement),
    answer: !!document.querySelector(answer),
    other: !!document.querySelector(other),
    unpaired: !!document.querySelector("[data-phone-unpaired]"),
    small: window.innerWidth < 900 || window.innerHeight < 760,
  };
}

function useSurfaces() {
  const [value, set] = useState(surfaces);
  useLayoutEffect(() => {
    const refresh = () => {
      const next = surfaces();
      set(old => old.update === next.update && old.announcement === next.announcement && old.other === next.other
        && old.answer === next.answer && old.unpaired === next.unpaired && old.small === next.small ? old : next);
    };
    const relevant = [update, announcement, answer, other, "[data-phone-unpaired]"].join(",");
    const observer = new MutationObserver(changes => {
      for (const change of changes) {
        if (change.type === "attributes" || (change.target as Element).matches?.('[role="alert"]')
          || [...change.addedNodes, ...change.removedNodes].some(n => n instanceof Element && (n.matches(relevant) || n.querySelector(relevant)))) {
          refresh();
          break;
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-phone-unpaired", "hidden", "open", "role"] });
    window.addEventListener("resize", refresh);
    refresh();
    return () => { observer.disconnect(); window.removeEventListener("resize", refresh); };
  }, []);
  return value;
}

function useQuietUntil(startedAt: number, interrupted: boolean) {
  const [until, set] = useState(startedAt + START_QUIET);
  const wasInterrupted = useRef(false);
  useLayoutEffect(() => {
    if (wasInterrupted.current && !interrupted) set(Date.now() + 30 * 60_000);
    wasInterrupted.current = interrupted;
  }, [interrupted]);
  useEffect(() => {
    const typing = () => set(last => Math.max(last, Date.now() + 20_000));
    document.addEventListener("input", typing, true);
    return () => document.removeEventListener("input", typing, true);
  }, []);
  return until;
}

export default function HelperSlot({ startedAt, desktop, approval, hidden, whatsNew }: SlotProps) {
  const { state, dispatch } = useStore();
  const record = useHelpersRecord();
  const visible = usePageVisible();
  const online = useOnline();
  const mode = useSettingsMode();
  const call = !!useOnCall();
  const screen = useSurfaces();
  const quietUntil = useQuietUntil(startedAt, approval || screen.answer || call || screen.update || screen.announcement || whatsNew);
  const [, wake] = useState(0);
  const now = Date.now();
  const day = localDay(now);
  useEffect(() => {
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const next = quietUntil > Date.now() ? quietUntil : midnight.getTime();
    const timer = setTimeout(() => wake(next), next - Date.now());
    return () => clearTimeout(timer);
  }, [day, quietUntil, now < quietUntil]);

  const selected = state.activeView === "chat" ? state.selectedId : null;
  const bot = state.bots.find(b => b.id === selected);
  const room = state.groups.find(g => g.id === selected);
  const chromeOffer = useChromeOffer();
  const [browse, setBrowse] = useState<{ bot: string; at: number }>();
  const botWorking = !!bot && (viewedTaskBot(bot).busy || bot.activity === "working");
  const browserOn = builtInBrowserEnabled(state.config);
  const chromeBot = desktop && !isCloudOrigin() && browserOn && chromeOffer === "new" && !botWorking ? bot?.id : undefined;
  useEffect(() => {
    if (!chromeBot) return;
    let live = true;
    void readChromeSettings(chromeBot).then(status => {
      if (live) setBrowse(!status.connected && status.storeUrl && status.browsedAt ? { bot: chromeBot, at: status.browsedAt } : undefined);
    }, () => { if (live) setBrowse(undefined); });
    return () => { live = false; };
  }, [chromeBot]);
  const facts: HelperFacts = {
    startedAt, quietUntil, desktop, cloud: isCloudOrigin(), backup: !!window.muragebox?.backupSchedule, mode, call, approval: approval || screen.answer,
    setupReady: visible && !hidden && !screen.small && !screen.other && !state.settingsOpen && !state.appSettingsOpen && !state.teamLibrary.open,
    offline: !online || !state.connected || !!state.rosterPending,
    error: !!state.error, update: screen.update, announcement: screen.announcement || whatsNew,
    working: !!(botWorking || room?.working || room?.busyBotId)
      || Object.values(state.computerControl).some(c => c.held)
      || state.bots.some(b => b.browserMounted || b.tasks?.some(task => task.browserMounted)),
    bots: state.bots.filter(b => !b.hidden).length, routines: state.routines.length,
    flux: state.config?.flux?.configured === true, unpaired: screen.unpaired,
    chromeOffer: chromeBot && browse?.bot === chromeBot ? browse.at : undefined,
  };
  const [active, setActive] = useState<{ tip: Helper; day: number }>();
  const [closed, setClosed] = useState(false);
  const space = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(false);
  const blocked = record.level === "off" || silent(facts, now);
  const current = active?.day === day ? active.tip : null;
  const tip = current ?? pickHelper(facts, record, now);
  const retired = tip && (record.closed.includes(tip.id) || record.pressed.includes(tip.id));
  const show = tip && !blocked && !retired && eligible(tip, facts);
  const note = closed && current && !blocked;
  useLayoutEffect(() => {
    if (!show && !note && active) { setActive(undefined); setClosed(false); }
  }, [show, note, active]);
  useLayoutEffect(() => {
    const box = space.current;
    const card = box?.firstElementChild;
    if (!box || !card) return;
    const measure = () => setFits(box.clientHeight >= card.scrollHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(card);
    return () => observer.disconnect();
  }, [show, note, tip]);
  useLayoutEffect(() => {
    if (!show || !fits || current) return;
    // Re-read before reserving the day. StrictMode and other windows may have won it.
    if (changeHelpers(r => pickHelper(facts, r, now) === tip
      ? { ...r, shown: [...r.shown, { id: tip.id, day }] } : null)) setActive({ tip, day });
  }, [tip, show, fits, current, day]);
  useEffect(() => {
    if (!closed) return;
    const timer = setTimeout(() => setClosed(false), UNDO_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [closed]);

  if (!tip || (!show && !note)) return null;
  function retire(h: Helper, kind: "closed" | "pressed") {
    if (kind === "pressed" && !openHelper(h, dispatch)) return;
    changeHelpers(r => ({ ...r, [kind]: [...r[kind], h.id] }));
    if (kind === "closed") setClosed(true);
    else offerUndo({
      kind: "local", key: "tip:" + h.id, message: t("ux.helpers.pressed"),
      undo: () => { changeHelpers(r => ({ ...r, pressed: r.pressed.filter(id => id !== h.id) })); },
    });
  }
  const shown = !!current && fits;
  const words = (field: string) => t(`ux.helpers.${tip.id}.${field}` as LocaleKey);
  return (
    <div data-tip-space="" ref={space} className="flex min-h-0 flex-1 flex-col justify-end overflow-clip">
      <div className="shrink-0 p-2" style={{ visibility: shown ? "visible" : "hidden" }}>
        {note ? <div role="status" className="flex items-center gap-2 rounded-xl bg-control px-3 py-2 text-[12.5px] text-ink-secondary">
          {t("ux.helpers.closed")}
          <button type="button" className="ml-auto min-h-6 font-semibold text-ink underline underline-offset-2" onClick={() => {
            changeHelpers(r => ({ ...r, closed: r.closed.filter(id => id !== tip.id) }));
            setClosed(false);
          }}>{t("ux.helpers.undo")}</button>
        </div> : <article data-tip-id={shown ? tip.id : undefined} aria-label={t("ux.helpers.tip") + ": " + words("title")}
          className="relative rounded-[14px] bg-card px-3 pt-3 pb-2.5 text-ink shadow-[inset_0_0_0_1px_var(--color-hairline),0_6px_20px_-10px_rgb(0_0_0/0.45)]">
          <h3 className="pr-[26px] text-[13.5px]/[18px] font-semibold text-balance">{words("title")}</h3>
          <button type="button" aria-label={t("ux.helpers.close")} title={t("ux.helpers.close")} onClick={() => retire(tip, "closed")}
            className="absolute top-[7px] right-[7px] grid size-[26px] place-items-center rounded-lg text-ink-secondary hover:bg-control hover:text-ink"><X size={14} /></button>
          <p className="mt-0.5 mb-[9px] text-[12.5px]/[17px] text-pretty text-ink-secondary">{words("line")}</p>
          <Picture name={tip.picture} />
          <button type="button" onClick={() => retire(tip, "pressed")}
            className="mt-[9px] ml-auto block min-h-[30px] max-w-full rounded-[9px] bg-ink px-[11px] text-[12.5px] font-semibold text-app hover:opacity-90">{words("button")}</button>
        </article>}
      </div>
    </div>
  );
}

function Picture({ name }: { name: string }) {
  const box = (x: number, y: number, width: number, height: number) =>
    <rect x={x} y={y} width={width} height={height} rx={Math.min(8, height / 3)} className="fill-card stroke-hairline" />;
  const line = (x: number, y: number, width: number, opacity = .16) =>
    <rect x={x} y={y} width={width} height={5} rx={2.5} opacity={opacity} />;
  const tiles = [0, 1, 2];
  return <svg viewBox="0 0 240 96" aria-hidden="true" className="block max-h-28 w-full rounded-[10px] bg-inset fill-current">
    {name === "calendar" && <>
      {box(20, 10, 200, 76)}<path d="M20 30h200" stroke="currentColor" opacity=".12" />
      {[0, 1, 2, 3, 4].map(i => <g key={i} transform={`translate(${37 * i})`}>{line(34, 19, 20, .22)}
        <rect x="30" y="40" width="28" height="12" rx="4" className="fill-accent" />{i % 2 === 0 && box(30, 62, 28, 12)}</g>)}
    </>}
    {name === "today" && <>{box(22, 8, 196, 80)}
      {tiles.map(i => <g key={i} transform={`translate(0 ${22 * i})`}>
        <circle cx="36" cy="24" r="3" className={i ? "opacity-30" : "fill-accent"} />
        {line(46, 22, [84, 64, 96][i]!, .32)}{line(46, 31, [120, 104, 76][i]!)}
      </g>)}<rect x="176" y="18" width="32" height="13" rx="5" className="fill-accent" />{line(183, 22, 18, .8)}</>}
    {name === "approve" && <>{box(28, 12, 184, 72)}<circle cx="46" cy="31" r="7" opacity=".3" />
      {line(60, 25, 78, .32)}{line(60, 35, 112)}{box(118, 54, 38, 20)}{line(127, 62, 20, .3)}
      <rect x="162" y="54" width="40" height="20" rx="7" className="fill-accent" />{line(172, 62, 20, .8)}
      <path d="M34 64l4 4 7-8" fill="none" className="stroke-success" strokeWidth="2" /></>}
    {name === "team" && <><path d="M120 34v10M70 56v-6h100v6M120 44v12" fill="none" stroke="currentColor" opacity=".3"/>
      <circle cx="120" cy="22" r="11" className="fill-card stroke-accent" strokeWidth="2"/><circle cx="120" cy="22" r="6" opacity=".35"/>
      {[70,120,170].map(x => <g key={x}><circle cx={x} cy="68" r="10" className="fill-card stroke-hairline"/><circle cx={x} cy="68" r="5" opacity=".3"/></g>)}</>}
    {name === "note" && <>{box(46, 8, 148, 80)}{line(60, 22, 70, .34)}{line(60, 36, 116)}{line(60, 47, 96)}{line(60, 58, 108)}
      <rect x="146" y="68" width="36" height="13" rx="5" className="fill-accent"/>{line(154, 72, 20, .8)}</>}
    {name === "backup" && <>{box(52, 18, 84, 16)}{box(46, 34, 96, 18)}{box(40, 52, 108, 22)}{line(54, 61, 50, .28)}{line(58, 41, 40)}
      <circle cx="184" cy="48" r="20" className="fill-card stroke-hairline"/><path d="M184 36v12l8 5" className="stroke-accent" strokeWidth="2" fill="none"/></>}
    {name === "qr" && <>{box(30, 14, 68, 68)}
      <path d="M40 24h16v16H40zM72 24h16v16H72zM40 56h16v16H40zM64 46v8h12v10h10M68 64v8M40 48h12M64 24v10" stroke="currentColor" strokeWidth="4" fill="none" opacity=".5"/>
      {box(140, 10, 46, 76)}{line(153, 17, 20)}<path d="M104 48h28" stroke="currentColor" opacity=".3"/>
      <path d="M156 50l5 5 10-11" className="stroke-success" strokeWidth="3" fill="none"/></>}
    {name === "bell" && <>{box(22, 26, 150, 56)}{line(36, 40, 70, .3)}{line(36, 52, 100)}{line(36, 62, 84)}
      {box(96, 8, 124, 34)}{line(126, 19, 60, .34)}{line(126, 29, 78)}<circle cx="112" cy="25" r="7" opacity=".2"/><circle cx="214" cy="12" r="3.5" className="fill-accent"/></>}
    {name === "bars" && <>{box(22, 8, 196, 80)}
      {[117, 83, 52, 31].map((w, i) => <g key={w} transform={`translate(0 ${i * 17})`}>
        <circle cx="38" cy="23" r="5" opacity=".28"/>{line(50, 21, 24, .26)}{line(86, 21, 120, .06)}
        <rect x="86" y="20" width={w} height="6" rx="3" className={i ? "opacity-35" : "fill-accent"}/>
      </g>)}</>}
    {(name === "skill" || name === "apps") && <>
      {name === "apps" && <>{box(24, 8, 192, 22)}{line(50, 17, 54, .3)}</>}
      {tiles.map(i => <g key={i} transform={`translate(${i * 67} ${name === "apps" ? 38 : 16})`}>
        {box(23, 0, 60, name === "apps" ? 48 : 64)}<rect x="33" y="8" width="16" height="16" rx="5" className="fill-control"/>
        {line(33, 30, 34, .3)}{line(33, 39, 38)}
        {i === 1 && <path d="M59 16l4 4 8-9" className="stroke-success" strokeWidth="2" fill="none"/>}
      </g>)}
    </>}
  </svg>;
}
