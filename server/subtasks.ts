// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One engine-neutral record of the sub agents and background tasks of a turn.
// Each driver feeds it from its own protocol; the result is the `turn.subtask`
// event (server/contracts.ts). Pure bookkeeping: no timers, no I/O.
import type { Subtask } from "./contracts.ts";
import { redactSecretsInText } from "./redact.ts";

const LABEL_MAX = 160;
const TASKS_MAX = 64;

export class SubtaskTracker {
  private states = new Map<string, "open" | "omitted" | "ended">();
  private tasks = new Map<string, Subtask>();

  private label(raw: unknown, task: Subtask): void {
    const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
    if (!text) return;
    task.label = text.slice(0, LABEL_MAX);
    // Scan the full native label before clipping so a credential at the boundary stays hidden.
    if (text.length > LABEL_MAX) task.ownerLabel = redactSecretsInText(text).slice(0, LABEL_MAX);
    else delete task.ownerLabel;
  }

  /** Register a task; a repeat of a known id changes nothing. */
  start(id: string, label: unknown, now = Date.now()): Subtask | null {
    if (this.states.has(id)) return null;
    this.states.set(id, "open");
    if (this.tasks.size >= TASKS_MAX) return null;
    const task: Subtask = { id, label: "Helper", status: "started", startedAt: now, toolCount: 0 };
    this.label(label, task);
    this.tasks.set(id, task);
    return { ...task };
  }

  progress(id: string, patch: { label?: unknown; toolCount?: unknown; activity?: unknown }): Subtask | null {
    const task = this.tasks.get(id);
    if (!task || !this.isOpen(id)) return null;
    task.status = "running";
    if (typeof patch.toolCount === "number" && Number.isFinite(patch.toolCount)) task.toolCount = Math.max(task.toolCount, patch.toolCount);
    this.label(patch.label, task);
    if (typeof patch.activity === "string" && patch.activity.trim()) task.activity = redactSecretsInText(patch.activity).slice(0, 240);
    return { ...task };
  }

  end(id: string, result: boolean | "stopped", now = Date.now(), resultLine?: unknown): Subtask | null {
    const state = this.states.get(id);
    if (!state) return null;
    const task = this.tasks.get(id);
    const line = typeof resultLine === "string" && resultLine.trim() ? redactSecretsInText(resultLine).slice(0, 240) : undefined;
    if (state === "ended") {
      if (!task || !line || line === task.result) return null;
      task.result = line;
      return { ...task };
    }
    this.states.set(id, "ended");
    if (!task) return null;
    task.status = result === "stopped" ? result : result ? "done" : "failed";
    task.endedAt = now;
    if (line) task.result = line;
    return { ...task };
  }

  /** End everything still open and return only the changed tasks. */
  endAll(result: boolean | "stopped", now = Date.now()): Subtask[] {
    return [...this.states.keys()].filter(id => this.isOpen(id)).map(id => this.end(id, result, now))
      .filter((task): task is Subtask => task !== null);
  }

  has(id: string): boolean {
    return this.states.has(id);
  }

  isOpen(id: string): boolean {
    return this.states.get(id) === "open";
  }

  /** A native list can drop a worker before its separate terminal receipt. */
  omit(id: string): Subtask | null {
    if (!this.isOpen(id)) return null;
    this.states.set(id, "omitted");
    const task = this.tasks.get(id);
    return task ? { ...task } : null;
  }

  openCount(): number {
    let open = 0;
    for (const state of this.states.values()) if (state === "open") open += 1;
    return open;
  }

  snapshot(): Subtask[] {
    return [...this.tasks.values()].filter(task => this.states.get(task.id) !== "omitted").map(task => ({ ...task }));
  }
}

/** How long an engine's turn stays open for its sub agents after the engine
 * first said it was done. Default 30 minutes, bounded to 1 minute through 2
 * hours. MURAGE_BACKGROUND_CAP_MIN_MS lowers the floor for tests. */
export const BACKGROUND_CAP_DEFAULT_MS = 30 * 60_000;
export const BACKGROUND_CAP_MAX_MS = 2 * 60 * 60_000;
export function backgroundWaitCapMs(configured?: number): number {
  const floorEnv = Number(process.env.MURAGE_BACKGROUND_CAP_MIN_MS ?? process.env.MURAGE_CLAUDE_BACKGROUND_CAP_MIN_MS);
  const floor = Number.isFinite(floorEnv) && floorEnv > 0 ? floorEnv : 60_000;
  const envCap = Number(process.env.MURAGE_BACKGROUND_CAP_MS);
  const wanted = configured ?? (Number.isFinite(envCap) && envCap > 0 ? envCap : BACKGROUND_CAP_DEFAULT_MS);
  return Math.min(BACKGROUND_CAP_MAX_MS, Math.max(floor, wanted));
}
/** The plain note a turn ends with when the cap passes (shown to the owner and
 * kept in the thread the bot reads next turn). */
export function backgroundCapNote(capMs: number): string {
  const minutes = Math.max(1, Math.round(capMs / 60_000));
  return `Stopped waiting: some helpers were still running after ${minutes} minutes, so I ended this turn and stopped them. Ask me to run them again if their results are still needed.`;
}
