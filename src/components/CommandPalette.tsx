// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import "@/lib/face-g5-words";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { useChatResource, type HitsPage } from "@/lib/chat-previews";
// ⌘K switcher: bots and rooms from local state, transcript hits from
// /api/search, and (0.1.62) the Settings pages whose words match, so
// "images" jumps straight to Settings > Images. The host owns each request.
import { useEffect, useRef, useState } from "react";
import { Hash, MessageSquare, Search, Settings as SettingsIcon } from "lucide-react";
import { useStore, type AppSettingsSection, type Bot, type Group } from "@/state/store";
import type { PaletteRequest } from "./CommandPaletteHost";
import { useLayerContainer } from "./LayerSlot";
import { LayerSurface } from "./LayerSurface";
import { SETTINGS_SECTIONS, sectionsForSurface, settingsGroupLabel, settingsSectionLabel } from "@/lib/settings-sections";
import { useDesktopSurface } from "@/lib/use-surface";
import { t } from "@/lib/i18n";
import { rankByName } from "@/lib/palette-rank";
import { cn } from "@/lib/cn";
import { BotAvatar } from "./Avatar";
import { SearchMatch } from "./ui/Field";
import "./ui/look-more.css";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import type { SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { imeComposing } from "@/lib/composer-enter";

type PaletteEntry =
  | { kind: "bot"; bot: Bot }
  | { kind: "room"; group: Group }
  | { kind: "message"; hit: SearchHit }
  | { kind: "setting"; section: AppSettingsSection }
  // H45: All chats leads an empty palette; a typed query ends with "See all results", carried into All chats.
  | { kind: "all-chats" }
  | { kind: "all-results"; query: string };

/** At most this many Settings pages, after the bots and channels. */
const SETTINGS_LIMIT = 4;

export interface CommandPaletteProps {
  request: PaletteRequest;
  isCurrent: () => boolean;
  onClose: () => void;
}
export function CommandPalette({ request, isCurrent, onClose }: CommandPaletteProps) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useLayerContainer(dialogRef, { initialFocus: "input", onEscape: onClose });
  // The Settings words load with the first open, not with the first paint.
  const [settingsSearch, setSettingsSearch] = useState<typeof import("@/lib/settings-search") | null>(null);
  const [query, setQuery] = useState(request.query);
  const [cursor, setCursor] = useState(0);
  const selectedRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (settingsSearch) return;
    let live = true;
    import("@/lib/settings-search").then((module) => live && setSettingsSearch(module)).catch(() => {});
    return () => {
      live = false;
    };
  }, [settingsSearch]);

  const q = query.trim().toLowerCase();

  const messages = useChatResource<HitsPage>(q ? `/api/search?q=${encodeURIComponent(q)}&limit=12` : null, undefined, 150);
  const messageHits = messages.eligible ? messages.data?.hits ?? [] : [];

  useEffect(() => setCursor(0), [q]);

  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [cursor, messageHits]);


  const bots = rankByName(state.bots.filter((b) => !b.hidden), q);
  const rooms = rankByName(state.groups, q);
  // Settings answer a typed query only; an empty palette is the switcher.
  const settings = q && settingsSearch
    ? sectionsForSurface(SETTINGS_SECTIONS, desktop).filter((entry) => settingsSearch.settingsSectionMatches(entry, q)).slice(0, SETTINGS_LIMIT)
    : [];
  // Only in switcher mode: with a query, Enter stays on the best match.
  const lead = q ? 0 : 1;
  const entries: PaletteEntry[] = [
    ...(q ? [] : [{ kind: "all-chats" } as const]),
    ...bots.map((bot): PaletteEntry => ({ kind: "bot", bot })),
    ...rooms.map((group): PaletteEntry => ({ kind: "room", group })),
    ...settings.map((entry): PaletteEntry => ({ kind: "setting", section: entry.id })),
    // message hits only make sense for a typed query; empty = switcher mode
    ...(q ? messageHits.map((hit): PaletteEntry => ({ kind: "message", hit })) : []),
    ...(q ? [{ kind: "all-results", query: query.trim() } as const] : []),
  ];
  const found = entries.length - 1;
  // hits arriving or rows filtering away can strand the cursor past the end
  const selected = entries.length ? Math.min(cursor, entries.length - 1) : 0;

  const activate = (entry: PaletteEntry) => {
    if (!isCurrent() || !layer?.active) return;
    const originatingLayer = layer;
    // Landing on a message is several steps and a request: settings are left before the first one.
    if (entry.kind === "message") leaveSettingsPage(() => void go(entry, originatingLayer)); else void go(entry, originatingLayer);
  };
  const go = async (entry: PaletteEntry, originatingLayer: NonNullable<typeof layer>) => {
    if (entry.kind === "all-chats") {
      dispatch({ type: "showAllChats" });
    } else if (entry.kind === "all-results") {
      dispatch({ type: "showAllChats", query: entry.query });
    } else if (entry.kind === "setting") {
      dispatch({ type: "toggleAppSettings", open: true, section: entry.section });
    } else if (entry.kind === "message") {
      const hit = entry.hit;
      try {
        await landOnSearchHit(hit, state, dispatch, messages.listGen, () => isCurrent() && originatingLayer.active);
      } catch (error) {
        if (isCurrent()) dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } else {
      dispatch({ type: "select", id: entry.kind === "bot" ? entry.bot.id : entry.group.id });
    }
    if (isCurrent()) { originatingLayer.keepFocusOnClose(); onClose(); }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (imeComposing(e.nativeEvent)) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor(entries.length ? (selected + 1) % entries.length : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor(entries.length ? (selected - 1 + entries.length) % entries.length : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = entries[selected];
      if (entry) void activate(entry);
    }
  };

  // flat cursor across sections; each row needs its absolute index
  const roomOffset = lead + bots.length;
  const settingOffset = lead + bots.length + rooms.length;
  const messageOffset = lead + bots.length + rooms.length + settings.length;

  const listId = `palette-${request.token}`;
  const group = "px-2.5 pb-1 pt-2 text-[12px] leading-4 font-semibold text-ink-secondary";
  const keyMark = "rounded-[5px] bg-[var(--tile-h)] px-1.5 py-0.5 font-sans text-[11px] font-medium text-ink-secondary";
  const row = (key: string, index: number, onPick: () => void, children: React.ReactNode) => (
    <button
      key={key}
      id={`${listId}-${index}`}
      role="option"
      aria-selected={index === selected}
      tabIndex={-1}
      type="button"
      ref={index === selected ? selectedRef : undefined}
      onClick={onPick}
      // mousemove, not mouseenter: rows shifting under a resting pointer
      // (hits arriving) must not steal the keyboard selection
      onMouseMove={() => setCursor(index)}
      className={cn(
        "lk-menu-row min-h-9",
        index === selected && "bg-[var(--sel)]",
      )}
    >
      {children}
    </button>
  );

  return (
    <LayerSurface><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-start justify-center bg-black/50 p-2 pt-[min(96px,14dvh)]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={onKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("ux.face-g5.palette.title")}
        className={`${BOX_FRAME} max-h-[min(480px,calc(0.7*var(--vvh,100dvh)))] w-full max-w-[560px] rounded-[16px] border border-[var(--lk-line)] bg-panel text-ink shadow-2xl`}
      >
        <BoxHead className="h-[52px] justify-start border-b border-[var(--lk-line-soft)] px-4">
          <Search size={16} className="shrink-0 text-ink-secondary" />
          <input
            role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
            aria-activedescendant={entries.length ? `${listId}-${selected}` : undefined}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("palette.placeholder")}
            aria-label={t("palette.searchLabel")}
            className="w-full min-w-0 bg-transparent text-[15px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          <kbd className={keyMark}>Esc</kbd>
        </BoxHead>
        <BoxBody id={listId} role="listbox" aria-label={t("palette.searchLabel")} className="p-1.5">
          {!q &&
            row("all-chats", 0, () => void activate({ kind: "all-chats" }), <>
              <MessageSquare size={16} className="shrink-0 text-ink-secondary" />
              <span className="truncate text-[13px] font-medium text-ink">{t("ux.face-g5.palette.all")}</span>
            </>)}
          {found === 0 && state.hydrated && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">
              {q ? t("ux.face-g5.palette.none", { query }) : t("ux.face-g5.palette.empty")}
            </div>
          )}
          {(bots.length > 0 || rooms.length > 0) && <div className={group}>{t("ux.face-g5.search.names")}</div>}
          {bots.map((bot, i) =>
            row(
              `bot:${bot.id}`,
              lead + i,
              () => void activate({ kind: "bot", bot }),
              <>
                <BotAvatar bot={bot} state="idle" size={20} animated={false} />
                <span className="truncate text-[13px] font-medium text-ink">{bot.name}</span>
                {bot.title && (
                  <span className="ml-auto min-w-0 truncate text-[12.5px] text-ink-secondary">{bot.title}</span>
                )}
              </>,
            ),
          )}
          {rooms.map((group, i) =>
            row(
              `room:${group.id}`,
              roomOffset + i,
              () => void activate({ kind: "room", group }),
              <>
                <Hash size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[13px] font-medium text-ink">{group.name}</span>
                <span className="lk-meta ml-auto">{t("ux.face-g5.palette.channel")}</span>
              </>,
            ),
          )}
          {settings.length > 0 && (
            <div className={group}>
              {t("settings.title")}
            </div>
          )}
          {settings.map((entry, i) =>
            row(
              `setting:${entry.id}`,
              settingOffset + i,
              () => void activate({ kind: "setting", section: entry.id }),
              <>
                <SettingsIcon size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[13px] font-medium text-ink">{settingsSectionLabel(entry.id)}</span>
                <span className="ml-auto min-w-0 truncate text-[12.5px] text-ink-secondary">{settingsGroupLabel(entry.group)}</span>
              </>,
            ),
          )}
          {q && messageHits.length > 0 && (
            <div className={group}>
              {t("ux.face-g5.search.messages")}
            </div>
          )}
          {q &&
            messageHits.map((hit, i) => {
              const before = hit.snippet.slice(0, hit.matchStart);
              const match = hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength);
              const after = hit.snippet.slice(hit.matchStart + hit.matchLength);
              return row(
                `msg:${hit.threadId}:${hit.messageId}`,
                messageOffset + i,
                () => void activate({ kind: "message", hit }),
                <>
                  <MessageSquare size={16} className="shrink-0 text-ink-secondary" />
                  <span dir="auto" className="min-w-0 flex-1 truncate">{before}<SearchMatch>{match}</SearchMatch>{after}</span>
                  <span className="lk-meta max-w-[42%] truncate">{hit.name}{hit.task ? ` · ${hit.task}` : ""}</span>
                </>,
              );
            })}
          {q &&
            row("all-results", found, () => void activate({ kind: "all-results", query: query.trim() }), <>
              <Search size={16} className="shrink-0 text-ink-secondary" />
              <span className="truncate text-[13px] font-medium text-ink">{t("ux.face-g5.palette.results", { query: query.trim() })}</span>
            </>)}
        </BoxBody>
        <BoxFoot className="lk-meta min-h-9 justify-start gap-4 border-t border-[var(--lk-line-soft)] px-4">
          <span><kbd className={keyMark}>↑</kbd> <kbd className={keyMark}>↓</kbd> {t("ux.face-g5.palette.move")}</span>
          <span><kbd className={keyMark}>Enter</kbd> {t("ux.face-g5.palette.open")}</span>
        </BoxFoot>
      </div>
    </div></LayerSurface>
  );
}
