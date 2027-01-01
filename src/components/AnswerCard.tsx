// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The card that comes up by itself when a bot needs an answer (designs projects-cards-1, SPEC section 2).
//
// THE RULE: an answer given here is never a chat message. Every press goes out through useRequestAnswer, the same
// POST /api/threads/:id/respond the card in the chat uses. This file never touches the message box, a send route or the
// list of waiting messages, also not when the question is gone: then the answer is dropped and the card says so.
//
// It never takes focus when it appears, and for its first 400 ms a press goes to whatever lies under it.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, X } from "lucide-react";
import { api, useStore, type AppState, type Message, type OptionCardData } from "@/state/store";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/composer-enter";
import { copyText } from "@/lib/copy-text";
import { useSendAnswerAgain } from "@/lib/lost-answer";
import type { AnswerState } from "../../shared/card-answer";
import type { LostAnswer } from "../../shared/inbox";
import { rememberCardAnswer } from "@/lib/card-answer-line";
import { onInboxChanged, refreshInboxCounts, serialRefresh } from "@/lib/inbox-changed";
import { openInboxLink } from "@/lib/open-inbox-link";
import { approvalFoldKey, approvalReason, approvalTitle, isSpecialApproval, pendingOf } from "@/lib/pending-approval";
import { answersInOneTap } from "../../shared/questions";
import type { InboxPage } from "../../shared/inbox";
import type { NeedsSummaryRow } from "./shell/shell-contract";
import { needsOwedRows } from "./needs/NeedsYouPage";
import { useTodayRequests } from "./today/board-hold";
import { ApprovalBusyLabel, ApprovalConfirmLine } from "./ApprovalFeedback";
import { ApprovalDetailBody } from "./ApprovalDetailBody";
import { BotAvatar } from "./Avatar";
import { ComputerOnlyNotice } from "./ComputerOnlyNotice";
import { OTHER_MAX_LENGTH } from "./ChoiceWithOther";
import { ALLOW_ONCE_BODY, DENY_BODY, inlineAnswerKind, OPEN_ONLY_TOOLS, readRequestCard, requestCardNow, requestOpen, useRequestAnswer } from "./InboxRequest";
import { cardQuestions, draftAnswers, draftsComplete, initialDrafts, questionDisplayAction, setOther, toggleOption, type Drafts } from "./QuestionCard";
import { ActionLine, Button } from "./ui/Button";
import "./answer-card.css";

/** How long the card takes no press after it comes up, and how long it stays once it is answered here or elsewhere. */
export const QUIET_MS = 400, DONE_MS = 2_000, ELSEWHERE_MS = 4_000;
/** Cmd/Ctrl+Shift+Y puts the keyboard in the card: free in Murage and on macOS, Windows and Linux (Cmd+. is Cancel on a Mac). */
const isCardKey = (event: globalThis.KeyboardEvent) => (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "y";

export interface WaitingAsk { id: string; threadId: string; messageId: string; version: string; botId?: string; name: string; chat: string }

/** The waiting requests of one Inbox read, oldest first. */
export function waitingAsks(rows: readonly NeedsSummaryRow[], bots: ReadonlyArray<{ id: string; name: string }>): WaitingAsk[] {
  return rows.flatMap((row) => {
    if (!row.request) return [];
    const { threadId, messageId, version } = row.request;
    const [first = "", ...rest] = (row.source ?? "").split(" · ");
    const bot = bots.find((candidate) => candidate.id === row.botId);
    const name = bot?.name ?? first;
    return [{ id: `${threadId}:${messageId}`, threadId, messageId, version, ...(row.botId ? { botId: row.botId } : {}), name, chat: first === name ? rest.join(" · ") : row.source ?? "" }];
  });
}

/** Whether this card can be answered whole here. A document to read first, an email, a publish, a choice of engine and a request
 *  the server had to cut keep their own place in the chat and in Needs you. */
export function answerableHere(card: OptionCardData | null | undefined): boolean {
  const kind = inlineAnswerKind(card);
  if (!kind) return false;
  const c = card!;
  if (c.kind || c.publish || c.mcpEnable || c.browserSetup || c.limitOffer || c.emailSend || c.emailTrustOffer || c.botReviewId) return false;
  return kind === "question" ? cardQuestions(c).length > 0 : c.toolInputTruncated !== true && !OPEN_ONLY_TOOLS.has(c.tool ?? "");
}

const ASIDE_KEY = "murage.answerCard.aside.v1";
function readAside(): string[] {
  try { const value: unknown = JSON.parse(localStorage.getItem(ASIDE_KEY) ?? "[]"); return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []; } catch { return []; }
}
function keepAside(ids: readonly string[]): void {
  try { localStorage.setItem(ASIDE_KEY, JSON.stringify(ids.slice(-200))); } catch { /* it stays away until this window closes */ }
}

/** The settled card's answer in words: the picks, or the button. "" when it can't say (typed words are not on the card). */
export function settledWords(card: OptionCardData): string {
  if (card.answered === "allow") return t("answerCard.allowOnce");
  if (card.answered === "deny") return card.tool ? t("answerCard.dontAllow") : "";
  if (card.answered !== "answer") return "";
  return cardQuestions(card).flatMap((question) => {
    const picked = card.answers?.find((answer) => answer.id === (question.handle ?? question.id))?.selected ?? [];
    return question.options.filter((option) => picked.includes(option.handle ?? option.label)).map((option) => option.label);
  }).join(", ");
}
/** Words that end a sentence of ours: without their own full stop. */
const inSentence = (words: string) => words.replace(/\s+/g, " ").trim().replace(/[.。।]+$/, "");

const stateLine = {
  sent: "answerCard.sent", waiting: "answerCard.queued", read: "answerCard.read",
  unread: "answerCard.unread", unknown: "answerCard.unknown", refused: "answerCard.refused",
} as const satisfies Record<AnswerState, string>;
function receipt(body?: Record<string, unknown>): AnswerState {
  const state = body?.answerState;
  if (typeof state === "string" && Object.hasOwn(stateLine, state)) return state as AnswerState;
  return body?.queued ? "waiting" : body?.ok ? "sent" : "unknown";
}
const needsLook = (state?: AnswerState) => state === "unknown" || state === "refused" || state === "unread";

type Notice = { ask: WaitingAsk; key: string; state?: AnswerState } & (
  | { kind: "done"; answer: string }
  | { kind: "elsewhere"; answer: string; ended: boolean }
  | { kind: "late"; answer: string; ended: boolean; typed: string }
  | { kind: "lost"; answer: string; question: string });

/** On a phone or in a browser the rail makes no Inbox read, so the card makes its own, on the same change notice. */
function useAskRows(desktop: boolean | undefined, connected: boolean, rows: readonly NeedsSummaryRow[] | undefined): readonly NeedsSummaryRow[] | undefined {
  const [own, setOwn] = useState<NeedsSummaryRow[]>();
  useEffect(() => {
    if (desktop !== false || !connected) return;
    const controller = new AbortController();
    const refresh = serialRefresh(async () => {
      try {
        const page = await api("/api/inbox?view=decisions&pageSize=25", { signal: controller.signal }) as InboxPage;
        if (!controller.signal.aborted && !page.preparing) setOwn(needsOwedRows(page.items ?? [], Date.now(), () => {}));
      } catch { /* the next change reads again */ }
    });
    void refresh();
    const stop = onInboxChanged(() => { void refresh(); });
    const again = () => { void refresh(); };
    window.addEventListener("focus", again);
    window.addEventListener("online", again);
    return () => { controller.abort(); stop(); window.removeEventListener("focus", again); window.removeEventListener("online", again); };
  }, [desktop, connected]);
  return desktop === true ? rows : own;
}

/** The open chat's own question rows that are on screen. Nothing is said ("null") until the chat had time to draw. */
function useRowsInView(ids: string): ReadonlySet<string> | null {
  const [seen, setSeen] = useState<{ ids: string; rows: string } | null>(null);
  useEffect(() => {
    if (!ids) return;
    const look = () => {
      const rows = ids.split(" ").filter((id) => {
        const box = document.querySelector(`[data-mid="${CSS.escape(id)}"]`)?.getBoundingClientRect();
        if (!box || box.height <= 0) return false;
        const shown = Math.min(box.bottom, window.innerHeight) - Math.max(box.top, 0);
        return shown >= Math.min(120, box.height / 2);
      }).join(" ");
      setSeen((was) => was?.ids === ids && was.rows === rows ? was : { ids, rows });
    };
    const first = window.setTimeout(look, 600);
    const timer = window.setInterval(look, 700);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [ids]);
  return ids && seen?.ids === ids ? new Set(seen.rows.split(" ").filter(Boolean)) : null;
}

/** The chat on screen, or undefined while a page is. */
export function openThreadId(state: Pick<AppState, "activeView" | "selectedId" | "bots" | "groups">): string | undefined {
  if (state.activeView !== "chat") return undefined;
  return state.groups.find((group) => group.id === state.selectedId)?.threadId ?? (state.bots.find((bot) => bot.id === state.selectedId) ?? state.bots[0])?.threadId;
}

export default function AnswerCard({ rows, lostAnswers = [], desktop }: { rows?: readonly NeedsSummaryRow[]; lostAnswers?: readonly LostAnswer[]; desktop: boolean | undefined }) {
  const { state, dispatch } = useStore();
  const read = useAskRows(desktop, state.connected, rows);
  const asks = useMemo(() => waitingAsks(read ?? [], state.bots), [read, state.bots]);
  const [cards, setCards] = useState<ReadonlyMap<string, { version: string; card: OptionCardData | null }>>(new Map());
  const [aside, setAside] = useState<readonly string[]>(readAside);
  const [answered, setAnswered] = useState<readonly string[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Drafts>>({});
  const [focused, setFocused] = useState<string | null>(null);
  const [current, setCurrent] = useState<{ ask: WaitingAsk; card: OptionCardData } | null>(null);
  const [event, setNotice] = useState<Notice | null>(null);
  /** "Open the chat" was pressed: the card stays away while that chat is open. */
  const [opened, setOpened] = useState<string | null>(null);
  const answering = useRef<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<HTMLElement | null>(null);

  // The words come from the chat, as in the Inbox. One read per card and version.
  const asked = useRef(new Map<string, string>());
  useEffect(() => {
    for (const ask of asks) {
      if (asked.current.get(ask.id) === ask.version) continue;
      asked.current.set(ask.id, ask.version);
      void readRequestCard(ask).then((card) => {
        if (!card) asked.current.delete(ask.id); // it could not be read: the next change asks again
        setCards((was) => new Map(was).set(ask.id, { version: ask.version, card }));
      });
    }
  }, [asks]);

  // One box, not two: the open chat's own card is the one to answer while it is in view.
  const thread = openThreadId(state);
  const away = state.activeView === "needs-you" || state.signedOut === true;
  const own = asks.filter((ask) => ask.threadId === thread);
  const inView = useRowsInView(own.filter((ask) => inlineAnswerKind(cards.get(ask.id)?.card) === "question").map((ask) => ask.messageId).join(" "));
  // An inline request must not take over a floating answer in progress.
  const editing = (id: string) => focused === id || Object.values(drafts[id] ?? {}).some(draft => draft.other || draft.selected.length);
  const seenInChat = (ask: WaitingAsk, card: OptionCardData) => {
    if (ask.threadId !== thread) return false;
    if (opened === thread) return true;
    return !editing(ask.id) && (inlineAnswerKind(card) !== "question" || inView === null || inView.has(ask.messageId));
  };
  useEffect(() => { if (opened && thread && opened !== thread) setOpened(null); }, [opened, thread]);

  const shut = (id: string) => aside.includes(id) || answered.includes(id);
  const queue = away ? [] : asks.flatMap((ask) => {
    const card = cards.get(ask.id)?.card;
    return card && answerableHere(card) && !shut(ask.id) && !seenInChat(ask, card) ? [{ ask, card }] : [];
  });
  const kept = current && !away && !shut(current.ask.id) && !seenInChat(current.ask, current.card) ? current : null;
  // The board reports only requests it can show. A hidden request still needs its settlement check.
  const today = useTodayRequests();
  const duplicate = ({ ask }: NonNullable<typeof current>) => today.has(ask.id) && !editing(ask.id);
  const waiting = queue.filter(one => !duplicate(one));
  // An answer no bot read before Murage closed: said once the questions that wait are answered, and only while its own card is out of view.
  const lostHere = useRowsInView(lostAnswers.filter((one) => one.threadId === thread).map((one) => one.messageId).join(" "));
  const lost = away || event || kept || waiting.length ? undefined : lostAnswers.find((one) => !shut(lostId(one)) && !(one.threadId === thread && (opened === thread || lostHere === null || lostHere.has(one.messageId))));
  const notice: Notice | null = event ?? (lost ? { kind: "lost", key: lostId(lost), answer: lost.answer, question: lost.question,
    ask: { id: lostId(lost), threadId: lost.threadId, messageId: lost.messageId, version: "", botId: lost.botId, name: state.bots.find((one) => one.id === lost.botId)?.name ?? lost.source, chat: lost.source } } : null);
  const selected = queue.find(one => one.ask.id === kept?.ask.id) ?? kept;
  const shown = notice ? null : selected && !duplicate(selected) ? selected : waiting[0] ?? selected ?? queue[0] ?? null;
  const shownId = shown?.ask.id ?? null;
  useEffect(() => {
    setCurrent((was) => (was?.ask.id === shown?.ask.id && was?.card === shown?.card ? was : shown));
  }); // follows what is drawn; the same value changes nothing

  const typedOf = useCallback((id: string) => Object.values(drafts[id] ?? {}).map((draft) => draft.other.trim()).filter(Boolean).join("\n"), [drafts]);

  const uncertain = useRef(new Set<string>());
  /** The card on screen stopped waiting and nobody answered it here. */
  const gone = useCallback((ask: WaitingAsk, card: (OptionCardData & { answerState?: AnswerState }) | null, before: OptionCardData) => {
    setAnswered((was) => [...was, ask.id]);
    const typed = cardQuestions(before).some((question) => question.secret) ? "" : typedOf(ask.id);
    const ended = !card || !card.answered || card.expired === true || card.answered === "expired" || card.answered === "unavailable";
    const answer = card && !ended ? inSentence(settledWords(card)) : "";
    const state = uncertain.current.has(ask.id) ? "unknown" : card?.answerState;
    if (typed) setNotice({ kind: "late", state, ask, key: `late ${ask.id}`, answer, ended, typed });
    else setNotice({ kind: "elsewhere", state, ask, key: `elsewhere ${ask.id}`, answer, ended });
  }, [typedOf]);
  /** Read again: is it still waiting? No answer says nothing about it (undefined): the card stays as it is, with its error. */
  const lookAgain = useCallback(async (one: { ask: WaitingAsk; card: OptionCardData }) => {
    let card: Awaited<ReturnType<typeof requestCardNow>>;
    try { card = await requestCardNow(one.ask); } catch { return undefined; }
    if (answering.current === one.ask.id) return false;
    if (requestOpen(card)) return true;
    gone(one.ask, card, one.card);
    return false;
  }, [gone]);
  const listed = shownId === null || queue.some((one) => one.ask.id === shownId);
  useEffect(() => {
    if (listed || !shown || answering.current === shown.ask.id) return;
    let live = true;
    void lookAgain(shown).then((open) => { if (live && open) setCurrent(null); }); // still open, only no longer listed (put off elsewhere)
    return () => { live = false; };
  }, [listed, shownId, asks]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!notice || needsLook(notice.state) || notice.kind === "late" || notice.kind === "lost") return;
    const timer = window.setTimeout(() => setNotice(null), notice.kind === "done" ? DONE_MS : ELSEWHERE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Takes no press for its first 400 ms, whatever it shows.
  // Keep the other chats queued while the open chat already shows a request.
  const inline = own.some(ask => inlineAnswerKind(cards.get(ask.id)?.card) === "approval" || inView?.has(ask.messageId));
  const hidden = shown && duplicate(shown);
  const key = notice?.key ?? (hidden || (inline && shownId && !editing(shownId)) ? null : shownId);
  const [armed, setArmed] = useState<string | null>(null);
  useEffect(() => {
    setArmed(null);
    if (!key) return;
    const timer = window.setTimeout(() => setArmed(key), QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [key]);
  const quiet = !key || armed !== key;

  const focusBack = useCallback(() => {
    const from = cameFrom.current;
    cameFrom.current = null;
    if (from?.isConnected) from.focus();
  }, []);
  // The pressed button is gone once the card says "Answered": the keyboard goes back to where it was.
  useEffect(() => { if (cameFrom.current && !box.current?.contains(document.activeElement)) { if (document.activeElement === document.body || !document.activeElement) focusBack(); else cameFrom.current = null; } }, [key, focusBack]);
  useEffect(() => {
    if (!key) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!isCardKey(event) || !box.current) return;
      event.preventDefault();
      box.current.querySelector<HTMLElement>("[role=dialog]")?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [key]);

  const putAside = () => {
    if (notice && notice.kind !== "lost") { setNotice(null); focusBack(); return; }
    const id = notice?.ask.id ?? shownId;
    if (!id) return;
    const next = [...readAside().filter((one) => one !== id), id];
    keepAside(next);
    setAside(next);
    focusBack();
  };
  const openChat = (ask: WaitingAsk) => {
    setNotice(null);
    setOpened(ask.threadId);
    cameFrom.current = null;
    void openInboxLink(ask, state, dispatch).catch((error: unknown) => { setOpened(null); dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) }); });
  };

  const ask = notice?.ask ?? shown?.ask;
  const at = waiting.findIndex((one) => one.ask.id === shownId);
  const page = (step: number) => {
    const next = waiting[at + step];
    if (!next) return;
    setCurrent(next);
  };
  const said = key && shown ? spoken(shown.ask, shown.card) : "";
  const names = at >= 0 ? waiting.slice(at + 1, at + 3).map((one) => one.ask.name) : [];
  const bot = state.bots.find((candidate) => candidate.id === ask?.botId);

  return (
    <>
      <div role="status" className="sr-only">{said}</div>
      {ask && (key || hidden) && (
        <div key={key ?? shownId} ref={box} hidden={!!hidden} className={hidden ? undefined : "ac-box"} data-answer-card={notice?.kind ?? "ask"} data-quiet={quiet ? "" : undefined}
          onClickCapture={(event) => { if (quiet) { event.preventDefault(); event.stopPropagation(); } }}
          onFocus={(event) => {
            setFocused(shownId);
            if (event.relatedTarget instanceof HTMLElement && !event.currentTarget.contains(event.relatedTarget)) cameFrom.current = event.relatedTarget;
          }}
          onBlur={(event) => { if (event.relatedTarget || document.hasFocus()) setFocused(null); }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || imeComposing({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return;
            event.preventDefault();
            event.stopPropagation();
            putAside();
          }}>
          <div className="ac-stack">
            <section role="dialog" tabIndex={-1} aria-labelledby="answer-card-title" aria-keyshortcuts="Control+Shift+Y Meta+Shift+Y" data-box-exempt="a card beside the page: not modal, answered in place"
              className="ac-card" data-calm={notice ? "" : undefined}>
              <div className="ac-head">
                {bot && <BotAvatar bot={bot} state="idle" size={24} motion="none" motionKey={0} />}
                <span className="shrink-0">{ask.name}</span>
                <span className="ac-chat">{ask.chat ? `· ${ask.chat}` : ""}</span>
                {!notice && waiting.length > 1 && at >= 0 && (
                  <span className="ac-pages">
                    <button type="button" className="ac-icon" aria-label={t("answerCard.previous")} aria-disabled={at === 0 || undefined} onClick={() => page(-1)}><ChevronLeft size={14} aria-hidden /></button>
                    {t("answerCard.count", { n: at + 1, total: waiting.length })}
                    <button type="button" className="ac-icon" aria-label={t("answerCard.next")} aria-disabled={at === waiting.length - 1 || undefined} onClick={() => page(1)}><ChevronRight size={14} aria-hidden /></button>
                  </span>
                )}
                <button type="button" className="ac-icon" aria-label={notice ? t("answerCard.close") : t("answerCard.later")} title={notice ? t("answerCard.close") : t("answerCard.later")} onClick={putAside}><X size={16} aria-hidden /></button>
              </div>
              {notice?.kind === "lost" ? <LostBody key={notice.key} notice={notice} onOpen={() => openChat(notice.ask)} onSent={(body) => {
                setAnswered((was) => [...was, notice.ask.id]);
                setNotice({ kind: "done", ask: notice.ask, key: `done ${notice.ask.id}`, answer: inSentence(notice.answer), state: receipt(body) });
              }} />
                : notice ? <NoticeBody notice={notice} onClose={putAside} onOpen={() => openChat(notice.ask)} />
                : shown && <Ask key={shown.ask.id} ask={shown.ask} card={shown.card} quiet={quiet} drafts={drafts[shown.ask.id]}
                  onDrafts={(next) => setDrafts((was) => ({ ...was, [shown.ask.id]: next }))}
                  onAnswering={(out) => { answering.current = out ? shown.ask.id : null; }}
                  onAnswered={(answer, body) => {
                    answering.current = null;
                    if (body?.outcome === "unavailable" || body?.cancelled === true) {
                      gone(shown.ask, null, shown.card);
                      refreshInboxCounts();
                      return;
                    }
                    if (typeof body?.text === "string" && inlineAnswerKind(shown.card) === "question") rememberCardAnswer(shown.ask.messageId, body.text);
                    setAnswered((was) => [...was, shown.ask.id]);
                    setDrafts(({ [shown.ask.id]: _sent, ...rest }) => rest);
                    setNotice({ kind: "done", ask: shown.ask, key: `done ${shown.ask.id}`, answer: inSentence(answer), state: !answer && inlineAnswerKind(shown.card) === "approval" ? undefined : receipt(body) });
                    refreshInboxCounts();
                  }}
                  onRefused={(error) => {
                    answering.current = null;
                    const { status, body } = (error ?? {}) as { status?: number; body?: { code?: string } };
                    if (body?.code === "answer_held") {
                      setAnswered(was => [...was, shown.ask.id]);
                      setNotice({ kind: "done", ask: shown.ask, key: `held ${shown.ask.id}`, answer: "", state: "refused" });
                      refreshInboxCounts();
                      return;
                    }
                    if (!status || status >= 500) uncertain.current.add(shown.ask.id);
                    void lookAgain(shown);
                  }}
                  onOpen={() => openChat(shown.ask)} />}
              {!notice && names.length > 0 && <p className="ac-next">{names.length > 1 ? t("answerCard.nextTwo", { first: names[0]!, second: names[1]! }) : t("answerCard.nextOne", { first: names[0]! })}</p>}
            </section>
            {!notice && waiting.length > 1 && <span className="ac-edge" aria-hidden />}
            {!notice && waiting.length > 2 && <span className="ac-edge" aria-hidden />}
          </div>
        </div>
      )}
    </>
  );
}

const pending = (ask: WaitingAsk, card: OptionCardData) => pendingOf({ id: ask.messageId, role: "bot", kind: "options", at: 0, card } as Message);

function spoken(ask: WaitingAsk, card: OptionCardData): string {
  if (inlineAnswerKind(card) !== "question") return approvalTitle(pending(ask, card), ask.name);
  const questions = cardQuestions(card);
  const question = questions.map((one) => one.question).join(" ");
  const choices = questions.length === 1 ? questions[0]!.options.length : 0;
  return choices ? t("answerCard.saysChoices", { name: ask.name, question, n: choices }) : t("answerCard.says", { name: ask.name, question });
}

function Foot({ onOpen }: { onOpen: () => void }) {
  return <div className="ac-foot"><ArrowUpRight size={14} aria-hidden /><button type="button" onClick={onOpen}>{t("projects.home.openChat")}</button></div>;
}

function Ask({ ask, card, quiet, drafts: given, onDrafts, onAnswering, onAnswered, onRefused, onOpen }: {
  ask: WaitingAsk; card: OptionCardData; quiet: boolean; drafts: Drafts | undefined; onDrafts: (drafts: Drafts) => void;
  onAnswering: (out: boolean) => void; onAnswered: (answer: string, body?: Record<string, unknown>) => void; onRefused: (error: unknown) => void; onOpen: () => void;
}) {
  const words = useRef("");
  const [unconfirmed, setUnconfirmed] = useState(false);
  const answer = useRequestAnswer(ask.threadId, card, ask.name, (outcome, body) => {
    onAnswered(outcome ?? words.current, body);
  }, error => {
    const status = (error as { status?: number } | null)?.status;
    setUnconfirmed(!status || status >= 500);
    onRefused(error);
  });
  const { kind, busy, error, feedback, respond, decide, btn } = answer;
  useEffect(() => { onAnswering(busy); }, [busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const wrong = error && <p role="alert" className="mt-2 text-[12.5px] text-danger">{unconfirmed && t("answerCard.unknown") + " "}{error}</p>;
  if (kind === "approval") {
    const p = pending(ask, card);
    const reason = approvalReason(p);
    const press = (choice: "allow" | "deny", said: string) => {
      const { className: _look, ...held } = btn(choice, "");
      return (
        <button type="button" className="lk-btn" data-kind={choice === "allow" ? "primary" : "secondary"} {...held}
          onClick={() => { onAnswering(true); decide(choice, choice === "allow" ? ALLOW_ONCE_BODY : DENY_BODY); }}>
          <ApprovalBusyLabel busy={feedback.busy === choice}>{said}</ApprovalBusyLabel>
        </button>
      );
    };
    return (
      <>
        <div className="ac-body">
          <h2 id="answer-card-title" className="ac-title">{approvalTitle(p, ask.name)}</h2>
          {p.detail && (
            <div className="ac-what">
              {/* On a phone an Allow may sign these details (SEC-006), so all of them show before it. */}
              <ApprovalDetailBody tool={isSpecialApproval(p) ? undefined : p.tool} detail={p.detail} label={approvalTitle(p, ask.name)} className="mt-0" bare={answer.reviewFirst}
                summaryKey={approvalFoldKey(p)} preClassName="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px]" />
            </div>
          )}
          {(reason.why ?? reason.held) && <p className="ac-text">{reason.why ?? reason.held}</p>}
          {answer.reviewFirst && reason.why && p.held && <p className="ac-text">{p.held}</p>}
          {wrong}
          {answer.computerOnly && <ComputerOnlyNotice className="ac-text" />}
          <ApprovalConfirmLine prompting={feedback.prompting} className="ac-text" />
        </div>
        <div className="ac-acts" role="group" aria-labelledby="answer-card-title">
          {press("deny", t("answerCard.dontAllow"))}
          {!answer.computerOnly && press("allow", t("answerCard.allowOnce"))}
        </div>
        <Foot onOpen={onOpen} />
      </>
    );
  }
  const questions = cardQuestions(card);
  const drafts = given ?? initialDrafts(questions, undefined);
  const oneTap = answersInOneTap(questions);
  const send = (next: Drafts) => {
    if (busy || !draftsComplete(questions, next)) return;
    const answers = draftAnswers(questions, next);
    words.current = questions.map((question, i) => {
      const { selected, other } = answers[i]!;
      const labels = question.options.filter((option) => selected.includes(option.handle ?? option.label)).map((option) => option.label);
      return [...labels, ...(other && !question.secret ? [other] : [])].join(", ");
    }).filter(Boolean).join("; ");
    onAnswering(true);
    void respond(questionDisplayAction(card, ask.messageId, answers) as unknown as Record<string, unknown>);
  };
  const typedOne = questions.length === 1 && questions[0]!.allowOther && !questions[0]!.multiSelect;
  return (
    <>
      <div className="ac-body" aria-busy={busy || undefined}>
        {questions.map((question, at) => {
          const id = question.handle ?? question.id;
          const draft = drafts[id] ?? { selected: [], other: "" };
          const [title, ...detail] = question.question.trim().split("\n");
          const pick = (index: number) => {
            const option = question.options[index];
            if (!option || busy) return;
            const next = toggleOption(drafts, question, option.handle ?? option.label);
            onDrafts(next);
            if (oneTap) send(next);
          };
          const onKey = (event: KeyboardEvent<HTMLElement>) => {
            if (quiet || event.metaKey || event.ctrlKey || event.altKey || event.target instanceof HTMLInputElement || !/^[1-9]$/.test(event.key)) return;
            event.preventDefault();
            pick(Number(event.key) - 1);
          };
          return (
            <DigitKeys key={id} whole={questions.length === 1} onKey={onKey} className={at ? "mt-4" : undefined}>
              <h2 id={at ? undefined : "answer-card-title"} className="ac-title">{title}</h2>
              {detail.length > 0 && <p className="ac-text">{detail.join("\n").trim()}</p>}
              {question.options.length > 0 && (
                <div className="ac-choices" role="group" aria-label={title}>
                  {question.options.map((option, index) => (
                    <button key={option.handle ?? option.label} type="button" className="ac-choice" aria-disabled={busy || undefined}
                      aria-pressed={oneTap ? undefined : draft.selected.includes(option.handle ?? option.label)} onClick={() => pick(index)}>
                      <span>{option.label}{option.description && <small>{option.description}</small>}</span>
                      {index < 9 && <kbd aria-hidden>{index + 1}</kbd>}
                    </button>
                  ))}
                </div>
              )}
              {question.allowOther && (
                <div className="ac-field">
                  <input type={question.secret ? "password" : "text"} autoComplete="off" maxLength={OTHER_MAX_LENGTH} value={draft.other} readOnly={busy}
                    aria-label={t("questions.otherLabel", { question: question.question })} placeholder={question.options.length ? t("answerCard.orType") : t("answerCard.type")}
                    onChange={(event) => onDrafts(setOther(drafts, question, event.target.value))}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || imeComposing({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) return;
                      event.preventDefault();
                      if (!quiet) send(drafts);
                    }} />
                  {typedOne && draft.other.trim() && <Button aria-disabled={busy || undefined} onClick={() => send(drafts)}>{t("answerCard.answer")}</Button>}
                </div>
              )}
            </DigitKeys>
          );
        })}
        {wrong}
      </div>
      {!oneTap && !typedOne && (
        <div className="ac-acts"><Button kind="primary" aria-disabled={busy || !draftsComplete(questions, drafts) || undefined} className={draftsComplete(questions, drafts) ? undefined : "opacity-50"} onClick={() => send(drafts)}>{t("answerCard.answer")}</Button></div>
      )}
      <Foot onOpen={onOpen} />
    </>
  );
}

/** 1 to 9 pick while the keyboard is in the card: anywhere in it for one question, inside its own block for several. */
function DigitKeys({ whole, onKey, className, children }: { whole: boolean; onKey: (event: KeyboardEvent<HTMLElement>) => void; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef(onKey);
  latest.current = onKey;
  useEffect(() => {
    const card = whole ? ref.current?.closest("[role=dialog]") : null;
    if (!card) return;
    const listen = (event: Event) => latest.current(event as unknown as KeyboardEvent<HTMLElement>);
    card.addEventListener("keydown", listen);
    return () => card.removeEventListener("keydown", listen);
  }, [whole]);
  return <div ref={ref} className={className} onKeyDown={whole ? undefined : onKey}>{children}</div>;
}

const lostId = (one: { threadId: string; messageId: string }) => `lost:${one.threadId}:${one.messageId}`;
/** The answer that did not arrive, and the press that sends it. Nothing goes out without it. */
function LostBody({ notice, onSent, onOpen }: { notice: Extract<Notice, { kind: "lost" }>; onSent: (body?: Record<string, unknown>) => void; onOpen: () => void }) {
  const again = useSendAnswerAgain(notice.ask.threadId, notice.ask.messageId, onSent);
  return (
    <>
      <div className="ac-body">
        <div role="status">
          <h2 id="answer-card-title" className="ac-title">{t("answerCard.lost")}</h2>
          <p className="ac-text">{t("answerCard.lostText", { name: notice.ask.name })}</p>
        </div>
        {notice.question && <p className="ac-text">{notice.question}</p>}
        <div className="ac-field mt-3"><span>{notice.answer}</span></div>
      </div>
      <div className="ac-acts"><Button kind="primary" action={again}>{t("sendNotice.sendAgain")}</Button></div>
      <ActionLine action={again} />
      <Foot onOpen={onOpen} />
    </>
  );
}

function NoticeBody({ notice, onClose, onOpen }: { notice: Exclude<Notice, { kind: "lost" }>; onClose: () => void; onOpen: () => void }) {
  const [copied, setCopied] = useState(false);
  const { name } = notice.ask;
  const line = notice.state && t(stateLine[notice.state], { name });
  if (notice.kind === "done") return (
    <>
      <div role="status" id="answer-card-title" className="ac-done">
        {needsLook(notice.state) ? <span>{line}</span> : <>
          <Check aria-hidden className="lk-ico" />
          <span className="min-w-0"><span className="line-clamp-3">{notice.answer ? t("answerCard.done", { answer: notice.answer }) : t("answerCard.doneOnly")}</span>
            <small>{line}</small></span>
        </>}
      </div>
      {needsLook(notice.state) && <Foot onOpen={onOpen} />}
    </>
  );
  if (notice.kind === "elsewhere") return (
    <>
      <div role="status">
        <h2 id="answer-card-title" className="ac-title">{notice.ended ? t("answerCard.ended") : t("answerCard.elsewhere")}</h2>
        <p className="ac-text">{notice.answer && `${notice.answer}. `}{line ?? t("answerCard.closes")}</p>
      </div>
      {needsLook(notice.state) && <Foot onOpen={onOpen} />}
    </>
  );
  return (
    <>
      <div className="ac-body">
        <div role="status">
          <h2 id="answer-card-title" className="ac-title">{notice.state === "unknown" ? line : notice.ended ? t("answerCard.lateEnded") : t("answerCard.late")}</h2>
          <p className="ac-text">{notice.answer ? `${t("answerCard.lateAnswer", { answer: notice.answer })} ` : ""}{notice.state !== "unknown" && t("answerCard.notSent")}</p>
        </div>
        <div className="ac-field mt-3"><span>{notice.typed}</span>
          <Button onClick={() => { void copyText(notice.typed).then((ok) => { if (ok !== false) setCopied(true); }); }}>{copied ? t("common.copied") : t("common.copy")}</Button></div>
      </div>
      <div className="ac-acts"><Button onClick={onClose}>{t("answerCard.close")}</Button><Button onClick={onOpen}>{t("projects.home.openChat")}</Button></div>
    </>
  );
}
