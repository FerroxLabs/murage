import { createPortal } from "react-dom";
import { windowTools } from "./SidebarWindow";
import { canRecommendModel } from "../../shared/local-models.ts";
import { imeComposing } from "@/lib/composer-enter";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent as ReactFormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ArrowRight, Clock, Funnel, Inbox as InboxIcon, RefreshCw, Search } from "lucide-react";
import { isPlainChatGpt, payerOf, pickerModels } from "@/lib/provider-model-picker";
import { findTask } from "@/lib/task-window";
import { api, useStoreIfAny } from "@/state/store";
import { LearningPausedCard } from "./LearningPausedCard";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { Badge, Count } from "./ui/Badge";
import { Button, IconButton } from "./ui/Button";
import { Card } from "./ui/Card";
import "./needs/needs-page.css";
import { Segmented } from "./ui/Segmented";
import { useReminderLine } from "./needs/NeedsExtras";
import { Chip } from "./ui/Chip";
import { EmptyState } from "./ui/EmptyState";
import { Field, Select } from "./ui/Field";
import { Notice, QuietLine } from "./ui/Notice";
import { PageArea } from "./ui/PageArea";
import { Row, Rows } from "./ui/Row";
import { Skeleton } from "./ui/Skeleton";
import { EngineNeedCard, HealthNeedCard } from "./health/HealthNeedCard";
import { engineNeed } from "@/lib/engine-need";
import { firstRunOwnsMainView } from "@/lib/first-run";
import { useEngineReading } from "@/components/today/use-engine-health";
import { opensPurchasePages } from "@/lib/native-shell";
import type { Message, OptionCardData } from "@/state/store";
import { waitingCount, requestKey, type InboxItem, type InboxLink, type InboxPage, type InboxStateUpdate, type InboxView, type RoutineRollup } from "../../shared/inbox";
import { requestRisk, InboxQuickAnswer, WRAPS, InboxRequestAnswer, inlineAnswerKind, isOwnWriteCard, readRequestCard, requestHeadline, requestSummary } from "./InboxRequest";
import { useSetupView } from "./FirstRunChrome";
import { grokMoveOwed } from "../../shared/setup";
import { inboxTabCounts, signedOutCopy, signedOutEngineIds, signedOutEngineRows, type SignedOutEngineRow } from "@/lib/signed-out-engines";
import { usePageVisible } from "@/lib/page-visible";
import { onInboxChanged, refreshInboxCounts } from "@/lib/inbox-changed";
import { backupWaitingSentence } from "../../shared/backup-waiting";
import { backupNoticeSentence } from "../../shared/backup-capture-failure.mjs";
import { t } from "@/lib/i18n";
import { DiskLowCard } from "./DiskLowCard";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
import { OwnWriteCard } from "./LazyChatCards";
import { InboxEngineSignInRow } from "./InboxEngineSignInRow";
import { ReconnectAppsNeedsYou } from "./ReconnectAppsBanner";
import { GoneNeedsRow, NeedsRow } from "./needs/NeedsRow";
import { offerSnoozeUndo } from "./needs/snooze-undo";
import { BotAvatar } from "./Avatar";
import { NEEDS_GROUP_AFTER, botChips, createSnoozeReturns, groupNeeds, needsKeyAction, nextAfterAnswer, cameBack, doorOrder, isHeldActivation, snoozeTarget, waitingSinceTime } from "@/lib/needs-keys";
import { isEditableTarget, undoHost } from "@/lib/undo";
import { showSnoozeReturn } from "@/lib/notify";
import { ApproveAllButton } from "./ApproveAll";
import { approveAllHint } from "@/lib/approve-all";
import { approveAllCounts } from "../../shared/approve-all-counts";
import { bulkReadyRows, needsOneLook, rowKey, rowKind, rowLine, rowMeta } from "@/lib/approval-row";
import { InboxEngineSignIn } from "./cloud/InboxEngineSignIn";
import { isCloudHome } from "@/lib/cloud-workspace";
import { isQuestionCard } from "../../shared/questions";

const ProjectRows=lazy(()=>import("./ProjectInboxRows"));
// One timer per row snoozed from the door, kept while the app is open (not while this page is), so the
// "came back" notification still lands after the owner has gone to another view.
const snoozeReturns = createSnoozeReturns();
// Learning suggestions and their screen copy load the first time the inbox has one (spec §6).
const LearningSuggestions = retryableLazy(() => import("./InboxLearningSuggestions").then((module) => ({ default: module.InboxLearningSuggestions })));
// Memories the bots would like to keep load the first time the inbox has some.
const GrokPlan = retryableLazy(() => import("./GrokPlan").then((module) => ({ default: module.GrokPlanCard })));
const MemoryWaitingCards = retryableLazy(() => import("./InboxMemoryWaiting").then((module) => ({ default: module.InboxMemoryWaiting })));
const classicButton = "min-h-10 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
// The selected view is a filled chip, not a grey one with a slightly
// different edge: on the control tone the old `border-accent bg-accent/10`
// was invisible at a glance, so all four tabs read as "not selected".
//
// Built without the shared button class on purpose. Adding `bg-accent
// text-accent-ink` ON TOP of that class leaves `bg-control` in the list too,
// and which one paints is decided by stylesheet order, not by the order the
// names appear here — which is how white ink ended up on a light grey chip
// at 1.48:1.
const tabBase = "min-h-10 rounded-lg border px-3 py-2 text-[13px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const viewTab = (selected: boolean) =>
  `${tabBase} ${selected
    ? "border-accent bg-accent font-medium text-accent-ink hover:brightness-110"
    : "border-hairline/50 bg-control text-ink hover:bg-raised-hover"}`;
const field = "min-h-10 min-w-0 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";
const statusLabel = (status: string) => status.replaceAll("-", " ").replace(/^./, first => first.toUpperCase());
/** "Ember · Weekly report" is the thread's label; the bot is its first part. */
export const botNameFromSource = (sourceLabel: string) => sourceLabel.split(" · ")[0]?.trim() ?? "";
/** How many waiting requests the Inbox reads the live card for in one page.
 * Bounded so a workspace with a wall of them does not open a wall of reads. */
const INLINE_CARD_LIMIT = 10;
/** The Needs you door reads every waiting request on its page (25 at most): each row says WHAT it asks, and a plain
 *  one answers from the row (NEEDSYOU-INLINE-APPROVE), so no row is left a blind "Approval requested". */
const DOOR_CARD_LIMIT = 25;

const ORDER_KEY = "murage-needs-order";
type Order = "urgency" | "bot";
function savedOrder(): Order | undefined {
  try {
    const value = localStorage.getItem(ORDER_KEY);
    if (value === "bot" || value === "urgency") return value;
  } catch { /* Device storage may be unavailable. */ }
}

const viewLabel = (view: InboxView) => {
  switch (view) {
    case "decisions": return t("ux.l2a.door.needsYou");
    case "approvals": return t("settings.search.approveAll.path");
    case "questions": return t("ux.l2b.list.questions");
    case "connections": return t("settings.group.reach");
    case "routines": return t("nav.routines");
    case "results": return t("learningScreen.results.heading");
    default: return t("ux.l2b.list.all");
  }
};

/** Opening navigates to the exact persisted source; a waiting request can
 * also be read and answered here, through the conversation's own routes. */
/**
 * THE FIVE LISTS, THEIR WORDS, AND WHICH OF THEM MAY SHOW A NUMBER.
 *
 * Exported so the tabs, the sentence under the heading and the empty state
 * cannot drift apart, and so a test can assert the rule below without
 * rendering the dialog.
 *
 * THE RULE: only `approvals`, `questions` and `connections` carry a count.
 * They are the three things that genuinely require the owner. Routines and
 * results are things that HAPPENED — telling him is the whole job, and a
 * number on them is a number that grows by itself, which is how this Inbox
 * came to read thirty six when one thing needed him.
 */
export const INBOX_VIEWS: ReadonlyArray<{ value: InboxView; label: string; count?: (page: InboxPage) => number }> = [
  // The umbrella, and the view this opens on. It is the number the sidebar
  // badge shows, so it has to have a home here or the badge would lead
  // somewhere with no tab selected. The three after it are how it breaks
  // down, and they sum to it.
  { value: "decisions", label: "Needs you", count: page => page.decisions },
  { value: "approvals", label: "Approvals", count: page => page.approvals },
  // Labelled with the owner's word. The wire name is `questions` because
  // `decisions` is already taken by the umbrella the sidebar badge reads.
  { value: "questions", label: "Decisions", count: page => page.questions },
  { value: "connections", label: "Connections", count: page => page.connections },
  { value: "routines", label: "Routines" },
  { value: "results", label: "Results" },
  { value: "all", label: "All" },
];

/** The views where something is owed. Snoozing is offered on none of them:
 *  "not now" is a legitimate answer to being asked, but the checkbox that
 *  HIDES snoozed items is not, because it would hide a request that is still
 *  outstanding behind a control that reads like a filter. */
export const INBOX_OWED_VIEWS: readonly InboxView[] = ["decisions", "approvals", "questions", "connections"];

export const INBOX_VIEW_COPY: Partial<Record<InboxView, string>> = {
  approvals: "Something is drafted and waiting on your yes. Nothing here has been sent or done. Reading one, or snoozing it, is not answering it.",
  questions: "A judgement only you can make. Nothing is drafted yet, so there is nothing to undo either way.",
  // The Needs you door's words for this tab (UX plan L2B): a sign-in that went, or a Flux Router allowance used up.
  connections: "A sign-in or an allowance stopped work. Fix it and the work goes ahead.",
  routines: "What your routines have been doing. One line per routine, not per run, and nothing here is waiting on you.",
  results: "Work your bots finished in the background.",
  decisions: "Everything waiting on an answer from you. Nothing here moves until you say. Reading one, or snoozing it, is not answering it.",
  "to-read": "Things that already happened and are worth knowing about. Nothing is waiting on you here, so reading one is the whole job.",
  all: "Everything your bots have produced in the background.",
};

export const INBOX_VIEW_EMPTY: Partial<Record<InboxView, string>> = {
  approvals: "Nothing is waiting on your yes.",
  questions: "Nobody has a question for you.",
  connections: "Everything is connected.",
  routines: "Your routines have not run yet.",
  results: "Nothing finished in the background yet.",
  decisions: "Nothing is waiting on you right now.",
  "to-read": "Nothing new to read.",
};

/** "26 runs, 22 failed" / "8 runs, all clean". Counts belong HERE, inside a
 *  row somebody opened on purpose, and never on the tab: a number on the tab
 *  is a number that grows by itself. */
export function routineRunLine(routine: RoutineRollup): string {
  if (routine.failed === 0) return routine.runs === 1 ? "1 run, clean" : `${routine.runs} runs, all clean`;
  return `${routine.runs} run${routine.runs === 1 ? "" : "s"}, ${routine.failed} failed`;
}

/** "2 routines, covering 7 runs": the runs the rows themselves cover, which
 *  include runs that posted no card (a run in the routine's own
 *  conversation), so never the card total. */
export function routinesCoverLine(rows: readonly Pick<RoutineRollup, "runs">[]): string {
  const runs = rows.reduce((sum, row) => sum + row.runs, 0);
  return `${rows.length} ${rows.length === 1 ? "routine" : "routines"}, covering ${runs} ${runs === 1 ? "run" : "runs"}`;
}

/** What the row says about where the routine stands now.
 *
 *  "Recovered" is the sentence that empties this list: twelve failures
 *  followed by a clean run is a routine that WORKS, and saying so is what
 *  stops the owner reading twelve rows about it. A stalled provider is still
 *  not his job, so it says what is happening and asks nothing. */
export function routineVerdictLine(routine: RoutineRollup): string {
  if (routine.verdict === "ok") return "OK";
  if (routine.verdict === "recovered") return "Recovered";
  // The one routine state that is owed, and it says so in the words of the
  // thing the owner has to do. It is still not counted on the tab: he finds
  // it under Decisions, where everything owed is counted once.
  if (routine.verdict === "waiting") return "Waiting on your answer";
  if (routine.cause === "connection") return "Stopped, needs reconnecting";
  if (routine.stalled) return "Waiting on the AI provider";
  if (routine.cause === "upstream") return "Retrying";
  return "Not recovering";
}

/** ONE LINE PER ROUTINE MEANS NO SECOND LIST UNDERNEATH IT.
 *
 *  The rolled-up rows were added above the item list and the item list was
 *  left alone, so the Routines tab drew four summary lines and then every
 *  one of the thirty six runs they summarised. The tab's own copy promises
 *  "one line per routine, not per run" three inches above the thirty six.
 *
 *  Routines is the only view that owns a purpose-built list, so it is the
 *  only view whose cards are suppressed. Everything else renders its rows. */
export function inboxCardItems(view: InboxView, items: readonly InboxItem[]): readonly InboxItem[] {
  return view === "routines" ? [] : items;
}

/** Whether the "nothing here" panel belongs on screen.
 *
 *  Routines draws its OWN list from the rollup, so once the per-run cards
 *  were suppressed its card list is always empty and the panel would have
 *  printed "your routines have not run yet" underneath four routines that
 *  plainly had. Its emptiness is the rollup's. */
export function inboxShowsEmpty(
  view: InboxView,
  cards: readonly unknown[],
  routines: readonly unknown[],
  rows: readonly unknown[] = [],
): boolean {
  if (view === "routines") return routines.length === 0;
  // `rows` is every purpose-built row on this view: a dead credential raised
  // from routine failures, and an engine nobody is signed in to. Neither has
  // a message under it, so neither is in `cards`, and without them the rows
  // saying a login has died would sit underneath "Everything is connected."
  return cards.length === 0 && rows.length === 0;
}

/** "9 min", "4 hours", "3 days". A request that has been waiting since
 *  Tuesday said "Waiting 6231 min for your approval", which is a number
 *  nobody converts in their head and therefore a number that says nothing
 *  about whether it is urgent. */
export function waitedFor(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${Math.floor(hours / 24)} days`;
}

/** What an owed row says about how long it has been owed.
 *
 *  It used to appear on the umbrella only, so moving to Approvals — the tab
 *  built to make approvals easier to find — LOST the line that says how long
 *  one has been sitting there. And it chose its noun by searching the title
 *  for the word "Question", so a dead Gmail login read "waiting for your
 *  approval" and a routine asking a question read the same. The segment
 *  already knows which of the three it is. */
export function owedWaitingLine(item: InboxItem, now: number): string {
  const waited = waitedFor(now - item.at);
  if (item.segment === "connection") return `Stopped ${waited} ago, and it stays stopped until you reconnect it.`;
  if (item.segment === "approval") return `Waiting ${waited} for your approval.`;
  return `Waiting ${waited} for your answer.`;
}

/** "3 items" / "3 items, 1 unread". The line that said "While you were away:
 *  0 unread on this page. 0 matching items." read like a log, and it spoke
 *  even when there was nothing to say. Nothing to count says nothing. */
export function inboxTally(total: number, unread: number): string {
  if (total <= 0) return "";
  return `${total} ${total === 1 ? "item" : "items"}${unread > 0 ? `, ${unread} unread` : ""}`;
}

/** "Sep 18, 1:01 PM". The seconds and the full year said nothing a person
 *  uses, and made every card's first line the longest thing on it. */
const shortWhen = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const sectionHeading = "text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-secondary";

function InboxSection({ label, aside, children }: { label: string; aside?: ReactNode; children: ReactNode }) {
  const id = `inbox-section-${label.toLowerCase().replaceAll(/[^a-z]+/g, "-")}`;
  return <section aria-labelledby={id} className="mt-5 first:mt-0">
    <div className="mb-2 flex min-h-8 flex-wrap items-center justify-between gap-2">
      <h2 id={id} className={sectionHeading}>{label}</h2>
      {aside && <div className="flex flex-wrap items-center gap-2">{aside}</div>}
    </div>
    {children}
  </section>;
}

/** q1022-cards (#48): how long Approve all from a bot waits on one card's answer before going on to the next. */
export const APPROVE_ALL_STEP_MS = 30_000;
/** q1022-cards (#46): the door's rows as they stood when the pointer came over the list (HeldDoor), kept in place. */
export interface HeldDoor { groups: { bot: string; ids: string[]; bulkBot: string }[]; items: ReadonlyMap<string, InboxItem>; chips: string[]; approveAllShown: boolean; approveAllHeight: number; /** what stands above the rows, as it was laid out; gone once the window changes its width */ above?: { head: number; bar: number; groupHeads: number[] }; /** the grey bulk line on approval rows, as it was */ bulkNote: boolean; /** the cards the held rows had, by message id, and each arrival's once its record says it had one (a card read
 *  landing later adds no buttons to a held row, and one that drops it, or brings it back, takes none away) */ cards: Readonly<Record<string, OptionCardData>>; /** rows that arrived while held, in the order they were first seen; `card` is whether its live card was there once a
 *  later arrival was seen (unset while it is the last row, where a card read landing moves nothing below it) */ arrived: { bot: string; id: string; card?: boolean }[] }
export interface DoorGroup { bot: string; entries: { item: InboxItem; live: boolean }[] }
/** Unheld: the live groups (`held` is what withArrivals gave back for these groups). Held: every held row keeps its slot (live, or `live: false` once it left the list), and a
 *  row that arrived since goes after all of them in the order it was first seen (never by the live sort, so a later,
 *  older-stamped arrival cannot go ahead of an earlier one; Astra H1a), under its bot when the list is grouped. */
export function heldLayout(held: HeldDoor | null, groups: readonly { bot: string; rows: readonly InboxItem[] }[]): DoorGroup[] {
  if (!held) return groups.map(group => ({ bot: group.bot, entries: group.rows.map(item => ({ item, live: true })) }));
  const live = new Map(groups.flatMap(group => group.rows.map(item => [item.id, item] as const)));
  const kept = held.groups.map(group => ({ bot: group.bot, entries: group.ids.map(id => {
    const now = live.get(id);
    return now ? { item: now, live: true } : { item: held.items.get(id)!, live: false };
  }) }));
  // Arrivals already seen keep their place (and their slot once they leave); one not seen yet goes after them.
  const arrived = held.arrived.map(({ bot, id }) => {
    const now = live.get(id);
    return { bot, entry: now ? { item: now, live: true } : { item: held.items.get(id)!, live: false } };
  });
  if (!arrived.length) return kept;
  const grouped = held.groups.some(group => group.bot);
  if (!grouped && kept.length === 1) return [{ ...kept[0]!, entries: [...kept[0]!.entries, ...arrived.map(({ entry }) => entry)] }];
  // Grouped: each arrival goes at the very end too, in a new group when its bot is not the last one's, never into an
  // earlier group above another bot's arrival (Astra r3 High: Petra, Max, Petra moved Max's card down).
  const after: DoorGroup[] = [];
  for (const { bot, entry } of arrived) {
    const last = after.at(-1);
    if (last && last.bot === bot) last.entries.push(entry); else after.push({ bot, entries: [entry] });
  }
  return [...kept, ...after];
}
/** Held: the rows on the list that are neither held nor already seen arriving, added to the arrivals in the order they
 *  are first seen (the same object back when there are none, so recording them settles). Every arrival that now has a
 *  row after it keeps whether its live card was there at that moment (Astra/Fable/Opus r4 High: a first arrival's card
 *  read landing after a second arrival was on screen grew the first and moved the second under the pointer). */
export function withArrivals(held: HeldDoor | null, groups: readonly { bot: string; rows: readonly InboxItem[] }[], cards: Readonly<Record<string, OptionCardData>>): HeldDoor | null {
  if (!held) return held;
  const known = new Set([...held.groups.flatMap(group => group.ids), ...held.arrived.map(entry => entry.id)]);
  const fresh = groups.flatMap(group => group.rows.filter(item => !known.has(item.id)).map(item => ({ bot: group.bot, item })));
  if (!fresh.length) return held;
  const items = new Map([...held.items, ...fresh.map(({ item }) => [item.id, item] as const)]);
  const arrived: HeldDoor["arrived"] = [...held.arrived, ...fresh.map(({ bot, item }) => ({ bot, id: item.id }))];
  const kept = { ...held.cards };
  const recorded = arrived.map((entry, at) => {
    if (at === arrived.length - 1 || entry.card !== undefined) return entry;
    const key = requestKey(items.get(entry.id)!.link);
    if (cards[key]) kept[key] = cards[key];
    return { ...entry, card: Boolean(cards[key]) };
  });
  return { ...held, items, cards: kept, arrived: recorded };
}

// ONE LOOK (1.0.27, N1): the page (`door`) is drawn with the shared parts; the dialog keeps the classes above. Both are the
// same lists, reads and answers, so only the drawing branches on `door`.
/** A resolved request may have been dismissed. Only its original card can confirm an answer. */
function NeedsHistory({ choose, onOpen, page }: { choose(view: InboxView): void; onOpen(link: InboxLink): void; page: InboxPage }) {
  const store = useStoreIfAny();
  const [history, setHistory] = useState<{ recent: InboxItem[]; results: InboxItem[] }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const read = (view: string, pageSize: number) => api(`/api/inbox?view=${view}&pageSize=${pageSize}`, { signal }) as Promise<InboxPage>;
    void Promise.all([read("all", 25), read("results", 3)]).then(async ([all, results]) => {
      if (signal.aborted) return;
      if (all.preparing || results.preparing) return setHistory(undefined);
      const requests = all.items.filter(item => item.kind === "request" && item.status === "resolved").slice(0, 3);
      const cards = await Promise.all(requests.map(item => readRequestCard(item.link, signal)));
      const recent = requests.flatMap((item, i) => {
        const card = cards[i];
        if (!card?.answered) return [];
        return [{ ...item, answeredAt: card.answeredAt, title: card.wants || card.title || item.title }];
      }).sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0));
      if (!signal.aborted) setHistory({ recent, results: results.items });
    }).catch(() => { if (!signal.aborted) setHistory(undefined); });
    return () => controller.abort();
  }, [page]);
  const now = Date.now();
  const next = (store?.state.routines ?? []).filter(r => r.enabled && r.nextRunAt && r.nextRunAt > now)
    .sort((a, b) => a.nextRunAt! - b.nextRunAt!).slice(0, 3);
  const recent = history?.recent ?? [];
  const results = history?.results ?? [];
  const row = (item: InboxItem & { answeredAt?: number }) => (
    <button key={item.id} className="lk-row w-full text-start" onClick={() => onOpen(item.link)}>
      <span className="lk-row-main break-words">{item.title}<small className="lk-meta block">{item.sourceLabel}{typeof item.answeredAt === "number" && ` · ${waitingSinceTime(item.answeredAt, now)}`}</small></span>
    </button>
  );
  if (!recent.length && !results.length && !next.length) return history && !page.decisions && <p className="lk-meta">{t("ux.face-shell.example")}</p>;
  return <div className="lk-cols">
    {recent.length > 0 && <Card title={t("ux.face-shell.recent")} aside={<Button kind="quiet" onClick={() => choose("all")}>{t("ux.face-shell.show")}</Button>}>
      {recent.map(row)}
    </Card>}
    <div className="lk-stack">
      {next.length > 0 && <Card title={t("ux.face-shell.next")} aside={<Button kind="quiet" onClick={() => choose("routines")}>{t("ux.face-shell.routines")}</Button>}>
        {next.map(r => <div key={r.id} className="lk-row flex-wrap">
          <time className="lk-meta">{new Date(r.nextRunAt!).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}</time>
          <span className="lk-row-main break-words">{r.name}</span>
          <span className="lk-meta">{store?.state.bots.find(bot => bot.id === r.botId)?.name}</span>
        </div>)}
      </Card>}
      {results.length > 0 && <Card title={t("ux.face-shell.results")}>
        <div className="lk-rows">{results.map(row)}</div>
      </Card>}
    </div>
  </div>;
}

export function Inbox({ onOpen, onClose, onOpenBackups, onOpenLearning, onOpenSettingsPage, refreshKey = 0, initialView = "decisions", initialItem, door = false, onViewChange, headStart, headEnd, notices, foot }: { onOpen: (link: InboxLink) => void; door?: boolean; /** the page's own controls in the head: before the title, and before Refresh */ headStart?: ReactNode; headEnd?: ReactNode; notices?: ReactNode; foot?: ReactNode; /** a tab picked here (the page keeps it, and may ask for another through `initialView`) */ onViewChange?: (view: InboxView) => void; onClose?: () => void; onOpenBackups?: () => void; onOpenLearning?: (botId: string) => void; onOpenSettingsPage?: (section: "backups" | "storage" | "memory" | "engines" | "models" | "images", anchor?: string) => void; refreshKey?: number; initialView?: InboxView; /** the door opens on this item (Today's Review), wherever it stands in the list */ initialItem?: string }) {
  const button = door ? `lk-btn ${WRAPS}` : classicButton;
  const alertBox = (tone: "warning" | "danger") => door ? `rounded-xl p-4 text-[13px] ${tone === "danger" ? "bg-danger-soft" : "bg-warning-soft"}`
    : `rounded-xl border p-4 text-[13px] ${tone === "danger" ? "border-danger/30 bg-danger/[0.06]" : "border-warning/30 bg-warning/[0.06]"}`;
  const [view, setView] = useState<InboxView>(initialView);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [includeSnoozed, setIncludeSnoozed] = useState(false);
  const [result, setResult] = useState<InboxPage | null>(null);
  // Once, after an upgrade, the server is still reading the history in: it
  // says so, and nothing it holds yet is shown as the Inbox.
  const [preparing, setPreparing] = useState(false);
  // Where each page after the first starts (the `next` of the page before),
  // so a later page is a seek on the server, not a count from the top.
  const [cursors, setCursors] = useState<ReadonlyArray<string | undefined>>([]);
  // TWO KINDS OF BUSY, BECAUSE ONE MADE THE INBOX UNUSABLE.
  //
  // Needs you re-reads itself every five seconds, and every read used to set
  // the same `busy` a change sets. So for part of every five seconds each
  // button was disabled and its click thrown away ("I don't use Qwen" did
  // nothing, "Dismiss all" did nothing, one at a time sometimes worked), and
  // an "Updating Inbox…" line appeared above the list and pushed it down, so
  // the whole page jumped on the beat. A read now changes nothing on screen
  // until it has an answer; only a change the person made holds the buttons.
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  // A resolve refreshes the page AND the sidebar badge (they read the same Inbox answer, so they only disagree while one is stale).
  const settle = () => { setStaleLine(null); setRevision(current => current + 1); refreshInboxCounts(); };
  // A project write that met a newer version (SE28): its "changed, so it was reloaded" line shows only after a read started
  // after it has landed. A failed read drops the line (the read error says what is shown may be out of date).
  const [staleLine, setStaleLine] = useState<string | null>(null);
  const staleAsked = useRef<{ line: string; at: number } | null>(null);
  const reloadStale = (line: string) => { settle(); staleAsked.current = { line, at: revisionNow.current + 1 }; };
  // Refresh presses only (APPROVALS-SIMPLE-1018 3b): each closes anything Approve all has open, whatever the list reads.
  const [refreshes, setRefreshes] = useState(0);
  // What the person has already answered here: item ids, and `engine:<id>`.
  // Hidden the moment they click, so the row goes when they say so and not
  // when the next read happens to land, and a read already in flight when
  // they clicked cannot bring it back. Put back only if the change failed.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const changing = useRef(false);
  // THE NEEDS YOU DOOR (UX L2B). On the owed tabs each row is one line with Open; the card opens in place and every
  // verb is on the open card. `openId` is the open card, `botFilter` the chip picked ("" = All).
  const [openId, setOpenId] = useState<string | null>(null);
  const [order, setOrder] = useState(savedOrder);
  const [searchOpen, setSearchOpen] = useState(false);
  const [focused, setFocused] = useState("");
  const [botFilter, setBotFilter] = useState("");
  const heads = useRef(new Map<string, HTMLButtonElement>());
  const focusAfter = useRef<{ id: string; into: boolean; waiting?: boolean } | null>(null);
  // Snoozes and clears already written, by id, with the first list revision that reads them back from the server.
  const stateWritten = useRef(new Map<string, number>());
  const revisionNow = useRef(revision);
  revisionNow.current = revision;
  useEffect(() => {
    const controller = new AbortController();
    const startedAt = revision;
    setLoading(true);
    const params = new URLSearchParams({ view, query, page: String(page), pageSize: "25", includeSnoozed: String(includeSnoozed) });
    const after = page > 0 ? cursors[page] : undefined;
    if (after) params.set("after", after);
    void api(`/api/inbox?${params}`, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      setReadError(null);
      if ((value as InboxPage).preparing) { setPreparing(true); return; }
      // The last row of a later page was answered: show the page before it, never an empty page with no way back.
      if (page > 0 && !(value as InboxPage).items?.length) { setPage(page - 1); return; }
      setPreparing(false); setResult(value as InboxPage);
      if (staleAsked.current && staleAsked.current.at <= startedAt) { setStaleLine(staleAsked.current.line); staleAsked.current = null; }
      // A later failure can reuse a cleared connection id. The first read after the write decides what is visible.
      const landed = [...stateWritten.current].filter(([, at]) => at <= startedAt).map(([id]) => id);
      if (landed.length) {
        for (const id of landed) stateWritten.current.delete(id);
        setGone(current => new Set([...current].filter(id => !landed.includes(id))));
      }
    }).catch(reason => {
      if (controller.signal.aborted) return;
      if (staleAsked.current && staleAsked.current.at <= startedAt) staleAsked.current = null;
      setReadError(reason instanceof Error ? reason.message : "Inbox could not load.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
    // `cursors` changes only together with `page`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, query, page, includeSnoozed, revision, refreshKey]);
  // Read again shortly while it is getting ready; the server also announces the end.
  useEffect(() => {
    if (!preparing) return;
    const timer = window.setTimeout(() => setRevision(current => current + 1), 2000);
    return () => window.clearTimeout(timer);
  }, [preparing, revision]);

  // A CHANGE ELSEWHERE REACHES EVERY TAB (FUNCTION-SWEEP-1018). The rail badge re-reads on the server's `inbox.changed`
  // and only Needs you had a beat of its own, so on Approvals a new request (or one answered on the phone) moved the
  // badge to 3 while the open tab still said (2) and listed the old rows until Refresh. Every tab now reads on the notice.
  useEffect(() => onInboxChanged(() => setRevision(current => current + 1)), []);
  // Hidden (a locked phone, a background tab): no 5 s reads nobody can see.
  const pageVisible = usePageVisible();
  const wasHidden = useRef(false);
  useEffect(() => {
    if (view !== "decisions") return;
    if (!pageVisible) wasHidden.current = true;
    if (!pageVisible) return;
    if (wasHidden.current) { wasHidden.current = false; setRevision(current => current + 1); }
    const timer = window.setInterval(() => setRevision(current => current + 1), 5000);
    return () => window.clearInterval(timer);
  }, [view, pageVisible]);

  /** One change at a time. `hide` goes at once and comes back on failure. */
  const act = async (hide: readonly string[], work: () => Promise<unknown>, failure: string) => {
    if (changing.current) return;
    changing.current = true; setSaving(true); setActionError(null);
    if (hide.length) setGone(current => new Set([...current, ...hide]));
    try {
      await work();
      setRevision(current => current + 1);
    } catch (reason) {
      if (hide.length) setGone(current => new Set([...current].filter(id => !hide.includes(id))));
      setActionError(reason instanceof Error ? reason.message : failure);
    } finally { changing.current = false; setSaving(false); }
  };
  const saveState = async (item: InboxItem, change: Omit<InboxStateUpdate, "id" | "version">) => {
    await api("/api/inbox/state", { method: "POST", body: JSON.stringify({ id: item.id, version: item.version, ...change }) });
    if (change.cleared) stateWritten.current.set(item.id, revisionNow.current + 1);
  };
  const update = (item: InboxItem, change: Omit<InboxStateUpdate, "id" | "version">) =>
    act(change.cleared ? [item.id] : [], () => saveState(item, change), "Inbox state could not be saved.");
  // A new list: what was on screen belongs to the old one, so it goes rather
  // than sitting there under the new tab's name until the read lands.
  const reset = () => { setResult(null); setPage(0); setCursors([]); };
  const chooseView = (next: InboxView) => { if (next !== view) { setView(next); setWanted(undefined); reset(); setOpenId(null); setBotFilter(""); setHeld(null); onViewChange?.(next); } };
  // THE TAB IS THE PAGE'S, NOT ONLY OURS (FUNCTION-SWEEP-1018). A tab picked here never reached the page, so the page
  // still thought it was on Needs you, and the rail's Needs you door (which asks for that tab) changed nothing while
  // Approvals was open. Picked tabs are reported up; a tab the page asks for is taken here.
  useEffect(() => { chooseView(initialView); }, [initialView]); // eslint-disable-line react-hooks/exhaustive-deps
  // Today's Review asks for ONE request, by its id. It opens when the list that holds it is here, once; focus goes into it
  // as it does for a row the person opened. A request inside a project's fold opens there (ProjectInboxRows).
  const [wanted, setWanted] = useState<string | undefined>(undefined);
  useEffect(() => { setWanted(initialItem); if (initialItem) { setBotFilter(""); setHeld(null); } }, [initialItem]);
  const [named, setNamed] = useState<InboxItem | undefined>(undefined);
  const nextPage = (from: InboxPage) => { setResult(null); setCursors(current => { const kept = [...current]; kept[page + 1] = from.next; return kept; }); setPage(page + 1); };
  const wantedLink = wanted ? result?.items.find(item => item.id === wanted)?.link : undefined;
  // Setting aside a request to connect an app: the same call as the card's
  // own "Not now" in the chat, one card or every one on this page.
  const dismiss = (items: InboxItem[]) => act(items.map(item => item.id), async () => {
    for (const item of items) {
      const cards = item.dismissVia === "mcp-sign-in" ? "mcp-sign-in-cards" : "connector-cards";
      await api(`/api/bots/${encodeURIComponent(item.botId!)}/${cards}/${encodeURIComponent(item.link.messageId)}/dismiss`, {
        method: "POST", body: JSON.stringify({ threadId: item.link.threadId }),
      });
    }
  }, "That request could not be dismissed.");
  // Clearing what owes nothing (a failed sign-in, a missed request): gone
  // until it happens again.
  const clearAll = (items: InboxItem[]) => act(items.map(item => item.id), async () => {
    for (const item of items) await saveState(item, { cleared: true });
  }, "Those items could not be cleared.");
  // An engine the owner does not use: turned off, exactly as Settings >
  // Engines does, so it stops asking to be signed in to. Confirmed first,
  // because a bot set to that engine stops working with it.
  const [turningOff, setTurningOff] = useState<string | null>(null);
  const turnOff = (engineId: string) => act([`engine:${engineId}`], async () => {
    await api(`/api/instances/${encodeURIComponent(engineId)}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
    setTurningOff(null);
    refreshSetup();
  }, "That engine could not be turned off.");
  const projectRows=result?.projects??[];
  const groupedMessages=new Set(projectRows.flatMap(row=>row.approvals.map(requestKey)));
  const list = inboxCardItems(view, result?.items ?? []).filter(item => !gone.has(item.id) && !groupedMessages.has(requestKey(item.link)));
  const routineRows = result?.routines ?? [];
  // No client-side hide for this row: its id is fixed, so a newer failing run after Got it must show it again (the server decides).
  const restoreRows = result?.restore ?? [];
  // A LIVE READING, NOT A MESSAGE. See src/lib/signed-out-engines.ts: the
  // server already computes this on every setup view and exactly one
  // component ever read it, so a login that expires on day two was reported
  // nowhere at all.
  const { view: setupView, refresh: refreshSetup } = useSetupView();
  // FUIGO FRONT AND CENTER (FUIGO-FIRST-SIGNIN-PLACEMENT, 1.0.14). A row here
  // means a bot runs on an engine nobody is signed in to, so the main button
  // moves those bots to Fuigo when Fuigo can answer now. It is the owner's own
  // pick, through the same write as the model picker.
  // Read without requiring the provider: the Inbox draws without one, as it
  // did before this row needed the instance list (InboxRequest.test.ts).
  const store = useStoreIfAny();
  const instances = store?.state.instances ?? [];
  // Ready means the setup view counts it as an engine that can answer now
  // (a key or a login, and a catalogue), checked per candidate.
  const fuigo = instances.find(instance => instance.driverKind === "fuigoAgent" && instance.enabled !== false && instance.models.default.trim()
    && canRecommendModel(instance.models) && Boolean(setupView?.agents.some(agent => agent.id === instance.instanceId)));
  const fuigoReady = Boolean(fuigo);
  // Every write is awaited, so a refused one (a busy chat, say) reaches act's
  // catch and the row comes back; the setup view is re-read after all land.
  // The turn-off confirm under a signed-out engine row, the same on the desktop row and the Cloud row.
  const turnOffConfirm = (engine: SignedOutEngineRow) => (
    turningOff === engine.id && <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-warning/20 pt-3">
      <span className="mr-auto text-ink-secondary">Turn off {engine.name}? Bots stop using it. You can turn it back on in Settings, Engines.</span>
      <button className={button} disabled={saving} onClick={() => setTurningOff(null)}>Keep it</button>
      <button className={`${button} border-warning/50`} disabled={saving} onClick={() => void turnOff(engine.id)}>Turn it off</button>
    </div>
  );
  const affectedName = (user: SignedOutEngineRow["usedBy"][number]) => {
    if (!user.threadId) return user.name;
    const bot = store?.state.bots.find(bot => bot.id === user.id);
    return `${user.name} · ${findTask(bot, user.threadId)?.title || user.threadId}`;
  };
  const moveToFuigo = (engine: SignedOutEngineRow) => act([`engine:${engine.id}`], async () => {
    if (!fuigo) return;
    const selection = { instanceId: fuigo.instanceId, model: fuigo.models.default };
    const outcomes = await Promise.allSettled(engine.usedBy.map(user => user.threadId
      ? api(`/api/bots/${encodeURIComponent(user.id)}/tasks/${encodeURIComponent(user.threadId)}`, { method: "PATCH", body: JSON.stringify({ modelSelection: selection }) })
      : api(`/api/bots/${encodeURIComponent(user.id)}`, { method: "PATCH", body: JSON.stringify({ modelSelection: selection, settingsScope: "defaults" }) })));
    refreshSetup();
    const missed = engine.usedBy.filter((_, i) => outcomes[i]?.status === "rejected");
    if (missed.length) throw new Error(`Switched ${outcomes.length - missed.length} of ${outcomes.length} to Fuigo. Could not confirm: ${missed.map(affectedName).join(", ")}.`);
  }, "Those bots could not be moved to Fuigo.");
  const signedOut = (view === "connections" || view === "decisions" ? signedOutEngineRows(setupView) : [])
    .filter(engine => !gone.has(`engine:${engine.id}`));
  // The counts the tabs read, with the live rows folded in. Both numbers or
  // neither: the three segments sum to the umbrella.
  // Every tab counts every signed-out engine, not only the tabs that list
  // them (inboxTabCounts), so the numbers stay put when the tab changes.
  const reading = useEngineReading();
  const engineRow = engineNeed({ engine: reading.health, flux: reading.flux }, signedOutEngineIds(setupView), Boolean(setupView && firstRunOwnsMainView(setupView)));
  const grokMove = setupView && !firstRunOwnsMainView(setupView) && grokMoveOwed(setupView.grokMove) ? setupView.grokMove : undefined;
  const shown = inboxTabCounts(result && { ...result, decisions: waitingCount(result) }, setupView, gone, [...(engineRow ? [{ id: engineRow.key }] : []), ...(grokMove ? [{ id: "grok-plan" }] : [])]);
  const price = !query && view === "decisions" ? result?.imagePrice : undefined;
  const [shownPrice, setShownPrice] = useState<InboxPage["imagePrice"]>();
  const imagePrice = price?.line ? price : price && price.model === shownPrice?.model ? shownPrice : undefined;
  const priceRow = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!price) { setShownPrice(undefined); return; }
    const row = priceRow.current;
    if (!row || !pageVisible || !price.line || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (document.hidden || !entries.some(entry => entry.isIntersecting && entry.intersectionRatio >= 0.99)) return;
      observer.disconnect();
      setShownPrice(price);
      void api("/api/images/settings", { method: "POST", body: JSON.stringify({ imagePriceSeen: price.model }) })
        .catch(() => { /* An unsaved notice stays eligible. */ });
    }, { threshold: 0.99 });
    observer.observe(row);
    return () => observer.disconnect();
  }, [pageVisible, price?.model, price?.line]);
  // A daily backup held up by a waiting card (0.1.60 Linux D6). Shown where
  // decisions are, beside the card it waits for; never counted.
  const backupWaiting = view === "decisions" || view === "approvals" || view === "questions" ? result?.backupWaiting ?? null : null;
  // The last backup stopped (0.1.60 Windows W-D7): news that needs a hand,
  // shown with the decisions and the things to read. Backups stay paused
  // until it is cleared, so the server counts it in `decisions`.
  const backupFailed = view === "decisions" || view === "to-read" || view === "all" ? result?.backupFailed ?? null : null;
  // WHAT NEEDS THE OWNER, FIRST (Sean 11-01). Health used to sit here as a whole card, and he scrolled past it every time
  // to reach what was waiting. Only a Health problem the owner must act on comes here, as an ordinary item with one
  // action, already counted by the server. Everything else is on the Health screen, one quiet link away above this page (needs/NeedsYouPageBody.tsx).
  const botReviews = view === "decisions" || view === "all" ? result?.botReviews ?? [] : [];
  const hookNeeds = view === "decisions" || view === "all" ? result?.hookRepairNeeds ?? [] : [];
  const [hookRestartError, setHookRestartError] = useState<string | null>(null);
  // A nearly full disk, said first and kept (boot tolerance D1/D2): the server attaches it to the desktop read only.
  const diskLow = result?.diskLow ?? null;
  const healthNeeds = view === "decisions" || view === "all" ? result?.health?.needs ?? [] : [];
  const engineProblem = view === "decisions" || view === "connections" || view === "all" ? engineRow : null;
  // A FLUX ROUTER ALLOWANCE USED UP is a connection problem with two ways on (UX L2B): open Flux Router, or use your own
  // key. A live reading (GET /api/engine-health), so it goes by itself once Flux answers again; counted once, in
  // Connections (inboxTabCounts, usePendingApprovals). Every other engine problem stays with Health.
  const fluxUsedUp = engineProblem?.key === "flux-used-up" ? engineProblem : null;
  const healthEngine = fluxUsedUp ? null : engineProblem;
  const openSettingsAt = (anchor: string) => {
    if (onOpenSettingsPage) onOpenSettingsPage("models", anchor);
    else store?.dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor });
  };
  // Lessons a bot suggested, waiting for the owner's yes: the only learning the Inbox shows.
  const suggestionRows = view === "decisions" || view === "all" ? result?.learningSuggestions ?? [] : [];
  // Memories the bots would like to keep: one card per bot, counted per item in `decisions` (server/inbox-memory-waiting.ts).
  const [memoryReceipt, setMemoryReceipt] = useState(false);
  const showMemory = view === "decisions" || view === "all";
  const memoryRows = showMemory ? result?.memoryWaiting ?? [] : [];
  // Learning stopped at this month's limit: derived by the server on every read, counted once in `decisions` (server/inbox-learning-paused.ts).
  const learningPaused = view === "decisions" || view === "all" ? result?.learningPaused ?? null : null;
  const failedReplies = view === "decisions" ? result?.failedReplies?.filter(item => !gone.has(item.id)) ?? [] : [];
  const [grokLater, setGrokLater] = useState(false);
  const grokCard = view === "connections" || view === "decisions" ? grokMove : undefined;
  const ownRows = [...(grokCard ? [grokCard] : []), ...failedReplies,...botReviews,...hookNeeds,...projectRows,...restoreRows, ...signedOut, ...healthNeeds, ...(engineProblem ? [engineProblem] : []), ...(imagePrice ? [imagePrice] : []), ...(backupWaiting ? [backupWaiting] : []), ...(backupFailed ? [backupFailed] : []), ...(learningPaused ? [learningPaused] : []), ...suggestionRows, ...memoryRows];
  const dismissible = list.filter(item => item.dismissible);
  const clearable = list.filter(item => item.clearable);
  // The live card for each waiting request on this page, keyed by message id.
  // A thread this surface cannot read simply yields nothing, and the row
  // keeps its "Open request" button.
  /** By chat and message (`requestKey`), as `HeldDoor.cards` is. */
  // Review opens its named request immediately. Otherwise the first read has no stable targets to hold yet.
  const [rowsReady, setRowsReady] = useState(false);
  const hasRows = list.length > 0;
  const [cards, setCards] = useState<Record<string, OptionCardData>>({});
  const pendingRequests = (door ? doorOrder(list, Date.now()) : list).filter(item => item.kind === "request" && item.status === "pending");
  // The door reads the live card of the open row too, wherever it sits, so an open card always has its verbs.
  const cardLimit = door ? DOOR_CARD_LIMIT : INLINE_CARD_LIMIT;
  const openBeyond = door && openId ? pendingRequests.slice(cardLimit).find(item => item.id === openId) : undefined;
  const waiting = [...pendingRequests.slice(0, cardLimit), ...(openBeyond ? [openBeyond] : [])];
  const waitingKey = waiting.map(item => `${requestKey(item.link)}:${item.version}`).join("|");
  useEffect(() => {
    // A connection-only list already has targets, even though it has no transcript to read.
    if (!waiting.length) { setRowsReady(hasRows); setCards(current => (Object.keys(current).length ? {} : current)); return; }
    const controller = new AbortController();
    void Promise.all(waiting.map(async item => {
      const card = await readRequestCard(item.link, controller.signal);
      return card ? ([requestKey(item.link), card] as const) : null;
    })).then(found => {
      if (controller.signal.aborted) return;
      setRowsReady(true);
      setCards(Object.fromEntries(found.filter(entry => entry !== null)));
    });
    return () => controller.abort();
    // `waitingKey` is the identity of everything `waiting` holds; depending on
    // the array itself would re-fetch on every render.
  }, [waitingKey, hasRows]);
  const owed = INBOX_OWED_VIEWS.includes(view);
  // THE DOOR'S LIST: oldest first so nothing waits twice, a chip per bot, and past 20 rows a group per bot.
  const doorRows = door && owed;
  // Every chip, group and Approve all is keyed by the chat or room its rows came from, never by the name shown: two bots may share a
  // name (and a room may be named like a bot). `labelOf` numbers the ones that do, by roster order, so a number stays put.
  const botOf = (item: InboxItem) => {
    if (!botNameFromSource(item.sourceLabel)) return "";
    if (item.botId && !item.inRoom) return `bot:${item.botId}`;
    const { threadId } = item.link;
    const room = store?.state.groups.find(group => group.threadId === threadId || group.tasks?.some(task => task.threadId === threadId));
    return room ? `room:${room.id}` : `thread:${threadId}`;
  };
  const ordered = doorRows ? doorOrder(list, Date.now()) : list;
  const chips = doorRows ? botChips(ordered, botOf) : [];
  const picked = doorRows && botFilter && chips.some(chip => chip.bot === botFilter) ? botFilter : "";
  const mode = order ?? (ordered.length > NEEDS_GROUP_AFTER ? "bot" : "urgency");
  const filtered = picked ? ordered.filter(item => botOf(item) === picked) : ordered;
  const connections = filtered.filter(item => item.segment === "connection");
  const rest = filtered.filter(item => item.segment !== "connection");
  const groups = !doorRows ? [] : [
    ...(connections.length ? [{ bot: "", rows: connections }] : []),
    ...(mode === "bot" ? groupNeeds(rest, botOf, true) : [
      { bot: "", rows: rest.filter(item => item.segment === "approval") },
      { bot: "", rows: rest.filter(item => item.segment !== "approval") },
    ].filter(group => group.rows.length)),
  ];
  // q1022-cards (#46): NOTHING MOVES UNDER THE POINTER. While the pointer is over the door's list the rows keep the
  // slots they had when it came in: a row answered (here, by Approve all, elsewhere) stays in its slot as a grey
  // "Answered" line with no buttons, a new row is added at the end, and the chips and Approve all keep their place.
  // The list closes up only once the pointer leaves, so a click always lands on the card that was under it.
  const [held, setHeld] = useState<HeldDoor | null>(null);
  // The hold as it is now, for an answer that settles later than the render it was sent from (Astra r3 pass 2 High).
  const heldNow = useRef<HeldDoor | null>(null);
  heldNow.current = held;
  const sourceNames = new Map([...(held?.items.values() ?? []), ...ordered].map(item => [botOf(item), botNameFromSource(item.sourceLabel)] as const));
  const labelOf = (source: string) => {
    const name = sourceNames.get(source) ?? "";
    const roster = (store?.state.bots ?? []).filter(entry => !entry.hidden && entry.name.trim() === name).map(entry => `bot:${entry.id}`);
    const listed = [...sourceNames].flatMap(([key, value]) => value === name ? [key] : []).sort();
    const at = [...new Set([...roster, ...listed])].indexOf(source);
    return at > 0 ? `${name} (${at + 1})` : name;
  };
  const approveAllSlot = useRef<HTMLDivElement>(null);
  // The list heading keeps the button visible while scrolling.
  const [approveAllHead, setApproveAllHead] = useState<HTMLDivElement | null>(null);
  const approveAllPlace = useCallback((slot: HTMLDivElement | null) => { approveAllSlot.current = slot; setApproveAllHead(slot); }, []);
  // The lists, the bots and the search: they wrap, so a number that goes can make them one line shorter.
  const doorBarBox = useRef<HTMLDivElement>(null);
  // Keep the tab totals visible during a reload.
  const lastCounts = useRef<InboxPage | null>(null);
  // Held on every pointer move over the door, not only on entering it: a chip or a tab picked inside it lets go (the
  // owner asked for the new list), and the next move onto a row holds that list (Opus self-review High).
  // The list can go while held (its last card answered, a tab change): no mouseleave fires then, so let go here.
  const doorShown = doorRows && list.length > 0;
  useEffect(() => { if (!doorShown) setHeld(null); }, [doorShown]);
  // q1024-gh46 (#46): a finger or the keyboard holds the list as the pointer does (a touch sends no mouse event until
  // the tap ends, and Tab/Enter sends none at all). The hold lets go only once none of them is in the list: the pointer
  // leaving while focus is still inside (or focus leaving while the pointer is still over a row) keeps it.
  const doorOver = useRef(false);
  const doorFocus = useRef(false);
  // A tap ends with a mouse "leave" of its own once the answered row's button is gone: only a real mouse leaves by moving.
  const doorFinger = useRef(false);
  const doorPointer = (event: { pointerType: string }) => { doorFinger.current = event.pointerType === "touch" || event.pointerType === "pen"; };
  // Focus counts only after a key was pressed (anywhere, so Tab in from outside counts): the list moves focus itself after an answer, and that is not the keyboard's hold.
  const doorKeys = useRef(false);
  const releaseDoor = () => { if (!doorOver.current && !doorFocus.current) setHeld(null); };
  // Approve all's result lies over the held rows (data-over-rows): a finger or a pointer on it is still on the list.
  const onDoor = (at: EventTarget | null) => at instanceof Element && (doorBox.current?.contains(at) || at.closest("[data-over-rows]") !== null);
  const leaveDoor = (event: { relatedTarget: EventTarget | null }) => { if (doorFinger.current || onDoor(event.relatedTarget)) return; doorOver.current = false; releaseDoor(); };
  useEffect(() => {
    if (!doorShown) { doorOver.current = false; doorFocus.current = false; doorKeys.current = false; return; }
    const outside = (event: Event) => {
      if (onDoor(event.target)) return;
      if (event.type === "pointerdown") doorOver.current = false;
      doorFocus.current = false;
      releaseDoor();
    };
    // Tab into the list from a control outside it: the key is pressed there, the focus lands here.
    const keyed = () => { doorKeys.current = true; if (doorBox.current?.contains(document.activeElement)) doorFocus.current = true; };
    document.addEventListener("keydown", keyed, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => { document.removeEventListener("keydown", keyed, true); document.removeEventListener("pointerdown", outside, true); document.removeEventListener("focusin", outside, true); };
  }, [doorShown]);
  // Rows answered here, so a held slot says "Answered" only for those (a snooze or a row that left says it is no longer waiting).
  const answeredHere = useRef(new Map<string, string>());
  const [receipt, setReceipt] = useState("");
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(""), 5000);
    return () => clearTimeout(timer);
  }, [receipt]);
  const recordAnswer = (item: InboxItem, outcome?: string) => {
    const status = [t("questions.answered"), outcome].filter(Boolean).join(" · ");
    answeredHere.current.set(item.id, status);
    setReceipt(heldNow.current ? "" : status);
  };
  // The page's Approve all counts as there only if it took room when the hold began (Fable r3 LATE H1: the hint is
  // never null where the button can show, so one that was not on screen could appear above the held rows).
  const holdDoor = () => setHeld(current => { if (current) return current; const approveAllHeight = approveAllSlot.current?.getBoundingClientRect().height ?? 0; return {
    groups: groups.map(group => {
      const { bot, ids } = botBulk(group.bot, group.rows);
      return { bot: group.bot, ids: group.rows.map(item => item.id), bulkBot: ids.length > 1 ? bot : "" };
    }),
    items: new Map(groups.flatMap(group => group.rows.map(item => [item.id, item] as const))),
    chips: chips.map(chip => chip.bot),
    approveAllShown: approveAllHeight > 0,
    approveAllHeight,
    above: {
      head: approveAllSlot.current?.parentElement?.getBoundingClientRect().height ?? 0,
      bar: doorBarBox.current?.getBoundingClientRect().height ?? 0,
      groupHeads: groups.map((_, at) => doorBox.current?.querySelector(`[data-needs-group-head="${at}"]`)?.getBoundingClientRect().height ?? 0),
    },
    bulkNote,
    cards,
    arrived: [],
  }; });
  // In a narrow window the door's own button lies where the list comes up, so the pointer is on the list before anybody
  // moved it there, and before any card is read. Nothing was aimed at yet: a hold then would keep every row without its
  // words and its answers for as long as the pointer rests. The first real move, or a press, holds as always.
  const restsOnUnread = (event: MouseEvent) => !rowsReady && !openId && waiting.length > 0 && !event.movementX && !event.movementY;
  // That first move can stay within the row the pointer rests on, where no mouseover tells of it.
  const doorResting = useRef(false);
  // A window of another width lays everything out anew: the sizes taken before it say nothing any more.
  useEffect(() => {
    let width = window.innerWidth;
    const resized = () => { if (window.innerWidth === width) return; width = window.innerWidth; setHeld(current => current?.above ? { ...current, above: undefined } : current); };
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, []);
  // Every row that arrives while held is recorded once, in the order it is first seen (Astra H1a).
  useEffect(() => { setHeld(current => withArrivals(current, groups, cards)); }, [held, groups, cards]);
  // Today's Review leaves the pointer where the list comes up, so the hold can begin before the named request's card is
  // read. That one card joins the hold when it lands, once: without it the open row would show neither command nor answer.
  useEffect(() => {
    const id = named && requestKey(named.link), card = id === undefined ? undefined : cards[id];
    if (id === undefined || !card) return;
    setNamed(undefined);
    setHeld(current => current && !Object.hasOwn(current.cards, id) ? { ...current, cards: { ...current.cards, [id]: card } } : current);
  }, [named, cards]);
  // Held: each row's height as last laid out, so a row that leaves keeps its slot at that height, wrapped or open
  // (Astra H1b: a fixed-height placeholder let every row below move up under the pointer).
  const doorBox = useRef<HTMLDivElement>(null);
  const rowHeights = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    if (!held) { rowHeights.current.clear(); return; }
    for (const row of doorBox.current?.querySelectorAll<HTMLElement>("li[data-needs-row]") ?? []) {
      const height = row.getBoundingClientRect().height;
      if (height > 0) rowHeights.current.set(row.dataset.needsRow!, height);
    }
  });
  // "Approve all from <bot>": a group headed by its bot, or a list that is one bot's (its chip, or the only bot); the
  // rows the server stamped ok whose own one-click Approve is on screen.
  const botOkIds = (bot: string, rows: readonly InboxItem[]) => bot ? rows.filter(item => botOf(item) === bot && item.bulk === "ok" && approvable.has(item.id)).map(item => item.id) : [];
  const botBulk = (groupBot: string, rows: readonly InboxItem[]) => {
    const bot = groupBot || (picked || (rows.length && rows.every(item => botOf(item) === botOf(rows[0]!)) ? botOf(rows[0]!) : ""));
    return { bot, ids: botOkIds(bot, rows) };
  };
  // This render's arrivals, as the effect above records them (so an arrival's first frame already follows the rule below).
  const seen = withArrivals(held, groups, cards);
  const doorLayout = heldLayout(seen, groups);
  const doorIds = doorLayout.flatMap(group => group.entries.filter(entry => entry.live).map(entry => entry.item.id));
  const shownOpen = openId && doorIds.includes(openId) ? openId : null;
  const openNow = useRef(shownOpen);
  openNow.current = shownOpen;
  const currentId = shownOpen ?? (doorIds.includes(focused) ? focused : doorIds[0]);
  const heldIds = seen ? new Set(seen.groups.flatMap(group => group.ids)) : new Set<string>();
  const arrivedCard = new Map((seen?.arrived ?? []).map(entry => [entry.id, entry.card] as const));
  // Held: a row that had no live card when the hold began gets none until it ends, closed or open (Astra r3 High, r4
  // precheck High: the card read landing adds its buttons or its answer panel, the row grows and every row below moves
  // down under the pointer). An arrival follows the same rule from the moment a later arrival is seen below it; until
  // then it is the last row and its card read moves nothing.
  const cardOf = (item: InboxItem) => {
    if (!seen) return cards[requestKey(item.link)];
    const key = requestKey(item.link);
    const had = heldIds.has(item.id) ? Object.hasOwn(seen.cards, key) : arrivedCard.get(item.id);
    if (had === undefined) return cards[key];
    // A card a later read lost (an older request took its place among the cards read, a read that failed) stays as
    // it was, so the row neither shrinks nor grows back under the pointer (Astra q1023 precheck High).
    return had ? cards[key] ?? seen.cards[key] : undefined;
  };
  // Held: the chips that were there, and no chip row that was not (a row of chips appearing would push the list down).
  const chipBots = held ? held.chips : chips.map(chip => chip.bot);
  // q1022-cards (#48): each one-click row hands its own Approve press here, by row id (InboxQuickAnswer onApprover).
  const approvers = useRef(new Map<string, () => Promise<void>>());
  const [approvable, setApprovable] = useState<ReadonlySet<string>>(() => new Set());
  const approverSlots = useRef(new Map<string, (approve: (() => Promise<void>) | null) => void>());
  const approverFor = useCallback((id: string) => {
    let slot = approverSlots.current.get(id);
    if (!slot) {
      slot = (approve) => {
        if (approve) approvers.current.set(id, approve); else approvers.current.delete(id);
        setApprovable(current => (current.has(id) === Boolean(approve) ? current : approve ? new Set([...current, id]) : new Set([...current].filter(entry => entry !== id))));
      };
      approverSlots.current.set(id, slot);
    }
    return slot;
  }, []);
  // q1022-cards (#19): the cards whose answer is out, from any copy of the row or its open card (InboxRequest
  // useAnsweringReport); a copy that leaves keeps it out, so Approve all never sends it again.
  const answersOut = useRef(new Set<string>());
  const answeringSlots = useRef(new Map<string, (out: boolean) => void>());
  const answeringFor = useCallback((id: string) => {
    let slot = answeringSlots.current.get(id);
    if (!slot) {
      slot = (out) => { if (out) answersOut.current.add(id); };
      answeringSlots.current.set(id, slot);
    }
    return slot;
  }, []);
  // One Approve all at a time; each row it was pressed over is pressed once, in order, and never again in that run.
  const [botApproving, setBotApproving] = useState<string | null>(null);
  const botApprovingNow = useRef(false);
  const approveAllFromBot = async (bot: string, ids: readonly string[]) => {
    if (botApprovingNow.current) return;
    botApprovingNow.current = true; setBotApproving(bot);
    try {
      // Every press is taken at the click (Astra High): a row that leaves the screen mid-run (a chip, a read) is still
      // answered, through its own press. One that never settles (a hung request) moves on after the bound.
      const presses = [...new Set(ids)].flatMap(id => { const press = approvers.current.get(id); return press ? [{ id, press }] : []; });
      for (const { id, press } of presses) {
        // #19, never a second answer (Astra r3 High, self-review High): a card answered meanwhile (by hand, on a row
        // that came back after a chip, or from its open card) is skipped; it stays out once sent.
        if (answersOut.current.has(id)) continue;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([press(), new Promise<void>(done => { timer = setTimeout(done, APPROVE_ALL_STEP_MS); })]);
        clearTimeout(timer);
      }
    } finally { botApprovingNow.current = false; setBotApproving(null); }
  };
  // "N snoozed" counts what this tab's Show snoozed brings back: everything owed on Needs you, the segment's own on its tab.
  const snoozedOwed = owed ? (view === "decisions" ? result?.snoozedOwed : result?.snoozedHere) ?? 0 : 0;
  // Focus follows the sweep: into the card that just opened (its first control, so 1 to 9 pick), or back to a row's Open.
  useEffect(() => {
    const next = focusAfter.current;
    if (!next) return;
    focusAfter.current = null;
    const head = heads.current.get(next.id);
    // Under a finger or a pointer the list stays where it is; for the keyboard alone the focus must be seen.
    if (!next.into) { head?.focus({ preventScroll: heldNow.current !== null && doorOver.current }); return; }
    const body = document.getElementById(`needs-row-body-${next.id}`);
    // Waiting for its card, and the person has gone elsewhere (the search, a tab): focus stays with them.
    const at = document.activeElement;
    if (next.waiting && at && at !== document.body && !body?.contains(at)) return;
    // Never onto a verb: a held Enter that opened the row must not land on Allow. A question's first group takes 1 to 9.
    const group = body?.querySelector<HTMLElement>('[role="radiogroup"][tabindex="0"], [role="group"][tabindex="0"]');
    const item = list.find(entry => entry.id === next.id);
    const loading = item?.kind === "request" && item.status === "pending" && !cards[requestKey(item.link)];
    if (group) group.focus();
    else if (body) { if (!body.hasAttribute("tabindex")) body.setAttribute("tabindex", "-1"); body.focus(); }
    else head?.focus();
    // The live card has not arrived yet: try again when it does.
    if (!group && loading) focusAfter.current = { ...next, waiting: true };
  });
  const openRow = (id: string | null, into = true) => { setOpenId(id); if (id) focusAfter.current = { id, into }; };
  const wantedRow = wanted !== undefined && doorIds.includes(wanted);
  useEffect(() => { if (wantedRow) { openRow(wanted!); setNamed(list.find(item => item.id === wanted)); setWanted(undefined); } }, [wantedRow]); // eslint-disable-line react-hooks/exhaustive-deps
  // Not on this page: newer requests pushed it on, so the next page is read. On none: answered or gone, the list starts
  // again at the top and nothing is opened later in its place.
  useEffect(() => {
    if (wanted === undefined || !result || result.items.some(item => item.id === wanted)) return;
    if ((page + 1) * result.pageSize < result.total) nextPage(result); else { setWanted(undefined); if (page) setPage(0); }
  }, [wanted, result]); // eslint-disable-line react-hooks/exhaustive-deps
  /** The open card was answered or snoozed: the next one opens (the sweep). Held, it is not opened under the pointer
   *  (it would grow and push every row below it down; Fable H1b): focus goes to its Open, and it opens on a press. */
  const openAfter = (id: string, preview = false) => {
    // A preview can answer without being selected, and the selection can change while the reply is out.
    if (openNow.current && openNow.current !== id) return;
    const next = nextAfterAnswer(doorIds, id);
    if (heldNow.current || preview || !openNow.current) { setOpenId(null); if (next) focusAfter.current = { id: next, into: false }; } else openRow(next);
  };
  /** A one-click answer from a collapsed row (NEEDSYOU-INLINE-APPROVE) was accepted: the row leaves now, and focus
   *  goes to the next row's Open, never onto another answer, so a second Enter opens a card rather than approving. */
  const settledInline = (item: InboxItem, outcome?: string) => {
    snoozeReturns.cancel(item.id);
    const next = nextAfterAnswer(doorIds, item.id);
    recordAnswer(item, outcome);
    setGone(current => new Set([...current, item.id]));
    if (next && next !== item.id) focusAfter.current = { id: next, into: false };
    // the last row answered: the page's heading, so focus is never dropped (Astra full review Medium)
    else requestAnimationFrame(() => document.getElementById("inbox-title")?.focus());
    settle();
  };
  const snooze = (item: InboxItem) => {
    const target = snoozeTarget(Date.now());
    const remaining = doorIds.filter(id => id !== item.id);
    setGone(current => new Set([...current, item.id]));
    if (shownOpen === item.id) openAfter(item.id);
    else if (remaining.length) focusAfter.current = { id: nextAfterAnswer(doorIds, item.id) ?? remaining[0]!, into: false };
    const putBack = () => setGone(current => new Set([...current].filter(id => id !== item.id)));
    let written: Promise<unknown> | null = null;
    let undone = false;
    offerSnoozeUndo(undoHost, {
      id: item.id,
      message: target.tomorrow ? t("ux.l2b.snooze.doneTomorrow", { time: target.time }) : t("ux.l2b.snooze.done", { time: target.time }),
      onUndo: (committed) => {
        undone = true;
        stateWritten.current.delete(item.id);
        putBack();
        snoozeReturns.cancel(item.id);
        if (!committed) return;
        // After the snooze write settles, so the clear can never land first.
        void (written ?? Promise.resolve()).catch(() => undefined).then(() => saveState(item, { snoozedUntil: null })).then(() => settle(), () => setActionError(t("ux.l2b.snooze.undoFailed")));
      },
      commit: () => {
        written = saveState(item, { snoozedUntil: target.until });
        void written.then(() => {
          if (undone) return;
          stateWritten.current.set(item.id, revisionNow.current + 1);
          snoozeReturns.schedule(item.id, target.until, Date.now(), () => {
            showSnoozeReturn(`${item.id}:${target.until}`, { title: t("ux.l2b.snooze.returnTitle"), body: t("ux.l2b.snooze.returnBody") }, () => store?.dispatch({ type: "showNeedsYou" }));
            settle();
          });
          settle();
        }, () => { putBack(); setActionError(t("ux.l2b.snooze.failed")); });
      },
    });
  };
  // A held key never answers: its repeats (Enter, Space, 1 to 9) are stopped on the way down, before any card or button
  // inside the door sees them, so each answer, and each card the sweep opens, takes a fresh press.
  const onDoorKeyCapture = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (isHeldActivation(event) && !isEditableTarget(event.target as HTMLElement)) { event.preventDefault(); event.stopPropagation(); }
  };
  const onDoorKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-needs-row]")?.dataset.needsRow ?? null;
    const onHead = target.hasAttribute("data-needs-open");
    // Enter and Space on a row's Open button, or on its one-click answer, are that button's own click.
    if ((onHead || target.closest("[data-needs-quick]")) && (event.key === "Enter" || event.key === " ")) return;
    const action = needsKeyAction({
      key: event.key,
      typing: event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(target),
      handled: event.defaultPrevented,
      inCard: Boolean(row && row === shownOpen && !onHead),
    }, doorIds, row, shownOpen);
    if (!action) return;
    event.preventDefault();
    if (action.type === "open") openRow(action.id);
    else if (action.type === "close") { const was = shownOpen; setOpenId(null); if (was) focusAfter.current = { id: was, into: false }; }
    else if (action.type === "focus") heads.current.get(action.id)?.focus();
    else if (action.type === "snooze") { const item = ordered.find(entry => entry.id === action.id); if (item) snooze(item); }
  };
  const reminder = useReminderLine(view, door ? snoozedOwed : 0, revision);
  const tally = result ? inboxTally(result.total - result.items.filter(item => gone.has(item.id)).length, result.unread) : "";
  const sections = (diskLow || imagePrice ? 1 : 0) + (grokCard ? 1 : 0) + botReviews.length + hookNeeds.length + signedOut.length + restoreRows.length + healthNeeds.length + (engineProblem ? 1 : 0) + (backupWaiting ? 1 : 0) + (backupFailed ? 1 : 0) + (learningPaused ? 1 : 0) + suggestionRows.length + memoryRows.length + (view === "routines" ? routineRows.length : 0) > 0;
  /** One item's card: the classic Inbox row, and the inside of an open Needs you row (the same card, so the verbs match). */
  const remindLabel = () => { const target = snoozeTarget(Date.now()); return t(target.tomorrow ? "ux.l2b.snooze.tomorrow" : "ux.l2b.snooze.at", { time: target.time }); };
  const riskFor = (item: InboxItem, card: OptionCardData | undefined) =>
    card && inlineAnswerKind(card) === "approval" ? requestRisk(card, needsOneLook(item) ? item.bulk : undefined) : undefined;
  const cardBody = (item: InboxItem, renderRow: (body: ReactNode) => ReactNode = body => body) => {
            // The bot's own words head the card whenever the live request can be
            // read; `item.title` is the kind of thing it is, and stays as the
            // line above it rather than as the headline.
            const card = cardOf(item);
            // APPROVALS-SIMPLE-1018: an approval is headed by what the bot wants, in words ("Petra wants to ..."),
            // never by its command; the command stays in the answer panel and the conversation.
            // q1026-carried-b H58: a bot's request to change its own settings is the writer card here too, fields and answer.
            const ownWrite = isOwnWriteCard(card) ? card : undefined;
            const headline = requestHeadline(card) || (card && (ownWrite || inlineAnswerKind(card) === "approval") ? rowLine(card, botNameFromSource(item.sourceLabel), requestSummary) : "");
            const answerable = Boolean(card) && inlineAnswerKind(card) !== null;
            const risk = door ? riskFor(item, card) : undefined;
            const answeredHereNow = (outcome?: string) => {
              snoozeReturns.cancel(item.id);
              if (doorRows) {
                recordAnswer(item, outcome);
                setGone(current => new Set([...current, item.id]));
                openAfter(item.id, Boolean(risk));
              }
              settle();
            };
            const snoozed = item.snoozedUntil !== null && item.snoozedUntil > Date.now();
            // The door shows snoozed rows only when asked to, and says when each comes back.
            const snoozeShown = view !== "decisions" || door;
            const body = (answer: ReactNode) => renderRow(<>
              {!doorRows && <><div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-secondary">
                {!item.read && <span className="size-2 shrink-0 rounded-full bg-accent" aria-hidden />}
                {!item.read && <span className="sr-only">Unread.</span>}
                <span className="font-medium text-ink/80">{item.sourceLabel}</span>
                <span aria-hidden>·</span>
                <time dateTime={new Date(item.at).toISOString()}>{shortWhen(item.at)}</time>
                {headline && <><span aria-hidden>·</span><span>{item.title}</span></>}
              </div>
              <h3 className={`mt-1.5 break-words ${door ? "[font:var(--lk-t-lead)] !font-medium" : "text-[15px] font-medium leading-snug"}`}>{headline || item.title}</h3>
              {owed && <p className={`mt-1 ${door ? "lk-meta" : "text-[12.5px] text-ink-secondary"}`}>{owedWaitingLine(item, Date.now())}</p>}
              {item.summary && <p className="mt-2 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-secondary">{item.summary}</p>}
              </>}
              {/* Only what adds something. "Pending" on a card in a list
                  called Needs you, and "Read" on every card, said nothing. */}
              {(item.status !== "pending" || item.duplicates > 1 || (snoozeShown && snoozed)) && <div className="mt-2 flex flex-wrap gap-2 text-[12px]">
                {item.status !== "pending" && <span className="rounded-md bg-control px-2 py-0.5">{statusLabel(item.status)}</span>}
                {/* "Receipts" is the right word for the same request delivered
                    twice. It is the wrong word for an engine that failed to sign in
                    twenty times, which now arrives as one row carrying the count. */}
                {item.duplicates > 1 && <span className="py-0.5 text-ink-secondary">{item.kind === "error" ? `${item.duplicates} times` : `${item.duplicates} matching receipts`}</span>}
                {snoozeShown && snoozed && <span className="py-0.5 text-ink-secondary">{door ? t("ux.l2b.snooze.until", { time: shortWhen(item.snoozedUntil!) }) : `Snoozed until ${shortWhen(item.snoozedUntil!)}`}</span>}
              </div>}
              {answer}
              {ownWrite && <div className="mt-3"><OwnWriteCard threadId={item.link.threadId} message={{ id: item.link.messageId, card: ownWrite } as Message} onSettled={answeredHereNow} /></div>}
              <div className="mt-3 flex flex-wrap gap-2">
                <button className={button} onClick={() => onOpen(item.link)}>{item.kind === "error" ? t("float.openChat") : item.kind === "artifact" ? "Open file" : item.kind === "routine" || item.kind === "goal" ? "Open report" : "Open request"}</button>
                <button className={button} disabled={saving} onClick={() => void update(item, { read: !item.read })}>{item.read ? "Mark unread" : "Mark read"}</button>
                {item.dismissible && <button className={button} disabled={saving} onClick={() => void dismiss([item])}>Dismiss</button>}
                {item.clearable && <button className={button} disabled={saving} onClick={() => void update(item, { cleared: true })}>Clear</button>}
                {doorRows && (snoozed
                  ? <button className={button} disabled={saving} onClick={() => { snoozeReturns.cancel(item.id); void update(item, { snoozedUntil: null }); }}>{t("ux.l2b.snooze.returnNow")}</button>
                  : <button className={button} disabled={saving} aria-keyshortcuts="S" onClick={() => snooze(item)}>{remindLabel()}</button>)}
                {!doorRows && view !== "decisions" && (snoozed
                  ? <button className={button} disabled={saving} onClick={() => void update(item, { snoozedUntil: null })}>Return to Inbox</button>
                  : <button className={button} disabled={saving} onClick={() => void update(item, { snoozedUntil: Date.now() + 60 * 60 * 1000 })}>Snooze 1 hour</button>)}
              </div>
            </>);
            if (!answerable) return body(null);
            const props = { threadId: item.link.threadId, card: card!, botName: botNameFromSource(item.sourceLabel), details: door, risk,
              primary: !doorRows || item.id === currentId, onAnswering: answeringFor(item.id), onSettled: answeredHereNow };
            // A preview's answer must outlive hiding its details or moving them into the phone sheet.
            return risk ? <InboxRequestAnswer key={item.id} {...props}>{body}</InboxRequestAnswer> : body(<InboxRequestAnswer {...props} />);
  };
  // Approve all counts and binds to the rows ON SCREEN (APPROVALS-SIMPLE-1018 section 3): the door's rows under the
  // bot picked, else the list. `listed` is every request row shown, the generation token of 3b.
  const shownRows = doorRows ? groups.flatMap(group => group.rows) : list;
  const approveAllEligible = approveAllHint(view, shownRows);
  const approveAllDisplayed = approveAllCounts(shownRows);
  const approveAllReady = bulkReadyRows(shownRows).map(item => rowKey(item.link));
  const approveAllListed = shownRows.filter(item => item.kind === "request").map(item => rowKey(item.link));
  // The same query the list read (RESIDUALS-1018-B row 6): the preview reads this page, Show snoozed and cursor included.
  const approveAllAfter = page > 0 ? cursors[page] : undefined;
  const approveAllScreen = { view, query, page, pageSize: 25, includeSnoozed, ...(approveAllAfter ? { after: approveAllAfter } : {}) };
  // The grey line explains the rows left out whenever two approvals put the control on screen (NOLIM-1019 N3).
  const bulkNote = approveAllEligible !== null && approveAllDisplayed.visible;
  const refreshAll = () => { setRevision(current => current + 1); setRefreshes(current => current + 1); refreshSetup(); refreshInboxCounts(); };
  const submitSearch = (event: ReactFormEvent) => { event.preventDefault(); const next = draft.trim(); if (next !== query) { setQuery(next); reset(); } else setRevision(current => current + 1); };
  if (shown) lastCounts.current = shown;
  const counted = lastCounts.current;
  const owedCount = counted?.decisions;
  // Held: the head and the bar keep the very height they had, so whatever wraps in them, no row moves under a finger.
  // Their lines stay at the top as they are without the hold, so nothing in them slides away from a pointer that comes to it.
  const heldTall = (height: number | undefined) => height ? { height, alignContent: "flex-start" } : undefined;
  const tools = windowTools.use();
  const search = (
    <form data-expanded={searchOpen || !!query || undefined} role="search" className="needs-search relative min-w-0 grow basis-[180px] max-w-[280px]" onKeyDown={event => { if (event.key === "Enter" && imeComposing(event.nativeEvent)) event.preventDefault(); }} onSubmit={submitSearch}>
      <Field autoFocus={!!tools && searchOpen} id="inbox-search" type="search" enterKeyHint="search" label={t("ux.l2b.list.search")} icon={Search} maxLength={200} value={draft} onChange={event => setDraft(event.target.value)} className={draft || query ? "pe-11" : ""} placeholder={t("ux.l2b.list.hint")} />
      {/* Enter searches; the button is there while there are words to search for, to read again, or to clear. */}
      {(draft || query) && <span className="absolute inset-y-0 end-0.5 flex items-center"><IconButton type="submit" icon={ArrowRight} name={t("settings.search")} /></span>}
    </form>
  );
  const actions = (
    <div className="lk-page-acts min-h-9">
      <IconButton className={tools ? undefined : "needs-find"} aria-expanded={searchOpen} icon={Search} name={t("ux.l2b.list.search")} onClick={() => {
        setSearchOpen(!searchOpen);
        if (!searchOpen) requestAnimationFrame(() => document.getElementById("inbox-search")?.focus());
      }} />
      {headEnd}
      {/* Refresh re-reads everything on the page: the list and its counts, the signed-out engine rows (FUNCTION-SWEEP-1018:
          they waited for their own poll), and it closes anything Approve all had open (APPROVALS-SIMPLE-1018 3b). */}
      <IconButton icon={RefreshCw} name={t("workspacePane.refresh")} disabled={saving} onClick={refreshAll} className={loading ? "[&_svg]:animate-spin motion-reduce:[&_svg]:animate-none" : ""} />
    </div>
  );
  const doorHead = door && <>
    <BoxHead className="relative z-20 block [&>.lk-page]:max-h-[60vh] [&>.lk-page]:overflow-y-auto"><PageArea head narrow>
      {notices}
      <div className="lk-page-head needs-head">
        {headStart}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h1 id="inbox-title" tabIndex={-1} className="lk-page-title !flex-initial focus:outline-none">{t("ux.l2a.door.needsYou")}</h1>
          {Boolean(owedCount) && <Count value={owedCount!} loud />}
        </div>
        {!tools && search}
        {tools ? createPortal(actions, tools) : actions}
      </div>
      {tools && searchOpen && search}
    </PageArea></BoxHead>
  </>;
  const clear = door && result && !query && !picked && !readError && view === "decisions" && inboxShowsEmpty(view, list, routineRows, ownRows);
  const doorBar = door && <>
    <div className="text-ink-secondary [font:var(--lk-t-lead)]">{clear
      ? <><h2 className="inline font-semibold text-ink">{t("ux.face-shell.empty")}</h2> {t("ux.l2b.door.emptyMore")}</>
      : view === "decisions" ? t("ux.l2b.door.intro") : INBOX_VIEW_COPY[view] ?? INBOX_VIEW_COPY.all}</div>
    <div ref={doorBarBox} className="flex flex-wrap items-center gap-x-4 gap-y-2" style={heldTall(held?.above?.bar)}>
      {/* Which lists carry a number: INBOX_VIEWS. A list with nothing in it shows none, and an unread count shows none either. */}
      <nav aria-label="Inbox views" className="lk-chips min-w-0 !flex-wrap !overflow-visible">
        {INBOX_VIEWS.map(({ value, count }) => { const label = viewLabel(value), n = counted && count?.(counted); return (
          <Chip key={value} on={view === value} aria-label={n ? `${label} (${n})` : label} count={n || undefined} onClick={() => chooseView(value)}>{label}</Chip>
        ); })}
      </nav>
      <div className="flex min-w-0 max-w-full grow flex-wrap items-center justify-end gap-2">
        {chipBots.length > 1 && <Segmented<Order> label={t("ux.l2b.list.order")} value={mode}
          options={[{ value: "urgency", label: t("ux.l2b.list.urgency") }, { value: "bot", label: t("projects.board.byBot") }]}
          onPick={value => {
            setHeld(null); setOrder(value);
            try { localStorage.setItem(ORDER_KEY, value); } catch { /* Keep this choice for the open page. */ }
          }} />}
        {chipBots.length > 1 && <Select data-needs-chips icon={Funnel} label={t("ux.l2b.door.chipsLabel")} className="max-w-[220px]" value={picked} onChange={event => { setHeld(null); setBotFilter(event.target.value); }}>
          <option value="">{t("memoryPage.history.allBots")}</option>
          {chipBots.map(bot => <option key={bot} value={bot}>{t("ux.l2b.door.chip", { bot: labelOf(bot), n: chips.find(chip => chip.bot === bot)?.count ?? 0 })}</option>)}
        </Select>}

      </div>
    </div>
    {query && <div className="flex items-center gap-2"><span className="min-w-0 break-words">{query}</span>
      <Button kind="quiet" onClick={() => { setDraft(""); setQuery(""); reset(); }}>{t("ux.l2b.list.clear")}</Button></div>}
    {approveAllEligible !== null && <ApproveAllButton ready={approveAllReady} listed={approveAllListed} counts={approveAllDisplayed} screen={approveAllScreen} refreshes={refreshes} onApplied={() => settle()} onChanged={() => settle()} head={approveAllHead} calm still={held !== null} onLeaveLine={leaveDoor} />}
  </>;
  const classicHead = !door && <BoxHead className="border-b border-hairline/40 px-4 py-3 sm:px-6"><h1 id="inbox-title" tabIndex={-1} className="text-[22px] font-semibold focus:outline-none">Inbox</h1>
      <div className="flex gap-2">
        {/* Refresh re-reads everything on the page: the list and its counts, the signed-out engine rows (FUNCTION-SWEEP-1018:
            they waited for their own poll), and it closes anything Approve all had open (APPROVALS-SIMPLE-1018 3b). */}
        <button className={`${button} inline-flex items-center gap-2`} disabled={saving} onClick={refreshAll}>
          <RefreshCw size={14} aria-hidden className={loading ? "animate-spin motion-reduce:animate-none" : ""} />Refresh
        </button>
        {onClose && <button className={button} onClick={onClose}>Close Inbox</button>}
      </div>
    </BoxHead>;
  const classicBar = !door && <>
    <p className="text-[13px] leading-relaxed text-ink-secondary">{INBOX_VIEW_COPY[view] ?? INBOX_VIEW_COPY.all}</p>
    {/* Approve all (APPROVE-ALL-1016): Approvals and Needs you; the server says whether this surface shows it, and under 2 waiting approvals it stays away (NOLIM-1019 N3: eligible or not) */}
    <div>
    {approveAllEligible !== null && <ApproveAllButton ready={approveAllReady} listed={approveAllListed} counts={approveAllDisplayed} screen={approveAllScreen} refreshes={refreshes} onApplied={() => settle()} onChanged={() => settle()} />}
    </div>
    {/* FIVE LISTS, AND ONLY THREE OF THEM CARRY A NUMBER.
        The owner opened this with thirty six against it, and thirty five of
        those were one provider outage listed once per run. A count he cannot
        act on is a count he stops reading, and then the one he could act on
        is invisible inside it. So routines and results are told and never
        counted, and the three that can be asked of a person are separated,
        because an approval, a judgement and a dead credential are answered in
        three different ways. */}
    <nav aria-label="Inbox views" className="mt-4 flex flex-wrap gap-2">
      {INBOX_VIEWS.map(({ value, label, count }) => <button key={value} className={viewTab(view === value)} aria-pressed={view === value} onClick={() => chooseView(value)}>
        {label}{shown && count ? ` (${count(shown)})` : ""}
      </button>)}
    </nav>
    <form onKeyDown={event => { if (event.key === "Enter" && imeComposing(event.nativeEvent)) event.preventDefault(); }} role="search" className="mt-4 flex gap-2" onSubmit={submitSearch}>
      <label className="sr-only" htmlFor="inbox-search">Search Inbox</label><input id="inbox-search" type="search" maxLength={200} value={draft} onChange={event => setDraft(event.target.value)} className={`${field} flex-1`} placeholder="Search results or bots" />
      <button className={button}>Search</button>
    </form>
  </>;
  // What the list is, in the words of what it holds: only approvals wait on a yes.
  const sectionHeads = (held?.groups.length ?? groups.length) > 1 && (held?.groups.reduce((n, group) => n + group.ids.length, 0) ?? filtered.length) > 5;
  const listTitle = view === "decisions" ? t("pill.waiting") : viewLabel(view);
  // The number beside the title is the rows drawn here, so the line says the whole tally only when there are more pages.
  const listNote = result && result.total > result.pageSize ? tally : result?.unread ? `${result.unread} unread` : "";
  const content = <>
    {!owed && <label className={`flex items-center gap-2 text-[13px] text-ink-secondary ${door ? "min-h-11" : "mt-3 min-h-10"}`}><input type="checkbox" checked={includeSnoozed} onChange={event => { setIncludeSnoozed(event.target.checked); reset(); }} />Show snoozed items</label>}
    <div className={door ? "" : "mt-5 flex-1"}>
    {receipt && <p role="status" className="lk-meta pointer-events-none absolute z-10 rounded-lg bg-card p-2">{receipt}</p>}
    {actionError && (door ? <div role="alert" className="mb-3"><Notice tone="bad" title={actionError} /></div>
      : <p role="alert" className="mb-3 rounded-lg border border-danger/40 p-3 text-[13px] text-danger">{actionError}</p>)}
    {readError && (door ? <div role="alert" className="mb-3"><Notice tone="bad" title={`${readError} What is shown may be out of date. Use Refresh to try again.`} /></div>
      : <p role="alert" className="mb-3 rounded-lg border border-danger/40 p-3 text-[13px] text-danger">{readError} What is shown may be out of date. Use Refresh to try again.</p>)}
    {door && !result && !readError && <Card>{preparing && <p className="lk-sub">Getting your inbox ready</p>}<Skeleton shape="rows" label={preparing ? "Getting your inbox ready" : "Loading…"} /></Card>}
    {!door && !result && !readError && <p className="py-10 text-center text-[13px] text-ink-secondary">{preparing ? "Getting your inbox ready" : "Loading…"}</p>}
    {/* Routines draws its own list, so its emptiness is the rollup's, not
        the card list's. Reading `list` here would print "your routines have
        not run yet" underneath four routines that plainly had. */}
    {!clear && door && result && inboxShowsEmpty(view, list, routineRows, query ? [] : ownRows) && <EmptyState icon={query ? Search : InboxIcon}
      title={query ? t("ux.l2b.list.none") : view === "decisions" ? t("ux.l2b.list.empty") : (INBOX_VIEW_EMPTY[view] ?? "No items in this view yet.")} text={!query && view === "decisions" ? t("ux.l2b.door.emptyMore") : undefined} />}
    {!door && result && inboxShowsEmpty(view, list, routineRows, ownRows) && <p className="rounded-xl border border-dashed border-hairline/60 p-8 text-center text-[13px] text-ink-secondary">{query ? "No matching Inbox items." : (INBOX_VIEW_EMPTY[view] ?? "No items in this view yet.")}</p>}
    {/* A BACKUP THAT WAITS ON A CARD.
        Every backup closes and reopens Murage, and a run waiting on the
        owner cannot survive that, so the backup waits. Ask cards wait
        indefinitely, so this says so here instead of backups quietly
        stopping. It clears itself the moment the card is answered. */}
    {fluxUsedUp && (
      <InboxSection label={t("ux.l2b.flux.section")}>
        <div role="status" data-needs-flux className={alertBox("warning")}>
          <p className="font-medium text-ink">{t("ux.l2b.flux.title")}</p>
          {/* The store apps name no adding more allowance (H116): the existing wait-or-pick-another line, chosen by key for every language. */}
          <p className="mt-1 text-ink-secondary">{t(opensPurchasePages() ? "ux.l2b.flux.detail" : "ux.l2b.health.doc.engineLimit.step")}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {instances.filter(engine => engine.snapshot.authenticated === true && !engine.snapshot.signInAnswerIsLocalHint && !engine.snapshot.renewSignIn &&
              pickerModels(engine, []).some(row => payerOf(row.selection, instances, []) === "subscription")).map(engine =>
              <button key={engine.instanceId} type="button" className={button} onClick={() => openSettingsAt("models-heading")}>
                {t("modelPicker.chip.subscription", { name: isPlainChatGpt(engine, "subscription") ? "ChatGPT" : engine.displayName })} · {t("providerError.settings")}
              </button>)}
            <button type="button" className={button} onClick={() => openSettingsAt("flux-router-heading")}>{t("ux.l2b.flux.open")}</button>
            <button type="button" className={button} onClick={() => openSettingsAt("models-heading")}>{t("ux.l2b.flux.ownKey")}</button>
          </div>
        </div>
      </InboxSection>
    )}
    {healthEngine && <EngineNeedCard title={healthEngine.title} detail={healthEngine.detail} label={healthEngine.label} onOpen={onOpenSettingsPage && healthEngine.label ? () => onOpenSettingsPage(healthEngine.section) : undefined} />}
    {grokCard && store ? (
      <InboxSection label="Grok">
        <div className="rounded-xl border border-hairline/40 bg-card p-4">
          <LazyBoundary inline onRetry={GrokPlan.retry}><Suspense fallback={null}><GrokPlan.Component move={grokCard} onDone={refreshSetup} onLater={() => { setGrokLater(true); refreshAll(); }} /></Suspense></LazyBoundary>
        </div>
      </InboxSection>
    ) : grokLater && <p role="status" data-grok-later className="text-[13px] text-ink-secondary">{t("grokPlan.laterDone")}</p>}
    {/* AN ENGINE THAT IS HERE AND SIGNED OUT OF.
        The driver was asked and said nobody is signed in. It is a live
        reading re-read on a poll, so it empties itself the moment they sign
        in, which is why it is allowed to count when the failed-turn log row
        underneath it is not. */}
    {signedOut.length > 0 && (
      <InboxSection label="Bots that can't answer">
        <ul className="space-y-2" aria-label="Bots that can't answer">
          {signedOut.map(engine => (
            isCloudHome() && !store ? (
            <li key={engine.id} className={alertBox("warning")}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-ink">{signedOutCopy(engine.name, isCloudHome(), !!engine.signInCommand).title}</p>
                  <p className="mt-1 text-ink-secondary">{signedOutCopy(engine.name, isCloudHome(), !!engine.signInCommand).body}</p>
                </div>
                {turningOff !== engine.id && <button className={button} disabled={saving} onClick={() => setTurningOff(engine.id)}>I don't use {engine.name}</button>}
              </div>
              {isCloudHome() && <InboxEngineSignIn row={engine} onDone={refreshSetup} />}
              {turnOffConfirm(engine)}
            </li>
            ) : (
            <InboxEngineSignInRow
              key={engine.id}
              engine={engine}
              affected={engine.usedBy.map(affectedName)}
              fuigoReady={fuigoReady}
              busy={saving}
              onUseFuigo={() => void moveToFuigo(engine)}
              onOpenModels={() => onOpenSettingsPage ? onOpenSettingsPage("models") : store?.dispatch({ type: "toggleAppSettings", open: true, section: "models" })}
              onDone={refreshSetup}
            >
              {turningOff !== engine.id && <button className={`${button} mt-2`} disabled={saving} onClick={() => setTurningOff(engine.id)}>I don't use {engine.name}</button>}
              {turnOffConfirm(engine)}
            </InboxEngineSignInRow>
            )
          ))}
        </ul>
      </InboxSection>
    )}
    {/* A CONNECTION THAT ONLY THE RUNS KNOW IS DEAD.
        Nothing re-checks a connector once it is connected, so a token that
        expires between uses is invisible everywhere else in the product.
        This is read out of the failures it caused, so it is a row of its own
        rather than an item: there is no message under it to open, read or
        snooze. The run carrying the error is the only evidence there is, so
        that is what it offers. */}
    {/* An app to sign in again, listed here too, so the reconnect line can be put away without losing the way back. */}
    <ReconnectAppsNeedsYou dispatch={store?.dispatch} label={t("settings.group.reach")} />
    {restoreRows.length > 0 && (
      <InboxSection label="Connections to restore">
        <ul className="space-y-2" aria-label="Connections to restore">
          {restoreRows.map(row => (
            <li key={row.id} className={alertBox("warning")}>
              <p className="font-medium text-ink">{row.detail}</p>
              <p className="mt-1 text-ink-secondary">
                Stopped: {row.routines.join(", ")}. {row.bots.length === 1 ? row.bots[0] : `${row.bots.length} bots`} cannot carry on until it is reconnected.
              </p>
              {/* SU04: a way to the connection and a way to put the row away (until a newer failing run). */}
              <div className="mt-3 flex flex-wrap gap-2">
                {store?.dispatch && <button className={button} onClick={() => store.dispatch({ type: "togglePlugins", open: true, surface: "apps" })}>Connected apps</button>}
                {row.link && <button className={button} onClick={() => onOpen(row.link!)}>Open the run that failed</button>}
                <button className={button} disabled={saving} onClick={() => void act([], () => api("/api/inbox/state", { method: "POST", body: JSON.stringify({ id: row.id, cleared: true }) }), "That could not be put away.")}>Got it</button>
              </div>
            </li>
          ))}
        </ul>
      </InboxSection>
    )}
    {/* ONE LINE PER ROUTINE, WHICH IS THE PROMISE THE TAB MAKES IN WORDS.
        The owner's thirty six rows were four routines. A run that failed and
        then ran again fine says "Recovered" and asks for nothing; a routine
        that is still down says so and names why. Nothing here is counted:
        see INBOX_VIEWS. Routines counts the ROWS a person sees, not the runs
        behind them. */}
    {door && view === "routines" && routineRows.length > 0 && result && (
      <Card title="Routines" count={routineRows.length} className="mt-4 first:mt-0" aside={<span className="lk-meta">{routinesCoverLine(routineRows)}</span>}>
        <Rows label="Routines">
          {routineRows.map(routine => <Row key={routine.routineKey} wrap title={routine.routineName} meta={<>{routine.botLabel} · <span>{routineRunLine(routine)}</span></>}
            trail={<Badge tone={routine.verdict === "stuck" ? "bad" : routine.verdict === "waiting" ? "warn" : undefined}>{routineVerdictLine(routine)}</Badge>}
            actions={routine.link && <Button onClick={() => onOpen(routine.link!)}>Open latest run</Button>} />)}
        </Rows>
      </Card>
    )}
    {!door && view === "routines" && routineRows.length > 0 && result && (
      <InboxSection label="Routines" aside={<span className="text-[12px] text-ink-secondary">{routinesCoverLine(routineRows)}</span>}>
        <ul className="space-y-2" aria-label="Routines">
          {routineRows.map(routine => (
            <li key={routine.routineKey} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-hairline/50 bg-inset p-3 text-[13px]">
              <span className="font-medium text-ink">{routine.routineName}</span>
              <span className="text-ink-secondary">{routine.botLabel}</span>
              <span className="flex-1 text-ink-secondary">{routineRunLine(routine)}</span>
              <span className={routine.verdict === "stuck" ? "font-medium text-danger" : routine.verdict === "waiting" ? "font-medium text-warning" : "text-ink-secondary"}>{routineVerdictLine(routine)}</span>
              {/* Without this the summary is a dead end: collapsing thirty six
                  rows into four is only an improvement if the four still lead
                  back to the run they summarise. */}
              {routine.link && <button className={button} onClick={() => onOpen(routine.link!)}>Open latest run</button>}
            </li>
          ))}
        </ul>
      </InboxSection>
    )}
    {staleLine&&<p role="status">{staleLine}</p>}
    {projectRows.length>0&&<Suspense fallback={<p>Loading project decisions</p>}><ProjectRows onOpen={onOpen} rows={projectRows} openRequestKey={wantedLink&&requestKey(wantedLink)} onOpened={()=>setWanted(undefined)} onSettled={()=>settle()} onStale={reloadStale}/></Suspense>}
    {!door && list.length > 0 && (
      <InboxSection
        label={sections ? "From your bots" : "Items"}
        aside={<>
          {tally && <span className="text-[12px] text-ink-secondary">{tally}</span>}
          {/* Beside the requests it acts on, and named for them. Under the
              engine rows it read as though it dismissed THEM. */}
          {dismissible.length > 1 && <button className={button} disabled={saving} aria-label={`Dismiss all ${dismissible.length} connection requests`} onClick={() => void dismiss(dismissible)}>Dismiss all {dismissible.length}</button>}
          {clearable.length > 1 && <button className={button} disabled={saving} aria-label={`Clear all ${clearable.length} that need nothing from you`} onClick={() => void clearAll(clearable)}>Clear all {clearable.length}</button>}
        </>}
      >
        <ul className="space-y-2" aria-label="Inbox items">
          {list.map(item => <li key={item.id} className={`rounded-xl border bg-inset p-4 ${item.read ? "border-hairline/50" : "border-hairline"}`} data-inbox-id={item.id}>{cardBody(item)}</li>)}
        </ul>
      </InboxSection>
    )}
    {door && !list.length && <div ref={approveAllPlace} className="relative empty:hidden" />}
    {door && list.length > 0 && <section aria-labelledby="needs-list" className="lk-card mt-4 first:mt-0">
      <div data-over-rows={held ? "" : undefined} onMouseLeave={leaveDoor} className="lk-card-head sticky top-0 z-10 flex-wrap bg-card pb-2" style={heldTall(held?.above?.head)}>
        <h2 id="needs-list" className="lk-card-title">{listTitle}</h2>
        <Count loud value={shownRows.filter(item => !owed || !item.snoozedUntil || item.snoozedUntil <= Date.now()).length} />
        <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          {listNote && <span className="lk-meta">{listNote}</span>}
          {/* Beside the requests it acts on, and named for them. Under the
              engine rows it read as though it dismissed THEM. */}
          {dismissible.length > 1 && <button className={button} disabled={saving} aria-label={`Dismiss all ${dismissible.length} connection requests`} onClick={() => void dismiss(dismissible)}>Dismiss all {dismissible.length}</button>}
          {clearable.length > 1 && <button className={button} disabled={saving} aria-label={`Clear all ${clearable.length} that need nothing from you`} onClick={() => void clearAll(clearable)}>Clear all {clearable.length}</button>}
        </div>
        {/* q1022-cards (#46): while the pointer is over the list the button's place keeps the height it had (and the
            head its own, heldTall), and one that was not there takes no room, so a head that wraps never moves the list. */}
        <div ref={approveAllPlace} data-approve-all-slot className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-2 empty:hidden"
          style={!held ? undefined : held.approveAllShown ? { minHeight: held.approveAllHeight } : { position: "absolute", height: 0, overflow: "hidden" }} />
      </div>
      {doorRows ? <div data-needs-door ref={doorBox} onMouseOver={event => { doorOver.current = true; doorKeys.current = false; doorResting.current = restsOnUnread(event.nativeEvent); if (!doorResting.current) holdDoor(); }} onMouseMove={event => { if (!doorResting.current || !(event.movementX || event.movementY)) return; doorResting.current = false; holdDoor(); }} onPointerOver={doorPointer} onPointerDown={event => { doorPointer(event); doorOver.current = true; doorKeys.current = false; holdDoor(); }} onKeyDown={() => { doorKeys.current = true; doorFocus.current = true; }} onFocus={event => { setFocused(event.target.closest<HTMLElement>("[data-needs-row]")?.dataset.needsRow ?? ""); if (!doorKeys.current) return; doorFocus.current = true; holdDoor(); }} onMouseLeave={leaveDoor}>
          <p className="sr-only">{t("ux.l2b.door.keys")}</p>
          <div onKeyDownCapture={onDoorKeyCapture} onKeyDown={onDoorKey}>
            {doorLayout.map((group, at) => {
              const liveRows = group.entries.flatMap(entry => (entry.live ? [entry.item] : []));
              // Urgency can split one bot across groups. Keep each header's own space even if its button goes.
              const headerHeight = held?.above?.groupHeads[at];
              const section = group.entries[0]?.item.segment;
              const heading = !group.bot && (sectionHeads || section === "connection") ?
                viewLabel(section === "connection" ? "connections" : section === "approval" ? "approvals" : "questions") : "";
              const bulkBot = held ? held.groups[at]?.bulkBot ?? "" : botBulk(group.bot, liveRows).bot;
              const bulkIds = botOkIds(bulkBot, liveRows);
              const bulkButton = bulkIds.length > 1
                ? <button type="button" data-needs-bot-approve-all={labelOf(bulkBot)} className={button} disabled={botApproving !== null} onClick={() => void approveAllFromBot(bulkBot, bulkIds)}>
                  {botApproving === bulkBot ? t("ux.l2b.list.approving", { bot: labelOf(bulkBot) }) : t("ux.l2b.list.from", { n: bulkIds.length, bot: labelOf(bulkBot) })}
                </button> : null;
              return <div key={`${at}:${group.bot || "all"}`} className="border-t border-hairline/30 first:border-t-0">
              {(group.bot || heading || bulkButton || Boolean(headerHeight)) && <div data-needs-group-head={at} style={heldTall(headerHeight)} className="flex min-h-11 flex-wrap items-center justify-between gap-2 px-4 py-1">
                {group.bot ? <h3 className="lk-sub !p-0">{t("ux.l2b.door.group", { bot: labelOf(group.bot), n: liveRows.length })}</h3> : heading ? <h3 className="lk-sub !p-0">{heading} · {liveRows.length}</h3> : <span />}
                {bulkButton}
              </div>}
              <ul role="list" className="lk-rows px-2 pb-2" aria-label={group.bot ? t("ux.l2b.door.group", { bot: labelOf(group.bot), n: liveRows.length }) : t("ux.l2a.door.needsYou")}>
                {group.entries.map(({ item, live }) => {
                  if (!live) return <GoneNeedsRow key={item.id} id={item.id} height={rowHeights.current.get(item.id)}
                    line={rowLine(cardOf(item), botNameFromSource(item.sourceLabel), requestSummary) || item.title}
                    status={answeredHere.current.get(item.id) ?? t("ux.l2b.list.held")} />;
                  const card = cardOf(item);
                  const bot = botNameFromSource(item.sourceLabel), label = labelOf(botOf(item));
                  const since = waitingSinceTime(item.at, Date.now());
                  const botRecord = item.botId ? store?.state.bots.find(entry => entry.id === item.botId) : undefined;
                  // APPROVALS-SIMPLE-1018: the bot's words on the line, Murage's kind on the grey line, no command here
                  const approval = item.kind === "request" && !isQuestionCard(card) && (item.toolKind !== undefined || Boolean(card?.tool));
                  // UX L7: Next in the phone sheet goes on down the list, never back round to the top.
                  const nextId = doorIds[doorIds.indexOf(item.id) + 1];
                  return cardBody(item, body => <NeedsRow
                    key={item.id}
                    id={item.id}
                    line={rowLine(card, bot, requestSummary) || item.title}
                    meta={approval ? rowMeta({ kind: rowKind(item, card), ...(bot ? { bot: label } : {}), time: since, ...(item.bulk ? { bulk: item.bulk } : {}), note: held ? held.bulkNote : bulkNote })
                      : bot ? t("ux.l2b.door.meta", { bot: label, time: since }) : t("ux.l2b.door.metaNoBot", { time: since })}
                    details={item.kind === "request"}
                    avatar={botRecord ? <BotAvatar bot={botRecord} size={28} /> : undefined}
                    open={shownOpen === item.id}
                    current={currentId === item.id}
                    preview={Boolean(riskFor(item, card))}
                    cameBack={cameBack(item, Date.now())}
                    onToggle={() => openRow(shownOpen === item.id ? null : item.id)}
                    headRef={(element) => { if (element) heads.current.set(item.id, element); else heads.current.delete(item.id); }}
                    // What Today opens with Review is read here first too: the row offers Show details, and the answer stands under them.
                    actions={card && !needsOneLook(item) && !riskFor(item, card) ? <InboxQuickAnswer kit primary={currentId === item.id} onOpen={() => openRow(item.id)} threadId={item.link.threadId} card={card} botName={bot} labelledBy={`needs-row-line-${item.id}`} onSettled={outcome => settledInline(item, outcome)} onApprover={approverFor(item.id)} onAnswering={answeringFor(item.id)} /> : undefined}
                    onNotNow={item.snoozedUntil !== null && item.snoozedUntil > Date.now() ? undefined : () => snooze(item)}
                    onNext={nextId ? () => openRow(nextId) : undefined}
                  >{body}</NeedsRow>);
                })}
              </ul>
            </div>;
            })}
          </div>
        </div> : <ul role="list" className="lk-rows px-2 pb-2" aria-label="Inbox items">
        {list.map(item => <li key={item.id} className="lk-item px-2 py-3" data-inbox-id={item.id}>{cardBody(item)}</li>)}
      </ul>}
    </section>}
    {door && snoozedOwed > 0 && <QuietLine icon={Clock} action={<Button kind="quiet" aria-pressed={includeSnoozed} onClick={() => { setIncludeSnoozed(!includeSnoozed); reset(); }}>{includeSnoozed ? t("ux.l2b.snooze.hide") : t("ux.l2b.snooze.show")}</Button>}>
      {reminder}
    </QuietLine>}
    {!query && (failedReplies.length > 0 || diskLow || imagePrice || healthNeeds.length > 0 || botReviews.length > 0 || hookNeeds.length > 0 || backupFailed || backupWaiting || learningPaused || (showMemory && (memoryRows.length > 0 || memoryReceipt)) || suggestionRows.length > 0) &&
      <section className={door ? "lk-card mt-4 p-4" : "mt-4"}>
        {door && <h2 className="lk-card-title">{t("ux.l2a.today.needs.look")}</h2>}
    {failedReplies.map(item => (
      <div key={item.id} className="mt-3 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-auto break-words">{item.sourceLabel} · {t("inbox.replyFailed")}</p>
        <button className={button} onClick={() => onOpen(item.link)}>{t("float.openChat")}</button>
        <button className={button} disabled={saving} onClick={() => void update(item, { cleared: true })}>{t("sendNotice.dismiss")}</button>
      </div>
    ))}
    {healthNeeds.length > 0 && (
      <InboxSection label={t("ux.l2a.health.title")}>
        <div className="space-y-2">
          {healthNeeds.map(need => <HealthNeedCard key={need.titleKey} need={need} now={Date.now()} onOpen={onOpenSettingsPage} />)}
        </div>
      </InboxSection>
    )}
    {diskLow && <DiskLowCard diskLow={diskLow} />}
    {botReviews.map(bot => (
      <div key={bot.id} className="mt-3 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-auto break-words">{bot.name} is waiting for your review</p>
        <button className={button} onClick={() => store?.dispatch({ type: "select", id: bot.id })}>Review {bot.name}</button>
      </div>
    ))}
    {hookNeeds.map(need => <InboxSection key={`hook:${need.engine}`} label={need.engine}>
      <div role="status" className={alertBox("danger")}>
        <p>{t("runtimeError.local.engine-hook-repair-failed.message", { engine: need.engine })}</p>
        <button type="button" className={button} onClick={() => {
          const restart = window.muragebox?.restartForFluxKey;
          if (!restart) { setHookRestartError("Quit and open Murage again, then send again."); return; }
          void restart().catch(() => setHookRestartError("Quit and open Murage again, then send again."));
        }}>{t("runtimeError.local.engine-hook-repair-failed.resolution")}</button>
        {hookRestartError && <p role="alert">{hookRestartError}</p>}
      </div>
    </InboxSection>)}
    {imagePrice && (
      <InboxSection label={t("settings.section.images")}>
        <p ref={priceRow} role="status" className="text-[13px] leading-relaxed text-ink">{imagePrice.line}</p>
        <button type="button" className={`${button} mt-2`} onClick={() => onOpenSettingsPage?.("images")}>{t("settings.images.chooseInSettings")}</button>
      </InboxSection>
    )}
    {backupFailed && (
      <InboxSection label={t("settings.page.backups")}>
        <div role="status" className={alertBox("danger")}>
          <p className="font-medium text-ink">The last backup didn't finish</p>
          <p className="mt-1 text-ink-secondary">{backupNoticeSentence(backupFailed, t)}</p>
          {onOpenBackups && <div className="mt-3 flex flex-wrap gap-2"><button className={button} onClick={onOpenBackups}>{t("ux.l2b.health.go.backups")}</button></div>}
        </div>
      </InboxSection>
    )}
    {learningPaused && (
      <InboxSection label={t("settings.l6.paused.section")}>
        <LearningPausedCard row={learningPaused} onSettled={() => settle()} />
      </InboxSection>
    )}
    {showMemory && (memoryRows.length > 0 || memoryReceipt) && (
      <InboxSection label="Memories">
        <LazyBoundary inline onRetry={MemoryWaitingCards.retry}><Suspense fallback={null}><MemoryWaitingCards.Component rows={memoryRows} onReceipt={setMemoryReceipt} onSettled={() => settle()} /></Suspense></LazyBoundary>
      </InboxSection>
    )}
    {suggestionRows.length > 0 && (
      <InboxSection label={t("inboxLearning.section")}>
        <LazyBoundary inline onRetry={LearningSuggestions.retry}><Suspense fallback={null}><LearningSuggestions.Component rows={suggestionRows} onSettled={() => settle()} onOpenLearning={onOpenLearning} /></Suspense></LazyBoundary>
      </InboxSection>
    )}
    {backupWaiting && (
      <InboxSection label={t("settings.page.backups")}>
        <div className={alertBox("warning")}>
          <p className="font-medium text-ink">{backupWaitingSentence(backupWaiting.bots, "daily")}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {backupWaiting.bots.filter((bot, index) => backupWaiting.bots.findIndex(other => other.threadId === bot.threadId) === index).map(bot => (
              <button key={bot.threadId} className={button} onClick={() => onOpen({ threadId: bot.threadId, messageId: bot.messageId ?? "" })}>Answer {bot.name}</button>
            ))}
          </div>
        </div>
      </InboxSection>
    )}
      </section>}
    {door && view === "decisions" && result && !query && !picked && !readError && (clear || (!page && (owedCount ?? 0) <= 3)) &&
      <section className="mt-4">
        <h2 className="lk-sub">{t("ux.l2b.list.back")}</h2>
        <NeedsHistory choose={chooseView} onOpen={onOpen} page={result} />
      </section>}
    </div>
    {/* Only when there is somewhere to go. "Page 1 of 1" between two
        disabled buttons was a footer for nothing. */}
    {result && (result.total > result.pageSize || page > 0) && <footer className={`flex items-center justify-between gap-3 ${door ? "" : "mt-4 border-t border-hairline/40 pt-4"}`}>
      <button className={button} disabled={page === 0} onClick={() => setPage(current => current - 1)}>Previous</button>
      <span className="text-[12px] text-ink-secondary">Page {page + 1} of {Math.max(page + 1, Math.ceil(result.total / result.pageSize))}</span>
      <button className={button} disabled={(page + 1) * result.pageSize >= result.total} onClick={() => { const next = result.next; setCursors(current => { const kept = [...current]; kept[page + 1] = next; return kept; }); setPage(current => current + 1); }}>Next</button>
    </footer>}
  </>;
  return <section aria-labelledby="inbox-title" aria-busy={loading} className={door ? `${BOX_FRAME} w-full flex-1 bg-app text-ink` : `${BOX_FRAME} mx-auto h-full w-full max-w-4xl bg-panel text-ink`}>
    {doorHead}{classicHead}
    {door ? <BoxBody><PageArea narrow>{doorBar}{content}{foot}</PageArea></BoxBody>
      : <BoxBody className="flex flex-col p-4 sm:p-6">{classicBar}{content}</BoxBody>}
  </section>;
}
