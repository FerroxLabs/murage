// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, BookOpen, Brain, CalendarDays, ChevronDown, ChevronsUpDown, Cpu, Gauge, GraduationCap, History, IdCard, Mail, Plug, Search, Settings, Shapes, ShieldCheck, User, Users, Volume2, X } from "lucide-react";
import { activeTrapCount, canHandleLayerEscape } from "@/lib/focus-trap";
import { badgeLabel, badgeText } from "@/lib/learning-counts";
import { browsableBots } from "@/lib/settings-shell-bots";
import { sw } from "@/lib/settings-words";
import { possessive } from "@/lib/possessive";
import { languageCode, t } from "@/lib/i18n";
import { useStore, type Bot } from "@/state/store";
import { CallBarStrip } from "./CallControls";
import { BotAvatar } from "./Avatar";
import { DESKTOP_ONLY_BOT_SETTINGS, filterBotSettingsSections, type BotSettingsSection } from "./bot-settings-sections";
import { moveBetweenSections } from "./SettingsModal";
import { SettingsSearchResults } from "./SettingsSearchResults";
import "./bot-settings-center.css";

const groups = [
  ["uses", ["access", "model", "permissions", "email"]],
  ["who", ["overview", "identity", "voice", "shapes"]],
  ["knows", ["skills", "learning", "memory"]],
  ["work", ["routines", "teams", "history", "usage"]],
] as const;
const icons = {
  access: Plug, model: Cpu, permissions: ShieldCheck, email: Mail,
  overview: IdCard, identity: User, voice: Volume2, shapes: Shapes,
  skills: BookOpen, learning: GraduationCap, memory: Brain,
  routines: CalendarDays, teams: Users, history: History, usage: Gauge,
};

interface Props {
  bot: Bot;
  close: () => void;
  section?: BotSettingsSection;
  choose?: (section: BotSettingsSection) => void;
  preview?: (section: BotSettingsSection) => void;
  desktop?: boolean;
  emailOff?: boolean;
  learning?: number;
  status?: string | null;
  back?: () => void;
  children: ReactNode;
}

export function BotSettingsCenter({ bot, close, section, choose, preview, desktop, emailOff, learning = 0, status, back, children }: Props) {
  const { state, dispatch } = useStore();
  const heading = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const tab = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(false);
  const q = query.trim();
  const word = (key: string) => sw("settings.center." + key.replace(/^access/, "reach"), {
    name: languageCode() === "en" && ["title", "work", "search"].includes(key) ? possessive(bot.name) : bot.name,
  });
  const title = word("title");
  const matches = filterBotSettingsSections(q);
  const rows = groups.map(([group, ids]) => ({
    group, ids: ids.filter(id => (desktop || !DESKTOP_ONLY_BOT_SETTINGS.has(id)) &&
      (matches.some(row => row.id === id) || word(id).toLowerCase().includes(q.toLowerCase()))),
  }));
  const first = rows.find(row => row.ids.length)?.ids[0];
  const showResults = !!q && (results || !first);
  const mark = (id: BotSettingsSection) => id === "email" && emailOff ? word("off") : id === "learning" ? badgeText(learning) : null;
  const clear = () => { setExpanded(false); setQuery(""); setResults(false); };
  const select = (id: BotSettingsSection) => { clear(); choose?.(id); heading.current?.focus(); };
  const find = () => { setExpanded(true); search.current?.focus(); search.current?.select(); };
  useEffect(() => {
    if (expanded) { search.current?.focus(); search.current?.select(); }
  }, [expanded]);
  useEffect(() => {
    if (section && q && first && !rows.some(row => row.ids.some(id => id === section))) preview?.(first);
  });
  useEffect(() => {
    if (!activeTrapCount() && document.activeElement !== search.current) heading.current?.focus({ preventScroll: true });
  }, [bot.id, section]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || activeTrapCount()) return;
      if (section && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        find();
      } else if (canHandleLayerEscape(null, event)) {
        event.preventDefault();
        event.stopPropagation();
        const keep = heading.current?.closest("[data-settings-frame]")?.querySelector<HTMLButtonElement>("[data-level-confirm] [data-layer-keep]");
        if (keep) keep.click();
        else if (menu) { setMenu(false); tab.current?.focus(); }
        else if (showResults || expanded || (q && document.activeElement === search.current)) { clear(); heading.current?.focus(); }
        else (back ?? close)();
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [section, close, back, menu, q, expanded, showResults]);
  return (
    <section data-settings-frame="" role="region" aria-label={title} data-bot-settings-pane={bot.id} data-settings-owned=""
      className="bot-center flex min-h-0 min-w-0 flex-1 flex-col bg-app text-ink">
      <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-hairline/50 pl-2.5 pr-3.5 text-[13px] font-medium">
        <button type="button" data-settings-back="" className="flex h-8 shrink-0 items-center gap-2 rounded-lg px-2.5 hover:bg-control" aria-label={word("back")} onClick={close}>
          <ArrowLeft size={16} /><span>{word("back")}</span>
        </button>
        <span className="bc-label mx-2 border-l border-hairline/50 pl-3.5 text-[14.5px] font-semibold">{t("settings.title")}</span>
        <div className="relative min-w-0" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false); }}>
          <div role="tablist" aria-label={word("whose")} className="flex gap-0.5 rounded-xl bg-control/70 p-0.5"
            onKeyDown={e => {
              if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
                e.preventDefault();
                const tabs = e.currentTarget.querySelectorAll("button");
                tabs[e.key === "Home" || (e.key !== "End" && e.target === tab.current) ? 0 : 1]?.focus();
              }
            }}>
            <button type="button" role="tab" aria-selected={false} tabIndex={-1} aria-label="Murage"
              onClick={() => dispatch({ type: "toggleAppSettings", open: true })}
              className="flex h-[30px] items-center gap-1.5 rounded-lg px-2.5 text-ink-secondary hover:text-ink">
              <Settings size={16} /><span>Murage</span>
            </button>
            <button type="button" role="tab" data-settings-bot-cell="" aria-selected aria-label={bot.name} aria-haspopup="menu" aria-expanded={menu} ref={tab}
              className="flex h-[30px] min-w-0 items-center gap-1.5 rounded-lg bg-raised px-2 shadow-sm"
              onKeyDown={e => { if (e.key === "ArrowDown") { e.preventDefault(); setMenu(true); } }}
              onClick={() => setMenu(!menu)}>
              <BotAvatar bot={bot} label="" size={20} animated={false} />
              <span className="truncate">{bot.name}</span><ChevronsUpDown className="shrink-0" size={14} />
            </button>
          </div>
          {menu && <div role="menu" aria-label={word("whose")} onKeyDown={moveBetweenSections}
            className="absolute right-0 top-full z-10 mt-1 max-h-[50dvh] w-56 max-w-[65vw] overflow-auto rounded-xl border border-hairline/50 bg-raised p-1 shadow-xl">
            {browsableBots(state.bots, bot.id).map(each => (
              <button type="button" role="menuitem" data-settings-bot={each.id} key={each.id} autoFocus={each.id === bot.id}
                className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-control focus:bg-control"
                onClick={() => {
                  setMenu(false); tab.current?.focus();
                  if (each.id !== bot.id) dispatch({ type: "toggleSettings", open: true, botId: each.id });
                }}>
                <BotAvatar bot={each} label="" size={20} animated={false} /><span className="truncate">{each.name}</span>
              </button>
            ))}
          </div>}
        </div>
        {section && <div className="bc-search ml-auto flex h-[34px] shrink-0 items-center gap-2 rounded-[10px] border border-hairline/40 bg-control/70 px-2 text-ink-secondary focus-within:ring-2 focus-within:ring-focus" data-expanded={expanded}
          onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false); }}>
          <button type="button" aria-label={word("search")} onClick={find}><Search size={16} /></button>
          <Search size={16} aria-hidden="true" />
          <input type="search" ref={search} id="settings-search" data-coach-anchor="settings-search" maxLength={100}
            className="min-w-0 flex-1 bg-transparent font-normal text-ink outline-none" placeholder={word("search")} aria-label={word("search")}
            value={query} onChange={event => { setResults(false); setQuery(event.target.value); }} />
          {expanded || query ? <button type="button" aria-label={word("clear")} onClick={() => { clear(); heading.current?.focus(); }}><X size={16} /></button> : <kbd>⌘F</kbd>}
        </div>}
      </header>
      {q && <div className="flex items-center gap-3 px-4 py-1 text-[13px]">
        {!first && <span>{word("none")}</span>}
        {!showResults && <button className="min-w-0 truncate underline" onClick={() => setResults(true)}>{t("nav.searchSettings", { query: q })}</button>}
        <button type="button" className="bc-clear ml-auto shrink-0 underline" onClick={() => { clear(); heading.current?.focus(); }}>{word("clear")}</button>
      </div>}
      {back && <button type="button" className="self-start px-4 py-2 text-sm" onClick={back}>{t("freshStart.back")}</button>}
      {status && <p role="status" className="px-4 py-2 text-xs">{status}</p>}
      <CallBarStrip ownId="" />
      <div className="bc-body flex min-h-0 flex-1">
        {section && <nav aria-label={title} onKeyDown={moveBetweenSections} className="flex shrink-0 flex-col overflow-y-auto border-r border-hairline/40 px-2 pb-2.5 pt-1.5 text-[13px] font-medium text-ink-secondary">
          <label className="bc-picker relative">
            <select aria-label={word("section")} value={section} onChange={e => select(e.target.value as BotSettingsSection)}
              className="h-10 w-full appearance-none truncate rounded-lg bg-control pl-3 pr-9 text-ink">
              {rows.map(({group, ids}) => <optgroup key={group} label={word(group)}>
                {ids.map(id => <option key={id} value={id}>{word(id)}{mark(id) && ' · ' + mark(id)}</option>)}
              </optgroup>)}
            </select>
            <ChevronDown size={16} className="pointer-events-none absolute right-3 top-3" />
          </label>
          {rows.map(({group, ids}) => ids.length > 0 && <div key={group}>
            <div className="truncate px-2.5 pb-1 pt-3 text-xs font-semibold">{word(group)}</div>
            {ids.map(id => {
              const Icon = icons[id];
              return <button type="button" key={id} data-settings-section={id} aria-current={section === id ? "page" : undefined}
                onClick={() => select(id)} title={word(id)}
                className="mb-px flex h-8 w-full items-center gap-2.5 rounded-[9px] px-2.5 text-left hover:bg-control/60 aria-[current=page]:bg-control aria-[current=page]:text-ink aria-[current=page]:ring-1 aria-[current=page]:ring-inset aria-[current=page]:ring-hairline/50">
                <Icon size={16} className="shrink-0" /><span className="min-w-0 flex-1 truncate">{word(id)}</span>
                {mark(id) && <span className="text-[11.5px]" aria-label={id === "learning" ? badgeLabel(learning) ?? undefined : undefined}>{mark(id)}</span>}
              </button>;
            })}
          </div>)}
          <p className="mt-auto border-t border-hairline/40 px-2.5 pt-2.5 text-xs font-normal leading-[17px]">{word("note")}</p>
        </nav>}
        <div className="min-w-0 flex-1">
          {showResults && <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" data-settings-bot-search-results>
            <SettingsSearchResults query={q} desktop={desktop} currentBotId={bot.id} onLeave={clear}
              onOpen={card => dispatch({ type: "toggleAppSettings", open: true, section: card.section, anchor: card.anchor })} />
          </div>}
          <div data-settings-bot-body hidden={showResults} className={showResults ? "hidden" : "bc-content flex h-full flex-col"}>
            <h1 tabIndex={-1} ref={heading} className="text-[22px] font-semibold leading-7 tracking-[-.01em] outline-none">{section ? word(section) : title}</h1>
            {section && <p className="mt-1 text-[14px] text-ink-secondary">{word(section + "Note")}</p>}
            {children}
          </div>
        </div>
      </div>
    </section>
  );
}
