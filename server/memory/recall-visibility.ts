// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Recall honors owner flags even on settled turns. "checking" still needs a live judgment, and SQLite returns false as 0. */
export function recallVisible({ role, withheldFromBots: flag }: { role: string; withheldFromBots?: unknown }): boolean {
  if (role !== "user") return flag !== "forgotten";
  return flag == null || flag === false || flag === 0 || flag === "false" || flag === "checking";
}
