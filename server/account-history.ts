// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { localEngineLabel, LOCAL_ENGINE_LABELS } from "../shared/local-models.ts";
import { engineChangedLine } from "../shared/chat-engine-notes.ts";
import { backupRefusalLine } from "./limit-backup-gate.ts";
import { billingLabel, limitBillingRead } from "./limit-backup.ts";
import { channelReplyPacks } from "./channels/reply-text.ts";
import { TEAM_INCIDENT_REPORT_HEADER } from "./team-incidents.ts";
import type { RoutineRun } from "./routines.ts";
import type { Message } from "./store.ts";

const localizedLimits = [...new Set(Object.values(channelReplyPacks).flatMap(pack =>
  [pack["channelReply.routineLimit"], pack["channelReply.routineLimitStopped"],
    pack["channelReply.limitLater"], pack["channelReply.limitUntil"]]))]
  .flatMap(template => {
    const [prefix, tail] = template?.split("{engine}") ?? [];
    if (prefix === undefined || !tail) return [];
    const [afterEngine, afterTime] = tail.split("{time}");
    return afterEngine ? [{ prefix, afterEngine, afterTime }] : [];
  });

// Older host notices interpolated the account name, sometimes twice. A rename or deletion makes a lookup by name unsafe.
function neutralLine(line: string, engine: string): string {
  if (typeof line !== "string") return line;
  const prefix = line.startsWith("error: ") ? "error: " : "";
  const text = line.slice(prefix.length);
  if (text.startsWith("Engine changed: ") && text.includes(". The record carries over."))
    return prefix + engineChangedLine(engine);
  if (text.endsWith(" took over until it resets") && text.includes(" hit its limit; "))
    return prefix + engine + " hit its limit; Account 2 took over until it resets";
  if (text.includes(" shares a limit with ") && text.endsWith("Pick an engine with its own limit."))
    return prefix + backupRefusalLine("billing", "Account 2", engine);
  if (text.includes(" needs you to sign in again, so Murage did not send your message again."))
    return prefix + engine + " needs you to sign in again, so Murage did not send your message again. Sign in to " + engine + " in Settings, then send it again.";
  for (const { prefix: beforeEngine, afterEngine, afterTime } of localizedLimits) {
    if (!text.startsWith(beforeEngine) || !text.endsWith(afterTime ?? afterEngine)) continue;
    const end = afterTime === undefined ? text.length - afterEngine.length : text.lastIndexOf(afterEngine);
    if (end > beforeEngine.length) return prefix + beforeEngine + engine + text.slice(end);
  }
  const match = /^(.{1,160})( (?:is (?:still )?at its (?:own )?limit\b|finished without a reply, an image or a tool result|closed(?: \([^)]*\))? before it (?:finished its reply|got your message)|stopped because (?:a connected app|this conversation's memory|Murage closed)|is hidden in Settings, so it did not take over|is no longer set up, so it did not take over|cannot run right now, so it did not take over|is busy right now\. Your message is kept|keeps turning this request down\. Your message is kept).*)$/s.exec(text);
  return match && !Object.values(LOCAL_ENGINE_LABELS).includes(match[1]) ? prefix + engine + match[2] : line;
}

// A legacy diagnostic can repeat the account name on a later line.
function neutralLines(text: string, engine: string): string {
  return typeof text === "string" && text.includes("\n")
    ? text.split("\n").map(line => neutralLine(line, engine)).join("\n")
    : neutralLine(text, engine);
}

function neutralIncidentLine(line: string, engine: string): string {
  const match = /^(.*?'s scheduled routine(?: ".*?")?(?: in the room ".*?")? failed: ".*?: )(.+)("\.?)$/.exec(line);
  if (!match) return line;
  const [, before, error, after] = match;
  const shown = neutralLine(error, engine);
  if (shown !== error) return before + shown + after;
  // The writer folds long diagnostics to 240 characters, so a saved translation can end mid-sentence.
  for (const { prefix, afterEngine, afterTime } of localizedLimits) {
    if (afterTime !== undefined) continue;
    const at = error.lastIndexOf(afterEngine.slice(0, 12));
    if (at <= prefix.length) continue;
    const tail = error.slice(at);
    if (tail === afterEngine || (tail.endsWith("…") && afterEngine.startsWith(tail.slice(0, -1)))) {
      return before + prefix + engine + tail + after;
    }
  }
  return line;
}

export function neutralRoutineDiagnostics<T extends Pick<RoutineRun, "error" | "attention" | "limitWait">>(run: T, engine = "This engine"): T {
  // A legacy account label could span multiple lines within the diagnostic.
  const error = run.error ? neutralLine(run.error, engine) : run.error;
  // A limit notice can outlive its wait: a retry starts or a channel run ends without clearing it.
  const attention = run.limitWait && run.attention ? neutralLine(run.attention, engine) : run.attention;
  if (error === run.error && attention === run.attention) return run;
  return { ...run, ...(error !== run.error && { error }), ...(attention !== run.attention && { attention }) };
}

/** Apply to a display copy, never the saved action or its answer. Exports also pass here on a private desktop. */
export function neutralAccountHistory(row: Message, ownerOnly = false): Message {
  if (row.role === "user" && !row.origin && row.kind === "text" && typeof row.text === "string" && row.text.startsWith(TEAM_INCIDENT_REPORT_HEADER + "\n")) {
    const [header, failure = "", ...rest] = row.text.split("\n");
    const shown = neutralIncidentLine(failure, "This engine");
    if (shown !== failure) return { ...row, text: [header, shown, ...rest].join("\n") };
  }
  if (row.role !== "bot") return row;
  let result = row;
  if (row.engine) {
    const { instanceId, driverKind, model, connectionId, capabilityHash, asked } = row.engine;
    result = { ...row, engine: { instanceId, driverKind, model, connectionId, capabilityHash, ...(asked && { asked: { model: asked.model } }) } };
  }
  const engine = row.engine?.driverKind ? localEngineLabel(row.engine.driverKind) : "This engine";
  if (row.kind === "routine.run" && row.routineRun) {
    const routineRun = neutralRoutineDiagnostics(row.routineRun, engine);
    if (routineRun !== row.routineRun) result = { ...result, routineRun };
  }
  if (row.murageLine && row.kind === "text" && typeof row.text === "string" && row.text.startsWith("Engine changed: "))
    result = { ...result, text: neutralLine(row.text, engine) };
  if (row.kind === "activity" && row.tool) {
    const tool = row.tool;
    const name = row.murageLine && typeof tool.name === "string" && tool.name.startsWith("Incident: ")
      ? neutralIncidentLine(tool.name, engine)
      : neutralLines(tool.name, engine);
    const errorDetails = tool.errorDetails && neutralLines(tool.errorDetails, engine);
    if (name !== tool.name || errorDetails !== tool.errorDetails || tool.busy) {
      result = { ...result, ...(row.text === tool.name && { text: name }), tool: { ...tool, name, errorDetails,
        ...(tool.busy && { busy: { ...tool.busy, engine: (!ownerOnly && tool.busy.engine === "«redacted»") || Object.values(LOCAL_ENGINE_LABELS).includes(tool.busy.engine) ? tool.busy.engine : engine } }) } };
    }
  }
  const card = row.card;
  if (card?.outsideEngine) result = { ...result, card: { ...card, outsideEngine: { ...card.outsideEngine, name: localEngineLabel(card.outsideEngine.driver) } } };
  if (card?.tool === "murage_limit_offer" && Array.isArray(card.limitOffer?.choices) && Array.isArray(card.options)) {
    const read = limitBillingRead.get(row.id);
    const choices = card.limitOffer.choices.map((choice, index) => {
      const now = read?.[index];
      if (now) return { ...choice, billing: now, label: `Account ${index + 1} (${billingLabel(now)})` };
      const suffix = typeof choice?.label === "string" && / \((?:your plan|your key|Flux credit|billing unknown)\)$/.exec(choice.label);
      return { ...choice, label: `Account ${index + 1}${suffix ? suffix[0] : ""}` };
    });
    const options = card.options.map((option, i) => choices[i]?.label ?? option);
    if (row.limitApplication?.answer) {
      const { answer } = row.limitApplication;
      const choice = choices[card.options.indexOf(answer.choice.label)];
      result = { ...result, limitApplication: choice ? { ...row.limitApplication, answer: { ...answer, choice } } : undefined };
    }
    const answered = card.answered && (options[card.options.indexOf(card.answered)] ?? "Answered");
    result = { ...result, card: { ...card, title: neutralLines(card.title, engine), options, answered, limitOffer: { ...card.limitOffer, choices } } };
  }
  return result;
}
