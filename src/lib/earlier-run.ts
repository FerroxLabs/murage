// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A message that waits behind an earlier run whose end nobody reported (SPEC projects-cards-1, section 3). The server says whether one
// does (GET), and looks again when asked (POST); neither sends anything. The chat's own queue sends the message, once.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { attachmentBasename, fileAttachment, splitTranscriptAttachments, type Attachment } from "./composer-attachments";

export type EarlierRunView = "waiting" | "checking" | "still" | "stopping" | "failed" | "changed";
export interface WaitingMessage { queueId: string; sendId?: string; text: string }

const LOOK_MS = 3_000;
/** No answer by then is "couldn't check". */
export const EARLIER_RUN_ANSWER_MS = 10_000;

// How a message that waited got away, by its send id: the small line under it in the chat. This window's memory only.
const sent = new Map<string, "ended" | "stopped">();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function note(sendId: string, how: "ended" | "stopped"): void {
  if (sent.get(sendId) === how) return;
  sent.set(sendId, how);
  if (sent.size > 50) sent.delete(sent.keys().next().value!);
  for (const listener of listeners) listener();
}
function forget(sendId: string | undefined): void {
  if (sendId && sent.delete(sendId)) for (const listener of listeners) listener();
}
/** The line under the message, once it is in the chat. */
export function useEarlierRunLine(sendId: string | undefined): string | undefined {
  const read = () => (sendId ? sent.get(sendId) : undefined);
  const how = useSyncExternalStore(subscribe, read, read);
  return how && t(how === "stopped" ? "composer.earlier.stopped" : "composer.earlier.worked");
}

const within = (path: string, init: { method: string; body?: string }) => {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), EARLIER_RUN_ANSWER_MS);
  // A request that ignores its signal must not hold the answer either.
  const late = new Promise<never>((_resolve, reject) => stop.signal.addEventListener("abort", () => reject(new Error("no answer")), { once: true }));
  return Promise.race([api(path, { ...init, signal: stop.signal }), late]).finally(() => clearTimeout(timer));
};

/** `messages`: the chat's messages that wait for a turn, in order. `answerOpen`: the answer to a card may wait too; it is no message, so only
 *  the server's look says whether it does, and it is asked until none is left. `view` is null while nothing is to be said. */
export function useEarlierRun(botId: string | undefined, threadId: string, messages: readonly WaitingMessage[], answerOpen = false) {
  const answers = useRef<readonly string[]>([]);
  const [shown, setShown] = useState<{ threadId: string; view: EarlierRunView } | null>(null);
  const view = shown?.threadId === threadId && (messages.length || answers.current.length) ? shown.view : null;
  const live = useRef({ threadId, messages, view });
  live.current = { threadId, messages, view };
  const named = messages.length > 0, waits = Boolean(botId) && (named || answerOpen);
  const path = `/api/bots/${botId}/earlier-run`;

  useEffect(() => {
    if (!waits) { setShown(null); return; }
    let over = false, seen = 0, timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      let waiting: boolean | undefined;
      if (!document.hidden) {
        try {
          const said = await within(`${path}?threadId=${encodeURIComponent(threadId)}`, { method: "GET" });
          if (over) return;
          waiting = said?.waiting === true;
          answers.current = Array.isArray(said?.answers) ? said.answers : [];
          if (!named && !answers.current.length) { setShown(null); return; } // nothing waits here
        }
        catch (error) { if ((error as { status?: number }).status === 404) return; } // an older Murage has no such answer
      }
      if (over) return;
      // Twice in a row: an engine that is just closing is no earlier run that got stuck.
      if (waiting === true && ++seen >= 2) setShown((prev) => (prev?.threadId === threadId ? prev : { threadId, view: "waiting" }));
      if (waiting === false) { seen = 0; setShown(null); }
      timer = setTimeout(() => void look(), LOOK_MS);
    };
    timer = setTimeout(() => void look(), LOOK_MS / 2);
    return () => { over = true; clearTimeout(timer); };
  }, [waits, named, path, threadId]);

  // One line, under the last of them.
  const last = messages.at(-1)?.sendId;
  const how = useRef<"ended" | "stopped">("ended");
  const noted = useRef<string | undefined>(undefined);
  useEffect(() => { how.current = "ended"; }, [threadId, waits]);
  useEffect(() => {
    if (!view || !last) return;
    if (noted.current !== last && live.current.messages.some((one) => one.sendId === noted.current)) forget(noted.current);
    noted.current = last;
    note(last, how.current);
  }, [view, last]);

  // An answer counts only for the press it belongs to.
  const press = useRef(0);
  const begin = useCallback((next: EarlierRunView) => {
    const mine = ++press.current;
    live.current.view = next; // a second press may come before the next drawing
    setShown({ threadId, view: next });
    const answer = (then: EarlierRunView) => {
      if (press.current === mine) setShown((prev) => (prev?.threadId === threadId && prev.view === next ? { threadId, view: then } : prev));
    };
    // The request and the wait for the message to leave share one deadline.
    setTimeout(() => answer("failed"), EARLIER_RUN_ANSWER_MS);
    return answer;
  }, [threadId]);
  const checkedIds = useRef<string[]>([]);
  const check = useCallback(async () => {
    if (live.current.view !== "waiting" && live.current.view !== "failed" && live.current.view !== "changed") return;
    checkedIds.current = [...live.current.messages.map(one => one.queueId), ...answers.current];
    const answer = begin("checking");
    const state = await within(path, { method: "POST", body: JSON.stringify({ threadId }) }).then((body) => body?.state, () => undefined);
    // "ended": the message leaves by itself, and the card with it
    if (state !== "ended") answer(state === "running" ? "still" : "failed");
  }, [path, threadId, begin]);
  /** The approved Stop. It names the messages that stay in line, so it ends the run and not them. */
  const stop = useCallback(async () => {
    if (live.current.view !== "still") return;
    const queueIds = checkedIds.current;
    if (!queueIds.length) return; // an empty list would stop what waits as well
    const answer = begin("stopping"), id = live.current.messages.at(-1)?.sendId;
    const result = await within(`/api/bots/${botId}/interrupt`, { method: "POST", body: JSON.stringify({ threadId, queueIds: [...new Set(queueIds)] }) }).catch(() => undefined);
    if (result?.ok !== true || result.unconfirmed || result.stopped === false) { answer(result?.stopped === false ? "changed" : "failed"); return; }
    if (id) {
      if (live.current.threadId === threadId && live.current.messages.some((one) => one.sendId === id)) how.current = "stopped";
      note(id, "stopped");
    }
  }, [botId, threadId, begin]);
  return { view, check, stop };
}

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
/** A waiting message as it stood in the message box: its words, and its files as attachments again. */
export function asDraft(text: string): { words: string; attachments: Attachment[] } {
  const { display, images, files } = splitTranscriptAttachments(text, { hidePasteWrappers: true });
  return { words: display, attachments: [
    ...images.map((path): Attachment => ({ ...fileAttachment(attachmentBasename(path), path, 0), kind: "image", mime: MIME[path.split(".").pop()!.toLowerCase()] ?? "image/png" })),
    ...files.map((file) => fileAttachment(file.name, file.path, 0)),
  ] };
}
