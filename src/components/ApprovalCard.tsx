import { isSkillSwitchAction } from "../../shared/skill-request";
import { PHONE_COPY } from "../../shared/phone-copy";
import { BotReviewSheet } from "./LazyChatCards";
import { BotCallFields } from './BotCallFields';
// The approval box: what the bot wants to do, and three ways to answer.
//
// Deliberately not the lettered A/B/C list the onboarding card uses — an
// approval is a decision about one concrete action, so it shows the tool
// and the actual command/path in monospace, and the choices carry their
// own behavior instead of being matched by their label text.
import { useState } from "react";
import { Check, Undo2, X } from "lucide-react";
import { api, useStore, type Bot, type Message } from "@/state/store";
import { AUTOMATION_UNDO_WINDOW_MS, automationActionUndoable } from "../../shared/routine-request";
import { cn } from "@/lib/cn";
import { SkillRequestPreview } from "@/components/SkillRequestPreview";
import { ApprovalDetailBody } from "@/components/ApprovalDetailBody";
import { CollapsibleText } from "@/components/CollapsibleText";
import { isAcpPermissionKind, isPendingApprovalMessage, knownToolAction, toolLabel, whyLine } from "@/lib/pending-approval";
import { plainApproval, usePlainApprovalReady } from "@/lib/plain-approval";
import { delegationToolKind } from "../../shared/delegation-tool";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { useDecisionFeedback } from "@/lib/approval-feedback";
import { ApprovalBusyLabel, approvalButton } from "@/components/ApprovalFeedback";
import { GrantAddedLine } from "@/components/approval/GrantAddedLine";
import { useGrantAdded } from "@/lib/grant-added";
import { localizeOutsideNote } from "@/lib/outside-note";

/** A browser card whose `onAnswer` does not say when it is done is shown as
 * working this long at most, so a lost answer never leaves dead buttons. */
const ANSWER_FALLBACK_MS = 8_000;

// ---- Murage for Chrome cards (spec 9.3) ----------------------------------
//
// The server (T22/T25) adds `browser` to the card payload. Without it the card
// below renders exactly as it always did. Everything the owner reads first
// (title, classification, purpose, buttons) comes from locale keys filled with
// the trusted bot name and site host. Page-derived text (`pageBlock`, a
// recipient, a form or file name) is only ever React text, behind the
// "From the page:" label and collapsed after four lines. No card offers an
// "always" choice (decision D1).

export type BrowserCardKind =
  | "site" | "siteAsk" | "l2"
  | "send" | "newRecipient" | "submit" | "post" | "delete" | "order" | "download" | "upload" | "dialog" | "leave" | "link";

/** One line the server adds to a card: an intent rule, the checker verdict, or the L2 first step. */
export type BrowserCardLine =
  | { code: "I1" }
  | { code: "I2"; recipient: string }
  | { code: "I3" }
  | { code: "I5"; siteA: string; siteB: string }
  | { code: "matches" }
  | { code: "mismatch" }
  | { code: "firstStep"; action: string };

/** `card.browser`: the payload T22/T25 send. `site` is a host and `bot` a name, both trusted. */
export interface BrowserCardData {
  kind: BrowserCardKind;
  site: string;
  bot: string;
  lines: BrowserCardLine[];
  /** page-derived text: the message, the dialog question. Never trusted. */
  pageBlock?: string;
  /** page-derived names the body sentence needs */
  details?: { recipients?: string; form?: string; thing?: string; file?: string; action?: string };
  /** the server's own verdict that the wait ran out */
  state?: "expired";
}

/** What a button answers with. The server maps these onto its own approval answer. */
export type BrowserChoice = "allow" | "deny" | "never" | "cancel";

interface KindSpec { title: LocaleKey; body: LocaleKey; buttons: Array<[BrowserChoice, LocaleKey]>; footer: "l2" | "l3" | "every"; pageLabel?: boolean }
const KIND_SPEC: Record<BrowserCardKind, KindSpec> = {
  site: { title: "browserExt.site.title", body: "browserExt.site.body", footer: "l2",
    buttons: [["allow", "browserExt.site.allow"], ["deny", "browserExt.site.notNow"], ["never", "browserExt.site.never"]] },
  siteAsk: { title: "browserExt.site.title", body: "browserExt.ask.body", footer: "l2",
    buttons: [["allow", "browserExt.site.allow"], ["deny", "browserExt.site.notNow"]] },
  l2: { title: "browserExt.l2.title", body: "browserExt.l2.body", footer: "l2",
    buttons: [["allow", "browserExt.l2.allow"], ["deny", "browserExt.l2.notNow"]] },
  send: { title: "browserExt.l3.send.title", body: "browserExt.l3.send.body", footer: "l3", pageLabel: true,
    buttons: [["allow", "browserExt.l3.send.confirm"], ["deny", "browserExt.l3.deny"]] },
  newRecipient: { title: "browserExt.l3.newRecipient.title", body: "browserExt.l3.newRecipient.body", footer: "every", pageLabel: true,
    buttons: [["allow", "browserExt.l3.newRecipient.confirm"], ["deny", "browserExt.l3.deny"]] },
  submit: { title: "browserExt.l3.submit.title", body: "browserExt.l3.submit.body", footer: "l3", pageLabel: true,
    buttons: [["allow", "browserExt.l3.submit.confirm"], ["deny", "browserExt.l3.deny"]] },
  post: { title: "browserExt.l3.post.title", body: "browserExt.l3.post.body", footer: "l3", pageLabel: true,
    buttons: [["allow", "browserExt.l3.post.confirm"], ["deny", "browserExt.l3.deny"]] },
  delete: { title: "browserExt.l3.delete.title", body: "browserExt.l3.delete.body", footer: "every", pageLabel: true,
    buttons: [["allow", "browserExt.l3.delete.confirm"], ["deny", "browserExt.l3.deny"]] },
  order: { title: "browserExt.l3.order.title", body: "browserExt.l3.order.body", footer: "l3", pageLabel: true,
    buttons: [["allow", "browserExt.l3.order.confirm"], ["deny", "browserExt.l3.deny"]] },
  download: { title: "browserExt.l3.download.title", body: "browserExt.l3.download.body", footer: "l3",
    buttons: [["allow", "browserExt.l3.download.confirm"], ["deny", "browserExt.l3.deny"]] },
  upload: { title: "browserExt.l3.upload.title", body: "browserExt.l3.upload.body", footer: "l3",
    buttons: [["allow", "browserExt.l3.upload.confirm"], ["deny", "browserExt.l3.deny"]] },
  dialog: { title: "browserExt.l3.dialog.title", body: "browserExt.l3.dialog.body", footer: "l3",
    buttons: [["allow", "browserExt.l3.dialog.ok"], ["cancel", "browserExt.l3.dialog.cancel"], ["deny", "browserExt.l3.deny"]] },
  leave: { title: "browserExt.l3.leave.title", body: "browserExt.l3.leave.body", footer: "l3",
    buttons: [["allow", "browserExt.l3.leave.confirm"], ["deny", "browserExt.l3.leave.cancel"]] },
  link: { title: "browserExt.l3.link.title", body: "browserExt.l3.link.body", footer: "l3",
    buttons: [["allow", "browserExt.l3.link.confirm"], ["deny", "browserExt.l3.deny"]] },
};

/** A permission the composer's panel holds: the chat keeps no row for it, unless there is no composer (ApprovalWaitingRow). A
 * Murage for Chrome card stays in the chat. */
export function heldAtComposer(message: Message): boolean {
  return isPendingApprovalMessage(message) && !browserCardData(message.card);
}
/** The request whose box a jump to `messageId` lands on, if that message is one the composer holds. */
export function heldRequestOf(messages: readonly Message[], messageId: string | null | undefined): string | undefined {
  const message = messageId ? messages.find((one) => one.id === messageId) : undefined;
  return message && heldAtComposer(message) ? message.card?.requestId : undefined;
}

/** The `browser` object when a card carries a well-formed one. Anything else is today's generic card. */
export function browserCardData(card: unknown): BrowserCardData | undefined {
  const value = (card as { browser?: Partial<BrowserCardData> } | undefined)?.browser;
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.kind !== "string" || !Object.hasOwn(KIND_SPEC, value.kind)) return undefined;
  if (typeof value.site !== "string" || typeof value.bot !== "string") return undefined;
  return { ...value, lines: Array.isArray(value.lines) ? value.lines : [] } as BrowserCardData;
}

function lineText(line: BrowserCardLine): string | undefined {
  switch (line.code) {
    case "I1": return t("browserExt.intent.i1");
    case "I2": return t("browserExt.intent.i2", { recipient: String(line.recipient ?? "") });
    case "I3": return t("browserExt.intent.i3");
    case "I5": return t("browserExt.intent.i5", { siteA: String(line.siteA ?? ""), siteB: String(line.siteB ?? "") });
    case "matches": return t("browserExt.intent.matches");
    case "mismatch": return t("browserExt.intent.mismatch");
    case "firstStep": return t("browserExt.l2.firstStep", { action: String(line.action ?? "") });
    default: return undefined;
  }
}

function BrowserApprovalBody({ message, data, onAnswer }: { message: Message; data: BrowserCardData; onAnswer?: (choice: BrowserChoice) => void | Promise<unknown> }) {
  // The tapped button works and the others are held until the answer settles.
  const feedback = useDecisionFeedback();
  const answer = (choice: BrowserChoice) =>
    feedback.run(
      choice,
      ({ settle, succeed }) => {
        const result = onAnswer?.(choice);
        // Accepted: hold every button until `card.answered` removes them, so they never flicker back to tappable in between.
        if (result && typeof (result as Promise<unknown>).then === "function") return (result as Promise<unknown>).then(succeed, settle);
        // No promise to wait on: the controller's watchdog (cleared on settle and on unmount) ends the working state.
        return undefined;
      },
      { watchdogMs: ANSWER_FALLBACK_MS, preempt: choice !== "allow" },
    );
  const card = message.card!;
  const spec = KIND_SPEC[data.kind];
  const { bot, site } = data;
  const details = data.details ?? {};
  const settled = approvalOutcome(card);
  const expired = data.state === "expired" || settled === "expired" || settled === "unavailable";
  const params = { bot, site, recipients: details.recipients ?? "", form: details.form ?? "", thing: details.thing ?? "",
    file: details.file ?? "", action: details.action ?? "" };
  const title = t(spec.title, params);
  const lines = data.lines.map(lineText).filter((text): text is string => Boolean(text));
  const firstStep = lines.filter((_, i) => data.lines[i].code === "firstStep");
  const flags = lines.filter((_, i) => data.lines[i].code !== "firstStep");
  const choices = settled || expired || !onAnswer ? [] : spec.buttons;
  return (
    <div
      data-browser-card={data.kind}
      className={cn("w-full max-w-[840px] rounded-2xl border bg-card p-4", settled || expired ? "border-hairline/30 opacity-70" : "border-accent/40")}
    >
      <div className="text-[15px] font-semibold text-ink">{title}</div>
      <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{t(spec.body, params)}</p>
      {firstStep.map(text => <p key={text} className="mt-1 text-[13px] text-ink">{text}</p>)}
      {data.pageBlock && (
        <div className="mt-2 rounded-lg bg-inset px-3 py-2">
          {spec.pageLabel && <div className="mb-1 text-[11.5px] font-medium text-ink-secondary">{t("browserExt.l3.send.fromPage")}</div>}
          <CollapsibleText as="pre" ariaLabel={spec.pageLabel ? t("browserExt.l3.send.fromPage") : "Approval details"} text={data.pageBlock} className="font-mono text-[12.5px] leading-relaxed text-ink" />
        </div>
      )}
      {flags.length > 0 && (
        <ul className="mt-2 space-y-1">
          {flags.map(text => <li key={text} className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-1.5 text-[12.5px] text-warning">{text}</li>)}
        </ul>
      )}
      {choices.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {choices.map(([choice, label]) => (
            <button
              key={choice}
              type="button"
              data-choice={choice}
              onClick={() => answer(choice)}
              {...approvalButton(
                feedback,
                choice,
                cn(
                  "inline-flex min-h-11 items-center justify-center rounded-full px-4 text-[13px] font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
                  choice === "allow" ? "bg-accent text-white" : choice === "never" ? "text-ink-secondary underline" : "border border-hairline text-ink",
                ),
                choice !== "allow",
              )}
            >
              <ApprovalBusyLabel busy={feedback.busy === choice}>{t(label, params)}</ApprovalBusyLabel>
            </button>
          ))}
        </div>
      )}
      <div className="mt-3 text-[12.5px] text-ink-secondary">
        {expired ? t("browserExt.footer.expired")
          : settled === "allow" ? t("browserExt.footer.answeredLater", { bot })
          : settled ? null
          : <>
              <div>{t("browserExt.footer.waiting", { bot })}</div>
              <div>{t(spec.footer === "l2" ? "browserExt.footer.l2" : "browserExt.footer.l3")}</div>
              {spec.footer === "every" && <div>{t("browserExt.footer.everyTime")}</div>}
            </>}
      </div>
    </div>
  );
}

const ROUTINE_SETTLED_LABEL = {
  create: "Routine scheduled",
  update: "Routine updated",
  pause: "Routine paused",
  resume: "Routine resumed",
  run_now: "Routine run queued",
  delete: "Routine deleted",
} as const;

const WEBHOOK_SETTLED_LABEL = {
  create: "automations.webhookCreated",
  update: "automations.webhookUpdated",
  pause: "automations.webhookPaused",
  resume: "automations.webhookResumed",
  delete: "automations.webhookDeleted",
} as const satisfies Record<string, LocaleKey>;

/** SL-J J2: an applied routine or webhook change offers Undo for 7 days.
 * Undo puts back exactly what the change replaced, through the same
 * `/respond` as Confirm; the server refuses it once anything moved. */
function AutomationUndo({ message }: { message: Message }) {
  const card = message.card!;
  const request = card.routineRequest!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const undo = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/threads/${request.threadId}/respond`, { method: "POST", body: JSON.stringify({ requestId: request.requestId, behavior: "undo" }) });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Check size={14} className="text-success" />
      {t("automations.applied")}
      <button
        type="button"
        onClick={() => void undo()}
        disabled={busy}
        className="ml-2 inline-flex items-center gap-1 rounded-md border border-hairline/60 px-2 py-0.5 text-[12.5px] text-ink hover:bg-control disabled:opacity-60"
      >
        <Undo2 size={13} /> {busy ? t("automations.undoing") : t("automations.undo")}
      </button>
      {error && <span role="alert" className="ml-2 text-warning">{error}</span>}
    </>
  );
}

function approvalOutcome(card: NonNullable<Message["card"]>) {
  switch (card.settledOutcome) {
    case "allowed": return "allow";
    case "denied": return "deny";
    case "closed": return "unavailable";
    case "restarted": return "Allowed, not run (restart)";
    default: return card.settledOutcome ?? card.answered;
  }
}

// Private until S1-CA3 supplies the shared predicate.
function isAllowedAnswer(answered: unknown): boolean {
  return answered === "Allowed" || answered === "allow";
}

/** Undo shows while the change is applied, not undone, undoable, and inside its 7 days. */
function automationUndoOffered(card: NonNullable<Message["card"]>, now = Date.now()): boolean {
  const request = card.routineRequest;
  const appliedAt = 'approvalId' in card && card.approvalId
    ? ('answeredAt' in card ? card.answeredAt : undefined) : request?.appliedAt;
  return Boolean(request && isAllowedAnswer(card.answered) && !card.undone && automationActionUndoable(request.operation.action)
    && typeof appliedAt === "number" && now - appliedAt <= AUTOMATION_UNDO_WINDOW_MS);
}

const SKILL_SETTLED_LABEL = {
  create: "Skill enabled",
  update: "Skill updated",
  turn_on: "Skill turned on",
  turn_off: "Skill turned off",
  delete: "Skill deleted",
} as const;

/** Kept here for the callers that import it from the card. */
export { isAcpPermissionKind };

function PhoneWait({ threadId, card }: { threadId: string; card: NonNullable<Message["card"]> }) {
  const { dispatch } = useStore();
  const [busy, setBusy] = useState(false), [closed, setClosed] = useState("");
  if (closed) return <p role="status">{closed}</p>;
  const cancel = () => {
    setBusy(true);
    dispatch({ type: "decideRequest", threadId, requestId: card.requestId!, behavior: "deny", card,
      onError: (message, code) => code === "delivery_failed_terminal" ? setClosed(message) : setBusy(false) });
  };
  return <p>{card.held} <button type="button" disabled={busy} onClick={cancel} className="min-h-11 px-3 text-danger underline">Cancel</button></p>;
}

export function ApprovalCard({
  bot,
  message,
  onAnswer,
}: {
  /** who is asking, for the "Name wants to …" line */
  bot?: Bot;
  message: Message;
  /** Murage for Chrome cards only: the card's own buttons answer through this. Without it a browser card shows no buttons. */
  onAnswer?: (choice: BrowserChoice) => void | Promise<unknown>;
}) {
  // the plain words load after the first paint; re-render when they arrive
  const plainReady = usePlainApprovalReady();
  const card = message.card;
  const grantAdded = useGrantAdded(card?.requestId);
  if (!card) return null;
  if (card.answered === "unavailable" && card.held && card.options?.[0] === "Cancel") return <p role="status">{card.held}</p>;
  if (card.held === PHONE_COPY.notOnScreen && !card.answered)
    return bot && card.requestId && !card.dismissed && !card.expired ? <PhoneWait threadId={bot.threadId} card={card} /> : <p>{PHONE_COPY.expired}</p>;
  if (card.botReviewId) return card.answered ? <p>Bot review complete.</p> : <BotReviewSheet botIds={[card.botReviewId]} />;
  const browser = browserCardData(card);
  if (browser) return <BrowserApprovalBody message={message} data={browser} onAnswer={onAnswer} />;
  // One box (spec/STEPS.md): while the composer panel holds the card the chat draws nothing of it. The steps line, or the working
  // row before the first step, says "Waiting for you"; the settled card is the record.
  if (heldAtComposer(message)) return null;
  if (card.libraryAdd) return (
    <div className="w-full max-w-[840px] rounded-2xl border border-hairline/30 bg-card p-4">
      <h3 className="text-[15px] font-semibold text-ink">{card.title}</h3>
      <p className="mt-2 whitespace-pre-wrap break-words text-[13px] text-ink-secondary">{card.subtitle}</p>
      {card.detail && <p className="mt-2 whitespace-pre-wrap break-words text-[13px] text-ink-secondary">{card.detail}</p>}
      <p role="status" className="mt-3 text-[13px] text-ink">{card.held ?? "Your answer has not been confirmed yet."}</p>
    </div>
  );
  const settled = approvalOutcome(card);
  const grantLine = grantAdded && card.requestId
    ? <GrantAddedLine requestId={card.requestId} bot={bot?.name ?? t("ux.l1.outcome.botFallback")} />
    : null;
  const isRoutineRequest = Boolean(card.routineRequest);
  const routineFailed = isRoutineRequest && Boolean(card.held && settled);
  const isSkillRequest = Boolean(card.skillRequest);
  const routineAction = card.routineRequest?.operation.action;
  const skillAction = card.skillRequest?.action;
  const isWebhookRequest = card.routineRequest?.kind === "webhook";
  const routineSettledLabel = !routineAction ? undefined
    : isWebhookRequest ? (routineAction === "run_now" ? undefined : t(WEBHOOK_SETTLED_LABEL[routineAction]))
      : ROUTINE_SETTLED_LABEL[routineAction];
  const switching = isSkillSwitchAction(skillAction);
  const skillSettledLabel = skillAction === "delete" && (/^(collection|library):/.test(card.skillRequest?.source ?? "") || card.subtitle?.startsWith("Your other bots and the shared copy keep it."))
    ? t("approval.skillTakenOff") : skillAction === "turn_on" ? t("approval.skillTurnedOn")
    : skillAction === "turn_off" ? t("approval.skillTurnedOff") : skillAction === "delete" ? t("approval.skillDeleted")
    : skillAction ? SKILL_SETTLED_LABEL[skillAction] : undefined;
  // The one-time "use this computer" question (server/host-computer-consent.ts)
  // is not a tool call: it reads as a sentence with a plain explanation.
  const isHostConsent = card.tool === "local_computer_consent";
  // A hand-off reads as one ("ask Draft Partner to draft the intro") on every
  // engine; a peer card's own title names the teammate ("... @Draft Partner").
  const delegation = !isRoutineRequest && !isSkillRequest && Boolean(card.tool) && delegationToolKind(card.tool!, card.subtitle ?? "") !== null;
  const peerTarget = delegation ? card.title?.match(/ @([^@]{1,40})$/)?.[1] : undefined;
  const displayTool = isRoutineRequest
    ? isWebhookRequest ? routineAction === "create" ? "create_webhook" : "manage_webhook"
      : routineAction === "create" ? "schedule_routine" : "manage_routine"
    : isSkillRequest
      ? switching ? "switch_skill" : skillAction === "update" ? "update_skill" : "stage_skill"
    : card.tool;
  // An engine's request, said in plain words (shared/approval-plain.ts).
  // Until they load, an ACP "other" request reads "wants to use a tool" with
  // the whole request below it: guessing from its words ("Google invoice" in
  // a Gmail send) could name a softer action than the one asked for.
  const plain = !isRoutineRequest && !isSkillRequest && !isHostConsent && card.tool !== "browser_extension_action"
    ? plainApproval(card.tool, card.subtitle) : undefined;

  return (
    <div
      className={cn(
        "w-full max-w-[840px] rounded-2xl border bg-card p-4",
        settled ? "border-hairline/30 opacity-70" : "border-accent/40",
      )}
    >
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-[15px] font-semibold text-ink">
          {isHostConsent
            ? `${bot ? `@${bot.name}` : "This bot"} wants to use this computer`
            : switching ? card.title
            : card.tool === "browser_extension_action" && card.title ? card.title
            : <>{bot ? `${bot.name} wants to ` : "Wants to "}{(delegation && knownToolAction(displayTool ?? "other", card.subtitle ?? "", peerTarget ? { who: peerTarget } : undefined)) || plain?.action || (plainReady && (displayTool === "other") && knownToolAction("other", card.subtitle ?? "")) || toolLabel(displayTool)}</>}
        </div>
        {displayTool && !plain && !isHostConsent && displayTool !== "browser_extension_action" && !isAcpPermissionKind(displayTool) && <span className="shrink-0 font-mono text-[11px] text-ink-secondary">{displayTool}</span>}
      </div>

      {/* what, exactly: the settled record keeps what was asked one tap away, closed */}
      <details data-settled-details className="mt-2 text-[12.5px] text-ink-secondary">
        <summary className="cursor-pointer select-none">{t("approval.showDetails")}</summary>
        {isHostConsent ? (
          <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{card.subtitle}</p>
        ) : card.tool === "browser_extension_action" ? (
          // A reviewed browser action can hold a long email body: collapsed with a real toggle, never refused.
          <div className="mt-2 rounded-lg bg-inset px-3 py-2">
            <CollapsibleText as="pre" ariaLabel="Approval details" text={card.subtitle} className="font-mono text-[12.5px] leading-relaxed text-ink" />
          </div>
        ) : (
          <>
          <ApprovalDetailBody
            tool={isRoutineRequest || isSkillRequest ? undefined : card.tool}
            detail={card.subtitle}
            label={isWebhookRequest ? t("automations.webhookDetails") : isRoutineRequest ? "Routine details" : isSkillRequest ? "Skill details" : "Approval details"}
            preClassName="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink"
            bare
          />
          {card.skillRequest && (!settled || card.skillRequest.preview) && <SkillRequestPreview request={card.skillRequest} messageId={message.id} />}
          </>
        )}
      </details>

      {card.botAuthority && <BotCallFields authority={card.botAuthority} />}

      {/* one reason sentence: the held note only when there is no why-line */}
      {card.held && (routineFailed || !settled && !whyLine(card)) && (
        <div role={routineFailed ? "alert" : undefined} className="mt-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12.5px] text-warning">
          <CollapsibleText text={localizeOutsideNote(card.held)} />
        </div>
      )}

      {/* The decision lives in the composer (one place to answer, and it
          can't be scrolled past); here we only record what happened. */}
      <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[13px] text-ink-secondary" data-card-outcome={routineFailed ? "failed" : settled ?? "waiting"}>
        {card.startFailed ? (
          <>
            <span role="status">{t("approveAll.review.result.rejected")}</span>
            {grantAdded?.keys.length ? grantLine : null}
          </>
        ) : routineFailed ? null : isRoutineRequest && (settled === "undone" || (isAllowedAnswer(settled) && card.undone)) ? (
          <>
            <Undo2 size={14} /> {t("automations.undone")}
          </>
        ) : isAllowedAnswer(settled) && automationUndoOffered(card) ? (
          <AutomationUndo message={message} />
        ) : isAllowedAnswer(settled) && (isRoutineRequest || isSkillRequest) ? (
          <>
            <Check size={14} className="text-success" />
            {skillSettledLabel ?? routineSettledLabel ?? (isRoutineRequest ? "Routine confirmed" : "Skill confirmed")}
          </>
        ) : isAllowedAnswer(settled) ? (
          // UX-TRUST-MOMENTS-1012 1.1: what the server knows (the answer was
          // delivered); the tool result says Sent or Paid when the engine does.
          // After a fold row, the line names what was added, with Undo (1.3).
          <>
            <Check size={14} className="text-success" />
            {grantLine ?? t("ux.l1.outcome.approved")}
          </>
        ) : settled === "«redacted»" && card.subtitle !== "«redacted»" ? t("approval.answerHidden")
        : settled === PHONE_COPY.waiting ? settled
        : settled === "unavailable" || (card.dismissed === true && settled?.startsWith("Cancelled") === true) ? (
          // closed by nobody: the turn stopped, the request was revoked, or
          // the wait ran out — never the owner's own decision (H08). A Stop closes it as "Cancelled": the same words,
          // never "Denied" (q1022-approvefix: the owner denied nothing).
          <>
            <X size={14} /> {isRoutineRequest || isSkillRequest ? "Not answered" : t("ux.l1.outcome.stopped", { bot: bot?.name ?? t("ux.l1.outcome.botFallback") })}
          </>
        ) : settled === "Allowed, not run (restart)" ? (
          // recover() in server/decision/implementation.ts: the owner allowed it, and a restart cut its confirmation
          t("ux.l1.outcome.unconfirmed")
        ) : settled === "expired" || settled === "Expired" ? t("questions.expired")
        : settled === "unconfirmed" ? "Your answer has not been confirmed yet."
        : settled === "deny" || settled === "Denied" ? (
          <>
            <X size={14} /> {switching ? t("approval.skillNotChanged") : isRoutineRequest || isSkillRequest ? "Cancelled" : isHostConsent ? "Not allowed" : t("ux.l1.outcome.denied")}
          </>
        ) : settled ? t("questions.answered") : card.dismissed ? (
          // closed without an answer: the same words as a stopped wait
          <>
            <X size={14} /> {isRoutineRequest || isSkillRequest ? "Not answered" : t("ux.l1.outcome.stopped", { bot: bot?.name ?? t("ux.l1.outcome.botFallback") })}
          </>
        ) : null}
      </div>
    </div>
  );
}
