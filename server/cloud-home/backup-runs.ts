// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner's log of every "back up now" a staff member triggered on this Cloud home. The root runner (deploy/cloud-home/murage-commands,
// run_backup_now) writes one entry per trigger to state/backup-now/runs.json and publishes a readable copy (BACKUP_RUNS_NAME); this reads that back for the owner. Staff only trigger a run:
// an entry names the run, its times, how it ended and whether the verify passed, and carries no path, no snapshot id and no content, and
// only those fields are ever passed on, whatever else the file holds.
import { readFileSync } from "node:fs";

// The runner publishes the owner's copy next to the home's own data (MURAGE_DATA_DIR, /data/home), because the home server runs as an
// unprivileged user and cannot open the runner's root-only state directory.
export const BACKUP_RUNS_NAME = "backup-runs.json";
const MAX_RUNS = 50;

export interface BackupRunVerify { ok: boolean; snapshot: boolean; checked: boolean }
export interface BackupRun { runId: string; requestId: string; at: number; finishedAt: number; trigger: "staff"; outcome: "done" | "failed" | "unsupported"; joined: boolean; ran: boolean; verify: BackupRunVerify | null }

const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function readBackupRuns(file: string): BackupRun[] {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch { return []; }
  const runs = (parsed as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(runs)) return [];
  const out: BackupRun[] = [];
  for (const run of runs as Record<string, unknown>[]) {
    if (!run || typeof run !== "object" || !id(run.runId) || !id(run.requestId) || !time(run.at) || !time(run.finishedAt)) continue;
    if (run.trigger !== "staff" || (run.outcome !== "done" && run.outcome !== "failed" && run.outcome !== "unsupported")) continue;
    const v = run.verify as Record<string, unknown> | null | undefined;
    const verify = v && typeof v === "object" && typeof v.ok === "boolean" && typeof v.snapshot === "boolean" && typeof v.checked === "boolean"
      ? { ok: v.ok, snapshot: v.snapshot, checked: v.checked } : null;
    out.push({ runId: run.runId, requestId: run.requestId, at: run.at, finishedAt: run.finishedAt, trigger: "staff", outcome: run.outcome, joined: run.joined === true, ran: run.ran === true, verify });
  }
  return out.slice(-MAX_RUNS).reverse();
}
