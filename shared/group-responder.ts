// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

export type GroupDefaultResponder =
  | { kind: "member"; botId: string }
  | { kind: "everyone" }
  | { kind: "mentions" }
  /** Murage picks who answers each plain message; `fallbackBotId` answers
   * when it cannot decide (first member when absent). */
  | { kind: "auto"; fallbackBotId?: string };
