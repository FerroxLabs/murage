// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from "./i18n";
import type { RoutineRunStatus } from "./routines";

export function runStatusWords(status: RoutineRunStatus): string {
  switch (status) {
    case "completed": return t("ux.l5b.run.completed");
    case "failed": return t("ux.l5b.run.failed");
    case "missed": return t("ux.l5b.run.missed");
    case "cancelled": return t("ux.l5b.run.cancelled");
    case "running": return t("ux.l5b.run.running");
    case "queued": return t("ux.l5b.run.queued");
    case "waiting":
    case "needs-you": return t("ux.l5b.run.waiting");
  }
}
