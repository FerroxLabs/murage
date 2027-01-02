// One question card for every engine (0.1.52 ASK2, K0 amendment).
//
// An engine's "ask the owner" request — Claude's AskUserQuestion, the
// muragebox `ask_user` tool, and the plain question every other driver
// already raises — becomes a list of QuestionSpec on `request.opened`. The
// owner's reply comes back as QuestionAnswer[], which each adapter turns into
// its own wire shape (see server/question-normalize.ts).
//
// Shared between the server and the renderer, so it stays pure: no Node and
// no DOM.

import { inertMentions } from "./mention-boundary.ts";

export const QUESTION_NOT_USED = "Your answer was not used. Check the question and answer on its card.";

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionSpec {
  /** Stable within one request: "q1", "q2", … (or the engine's own id). */
  id: string;
  question: string;
  /** A short chip above the question ("Format", "Scope"). */
  header?: string;
  options: QuestionOption[];
  multiSelect: boolean;
  /** Free text is accepted as the answer, either alone or next to a pick. */
  allowOther: boolean;
  /** The answer is never written to the transcript or the decision log. */
  secret?: boolean;
}

export interface QuestionAnswer {
  id: string;
  /** Option labels, exactly as offered. */
  selected: string[];
  /** The owner's own words, when `allowOther`. */
  other?: string;
}

export const QUESTION_LIMITS = {
  questions: 4,
  options: 10,
  otherChars: 2_000,
  questionChars: 2_000,
  labelChars: 200,
  descriptionChars: 1_000,
  headerChars: 40,
} as const;

/** The counted marker a list folds into past its card contract (MAIN-RULING 2026-11-22T21:44:35Z redact-parse-error (b)):
 * platform words, no page or engine text. */
export const foldedMarker = (count: number): string => `«${count} more not shown»`;
const withFold = (shown: unknown, count: number): string => typeof shown === "string" && shown ? `${shown}\n${foldedMarker(count)}` : foldedMarker(count);

/** The counted fold for a question CARD (the same contract the audience collector shows: MAIN-RULING 2026-11-22T21:44:35Z (b),
 * ASTRA 635304ab43). A count never throws and never refuses the card: the card keeps its first QUESTION_LIMITS.questions
 * questions and each question its first QUESTION_LIMITS.options options, so the stored card is the one the answer route can
 * resolve; everything past the contract folds into ONE counted marker line at the end of a shown question's text (never a list
 * entry, so the marker has no handle and cannot be picked as an answer). Within the contract the input is returned unchanged. */
export function foldCardQuestions<Q extends { question?: unknown; options?: unknown }>(questions: readonly Q[]): Q[] {
  if (!Array.isArray(questions)) return questions as unknown as Q[];
  const over = questions.length - QUESTION_LIMITS.questions;
  if (over <= 0 && questions.every(q => !Array.isArray(q?.options) || q.options.length <= QUESTION_LIMITS.options)) return questions as Q[];
  const shown = questions.slice(0, QUESTION_LIMITS.questions).map(q => {
    const options = Array.isArray(q?.options) ? q.options : [];
    return options.length > QUESTION_LIMITS.options
      ? { ...q, options: options.slice(0, QUESTION_LIMITS.options), question: withFold(q.question, options.length - QUESTION_LIMITS.options) }
      : q;
  });
  if (over > 0) { const last = shown[shown.length - 1]!; shown[shown.length - 1] = { ...last, question: withFold(last.question, over) }; }
  return shown;
}
/** How many one-tap choices a card shows (the collector's `choices` contract). */
export const CARD_CHOICES_MAX = 10;
/** The counted fold for a card's one-tap choices: the first CARD_CHOICES_MAX stay, the rest fold into one counted marker line at
 * the end of the summary. Within the contract both come back unchanged. */
export function foldCardChoices<S extends string | undefined>(choices: readonly string[] | undefined, summary: S): { choices: string[] | undefined; summary: S | string } {
  if (!Array.isArray(choices) || choices.length <= CARD_CHOICES_MAX) return { choices: choices as string[] | undefined, summary };
  return { choices: choices.slice(0, CARD_CHOICES_MAX), summary: withFold(summary, choices.length - CARD_CHOICES_MAX) };
}

/** How long an engine waits for the owner before it is told, honestly, that
 * nobody answered. Matches Fuigo's own default. */
export const QUESTION_TIMEOUT_MS = 30 * 60_000;

/** The card fields a question needs; mirrors OptionCardData on both ends. */
export interface QuestionCardShape {
  subtitle: string;
  options: string[];
  requestId?: string;
  tool?: string;
  cardClass?: { reason: string };
  questions?: QuestionSpec[];
  routineRequest?: unknown;
  skillRequest?: unknown;
  libraryAdd?: unknown;
  intake?: unknown;
}

/** A live provider question: a request card that is not a permission and not
 * one of the harness's own durable proposals. */
export function isQuestionCard(card: QuestionCardShape | undefined | null): boolean {
  if (!card?.requestId) return false;
  if (card.cardClass?.reason === "question" || card.questions?.length) return true;
  return !card.tool && !card.routineRequest && !card.skillRequest && !card.libraryAdd && !card.intake;
}

/** Whether typed words cannot say what they answer: an engine's question is
 * open and so is another card of any kind. The message box and the server both
 * ask this, and then the owner answers on the card. */
export function severalOpen(cards: readonly (object | null | undefined)[]): boolean {
  const open = (cards as readonly (QuestionCardShape & { kind?: unknown; intake?: unknown; answered?: unknown; dismissed?: unknown; expired?: unknown } | undefined)[])
    .filter((card) => card?.requestId && !card.intake && !card.answered && !card.dismissed && !card.expired);
  return open.length > 1 && open.some((card) => !card!.kind && isQuestionCard(card));
}

/** One question built from the older single-question shape (summary plus
 * one-tap choices). Used for engines that do not send `questions` yet and
 * for cards persisted before 0.1.52. */
export function questionFromChoices(question: string, choices: readonly string[] | undefined): QuestionSpec {
  const seen = new Set<string>();
  const options: QuestionOption[] = [];
  for (const raw of choices ?? []) {
    const label = typeof raw === "string" ? raw.trim().slice(0, QUESTION_LIMITS.labelChars) : "";
    if (!label || seen.has(label)) continue;
    seen.add(label);
    options.push({ label });
    if (options.length >= QUESTION_LIMITS.options) break;
  }
  return {
    id: "q1",
    question: question.slice(0, QUESTION_LIMITS.questionChars) || "Your bot has a question",
    options,
    multiSelect: false,
    allowOther: true,
  };
}

/** The questions a card asks, synthesizing one for a legacy card. */
export function questionsForCard(card: QuestionCardShape | undefined | null): QuestionSpec[] {
  if (!card || !isQuestionCard(card)) return [];
  if (card.questions?.length) return card.questions;
  return [questionFromChoices(card.subtitle, card.options)];
}

/** Whether one question has enough of an answer to submit. */
export function answerComplete(question: QuestionSpec, answer: QuestionAnswer | undefined): boolean {
  if (!answer) return false;
  const other = answer.other?.trim() ?? "";
  const picks = answer.selected.length + (other ? 1 : 0);
  if (picks === 0) return false;
  return question.multiSelect ? true : picks === 1;
}

/** The answer to one question as words: "Summary", "Intro, Outro",
 * "Intro, and also: my own note". */
export function answerWords(answer: QuestionAnswer | undefined): string {
  if (!answer) return "";
  const other = answer.other?.trim() ?? "";
  const labels = answer.selected.join(", ");
  if (labels && other) return `${labels}; ${other}`;
  return labels || other;
}

export function maskQuestionAnswer(answer: QuestionAnswer, mask: (text: string) => string): QuestionAnswer {
  const fields = { ...answer, selected: answer.selected.map(label => mask(label)), ...(answer.other === undefined ? {} : { other: mask(answer.other) }) };
  // Only a phrase spanning fields can still match. A mention in a different choice must keep its exact label.
  const words = answerWords(fields);
  if (!fields.selected.length || mask(words) === words) return fields;
  // Collapse only the smallest adjacent group containing a match, keeping all other checkmarks.
  const { selected } = fields;
  for (let end = 2; end <= selected.length + (fields.other ? 1 : 0); end++) {
    const includesOther = end > selected.length;
    for (let start = end - 2; start >= 0; start--) {
      const group = answerWords({ id: answer.id, selected: selected.slice(start, end), other: includesOther ? fields.other : undefined });
      const masked = mask(group);
      if (masked === group) continue;
      if (includesOther) return { id: answer.id, selected: selected.slice(0, start), other: masked };
      if (start === 0 && end === selected.length && fields.other) return { id: answer.id, selected: [], other: mask(words) };
      selected.splice(start, end - start, masked);
      end = start + 1;
      break;
    }
  }
  return fields;
}

/** The lead line of the JSON layout 1.0.25 and before wrote when a question or an answer held a line break. Nothing writes it any
 * more; Forget still reads lines stored in it (server/message-db.ts). */
export const ANSWERS_JSON_PREFIX = "Answers (JSON):\n";
/** The [question, answer] pairs of a line stored in that layout, or undefined when `text` is not one (no prefix, bad JSON, any part not
 *  a string). */
export function answersJsonPairs(text: string): string[][] | undefined {
  if (!text.startsWith(ANSWERS_JSON_PREFIX)) return undefined;
  let pairs: unknown;
  try { pairs = JSON.parse(text.slice(ANSWERS_JSON_PREFIX.length)); } catch { return undefined; }
  return Array.isArray(pairs) && pairs.every(pair => Array.isArray(pair) && pair.every(value => typeof value === "string")) ? pairs as string[][] : undefined;
}

/** Every line break a text can hold, \r\n counted once. */
const LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/g;
/** Every further line of `text` behind a line break and two spaces, so it never starts a line of its own. */
const indented = (text: string): string => text.replace(LINE_BREAK, "\n  ");
/** Words that would start the owner's line as an engine command ("/") or a mention ("@"). */
const LEADS_AS_COMMAND_OR_MENTION = /^[/@]/;

/** The owner's line of an answer to a question card (MC63 H103, arb-answerparts5/LAYOUT.md), the ONE layout of a card press, a typed
 * answer and a late answer. A card of ONE question: the plain answer ("Red"), unless it would start with "/" or "@". Otherwise, per
 * answered question `"question": answer`, each further line of a question or an answer indented by two spaces: every part starts at
 * the start of a line with a quotation mark, so an answer never reads as another question and the line never starts with "/" or "@"
 * (never a command); a line break stays a real one, so Forget finds each word in it. In that line an "@" that `peers` (the bots that
 * can be mentioned) would read as a mention is written full-width (shared/mention-boundary.ts inertMentions); any other "@" stays. */
export function answersAsMessage(questions: readonly QuestionSpec[], answers: readonly QuestionAnswer[],
  peers: readonly { name: string; hidden?: boolean }[] = [], maskForgotten?: (text: string) => string): string {
  const byId = new Map(answers.map((answer) => [answer.id, answer]));
  const mask = (text: string) => maskForgotten?.(text) ?? text;
  if (questions.length === 1) {
    const words = answerWords(byId.get(questions[0]!.id));
    const plain = mask(words);
    if (!LEADS_AS_COMMAND_OR_MENTION.test(plain)) return plain === words ? plain : inertMentions(plain, peers);
  }
  const lines: string[] = [];
  for (const question of questions) {
    const words = mask(answerWords(byId.get(question.id)));
    if (words) lines.push(`"${indented(mask(question.question))}": ${indented(words)}`);
  }
  return inertMentions(mask(lines.join("\n")), peers);
}

/** Whether choosing an option sends the answer at once, with no Submit press:
 * exactly one question, one pick only, and at least one option to tap. A
 * secret question (the answer is typed, not tapped) and a folder-trust card
 * (a grant that keeps its explicit press) never qualify, and neither does an
 * expired card, whose answer goes out as a message. */
export function answersInOneTap(
  questions: readonly QuestionSpec[],
  context: { state: string; folderTrust?: boolean } = { state: "open" },
): boolean {
  if (context.state !== "open" || context.folderTrust) return false;
  if (questions.length !== 1) return false;
  const question = questions[0]!;
  // the trust question id is checked too, so a card that lost its flag still keeps the press
  if (question.multiSelect || question.secret || question.id === "folderTrust") return false;
  return question.options.length > 0;
}
