// One question card for every engine (0.1.52 ASK2).
//
// "Don't make me think": the header chip says what the question is about,
// each option carries its own description, a radio means pick one and a
// checkbox means pick any, and "Other" is always right there to type into.
// The keyboard does all of it: 1-9 picks in the focused question, Tab moves
// to the next question, Enter sends, Esc asks before skipping.
//
// A question never silently disappears. Answered and skipped cards stay as a
// read-only record; an expired one (the bot stopped waiting) keeps its
// inputs and offers "Send as a message", so a late answer still arrives.
import { pressOnly } from "../../shared/press-only";
import { useEffect, useLayoutEffect, type ReactNode, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, CircleCheck, ChevronDown, ChevronUp, SkipForward, TriangleAlert, Clock, CornerDownLeft, X } from "lucide-react";

import { requestCardNow } from "@/lib/request-card";
import "./question-record.css";
import { cn } from "@/lib/cn";
import { imeComposing } from "@/lib/composer-enter";
import { sentCardAnswer } from "@/lib/card-answer-line";
import { dropQuestionDraft, keepQuestionDraft, questionDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { formatTime, useStore, type Message, type OptionCardData, type DisplayAction } from "@/state/store";
import {
  answerComplete,
  answersInOneTap,
  answersAsMessage,
  questionsForCard,
  type QuestionAnswer,
  type QuestionSpec,
} from "../../shared/questions";
import { spokenChoice } from "@/lib/call-answers";
import { useSendAnswerAgain } from "@/lib/lost-answer";
import { ActionLine, Button } from "./ui/Button";
import { ChoiceIndicator, OTHER_MAX_LENGTH, OtherRow } from "./ChoiceWithOther";

type CardQuestion = Omit<QuestionSpec, "options"> & { handle?: string; preserveOther?: true; options: Array<QuestionSpec["options"][number] & { handle?: string }> };
const questionKey = (question: CardQuestion) => question.handle ?? question.id;
const optionKey = (option: CardQuestion["options"][number]) => option.handle ?? option.label;

/** Adapt display-only questions for the existing presentation helpers. */
export function cardQuestions(card: OptionCardData): CardQuestion[] {
  const displayed = card.displayQuestions ?? card.questions;
  if (displayed?.length) return displayed.map((question) => ({
    ...question, preserveOther: true, id: "handle" in question ? String(question.handle) : (question as QuestionSpec).id,
    options: question.options.map((option) => ({ ...option })),
  }));
  return questionsForCard({ ...card, requestId: card.requestHandle ?? card.requestId }).map((question) => ({ ...question, preserveOther: true }));
}

export function questionDisplayAction(card: OptionCardData, messageId: string, answers: QuestionAnswer[], sentAsMessage = false): DisplayAction {
  const questions = cardQuestions(card);
  return { requestHandle: card.requestHandle ?? `q.${messageId}`, action: "answer", answers: questions.map((question, i) => {
    const answer = answers.find((candidate) => candidate.id === questionKey(question));
    return { questionHandle: question.handle ?? `q.${i}`,
      optionHandles: question.options.flatMap((option, j) => answer?.selected.includes(optionKey(option)) ? [option.handle ?? `o.${i}.${j}`] : []),
      ...(question.allowOther && answer?.other !== undefined ? { other: answer.other } : {}),
    };
  }), ...(sentAsMessage ? { sentAsMessage: true } : {}) };
}

/** A pick named by its option label (the Needs you row's one tap, quickAnswerChoices) as the display action the chat card
 *  posts for the same pick (q1022-approvefix): one answer path, never the card's handle sent as a raw request id. */
export function questionDisplayActionByLabel(card: OptionCardData, messageId: string, answers: QuestionAnswer[]): DisplayAction {
  const questions = cardQuestions(card);
  return questionDisplayAction(card, messageId, answers.map((answer) => {
    const question = questions.find((candidate) => questionKey(candidate) === answer.id);
    if (!question) return answer;
    return { ...answer, selected: answer.selected.map((picked) => {
      // By label only: a label may read like another option's handle ("o.0.1"), and the tap named the label.
      const option = question.options.find((candidate) => candidate.label === picked);
      return option ? optionKey(option) : picked;
    }) };
  }));
}

/** A call names the same displayed option as a tap. Only one question can take a spoken line, and never one that grants something. */
export function spokenQuestionAction(card: OptionCardData, text: string): DisplayAction | undefined {
  const questions = cardQuestions(card);
  if (!card.requestHandle?.startsWith("q.") || questions.length !== 1 || pressOnly(card)) return;
  const question = questions[0];
  const label = spokenChoice(question.options.map(option => option.label), text);
  const choice = question.options.find(option => option.label === label);
  if (!choice && !question.allowOther) return;
  return questionDisplayActionByLabel(card, card.requestHandle.slice(2), [
    { id: questionKey(question), selected: choice ? [choice.label] : [], ...(!choice ? { other: text } : {}) },
  ]);
}

export type QuestionCardState = "open" | "answered" | "skipped" | "expired" | "sent" | "closed";

/** Where a question card stands, from the persisted card alone. */
export function questionCardState(card: OptionCardData): QuestionCardState {
  if (card.sentAsMessage) return "sent";
  const outcome = card.settledOutcome;
  if (outcome === "expired" || outcome === "skipped" || outcome === "closed" || outcome === "answered") return outcome;
  if (card.expired || card.answered === "expired") return "expired";
  if (!card.answered) return "open";
  if (card.answered === "skipped" || card.answered === "deny") return "skipped";
  if (card.answered === "unavailable") return "closed";
  return "answered";
}

export interface Draft {
  selected: string[];
  other: string;
  otherSelected?: boolean;
}
export type Drafts = Record<string, Draft>;

const emptyDraft: Draft = { selected: [], other: "" };

/** Seed the inputs: an answered card shows what was chosen. */
export function initialDrafts(questions: readonly CardQuestion[], answers: readonly QuestionAnswer[] | undefined): Drafts {
  const drafts: Drafts = {};
  for (const question of questions) {
    const answer = answers?.find((candidate) => candidate.id === questionKey(question));
    drafts[questionKey(question)] = { selected: [...(answer?.selected ?? [])], other: answer?.other ?? "" };
  }
  return drafts;
}

/** Pick (or unpick) one option. Single-select replaces the pick and clears
 * the free text; multi-select toggles. */
export function toggleOption(drafts: Drafts, question: CardQuestion, label: string): Drafts {
  const draft = drafts[questionKey(question)] ?? emptyDraft;
  if (!question.multiSelect) return { ...drafts, [questionKey(question)]: { selected: [label], other: "" } };
  const selected = draft.selected.includes(label)
    ? draft.selected.filter((candidate) => candidate !== label)
    : [...draft.selected, label];
  return { ...drafts, [questionKey(question)]: { ...draft, selected } };
}

/** Typing in "Other" selects it; for a single-select question that replaces
 * any option that was picked. */
export function setOther(drafts: Drafts, question: CardQuestion, text: string): Drafts {
  const draft = drafts[questionKey(question)] ?? emptyDraft;
  const selected = !question.multiSelect && text.trim() ? [] : draft.selected;
  return { ...drafts, [questionKey(question)]: { ...draft, selected, other: text } };
}

export function draftAnswers(questions: readonly CardQuestion[], drafts: Drafts): QuestionAnswer[] {
  return questions.map((question) => {
    const draft = drafts[questionKey(question)] ?? emptyDraft;
    const other = question.allowOther ? (question.handle || question.preserveOther ? draft.other : draft.other.trim()) : "";
    return { id: questionKey(question), selected: [...draft.selected], ...(other ? { other } : {}) };
  });
}

export function draftsComplete(questions: readonly CardQuestion[], drafts: Drafts): boolean {
  const answers = draftAnswers(questions, drafts);
  return questions.every((question, index) => answerComplete(question, answers[index]));
}

/** What an answered card shows: the answer that won, never what this copy of the card still had in its fields (another device may have
 * answered).
 * Older cards can have only the answer line. Infer a pick only when the label identifies one option. */
export function settledDrafts(questions: readonly CardQuestion[], card: OptionCardData, state: QuestionCardState, answerText?: string): { drafts: Drafts; words?: string } | null {
  if (state !== "answered" || (!card.answers?.length && !answerText)) return null;
  const drafts = initialDrafts(questions, card.answers);
  if (!answerText) return { drafts };
  if (questions.length === 1 && !card.answers?.[0]?.selected.length) {
    const question = questions[0]!;
    const matches = card.answers?.length ? [] : question.options.filter(option => option.label === answerText);
    if (matches.length === 1) return { drafts: { [questionKey(question)]: { selected: [optionKey(matches[0]!)], other: "" } } };
    if (question.allowOther) return { drafts: { [questionKey(question)]: { selected: [], other: answerText } } };
  }
  const picked = questions.map((question) => ({ id: question.id, selected: question.options.filter((option) => drafts[questionKey(question)]?.selected.includes(optionKey(option))).map((option) => option.label) }));
  const labels = answersAsMessage(questions, picked);
  const one = questions[0];
  if (questions.length === 1 && one?.multiSelect && one.allowOther && labels && answerText.startsWith(labels + "; ")) {
    drafts[questionKey(one)]!.other = answerText.slice(labels.length + 2);
    return { drafts };
  }
  return labels === answerText ? { drafts } : { drafts, words: answerText };
}

export type QuestionKeyAction = { type: "toggle"; index: number } | { type: "submit" } | { type: "skip" } | null;

/** What a key means inside one question. Digits pick options (never while
 * typing in "Other"); Enter sends; Esc starts a skip. While an input method
 * is composing (Japanese, Chinese, Korean...), Enter picks the candidate and
 * Esc drops it, so neither key means anything to the card. */
export function questionKeyAction(key: string, optionCount: number, inTextField: boolean, composing = false): QuestionKeyAction {
  if (composing) return null;
  if (key === "Escape") return { type: "skip" };
  if (key === "Enter") return { type: "submit" };
  if (inTextField) return null;
  if (/^[1-9]$/.test(key)) {
    const index = Number(key) - 1;
    return index < optionCount ? { type: "toggle", index } : null;
  }
  return null;
}

export interface QuestionCardViewProps {
  card: OptionCardData;
  /** who is asking, for the "Name asks" line */
  botName?: string;
  busy?: boolean;
  accepted?: boolean;
  held?: boolean;
  retry?: ReactNode;
  error?: string | null;
  /** Time of the answer or the observed close, when known. */
  settledAt?: number | null;
  /** an answered card: the whole answer in words (its line in the chat), which also has what was typed */
  answerText?: string;
  /** Where an answer that was begun is kept while the card is off the page: the card's message and its chat (lib/drafts.ts). */
  keep?: { messageId: string; chat: string };
  onSubmit: (answers: QuestionAnswer[]) => void;
  onSkip: () => void;
  onSendAsMessage: (answers: QuestionAnswer[], text: string) => void;
}

// The shapes every card in the transcript shares (ApprovalCard, OptionCard):
// a 16px-radius card with 16px padding and an accent edge while it waits.
// Inside it each question is its own sub-card, recessed one tone, with the
// same 16px of air; the answer rows are separate pills so a pick reads as a
// pick — accent edge and tint — never as a grey slab.
const primaryButton =
  "inline-flex min-h-9 items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-[13.5px] font-medium text-white hover:brightness-110 disabled:cursor-not-allowed";
const secondaryButton =
  "inline-flex min-h-9 items-center rounded-full border border-hairline/50 px-4 py-1.5 text-[13.5px] text-ink hover:bg-control";
const footerRow = "mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-hairline/30 pt-3";

// The transcript anchors other rows. During this card's own fold, hold its bottom in the viewport.
function useCardFold(mode: string) {
  const ref = useRef<HTMLElement>(null);
  const height = useRef(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !globalThis.ResizeObserver) return;
    const scroller = node.closest<HTMLElement>('[data-testid="chat-scroll"]');
    const before = height.current;
    const after = node.getBoundingClientRect().height;
    const visible = scroller && node.getBoundingClientRect().top < scroller.getBoundingClientRect().bottom
      && node.getBoundingClientRect().top + before > scroller.getBoundingClientRect().top;
    const change = before > 0 && before !== after;
    const animation = change && typeof node.animate === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches
      ? node.animate([{ height: before + "px", overflow: "clip" }, { height: after + "px", overflow: "clip" }], { duration: 150, easing: "ease-out" })
      : null;
    let adjusting = change;
    const measure = () => {
      const next = node.getBoundingClientRect().height;
      if (adjusting && visible && height.current !== next) {
        const delta = next - height.current;
        const room = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        scroller.scrollTop += delta > 0 ? Math.min(delta, Math.max(0, room)) : delta;
      }
      height.current = next;
      if (next === after) adjusting = false;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => { observer.disconnect(); animation?.cancel(); };
  }, [mode]);
  return ref;
}

export function QuestionCardView({
  card,
  botName,
  busy = false,
  accepted = false,
  held = false,
  retry,
  error,
  settledAt,
  answerText,
  keep,
  onSubmit,
  onSkip,
  onSendAsMessage,
}: QuestionCardViewProps) {
  const questions = cardQuestions(card);
  const state = questionCardState(card);
  const [begun] = useState(() => keep && (state === "open" || state === "expired") ? questionDraft<Drafts>(keep.messageId) : undefined);
  const [draft, setDraft] = useState<Drafts>(() => ({ ...initialDrafts(questions, card.answers), ...begun }));
  const latest = useRef(draft);
  const setDrafts = (next: Drafts) => {
    latest.current = next;
    setDraft(next);
    if (!keep) return;
    if (Object.values(next).some((one) => one.selected.length || one.other || one.otherSelected)) keepQuestionDraft(keep.messageId, keep.chat, next);
    else dropQuestionDraft(keep.messageId);
  };
  const settled = settledDrafts(questions, card, state, answerText);
  const drafts = settled?.drafts ?? draft;
  const [confirmingSkip, setConfirmingSkip] = useState(false);
  const baseId = useId();
  // A folder-trust card (FUIGOTRUST1) is a decision, not conversation: an
  // expired one takes no late answer — the turn was stopped, and sending it
  // again asks again — so it is read-only once it expires.
  const trust = Boolean(card.folderTrust);
  const editable = (state === "open" || (state === "expired" && !trust)) && !busy;
  const complete = draftsComplete(questions, drafts);
  const secret = questions.some((question) => question.secret);
  // An expired card that comes back with an unsent answer comes back open.
  const resumed = state === "expired" && Boolean(begun);
  const [expanded, setExpanded] = useState(resumed);
  const [lateOpen] = useState(resumed);
  const folded = !trust && !secret && (state === "answered" || state === "skipped" || state === "expired");
  const section = useCardFold(folded ? state + expanded : "form");
  const line = useRef<HTMLButtonElement>(null);
  const name = botName ?? t("questions.yourBot");
  const settledLabel = (label: string) => (settledAt ? t("questions.settledAt", { label, time: formatTime(settledAt) }) : label);

  const oneTap = editable && answersInOneTap(questions, { state, folderTrust: trust });
  // Tapping an option on a one-question, one-pick card answers at once.
  const pick = (question: CardQuestion, label: string) => {
    const next = toggleOption(drafts, question, label);
    setDrafts(next);
    if (oneTap && draftsComplete(questions, next)) onSubmit(draftAnswers(questions, next));
  };

  const submit = () => {
    if (!editable || !complete) return;
    const answers = draftAnswers(questions, drafts);
    if (state === "expired") {
      if (!secret && !trust) {
        // This is a safe local preview only. Execution uses DisplayAction.
        const shownAnswers = answers.map((answer, i) => ({ ...answer, selected: answer.selected.map((selected) =>
          questions[i]!.options.find((option) => optionKey(option) === selected)?.label ?? selected) }));
        onSendAsMessage(answers, answersAsMessage(questions, shownAnswers));
      }
    } else onSubmit(answers);
  };

  const onQuestionKey = (event: KeyboardEvent<HTMLElement>, question: CardQuestion) => {
    const inTextField = event.target instanceof HTMLInputElement;
    const action = questionKeyAction(event.key, question.options.length, inTextField, imeComposing({ isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode }));
    if (!action) return;
    if (action.type === "skip") {
      if (state !== "open") return;
      event.preventDefault();
      setConfirmingSkip(true);
      return;
    }
    if (action.type === "submit") {
      event.preventDefault();
      submit();
      return;
    }
    if (!editable) return;
    event.preventDefault();
    pick(question, optionKey(question.options[action.index]!));
  };

  const form = () => (
    <section
      ref={folded ? undefined : section}
      aria-label={folded ? t("questions.sendAsMessage") : t("questions.cardLabel", { name })}
      data-question-state={state}
      tabIndex={state === "open" ? -1 : undefined}
      className={cn(
        "w-full max-w-[840px] scroll-mt-3 rounded-2xl border bg-card p-4",
        state === "open" ? "border-accent/40" : state === "expired" ? "border-warning/40" : "border-hairline/30",
      )}
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-medium text-ink-secondary">{trust ? t("folderTrust.asks", { name }) : t("questions.asks", { name })}</span>
          {state === "expired" && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
              <Clock size={11} aria-hidden /> {t("questions.expired")}
            </span>
          )}
        </div>
        {state === "open" && !confirmingSkip && (
          <button
            type="button"
            aria-label={t("questions.skip")}
            title={t("questions.skip")}
            onClick={() => setConfirmingSkip(true)}
            disabled={busy}
            className="-m-1 shrink-0 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-40"
          >
            <X size={16} />
          </button>
        )}
      </div>

      {(card.folderTrust?.declines?.length ?? 0) > 0 && (
        <details className="mb-3 text-[12px] text-ink-secondary" data-testid="folder-trust-declines">
          <summary className="cursor-pointer">{t("folderTrust.moreDeclines")}</summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {card.folderTrust!.declines!.map((decline) => <li key={decline} className="break-all font-mono">{decline}</li>)}
          </ul>
        </details>
      )}
      <div className="flex flex-col gap-3">
        {questions.map((question, questionIndex) => {
          const draft = drafts[questionKey(question)] ?? emptyDraft;
          const labelId = `${baseId}-q${questionIndex}`;
          const otherOn = Boolean(draft.otherSelected) || draft.other.trim() !== "";
          return (
            // No outline-none here: the app's :focus-visible outline (2px
            // accent, 2px offset) lands outside this sub-card's border, so a
            // keyboard user's ring never touches the words inside it.
            <div
              key={questionKey(question)}
              role={question.multiSelect ? "group" : "radiogroup"}
              aria-labelledby={labelId}
              tabIndex={editable ? 0 : -1}
              onKeyDown={(event) => onQuestionKey(event, question)}
              className="rounded-xl border border-hairline/40 bg-inset/40 p-4"
            >
              {question.header && (
                <div className="mb-2">
                  <span className="inline-block rounded-md border border-hairline/40 bg-control/60 px-1.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-ink-secondary">
                    {question.header}
                  </span>
                </div>
              )}
              <p id={labelId} className="text-[15px] font-semibold leading-snug text-ink">
                {question.question}
              </p>
              <p className="mt-1 text-[12px] text-ink-secondary">
                {question.multiSelect ? t("questions.chooseAny") : t("questions.chooseOne")}
              </p>
              <div className="mt-3 flex flex-col gap-2">
                {question.options.map((option, optionIndex) => {
                  const checked = draft.selected.includes(optionKey(option));
                  return (
                    <button
                      key={optionKey(option)}
                      type="button"
                      role={question.multiSelect ? "checkbox" : "radio"}
                      aria-checked={checked}
                      tabIndex={-1}
                      disabled={!editable}
                      onClick={() => pick(question, optionKey(option))}
                      className={cn(
                        "flex w-full items-start gap-3 rounded-[10px] border px-3 py-3 text-left transition-colors",
                        checked
                          ? "border-accent-border bg-accent/10"
                          : "border-hairline/40 bg-card hover:bg-raised-hover/60 disabled:hover:bg-card",
                        !editable && !checked && "opacity-50",
                      )}
                    >
                      <ChoiceIndicator multi={question.multiSelect} checked={checked} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[14px] font-medium leading-5 text-ink">{option.label}</span>
                        {option.description && (
                          <span className="mt-0.5 block text-[12.5px] leading-snug text-ink-secondary">{option.description}</span>
                        )}
                      </span>
                      {optionIndex < 9 && editable && (
                        <kbd className="mt-0.5 hidden shrink-0 rounded border border-hairline/40 px-1.5 text-[10.5px] tabular-nums text-ink-secondary/80 sm:inline-block">
                          {optionIndex + 1}
                        </kbd>
                      )}
                    </button>
                  );
                })}
                {question.allowOther && (editable || otherOn) && (
                  <OtherRow
                    layout="inline"
                    chosen={otherOn}
                    text={draft.other}
                    disabled={!editable}
                    multi={question.multiSelect}
                    label={t("questions.other")}
                    inputId={`${labelId}-other`}
                    inputLabel={t("questions.otherLabel", { question: question.question })}
                    placeholder={t("questions.otherPlaceholder")}
                    secret={question.secret}
                    maxLength={OTHER_MAX_LENGTH}
                    onChoose={() => {
                      const own = latest.current[questionKey(question)] ?? emptyDraft;
                      setDrafts({ ...latest.current, [questionKey(question)]: { ...own, selected: question.multiSelect ? own.selected : [], otherSelected: true } });
                    }}
                    onText={(text) => setDrafts(setOther(latest.current, question, text))}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {settled?.words && <p data-testid="question-answer-words" className="mt-3 whitespace-pre-wrap break-words rounded-xl border border-accent-border bg-accent/10 px-3 py-2 text-[13.5px] text-ink">{settled.words}</p>}
      {state === "expired" && (
        <p className="mt-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12.5px] leading-snug text-warning">
          {trust
            ? card.folderTrust?.late === "finished"
              ? t("folderTrust.lateFinishedNote")
              : card.folderTrust?.late === "stopped"
                ? t("folderTrust.lateStoppedNote")
                : card.folderTrust?.late === "failed"
                  ? t("folderTrust.lateFailedNote")
                  : card.folderTrust?.late === "timeout"
                    ? t("folderTrust.lateTimeoutNote")
                    : t("folderTrust.expiredNote")
            : secret
              ? t("questions.secretExpired")
              : t("questions.expiredNote", { name })}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] leading-snug text-danger">
          {error}
        </p>
      )}

      {confirmingSkip && state === "open" ? (
        <div role="alertdialog" data-box-exempt="inline confirm inside a question card" aria-label={t("questions.skip")} className={footerRow}>
          <span className="mr-auto text-[13px] text-ink-secondary">{t("questions.skipConfirm", { name })}</span>
          <button
            type="button"
            autoFocus
            onClick={() => setConfirmingSkip(false)}
            onKeyDown={(event) => { if (event.key === "Escape") setConfirmingSkip(false); }}
            className={secondaryButton}
          >
            {t("questions.keepAnswering")}
          </button>
          <button
            type="button"
            onClick={() => { setConfirmingSkip(false); onSkip(); }}
            className="inline-flex min-h-9 items-center rounded-full border border-danger/40 px-4 py-1.5 text-[13.5px] text-danger hover:bg-danger/10"
          >
            {t("questions.skip")}
          </button>
        </div>
      ) : (
        <div className={cn(footerRow, "empty:hidden text-[12.5px] text-ink-secondary")}>
          {state === "open" && !oneTap && (
            // the key map rides the button as a tooltip instead of a line of
            // its own; the digits on the rows already say the rest
            <button type="button" onClick={submit} disabled={!complete || busy} title={t("questions.keys")} className={primaryButton}>
              {busy ? t("questions.sending") : t("questions.submit")}
              {!busy && <CornerDownLeft size={13} aria-hidden />}
            </button>
          )}
          {state === "expired" && !secret && !trust && (
            <button type="button" onClick={submit} disabled={!complete || busy} title={t("questions.keys")} className={primaryButton}>
              {busy ? t("questions.sending") : t("questions.sendAsMessage")}
            </button>
          )}
          {state === "answered" && (
            <span className="inline-flex items-center gap-1.5">
              <Check size={14} className="text-success" aria-hidden /> {settledLabel(t("questions.answered"))}
            </span>
          )}
          {state === "sent" && (
            <span className="inline-flex items-center gap-1.5">
              <Check size={14} className="text-success" aria-hidden /> {settledLabel(t("questions.sent"))}
            </span>
          )}
          {state === "skipped" && (
            <span className="inline-flex items-center gap-1.5">
              <X size={14} aria-hidden /> {settledLabel(t("questions.skipped"))}
            </span>
          )}
          {state === "closed" && <span>{t("questions.closed")}</span>}
        </div>
      )}
    </section>
  );
  if (folded) {
    const skipped = state === "skipped", timedOut = state === "expired";
    const failed = held || !!retry;
    const status = failed ? t("questions.failed") : skipped ? t("learnAboutMe.skipped") : timedOut ? t("questions.timeout")
      : accepted ? t("questions.accepted") : t("questions.answered");
    const Icon = failed ? TriangleAlert : skipped ? SkipForward : timedOut ? Clock : accepted ? CircleCheck : Check;
    const choices = questions.map(question => {
      const draft = settled?.drafts[questionKey(question)] ?? emptyDraft;
      // Keep explicitly typed words quoted, but let the shared label resolver identify a matching tile.
      const display = draft.other
        ? settledDrafts([question], { ...card, answers: undefined }, state, draft.other)?.drafts[questionKey(question)] ?? draft
        : draft;
      const picked = question.options.filter(option => draft.selected.includes(optionKey(option)));
      return { question, picked, other: display.other, typed: draft.other, match: display.selected[0] };
    });
    const answer = skipped || timedOut ? t("questions.none") : choices.flatMap(({ picked, typed }) =>
      [...picked.map(option => option.label), ...(typed ? ["“" + typed + "”"] : [])]).join(", ") || settled?.words || "";
    const label = t("questions.cardLabel", { name });
    const mine = t("questions.mine");
    const time = settledAt ? formatTime(settledAt) : "";
    const title = [label + ", " + status.toLocaleLowerCase(), answer, time].filter(Boolean).join(". ") + ".";
    return (
      <section ref={section} aria-label={label} data-question-state={state} className="question-record"
        onKeyDown={event => {
          if (expanded && event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            setExpanded(false);
            line.current?.focus({ preventScroll: true });
          }
        }}>
        <div className="question-top">
          <button type="button" ref={line} aria-expanded={expanded} aria-label={title} className="question-line"
            onClick={() => setExpanded(!expanded)}>
            <Icon size={16} aria-hidden className={failed ? "text-warning" : accepted ? "text-success" : undefined} />
            <span className="truncate">{questions[0]?.question}</span>
            {answer && <><i /><strong className="truncate">{answer}</strong></>}
            <span className="question-status">{settledLabel(status)}</span>
            {!retry && (expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />)}
          </button>
          {retry}
        </div>
        <span className="sr-only" role="status">{status}</span>
        <div hidden={!expanded} className="question-details">
          {choices.map(({ question, picked, other, typed, match }) => (
            <div key={questionKey(question)} role={question.multiSelect ? "group" : "radiogroup"} aria-label={question.question}>
              <h3>{question.question}</h3>
              {question.options.map(option => {
                const chosen = picked.includes(option) || optionKey(option) === match;
                return (
                  <div className="question-choice" key={optionKey(option)}>
                    <button type="button" role={question.multiSelect ? "checkbox" : "radio"} aria-checked={chosen}
                      aria-label={chosen ? option.label + ", " + mine.toLocaleLowerCase() : undefined} disabled>
                      <span>{chosen && <Check size={17} />}</span>
                      <span>{option.label}{option.description && <small>{option.description}</small>}</span>
                    </button>
                    {chosen && <b>{mine}</b>}
                  </div>
                );
              })}
              {typed && !other && <p>{t("questions.typed")} “<input readOnly disabled value={typed} />”</p>}
              {question.allowOther && (
                <div className="question-choice">
                  <div role={question.multiSelect ? "checkbox" : "radio"} aria-checked={!!other} aria-disabled="true"
                    aria-label={other ? other + ", " + mine.toLocaleLowerCase() : t("questions.other")}>
                    <span>{other && <Check size={17} />}</span>
                    <span>{t("questions.other")}{other && <> “{other.length > 24 || other.includes("\n") ? <span className="whitespace-pre-wrap">{other}</span> : <input readOnly disabled value={other} />}”</>}
                      <small>{other ? t("questions.typed") : t("questions.empty")}</small>
                    </span>
                  </div>
                  {other && <b>{mine}</b>}
                </div>
              )}
            </div>
          ))}
          {settled?.words && !choices.some(choice => choice.typed) && <p className="whitespace-pre-wrap">{settled.words}</p>}
          {!failed && <p>{t(skipped ? "questions.skipNote" : timedOut ? "questions.timeoutNote" : "questions.final", { name })}</p>}
          {timedOut && <details open={lateOpen}><summary>{t("questions.sendAsMessage")}</summary>{form()}</details>}
        </div>
        {error && <p role="alert" className={expanded ? "px-3 pb-2 text-danger" : "sr-only"}>{error}</p>}
      </section>
    );
  }
  return form();
}

/** The store-connected card, rendered in ChatView and GroupView wherever a
 * request card with questions appears. Answers go by THREAD, so a question
 * raised inside a room is answered the same way as one in a 1:1 chat. */
export function QuestionCard({
  message,
  threadId,
  botId,
  groupId,
  botName,
  answerText,
  lost = false,
  running,
  answerAt,
}: {
  message: Message;
  /** the words of the answer given on this card (lib/card-answer-line.ts) */
  answerText?: string;
  /** no bot read that answer before Murage closed */
  lost?: boolean;
  running?: boolean;
  answerAt?: number;
  threadId: string;
  /** 1:1 chats: the bot whose composer route carries a late answer */
  botId?: string;
  /** rooms: the room whose composer route carries a late answer */
  groupId?: string;
  botName?: string;
}) {
  const { dispatch } = useStore();
  const card = message.card;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<QuestionAnswer[]>();
  const [confirmed, setConfirmed] = useState<QuestionAnswer[]>();
  const [settledAt, setSettledAt] = useState<number>();
  const [receipt, setReceipt] = useState<string>();
  const receiptKey = JSON.stringify([threadId, message.id, answerAt]);
  const read = receipt === receiptKey;
  const [held, setHeld] = useState<string>();
  const state = card && questionCardState(card);
  const previous = useRef(state);
  const attempt = useRef(0);
  useLayoutEffect(() => {
    if (previous.current === state) return;
    previous.current = state;
    attempt.current++;
    setBusy(false);
    setError(null);
    setPending(undefined);
    setSettledAt(Date.now());
  }, [state]);

  // Settled, here or on another device: what was begun here goes. (`state` is the card's own, so an answer that failed to go out stays.)
  const closed = state !== "open" && (state !== "expired" || Boolean(card && (card.folderTrust || cardQuestions(card).some((question) => question.secret))));
  useEffect(() => { if (closed) dropQuestionDraft(message.id); }, [closed, message.id]);

  // A queued line or a successful POST is not a read receipt. Recheck on landing and turn completion.
  const check = state === "answered" && card?.answerAsSend && !lost;
  useEffect(() => {
    if (!check) { setReceipt(undefined); return; }
    if (read || running) return;
    const controller = new AbortController();
    void requestCardNow({ threadId, messageId: message.id }, controller.signal).then(result => {
      if (controller.signal.aborted || result?.answered !== "answer") return;
      if (result.answerState === "read") setReceipt(receiptKey);
      if (result.answerState === "refused") setHeld(receiptKey);
    }).catch(() => { /* Keep Answered until the server can confirm. */ });
    return () => controller.abort();
  }, [threadId, message.id, check, running, receiptKey, read]);

  if (!card || (!card.requestId && !card.requestHandle)) return null;
  const requestId = card.requestHandle ?? `q.${message.id}`;
  function begin() {
    const id = ++attempt.current;
    setBusy(true);
    setError(null);
    return (text: string) => {
      if (id !== attempt.current) return;
      setBusy(false);
      setError(text);
    };
  }
  const submit = (answers: QuestionAnswer[]) => {
    const visible = !card.folderTrust && !cardQuestions(card).some(q => q.secret);
    if (visible) {
      setPending(answers);
      setSettledAt(Date.now());
    }
    dispatch({ type: "answerQuestion", threadId, requestId, behavior: "answer", displayAction: questionDisplayAction(card, message.id, answers), answers,
      // A held send is already claimed. Only its composer chip can retry it.
      onHeld: visible && card.answerAsSend ? () => setHeld(receiptKey) : undefined,
      onAnswered: visible && !card.answerAsSend ? () => setConfirmed(answers) : undefined, onError: begin() });
  };
  const sending = state === "open" && pending;
  const local = sending || (state === "answered" && !card.answers?.length && !answerText && confirmed);
  return (
    <QuestionCardView
      card={local ? { ...card, answered: "answer", answers: local } : card}
      botName={botName}
      busy={busy}
      error={error}
      settledAt={answerAt ?? card.answeredAt ?? settledAt}
      accepted={!!check && read}
      held={!!(sending || check) && held === receiptKey && !read}
      answerText={sending ? undefined : answerText ?? sentCardAnswer(message.id)}
      keep={{ messageId: message.id, chat: groupId ? `group:${groupId}:${threadId}` : `bot:${botId}:${threadId}` }}
      retry={lost ? <LostAnswerLine threadId={threadId} cardId={message.id} name={botName ?? t("questions.yourBot")} />
        : sending && error ? <button type="button" className={secondaryButton} onClick={() => submit(sending)}>{t("sendNotice.sendAgain")}</button> : null}
      onSubmit={submit}
      onSkip={() => dispatch({ type: "answerQuestion", threadId, requestId, behavior: "skip", displayAction: { requestHandle: requestId, action: "skip" }, onError: begin() })}
      onSendAsMessage={(answers, text) => dispatch({ type: "sendQuestionAsMessage", botId, groupId, threadId, requestId, displayAction: questionDisplayAction(card, message.id, answers, true), text, answers, onError: begin() })}
    />
  );
}

/** Under the answered card: the answer did not arrive, and the one press that sends it. */
function LostAnswerLine({ threadId, cardId, name }: { threadId: string; cardId: string; name: string }) {
  const again = useSendAnswerAgain(threadId, cardId);
  return (
    <div data-testid="answer-lost" className="shrink-0">
      <p role="status" className="sr-only"><strong className="font-semibold text-ink">{t("answerCard.lost")}.</strong> {t("answerCard.lostText", { name })}</p>
      <Button action={again}>{t("sendNotice.sendAgain")}</Button>
      <ActionLine action={again} />
    </div>
  );
}
