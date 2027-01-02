// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// All chats (CHATS-FINDABILITY-DESIGN 3, slice 1): every chat the owner has
// with any bot or channel, newest first, grouped by day, 50 a page. Opened
// from the sidebar's All chats row, Mod+Shift+K, or a chat list's Expand
// (then filtered to that bot or channel). A title search filters the list on
// the server; from three characters the existing message search runs too,
// one row per chat, and opening a match lands on the message.
//
// Privacy: rows join chat records with owner-only summary previews; the message search asks for the chats view, where a
// forgotten line is never a hit (server/message-db.ts excludeForgotten).
import { ChatThreadMatches } from "./ChatThreadMatches";
import { useChatResource, type HitsPage } from "@/lib/chat-previews";
import { chatsEligible, useChatsGen, type ChatsGen } from "@/lib/chats-gen";
import { useEffect, useCallback, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, CalendarDays, MessageSquare, Pin, Search, SearchX, X } from "lucide-react";
import { localeCode, t } from "@/lib/i18n";
import { botRole } from "@/lib/bot-role";
import { api, useStore, type AppState, type Bot, type Group } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { OpenBotListButton } from "./OpenBotListButton";
import { cn } from "@/lib/cn";
import { plainText } from "@/lib/plain-text";
import { landOnSearchHit } from "@/lib/focus-message";
import type { SearchHit } from "@/lib/search-hit";
import { useRelativeNow } from "@/lib/relative-now";
import { escapeIsFree } from "@/lib/escape-layer";
import { dateBucket, formatListTime } from "@/lib/task-list";
import { chatsSectionsShown, chatsWaitingThreads } from "@/lib/chats-sections";
import { AllChatsSections } from "./AllChatsSections";
import { Badge, Count, Dot } from "./ui/Badge";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { Button, IconButton } from "./ui/Button";
import { Card } from "./ui/Card";
import { Chip, Chips } from "./ui/Chip";
import { EmptyState } from "./ui/EmptyState";
import { Field, Select } from "./ui/Field";
import { Notice, QuietLine } from "./ui/Notice";
import { PageArea } from "./ui/PageArea";
import { Lead, Row, Rows } from "./ui/Row";
import { Skeleton } from "./ui/Skeleton";
import {
  incompleteChatCount,
  CHAT_SEARCH_MIN,
  NO_CHATS,
  activeFilterCount,
  appendChatPage,
  chatTime,
  chatTitle,
  chatSnippet,
  chatDateRange,
  chatDateInput,
  chatDateValue,
  chatsRequestPath,
  chatsSearchPath,
  foldChatHits,
  groupChats,
  type ChatFilters,
  type ChatHitRow,
  type ChatPage,
  type ChatRow,
  type ChatSection,
  type HeldChats,
} from "@/lib/all-chats";

const DEBOUNCE_MS = 250;
/** A day's name stays in view while its chats scroll by. */
const DAY_HEAD = "lk-sub sticky top-0 z-10 bg-card pt-3";

type Owners = { bots: readonly Bot[]; groups: readonly Group[] };

const scopeFilters = (scope: AppState["allChatsScope"]): ChatFilters => ({ ...(scope?.botId ? { botId: scope.botId } : {}), ...(scope?.groupId ? { groupId: scope.groupId } : {}) });

function daySections(held: HeldChats, now: number, clock: { locale: string; timeZone?: string }): ChatSection[] {
  const date = new Intl.DateTimeFormat(clock.locale, { timeZone: clock.timeZone, dateStyle: "long" });
  const days = new Map<string, ChatRow[]>();
  const rows = [...held.pinned, ...held.chats].sort((a, b) => chatTime(b) - chatTime(a));
  for (const row of rows) {
    const at = chatTime(row);
    const bucket = dateBucket(at, now, clock);
    const label = bucket.key === "today" || bucket.key === "yesterday" ? bucket.label : date.format(at);
    const day = days.get(label);
    if (day) day.push(row);
    else days.set(label, [row]);
  }
  // Keep the existing pin order and routine folds inside each calendar day.
  return Array.from(days, ([label, chats]) => ({
    label, key: String(chatTime(chats[0]!)),
    entries: groupChats({ pinned: [], chats }, now, clock).flatMap(section => section.entries),
  }));
}

function chatSummary(held: HeldChats, locale: string) {
  const rows = [...held.pinned, ...held.chats];
  const bots = new Set(rows.map(row => row.botId).filter(Boolean)).size;
  const projects = new Set(rows.filter(row => row.place?.kind === "project").map(row => row.place!.groupId)).size;
  const channels = new Set(rows.filter(row => row.place?.kind !== "project").map(row => row.place?.groupId ?? row.groupId).filter(Boolean)).size;
  const owners = [
    bots && t(bots === 1 ? "ux.face-g1c.bot" : "ux.face-g1c.bots", { count: bots }),
    projects && t(projects === 1 ? "ux.face-g1c.project" : "ux.face-g1c.projects", { count: projects }),
    channels && t(channels === 1 ? "ux.face-g1c.channel" : "ux.face-g1c.channels", { count: channels }),
  ].filter((part): part is string => !!part);
  const chats = t(held.total === 1 ? "ux.face-g1c.chat" : "ux.face-g1c.chats", { count: held.total });
  return owners.length ? t("ux.face-g1c.with", { chats, owners: new Intl.ListFormat(locale).format(owners) }) : chats;
}

export function AllChatsPage({ onClose }: { onClose?: () => void } = {}) {
  const { state, dispatch } = useStore();
  const scope = state.allChatsScope;
  const [filters, setFilters] = useState<ChatFilters>(() => scopeFilters(scope));
  const [archiveCounts, setArchiveCounts] = useState<Record<string, number>>({});
  // Archived is a global request; folded and open limits share its count.
  const archiveScope = "archived";
  const rememberArchiveCount = useCallback((count: number) => setArchiveCounts(old => old[archiveScope] === count ? old : { ...old, [archiveScope]: count }), []);
  const [query, setQuery] = useState(scope?.query ?? "");
  // Each showAllChats is a new scope object: with the page open it is a fresh view. "See all results" replaces the
  // search, the palette's plain All chats row clears a search it carried, and filters set by hand go too.
  const shownScope = useRef(scope);
  useEffect(() => { if (shownScope.current === scope) return; shownScope.current = scope; setQuery(scope?.query ?? ""); setFilters(scopeFilters(scope)); }, [scope]);
  const q = query.trim();
  const path = chatsRequestPath(filters, null, q);
  const list = useChatResource<ChatPage>(path, undefined, q ? DEBOUNCE_MS : 0);
  const searchPath = chatsSearchPath(q, filters);
  const search = useChatResource<HitsPage>(q.length >= CHAT_SEARCH_MIN ? searchPath : null, undefined, DEBOUNCE_MS);
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  useEffect(() => { setCursors([null]); setPageIndex(0); }, [path, list.listGen?.epoch, list.listGen?.rev, list.replacement]);
  const held = useMemo(() => list.data ? appendChatPage(NO_CHATS, list.data, true) : NO_CHATS, [list.data]);
  const filtered = !!q || activeFilterCount(filters) > 0;
  // Retain numbers alone when the server replaces the unfiltered page with search results.
  const [overview, setOverview] = useState<{ total: number; unread?: number; gen: ChatsGen | null }>();
  useEffect(() => {
    if (filtered || !list.data) return;
    const rows = [...held.pinned, ...held.chats];
    setOverview({ total: held.total, unread: held.total === rows.length ? rows.filter(row => row.unread).length : undefined, gen: list.listGen });
  }, [filtered, held, list.data, list.listGen]);
  const current = overview && chatsEligible(overview.gen) ? overview : undefined;
  const unread = useChatResource<ChatPage>(current && current.unread === undefined ? chatsRequestPath({ unread: true }, null, "", 1) : null);
  const chief = state.bots.find(bot => !bot.hidden && botRole(bot) === "chief");
  const loading = !list.data && !list.error ? "first" : list.loading ? "more" : null;
  const failed = list.error ? String(list.error) : null;
  const hits = search.eligible ? search.data?.hits ?? null : null;
  const hitsNext = search.data?.next;
  const hitsPartial = search.data?.partial === true;
  const loadingHits = search.loading;
  const hitsFailed = search.error ? String(search.error) : null;
  const loadPage = (before: string | null, index: number) => {
    list.more(chatsRequestPath(filters, before, q), undefined, () => {
      setCursors(previous => [...previous.slice(0, index), before]); setPageIndex(index);
    });
  };
  const loadMore = () => { if (held.next) loadPage(held.next, pageIndex + 1); };
  const loadMoreHits = () => { if (hitsNext) search.more(chatsSearchPath(q, filters, 40, hitsNext), (old, page) => ({ ...page, hits: [...old.hits, ...page.hits.filter(hit => !old.hits.some(row => row.threadId === hit.threadId))] })); };
  const waitingThreads = useMemo(() => chatsWaitingThreads(state.bots), [state.bots]);
  const hitRows = hits ? foldChatHits(hits, {}, () => ({})) : null;

  const close = onClose ?? (() => dispatch({ type: "closeAllChats" }));
  const openRow = (row: ChatRow) => {
    if (row.groupId) {
      dispatch({ type: "select", id: row.groupId, threadId: row.threadId });
      const group = state.groups.find((candidate) => candidate.id === row.groupId);
      if (group && group.threadId !== row.threadId) dispatch({ type: "switchGroupTask", groupId: row.groupId, threadId: row.threadId });
      return;
    }
    if (row.botId) {
      dispatch({ type: "select", id: row.botId, threadId: row.threadId });
      dispatch({ type: "switchTask", botId: row.botId, threadId: row.threadId });
    }
  };
  const openHit = (hit: SearchHit) => {
    landOnSearchHit(hit, state, dispatch).catch((error: unknown) => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) }));
  };

  return (
    <AllChatsView
      archivedCount={archiveCounts[archiveScope]}
      onArchivedCount={rememberArchiveCount}
      waitingThreads={waitingThreads}
      totalChats={current?.total}
      unreadCount={current?.unread ?? (unread.eligible ? unread.data?.total : undefined)}
      ask={chief && q ? { name: chief.name, send: () => {
        dispatch({ type: "select", id: chief.id, threadId: chief.threadId });
        dispatch({ type: "send", botId: chief.id, threadId: chief.threadId, text: t("ux.face-g1c.find", { words: q }), noSteer: true });
      } } : undefined}
      bots={state.bots}
      groups={state.groups}
      filters={filters}
      onFilters={setFilters}
      query={query}
      onQuery={setQuery}
      held={held}
      listGen={list.listGen}
      loading={loading}
      failed={failed}
      hitRows={q.length >= CHAT_SEARCH_MIN ? hitRows : null}
      searchingMessages={q.length >= CHAT_SEARCH_MIN && hits === null && !hitsFailed}
      hitsPartial={hitsPartial}
      onMoreHits={hitsNext ? loadMoreHits : undefined}
      loadingHits={loadingHits}
      hitsFailed={hitsFailed}
      onRetryHits={search.refresh}
      onOpenRow={openRow}
      onOpenHit={openHit}
      onRetry={list.refresh}
      onLoadMore={loadMore}
      onPrevious={pageIndex > 0 ? () => loadPage(cursors[pageIndex - 1] ?? null, pageIndex - 1) : undefined}
      pageIndex={pageIndex}
      onClose={close}
    />
  );
}

export interface AllChatsViewProps extends Owners {
  totalChats?: number;
  unreadCount?: number;
  ask?: { name: string; send: () => void };
  filters: ChatFilters;
  onFilters: (next: ChatFilters) => void;
  query: string;
  onQuery: (next: string) => void;
  held: HeldChats;
  listGen?: ChatsGen | null;
  loading: "first" | "more" | null;
  failed: string | null;
  /** message matches, one row per chat; null when no message search is running */
  hitRows: ChatHitRow[] | null;
  searchingMessages: boolean;
  hitsPartial: boolean;
  onMoreHits?: () => void;
  loadingHits?: boolean;
  hitsFailed: string | null;
  onRetryHits?: () => void;
  onOpenRow: (row: ChatRow) => void;
  onOpenHit: (hit: SearchHit) => void;
  onRetry?: () => void;
  onLoadMore: () => void;
  onPrevious?: () => void;
  pageIndex?: number;
  onClose: () => void;
  /** GET a chats page (the Archived section's count and rows); tests pass a fake. */
  fetchPage?: (path: string) => Promise<ChatPage>;
  /** Kept above conditional section mounting. */
  archivedCount?: number;
  onArchivedCount?: (count: number) => void;
  /** Tests: supplied rows need their own generation; otherwise only count is retained. */
  archived?: { total: number; rows: ChatRow[]; gen?: ChatsGen };
  /** Threads waiting on the owner, worked out once from the store (chatsWaitingThreads), so a render never walks a bot's chat history. */
  waitingThreads?: ReadonlySet<string>;
  /** tests: owner rows and older folds open at start, by key ("bots:ember", "older:channels") */
  sectionsOpen?: readonly string[];
  /** Clock overrides for tests. */
  now?: number;
  timeZone?: string;
  locale?: string;
}

/** A preview as plain words: no markdown marks, also when the server's cut left one half of a pair behind. A reply that is
 *  nothing but code keeps its own text. */
export function chatPreview(row: Pick<ChatRow, "snippet" | "lastRole" | "lastFrom" | "groupId">): string {
  const { snippet = "", lastRole, lastFrom, groupId } = row;
  const words = plainText(snippet).replace(/```\w*/g, "").replace(/(?<=^|[\s("“])\*{1,3}(?=\S)|(?<=\S)\*{2,3}(?=\s|$)/g, "").trim();
  return chatSnippet({ snippet: words || snippet, lastRole, lastFrom, groupId });
}

/** A message match without its marks, when the matched words are still there to point at. */
function cleanMatch(hit: SearchHit) {
  const match = hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength);
  const words = plainText(hit.snippet), at = match ? words.toLowerCase().indexOf(match.toLowerCase()) : -1;
  const [text, start] = at < 0 ? [hit.snippet, hit.matchStart] : [words, at];
  return { before: text.slice(0, start), match: text.slice(start, start + hit.matchLength), after: text.slice(start + hit.matchLength) };
}

// Back, Close and Escape return to the same place.
export function AllChatsBack({ onClose }: { onClose: () => void }) {
  return <Button kind="quiet" icon={ArrowLeft} onClick={onClose} data-icon-only="" data-all-chats-back aria-label={t("allChats.back")} title={t("allChats.backHint")}><span className="sr-only">{t("allChats.back")}</span></Button>;
}

export function AllChatsClose({ onClose }: { onClose: () => void }) {
  return <IconButton icon={X} name={t("allChats.close")} onClick={onClose} data-all-chats-close />;
}

export function AllChatsView(props: AllChatsViewProps) {
  const proof = useChatsGen();
  const eligible = chatsEligible(props.listGen, proof);
  const { bots, groups, filters, onFilters, query, onQuery, held, loading, failed, hitRows, onClose } = props;
  const relativeNow = useRelativeNow();
  const now = props.now ?? relativeNow;
  const locale = props.locale ?? localeCode();
  const clock = { timeZone: props.timeZone, locale };
  const hour = useMemo(() => new Intl.DateTimeFormat(locale, { timeZone: props.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }), [locale, props.timeZone]);
  const sections = useMemo<ChatSection[]>(() => daySections(held, now, clock), [held, now, props.timeZone, locale]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const search = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const q = query.trim();

  useEffect(() => { search.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Only when nothing is open on top: a dialog, menu or picker closes first (src/lib/escape-layer.ts).
      if (!escapeIsFree(event, document)) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = 0; setExpanded(new Set()); }, [held]);

  const visibleBots = bots.filter((bot) => !bot.hidden || filters.archived);
  const places = groups.filter((group) => !group.dm && (!group.hidden || filters.archived));
  const projects = places.filter((group) => group.channelProject);
  const channels = places.filter((group) => !group.channelProject);
  const set = (patch: Partial<ChatFilters>) => onFilters({ ...filters, ...patch });
  const toggle = (key: "pinned" | "unread" | "archived" | "routines") => set({ [key]: !filters[key] });
  const filterCount = activeFilterCount(filters);
  const shown = held.pinned.length + held.chats.length;
  const scopeName = filters.botId ? bots.find((bot) => bot.id === filters.botId)?.name : filters.groupId && filters.groupId !== "direct" ? groups.find((group) => group.id === filters.groupId)?.name : undefined;

  const filtered = !!q || filterCount > 0;
  const clear = () => { onFilters({}); onQuery(""); search.current?.focus(); };
  const complete = held.total === shown;
  const summary = useMemo(() => chatSummary(held, locale), [held, locale]);
  const noMatch = filtered && loading === null && !failed && shown === 0 && !held.next &&
    !props.searchingMessages && !props.hitsFailed && !props.hitsPartial && !props.loadingHits && !props.onMoreHits &&
    (q.length < CHAT_SEARCH_MIN || hitRows?.length === 0);
  const emptyWords = () => {
    const names = [
      bots.find(bot => bot.id === filters.botId)?.name,
      filters.groupId === "direct" ? t("ux.face-g1c.direct") : groups.find(group => group.id === filters.groupId)?.name,
      filters.date && t(`ux.face-g1c.${filters.date}`),
      filters.pinned && t("ux.face-g1c.pinned"), filters.unread && t("ux.face-g1c.unread"),
      filters.archived && t("ux.face-g1c.archived"), filters.routines && t("ux.face-g1c.runs"),
    ].filter(Boolean).join(", ");
    if (!q) return <><span>No chats match these filters.</span> {names}</>;
    if (q.length < CHAT_SEARCH_MIN) return names ? t("ux.face-g1c.filteredTitles", { words: q, filters: names })
      : `No chat titles match “${q}”. Try a shorter word, or clear the filters.`;
    if (filters.unread && filterCount === 1) return t("ux.face-g1c.unreadWords", { words: q });
    if (names) return t("ux.face-g1c.filteredWords", { words: q, filters: names });
    return t("ux.face-g1c.words", { words: q });
  };

  const ownerOf = (row: { botId?: string; groupId?: string }) => {
    const bot = row.botId ? bots.find((candidate) => candidate.id === row.botId) : undefined;
    const group = row.groupId ? groups.find((candidate) => candidate.id === row.groupId) : undefined;
    return { bot, group, name: bot?.name ?? (group ? `#${group.name}` : "A removed bot") };
  };
  const avatar = (row: Pick<ChatRow, "botId" | "groupId" | "place">) => {
    const { bot, group } = ownerOf(row);
    const place = group ?? groups.find(candidate => candidate.id === row.place?.groupId);
    const members = place?.memberIds.slice(0, 2).map(id => bots.find(candidate => candidate.id === id)).filter((member): member is Bot => !!member);
    if (members?.length) return <span className="flex -space-x-2">{members.map(member => <BotAvatar key={member.id} bot={member} state="idle" size={24} animated={false} />)}</span>;
    return bot ? <BotAvatar bot={bot} state="idle" size={36} animated={false} /> : <Lead icon={MessageSquare} />;
  };
  const time = (at: number, dated = false) => <time dateTime={new Date(at).toISOString()}> {dated ? hour.format(at) : formatListTime(at, now, clock)}</time>;
  /** "Juno · Install the image tool": a long name stops at two fifths of the page, so its title is still read. */
  const nameAndTitle = (name: string, title: string) => (
    <>
      <span className="max-w-[40cqw] shrink-0 truncate @max-[340px]/lk-page:max-w-[22cqw]">{name}</span>
      <span aria-hidden="true" className="font-normal text-ink-secondary">·</span>
      <span dir="auto" className="min-w-0 truncate">{title}</span>
    </>
  );

  const renderRow = (row: ChatRow, inFold = false, previewEligible = eligible, dated = true) => {
    const owner = ownerOf(row);
    const title = chatTitle(row.title, Boolean(row.routine));
    const place = row.place?.name ?? owner.group?.name;
    const labels = [row.place?.kind === "project" && "Project", row.routine && !inFold && "Routine", row.archived && "Archived"];
    const preview = previewEligible ? chatPreview(row) : t("chats.previews.checking");
    return (
      <Row
        key={row.threadId}
        lead={avatar(row)}
        title={
          <span data-chat-row={row.threadId} className={cn("flex min-w-0 items-center gap-1", row.unread && "font-semibold")}>
            {place && !row.botId && (place === title || title === "New chat")
              ? <span className="truncate">{place}</span> : nameAndTitle(owner.name, title)}
            {place && row.botId && <span className="max-w-[35%] truncate text-ink-secondary" title={place}>{place}</span>}
            {row.place?.kind === "channel" && <Badge>Channel</Badge>}
            {row.pinned && <span className="sr-only" aria-label="Pinned">Pinned</span>}
            {row.unread && <span className="sr-only">Unread</span>}
          </span>
        }
        meta={[...labels, preview].filter(Boolean).join(" · ")}
        trail={<>
          {props.waitingThreads?.has(row.threadId) && <Badge tone="accent">{t("nav.needsYou")}</Badge>}
          {row.pinned && <Pin aria-hidden="true" size={14} />}
          {row.unread && <Dot tone="accent" />}
          {time(chatTime(row), dated)}
        </>}
        onOpen={() => props.onOpenRow(row)}
      />
    );
  };

  const flip = (key: string) => setExpanded((before) => { const next = new Set(before); if (next.has(key)) next.delete(key); else next.add(key); return next; });

  const renderSection = (section: ChatSection) => (
    <section key={section.key} aria-labelledby={`all-chats-${section.key}`} className="pb-1">
      <h3 id={`all-chats-${section.key}`} className={DAY_HEAD}>{section.label}</h3>
      <div className="px-2">
        <Rows>
          {section.entries.map((entry) => {
            if (entry.type === "chat") return renderRow(entry.row);
            const key = `${section.key}:${entry.id}`, open = expanded.has(key);
            return (
              <Row
                key={`runs-${section.key}-${entry.id}`}
                lead={avatar(entry.latest)}
                title={<span className="flex min-w-0 items-center gap-1.5"><span className="truncate">{`${entry.routineName} · ${entry.runs.length} runs`}</span><Badge>Routine</Badge></span>}
                trail={time(chatTime(entry.latest), true)}
                onOpen={() => flip(key)}
                expanded={open}
              >
                {open && <Rows label={`${entry.routineName} runs`}>{entry.runs.map((run) => renderRow(run, true))}</Rows>}
              </Row>
            );
          })}
        </Rows>
      </div>
    </section>
  );

  const renderHit = ({ hit, count, countComplete }: ChatHitRow) => {
    const owner = ownerOf(hit);
    const { before, match, after } = cleanMatch(hit);
    const folds = count > 1 || !countComplete, key = `hit:${hit.threadId}`, open = expanded.has(key);
    return (
      <Row
        key={hit.threadId}
        wrap
        lead={avatar(hit)}
        title={<span data-chat-hit={hit.threadId} className="flex min-w-0 items-center gap-1.5">{nameAndTitle(owner.name, hit.task ? chatTitle(hit.task) : "Chat")}</span>}
        meta={
          <>
            {before}<mark className="rounded-sm bg-accent/25 px-0.5 text-ink">{match}</mark>{after}
            {!countComplete ? <span>{` · ${incompleteChatCount(count)}`}</span> : count > 1 && <span>{` · ${count} matches`}</span>}
          </>
        }
        trail={time(hit.at)}
        onOpen={() => { if (folds) flip(key); else props.onOpenHit(hit); }}
        expanded={folds ? open : undefined}
      >
        {open && <ChatThreadMatches query={q} threadId={hit.threadId} filters={filters} onOpen={props.onOpenHit} />}
      </Row>
    );
  };

  const matching = hitRows !== null || props.searchingMessages || Boolean(props.hitsFailed);
  const listed = loading !== "first" && shown > 0;

  return (
    <main aria-label={scopeName ? `Chats with ${scopeName}` : "All chats"} className={cn(BOX_FRAME, "h-full min-w-0 flex-1 bg-app text-ink [&_.lk-wrap]:max-w-[1044px] [&_.lk-row-lead]:w-9 [&_.lk-row:has(.lk-row-meta)]:min-h-14")}>
      <BoxHead>
        <PageArea head narrow>
          <div className="lk-page-head items-start gap-x-2">
            <span className="empty:hidden [&>button]:min-h-11 [&>button]:min-w-11 [&>button]:px-[13px] md:hidden"><OpenBotListButton /></span>
            <AllChatsBack onClose={onClose} />
            <div className="min-w-0 flex-1">
              <h1 id="all-chats-title" className="lk-page-title">{t("ux.face-g1c.title")}</h1>
              {loading !== "first" && !failed && <p className="mt-1 truncate text-sm font-medium">
                {scopeName ? `Chats with ${scopeName}` : filtered && props.totalChats !== undefined && !filters.archived && !filters.routines && (!q || noMatch)
                  ? t("ux.face-g1c.matched", { count: held.total, total: props.totalChats })
                  : q && matching && !noMatch ? null : complete ? summary : <Count value={held.total} />}
              </p>}
            </div>
            {/* Under 640 px of page the search takes a line of its own and the X stays at the top right (Sean 11-03). */}
            <div role="search" className="w-[260px] min-w-0 @max-[640px]/lk-page:order-last @max-[640px]/lk-page:w-full">
              <Field ref={search} icon={Search} label={t("ux.face-g1c.all")} placeholder={t("ux.face-g1c.all")} value={query} onChange={(event) => onQuery(event.target.value)} />
            </div>
            <AllChatsClose onClose={onClose} />
          </div>

          <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-2 [&_select]:[field-sizing:content]">
            <Select label="Bot" value={filters.botId ?? ""} onChange={(event) => set({ botId: event.target.value || undefined })} className="max-w-56">
              <option value="">Any bot</option>
              {visibleBots.map((bot) => <option key={bot.id} value={bot.id}>{bot.hidden ? `${bot.name} (archived)` : bot.name}</option>)}
            </Select>
            <Select label="Project or channel" value={filters.groupId ?? ""} onChange={(event) => set({ groupId: event.target.value || undefined })} className="max-w-56">
              <option value="">Any project or channel</option>
              <option value="direct">{t("ux.face-g1c.direct")}</option>
              {projects.length > 0 && <optgroup label="Projects">{projects.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</optgroup>}
              {channels.length > 0 && <optgroup label="Channels">{channels.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</optgroup>}
            </Select>
            <Select label="Date" value={filters.date ?? ""} onChange={event => set(chatDateRange((event.target.value || undefined) as ChatFilters["date"], now))}>
              <option value="">Any date</option><option value="today">{t("ux.face-g1c.today")}</option><option value="week">{t("ux.face-g1c.week")}</option><option value="month">{t("ux.face-g1c.month")}</option><option value="custom">{t("ux.face-g1c.custom")}</option>
            </Select>
            {filters.date === "custom" && <>
              <Field type="date" icon={CalendarDays} label="From date" className="w-auto" value={chatDateValue(filters.dateFrom)} onChange={event => set({ dateFrom: chatDateInput(event.target.value) })} />
              <Field type="date" icon={CalendarDays} label="Through date" className="w-auto" value={chatDateValue(filters.dateTo, true)} onChange={event => set({ dateTo: chatDateInput(event.target.value, true) })} />
            </>}
            <div className="min-w-0 @min-[900px]/lk-page:ms-2 @max-[520px]/lk-page:basis-full @max-[520px]/lk-page:py-1">
              <Chips label="Show only">
                <Chip on={Boolean(filters.pinned)} onClick={() => toggle("pinned")} className="[&>span]:inline-flex [&>span]:items-center [&>span]:gap-1">{t("ux.face-g1c.pinned")}<Pin className="order-first" size={14} aria-hidden="true" /></Chip>
                <Chip on={Boolean(filters.unread)} onClick={() => toggle("unread")} aria-label={t("ux.face-g1c.unread")} count={props.unreadCount}>{t("ux.face-g1c.unread")}</Chip>
                <Chip on={Boolean(filters.archived)} onClick={() => toggle("archived")}>{t("ux.face-g1c.archived")}</Chip>
                <Chip on={Boolean(filters.routines)} onClick={() => toggle("routines")}>{t("ux.face-g1c.runs")}</Chip>
              </Chips>
            </div>
            {filtered && <Button className="ms-auto" kind="quiet" icon={X} onClick={clear}>{t("ux.face-g1c.clear")}</Button>}
          </div>
        </PageArea>
      </BoxHead>

      <BoxBody ref={scroller}>
        <PageArea narrow>
          {props.onPrevious && <Button icon={ArrowUp} disabled={loading !== null} onClick={props.onPrevious} className="self-start">Show newer chats</Button>}
          {matching && !noMatch && (
            <Card title={hitRows ? `Matches in messages · ${hitRows.length} ${hitRows.length === 1 ? "chat" : "chats"}` : "Matches in messages"}>
              {props.searchingMessages && <div className="px-2 pb-2"><Skeleton shape="rows" label={`Searching your messages for “${q}”…`} /></div>}
              {props.hitsFailed && <div className="px-4 pb-4"><Notice tone="bad" title="Could not search messages." action={props.onRetryHits && <Button onClick={props.onRetryHits}>Try again</Button>} /></div>}
              {props.hitsPartial && hitRows && <p className="lk-meta px-4 pb-2">{hitRows.length ? "Showing matches from your most recent messages. " : null}{t("ux.face-g1c.preparing")}</p>}
              {hitRows && !props.hitsPartial && hitRows.length === 0 && <QuietLine icon={SearchX}>{`No messages match “${q}”.`}</QuietLine>}
              {hitRows && hitRows.length > 0 && <Rows>{hitRows.map(renderHit)}</Rows>}
              {props.onMoreHits && <div className="px-4 pb-4"><Button disabled={props.loadingHits} onClick={props.onMoreHits}>{props.loadingHits ? "Loading matches…" : "More results"}</Button></div>}
            </Card>
          )}

          {failed && <Notice tone="bad" title="Could not load your chats." action={<Button onClick={() => props.onRetry ? props.onRetry() : onFilters({ ...filters })}>Try again</Button>} />}
          {held.partial && <p role="status" className="lk-meta">{t("chats.previews.partial")}</p>}
          {loading === "first" && <Card title={q ? "Chat titles" : undefined}><div className="p-2"><Skeleton shape="rows" label={q ? "Looking through your chat titles…" : "Loading your chats…"} /></div></Card>}
          {noMatch ? (
            <Card className="[&_.lk-empty]:py-14 [&_.lk-empty-text]:break-words">
              <EmptyState icon={Search} title={t("ux.face-g1c.none")} text={emptyWords()} actions={<>
                <Button onClick={clear}>{t("ux.face-g1c.clear")}</Button>
                {q && filterCount > 0 && <Button onClick={() => { onFilters({}); search.current?.focus(); }}>{t("ux.face-g1c.all")}</Button>}
                {q && props.ask && <Button kind="quiet" onClick={props.ask.send}>{t("ux.face-g1c.ask", { name: props.ask.name })}</Button>}
              </>} />
            </Card>
          ) : loading !== "first" && !failed && shown === 0 && (
            q ? <Card title="Chat titles"><QuietLine icon={SearchX}>{`No chat titles match “${q}”. Try a shorter word, or clear the filters.`}</QuietLine></Card>
              : <Card><EmptyState icon={MessageSquare} title="No chats yet" text="Start one with any bot." /></Card>
          )}
          {loading !== "first" && (chatsSectionsShown(held.total, q, filterCount, props.pageIndex) ? (
            <AllChatsSections
              rows={[...held.pinned, ...held.chats]}
              now={now}
              waiting={(row) => (props.waitingThreads?.has(row.threadId) ? 1 : 0)}
              ownerName={(row) => (row.place ? row.place.name : ownerOf(row).name)}
              avatar={avatar}
              preview={chatPreview}
              time={(at) => formatListTime(at, now, clock)}
              renderChat={(row, allowed) => renderRow(row, false, allowed, false)}
              listGen={props.listGen}
              onOpenRow={props.onOpenRow}
              fetchPage={props.fetchPage ?? api}
              archivedCount={props.archivedCount}
              onArchivedCount={props.onArchivedCount}
              archived={props.archived}
              expanded={props.sectionsOpen}
            />
          ) : listed && <Card title={q ? "Chat titles" : undefined}>{sections.map(renderSection)}</Card>)}
          {held.next && loading !== "first" && (
            <Button icon={ArrowDown} disabled={loading === "more"} onClick={props.onLoadMore} className="w-full">
              {loading === "more" ? "Loading chats…" : `Show older chats (${(props.pageIndex ?? 0) * 50 + shown} of ${held.total} shown)`}
            </Button>
          )}
        </PageArea>
      </BoxBody>
    </main>
  );
}
