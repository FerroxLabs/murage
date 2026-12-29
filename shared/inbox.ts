// TWO DIFFERENT THINGS, AND THEY WERE ONE.
//
// "Needs you" used to mean any of eight statuses: pending, waiting,
// needs-input, blocked, limit-reached, failed, missed, paused. That put a
// request waiting for the owner's decision and a routine that failed
// overnight in the same list, under a heading that promised the first.
//
// They are not the same thing and they are not answered the same way.
//
//   A DECISION is owed. Something is stopped until the owner says yes, no or
//   here-is-the-answer. Reading it changes nothing, and marking it read is
//   the one thing that must never look like answering it.
//
//   SOMETHING TO READ has already happened. A routine failed, a run was
//   missed, a schedule paused. Nobody is waiting; the owner needs to know.
//   Reading it IS the action, and then it is done with.
//
// So the two are separate views, and the count in the sidebar counts
// decisions only. A "needs you" badge that included last night's failures
// was a number nobody could act on and therefore a number nobody read.
export type InboxView = "decisions" | "approvals" | "questions" | "connections" | "routines" | "to-read" | "results" | "all";

// THREE KINDS OF THING REQUIRE A PERSON, AND THEY ARE NOT INTERCHANGEABLE.
//
// The split above separated "a decision is owed" from "this is news", which
// was right and did not go far enough: everything owed was still one bucket
// and one number. The owner drew the line that was missing — an APPROVAL, a
// DECISION and a CONNECTION are asked differently, answered differently, and
// cost differently when missed.
//
//   APPROVAL   permission to perform a specific act. "Send these four
//              emails." Concrete, already drafted, waiting on a yes.
//   QUESTION   a judgement only the owner can make. "Should this become a
//              routine?" Nothing is drafted; an opinion is wanted.
//   CONNECTION something that needs the owner's hands. A credential has
//              gone; no amount of waiting or answering brings it back.
//
// And the fourth thing, which is the one that filled his Inbox with thirty
// six rows: A ROUTINE RUN IS A NOTIFICATION, NEVER A REQUEST. It happened.
// It may be worth knowing. It is never owed, however badly it went — a
// routine stuck on an overloaded provider needs patience, not a person. See
// server/inbox-rollup.ts, where the runs are grouped and a dead connection
// under them is raised as the CONNECTION it really is.
// `decisions` REMAINS THE UMBRELLA, and that is not timidity. The sidebar
// badge asks for it by name and means "how many things are waiting on me",
// which is still exactly right — the three below are how that total is BROKEN
// DOWN, not a replacement for it. Redefining `decisions` to mean only the
// questions would have left the badge silently undercounting every approval
// and every dead connection, which is the failure mode this Inbox already had
// once.
export type InboxSegment = "approval" | "question" | "connection" | "routine" | "result";

/** The segments that may put a number in front of the owner. Routines and
 *  results are told, never counted: a badge they can reach is a badge that
 *  fills up on its own, which is the defect this whole split exists for. */
export const INBOX_BADGED_SEGMENTS = ["approval", "question", "connection"] as const;

/** Statuses where a person owes an answer. Shared so the query, the count and
 *  the tab can never disagree about what a decision is. */
export const INBOX_DECISION_STATUSES = ["pending", "waiting", "needs-input", "needs-you"] as const;

/** A ROUTINE RUN PARKED ON A CARD IS NOT A SECOND THING OWED (1.0.11).
 *  routines.ts sets a run's own status to 'waiting' when a card opens in its
 *  conversation (an approval, a question) and to 'needs-you' when the run
 *  limit comes while that card is still open. The card is the thing owed, and
 *  the Inbox already counts it, so the run's card in the conversation the
 *  routine reports to is not owed again: one approval read "Needs you 2".
 *  A room goal that stops to ask has no card of its own; it carries goalStatus
 *  'needs-input', which the projection reads first, so it stays owed. */
export const INBOX_RUN_ON_CARD_STATUSES = ["waiting", "needs-you"] as const;

/** Statuses that are news rather than a question. */
export const INBOX_TO_READ_STATUSES = ["blocked", "limit-reached", "failed", "missed", "paused", "digest"] as const;

// TYPE ONLY, so nothing from the server is bundled into the renderer: this
// import is erased at compile time. The rules live in server/inbox-rollup.ts
// with the reasoning that produced them, and duplicating the shape here would
// be a second thing to keep in step. If a VALUE is ever needed on the client,
// move the declarations into their own shared module rather than making this
// a runtime import.
import type { ConnectionToRestore, RoutineRollup } from "../server/inbox-rollup.ts";
export type { ConnectionToRestore, RoutineRollup };
import type { BackupWaiting } from "./backup-waiting.ts";
import type { HealthInbox } from "./sentinel-view.ts";

export interface InboxLink { threadId: string; messageId: string; runId?: string; artifactId?: string }
/** Which message a request is: its chat AND its id, as the messages table keys it (server/message-tables.ts). */
export const requestKey = (link: Pick<InboxLink, "threadId" | "messageId">): string => `${link.threadId}:${link.messageId}`;
/** Desktop notices decorate decisions. Only the three live segments ask for an answer. */
export function waitingCount(page: Pick<InboxPage, "decisions"> & Partial<Pick<InboxPage, "approvals" | "questions" | "connections">>): number {
  const { approvals, questions, connections } = page;
  return approvals === undefined || questions === undefined || connections === undefined
    ? page.decisions : approvals + questions + connections;
}

export interface InboxItem {
  id: string;
  version: string;
  kind: "request" | "connection" | "error" | "routine" | "goal" | "artifact";
  /** Which of the five lists this belongs in. `kind` says what shape the
   *  message is; this says what it costs the owner to ignore it. */
  segment: InboxSegment;
  status: string;
  /** A decision is owed on this one. Was `needsYou`, which also covered the
   *  news; the two are separate fields now so neither can borrow the other's
   *  urgency. */
  decision: boolean;
  /** News worth reading, with nothing waiting on the answer. */
  toRead: boolean;
  title: string;
  summary: string;
  sourceLabel: string;
  botId?: string;
  at: number;
  read: boolean;
  snoozedUntil: number | null;
  duplicates: number;
  /** An open request to connect an app, which the owner may set aside the
   *  way the card's own "Not now" does (connector-cards/:id/dismiss). Old
   *  ones from routines that stopped days ago had no way out of the Inbox. */
  dismissible?: true;
  /** Which card route sets it aside: absent for a connected-app request
   *  (connector-cards), "mcp-sign-in" for a link server's sign-in card
   *  (mcp-sign-in-cards). */
  dismissVia?: "mcp-sign-in";
  /** The card stands in a room; `botId` is only the bot that posted it, and `sourceLabel` is the room's. */
  inRoom?: true;
  /** Nothing is owed on it, so the owner may clear it away (InboxStateUpdate
   *  `cleared`). It comes back only if it happens again. */
  clearable?: true;
  /** APPROVALS-SIMPLE-1018 section 3: on a request row of `GET /api/inbox`, whether Approve all would answer it now
   *  ("ok") or the reason it stays one at a time (a BulkReasonKey). The same verdict the preview and respond run. */
  bulk?: string;
  /** APPROVALS-SIMPLE-1018 section 1: on an approval row, its plain kind from the tool name (shared/bulk-kind.ts), for
   *  the grey line "Runs a command · Petra · waiting since 06:39". Murage's fact, never the bot's words. */
  toolKind?: "command" | "edit" | "app" | "other";
  link: InboxLink;
}
/** `after`: the `next` of the page before, to continue the list from there
 *  (an index seek) rather than counting `page` rows in. */
export interface InboxQuery { view?: InboxView; query?: string; page?: number; pageSize?: number; includeSnoozed?: boolean; after?: string }
export interface ProjectInboxRow {
  groupId:string; name:string; sentence:string; count:number;
  approvals:Array<{requestId:string;threadId:string;messageId:string;summary:string;card:unknown}>;
  goals:Array<{goalId:string;state:"awaiting_plan_ok"|"awaiting_signoff"}>;
  /** `number` and `title` name the card (absent from an older server; `title` is empty when its text was forgotten). */
  deadWaitCards:Array<{cardId:string;waitingKind:string;requestId:string|null;number?:number;title?:string}>;
}
/** What one bot (or room) would like to remember: how many wait, and how many of those can be kept together. */
export interface InboxMemoryWaiting {
  kind: "bot" | "room" | "other"; id: string; name: string; waiting: number; everyday: number;
}

/** Learning stopped for the rest of the month because it reached the monthly learning limit (L6). Derived on every read from the
 *  memory ledger against the stored ceiling, never stored: it is gone after a raise or at the next month. Tokens only. */
export interface InboxLearningPaused {
  pausedBy?: "limit" | "unseen";
  month: string; input: number; output: number; inputUsed: number; outputUsed: number;
  /** the learning settings revision the "Double the limit and resume" request must carry */
  learningRevision: number;
}

/** One suggestion owed in the Inbox: a lesson, an offer to share a lesson (scope "bots" or "team"), or a
 *  change to a skill or routine (`lessonId` starts "psug-"). Suggestions only; nothing applies by itself. */
export interface InboxLearningSuggestion {
  botId: string; botName: string; lessonId: string; version: number; text: string; at: number;
  kind?: "lesson" | "procedure";
  /** A lesson: "style" is code-written (no edit), "note" is the owner's own words. */
  lessonKind?: "style" | "note";
  scope?: "bot" | "bots" | "team"; fromName?: string; recipients?: Array<{ id: string; name: string }>;
  targetKind?: "skill" | "routine"; label?: string; summary?: string; reasons?: string[]; proposedHash?: string; edited?: boolean;
}
/** An answer the owner gave on a card in a room, that Murage closed on before any bot read it: shown again with Send again. */
export interface LostAnswer { threadId: string; messageId: string; botId: string; source: string; question: string; answer: string }

export interface InboxPage {
  /** The desktop's own read only. Absent when there are none. */
  lostAnswers?: LostAnswer[];
  /** Worth a look on the first page. These are never decisions. */
  failedReplies?: InboxItem[];
  hiddenFailures?: Record<string, string>;
  projects?:ProjectInboxRow[];
  items: InboxItem[]; total: number; page: number; pageSize: number;
  /** Where the next page starts, when this one is full: pass it back as `after`. */
  next?: string;
  /** The Inbox is still reading the history from before this version (once,
   *  after an upgrade). Every list is empty and every count zero, and none of
   *  them is the answer: say "Getting your inbox ready" and read again. */
  preparing?: true;
  unread: number;
  /** Everything owed, across all the owner can see, not just this page. This
   *  is the number the sidebar badge shows: the sum of `approvals`,
   *  `questions` and `connections`, plus one while `backupFailed` shows. */
  decisions: number;
  /** Owed items snoozed right now (UX L2B). They are left out of `decisions` and the segments, and they are still
   *  owed: snoozing is not answering, but the badge leaves them out until due. Absent when zero. */
  snoozedOwed?: number;
  /** On a segment view (approvals, questions, connections): that segment's owed items snoozed right now, what its tab's
   *  "N snoozed" line says. Absent when zero and on every other view. */
  snoozedHere?: number;
  /** Unread news, on the same basis. */
  toRead: number;
  /** Permission owed on a specific drafted act. */
  approvals: number;
  /** Judgements wanted, with nothing drafted yet. */
  questions: number;
  /** `questions` split by conversation (thread id to count), on the
   *  `decisions` view only. Attribution for the question badge on sidebar
   *  rows and in the conversation list: the values sum to `questions` and
   *  are never added to any total. */
  questionThreads?: Record<string, number>;
  /** A CONNECTION THAT ONLY THE RUNS KNOW IS DEAD. Present on the views that
   *  can act on it. Nothing re-checks a connector once it is connected, so a
   *  token that expires between uses is visible nowhere else in the product;
   *  this reads it out of the failures it caused. Counted in `connections`
   *  and in `decisions`, and it clears itself, because the verdict is the
   *  last run: one successful run and it is gone. */
  restore?: ConnectionToRestore[];
  /** A daily backup held up because these bots are waiting for the owner's
   *  answer (shared/backup-waiting.ts). Desktop only, and never counted: the
   *  waiting card itself is. Gone the moment the card is answered. */
  backupWaiting?: BackupWaiting;
  /** A seen price keeps only the model so an open page can keep its line until the pick changes. */
  imagePrice?: { model: string; line?: string };
  /** The last backup stopped and backups are paused until the owner clears
   *  it (0.1.60 Windows W-D7). The desktop reports it after the restart that
   *  follows the failure; the sentence says what failed and what to do.
   *  Desktop only, counted in `decisions` (backups stay paused until it is
   *  cleared, so it is owed) and in no segment, gone once the review is
   *  cleared. See server/inbox-backup-notices.ts. `code` is the capture code
   *  (a closed set): for a translated whole-sentence code the Inbox shows the
   *  locale sentence (shared/backup-capture-failure.mjs backupNoticeSentence);
   *  `sentence` is the English fallback. */
  backupFailed?: { sentence: string; at: number; code?: string };
  /** Low disk, from the server (boot tolerance): read-only for the life of a read-only start, refusing while the runtime floor refuses. */
  diskLow?: { mode: "read-only" | "refusing"; since?: number };
  botReviews?: Array<{ id: string; name: string }>;
  hookRepairNeeds?: Array<{ engine: string; sentence: string; at: number }>;
  /** Health on the owner's read only: the quiet level, and `needs`, each one an ordinary Needs you item counted in
   *  `decisions` and in no segment, gone by itself once the problem clears. Everything else is on the Health screen. */
  health?: HealthInbox;
  /** Lessons a bot suggested that wait for the owner's yes (Apply / Edit / Not now in the bot's
   *  Learning section). The only learning the Inbox shows. Desktop only; counted in `decisions`
   *  and in no segment. See server/inbox-learning-suggestions.ts. */
  learningSuggestions?: InboxLearningSuggestion[];
  /** Memories the bots would like to keep, one entry per bot or room, counted per item in `decisions`.
   *  Desktop only. Counts and names, never memory text. See server/inbox-memory-waiting.ts. */
  memoryWaiting?: InboxMemoryWaiting[];
  /** Learning paused because the month's learning limit was reached. Desktop only, counted once in `decisions`,
   *  and gone after a raise, "Leave paused" or the next month. See server/inbox-learning-paused.ts. */
  learningPaused?: InboxLearningPaused;
  /** ONE ROW PER ROUTINE, NOT PER RUN. Present only on `view=routines`.
   *  This is the promise the routines tab makes in words, kept in data:
   *  the owner's thirty six rows were twelve of one routine, three of
   *  another, and so on. See server/inbox-rollup.ts. */
  routines?: RoutineRollup[];
  /** Connections that need the owner's hands, including ones raised by
   *  routines that keep failing on a dead credential. */
  connections: number;
}
/** `cleared`: set the item aside until something newer happens to it. Only
 *  for items owing no decision (a failed sign-in, a missed request, a
 *  report); a request still waiting is answered, never cleared. */
export interface InboxStateUpdate { id: string; version: string; read?: boolean; snoozedUntil?: number | null; cleared?: true }
