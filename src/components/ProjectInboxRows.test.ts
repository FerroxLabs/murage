// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ReactElement } from "react";
import { expect, it, vi } from "vitest";
import type { ProjectInboxRow } from "../../shared/inbox";
const { sets, api } = vi.hoisted(() => ({ sets: [] as unknown[], api: vi.fn() }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(), useState: (value: unknown) => [value, (next: unknown) => { sets.push(next); }] }));
vi.mock("@/state/store", () => ({ api }));
import ProjectInboxRows from "./ProjectInboxRows";
function nodes(node: unknown): ReactElement<Record<string, any>>[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  const element = node as ReactElement<Record<string, any>>;
  return [element, ...nodes(element.props?.children)];
}
it.each(["folderTrust", "routineRequest", "skillRequest", "intake", "other"])("F15 %s decisions link to the original message", kind => {
  const onOpen = vi.fn();
  const card = { title: "Review", options: [], requestId: kind === "other" ? undefined : "ask", [kind]: {} };
  const row = { groupId: "g", sentence: "One thing needs your OK", approvals: [{ requestId: "ask", threadId: "thread", messageId: "message", summary: "Review", card }], goals: [], deadWaitCards: [] } as unknown as ProjectInboxRow;
  const tree = nodes(ProjectInboxRows({ rows: [row], onSettled: vi.fn(), onStale: vi.fn(), onOpen }));
  const open = tree.find(n => n.type === "button" && n.props.children === "Open");
  expect(open).toBeDefined(); open!.props.onClick();
  expect(onOpen).toHaveBeenCalledWith({ threadId: "thread", messageId: "message" });
});

// SWEEP-1210 SE28: nothing in Projects is called Refresh. A write that met a newer version hands its line to the Inbox
// (onStale: the Inbox re-reads and shows the line once the read lands, ProjectInboxRows.inbox.dom.test.ts); the server's own 409 "changed" never shows as the bare word.
const deadWait = { groupId: "g", sentence: "A step is waiting", approvals: [], goals: [], deadWaitCards: [{ cardId: "c1", waitingKind: "restart" }] } as unknown as ProjectInboxRow;
const goalRow = { groupId: "g", sentence: "The plan needs your OK", approvals: [], goals: [{ goalId: "goal-1", state: "awaiting_plan_ok" }], deadWaitCards: [] } as unknown as ProjectInboxRow;
const changed409 = () => Object.assign(new Error("changed"), { status: 409, body: { error: "changed" } });
it.each([
  ["a step that is gone", deadWait, "Cancel step", () => { api.mockResolvedValueOnce({ cards: [] }); }, "This step changed, so it was reloaded. Try again."],
  ["a step the server calls changed", deadWait, "Cancel step", () => { api.mockResolvedValueOnce({ cards: [{ id: "c1", revision: 1 }] }).mockRejectedValueOnce(changed409()); }, "This step changed, so it was reloaded. Try again."],
  ["a goal that was replaced", goalRow, "Approve", () => { api.mockResolvedValueOnce({ goal: { id: "goal-2", revision: 1 } }); }, "This goal changed, so it was reloaded. Try again."],
  ["a goal the server calls changed", goalRow, "Approve", () => { api.mockResolvedValueOnce({ goal: { id: "goal-1", revision: 1 } }).mockRejectedValueOnce(changed409()); }, "This goal changed, so it was reloaded. Try again."],
])("SE28 %s reloads the inbox rows and says so", async (_name, row, label, answer, line) => {
  sets.length = 0; api.mockReset(); answer();
  const onSettled = vi.fn(), onStale = vi.fn();
  const tree = nodes(ProjectInboxRows({ rows: [row], onSettled, onStale, onOpen: vi.fn() }));
  const button = tree.find(n => n.type === "button" && n.props.children === label);
  expect(button).toBeDefined();
  button!.props.onClick();
  // busy, error cleared, ..., busy cleared last (finally)
  await vi.waitFor(() => { expect(sets.length).toBeGreaterThanOrEqual(3); expect(sets.at(-1)).toBe(null); });
  expect(onStale.mock.calls).toEqual([[line]]);
  expect(onSettled).not.toHaveBeenCalled();
  // the rows never say it themselves: the Inbox says it once its read has landed
  expect(sets).not.toContain(line);
  expect([...sets, ...onStale.mock.calls.flat()].some(value => typeof value === "string" && /Refresh|^changed$/.test(value))).toBe(false);
});
