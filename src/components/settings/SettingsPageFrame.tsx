// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings as a page in the main area (settings-page-2 DESIGN.md sections 1 and 4, pictures 01, 12, 15, 16, 18, 19): a
// 56 px bar (Back, "Settings", whose settings, search), a 244 px list and one page 760 px wide. It draws what
// SettingsModal hands it and holds the keys; which page, which card and what is unsaved stay with SettingsModal. The bar
// and the list fold by the room the frame itself has, never by the window.
import { openMenu } from "@/lib/escape-layer";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Globe, Laptop, Stethoscope, BadgeCheck, HardDrive, KeyRound, Route, Wallet, ArrowLeft, BookOpen, Brain, ChevronDown, ChevronsUpDown, Cpu, DatabaseBackup, Gauge, Info, LayoutGrid, Link2, MessageCircle, Monitor, Phone, Plug, ScrollText, Search, Server, Settings, SlidersHorizontal, Smartphone, Users, Wrench, X, type LucideIcon } from "lucide-react";
import { BotAvatar } from "../Avatar";
import { CallBarStrip } from "../CallControls";
import { OpenBotListButton } from "../OpenBotListButton";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { BotChooser, type ChooserBot } from "./BotChooser";
import { LeaveDialog } from "./LeaveDialog";
import { settingsEscStep, type BackWords } from "@/lib/settings-return";
import type { SettingsPage } from "@/lib/settings-pages";
import { canHandleLayerEscape, useFocusTrap } from "@/lib/focus-trap";
import { imeComposing } from "@/lib/composer-enter";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { cn } from "@/lib/cn";

/** The approved pictures' icons for the list. */
export const FRAME_ICONS: Record<SettingsPage, LucideIcon> = {
  overview: LayoutGrid, models: Route, subscriptions: BadgeCheck, providers: KeyRound, engines: Cpu, localModels: HardDrive, whoPays: Wallet, browser: Globe, mcp: Server, remote: Laptop, repair: Stethoscope, usage: Gauge, tools: Wrench, connections: Plug, computer: Monitor,
  messaging: MessageCircle, companion: Smartphone, calls: Phone, bots: Users, rules: ScrollText, skills: BookOpen, memory: Brain,
  general: SlidersHorizontal, backups: DatabaseBackup, about: Info,
};

export interface SettingsPageFrameProps {
  back: BackWords;
  /** Out of settings: SettingsModal asks about unsaved words first. */
  onBack: () => void;
  /** The bot whose settings show; null on Murage's own pages. */
  botId: string | null;
  /** The bot in the bot cell: the one shown, else the one the person came from; null: "Choose a bot". */
  cellBot: ChooserBot | null;
  roster: readonly ChooserBot[];
  loaded: boolean;
  onMurage: () => void;
  onPickBot: (id: string) => void;
  /** The published address of the bot list opens the chooser. */
  chooserAsked?: boolean;
  query: string;
  onQuery: (value: string) => void;
  /** Esc, step 4: this page was reached from another settings page. */
  jumped: () => boolean;
  onJumpBack: () => void;
  /** The leave question, when one is open. */
  question: { onKeep: () => void; onLeave: () => void } | null;
  /** The list, without its own scroller. Left out for a bot: its pane still brings its own list. */
  list?: ReactNode;
  listLabel: string;
  onListKeys?: (event: KeyboardEvent<HTMLElement>) => void;
  /** The page chooser of a narrow frame: a select. */
  pageSelect: ReactNode;
  advanced?: ReactNode;
  title: string;
  note?: string;
  link?: string | null;
  /** Changes when another page shows: the title then takes the keyboard. Null while a link is still on its way to its row. */
  place: string | null;
  bodyRef?: RefObject<HTMLDivElement | null>;
  pageId?: string;
  children: ReactNode;
}

function CopyLink({ link }: { link: string }) {
  const [said, setSaid] = useState<"" | "copied" | "failed">("");
  useEffect(() => { setSaid(""); }, [link]);
  useEffect(() => {
    if (said !== "copied") return;
    const timer = setTimeout(() => setSaid(""), 2500);
    return () => clearTimeout(timer);
  }, [said]);
  return (
    <div className="flex min-w-0 max-w-[50%] items-center gap-2">
      <span role="status" data-settings-copy-status="" className="min-w-0 text-ink-secondary [font:var(--lk-t-meta)] empty:hidden">
        {said === "copied" ? sw("settings.crumb.copied") : said === "failed" ? <>{sw("settings.crumb.copyFailed")} <code className="select-all break-all">{link}</code></> : null}
      </span>
      <button type="button" data-settings-copy-link="" aria-label={sw("settings.crumb.copy")} title={sw("settings.crumb.copy")}
        onClick={async () => setSaid(await copyText(link) ? "copied" : "failed")}
        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
        <Link2 aria-hidden="true" className="size-4" />
      </button>
    </div>
  );
}

const CELL = "flex h-[30px] min-w-0 items-center gap-2 rounded-lg px-2.5 [font:var(--lk-t-strong)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";

export function SettingsPageFrame(props: SettingsPageFrameProps) {
  const { back, onBack, botId, cellBot, roster, loaded, onMurage, onPickBot, chooserAsked, query, onQuery, question, list, listLabel, onListKeys, pageSelect, title, note, link, place, bodyRef, pageId, children } = props;
  const root = useRef<HTMLElement>(null), heading = useRef<HTMLHeadingElement>(null), search = useRef<HTMLInputElement>(null), cell = useRef<HTMLButtonElement>(null);
  const murage = useRef<HTMLButtonElement>(null);
  const { capabilities } = useDesktopCapabilities();
  const [anchor, setAnchor] = useState<{ left: number; bottom: number } | null>(null);
  // In a narrow frame the field lies behind its button until it is asked for or holds words.
  const [searching, setSearching] = useState(false);
  const field = searching || query !== "";
  const choose = () => {
    const box = cell.current!.getBoundingClientRect();
    setAnchor({ left: box.left, bottom: box.bottom });
  };
  useEffect(() => { if (chooserAsked) choose(); }, [chooserAsked]);

  // Opening settings and choosing a page start at the page's title, so a screen reader starts with where you are.
  useLayoutEffect(() => { if (place !== null && !bodyRef?.current?.contains(document.activeElement)) heading.current?.focus({ preventScroll: true }); }, [place, bodyRef]);

  const latest = useRef(props);
  latest.current = props;
  const backStep = () => {
    // A confirmation standing in the page is no layer; its own Keep answers.
    const keep = root.current?.querySelector<HTMLButtonElement>("[data-level-confirm] [data-layer-keep]");
    if (keep) { keep.click(); return; }
    const now = latest.current;
    const step = settingsEscStep({ dialogOpen: false, layerOpen: false, search: now.query, jumped: now.jumped(), unsaved: false });
    if (step === "clear-search") { now.onQuery(""); search.current?.focus(); }
    else if (step === "jump-back") now.onJumpBack();
    // Back asks first when an editor holds a draft (E5), and returns otherwise (E6).
    else now.onBack();
  };
  useFocusTrap(root, !!botId, { name: "bot-settings", kind: "window", initialFocus: "h1", onEscape: backStep });
  useLayoutEffect(() => {
    // The page owns Find while it covers the chat; the chat's own Find never opens under it (R17).
    const find = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "f" || imeComposing(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (document.querySelector('[aria-modal="true"]:not([data-settings-frame])')) return;
      flushSync(() => setSearching(true)); // on show at once, so the next key typed is already in it
      search.current?.focus();
      search.current?.select();
    };
    // E1 and E2 are the open dialog's or chooser's own (lib/focus-trap.ts); what reaches this one is E3 to E6. The key
    // ends here either way: nothing under the page hears it.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // A menu of the sidebar closes on its own window listener, after this one: the press is its own, and used up. The +
      // menu uses it up itself.
      const menu = openMenu(document);
      if (menu) { if (!menu.matches("[data-create-menu]")) event.preventDefault(); return; }
      if (!canHandleLayerEscape(null, event)) { event.stopPropagation(); return; }
      event.preventDefault();
      event.stopImmediatePropagation();
      backStep();
    };
    window.addEventListener("keydown", find, true);
    document.addEventListener("keydown", escape);
    // An Escape already aimed at the covered chat must not reach its list, search or rename handlers first.
    const covered = document.querySelector<HTMLElement>("[data-settings-covered]");
    covered?.addEventListener("keydown", escape, true);
    return () => {
      covered?.removeEventListener("keydown", escape, true);
      window.removeEventListener("keydown", find, true);
      document.removeEventListener("keydown", escape);
    };
  }, []);

  const cellKeys = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    (document.activeElement === cell.current ? murage : cell).current?.focus();
  };
  const backLabel = sw(back.label.key, back.label.params);
  const backName = back.name.params?.title
    ? [backLabel, back.name.params.title, back.name.params.name].join(" · ")
    : sw(back.name.key, back.name.params);
  const content = (
    <section ref={root} data-settings-frame="" role={botId ? "dialog" : undefined} aria-modal={botId ? true : undefined} aria-label={botId ? title : t("settings.title")}
      className={cn("@container/settings flex min-h-0 min-w-0 flex-col bg-app text-ink", botId
        ? "relative h-full max-h-[840px] w-full max-w-[1120px] overflow-hidden rounded-2xl border border-hairline shadow-2xl"
        : "absolute inset-0 z-10")}>
      <header className="relative flex h-14 shrink-0 items-center gap-3 border-b border-hairline/50 px-4 @max-[600px]/settings:h-auto @max-[600px]/settings:flex-wrap @max-[600px]/settings:[--spacing:4px] @max-[600px]/settings:gap-2 @max-[600px]/settings:p-2">
        {!botId && <OpenBotListButton />}
        <button type="button" data-settings-back="" aria-label={backName} title={backLabel} onClick={onBack}
          className="flex h-9 min-w-0 shrink-0 items-center gap-2 rounded-lg px-1.5 [font:var(--lk-t-strong)] hover:bg-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
          <ArrowLeft aria-hidden="true" className="size-4 shrink-0 rtl:rotate-180" />
          <span className="max-w-48 truncate @max-[820px]/settings:hidden">{backLabel}</span>
          <span className="@min-[820px]/settings:hidden">{t("freshStart.back")}</span>
        </button>
        <span aria-hidden="true" className="h-5 w-px shrink-0 bg-hairline/60" />
        <span className="shrink-0 [font:var(--lk-t-title)] @max-[820px]/settings:hidden">{t("settings.title")}</span>
        <div role="tablist" aria-label={sw("settings.frame.whose")} onKeyDown={cellKeys} className="flex min-w-0 items-center gap-0.5 rounded-[10px] bg-inset p-[3px] @max-[600px]/settings:order-last @max-[600px]/settings:basis-full">
          <button ref={murage} type="button" role="tab" aria-selected={!botId} tabIndex={botId ? -1 : 0} onClick={() => { if (botId) onMurage(); }}
            className={cn(CELL, "shrink-0", botId ? "text-ink-secondary hover:text-ink" : "bg-raised text-ink")}>
            <Settings aria-hidden="true" className="size-4 shrink-0" />Murage
          </button>
          <button ref={cell} type="button" role="tab" data-settings-bot-cell="" aria-selected={Boolean(botId)} aria-haspopup="dialog" aria-expanded={anchor !== null} tabIndex={botId ? 0 : -1} onClick={choose}
            className={cn(CELL, botId ? "bg-raised text-ink" : "text-ink-secondary hover:text-ink")}>
            {cellBot && <BotAvatar bot={cellBot} label="" size={20} animated={false} />}
            <span dir="auto" className="max-w-40 truncate">{cellBot ? cellBot.name : sw("settings.chooser.label")}</span>
            <ChevronsUpDown aria-hidden="true" className="size-3.5 shrink-0" />
          </button>
        </div>
        <div className="min-w-0 flex-1" />
        <button type="button" aria-label={t("settings.searchAria")} title={t("settings.searchAria")} aria-expanded={field}
          onClick={() => { setSearching(true); requestAnimationFrame(() => search.current?.focus()); }}
          className="flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus @min-[820px]/settings:hidden">
          <Search aria-hidden="true" className="size-4" />
        </button>
        <label data-settings-search="" className={cn(
          "flex h-[34px] w-[300px] min-w-0 shrink items-center gap-2.5 rounded-[10px] border border-hairline/60 bg-card px-3 focus-within:border-focus",
          "@max-[820px]/settings:absolute @max-[820px]/settings:inset-x-4 @max-[820px]/settings:z-[1] @max-[820px]/settings:w-auto",
          !field && "@max-[820px]/settings:hidden",
        )}>
          <Search aria-hidden="true" className="size-4 shrink-0 text-ink-secondary" />
          <input ref={search} type="search" value={query} placeholder={t("settings.searchAria")} aria-label={t("settings.searchAria")}
            onChange={(event) => onQuery(event.target.value)} onFocus={() => setSearching(true)} onBlur={() => setSearching(false)}
            className="min-w-0 flex-1 bg-transparent text-ink outline-none [font:var(--lk-t-body)] placeholder:text-ink-secondary [&::-webkit-search-cancel-button]:hidden" />
          {query
            ? <button type="button" aria-label={t("searchSettings.clear")} onClick={() => { onQuery(""); search.current?.focus(); }} className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"><X aria-hidden="true" className="size-4" /></button>
            : <kbd aria-hidden="true" className="shrink-0 rounded border border-hairline/60 px-1.5 text-ink-secondary [font:var(--lk-t-badge)] @max-[820px]/settings:hidden">{capabilities.host.platform === "darwin" ? "⌘F" : "Ctrl F"}</kbd>}
        </label>
        {props.advanced}
      </header>
      <div className="relative mx-4 my-2 shrink-0 @min-[820px]/settings:hidden">{pageSelect}</div>
      {/* A call goes on under the page: its strip stays in reach (R14). No conversation is on screen here, so it is always shown. */}
      <CallBarStrip ownId="" />
      <div className="flex min-h-0 flex-1">
        {list && (
          <nav aria-label={listLabel} onKeyDown={onListKeys} className="flex w-[244px] shrink-0 flex-col border-r border-hairline/50 @max-[820px]/settings:hidden">
            <div data-settings-list="" className="min-h-0 flex-1 overflow-y-auto px-2 py-2.5">{list}</div>
          </nav>
        )}
        {botId ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <h1 ref={heading} tabIndex={-1} className="sr-only">{title}</h1>
            {children}
          </div>
        ) : (
          <div ref={bodyRef} data-settings-page={pageId} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
            <div className={`mx-auto flex w-full flex-col gap-4 px-10 pt-6 pb-16 ${pageId === "overview" ? "max-w-[1120px] @max-[820px]/settings:px-4" : pageId === "models" ? "max-w-[820px] @max-[820px]/settings:px-5" : "max-w-[760px] @max-[820px]/settings:px-5"}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h1 ref={heading} tabIndex={-1} dir="auto" className="break-words outline-none [font:var(--lk-t-page)]">{title}</h1>
                  {note && <p data-settings-page-note="" className="mt-0.5 text-ink-secondary [font:var(--lk-t-lead)]">{note}</p>}
                </div>
                {link && <CopyLink link={link} />}
              </div>
              {children}
            </div>
          </div>
        )}
      </div>
      {anchor && (
        <BotChooser bots={roster} openId={botId} loaded={loaded} anchor={anchor} onClose={() => setAnchor(null)}
          onPick={(id) => { setAnchor(null); if (id !== botId) onPickBot(id); }} />
      )}
      {question && <LeaveDialog onKeep={question.onKeep} onLeave={question.onLeave} />}
    </section>
  );
  if (!botId) return content;
  return <div className="absolute inset-0 flex items-center justify-center max-sm:[--spacing:4px] p-4 bg-black/50 in-[[data-skin=light]]:bg-black/30"
    onMouseDown={event => { if (event.target === event.currentTarget) { event.preventDefault(); onBack(); } }}>
    {content}
  </div>;
}

/** The arrow of the narrow frame's page chooser, drawn over the system's own select. */
export function PageSelectArrow() {
  return <ChevronDown aria-hidden="true" className="pointer-events-none absolute end-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-secondary" />;
}
