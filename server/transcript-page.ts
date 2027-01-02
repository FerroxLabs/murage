import { unstoredLineOf } from "./unstored-lines.ts";
import { neutralAccountHistory } from "./account-history.ts";
import { REFUSAL_REASONS, type Reason } from "../shared/flux-busyloop.ts";
import { fluxTurnLine } from "../shared/flux-refusal-copy.ts";
import { PHONE_COPY } from "../shared/phone-copy.ts";
import { MCP_CARD_STALE } from "../shared/credential-request.ts";
import { QUESTION_LIMITS } from "../shared/questions.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The page of a transcript a frame or a listing carries, in the shape the
// asking client takes (lane E, 1.0.2).
import { markerOnly, ownerHeldReplyText, ownerHelperRoom, REPLY_WITHHELD } from "./owner-display.ts";
import { shownTurnHelpers } from "../shared/turn-helpers.ts";
import type { IncomingHttpHeaders } from "node:http";
import { createHash } from "node:crypto";

import { redactOwnerZone, redactSecretsInText } from "./redact.ts";
import type { Message, OwnerToolField, Store } from "./store.ts";
import { CARDS_BESIDE_HEADER, CARDS_BESIDE_QUERY, CARDS_BESIDE_VALUE } from "./task-delta.ts";
import { BUSY_RESEND_RUN } from "./gateway-busy-resend.ts";
import { publicSkillSwitchSubtitle } from "./skill-switch.ts";

/** PROVISIONAL INTERFACE: F6 freezes the function name but no metadata type.
 * This minimal authorship tag is supplied by the transcript reader, never by an HTTP body.
 * Only a stored, proved owner origin exempts text; a user role alone is not
 * owner authority. Bot senders and automation always use the display boundary. */
export type TrustedRowMetadata = Readonly<{ authorship: "owner" | "bot" | "unknown"; hostRequestId?: string; projectReply?: boolean; ownerOnly?: boolean; ownerHelpers?: boolean; threadId?: string }>;
const DISPLAY_MARKER = "«redacted»";
// cause22-E (b) (MAIN-RULING 2026-11-22T17:47:36Z, designs/REDACT-AUDIENCE-1021.md X5-X7): a stored row of any size is redacted
// and shown. The 256 KiB text cut, the 20,000 field cut and the 1 MiB walk budget are gone (they returned a long stored reply as
// «redacted» on every page load); redactSecretsInText is work per character. The depth guard and the accessor refusals stay.
/** Host-built control metadata of one row (ids, paging); never reply text. */
const ROOT_METADATA_UNITS = 256 * 1024;

/** q1023-ownershow: the owner's own view of a stored reply built under the owner mask (store.ts Message.ownerText), bound to the strict
 * text it belongs to. `row` is the row as stored (its `text` already strict), `raw` the text the writer handed in (owner-zone form).
 * A view the row already carries is kept while it is still bound to the row's text (a patch that left the text alone); any other
 * text drops it. Undefined: no owner view (not ownerMasked, no string text, the same as the strict text, or a throw).
 * q1024-maskfix: `original` (the reply as the bot wrote it) is kept as `raw` whenever it differs from the owner view, also when that
 * view is the strict text itself, so nothing a bot wrote in the owner's own chat is lost; a kept view keeps its raw. */
export const bindOwnerText = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);
export function ownerTextFor(row: { ownerMasked?: true; text?: string; ownerText?: unknown }, raw: unknown, original?: unknown): { text: string; of: string; raw?: string; export?: true } | undefined {
  try {
    if (row.ownerMasked !== true || typeof row.text !== "string") return undefined;
    const of = bindOwnerText(row.text), prior = row.ownerText as { text?: unknown; of?: unknown; raw?: unknown; export?: unknown } | undefined;
    if (prior && typeof prior.text === "string" && prior.of === of) return { text: prior.text, of, ...(typeof prior.raw === "string" ? { raw: prior.raw } : {}), ...(prior.export === true && typeof prior.raw === "string" ? { export: true as const } : {}) };
    if (typeof raw !== "string") return undefined;
    // MAIN-RULING 2026-12-16T10:31:07Z (a) (Sean 12-09/12-16): the owner's own view is the reply exactly as written, never masked
    const text = raw;
    // a rewrite with no original of its own (a patch of the row) keeps the original the row already had
    const first = typeof original === "string" ? original : typeof prior?.raw === "string" ? prior.raw : undefined;
    const kept = first !== undefined && first !== text ? { raw: first } : {};
    return text === row.text && !kept.raw ? undefined : { text, of, ...kept };
  } catch { return undefined; }
}
/** The owner view of a stored row, only while it is bound to the row's own strict text (a later rewrite of `text` drops it). */
export function ownerTextOf(row: unknown): string | undefined {
  try {
    if (!row || typeof row !== "object" || ownValue(row, "ownerMasked") !== true) return undefined;
    const text = ownValue(row, "text"), view = ownValue(row, "ownerText") as { text?: unknown; of?: unknown; raw?: unknown } | undefined;
    if (typeof text !== "string" || !view || typeof view.text !== "string" || view.of !== bindOwnerText(text)) return undefined;
    // MAIN-RULING 2026-12-16T10:31:07Z (a): a reply saved by 1.0.20-1.0.26 kept a masked owner view next to the reply as written (raw);
    // the owner reads raw. A row saved masked with no raw stays as it is (nothing is invented)
    const written = typeof view.raw === "string" ? view.raw : view.text;
    // 1.0.29: a row of a turn the owner started has its keys masked in place; held, it reads from its view, where the keys its turn
    // recorded are masked too
    return ownValue(row, "ownerTurn") === true ? ownerHeldReplyText(text === REPLY_WITHHELD ? view.text : written) : written;
  } catch { return undefined; }
}
/** The report on a delivered routine card, as the run's own conversation shows it to the owner: read from that row each time, so nothing
 * as written is kept on the card and a report that was forgotten there is gone here too. Undefined: the card's own strict text stands. */
function ownerReportOf(store: SeqStore, row: unknown): string | undefined {
  const card = row && typeof row === "object" && ownValue(row, "kind") === "routine.run" ? (row as Message).routineRun : undefined;
  if (!card?.summary || !card.summaryFrom || !card.executionThreadId) return undefined;
  try { return ownerTextOf(store.messageById?.(card.executionThreadId, card.summaryFrom))?.trim().slice(0, 2_000) || undefined; } catch { return undefined; }
}
/** q1026-ownerverb H1 (MAIN-RULING 2026-12-17T15:39:49Z): the owner's own tool and error rows are shown as written in the owner view. */
const OWNER_TOOL_FIELDS: readonly OwnerToolField[] = ["name", "summary", "spoken", "errorDetails"];
/** The most of one owner-view field a row keeps: the bound the stored row puts on its longest tool field (message-redaction.ts errorDetails). */
const OWNER_TOOL_TEXT_MAX = 4096;
/** The owner view of a tool row (store.ts Message.ownerTool) for its stored strict `tool`: each field as written (`raw`, the writer's input)
 * where it differs from the strict field, else a view the row already carries while it is still bound to that field. Undefined: none. */
export function ownerToolFor(tool: unknown, raw: unknown, prior: unknown): Message["ownerTool"] | undefined {
  try {
    if (!tool || typeof tool !== "object") return undefined;
    const out: NonNullable<Message["ownerTool"]> = {};
    for (const field of OWNER_TOOL_FIELDS) {
      const strict = ownValue(tool, field);
      if (typeof strict !== "string") continue;
      const written = raw && typeof raw === "object" ? ownValue(raw, field) : undefined;
      const kept = prior && typeof prior === "object" ? ownValue(prior, field) as { text?: unknown; of?: unknown } | undefined : undefined;
      if (typeof written === "string") {
        const text = written.slice(0, OWNER_TOOL_TEXT_MAX);
        if (text !== strict) out[field] = { text, of: bindOwnerText(strict) };
      } else if (kept && typeof kept.text === "string" && kept.of === bindOwnerText(strict)) out[field] = { text: kept.text, of: kept.of };
    }
    return Object.keys(out).length ? out : undefined;
  } catch { return undefined; }
}
/** The owner's view of one field of a stored tool row, only while it is bound to that field's strict text. */
export function ownerToolOf(row: unknown, field: string): string | undefined {
  try {
    if (!row || typeof row !== "object" || !(OWNER_TOOL_FIELDS as readonly string[]).includes(field)) return undefined;
    const tool = ownValue(row, "tool"), views = ownValue(row, "ownerTool");
    const strict = tool && typeof tool === "object" ? ownValue(tool, field) : undefined;
    const view = views && typeof views === "object" ? ownValue(views, field) as { text?: unknown; of?: unknown } | undefined : undefined;
    return typeof strict === "string" && view && typeof view.text === "string" && view.of === bindOwnerText(strict) ? view.text : undefined;
  } catch { return undefined; }
}
/** q1026-ownerverb r15 (MAIN-RULING 2026-12-17T15:39:49Z H3): the owner view of a bound row that keeps the reply as written apart
 * (`raw`), i.e. a view masked in place (index.ts ownerCoordinatorView), for the owner's Project export of a reply held back whole.
 * Undefined: no such view (a view that is the reply as written is never exported). */
export function ownerExportTextOf(row: unknown): string | undefined {
  try {
    if (ownerTextOf(row) === undefined) return undefined;
    const view = ownValue(row as object, "ownerText") as { text?: unknown; raw?: unknown; export?: unknown };
    // r16 (Opus High on 8aaf104259): only a view ownerCoordinatorView masked from a whole list (`export`), never an older row's view
    // or one another writer built, which may have been masked from a list that missed values
    return view.export === true && typeof view.text === "string" && typeof view.raw === "string" && view.text !== view.raw ? view.text : undefined;
  } catch { return undefined; }
}
/** q1024-maskfix (3): the reply as the bot wrote it, for the owner's own "show original" read only (index.ts
 * /api/threads/:id/messages/:mid/original, gated by ownerOnlyTranscript), while the row's owner view is still bound to its text.
 * MAIN-RULING 2026-12-16T10:31:07Z (a): the original exactly as written. Undefined: no kept original. */
export function ownerOriginalOf(row: unknown): string | undefined {
  try {
    if (ownerTextOf(row) === undefined) return undefined;
    const raw = (ownValue(row as object, "ownerText") as { raw?: unknown }).raw;
    return typeof raw === "string" ? raw : undefined;
  } catch { return undefined; }
}

/** One bounded standalone display unit. Call BEFORE shortening, flattening,
 * quoting or encoding. The input must be a host-built list of text fields,
 * not a provider's object. A hit/failure masks siblings atomically.
 * `ownerOnly` (boolean, or the option): the route proved the only reader is
 * the owner on his own surface (index.ts ownerOnlyTranscript). A stored
 * marker stays in its own field and masks nothing else. `markerStays`
 * (the store's write of a bot row): a fresh hit still masks siblings, a marker
 * already in a field does not. */
export function sanitizeDisplayTextUnit(texts: readonly string[], redact: (text: string) => string = redactSecretsInText, audience: boolean | { ownerOnly?: boolean; markerStays?: boolean } = false): string[] {
  const ownerOnly = audience === true || (typeof audience === "object" && audience.ownerOnly === true);
  const markerStays = typeof audience === "object" && audience.markerStays === true;
  try {
    // s-display (1): the owner on his own surface reads every field as stored (MAIN-RULING 2026-12-16T10:31:07Z (c): his own store is
    // read as written; masking stays where text leaves him); one hit never blanks a sibling. A shared reader keeps the atomic sibling mask
    // (a fresh hit, or a marker outside the store's own write).
    if (ownerOnly) return [...texts];
    const safe = texts.map(text => redact(text));
    const masked = safe.some((text, i) => text !== texts[i] || (!markerStays && text.includes("«redacted")));
    return masked ? safe.map((text, i) => text !== texts[i] || text.length === 0 ? text : DISPLAY_MARKER) : safe;
  } catch { return texts.map(text => text ? DISPLAY_MARKER : ""); }
}

// Fixed schema keys only. Unknown subtrees are never enumerated, stringified
// or copied, even on exhaustion. This includes previews' arbitrary keys.
const ROOT_DISPLAY_KEYS = ("text removedText removedSpeaker tool card emailDisplay connector mcpSignIn secret routineRun goalRun from reactions comm routineRunPrompt engine servedModel questionImagesLeftOut historyLeftOut unansweredMessageLeftOut turnHelpers attachments widget actionCheck murage botCall automation handoffOf postedFrom sharedFrom copyOf routineRunAgain delegationWait delegationHeld folderPrompt intake resendOf triage startFailure").split(" ");
const ROOT_CONTROL_KEYS = ("id at seq parentId insertedBefore replyToId role kind externalContent inboundKind turnId turnTerminal sendId channelMode responderBotId queued queueId origin postTo quoteMessageId roomShareId via automated steered steerUnconfirmed steerId setupEcho imagesNotSent artifactIds artifactWorkspaceBatch withheldFromBots actorKind requestId to workItemId murageLine handoffFrom memoryNote resendUsed dispatchedIn speechGenerationId provenance").split(" ");
const DISPLAY_KEYS = ("name title subtitle summary detail spoken text removedText label description question header options questions answers selected other tool wants held pushBody error errorDetails errorKind providerError providerSaid providerTeam engine connection preset kind httpStatus localFailure localFailureEngine localFailureEngineKind diagnostic imageRecord prompt doneWhen steps action ok notice setup authRequired claudeUpdate unrecorded stepCount busy reason resetsAt id handle requestHandle questionHandle optionHandles requestId status scope slug alias resumeKey failure authorizedAt dismissed resumed target placeholder helpUrl requestKey provided host bot botId origin phone body routineId runId routineName executionThreadId nextStep moreFiles goal goalStatus coordinatorBotId coordinatorName turnCount maxTurns startedAt finishedAt turnId sendId answered expired sentAsMessage answerAsSend fenceOf messageId index orphaned unattended multiSelect allowOther secret approvalScope cardClass lowRisk toolInputTruncated browserCardKind folderTrust folder sources v2 late grantRequest rows arguments subject operation operations changes routine webhook create update remove limitOffer outsideEngine why key params routineRequest undone routineProposalDigest skillRequest gist source warnings sha256 writer holdId stateRevision bodyHash ref restored publish emailSend emailTrustOffer mcpEnable browserSetup intake setup content preview caption alt mime path png color emoji by groupId withBotId withName withColor routed requested instanceId model capabilityHash toolCount durationMs at started ended state outcome tier minutes intentId version rev root children props type value values confirm cancel actionType settled fallback sourceId threadId messageIds trigger channel connectionId webhookId memberIds taskId projectId url href urlLabel enabled checked disabled required choices mode style size weight align icon data columns series x y progress total completed count severity digestDay desk result deliveryId met verdictHash").split(" ");
// Scope facts and keys are host-built card display data. They are scanned with
// every sibling field; execution always resolves the original stored card.
DISPLAY_KEYS.push(..."allowKey allowKeys exactAllowKey taskAllowKey taskAllowSuggested ownerWords routineAllowKey routineOffer cardClass keys stop public placed places unread unattended automated n2 initiator".split(" "));
// Additional declared fields of the durable setup, intake, widget, publish,
// email and routine cards. Unknown extension keys still have no exit.
DISPLAY_KEYS.push(..."Badge Box Button Caption Card Chart Checkbox Col DatePicker DayPicker Divider Form Icon Image Input Label ListView ListViewItem Markdown Progress RadioGroup Row Select Spacer Table TableRow Text Textarea TimePicker Title Transition accept account accountOff accountOffAction accountOffConfirm accountOffLine accountOn accountOnLine accountRef accountSends accountSentToday accountState actionFailed actionKeys actionPayloadBytes actions activity activityEmpty activityTitle add addCredit added address always anchorAt antecedent app appliedAt approvedUnsent args ask asked auto autoApprove billingUrl blocked botName browser bytes candidate cause cc change chartRows chartSeries checkSent checking checkingNote chip claims class client closingLine code command computerOnly connect consentOffline continueRequested createdAt dataKey deadKey decision declined default delegate delete deployId depth destinations diagnosticId displayName displayNameLabel domainAllowNotAvailable draft driver driverKind durationMinutes edited eligible email_off end entry envHeld eventTypes everyMinutes expectedUpdatedAt failed fieldValue fields fileCount files filtered findings first firstMark flex fluxBudget fluxKeyRefused fluxOff fluxSignIn forBot frame from full fullAccess gap give graceLine heldIds hint holdLine http_status images importOffer inboxId instance instructions invalidAddress invalidEntry invalidUsername justify keepAddress keyLine keyRejected level limits line links listItems manage markdown message method min minSize mon neverEmail neverEmailHint noLimits node nodes none notAvailable notNow notRemembered notYet not_eligible note observedKind offeredAt otherSetupRemoveConfirm otherSetups otherSetupsTitle outage owner ownerKeyLine ownerMessageId ownerOnly ownerSignIn ownerSignedIn panelLine participle past pauseConfirm pauseReason pauseSending paused pausedLine pay payloadHash pendingEnv pendingHeaders pendingKeys perDay phase pieceId plan policy policyPending position priceNote processGeneration profileId profileReviewHash prose provider provisioning readAt reasonLine reasons recipient reconnect ref refreshed refused rejected remembered removeConfirm removing removingLine resent resolution resource restoredWaiting resultId resume resumeNote resumeNoteNeeded retry revision row rowId rpcCode rpcId rule run runOn save schedule sectionTitle send sending sent sentToday server sibling siblingRequestId signIn signInAction siteId siteName skillNames skipped sourceLabel spacing spam span src stagedId stale staleNote start step stopHit stopKeys stopped supportPausedLine surface tableCols tableRows terminalKind termsVersion thread_id time timeoutMinutes to today tone totalBytes transport trusted trustedTitle turnOn unknownExpired usernameHint usernameLabel variant verdictSource waiting watch weekdays what width withdrawn wrap".split(" "));
// H67 Meet Concierge card (server/concierge-offer.ts): its phase rides `conciergeOffer.phase` ("phase" is listed above).
DISPLAY_KEYS.push("conciergeOffer", "notRun", "notRunFile", "denied");
const TRIAGE_DISPLAY_KEYS: Readonly<Record<string, readonly string[]>> = {
  triage: ["proposalId", "proposed", "groups", "note", "closed"],
  "triage.groups.*": ["label", "n"],
  "triage.closed": ["reason", "at", "counts"],
  "triage.closed.counts": ["approved"],
};
const TRIAGE_PROPOSAL_ID = /^tp-[0-9a-f]{32}$/;
const TRIAGE_CLOSE_REASONS = new Set(["applied", "stale", "expired", "superseded", "stopped", "empty"]);

// Only these exact paths carry identities created by the host. Familiar
// provider field names (id, handle, turnId) are ordinary scanned text.
const HOST_CONTROL_PATHS = new Set("routineRun.runId routineRun.routineId routineRun.executionThreadId goalRun.runId goalRun.coordinatorBotId from.botId from.groupId connector.slug connector.resumeKey mcpSignIn.resumeKey mcpSignIn.botId secret.target secret.requestKey".split(" "));
const HOST_REFERENCE_PATHS = new Set([
  "comm.groupId", "comm.withBotId", "postedFrom.botId", "postedFrom.threadId",
  "handoffOf.threadId", "handoffOf.messageId", "copyOf.threadId", "copyOf.messageIds.*", "routineRunAgain.routineId",
  "delegationWait.id", "delegationHeld.id", "botCall.intentId", "botCall.botId",
  "murage.desk.botId", "murage.desk.threadId",
]);
const MURAGE_REFERENCE_PATHS = new Set(["resendOf.messageId", "resendOf.threadId", "resendOf.botId", "tool.handoff.id"]);
// Legacy numeric addresses can look like cards. Arbitrary slugs can be credentials.
const LEGACY_REFERENCE_SHAPE = /^\d+(?:-\d+)*$/;
// Host-minted ids and digests of a skill request card. The secret scan reads a random UUID or 64-hex digest as a secret about
// 1 in 5,000 (UUID) to 1 in 50,000 (digest) values, and a hit masks every sibling of the card (name and action included), so a
// fresh approval card sometimes arrived as «redacted». Exact shape only: any other value in these fields is still scanned.
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, DIGEST_SHAPE = /^[0-9a-f]{64}$/;
// H87 (q1026-redactids): the bot, room, conversation, message, routine and hand-off ids a stored row links to are ids, never text.
// One of them tripping the scan masked every sibling of a shared read (a "Messaged @X" row lost its real groupId, a room copy its
// words). `.*` is an array item (copyOf.messageIds.0).
const HOST_ID_SHAPES = new Map<string, RegExp>([
  ...["card.requestId", "card.skillRequest.id", "card.skillRequest.requestId", "card.skillRequest.botId", "card.skillRequest.threadId"].map(path => [path, UUID_SHAPE] as const),
  ...["comm.groupId", "comm.withBotId", "copyOf.threadId", "copyOf.messageIds.*", "postedFrom.botId", "postedFrom.threadId", "handoffOf.threadId", "handoffOf.messageId",
    "resendOf.messageId", "resendOf.threadId", "resendOf.botId", "delegationWait.id", "delegationHeld.id", "routineRunAgain.routineId", "tool.handoff.id",
    "murage.desk.botId", "murage.desk.threadId", "botCall.intentId", "botCall.botId", "automation.routineId", "automation.connectionId", "automation.webhookId"].map(path => [path, UUID_SHAPE] as const),
  ...["card.skillRequest.sha256", "card.skillRequest.verdictHash"].map(path => [path, DIGEST_SHAPE] as const),
  // H27: the hand-off chip's delegation pack id (server/handoff-status.ts markPackLent), so a random id is never masked and the chip opens its pack.
  ["tool.handoff.pack", UUID_SHAPE],
  // L5F: the missed-routine line's routine id (server/project-updates.ts), so Run now never posts a masked id.
  ["murage.routineId", UUID_SHAPE],
  ["murage.budgetId", UUID_SHAPE],
]);
const HOST_ENGINE_PATHS = new Set(["engine.instanceId", "engine.driverKind", "engine.connectionId", "engine.capabilityHash"]);
const TOOL_CHIP_KEYS = ["continuation", "handoff", "kept", "stepTooLarge"];
/** A step's facts (step-facts.ts): its own fields only, the same for every reader. */
const STEP_KEYS = ["kind", "endedAt", "ended", "invalidArgs"];
const HANDOFF_KEYS = ["id", "state", "to", "link", "pack"];
const HOST_ROOT_IDS = new Set("id parentId insertedBefore replyToId sendId responderBotId queueId quoteMessageId roomShareId steerId artifactIds artifactWorkspaceBatch withheldFromBots workItemId handoffFrom dispatchedIn speechGenerationId".split(" "));

const CONTROL_VALUES = new Set(("text options activity screen connector mcpSignIn secret routine.run goal.run image user bot owner person murage routine desktop companion unproven queued running waiting needs-you completed failed cancelled missed working needs-input blocked limit-reached paused stopped required authorizing connected signed-in timed-out denied ready pending in_progress done started local-computer finished unfinished timeout read list write exec shell network search file folder browser tool-reported tool owner-statement assistant hypothesis allow deny answer skip Allow Deny Allow once Not now").split(" "));
const PERMISSION_LABELS = new Set(["Allow", "Allow once", "Deny", "Always allow", "Allow for this task", "Always allow for this routine", "Not now"]);
const CARD_DISPLAY_KEYS = [...DISPLAY_KEYS, "libraryAdd"];
const LIBRARY_DISPLAY_KEYS = ["name", "bots", "skills", "playbooks", "rooms", "routines", "apps"];
const ownValue = (value: object, key: string): unknown => {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch { return undefined; }
};

/** Authorship of an authoritative stored row, shared by transcript and
 * sidebar exits. Do not call this on provider events or request bodies. */
export function storedRowDisplayMetadata(row: unknown): TrustedRowMetadata {
  const role = row && typeof row === "object" ? ownValue(row, "role") : undefined;
  const origin = row && typeof row === "object" ? ownValue(row, "origin") : undefined;
  const via = row && typeof row === "object" ? ownValue(row, "via") : undefined;
  // The phone writers stamp these third-party rows as unproven. They use
  // the normal non-owner display scan, never the owner's text exemption.
  const phoneLine = role === "user" && origin === "unproven" && (via === "share" || via === "ask-intent");
  const generated = phoneLine || row && typeof row === "object" && (ownValue(row, "from") || ownValue(row, "routineRunPrompt") || ownValue(row, "calendarSeed") === true);
  const knownOwner = role === "user" && !generated && (origin === "desktop" || origin === "companion");
  return { authorship: knownOwner ? "owner" : role === "bot" || role === "user" && generated ? "bot" : "unknown" };
}

/** Reconstruct only bounded action metadata, even when display text has
 * exhausted its budget. Original request and option values stay private. */
function historicalCardControls(row: object): Record<string, unknown> | undefined {
  const card = ownValue(row, "card"), id = ownValue(row, "id");
  if (!card || typeof card !== "object" || typeof id !== "string" || id.length > 1024) return undefined;
  const questions = ownValue(card, "questions");
  const length = Array.isArray(questions) ? ownValue(questions, "length") : undefined;
  if (!Array.isArray(questions) && typeof ownValue(card, "requestId") !== "string" && typeof ownValue(card, "requestHandle") !== "string") return undefined;
  const out: Record<string, unknown> = { requestHandle: `${Array.isArray(questions) ? "q" : "p"}.${id}` };
  for (const key of ["dismissed", "expired", "startFailed", "sentAsMessage", "answerAsSend", "orphaned", "unattended"]) {
    const value = ownValue(card, key); if (typeof value === "boolean") out[key] = value;
  }
  if (ownValue(row, "startFailed") === true) out.startFailed = true;
  const answered = ownValue(card, "answered"), retry = ownValue(card, "deliveryRetry");
  if (retry === "offered" || retry === "sending") out.deliveryRetry = retry;
  if (typeof answered === "string") out.answered = answered ? DISPLAY_MARKER : "";
  if (Array.isArray(questions) && typeof length === "number" && length <= 4) {
    out.questions = Array.from({ length }, (_, q) => {
      const question = ownValue(questions, String(q));
      const record: Record<string, unknown> = { id: `q.${q}`, handle: `q.${q}`, questionHandle: `q.${q}`, question: DISPLAY_MARKER, options: [] };
      if (!question || typeof question !== "object") return record;
      for (const key of ["multiSelect", "allowOther", "secret"]) { const value = ownValue(question, key); if (typeof value === "boolean") record[key] = value; }
      const options = ownValue(question, "options"), count = options && typeof options === "object" ? ownValue(options, "length") : undefined;
      if (Array.isArray(options) && typeof count === "number" && count <= 10) record.options = Array.from({ length: count }, (_, o) => ({ handle: `o.${q}.${o}`, label: `Option ${o + 1}` }));
      return record;
    });
    out.options = [];
  } else {
    const options = ownValue(card, "options"), count = options && typeof options === "object" ? ownValue(options, "length") : undefined;
    out.options = [];
    if (Array.isArray(options) && typeof count === "number" && count <= 20) for (let i = 0; i < count; i++) {
      const option = ownValue(options, String(i));
      if (typeof option === "string" && PERMISSION_LABELS.has(option)) (out.options as string[]).push(option);
    }
  }
  return out;
}

/** Copy-only historical exit. Raw approval/question records remain in the
 * store for execution; this function never patches them or returns a raw
 * unknown subtree. Host IDs/paging metadata are outside the text unit. */
export function sanitizeBotDisplayMessage(row: unknown, trustedRowMetadata: TrustedRowMetadata): Record<string, unknown> {
  if (!row || typeof row !== "object") return { role: "bot", kind: "activity", text: DISPLAY_MARKER };
  if (trustedRowMetadata.authorship === "owner") {
    if (ownValue(row, "turnHelpers") === undefined && ownValue(row, "ownerTurnHelpers") === undefined) return row as Record<string, unknown>;
    const { turnHelpers: _helpers, ownerTurnHelpers: _ownerHelpers, ...ordinary } = row as Record<string, unknown>;
    return ordinary;
  }
  const sourceCard = ownValue(row, "card");
  const sharedSkillSwitch = !trustedRowMetadata.ownerOnly && sourceCard !== null && typeof sourceCard === "object"
    && ownValue(sourceCard, "tool") === "switch_skill";
  const out: Record<string, unknown> = {};
  const storedLimitCard = ownValue(row, "card");
  const ownerLimitOffer = trustedRowMetadata.ownerOnly && storedLimitCard && typeof storedLimitCard === "object"
    && ownValue(storedLimitCard, "tool") === "murage_limit_offer";
  let units = 0, nodes = 0, scalars = 0, rootExceeded = false;
  const slots: Array<{ target: Record<string, unknown> | unknown[]; key: string | number; text: string }> = [];
  const widgetFieldNames = new Set<string>();
  const charge = (size = 1) => { units += size; };
  const primitive = (value: unknown): boolean => value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value);
  const hostValue = (value: unknown): unknown => {
    if (primitive(value)) return value;
    if (typeof value === "string" && value.length <= 1024) return value;
    if (Array.isArray(value)) {
      const length = ownValue(value, "length");
      if (typeof length !== "number" || length > 256) return undefined;
      const copy: string[] = [];
      for (let i = 0; i < length; i++) {
        const item = ownValue(value, String(i));
        if (typeof item !== "string" || item.length > 1024) return undefined;
        copy.push(item);
      }
      return copy;
    }
    return undefined;
  };
  // These properties come from the authoritative stored row, not provider
  // payloads. They are the only fields restored after a budget failure.
  for (const key of ROOT_CONTROL_KEYS) {
    const value = hostValue(ownValue(row, key));
    if (key === "artifactWorkspaceBatch" && (ownValue(row, "murageLine") !== true || typeof value !== "string" || !UUID_SHAPE.test(value))) continue;
    if (Array.isArray(value) && !["artifactIds", "withheldFromBots", "to"].includes(key)) continue;
    const cost = typeof value === "string" ? value.length : Array.isArray(value) ? value.reduce((sum, item) => sum + String(item).length, 0) : 1;
    units += cost; scalars += cost;
    if (scalars > ROOT_METADATA_UNITS) { rootExceeded = true; break; }
    if (value !== undefined) out[key] = value;
  }
  if (trustedRowMetadata.authorship === "unknown") return { id: out.id, at: out.at, seq: out.seq, parentId: out.parentId, insertedBefore: out.insertedBefore, replyToId: out.replyToId, role: "bot", kind: "activity", text: DISPLAY_MARKER };
  for (const [key, value] of Object.entries(out)) {
    if (typeof value === "string" && !HOST_ROOT_IDS.has(key) && !CONTROL_VALUES.has(value)) slots.push({ target: out, key, text: value });
  }
  const project = (value: unknown, target: Record<string, unknown> | unknown[], key: string | number, path: string, depth: number): void => {
    charge();
    nodes++;
    if (depth > 40) throw new Error("display depth");
    if (typeof value === "string") {
      scalars += value.length;
      charge(value.length);
      (target as Record<string | number, unknown>)[key] = value;
      const field = String(key);
      // A validated host stamp names the engine even when the row text is withheld.
      const isEngineIdentity = HOST_ENGINE_PATHS.has(path) && value.length <= 1024 &&
        !value.includes("«redacted") && redactSecretsInText(value) === value;
      const isTriageControl = path === "triage.proposalId" && TRIAGE_PROPOSAL_ID.test(value)
        || path === "triage.closed.reason" && TRIAGE_CLOSE_REASONS.has(value);
      const idPath = path.replace(/\.\d+$/, ".*");
      const isHostReference = value.length <= 1024 && LEGACY_REFERENCE_SHAPE.test(value) && (
        HOST_REFERENCE_PATHS.has(idPath)
        || MURAGE_REFERENCE_PATHS.has(path) && ownValue(row, "murageLine") === true
      );
      const isSkillThread = path === "card.skillRequest.threadId" && value === trustedRowMetadata.threadId && /^[\w-]{1,1024}$/.test(value);
      const isControl = isEngineIdentity || isTriageControl || isHostReference || isSkillThread
        || HOST_CONTROL_PATHS.has(path) && value.length <= 1024 || HOST_ID_SHAPES.get(idPath)?.test(value) === true;
      const isEnum = ["kind", "status", "type", "state", "reason", "role", "origin", "verification", "reportedOutcome", "approvalScope"].includes(field) && CONTROL_VALUES.has(value);
      const isPermissionLabel = path.startsWith("card.options.") && PERMISSION_LABELS.has(value);
      if (!isControl && !isEnum && !isPermissionLabel) slots.push({ target, key, text: value });
      return;
    }
    if (primitive(value)) { (target as Record<string | number, unknown>)[key] = value; return; }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      const length = ownValue(value, "length");
      if (typeof length !== "number") throw new Error("display array shape");
      const copy: unknown[] = [];
      (target as Record<string | number, unknown>)[key] = copy;
      for (let i = 0; i < length; i++) project(ownValue(value, String(i)), copy, i, `${path}.${i}`, depth + 1);
      return;
    }
    const copy: Record<string, unknown> = {};
    (target as Record<string | number, unknown>)[key] = copy;
    // Widget answers are keyed by the fields declared in this stored tree.
    // Copy only those scalar answers, through the same bounded display scan.
    // An undeclared key or arbitrary subtree still has no display exit.
    if (path === "widget.settled.values" || path === "widget.settled.other") {
      for (const field of widgetFieldNames) {
        const descriptor = Object.getOwnPropertyDescriptor(value, field);
        if (descriptor && !("value" in descriptor)) throw new Error("display accessor");
        if (descriptor && (typeof descriptor.value === "string" || typeof descriptor.value === "boolean"))
          project(descriptor.value, copy, field, `${path}.${field}`, depth + 1);
      }
      return;
    }
    if (path.startsWith("widget.root")) {
      const name = ownValue(value, "name"), type = ownValue(value, "type");
      if (typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name)
        && !name.split(".").some(part => ["__proto__", "prototype", "constructor"].includes(part))
        && typeof type === "string" && ["Select", "DatePicker", "TimePicker", "DayPicker", "Checkbox", "RadioGroup", "Input", "Textarea", "ListView"].includes(type)) {
        widgetFieldNames.add(name);
      }
    }
    // 1023: the continuation and hand-off chips. A hand-off copies only its
    // bounded id/state/to/link and (H27) the id of the pack it lent; every sibling field still has no exit.
    const ownerLimitChoice = ownerLimitOffer && /^card\.limitOffer\.choices\.\d+(?:\.selection)?$/.test(path);
    const fields = ownerLimitChoice ? (path.endsWith(".selection") ? ["instanceId"] : [...DISPLAY_KEYS, "selection"])
      : path === "triage" || path.startsWith("triage.")
      ? TRIAGE_DISPLAY_KEYS[path.replace(/^triage\.groups\.\d+$/, "triage.groups.*")] ?? []
      : path === "startFailure" ? ["code", "botId", "name", "threadId"]
      : path === "tool.handoff" ? HANDOFF_KEYS : path === "tool.step" ? STEP_KEYS : path === "tool" ? [...DISPLAY_KEYS, ...TOOL_CHIP_KEYS, ...(trustedRowMetadata.ownerOnly ? ["sourceMessageId", "sourceMessageIds"] : [])]
      : path === "murage" ? [...DISPLAY_KEYS, "budgetId", "folderWorks", "otherFolders", "maxWorkMinutes", "period", "crossing", "periodStart", "budgetRevision", "usedPercent", "tokenBound"]
      : path === "card" ? CARD_DISPLAY_KEYS
      : path === "card.libraryAdd" ? ["facts"]
      : path === "card.libraryAdd.facts" ? LIBRARY_DISPLAY_KEYS
      : /^card\.libraryAdd\.facts\.bots\.\d+$/.test(path) ? ["name", "role"]
      : path.startsWith("card.libraryAdd.") ? []
      : DISPLAY_KEYS;
    for (const field of fields) {
      charge();
      // Original provider request/answer ids and grant keys are execution
      // only. The display handles below do not contain those bytes.
      if (field === "requestId" || path === "card" && field === "answers") continue;
      if (sharedSkillSwitch && path === "card.skillRequest" && ["preview", "gist", "source", "warnings"].includes(field)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      if (descriptor && !("value" in descriptor)) throw new Error("display accessor");
      if (!descriptor) continue;
      const fieldValue = sharedSkillSwitch && field === "subtitle" && path === "card" && typeof descriptor.value === "string"
        ? publicSkillSwitchSubtitle(descriptor.value) : descriptor.value;
      project(fieldValue, copy, field, `${path}.${field}`, depth + 1);
    }
    if (path === "tool.providerError") {
      const decision = ownValue(value, "fluxDecision");
      if (decision && typeof decision === "object" && ownValue(decision, "action") === "STOP" && ownValue(decision, "wait") === "-") {
        const reason = ownValue(decision, "reason");
        if (typeof reason === "string" && REFUSAL_REASONS.has(reason)) {
          const stop = { reason: reason as Reason, action: "STOP", wait: "-" } as const;
          if (copy.provider === "flux-router" && copy.fluxBudget === true) copy.fluxDecision = stop;
          // The plain line already explains this refusal. A generic provider card would replace it.
          else if (fluxTurnLine(stop, false)) delete (target as Record<string, unknown>)[key];
        }
      }
    }
    if (path === "tool.busy") {
      const retryAt = ownValue(value, "retryAt");
      if (typeof retryAt === "number" && Number.isFinite(retryAt) && ownValue(value, "resendRun") === BUSY_RESEND_RUN) copy.retryAt = retryAt;
      const shortReason = ownValue(value, "shortReason");
      if (copy.reason === "repeated" && typeof shortReason === "string" && shortReason.length <= 180)
        project(shortReason, copy, "shortReason", "tool.busy.shortReason", depth + 1);
    }
  };
  try {
    if (rootExceeded) throw new Error("display metadata budget");
    // Older closed cards can lack an answer. Never put Cancel back on them.
    if (sourceCard && typeof sourceCard === "object" && ownValue(sourceCard, "held") === PHONE_COPY.notOnScreen
      && !ownValue(sourceCard, "answered") && (ownValue(sourceCard, "dismissed") || ownValue(sourceCard, "expired") || ownValue(sourceCard, "orphaned"))) {
      return { id: out.id, at: out.at, seq: out.seq, parentId: out.parentId, turnId: out.turnId,
        role: "bot", kind: "text", murageLine: true, text: PHONE_COPY.expired };
    }
    for (const key of ROOT_DISPLAY_KEYS) {
      if (key === "turnHelpers") {
        if (trustedRowMetadata.ownerOnly) {
          const owner = trustedRowMetadata.ownerHelpers ? ownValue(row, "ownerTurnHelpers") : undefined;
          const helpers = owner ?? ownValue(row, key);
          if (helpers !== undefined) project(helpers, out, key, key, 0);
        }
        continue;
      }
      if ((key === "questionImagesLeftOut" || key === "historyLeftOut" || key === "unansweredMessageLeftOut") && ownValue(row, key) !== true) continue;
      if (key === "startFailure" && ownValue(row, "murageLine") !== true) continue;
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      if (descriptor && !("value" in descriptor)) throw new Error("display accessor");
      if (key === "triage" && descriptor) {
        const value = descriptor.value;
        const id = value && typeof value === "object" ? ownValue(value, "proposalId") : undefined;
        if (ownValue(row, "murageLine") !== true || typeof id !== "string" || !TRIAGE_PROPOSAL_ID.test(id)
          || !Array.isArray(ownValue(value, "groups"))) continue;
      }
      if (descriptor) project(descriptor.value, out, key, key, 0);
    }
    // G2 owns the limit application receipt. Expose only its option position
    // and flags; principal, approval identity and failover identity stay private.
    const application = ownValue(row, 'limitApplication'), storedLimitCard = ownValue(row, 'card');
    if (application && typeof application === 'object' && storedLimitCard && typeof storedLimitCard === 'object'
      && ownValue(storedLimitCard, 'tool') === 'murage_limit_offer'
      && typeof ownValue(application, 'approvalId') === 'string'
      && ownValue(application, 'approvalId') === ownValue(storedLimitCard, 'approvalId')) {
      const answer = ownValue(application, 'answer'), options = ownValue(storedLimitCard, 'options');
      const choice = answer && typeof answer === 'object' ? ownValue(answer, 'choice') : undefined;
      const label = choice && typeof choice === 'object' ? ownValue(choice, 'label') : undefined;
      const optionCount = Array.isArray(options) ? ownValue(options, 'length') : undefined;
      if (answer && typeof answer === 'object' && ownValue(answer, 'kind') === 'engine'
        && typeof ownValue(answer, 'nextTime') === 'boolean' && typeof ownValue(answer, 'routines') === 'boolean'
        && typeof label === 'string' && Array.isArray(options) && typeof optionCount === 'number' && optionCount <= 256) {
        let optionIndex = -1;
        for (let i = 0; i < optionCount; i++) if (ownValue(options, String(i)) === label) { optionIndex = i; break; }
        if (optionIndex >= 0) out.limitApplication = { optionIndex, nextTime: ownValue(answer, 'nextTime'), routines: ownValue(answer, 'routines') };
      }
    }
    // q1023-ownershow: the owner's own read (ownerOnly: his desktop or paired phone, his private direct chat) of a reply stored under the
    // owner mask reads its owner view (store.ts ownerText) as written (MAIN-RULING 2026-12-16T10:31:07Z (a)); every other reader, and
    // every other row, reads the strict stored text through the strict pass
    const ownerText = trustedRowMetadata.ownerOnly === true ? ownerTextOf(row) : undefined;
    if (ownerText !== undefined) for (const slot of slots) if (slot.target === out && slot.key === "text") slot.text = trustedRowMetadata.projectReply ? redactOwnerZone(ownerText) : ownerText;
    // q1026-ownerverb H1 (MAIN-RULING 2026-12-17T15:39:49Z): the owner's own read of his tool or error row reads each field as written
    if (trustedRowMetadata.ownerOnly === true) for (const slot of slots) {
      const shownTool = slot.target === out.tool ? ownerToolOf(row, String(slot.key)) : undefined;
      if (shownTool !== undefined) slot.text = shownTool;
    }
    // q1024-maskfix (3): the owner's own read says a kept original exists (a flag only; the text is read by its own owner-only route)
    if (ownerText !== undefined && typeof (ownValue(row, "ownerText") as { raw?: unknown }).raw === "string") out.ownerOriginal = true;
    // MAIN-RULING 2026-12-16T10:31:07Z (c): the owner's own read of a stored row (a card too) is every field as stored
    const safe = sanitizeDisplayTextUnit(slots.map(slot => slot.text), redactSecretsInText, trustedRowMetadata.ownerOnly);
    for (let i = 0; i < slots.length; i++) (slots[i].target as Record<string | number, unknown>)[slots[i].key] = safe[i];
    // redact2-1020: an assistant message stored as the bare marker (before ownerReplyText) reads as a plain line; MAIN-RULING
    // 2026-11-23T00:58:16Z (redact-marker): for every reader, so already-saved replies repair on load
    if (out.role === "bot" && out.kind === "text" && typeof out.text === "string" && !(trustedRowMetadata.projectReply && ownerText !== undefined) && markerOnly(out.text)) out.text = REPLY_WITHHELD;
    // the owner's own read keeps the row's attachments and widget: a hit was masked in its own field
    const masked = trustedRowMetadata.ownerOnly !== true && safe.some((text, i) => text !== slots[i].text || text.includes("«redacted"));
    if (!masked && ownValue(row, "kind") === "screen") {
      // Raster bytes are a separate existing image boundary, not free text.
      for (const key of ["png", "mime"]) { const value = ownValue(row, key); if (typeof value === "string") out[key] = value; }
    }
    if (masked) { delete out.attachments; delete out.widget; }
    const card = out.card as Record<string, unknown> | undefined;
    if (card && typeof out.id === "string") {
      // The sidebar uses the projected title, and the review ID stays private.
      if (card.answered === "reviewed" && sourceCard && typeof sourceCard === "object" && typeof ownValue(sourceCard, "botReviewId") === "string") card.title = "Bot review complete.";
      // MAIN-RULING :32646: a card retired through its own approval record keeps why it closed in card.held, outside the signed action
      // (index.ts dismissMcpCards); only a stale card with no held reason is given it here
      if (card.kind === "mcpEnable" && card.dismissed === true && card.answered === MCP_CARD_STALE && card.held === undefined
        && card.mcpEnable && typeof card.mcpEnable === "object") {
        (card.mcpEnable as Record<string, unknown>).error = MCP_CARD_STALE;
      }
      // PROVISIONAL INTERFACE: F8 has no concrete export on the frozen base.
      // R1/R2's deterministic historical handles are derived here solely
      // from the authoritative message and array positions; 1B resolves them.
      const storedOwn = ownValue(row, "card");
      if (storedOwn && typeof storedOwn === "object" && ownValue(storedOwn, "kind") === "own-write") {
        card.kind = "own-write"; card.requestId = ownValue(storedOwn, "requestId");
        const writer = ownValue(storedOwn, "writer");
        if (writer && typeof writer === "object" && card.writer && typeof card.writer === "object") for (const field of ["version", "holdId", "stateRevision", "state", "tool", "bodyHash", "ref", "restored"]) { const value = ownValue(writer, field); if (value !== undefined) (card.writer as Record<string, unknown>)[field] = value; }
        return out;
      }
      const questions = card.questions as Array<Record<string, unknown>> | undefined;
      const storedCard = ownValue(row, "card");
      if (storedCard && typeof storedCard === "object" && (questions || typeof ownValue(storedCard, "requestId") === "string" || typeof ownValue(storedCard, "requestHandle") === "string")) {
        // Reconstruct on every pass, including replay of an already safe
        // projection. A masked description must not erase its action handle.
        card.requestHandle = `${questions ? "q" : "p"}.${out.id}`;
        // host state, never text: an answer that has not reached the bot is still waiting (pending-approval.ts), not approved
        if (ownValue(row, "startFailed") === true || ownValue(storedCard, "startFailed") === true) card.startFailed = true;
        const retry = ownValue(storedCard, "deliveryRetry");
        if (retry === "offered" || retry === "sending") card.deliveryRetry = retry;
      }
      // Only the owner sees saved picks, as display handles. Keep answer ids and free text off the wire.
      const saved = trustedRowMetadata.ownerOnly && (card.answered === "answer" || card.sentAsMessage === true)
        && storedCard && typeof storedCard === "object" ? ownValue(storedCard, "answers") : undefined;
      const picks: { questionHandle: string; optionHandles: string[] }[] = [];
      questions?.forEach((question, q) => {
        const answer = Array.isArray(saved) && ownValue(saved, String(q));
        const labels = !question.secret && answer && typeof answer === "object" && typeof question.id === "string"
          && ownValue(answer, "id") === question.id && ownValue(answer, "selected");
        const selected = new Set(Array.isArray(labels) ? Array.from({ length: QUESTION_LIMITS.options }, (_, i) => ownValue(labels, String(i))) : []);
        const optionHandles: string[] = [];
        question.id = `q.${q}`; question.handle = `q.${q}`; question.questionHandle = `q.${q}`;
        (question.options as Array<Record<string, unknown>> | undefined)?.forEach((option, o) => {
          delete option.id; option.handle = `o.${q}.${o}`;
          if (masked) option.label = `Option ${o + 1}`;
          if (typeof option.label === "string" && !option.label.includes("[forgotten]") && selected.has(option.label)) optionHandles.push(`o.${q}.${o}`);
        });
        // An explicit empty selection distinguishes Other from a legacy text-only answer.
        if (optionHandles.length || (Array.isArray(labels) && ownValue(labels, "length") === 0)) picks.push({ questionHandle: `q.${q}`, optionHandles });
      });
      if (picks.length) card.answers = picks;
    }
    if (trustedRowMetadata.hostRequestId && out.card && typeof out.card === 'object') {
      (out.card as Record<string, unknown>).requestId = trustedRowMetadata.hostRequestId;
      delete (out.card as Record<string, unknown>).requestHandle;
    }
    if (trustedRowMetadata.ownerHelpers && Array.isArray(out.turnHelpers)) out.turnHelpers = shownTurnHelpers(out.turnHelpers);
    return neutralAccountHistory(out as unknown as Message, trustedRowMetadata.ownerOnly) as unknown as Record<string, unknown>;
  } catch {
    // No rescanning, stringify, exception detail or input logging on failure.
    const skeleton: Record<string, unknown> = { role: "bot", kind: "activity", text: DISPLAY_MARKER };
    for (const key of ["id", "at", "seq", "parentId", "insertedBefore", "replyToId"]) if (out[key] !== undefined) skeleton[key] = out[key];
    const controls = historicalCardControls(row);
    if (controls) { skeleton.kind = "options"; skeleton.card = { title: DISPLAY_MARKER, subtitle: DISPLAY_MARKER, ...controls }; }
    return skeleton;
  }
}
/** A line's words as a reader who is not the owner is shown them; undefined when that reader is shown the marker alone (press-origin.ts). */
export function shownWords(message: Message): string | undefined {
  const { text } = sanitizeBotDisplayMessage(message, { authorship: "bot" });
  return typeof text === "string" && text !== DISPLAY_MARKER ? text : undefined;
}

/** A screen message without its pixels. The client fetches those from
 * `/api/threads/:threadId/messages/:id/image` when it actually shows one.
 * Not exported: every row leaves through wireThread. */
function slimMessage(message: Message): Message | Record<string, unknown> {
  if (message.kind !== "screen" || !message.png) return message;
  const { png: _png, mime: _mime, ...rest } = message;
  return { ...rest, hasImage: true };
}

/** How much of a bot's description the roster carries (code points): what the sidebar, the chat intro (180) and the library's detail line
 * show. A bot whose description is longer is marked `descriptionCut`, and the settings panel reads the whole text from GET /api/bots/:id
 * before it can be edited. The owner's 43 descriptions were 41 KB of the boot page; the cut copies are 7 KB. Rows are never cut: the roster
 * carries a sidebar line instead of rows (shared/sidebar-line.ts), and every page of rows is whole. */
export const ROSTER_DESCRIPTION_CHARS = 240;

/** What the delivery gate asks of the store: one probe, the newest number, one row's number. */
export type SeqStore = Pick<Store, "threadNumbered" | "newestSeq" | "messageSeq"> & Partial<Pick<Store, "displayHostRequestId" | "displayCardOutcome" | "messageById" | "groupByThread" | "bot">>;
export type TranscriptStore = Pick<Store, "messagePage" | "newestPageSpan" | "branchHeadSpan" | "branchPage" | "openCardsOutside"> & Partial<Pick<Store, "openCardsOutsideStatus">> & SeqStore;

type Row = Message | Record<string, unknown>;
type Gated<B> = Omit<B, "newestSeq"> & { newestSeq?: number };

/** THE one exit for a thread's rows (ROOM-ORDER-DESIGN r8 R8): a page, a window, a delta, a frame, a POST answer. Takes the body that
 * carries the rows (`message`, `messages`, `openCards`, anything else passed through), probes `numbered(threadId)` ONCE, maps every row
 * (through slimMessage unless `slim: false`, the shape frames and answers always had) and then:
 * - a pending (not yet numbered) thread, or `legacy` (a branch page, in parent-link order): `seq` is removed from every row and the
 *   envelope carries no `newestSeq`;
 * - a numbered thread: every row carries `seq` (a missing stamp is read from the column) and the envelope carries
 *   `newestSeq` = the server's MAX(seq) now (0 for an empty thread).
 * The rows and the cache are never changed: the gate shapes copies. Read, probed and gated in one synchronous step, so no delivery
 * straddles the walk's flip of the thread. */
/** The reader-side metadata of one stored row. `ownerOnly` is the route's
 * proof (index.ts ownerOnlyTranscript), never a request field. */
export function storedRowReadMetadata(row: unknown, ownerOnly: boolean | undefined, hostRequestId?: string, threadId?: string, viewer?: string, projectReply = false): TrustedRowMetadata {
  const base = storedRowDisplayMetadata(row);
  // A paired profile can read unstamped history through the normal display scan.
  const legacyReader = ownerOnly === true || Boolean(viewer && row && typeof row === "object" && typeof ownValue(row, "senderSubject") !== "string");
  // A door without the owner's proof (a demo pairing) reads its own lines through the same scan; the owner is never shown them as his own.
  const ownLine = viewer === "" && row && typeof row === "object" && ownValue(row, "role") === "user" && ownValue(row, "origin") === "unproven" && ownValue(row, "senderSubject") === "";
  return { ...base, ...(base.authorship === "unknown" && (ownLine || legacyReader && ownerOwnUnstampedRow(row)) ? { authorship: "bot" as const } : {}), hostRequestId, ownerOnly, threadId, projectReply };
}
/** On the owner's own read a user row that carries no origin at all (a call
 * note, a steer recovered after a restart, history from before origins) is
 * shown as the owner's line through the normal display scan (no owner text
 * exemption without a proven origin), never as a bare «redacted» activity row.
 * A row with any origin, a phone share/ask line, a sender or a routine prompt
 * keeps its stored standing. */
function ownerOwnUnstampedRow(row: unknown): boolean {
  if (!row || typeof row !== "object") return false;
  const origin = ownValue(row, "origin");
  return ownValue(row, "role") === "user" && (origin === undefined || origin === null) && ownValue(row, "via") === undefined
    && !ownValue(row, "from") && !ownValue(row, "routineRunPrompt");
}

/** CTXREV H2 A-2 (cause1 r6): whether a stored row is a kept reply hidden from bots (revoke-commit.ts replyHiddenFromBots), for a reader
 * that is not the owner's own surface (index.ts hiddenReplyGate). The owner reads every row, with Forget notes on screen only. */
export type HiddenReply = ((messageId: string) => boolean) | { forgotten: (ids: string[]) => Set<string>; ownChat?: boolean };
/** A row of a turn the owner started (store.ts ownerTurn), stored with his own view. */
export const keepsOwnerView = (row: unknown): boolean => Boolean(row && typeof row === "object" && ownValue(row, "ownerTurn") === true && (ownValue(row, "ownerMasked") === true || ownValue(row, "ownerTool") !== undefined));
/** Whether this row is read as the owner's: the whole thread is, or it is his own chat and the row kept his view (index.ts ownersOwnChat). */
export const ownerRowRead = (row: unknown, ownerOnly: boolean | undefined, hiddenReply?: HiddenReply): boolean =>
  ownerOnly === true || typeof hiddenReply === "object" && hiddenReply.ownChat === true && keepsOwnerView(row);

/** Only on outgoing owner copies. A stored note would itself change what bots read. */
export function annotateForgottenReplies(page: Record<string, unknown>, lookup: (ids: string[]) => Set<string>) {
  const rows = [page.message, ...((page.messages ?? []) as Row[])] as Row[];
  const replies = rows.filter(row => row?.role === "bot" && row.kind === "text" && typeof row.id === "string");
  if (!replies.length) return;
  const forgotten = lookup(replies.map(row => String(row.id)));
  for (const row of replies) if (forgotten.has(String(row.id))) row.withheldFromBots = "forgotten";
}
/** The fields a hidden reply keeps for a reader that is not the owner: where it sits and who wrote it, never its words or attachments. */
const HIDDEN_REPLY_KEYS = "id at seq parentId insertedBefore replyToId role kind turnId turnTerminal sendId responderBotId from".split(" ");
/** CTXREV H2 A-2: a reply whose held context an own privacy revoke withdrew mid-turn (Sean revokekeep: kept for the owner) reaches any other
 * reader (a script's grant, the MCP door, a bot's own shell, a shared export) as the withheld line only. A row with no hide mark passes. */
export function withholdHiddenReply(row: unknown, hidden: HiddenReply | undefined): unknown {
  if (typeof hidden !== "function" || !row || typeof row !== "object") return row;
  const id = ownValue(row, "id");
  if (typeof id !== "string" || ownValue(row, "role") === "user" || !hidden(id)) return row;
  const out: Record<string, unknown> = {};
  for (const key of HIDDEN_REPLY_KEYS) { const value = ownValue(row, key); if (value !== undefined) out[key] = value; }
  return { ...out, kind: "text", text: REPLY_WITHHELD, withheldFromBots: true };
}

/** q1026-h122-transcript (MAIN-RULING :27965): a row sent from another sender context than the reader's is withheld from that reader,
 * and its replies with it (they carry the same value, store.ts withTurnSender). `viewer` undefined is the owner's desktop: every row.
 * A row that recorded no context (written before 1.0.26) stays visible, as older versions showed it (H122 legacy rule,
 * _small/H122-words-never-lost-1026.md:21,:109). Visibility only: nothing is deleted. */
export function senderWithheld(row: unknown, viewer: string | undefined): boolean {
  if (viewer === undefined || !row || typeof row !== "object") return false;
  const sender = ownValue(row, "senderSubject");
  if (typeof sender !== "string" || sender === viewer) return false;
  return viewer !== "" || unsignedReaderLosesSignedTurns();
}

/** THE symmetry decision (q1026-h122-transcript NEXT.md item 4, with MAIN): whether an UNSIGNED reader ("" context) also loses turns sent
 * from the desktop or a signed device. true = symmetric (r3's rule, kept until a MAIN-RULING); false = one-way (only signed readers lose
 * unsigned turns). A ruling for the one-way rule changes this one line, and flips only the TS-UNSIGNED-READER witness group. */
export function unsignedReaderLosesSignedTurns(): boolean {
  return true;
}

/** q1026-h122-transcript (owner design, r7 item 0): the nearest row at or above `id` by parent links that `viewer` is shown, null when
 * none, so a reader's branch stays connected around rows withheld from it and no withheld id leaves the server. An id the store does
 * not hold (or a store that cannot look rows up) stays as it is. */
export function shownAncestor(store: Partial<Pick<Store, "messageById">>, threadId: string, id: unknown, viewer: string | undefined): string | null {
  const seen = new Set<string>();
  for (let at = id; typeof at === "string" && !seen.has(at);) {
    seen.add(at);
    const row = store.messageById?.(threadId, at);
    if (!row || !senderWithheld(row, viewer)) return at;
    at = ownValue(row, "parentId");
  }
  return null;
}

/** The active leaf a filtered reader is handed: the deepest shown row on the real active path (the leaf or its nearest shown
 * ancestor), else the newest shown row of what it is handed, else null. The owner's desktop (no viewer) keeps the real leaf. */
export function shownLeaf(store: Partial<Pick<Store, "messageById">>, threadId: string, leaf: string | null, viewer: string | undefined, rows: readonly unknown[] = []): string | null {
  if (viewer === undefined) return leaf;
  const last = rows[rows.length - 1];
  const newest = last && typeof last === "object" ? ownValue(last, "id") : undefined;
  return shownAncestor(store, threadId, leaf, viewer) ?? (typeof newest === "string" ? newest : null);
}

export function wireThread<B extends { message?: unknown; messages?: readonly unknown[]; openCards?: readonly unknown[] }>(store: SeqStore, threadId: string, body: B, options: { slim?: boolean; legacy?: boolean; ownerOnly?: boolean; hiddenReply?: HiddenReply; viewer?: string } = {}): Gated<B> {
  // r10 (Astra r2 a): a filtered reader's rows are not contiguous numbers (another context's turns are left out), and the renderer
  // drops a numbered page with a gap (src/state/transcript-seq.ts pageIsSound), so a door reads every thread unnumbered (legacy)
  const numbered = !options.legacy && options.viewer === undefined && store.threadNumbered(threadId);
  const slim = options.slim !== false;
  const group = store.groupByThread?.(threadId);
  const projectReply = options.ownerOnly && Boolean(group?.channelProject);
  const ownerHelpers = options.ownerOnly === true && (!group || ownerHelperRoom(group, id => store.bot?.(id)));
  const wire = (stored: unknown): unknown => {
    const row = withholdHiddenReply(stored, options.hiddenReply);
    const safe = sanitizeBotDisplayMessage(row, { ...storedRowReadMetadata(row, ownerRowRead(row, options.ownerOnly, options.hiddenReply), store.displayHostRequestId?.(threadId, row), threadId, options.viewer, projectReply), ownerHelpers });
    if (safe.role === "bot" && safe.kind === "options" && safe.card && typeof safe.card === "object") {
      const outcome = store.displayCardOutcome?.(threadId, row as Message);
      if (outcome) (safe.card as Record<string, unknown>).settledOutcome = outcome;
    }
    const report = options.ownerOnly ? ownerReportOf(store, row) : undefined;
    const shownCard = report === undefined ? undefined : (safe as { routineRun?: { summary?: string } }).routineRun;
    if (shownCard) shownCard.summary = report;
    const shaped = (slim ? slimMessage(safe as unknown as Message) : safe) as Row;
    const { seq, senderSubject: _sender, ...rest } = shaped as Record<string, unknown>;
    if (!numbered) return rest;
    const number = typeof seq === "number" ? seq : typeof rest.id === "string" ? store.messageSeq(threadId, rest.id) : null;
    if (number === null && stored === unstoredLineOf(threadId)) return { ...rest, unstored: true };
    return number === null ? rest : { ...rest, seq: number };
  };
  const { newestSeq: _stale, ...out } = body as B & { newestSeq?: unknown };
  const gated = out as Record<string, unknown>;
  const shown = (row: unknown) => !senderWithheld(row, options.viewer);
  // owner design (r7 item 0): a shown row's parent link, the leaf and the cursor name only rows this reader is shown
  const relink = (row: unknown): unknown => {
    const parentId = options.viewer === undefined || !row || typeof row !== "object" ? undefined : (row as Row).parentId;
    const link = typeof parentId === "string" ? shownAncestor(store, threadId, parentId, options.viewer) : parentId;
    return link === parentId ? row : { ...(row as Row), parentId: link };
  };
  if (body.message !== undefined) gated.message = shown(body.message) ? relink(wire(body.message)) : undefined;
  if (Array.isArray(body.messages)) gated.messages = body.messages.filter(shown).map(wire).map(relink);
  if (typeof options.hiddenReply === "object") annotateForgottenReplies(gated, options.hiddenReply.forgotten);
  if (Array.isArray(body.openCards)) gated.openCards = body.openCards.filter(shown).map(wire).map(relink);
  if (options.viewer !== undefined) {
    const rows = (gated.messages ?? []) as unknown[];
    for (const key of ["activeLeafId", "openCardsLeaf", "olderFrom"] as const) {
      if (typeof gated[key] !== "string") continue;
      const link = key === "olderFrom" ? shownAncestor(store, threadId, gated[key], options.viewer) : shownLeaf(store, threadId, gated[key] as string, options.viewer, rows);
      if (link === null && key !== "activeLeafId") delete gated[key]; else gated[key] = link;
    }
  }
  if (numbered) gated.newestSeq = store.newestSeq(threadId) ?? 0;
  return gated as Gated<B>;
}

/** Whether a request or stream takes open request cards beside its page
 * (`openCards`, `olderFrom`). The 1.0.2 renderer says so (header on every call,
 * query on the event stream), the way it asks for task deltas; an older
 * renderer, the phone and the companion say nothing and are sent the page they
 * always were, with every open card inside it. */
export function takesCardsBeside(headers: IncomingHttpHeaders, query: URLSearchParams): boolean {
  return headers[CARDS_BESIDE_HEADER] === CARDS_BESIDE_VALUE || query.get(CARDS_BESIDE_QUERY) === CARDS_BESIDE_VALUE;
}

/** The page a client opens a thread on. A client that takes cards beside its
 * page gets at least `limit` of the newest rows, reaching back far enough to
 * hold the active branch head (up to BRANCH_HEAD_PAGE_CAP rows); a head further
 * back than that (another fork grew past it) gets the head's own branch, read by
 * parent links (Store.branchPage): the client renders the SELECTED branch from
 * what it holds, never the newest fork's rows in its place. Open request cards
 * older than the page travel beside it, so one old unanswered card never
 * inflates a switch. Any other client gets the page it always got: at least
 * `limit` rows and, within BRANCH_HEAD_PAGE_CAP, every open card and the branch head inside them. Zero stays
 * zero: that caller asked for settings, not a transcript. Either way a page
 * is at most max(limit, BRANCH_HEAD_PAGE_CAP) rows. */
export function transcriptPage(store: TranscriptStore, threadId: string, limit: number, beside: boolean, viewer?: string): { messages: Message[]; hasMore: boolean; activeLeafId: string | null; olderFrom?: string | null; branch?: true } {
  const page = storedPage(store, threadId, limit, beside);
  return shownPage(store, threadId, page, limit, viewer);
}

/** q1026-h122-transcript r8 (Astra r7 H1): a filtered reader's page is cut AFTER the sender filter. It holds every shown row of the
 * stored page plus older shown rows up to `limit`, `hasMore` only when an older SHOWN row exists, and a branch cursor (`olderFrom`)
 * naming the newest shown row left out, so a page of withheld rows never hands a reader 0 rows with no way back and no page size,
 * hasMore or cursor counts a withheld row. The scan back reads only as far as the next shown row past `limit` (to the thread's start
 * when none). The owner's desktop (no viewer) and a zero limit keep the stored page. */
export function shownPage<P extends { messages: Message[]; hasMore: boolean; olderFrom?: string | null; branch?: true }>(store: Pick<TranscriptStore, "messagePage" | "branchPage">, threadId: string, page: P, limit: number, viewer: string | undefined): P {
  if (viewer === undefined || limit <= 0) return page;
  const shown = (rows: readonly Message[]) => rows.filter(row => !senderWithheld(row, viewer));
  const held = shown(page.messages);
  const need = Math.max(0, limit - held.length);
  const branch = "olderFrom" in page;
  let chunk = Math.max(limit, SHOWN_SCAN_CHUNK), read = 0;
  let older: Message[] = [];
  let oldest = page.messages[0]?.id, more = branch ? Boolean(page.olderFrom) : page.hasMore, from = page.olderFrom ?? null;
  // a full flat page only looks one chunk further for an older shown row (hasMore; its next page back is read by the oldest row it holds);
  // a short page, or a branch page (whose cursor must name a shown row), reads back until it is full or at the start, in chunks that
  // double (up to SHOWN_SCAN_CHUNK_MAX) so a long run of withheld rows is a few reads, not one per 200 rows
  while (older.length <= need && more && (need > 0 || branch || read < SHOWN_SCAN_CHUNK)) {
    const next = branch ? (from ? store.branchPage(threadId, chunk, from) : null) : (oldest ? store.messagePage(threadId, chunk, oldest) : null);
    if (!next?.messages.length) { more = false; break; }
    older = [...shown(next.messages), ...older].slice(-(need + 1));
    read += next.messages.length;
    chunk = Math.min(chunk * 2, SHOWN_SCAN_CHUNK_MAX);
    oldest = next.messages[0]!.id;
    from = (next as { olderFrom?: string | null }).olderFrom ?? null;
    more = branch ? Boolean(from) : next.hasMore;
  }
  // past a full flat page's one-chunk look with older rows left, hasMore stays as stored (true): the next page back reads on from there
  const hasMore = older.length > need || more;
  const out = { ...page, messages: [...(need ? older.slice(-need) : []), ...held], hasMore };
  if (branch) {
    const cursor = hasMore ? older[older.length - need - 1]?.id : undefined;
    if (cursor) out.olderFrom = cursor; else delete out.olderFrom;
  }
  return out;
}

/** How many stored rows shownPage's first step back reads, and the most one step reads. */
const SHOWN_SCAN_CHUNK = 200, SHOWN_SCAN_CHUNK_MAX = 6400;

function storedPage(store: TranscriptStore, threadId: string, limit: number, beside: boolean): { messages: Message[]; hasMore: boolean; activeLeafId: string | null; olderFrom?: string | null; branch?: true } {
  // Every client's page stops at BRANCH_HEAD_PAGE_CAP rows past `limit`: one stale open card (or a head) 10,000 rows back must not make a phone page
  // 10,000 rows. A card or head older than that is reached by paging back (`before`), which is how a client without cards-beside already scrolls.
  if (!beside) return store.messagePage(threadId, limit > 0 ? Math.max(limit, Math.min(store.newestPageSpan(threadId), BRANCH_HEAD_PAGE_CAP)) : limit)!;
  const span = limit > 0 ? store.branchHeadSpan(threadId) : 0;
  // a branch page is in parent-link order, not number order: it goes out legacy (wirePage)
  return span > BRANCH_HEAD_PAGE_CAP ? { ...store.branchPage(threadId, limit)!, branch: true } : store.messagePage(threadId, Math.max(limit, span))!;
}

/** The farthest a newest page stretches back for the branch head. */
const BRANCH_HEAD_PAGE_CAP = 500;

/** The rows of a page as sent, with the cards beside it and the cursor to page
 * back by when the page is a branch page. */
export function wirePage(store: TranscriptStore, threadId: string, page: ReturnType<typeof transcriptPage>, beside: boolean, bound = false, ownerOnly = false, hiddenReply?: HiddenReply, viewer?: string) {
  return wireThread(store, threadId, {
    messages: page.messages as Message[],
    ...(beside ? pageOpenCards(store, threadId, page.messages) : {}),
    // The branch head the cards were worked out for: a conversation that
    // branches binds them to it (a room does not branch).
    ...(beside && bound && page.activeLeafId ? { openCardsLeaf: page.activeLeafId } : {}),
    ...(beside && page.olderFrom ? { olderFrom: page.olderFrom } : {}),
    hasMore: page.hasMore,
    activeLeafId: page.activeLeafId,
  }, { legacy: page.branch, ownerOnly, hiddenReply, viewer });
}

/** `openCards` for a frame, left out when the page already holds every open card. */
function pageOpenCards(store: TranscriptStore, threadId: string, page: readonly { id?: unknown }[]): { openCards?: Message[]; openCardsPending?: true } {
  const { cards, pending } = store.openCardsOutsideStatus ? store.openCardsOutsideStatus(threadId, page) : { cards: store.openCardsOutside(threadId, page), pending: false };
  // `openCardsPending`: the upgrade has not indexed this thread yet, so older open cards may be missing; a client keeps the cards it holds and asks again when told.
  return { ...(cards.length ? { openCards: cards } : {}), ...(pending ? { openCardsPending: true as const } : {}) };
}

