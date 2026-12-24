// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useChatResource, type HitsPage } from "@/lib/chat-previews";
// ⌘K switcher: bots and rooms from local state, transcript hits from
// /api/search, and (0.1.62) the Settings pages whose words match, so
// "images" jumps straight to Settings > Images. The host owns each request.
import { useEffect, useRef, useState } from "react";
import { Bot as BotIcon, MessageSquare, Search, Settings as SettingsIcon, Users } from "lucide-react";
import { useStore, type AppSettingsSection, type Bot, type Group } from "@/state/store";
import type { PaletteRequest } from "./CommandPaletteHost";
import { useLayerContainer } from "./LayerSlot";
import { LayerSurface } from "./LayerSurface";
import { SETTINGS_SECTIONS, sectionsForSurface, settingsGroupLabel, settingsSectionLabel } from "@/lib/settings-sections";
import { useDesktopSurface } from "@/lib/use-surface";
import { t } from "@/lib/i18n";
import { rankByName } from "@/lib/palette-rank";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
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

  const activate = async (entry: PaletteEntry) => {
    if (!isCurrent() || !layer?.active) return;
    const originatingLayer = layer;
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

  const row = (key: string, index: number, onPick: () => void, children: React.ReactNode, twoLine = false) => (
    <button
      key={key}
      ref={index === selected ? selectedRef : undefined}
      onClick={onPick}
      // mousemove, not mouseenter: rows shifting under a resting pointer
      // (hits arriving) must not steal the keyboard selection
      onMouseMove={() => setCursor(index)}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left",
        twoLine && "flex-col items-stretch gap-0.5",
        index === selected ? "bg-raised" : "hover:bg-raised/50",
      )}
    >
      {children}
    </button>
  );

  return (
    <LayerSurface><div
      className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-start justify-center bg-black/50 p-6 pt-[calc(0.14*var(--vvh,100dvh))]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={onKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className={`${BOX_FRAME} max-h-[min(480px,calc(0.7*var(--vvh,100dvh)))] w-full max-w-[560px] rounded-xl border border-hairline/50 bg-card shadow-2xl shadow-black/60`}
      >
        <BoxHead className="justify-start border-b border-hairline/40 px-4 py-3">
          <Search size={16} className="shrink-0 text-ink-secondary" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("palette.placeholder")}
            aria-label={t("palette.searchLabel")}
            className="w-full bg-transparent text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          <kbd className="shrink-0 rounded-md border border-hairline/40 px-1.5 py-0.5 text-[11px] text-ink-secondary">
            esc
          </kbd>
        </BoxHead>
        <BoxBody className="p-2">
          {!q &&
            row("all-chats", 0, () => void activate({ kind: "all-chats" }), <>
              <MessageSquare size={16} className="shrink-0 text-ink-secondary" />
              <span className="truncate text-[14px] text-ink">All chats</span>
            </>)}
          {found === 0 && state.hydrated && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">
              {q ? `Nothing matches “${query}”` : "Nothing to switch to yet"}
            </div>
          )}
          {bots.length > 0 && (
            <div className="px-3 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              Bots
            </div>
          )}
          {bots.map((bot, i) =>
            row(
              `bot:${bot.id}`,
              lead + i,
              () => void activate({ kind: "bot", bot }),
              <>
                <BotIcon size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[14px] text-ink">{bot.name}</span>
                {bot.title && (
                  <span className="min-w-0 truncate text-[12.5px] text-ink-secondary">{bot.title}</span>
                )}
              </>,
            ),
          )}
          {rooms.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              Channels
            </div>
          )}
          {rooms.map((group, i) =>
            row(
              `room:${group.id}`,
              roomOffset + i,
              () => void activate({ kind: "room", group }),
              <>
                <Users size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[14px] text-ink">{group.name}</span>
              </>,
            ),
          )}
          {settings.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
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
                <span className="truncate text-[14px] text-ink">{settingsSectionLabel(entry.id)}</span>
                <span className="min-w-0 truncate text-[12.5px] text-ink-secondary">{settingsGroupLabel(entry.group)}</span>
              </>,
            ),
          )}
          {q && messageHits.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              Messages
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
                  <span className="flex items-center gap-2 truncate text-[13px] font-medium text-ink">
                    <MessageSquare size={13} className="shrink-0 text-ink-secondary" />
                    {hit.name}
                    {hit.task ? <span className="font-normal text-ink-secondary"> · {hit.task}</span> : null}
                  </span>
                  <span className="line-clamp-2 text-[12.5px] text-ink-secondary">
                    {before}<mark className="rounded-sm bg-accent/25 px-0.5 text-ink">{match}</mark>{after}
                  </span>
                </>,
                true,
              );
            })}
          {q &&
            row("all-results", found, () => void activate({ kind: "all-results", query: query.trim() }), <>
              <Search size={16} className="shrink-0 text-ink-secondary" />
              <span className="truncate text-[14px] text-ink">{`See all results for “${query.trim()}”`}</span>
            </>)}
        </BoxBody>
      </div>
    </div></LayerSurface>
  );
}
