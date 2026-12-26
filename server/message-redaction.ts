// Message redaction adapted from OpenMausBot (Apache-2.0, see NOTICE).
import { createHash } from "node:crypto";
import { renderMurageTools, NEUTRAL_TOOL_SURFACE } from "./murage-tool-surface.ts";
import { redactSecretsForCard, redactSecretsInText } from "./redact.ts";
import { checkStoredRow } from "./stored-row-check.ts";
import { ownerTextFor, ownerToolFor, sanitizeDisplayTextUnit } from "./transcript-page.ts";
import type { Message } from "./store.ts";

/** Everything the BOT authored is scrubbed of content-shaped secrets before
 * it is stored: its reply text, a tool title (an ACP engine's title can be
 * the whole command line), a permission card's summary. What the user typed
 * is theirs and stays as typed. Stored, not just displayed: the transcript
 * is replayed into every rebuild, and a leaked key would otherwise be
 * permanent. */
/** U4 S3: a stored row passes checkStoredRow (server/stored-row-check.ts) at the one decoder and encoder (transcript-seq.ts), so every
 * mdb read is already checked. It is called here only where a row is built or patched in memory, so the copy in memory equals the
 * stored copy. */
/** A removal row keeps what the guard cut from a bot's reply: bot-authored,
 * so it is redacted and bounded wherever it is written. */
export function boundRemovedText<T extends Partial<Message>>(message: T): T {
  return typeof message.removedText === "string" ? { ...message, removedText: redactSecretsInText(message.removedText).slice(0, 4096) } : message;
}

export function redactBotAuthored<T extends Omit<Message, "id" | "at"> & { at?: number }>(message: T): T {
  message = checkStoredRow(message);
  if (message.role !== "bot") {
    message = boundRemovedText(message);
    return typeof message.text === "string" ? { ...message, text: renderMurageTools(message.text, NEUTRAL_TOOL_SURFACE, { agents: "agents", memory: "murage-memory", phone: "phone", browser: "browser" }) } : message;
  }
  const out = { ...message };
  // Display fields form one unit before any leaf is shortened or rewritten.
  // Approval grants, provider questions/options and tool arguments remain
  // the original execution record; wireThread projects those on reads.
  const textFields: Array<{ target: Record<string, unknown>; key: string; text: string }> = [];
  const take = (target: Record<string, unknown>, keys: readonly string[]) => {
    for (const key of keys) if (typeof target[key] === "string") textFields.push({ target, key, text: target[key] as string });
  };
  take(out as Record<string, unknown>, ["text", "removedText"]);
  const displayFields = {
    tool: ["name", "summary", "spoken", "errorDetails", "doneWhen", "notRunFile"],
    card: ["title", "subtitle", "summary", "held", "wants", "pushBody"],
    routineRun: ["routineName", "summary", "error", "nextStep"],
    goalRun: ["goal", "coordinatorName", "detail"],
    connector: ["label", "description", "error"],
    secret: ["label", "description", "placeholder", "error"],
    mcpSignIn: ["name", "host", "bot", "title", "body", "phone", "error"],
  } as const;
  for (const [key, fields] of Object.entries(displayFields)) {
    const value = (out as Record<string, unknown>)[key];
    if (value && typeof value === "object") {
      const copy = { ...value } as Record<string, unknown>;
      (out as Record<string, unknown>)[key] = copy;
      take(copy, fields);
      // q1026-ownerverb H1: a tool row's action names the tool by the engine's title (reply-action-guard.ts startedToolAction); it is
      // scrubbed with the chip's name, so a command that prints a credential never reaches the stored row script grants and exports read
      if (key === "tool" && copy.action && typeof copy.action === "object") take(copy.action = { ...copy.action as object }, ["name"]);
    }
  }
  // A reply holding one inline «redacted …» span (the turn policy's own
  // redaction) is stored with that span, not as a bare marker for the whole row.
  const safe = sanitizeDisplayTextUnit(textFields.map(field => field.text), undefined, { markerStays: true });
  textFields.forEach((field, i) => { field.target[field.key] = safe[i]; });
  // The unit has already crossed the shared mask on its original bytes.
  // Re-masking a generated marker can turn a scalar label into a wrapped
  // label and swallow diagnostic prose. Only format and bound fields here.
  if (typeof out.text === "string") out.text = renderMurageTools(out.text, NEUTRAL_TOOL_SURFACE, { agents: "agents", memory: "murage-memory", phone: "phone", browser: "browser" });
  // q1023-ownershow: `text` stays the strict form every reader of a stored row takes (search, recall, quotes, summaries, memory,
  // rebuilds). A reply built under the owner mask also keeps the owner's own view (redact.ts redactOwnerZone: `token: D-4821` shown),
  // bound to the exact strict text it belongs to; only the owner's own read and live frame use it (transcript-page.ts ownerTextOf)
  delete out.ownerRaw;
  delete out.ownerShown;
  delete out.ownerExport;
  out.ownerText = ownerTextFor(out, message.ownerShown ?? message.text, message.ownerRaw);
  if (out.ownerText === undefined) delete out.ownerText;
  else if (message.ownerExport === true && out.ownerText.raw !== undefined) out.ownerText = { ...out.ownerText, export: true };
  if (typeof out.removedText === "string") out.removedText = out.removedText.slice(0, 4096);
  if (out.tool?.errorDetails) out.tool.errorDetails = out.tool.errorDetails.slice(0, 4096);
  // q1026-ownerverb H1 (MAIN-RULING 2026-12-17T15:39:49Z): `tool` stays the strict form every reader takes; the owner's own tool or
  // error row also keeps its fields as written, bound to the strict field each stands for (transcript-page.ts ownerToolOf)
  delete out.ownerToolRaw;
  out.ownerTool = ownerToolFor(out.tool, message.ownerToolRaw, message.ownerTool);
  if (out.ownerTool === undefined) delete out.ownerTool;
  if (out.card) {
    const card = { ...out.card };
    // A connected-app card's rows carry the arguments the bot proposed
    // (1.0.4, 09-3): kept with the card, so scrubbed like its summary.
    const grantCard = card as { grantRequest?: { rows?: unknown } };
    if (grantCard.grantRequest && Array.isArray(grantCard.grantRequest.rows)) {
      grantCard.grantRequest = {
        ...grantCard.grantRequest,
        rows: grantCard.grantRequest.rows.map((row) => row && typeof row === "object" && "arguments" in row ? { ...row, arguments: redactSecretsForCard((row as { arguments: unknown }).arguments) } : row),
      };
    }
    // Routine definitions are executable bot-authored text stored behind the
    // visible summary. Scrub the durable payload too so nesting it on a card
    // cannot bypass the transcript's secret-redaction boundary.
    if (card.routineRequest?.kind === "webhook") {
      const operation = card.routineRequest.operation;
      card.routineRequest = {
        ...card.routineRequest,
        operation: operation.action === "create"
          ? { ...operation, webhook: { ...operation.webhook, name: redactSecretsInText(operation.webhook.name), prompt: redactSecretsInText(operation.webhook.prompt) } }
          : operation.action === "update"
            ? {
                ...operation,
                changes: {
                  ...operation.changes,
                  ...(typeof operation.changes.name === "string" ? { name: redactSecretsInText(operation.changes.name) } : {}),
                  ...(typeof operation.changes.prompt === "string" ? { prompt: redactSecretsInText(operation.changes.prompt) } : {}),
                },
              }
            : { ...operation },
      };
    } else if (card.routineRequest) {
      const operation = card.routineRequest.operation;
      card.routineRequest = {
        ...card.routineRequest,
        operation: operation.action === "create"
          ? {
              ...operation,
              routine: {
                ...operation.routine,
                name: redactSecretsInText(operation.routine.name),
                instructions: redactSecretsInText(operation.routine.instructions),
              },
            }
          : operation.action === "update"
            ? {
                ...operation,
                changes: {
                  ...operation.changes,
                  ...(typeof operation.changes.name === "string"
                    ? { name: redactSecretsInText(operation.changes.name) }
                    : {}),
                  ...(typeof operation.changes.instructions === "string"
                    ? { instructions: redactSecretsInText(operation.changes.instructions) }
                    : {}),
                },
              }
            : { ...operation },
      };
    }
    if (card.skillRequest) {
      const originalPreview = card.skillRequest.preview;
      const preview = originalPreview === undefined
        ? undefined
        : redactSecretsInText(originalPreview);
      // Current skill proposals are scrubbed before staging and their digest
      // binds the card to the exact SKILL.md bytes that apply will install.
      // Keep that binding only when this store-wide safety pass is a no-op and
      // the supplied digest already matches the persisted preview. A caller
      // that bypassed staging (or an older malformed card) is therefore
      // safely deny-only instead of showing one document and approving
      // another.
      const previewSha256 = preview !== undefined && preview === originalPreview
        ? createHash("sha256").update(preview).digest("hex")
        : undefined;
      const sha256 = card.skillRequest.sha256 !== undefined
        && (card.skillRequest.sha256 === previewSha256
          || ["turn_on", "turn_off", "delete"].includes(card.skillRequest.action) && originalPreview === undefined && /^[a-f0-9]{64}$/.test(card.skillRequest.sha256))
        ? card.skillRequest.sha256
        : undefined;
      card.skillRequest = {
        ...card.skillRequest,
        ...(card.skillRequest.gist !== undefined ? { gist: redactSecretsInText(card.skillRequest.gist) } : {}),
        ...(card.skillRequest.source !== undefined ? { source: redactSecretsInText(card.skillRequest.source) } : {}),
        ...(originalPreview !== undefined ? { preview } : {}),
        ...(card.skillRequest.sha256 !== undefined ? { sha256 } : {}),
        ...(card.skillRequest.warnings !== undefined ? { warnings: card.skillRequest.warnings.map(warning => redactSecretsInText(warning)) } : {}),
      };
    }
    out.card = card;
  }
  return out;
}

/** A patch is also a write boundary. Keep owner originals untouched while
 * applying the same display-only field policy to loaded and unloaded bots. */
export function redactBotPatch<T extends Message>(message: T): T {
  return message.role === "bot" ? redactBotAuthored(message) : boundRemovedText(checkStoredRow(message));
}
