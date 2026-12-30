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
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, Clock, CornerDownLeft, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { imeComposing } from "@/lib/composer-enter";
import { sentCardAnswer } from "@/lib/card-answer-line";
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
  return answersAsMessage(questions, picked) === answerText ? { drafts } : { drafts, words: answerText };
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
  error?: string | null;
  /** when the answer was confirmed, for the "Answered · 6:33 PM" footer;
   * the persisted card carries no clock, so a reloaded card shows none */
  settledAt?: number | null;
  /** an answered card: the whole answer in words (its line in the chat), which also has what was typed */
  answerText?: string;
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

export function QuestionCardView({
  card,
  botName,
  busy = false,
  error,
  settledAt,
  answerText,
  onSubmit,
  onSkip,
  onSendAsMessage,
}: QuestionCardViewProps) {
  const questions = cardQuestions(card);
  const state = questionCardState(card);
  const [draft, setDrafts] = useState<Drafts>(() => initialDrafts(questions, card.answers));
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

  return (
    <section
      aria-label={t("questions.cardLabel", { name })}
      data-question-state={state}
      className={cn(
        "w-full max-w-[840px] rounded-2xl border bg-card p-4",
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
                    onChoose={() => setDrafts((current) => {
                      const own = current[questionKey(question)] ?? emptyDraft;
                      return { ...current, [questionKey(question)]: { ...own, selected: question.multiSelect ? own.selected : [], otherSelected: true } };
                    })}
                    onText={(text) => setDrafts((current) => setOther(current, question, text))}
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
}: {
  message: Message;
  /** the words of the answer given on this card (lib/card-answer-line.ts) */
  answerText?: string;
  /** no bot read that answer before Murage closed */
  lost?: boolean;
  threadId: string;
  /** 1:1 chats: the bot whose composer route carries a late answer */
  botId?: string;
  /** rooms: the room whose composer route carries a late answer */
  groupId?: string;
  botName?: string;
}) {
  const { dispatch } = useStore();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // the clock on the "Answered" footer: the moment this session's own
  // answer was confirmed. The persisted card carries no such time, so a
  // reloaded card shows the label alone rather than a made-up hour.
  const [settledAt, setSettledAt] = useState<number | null>(null);
  const waiting = useRef(false);
  waiting.current = busy;
  const card = message.card;
  const settledKey = `${card?.answered ?? ""}:${card?.expired ? 1 : 0}:${card?.sentAsMessage ? 1 : 0}`;
  // the server's message.patch is the confirmation; a changed card ends the wait
  useEffect(() => {
    if (waiting.current) setSettledAt(Date.now());
    setBusy(false);
  }, [settledKey]);
  if (!card || (!card.requestId && !card.requestHandle)) return null;
  const requestId = card.requestHandle ?? `q.${message.id}`;
  const failed = (text: string) => {
    setBusy(false);
    setError(text);
  };
  const view = (
    <QuestionCardView
      card={card}
      botName={botName}
      busy={busy}
      error={error}
      settledAt={settledAt}
      answerText={answerText ?? sentCardAnswer(message.id)}
      onSubmit={(answers) => {
        setBusy(true);
        setError(null);
        dispatch({ type: "answerQuestion", threadId, requestId, behavior: "answer", displayAction: questionDisplayAction(card, message.id, answers), answers, onError: failed });
      }}
      onSkip={() => {
        setBusy(true);
        setError(null);
        dispatch({ type: "answerQuestion", threadId, requestId, behavior: "skip", displayAction: { requestHandle: requestId, action: "skip" }, onError: failed });
      }}
      onSendAsMessage={(answers, text) => {
        setBusy(true);
        setError(null);
        dispatch({ type: "sendQuestionAsMessage", botId, groupId, threadId, requestId, displayAction: questionDisplayAction(card, message.id, answers, true), text, answers, onError: failed });
      }}
    />
  );
  return lost ? <div className="flex w-full max-w-[840px] flex-col gap-2">{view}<LostAnswerLine threadId={threadId} cardId={message.id} name={botName ?? t("questions.yourBot")} /></div> : view;
}

/** Under the answered card: the answer did not arrive, and the one press that sends it. */
function LostAnswerLine({ threadId, cardId, name }: { threadId: string; cardId: string; name: string }) {
  const again = useSendAnswerAgain(threadId, cardId);
  return (
    <div data-testid="answer-lost" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border border-warning/40 bg-card px-4 py-3 text-[13px]">
      <p role="status" className="min-w-0 flex-1 text-ink-secondary"><strong className="font-semibold text-ink">{t("answerCard.lost")}.</strong> {t("answerCard.lostText", { name })}</p>
      <Button action={again}>{t("sendNotice.sendAgain")}</Button>
      <ActionLine action={again} />
    </div>
  );
}
