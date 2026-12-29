import { parseExactCommandKey } from "../../shared/exact-command";
import { PHONE_COPY } from "../../shared/phone-copy";
import { approvalOutcome } from "../../shared/approval-outcome";
import type { AnswerState } from "../../shared/card-answer";
// What a waiting request says, and how it is answered, from inside the Inbox.
//
// The Inbox projection (server/inbox.ts) deliberately carries no card text:
// it is metadata, and a card's title, subtitle and tool command must never
// leak into it. So an Inbox row used to be headed "Question needs an answer"
// above the person's OWN message, with no way to reply except walking to the
// conversation.
//
// The words come from the transcript instead, through the ordinary
// `GET /api/threads/:id/messages?around=…` route every other reader uses, and
// the answer goes back out through `POST /api/threads/:id/respond` — the same
// route the card in the conversation posts to. No second answering path, and
// no second copy of the question.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Loader2, TriangleAlert } from "lucide-react";

import { api } from "@/state/store";
import { permissionAnswerBody } from "@/state/permission-answer";
import { refreshInboxCounts } from "@/lib/inbox-changed";
import { decideWithFreshAuth } from "@/lib/fresh-auth";
import { allowNeedsComputer, approvalSurface, useComputerOnlyRefusal } from "@/lib/approval-surface";
import { inNativeShell } from "@/lib/native-shell";
import { useDecisionFeedback, type DecisionHooks } from "@/lib/approval-feedback";
import { ApprovalBusyLabel, ApprovalConfirmLine, approvalButton } from "./ApprovalFeedback";
import { useDesktopSurface } from "@/lib/use-surface";
import { ComputerOnlyNotice } from "./ComputerOnlyNotice";
import type { Message, OptionCardData } from "@/state/store";
import { approvalTitle } from "@/lib/pending-approval";
import { t } from "@/lib/i18n";
import { answersInOneTap, isQuestionCard, questionsForCard, type QuestionAnswer } from "../../shared/questions";
import { QuestionCardView, questionDisplayAction, questionDisplayActionByLabel } from "./QuestionCard";
import { Button } from "./ui/Button";

/** A request that is still open: nothing answered it, dismissed it, and the
 * bot has not stopped waiting. */
export function requestOpen(card: OptionCardData | undefined | null): boolean {
  return Boolean(card?.requestId) && !card!.answered && !card!.dismissed && !card!.expired;
}

/** q1026-carried-b H58: a bot's request to change its own settings. It has options and no tool, so the question test
 *  matches it, but it is answered only on its own writer card (fields, Allow / Don't allow with its state revision). */
export function isOwnWriteCard(card: OptionCardData | undefined | null): boolean {
  return card?.kind === "own-write" && Boolean(card.writer);
}

/** How this request can be settled from the Inbox.
 *
 * A routine or skill proposal is a document to read before deciding, and a
 * folder-trust card is a decision about a folder — those keep their review
 * surface in the conversation and are only opened, never answered here. */
export function inlineAnswerKind(card: OptionCardData | undefined | null): "question" | "approval" | null {
  if (!requestOpen(card) || card?.held === PHONE_COPY.notOnScreen) return null;
  if (isOwnWriteCard(card)) return null;
  if (card!.routineRequest || card!.skillRequest || card!.intake || card!.folderTrust) return null;
  if (isQuestionCard(card)) return "question";
  return card!.tool ? "approval" : null;
}

/** The bot's own words, for a card that asks something in them: a question
 * card's first question.
 *
 * Nothing else. A permission card's own title is one of a handful of fixed
 * Murage strings ("Approval needed"), which says no more than the Inbox
 * already does, and its subtitle is the command — that belongs in the
 * conversation, not in a list. Those rows keep the projection's heading. */
export function requestHeadline(card: OptionCardData | undefined | null): string {
  if (card?.held === PHONE_COPY.notOnScreen) return card.held;
  if (!card || isOwnWriteCard(card) || !isQuestionCard(card)) return "";
  return questionsForCard(card)[0]?.question.trim() ?? "";
}

// SHAPE ONLY. NO COLOUR.
//
// THE DEFECT THIS SPLIT FIXES. This constant used to carry
// `border-hairline/50 bg-control text-ink` too, and each variant appended its
// own colour on top: `${button} bg-accent text-accent-ink`. Tailwind
// utilities of the same kind have the SAME specificity, so the winner is
// decided by the order the rules appear in the stylesheet, not by the order
// they appear in the class attribute. `bg-control` won, and the primary
// action — the one that says Allow once — rendered as a dim grey slab that
// reads as disabled. It was never disabled. It just looked dead, which is
// worse than ugly: it teaches somebody that the button does not work, on the
// one control in this panel that has to be pressed.
//
// Deny escaped only by luck: `text-danger` happened to win its own coin toss
// against `text-ink`.
//
// So the base holds layout, shape and focus, and every variant brings its own
// background, text and border. Nothing overlaps, so nothing can be decided by
// stylesheet order.
const button =
  `inline-flex min-h-10 items-center justify-center rounded-lg border px-3 py-2 text-[13px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus`;

/** The answer this panel exists to collect. Solid, and the only filled
 *  control here, so the eye lands on it before it reads anything. */
const buttonPrimary = `${button} border-accent bg-accent text-accent-ink hover:brightness-110`;

/** Refusing is a real answer and gets a real control, in the colour of what
 *  it does, but it is outlined rather than filled: two solid buttons side by
 *  side make the person choose between two shouts. */
const buttonDanger = `${button} border-danger/50 bg-transparent text-danger hover:bg-danger/10`;

/** The third answer a stop-line card offers (deleting outside its folder,
 *  paying, messaging someone new): allow the same kind of action in the same
 *  place for the rest of the task. Outlined and neutral, with its own full
 *  set of colours rather than a colour appended to `button`, which is the
 *  mistake above. */
const buttonQuiet = `${button} border-hairline/60 bg-transparent text-ink hover:bg-control`;

/** What the open card's Allow once and Deny post, beside the requestId. The
 *  Needs you row's one-click Approve and Don't allow post these same bodies. */
/** The live card of a waiting request, read from the transcript (the Inbox projection carries no card text), or
 *  null when it is gone or has no request. The Inbox door and Today read cards through this one helper. */
export async function readRequestCard(link: { threadId: string; messageId: string }, signal?: AbortSignal): Promise<OptionCardData | null> {
  try { return await requestCardNow(link, signal); } catch { return null; }
}
/** The same read, for who has to know "not there" (null) from "no answer" (it throws). */
export async function requestCardNow(link: { threadId: string; messageId: string }, signal?: AbortSignal): Promise<(OptionCardData & { answerState?: AnswerState }) | null> {
  try {
    const thread = await api(`/api/threads/${link.threadId}/messages?around=${link.messageId}&limit=1`, { signal }) as { answerState?: AnswerState; messages?: { id: string; card?: OptionCardData }[] };
    const card = thread.messages?.find(message => message.id === link.messageId)?.card;
    return card?.requestId ? { ...card, answerState: thread.answerState } : null;
  } catch (error) { if ((error as { status?: number } | null)?.status === 404) return null; throw error; }
}

export const ALLOW_ONCE_BODY: Readonly<Record<string, unknown>> = Object.freeze({ behavior: "allow" });
export const DENY_BODY: Readonly<Record<string, unknown>> = Object.freeze({ behavior: "deny", message: "Denied by the user." });

/** About this many characters of WHAT is asked fit one Needs you row. */
const SUMMARY_CHARS = 120;
function oneLine(text: string | undefined): string {
  return (text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.replace(/\s+/g, " ") ?? "";
}
function cutLine(text: string): string {
  return text.length <= SUMMARY_CHARS ? text : `${text.slice(0, SUMMARY_CHARS - 1).trimEnd()}…`;
}

/** NEEDSYOU-INLINE-APPROVE: the one line a Needs you row shows for a waiting
 *  request, so nobody approves a blind "Approval requested". A permission
 *  card: the open card's own title (the action) plus its target (the card's
 *  one-line summary, else the command's first line). A question: the bot's
 *  own question. Cut to about 120 characters. */
export function requestSummary(card: OptionCardData | undefined | null): string {
  return summaryOf(card).text;
}

/** The row's line, whether it shows ALL of what is decided (the whole question, or the whole command on one line,
 *  not cut), and the whole text when it does not. A row whose line is not complete shows `whole` beside its answer
 *  buttons (Astra full review High: "Apply this change?\nThis deletes all archived records." read "Apply this
 *  change?" beside Yes / No), so nobody answers words they could not see, and ordinary long commands still get
 *  Approve (Sean: "still needs an Approve button on that card"). */
export function summaryOf(card: OptionCardData | undefined | null): { text: string; complete: boolean; whole: string } {
  if (!card) return { text: "", complete: false, whole: "" };
  const lines = (text: string | undefined) => (text ?? "").split(/\r?\n/).filter((line) => line.trim()).length;
  if (isQuestionCard(card)) {
    const headline = requestHeadline(card);
    const line = oneLine(headline);
    return { text: cutLine(line), complete: lines(headline) <= 1 && line.length <= SUMMARY_CHARS, whole: headline };
  }
  if (!card.tool) return { text: "", complete: false, whole: "" };
  const title = approvalTitle({ message: { card } as unknown as Message, requestId: card.requestId ?? "", tool: card.tool, detail: card.subtitle ?? "", held: card.held });
  // The command itself is the target (a card summary may name only the tool); the summary only when there is none.
  const command = oneLine(card.subtitle);
  const summary = oneLine(card.summary);
  const target = command || (summary && summary !== oneLine(card.title) ? summary : "");
  const full = target && !title.includes(target) ? `${title}: ${target}` : title;
  return { text: cutLine(full), complete: lines(card.subtitle) <= 1 && full.length <= SUMMARY_CHARS, whole: (card.subtitle ?? "").trim() || target };
}

/** How a collapsed Needs you row may answer with one click, or null for Open only. */
export type QuickAnswer = { kind: "approval" } | { kind: "choice"; questionId: string; options: [string, string] };

/** Tools whose card is a decision of its own kind (a remembered consent, a choice
 *  of engine, a page-derived browser action): Open only. */
export const OPEN_ONLY_TOOLS = new Set(["local_computer_consent", "murage_limit_offer", "browser_extension_action", "venue_post"]);

/** Only a card the open view settles with one plain press: a permission whose
 *  open view shows Allow once beside Deny and nothing to read first, or one
 *  question with exactly two plain options that a single tap answers. A scope
 *  to pick (Allow for this task), typed input, several options, a proposal, an
 *  email, a publish, a card the phone must review first or the computer must
 *  answer: Open only. */
export function quickAnswerOf(card: OptionCardData | undefined | null, gates: { computerOnly: boolean; reviewFirst: boolean }): QuickAnswer | null {
  const kind = inlineAnswerKind(card);
  if (!kind) return null;
  const c = card!;
  // the server cut the tool input short for display: nobody can see all of it on a row, Open only (as Approve all)
  if (c.toolInputTruncated === true) return null;
  if (c.kind || c.publish || c.mcpEnable || c.browserSetup || c.limitOffer || c.emailSend || c.emailTrustOffer) return null;
  if (kind === "approval") {
    if (gates.computerOnly || gates.reviewFirst || c.taskAllowKey || OPEN_ONLY_TOOLS.has(c.tool ?? "")) return null;
    return { kind: "approval" };
  }
  const questions = questionsForCard(c);
  if (!answersInOneTap(questions, { state: "open", folderTrust: Boolean(c.folderTrust) })) return null;
  const question = questions[0]!;
  const labels = question.options.map((option) => option.label.trim());
  if (labels.length !== 2 || labels.some((label) => !label) || question.options.some((option) => option.description?.trim())) return null;
  return { kind: "choice", questionId: question.id, options: [question.options[0]!.label, question.options[1]!.label] };
}

/** Each one-click button: its label, the decision it is held as, and the body it
 *  posts. Approve and Don't allow are the open card's Allow once and Deny; a
 *  two-option question sends what a one-tap pick in the open card sends. */
export function quickAnswerChoices(quick: QuickAnswer): Array<{ key: string; label: string; choice: "allow" | "deny" | "answer"; body: Record<string, unknown> }> {
  if (quick.kind === "approval") {
    return [
      { key: "allow", label: t("projects.inbox.approve"), choice: "allow", body: ALLOW_ONCE_BODY },
      { key: "deny", label: t("projects.inbox.deny"), choice: "deny", body: DENY_BODY },
    ];
  }
  return quick.options.map((label, at) => ({ key: `option-${at}`, label, choice: "answer" as const, body: { behavior: "answer", answers: [{ id: quick.questionId, selected: [label] }] } }));
}

/** GitHub #46: clear space between the answers of one request, so a press that lands a little off hits nothing. */
const ANSWERS_APART = "gap-4";

/** Posting an answer to a waiting request, for the open card and the Needs you
 *  row alike: ONE route (`POST /api/threads/:id/respond`), fresh authentication
 *  where the card needs it, held buttons while it is in flight. */
/** q1022-cards (#19): tells the door once this card's answer is sent. It stays out (accepted, or failed: Approve all
 *  then leaves it for the owner's own press), and nothing is said on mount or unmount, so a row that comes back never
 *  clears an answer another copy of it sent. A second Allow while the first is in flight joins it (fresh-auth). */
function useAnsweringReport(busy: boolean, onAnswering?: (out: boolean) => void) {
  useEffect(() => { if (busy) onAnswering?.(true); }, [busy, onAnswering]);
}

export function useRequestAnswer(threadId: string, card: OptionCardData, botName: string | undefined, onSettled: (outcome?: string, answer?: Record<string, unknown>) => void, onFailed?: (error: unknown) => void) {
  const kind = inlineAnswerKind(card);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  // Allow once, Allow for this task and Deny: the tapped one works, the rest are held until it settles.
  const feedback = useDecisionFeedback();
  const desktop = useDesktopSurface();
  const refused = useComputerOnlyRefusal(threadId, card.requestId ?? "");
  const computerOnly = kind === "approval" && allowNeedsComputer(approvalSurface(desktop, inNativeShell()), card, refused);
  // A phone's Allow on a card not rated low may meet fresh authentication, which signs the card's details.
  const reviewFirst = kind === "approval" && desktop !== true && card.lowRisk !== true;

  // Allow and Deny post the chat card's own body (permission-answer.ts, q1022-approvefix): one answer path, never the
  // display handle sent as a raw request id. A question's one-tap pick posts the chat card's display action for the same
  // pick (questionDisplayActionByLabel); the open card's answer or skip already names its handle.
  const wireBody = (body: Record<string, unknown>): Record<string, unknown> => body.requestHandle ? body
    : body.behavior === "allow" || body.behavior === "deny"
      ? permissionAnswerBody(card, card.requestId ?? "", body.behavior, { message: typeof body.message === "string" ? body.message : undefined, allowForTask: body.allowForTask === true })
      : body.behavior === "answer" && card.requestHandle && Array.isArray(body.answers)
        ? questionDisplayActionByLabel(card, card.requestHandle.slice(2), body.answers as QuestionAnswer[])
        : { requestId: card.requestId, ...body };
  const respond = async (body: Record<string, unknown>, hooks?: DecisionHooks) => {
    setBusy(true);
    setError(null);
    // An Allow may be met by a fresh-auth challenge on the phone (SEC-006):
    // the helper asks for Face ID and re-posts once. A cancel leaves the card
    // waiting with no error.
    let failed = false;
    let failure = "";
    let cause: unknown;
    let answer: Record<string, unknown> | undefined;
    await decideWithFreshAuth(
      (extra) => api(`/api/threads/${threadId}/respond`, { method: "POST", body: JSON.stringify({ ...wireBody(body), ...extra }) }),
      {
        threadId,
        requestId: card.requestId ?? "",
        decision: body.behavior === "allow" ? (body.allowForTask ? "allow-task" : "allow") : undefined,
        card,
        botName,
        onDevicePrompt: hooks?.devicePrompt,
      },
      { onSuccess: body => { answer = body as Record<string, unknown>; }, onError: (message, code) => {
        failed = true;
        if (code === "delivery_failed_terminal" && (!hooks || hooks.live())) setClosed(true);
        failure = code === "cancelled" ? "" : message || "This answer could not be sent. Open the request instead.";
        if (!code) failure += " " + t("ux.l2b.list.unconfirmed");
      }, showError: (error) => { cause = error; } },
    );
    if (!failed) {
      const outcome = kind === "approval" ? approvalOutcome(answer?.outcome) : "answered";
      if (outcome === "waiting") {
        if (hooks && !hooks.live()) return;
        hooks?.settle();
        setBusy(false);
        setError(t("approveAll.review.result.waiting"));
        refreshInboxCounts();
        return;
      }
      hooks?.succeed();
      onSettled(outcome === "answered" ? undefined : t(`ux.l1.outcome.${outcome}`), answer);
      return;
    }
    // A Deny that pre-empted this Allow owns the card now: this late failure says nothing to show.
    if (hooks && !hooks.live()) return;
    setBusy(false);
    hooks?.settle();
    if (failure) { setError(failure); onFailed?.(cause); }
  };
  /** One tap on an approval button: buzz, show it working, hold the others. */
  const decide = (choice: "allow" | "allow-task" | "deny", body: Record<string, unknown>) =>
    feedback.run(choice, (hooks) => respond(body, hooks), choice === "deny" ? { preempt: true } : undefined);
  // A Deny is never held by an Allow in flight; it goes out at once and takes over the card.
  const btn = (choice: string, classes: string) => approvalButton(feedback, choice, classes, choice === "deny");
  return { kind, closed, busy, error, setError, feedback, computerOnly, reviewFirst, respond, decide, btn };
}

/** Display only facts the live card supplies. A command or a scope is not a file list. */
export function requestRisk(card: OptionCardData, reason?: string) {
  return card.cardClass?.stop?.kind ?? (card.publish ? "publish" : card.emailSend ? "message" : reason);
}

function RequestFacts({ card, risk }: { card: OptionCardData; risk?: string }) {
  const folder = card.exactAllowKey && parseExactCommandKey(card.exactAllowKey)?.cwd;
  const rows = card.grantRequest?.rows ?? [];
  const draft = card.emailSend?.draft;
  const files = card.publish?.files?.map(file => file.path);
  const addresses = [...(draft?.to ?? []), ...(draft?.cc ?? []), ...rows.flatMap(row => row.destinations ?? [])];
  return <>
    {rows.map((row, i) => <p key={i}>{[row.app, row.account, row.action, ...(row.findings ?? []).map(hit => hit.what)].filter(Boolean).join(" · ")}</p>)}
    {folder && <p>{folder}</p>}
    {card.publish?.url && <p>{card.publish.url}</p>}
    {draft?.subject && <p>{draft.subject}</p>}
    {draft?.text && <p className="whitespace-pre-wrap">{draft.text}</p>}
    {addresses.length > 0 ? <p>{addresses.join(", ")}</p> : (risk === "message" || risk === "pay" || risk === "publish" && !card.publish?.url) && <p>{t("ux.l2b.list.address")}</p>}
    {files?.length ? <p>{files.join(", ")}</p> : (risk === "delete" || risk === "publish") && <p>{t("ux.l2b.list.files")}</p>}
    {risk && !folder && !card.publish?.url && !rows.length && <p>{t("ux.l2b.list.location")}</p>}
  </>;
}

/** Answer a waiting request without leaving the Inbox. `onSettled` lets the
 * list refresh from the server rather than guess the new state. */
interface RequestAnswerProps {
  threadId: string;
  card: OptionCardData;
  botName?: string;
  onSettled: (outcome?: string) => void;
  /** Opened from "Show details": show the exact tool and command on every card. */
  details?: boolean;
  risk?: string;
  primary?: boolean;
  /** q1022-cards (#19): while this card's answer is out (useAnsweringReport) */
  onAnswering?: (out: boolean) => void;
}

export function InboxRequestAnswer({ children, ...props }: RequestAnswerProps & { children?: (panel: ReactNode) => ReactNode }) {
  const panel = useAnswerPanel(props);
  return children ? children(panel) : panel;
}

function useAnswerPanel({ threadId, card, botName, onSettled, details = false, risk, primary = true, onAnswering }: RequestAnswerProps) {
  const { kind, closed, busy, error, setError, feedback, computerOnly, reviewFirst, respond, decide, btn } = useRequestAnswer(threadId, card, botName, onSettled);
  useAnsweringReport(busy, onAnswering);
  risk = requestRisk(card, risk);
  if (closed) return <p role="status">{error}</p>;
  if (!kind) return null;

  if (kind === "question") {
    return (
      <div className="mt-3">
        <QuestionCardView
          card={card}
          botName={botName}
          busy={busy}
          error={error}
          onSubmit={(answers: QuestionAnswer[]) => void respond(card.requestHandle
            ? questionDisplayAction(card, card.requestHandle.slice(2), answers)
            : { behavior: "answer", answers })}
          onSkip={() => void respond(card.requestHandle
            ? { requestHandle: card.requestHandle, action: "skip" }
            : { behavior: "skip" })}
          // A late answer needs the conversation's own composer; the Inbox
          // never sends a message on a bot's behalf.
          onSendAsMessage={() => setError("This question has expired. Open the request to send a late answer.")}
        />
      </div>
    );
  }

  return (
    <div className="mt-3 rounded-xl border border-accent/30 bg-inset p-3">
      {reviewFirst || details ? (
        // SEC-006: an Allow on a card that may need fresh authentication signs a digest of the tool, command,
        // summary and hold. So the owner sees exactly those, here, before the Allow that can start native auth.
        // APPROVALS-SIMPLE-1018: the Needs you and Approvals panel opens only from "Show details" (`details`), so it
        // shows the exact tool and command on every card there.
        <div data-testid="inbox-request-details" data-review-first={reviewFirst ? "" : undefined} className="mb-2 space-y-1 text-[12.5px] text-ink">
          {typeof card.tool === "string" && card.tool && <p className="font-mono text-[12px] text-ink-secondary">{card.tool}</p>}
          {card.subtitle && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-control p-2 font-mono text-[12px]">{card.subtitle}</pre>}
          {typeof card.summary === "string" && card.summary && card.summary !== card.subtitle && <p className="break-words">{card.summary}</p>}
          {details && <div className="space-y-1 break-words"><RequestFacts card={card} risk={risk} /></div>}
          {typeof card.held === "string" && card.held && <p className="break-words text-ink-secondary">{card.held}</p>}
        </div>
      ) : (
        // A low-rated card needs no proof, so the command stays in the conversation.
        <p className="mb-2 text-[12px] text-ink-secondary">Open the request to see exactly what {botName || "this bot"} would run.</p>
      )}
      {error && <p role="alert" className="mb-2 text-[12px] text-danger">{error}</p>}
      {computerOnly && <ComputerOnlyNotice className="mb-2 text-[12.5px] text-ink-secondary" />}
      <ApprovalConfirmLine prompting={feedback.prompting} className="mb-2 text-[12.5px] text-ink-secondary" />
      <div role="group" aria-label="Answer" className={`flex flex-wrap ${ANSWERS_APART}`} aria-busy={feedback.busy !== null}>
        {!computerOnly && (
          <>
            <button
              {...btn("allow", primary ? buttonPrimary : buttonQuiet)}
              onClick={() => decide("allow", ALLOW_ONCE_BODY)}
            >
              <ApprovalBusyLabel busy={feedback.busy === "allow"}>{t("ux.l1.verb.allow")}</ApprovalBusyLabel>
            </button>
            {!risk && card.taskAllowKey && (
              <button
                {...btn("allow-task", buttonQuiet)}
                title="Allow the same kind of action in the same place until this task ends"
                onClick={() => decide("allow-task", { behavior: "allow", allowForTask: true })}
              >
                <ApprovalBusyLabel busy={feedback.busy === "allow-task"}>{t("browserExt.site.allow")}</ApprovalBusyLabel>
              </button>
            )}
          </>
        )}
        <button
          {...btn("deny", buttonDanger)}
          onClick={() => decide("deny", DENY_BODY)}
        >
          <ApprovalBusyLabel busy={feedback.busy === "deny"}>{t("projects.inbox.deny")}</ApprovalBusyLabel>
        </button>
      </div>
    </div>
  );
}

/** A shared button whose words may be long (a bot's own option, a bot's name): it grows a line instead of being cut. */
export const WRAPS = "h-auto min-h-(--lk-h) max-w-full whitespace-normal py-1.5 text-start [overflow-wrap:anywhere]";

/** The words of a quick answer. "Sending…" is laid out from the start, so the button keeps its width when it is pressed,
 *  and its own word stays in the spoken name while it is out. A narrow page has no room for it beside the other answer
 *  (#46): there the button keeps its own word, with the turning mark. */
function QuickFace({ label, check, sending }: { label: string; check: boolean; sending: boolean }) {
  const busy = t("questions.sending");
  return (
    <span className="lk-btn-in">
      <span className="lk-btn-face">
        {sending ? <Loader2 aria-hidden="true" className="lk-ico animate-spin" /> : check && <Check aria-hidden="true" className="lk-ico" />}
        {sending ? <><span className="sr-only">{label}</span><span aria-hidden="true" className="lk-wide">{busy}</span><span aria-hidden="true" className="lk-narrow">{label}</span></> : <span>{label}</span>}
      </span>
      {[label, busy].map((word) => <span key={word} aria-hidden="true" className={word === busy ? "lk-btn-size lk-wide" : "lk-btn-size"} data-word={word} />)}
    </span>
  );
}

/** NEEDSYOU-INLINE-APPROVE: the one-click answer on a collapsed Needs you row.
 *  The same hook, route and bodies as the open card above; nothing at all for
 *  a card that keeps Open only (quickAnswerOf). A failure says why, here. */
export function InboxQuickAnswer({
  approvalDetails,
  threadId,
  card,
  botName,
  labelledBy,
  onSettled,
  onApprover,
  onAnswering,
  kit = false,
  primary = false,
  onOpen,
}: {
  approvalDetails?: ReactNode;
  /** ONE LOOK (1.0.27): the shared buttons, all of one weight (the page's one primary is Approve all). Today still asks
   *  for the old pair until its own page moves over. */
  kit?: boolean;
  primary?: boolean;
  onOpen?: () => void;
  threadId: string;
  card: OptionCardData;
  botName?: string;
  /** the row's summary line, which names this group for a screen reader */
  labelledBy: string;
  onSettled: (outcome?: string) => void;
  /** q1022-cards (#48): this row's own Approve press, handed to the door's "Approve all from <bot>" (null when the
   *  row offers no one-click Approve or leaves). It is the button's path exactly, so each card is answered once,
   *  through the one respond route, as if its Approve had been pressed. */
  onApprover?: (approve: (() => Promise<void>) | null) => void;
  /** q1022-cards (#19): while this card's answer is out (useAnsweringReport) */
  onAnswering?: (out: boolean) => void;
}) {
  const answer = useRequestAnswer(threadId, card, botName, onSettled);
  useAnsweringReport(answer.busy, onAnswering);
  const quick = answer.closed ? null : quickAnswerOf(card, answer);
  const { feedback, busy, error, btn, decide, respond } = answer;
  // The Approve button's own press (decide("allow", ALLOW_ONCE_BODY)), resolved when its answer settles.
  const approvePress = useRef<(() => Promise<void>) | null>(null);
  approvePress.current = quick?.kind === "approval" && !busy
    ? () => new Promise<void>((settled) => {
      if (!feedback.run("allow", (hooks) => respond(ALLOW_ONCE_BODY, hooks).finally(settled))) settled();
    })
    : null;
  const approvable = approvePress.current !== null;
  useEffect(() => {
    if (!onApprover) return;
    onApprover(approvable ? () => approvePress.current?.() ?? Promise.resolve() : null);
    return () => onApprover(null);
  }, [onApprover, approvable]);
  // A refusal can take the buttons away (the server said only the computer may answer): its reason still shows.
  const refused = error && (kit
    ? <p role="alert" className="lk-line lk-line-bad max-w-xs"><TriangleAlert aria-hidden="true" className="lk-ico" /><span className="min-w-0 break-words">{error}</span></p>
    : <p role="alert" className="max-w-xs text-right text-[12px] text-danger">{error}</p>);
  if (!quick && !answer.closed && onOpen && answer.kind === "question") return <Button kind={primary ? "primary" : "secondary"} onClick={onOpen}>{t("ux.l1.card.answer")}</Button>;
  if (!quick) return refused || null;
  const choices = quickAnswerChoices(quick);
  if (kit) return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <div role="group" aria-labelledby={labelledBy} aria-busy={feedback.busy !== null || busy} className={`flex min-w-0 self-stretch ${ANSWERS_APART} ${quick.kind === "approval" ? "" : "flex-wrap"}`}>
        {choices.map((entry, index) => {
          if (entry.choice === "answer") return <Button kind={primary && !index ? "primary" : "secondary"} key={entry.key} data-needs-quick className={WRAPS} aria-disabled={busy || undefined} onClick={() => { if (!busy) void respond(entry.body); }}>{entry.label}</Button>;
          const { choice } = entry;
          const { className: _old, ...held } = btn(choice, "");
          return (
            <button key={entry.key} type="button" data-needs-quick data-kind={primary && choice === "allow" ? "primary" : "secondary"} {...held} className={`lk-btn ${held["aria-busy"] ? "cursor-progress" : held["aria-disabled"] ? "cursor-not-allowed opacity-50" : ""}`}
              onClick={() => decide(choice, choice === "allow" ? ALLOW_ONCE_BODY : DENY_BODY)}>
              <QuickFace label={entry.label} check={choice === "allow"} sending={feedback.busy === choice} />
            </button>
          );
        })}
      </div>
      <ApprovalConfirmLine prompting={feedback.prompting} className="lk-meta" />
      {refused}
    </div>
  );
  const quickButton = "whitespace-nowrap";
  // APPROVALS-SIMPLE-1018: no command beside the buttons. The row's line says what the bot wants, in words, and wraps
  // (so all of it is seen); the command is one press away under Show details.
  return (<>
    <div className="flex min-w-0 flex-col items-end gap-1">
      <div role="group" aria-labelledby={labelledBy} aria-busy={feedback.busy !== null || busy} className={`flex flex-wrap justify-end ${ANSWERS_APART}`}>
        {choices.map((entry, at) => entry.choice === "answer"
          ? (
            <button key={entry.key} type="button" data-needs-quick className={`${at === 0 ? buttonPrimary : buttonQuiet} ${quickButton}`} aria-disabled={busy || undefined}
              onClick={() => { if (!busy) void respond(entry.body); }}>
              {entry.label}
            </button>
          )
          : entry.choice === "allow"
            ? (
              <button key={entry.key} type="button" data-needs-quick {...btn("allow", `${buttonPrimary} ${quickButton}`)} onClick={() => decide("allow", ALLOW_ONCE_BODY)}>
                <ApprovalBusyLabel busy={feedback.busy === "allow"}>{entry.label}</ApprovalBusyLabel>
              </button>
            )
            : (
              <button key={entry.key} type="button" data-needs-quick {...btn("deny", `${buttonDanger} ${quickButton}`)} onClick={() => decide("deny", DENY_BODY)}>
                <ApprovalBusyLabel busy={feedback.busy === "deny"}>{entry.label}</ApprovalBusyLabel>
              </button>
            ))}
      </div>
      <ApprovalConfirmLine prompting={feedback.prompting} className="text-[12px] text-ink-secondary" />
      {refused}
    </div>
    {quick.kind === "approval" && approvalDetails}
  </>);
}
