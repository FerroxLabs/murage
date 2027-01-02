import { chatsEligible, type ChatsGen } from "./chats-gen";
// Landing on a message: after a search hit, scroll the row into view and
// flash it. The wrapper carrying data-mid is the transcript row itself, or a
// `display: contents` step inside a run; its last child (the bubble or chip,
// after any day separator) is what gets scrolled and highlighted. The
// enclosing `.transcript-row` is marked `data-flash` for the flash, so a seen
// row's paint containment does not clip the ring (styles.css).
import { useEffect } from "react";
import { api, roomAnswer, useStore, type Action, type AppState } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { requestPage } from "@/state/page-intent";
import type { SearchHit } from "@/lib/search-hit";
import { focusApprovalPanel } from "@/lib/approval-focus";
import { MESSAGE_PAGE_SIZE } from "@/lib/scrollback";

/** Select and prepare the exact conversation represented by a search hit. */
export async function landOnSearchHit(
  hit: SearchHit,
  state: Pick<AppState, "bots" | "groups" | "pageIntent">,
  dispatch: React.Dispatch<Action>,
  gen?: ChatsGen | null,
  canFocus: () => boolean = () => true,
): Promise<void> {
  if (gen !== undefined && !chatsEligible(gen)) return;
  const ownerId = hit.botId ?? hit.groupId;
  const bot = hit.botId ? state.bots.find((candidate) => candidate.id === hit.botId) : undefined;
  const group = hit.groupId ? state.groups.find((candidate) => candidate.id === hit.groupId) : undefined;
  if (!ownerId || (!bot && !group)) throw new Error("That conversation is no longer available.");

  dispatch({ type: "select", id: ownerId,threadId:hit.threadId });
  if (bot && bot.threadId !== hit.threadId) {
    // A page, like every switch; the focus below pages back to the hit.
    const intent = requestPage(dispatch, state, bot.id);
    const result = await api(`/api/bots/${bot.id}/tasks/${hit.threadId}?messages=${MESSAGE_PAGE_SIZE}`, { method: "POST" });
    if (result?.bot) dispatch({ type: "taskSwitched", ...fromAnswer(result.bot), bot: result.bot, intent });
  }
  if (group && group.threadId !== hit.threadId) {
    const result = await api(`/api/groups/${group.id}/tasks/${hit.threadId}?messages=${MESSAGE_PAGE_SIZE}`, { method: "POST" });
    if (result?.group) dispatch(roomAnswer(result.group));
  }
  if (bot && !hit.onActivePath) {
    const branch = await api(`/api/bots/${bot.id}/active-branch`, {
      method: "POST",
      body: JSON.stringify({ messageId: hit.messageId,threadId:hit.threadId }),
    });
    if (branch?.activeLeafId) {
      dispatch({ type: "threadActive", threadId: hit.threadId, activeLeafId: branch.activeLeafId });
    }
  }
  if (gen !== undefined && !chatsEligible(gen)) return;
  const sentence = searchHitSentence(hit);
  if (canFocus()) dispatch({ type: "focusMessage", threadId: hit.threadId, messageId: hit.messageId, ...(sentence ? { sentence } : {}) });
}

/** The matched text of a hit, so the landing highlights the phrase that was searched for. */
export function searchHitSentence(hit: Pick<SearchHit, "snippet" | "matchStart" | "matchLength">): string {
  if (!(hit.matchLength > 0) || hit.matchStart < 0) return "";
  return hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength).trim();
}

export const FLASH_MS = 2400;
/** The attribute that draws the ring (styles.css). Not a class: the bubble's
 * className belongs to React, and the re-render that opens the transcript
 * window around the hit rewrote it within a frame, so the ring added as
 * Tailwind classes vanished before it was ever painted (0.1.60 Linux D10).
 * React leaves attributes it does not render alone. */
export const FLASH_TARGET = "data-flash-target";
const RECHECK_MS = 100;

/** Find the row for `messageId` (retrying briefly: messages may land a tick
 * after the task switch), scroll to it and flash it: `data-flash-target` on
 * the bubble, `data-flash` on its `.transcript-row` so paint containment does
 * not clip the ring. If the row is re-rendered or remounted while the flash
 * lasts, the marks are put back on the new element. `onLanded` runs once the
 * flash has begun. The returned cleanup stops the search and removes the
 * flash at once. */
export function flashMessage(
  root: Pick<ParentNode, "querySelector">,
  messageId: string,
  onLanded: () => void,
  reducedMotion: () => boolean = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
): () => void {
  let tries = 0;
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let recheck: ReturnType<typeof setInterval> | null = null;
  let target: HTMLElement | null = null;
  let row: HTMLElement | null = null;
  const find = () => {
    const wrapper = root.querySelector<HTMLElement>(`[data-mid="${CSS.escape(messageId)}"]`);
    // A question is ringed on its card: the row around it is as wide as the chat.
    const card = wrapper?.querySelector?.<HTMLElement>("[data-question-state]");
    // a row that holds only its words (a note in the steps list) is its own bubble
    return { wrapper, bubble: card ?? (wrapper?.lastElementChild as HTMLElement | null) ?? (wrapper?.textContent ? wrapper : null) };
  };
  const unmark = () => {
    target?.removeAttribute(FLASH_TARGET);
    row?.removeAttribute("data-flash");
  };
  const mark = (wrapper: HTMLElement | null, bubble: HTMLElement) => {
    if (bubble !== target) target?.removeAttribute(FLASH_TARGET);
    const nextRow = wrapper?.closest<HTMLElement>(".transcript-row") ?? null;
    if (nextRow !== row) row?.removeAttribute("data-flash");
    target = bubble;
    row = nextRow;
    row?.setAttribute("data-flash", "");
    target.setAttribute(FLASH_TARGET, "");
  };
  const attempt = () => {
    if (cancelled) return;
    const { wrapper, bubble } = find();
    if (!bubble) {
      if (tries++ < 20) retryTimer = setTimeout(attempt, 100);
      return;
    }
    mark(wrapper, bubble);
    bubble.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
    onLanded();
    // A remount replaces the element; keep the ring on whatever now holds it.
    recheck = setInterval(() => {
      const again = find();
      if (again.bubble && (again.bubble !== target || !again.bubble.hasAttribute?.(FLASH_TARGET))) mark(again.wrapper, again.bubble);
    }, RECHECK_MS);
    flashTimer = setTimeout(() => {
      if (recheck) clearInterval(recheck);
      recheck = null;
      unmark();
    }, FLASH_MS);
  };
  attempt();
  return () => {
    cancelled = true;
    if (retryTimer) clearTimeout(retryTimer);
    if (flashTimer) clearTimeout(flashTimer);
    if (recheck) clearInterval(recheck);
    unmark();
  };
}

/** Briefly mark a sentence inside a message with the CSS Custom Highlight API.
 * Where that is unavailable, or the words are not found, the row's own flash
 * is all there is. Returns a function that clears the mark at once. */
export function highlightSentence(root: Pick<Document, "querySelector" | "createRange">, messageId: string, sentence: string, ms = FLASH_MS): () => void {
  try {
    const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
    const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
    const wrapper = root.querySelector<HTMLElement>(`[data-mid="${CSS.escape(messageId)}"]`);
    if (!registry || !HighlightCtor || !wrapper) return () => {};
    const walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let flat = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) { nodes.push(node as Text); flat += (node as Text).data; }
    const tryFind = (needle: string) => flat.toLowerCase().indexOf(needle.toLowerCase());
    const candidates = [sentence.replace(/\u2026$/, "").trim(), sentence.split(/\s+/).slice(0, 6).join(" ")];
    let start = -1, length = 0;
    for (const candidate of candidates) { if (!candidate) continue; const at = tryFind(candidate); if (at >= 0) { start = at; length = candidate.length; break; } }
    if (start < 0) return () => {};
    const locate = (offset: number) => {
      let seen = 0;
      for (const node of nodes) { if (offset <= seen + node.data.length) return { node, offset: offset - seen }; seen += node.data.length; }
      return undefined;
    };
    const from = locate(start), to = locate(start + length);
    if (!from || !to) return () => {};
    const range = root.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    registry.set("murage-claim", new HighlightCtor(range));
    const timer = setTimeout(() => registry.delete("murage-claim"), ms);
    return () => { clearTimeout(timer); registry.delete("murage-claim"); };
  } catch {
    return () => {};
  }
}

/** Land on a held approval: its box at the composer, which loads with the first card that waits. The box is always in view, so the
 * link is used up even when it takes too long to come. */
export function landOnApprovalBox(requestId: string, onLanded: () => void): () => void {
  let tries = 0;
  const attempt = () => { if (focusApprovalPanel(requestId) || tries++ >= 20) onLanded(); else timer = setTimeout(attempt, 100); };
  let timer = setTimeout(attempt, 0);
  return () => clearTimeout(timer);
}

/** An open question that was landed on takes the focus, on its card and never on one of its answers, so that no stray key answers
 * it. Words being typed and an open dialog keep it. The card goes to the top of the chat: from the middle its last answers lie under the message box. */
function focusOpenQuestion(messageId: string): void {
  const question = document.querySelector<HTMLElement>(`[data-mid="${CSS.escape(messageId)}"] [data-question-state="open"]`);
  if (!question) return;
  question.scrollIntoView({ block: "start" });
  const active = document.activeElement;
  const typing = (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) && active.value;
  if (!typing && !active?.closest("[role=dialog], [role=alertdialog], [aria-modal=true]")) question.focus({ preventScroll: true });
}

/** `heldRequestId`: the message in focus is an approval the composer's box holds, so it has no row to land on. */
export function useFocusMessage(threadId: string, ready: boolean, heldRequestId?: string) {
  const { state, dispatch } = useStore();
  const focus = state.focusMessage;
  useEffect(() => {
    if (!focus || focus.consumed || focus.threadId !== threadId || !ready) return;
    if (heldRequestId) return landOnApprovalBox(heldRequestId, () => dispatch({ type: "focusMessageConsumed", nonce: focus.nonce }));
    // Consume only after the target is mounted and the flash has begun.
    // `consumed` is intentionally not an effect dependency, so this active
    // flash survives the bookkeeping update while future remounts ignore it.
    let clearSentence = () => {};
    const stop = flashMessage(document, focus.messageId, () => {
      focusOpenQuestion(focus.messageId);
      if (focus.sentence) clearSentence = highlightSentence(document, focus.messageId, focus.sentence);
      dispatch({ type: "focusMessageConsumed", nonce: focus.nonce });
    });
    return () => { stop(); clearSentence(); };
  }, [dispatch, focus?.nonce, focus?.threadId, focus?.messageId, threadId, ready, heldRequestId]);
}
