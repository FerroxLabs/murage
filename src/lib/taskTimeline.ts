import { hostStoppedReason } from "../../shared/host-stop.ts";
import { loopNoticeDisplayName } from "../../shared/loop-notice.ts";
import { sendNoticeDisplayName } from "../../shared/send-notice.ts";
import { FOLDER_TRUST_PROCESS_NAME, folderTrustDisplayName } from "../../shared/folder-trust.ts";
import { browserUnavailableDisplayName } from "../../shared/browser-unavailable.ts";
import { browserNoteDisplayName } from "../../shared/browser-note.ts";
import { imagesLeftOutDisplayName } from "../../shared/images-left-out.ts";
import { imagesNotSentDisplayName } from "../../shared/turn-image-note.ts";
import { notRunSentence } from "../../shared/message-visibility.ts";

/** The persisted message fields this pure projection needs. Keeping this
 * structural avoids pulling the renderer's TSX store into server tests. */
export interface TimelineMessage {
  murageLine?: true;
  from?: { botId: string; name: string };
  folderPrompt?: unknown;
  id: string;
  role: "bot" | "user";
  kind: "text" | "options" | "activity" | "screen" | "connector" | "mcpSignIn" | "secret" | "routine.run" | "goal.run";
  text?: string;
  /** unrecorded (1.0.18 U6 E15): the turn ended with the step still open, so it has no recorded end. */
  tool?: { name: string; ok?: boolean; unrecorded?: boolean; notRun?: true; notRunFile?: string };
  png?: string;
  at: number;
}

export interface TimelineEvent {
  id: string;
  at: number;
  label: string;
  state: "running" | "complete" | "failed" | "observed" | "unrecorded";
  kind: "task" | "tool" | "screen" | "result";
}

/** Turn an already-persisted transcript into a compact, honest timeline. It
 * deliberately derives only from events the harness has recorded — this UI
 * never guesses that an action or result happened. */
export function timelineEvents(messages: TimelineMessage[]): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  let sawUserInput = false;
  for (const message of messages) {
    if (message.kind === "text" && message.role === "user" && message.text?.trim()) {
      events.push({
        id: message.id,
        at: message.at,
        label: sawUserInput ? "User input" : "Task started",
        state: "observed",
        kind: "task",
      });
      sawUserInput = true;
    } else if (message.kind === "activity" && message.tool) {
      // says what the Mac is doing while it lasts; not a step of the task
      if (message.folderPrompt || message.tool.name === FOLDER_TRUST_PROCESS_NAME) continue;
      // a host stop is neither a tool run nor a failure: the harness observed
      // the turn end, and says why — the neutral dot, never the red one
      const stoppedReason = hostStoppedReason(message.tool.name);
      if (stoppedReason) {
        events.push({ id: message.id, at: message.at, label: `Stopped: ${stoppedReason}`, state: "observed", kind: "tool" });
        continue;
      }
      const sendNotice = sendNoticeDisplayName(message.tool.name) ?? loopNoticeDisplayName(message.tool.name);
      if (sendNotice) {
        events.push({ id: message.id, at: message.at, label: sendNotice, state: "observed", kind: "tool" });
        continue;
      }
      // a folder-trust notice is observed the same way: not a run, not a failure
      const trustNotice = folderTrustDisplayName(message.tool.name) ?? browserUnavailableDisplayName(message.tool.name) ?? browserNoteDisplayName(message, message.from?.name ?? "This bot") ?? imagesLeftOutDisplayName(message.tool.name, "This bot") ?? imagesNotSentDisplayName(message.tool.name);
      if (trustNotice) {
        events.push({ id: message.id, at: message.at, label: trustNotice, state: "observed", kind: "tool" });
        continue;
      }
      // a step the engine never ran: the chat's own words for it (ActivityChip), neither done nor failed
      if (message.tool.notRun) {
        events.push({ id: message.id, at: message.at, label: notRunSentence(message.tool.notRunFile), state: "observed", kind: "tool" });
        continue;
      }
      const failed = message.tool.ok === false || message.tool.name.startsWith("error:");
      events.push({
        id: message.id,
        at: message.at,
        label: failed ? message.tool.name.replace(/^error:\s*/i, "") : message.tool.name,
        // An activity is appended at tool start and patched with its outcome.
        // Until that patch arrives, do not imply that the action succeeded.
        // 1.0.18 U6 E15: an open step whose turn has ended is "No result", never running; only the mark says so, so a
        // live step (no mark) keeps "running".
        state: failed ? "failed" : message.tool.ok === true ? "complete" : message.tool.unrecorded === true ? "unrecorded" : "running",
        kind: "tool",
      });
    } else if (message.kind === "screen") {
      events.push({ id: message.id, at: message.at, label: "Screen observed", state: "observed", kind: "screen" });
    } else if (message.kind === "text" && message.role === "bot" && message.text?.trim()) {
      events.push({ id: message.id, at: message.at, label: "Response recorded", state: "complete", kind: "result" });
    }
  }
  return events;
}
