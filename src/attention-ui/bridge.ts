// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { BotAvatarProps } from "@/components/Avatar";
/** reason: "superseded" (a newer read or a push overtook this one: read again), "discarded" (the window's state was dropped), "hidden", or a gate refusal. */
export type AttentionResult = { ok: boolean; reason?: string };
export type AttentionItem = {
  cardId: string;
  display: { botName: string; title: string; willRun: string } | null;
  level: string;
  openToken: string;
  actionToken?: string;
  replyFocusToken?: string;
  photo?: string;
};
export type AttentionItems = AttentionResult & {
  /** Host-wide, strictly increasing per committed read; an older result is never applied over a newer one. */
  rev: number;
  items: AttentionItem[];
  openToken: string;
  running: { botName: string; doing: string }[];
  /** bot/job: the pill's finished-job line (MAIN-RULING r195 (5)); only with previews on. */
  receipts: { text: string; bot?: string; job?: string; photo?: string }[];
  chief: { name: string; photo?: string } | null;
  /** N04: panel kinds only: the Needs you count and a one-use capability that opens the Needs you page. */
  needsYou?: { count: number; openToken: string };
  /** Notify v2 item 4: tray panel kinds only: main could not read what needs you (no rows; openToken still opens the app). */
  problem?: true;
  bots?: FloatBot[];
  floatEdge?: "left" | "right" | "top" | "bottom";
  pill?: { state: "hidden" | "collapsed" | "expanded" | "stacked" | "finished" | "home" | "problem"; count: number; toggleToken: string };
  /** v2 item 6: pill only, with nothing waiting: a bot's roster problem; name is empty with previews off. */
  trouble?: { kind: "sign-in" | "no-signal" | "stopped"; name: string; photo?: string };
  /** N12: the pill is the chief of staff's home: one-use Dictate and Call capabilities. */
  home?: { dictateToken: string; callToken: string; chatToken: string };
};
export type FloatBot = {
  key: string; name: string; state: "idle" | "working" | "needs-you" | "problem"; needsYouCount?: number;
  problem?: "sign-in" | "no-signal" | "stopped";
  avatar?: Omit<BotAvatarProps["bot"], "name" | "avatarUrl" | "avatarCrop"> & { photo?: string };
  openToken: string; dictateToken?: string; callToken?: string; messageToken?: string; item: AttentionItem | null;
};
export interface AttentionWindowBridge {
  items(): Promise<AttentionItems | AttentionResult>;
  act(token: string, action: "allow" | "deny" | "reply", text?: string): Promise<AttentionResult>;
  open(token: string): Promise<AttentionResult>;
  /** sendId names one draft: the same one for a repeat of it, a new one after any edit. */
  sendToChief(text: string, sendId: string): Promise<AttentionResult>;
  pauseAutomations(): Promise<AttentionResult>;
  sendToPinned(text: string, sendId: string): Promise<AttentionResult>;
  hideForAnHour?(): Promise<AttentionResult>;
  setExpanded?(expanded: boolean): Promise<AttentionResult>;
  /** Tray panel kinds only: the content height in CSS pixels; main fits the window to it (at most 560, then the page scrolls). */
  fitHeight?(height: number): Promise<AttentionResult>;
  resizeFloat?(height: number): Promise<AttentionResult>;
  sendToFloatBot?(token: string, text: string, sendId: string): Promise<AttentionResult>;
  onPanelState?(callback: (open: boolean) => void): () => void;
  onChange(callback: () => void): () => void;
}
declare global {
  interface Window { attentionWindow?: AttentionWindowBridge }
}

export const cleanAttentionText = (value: string) => value.replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, "").trim();
