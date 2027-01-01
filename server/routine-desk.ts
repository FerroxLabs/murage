// SPDX-License-Identifier: AGPL-3.0-or-later
import { registerBusyloopPayloadSite } from "../shared/flux-route.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Routine, RoutineRun } from "./routines.ts";
import { fromChosen, type RoutineFacts, type RoutineSource } from "./routine-sources.ts";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const proposed = z.object({ title: z.string().trim().min(1).max(500), draft: z.string().trim().max(4000).optional(), continues: z.unknown().optional() });
const selection = z.object({ id, choice: z.enum(["draft", "carry", "done", "drop"]), note: z.string().max(2000).optional() });
export const deskAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("read") }),
  z.object({ action: z.literal("save"), choices: z.array(selection).max(20) }),
  z.object({ action: z.literal("go") }),
  z.object({ action: z.literal("reopen"), id }),
]);
export type DeskItem = z.infer<typeof selection> & {
  title: string;
  draft?: string;
  decided?: true;
  continues?: string;
  since: number;
  from?: RoutineSource[];
  state: "waiting" | "working" | "done" | "failed" | "changed";
  runId?: string;
};

export const sameAccounts = (a: RoutineSource[] | undefined, b: RoutineSource[]) =>
  a?.length === b.length && fromChosen(a, b);

const owned = (item: DeskItem) => item.decided || item.choice !== "carry" || !!item.note || !!item.runId;
const open = (item: DeskItem) => !item.runId && item.state !== "done";

export function openDecisions(items: DeskItem[], from: RoutineSource[]) {
  return items.filter(item => sameAccounts(item.from, from) && open(item))
    .sort((a, b) => Number(owned(b)) - Number(owned(a)))
    .slice(0, 20)
    .map(item => item.choice === "carry" ? deskText(item) : { id: item.id, title: item.title });
}

/** A complete report replaces only its own unanswered rows. A model id is never a row id. */
export function reportItems(output: string, routine: Routine, now: number, from: RoutineSource[], facts?: RoutineFacts) {
  const partial = facts && facts.read.length < from.length;
  const block = output.split("```desk");
  const end = block[1]?.indexOf("```");
  if (block.length > 2 || end === -1) throw new Error("Incomplete desk report");
  const proposals = z.array(proposed).max(20).parse(end === undefined ? [] : registerBusyloopPayloadSite("read", JSON.parse(block[1]!.slice(0, end))));
  const previous = routine.desk ?? [];
  if (!previous.length && !proposals.length) return;
  const local = previous.filter(item => sameAccounts(item.from, from));
  const items = partial ? [...previous] : previous.filter(item => !sameAccounts(item.from, from) || owned(item));
  for (const { continues: ref, ...row } of proposals) {
    const follows = typeof ref === "string" && local.some(item => item.id === ref && owned(item) && open(item))
      && proposals.filter(p => p.continues === ref).length === 1;
    items.push({ ...row, id: randomUUID(), ...(follows && { continues: ref }), choice: "carry", since: now, state: "waiting", from });
  }
  // Even a report with gaps can withdraw a draft, regardless of the current selection.
  return { desk: items, deskDrafts: {} };
}

export function deskState(item: DeskItem, run?: RoutineRun): DeskItem["state"] {
  if (!item.runId || item.state === "done") return item.state;
  return run?.status === "completed" ? "done"
    : !run || ["failed", "cancelled", "missed"].includes(run.status) ? "failed" : "working";
}

export const deskText = ({ id, title, draft, note, since }: DeskItem) => ({ id, title, draft, note, since });
export const draftHash = (item: DeskItem) => createHash("sha256").update(JSON.stringify(deskText(item))).digest("hex");
