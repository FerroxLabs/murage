// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

export const WARNING_THRESHOLDS = {
  standard: [80, 95],
  earlier: [75, 90],
  reached: [],
} as const;

export interface LimitWarningPreferences {
  enabled: boolean;
  thresholds: keyof typeof WARNING_THRESHOLDS;
}

/** One chat that Flux work stopped in. A stop notice belongs to this chat and no other. */
export interface StoppedLimitChat {
  botId: string;
  threadId: string;
  botName: string;
  title: string;
}

export type LimitWarning =
  | { kind: "flux"; threshold: number; spentUsd: number; limitUsd: number; resetsAt: number; stopped: boolean; willPause: boolean; chat?: StoppedLimitChat }
  | { kind: "plan"; threshold: number; provider: "ChatGPT" | "Claude"; usedPercent: number | null; resetsAt: number | null; windowSeconds: number | null };

export interface LimitWarningBatch {
  preferences: LimitWarningPreferences;
  /** Changes with the Flux sign-in. A note from another one leaves the screen. */
  fluxAccount: string | null;
  /** For the corner note. Only a window in front of the person receives these. */
  notices: LimitWarning[];
  /** For the computer's own notification, whether or not Murage is in front. */
  computer: LimitWarning[];
  /** `chats` are the threads that still wait. */
  stopped: { limitUsd: number; resetsAt: number; chats: string[] } | null;
}
