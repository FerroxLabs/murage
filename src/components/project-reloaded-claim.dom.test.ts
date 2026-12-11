// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE28 class, mounted: a Projects write that the server answers 409 "changed" reloads the project and says
// "changed, so it was reloaded". The line is a claim about that reload, so it waits for it: never shown while the project
// read is in flight, never after a read that failed. Goal page (ProjectGoalView: Approve plan) and Activity (digest switch).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async original => ({ ...await original<typeof import("@/state/store")>(), api, useStore: () => ({ state: { config: { features: {} } }, dispatch: () => {} }) }));
vi.mock("@/lib/use-surface", async original => ({ ...await original<typeof import("@/lib/use-surface")>(), useDesktopSurface: () => true }));
import ProjectGoalView from "./ProjectGoalView";
import ProjectActivity from "./ProjectActivity";

const goal = { id: "goal-1", title: "Ship the report", state: "awaiting_plan_ok", revision: 1 };
const project = (id: string) => ({ settings: { revision: 1, parts: { digest: false } }, strip: { line: "", needsYou: 0, usage: { workMs: 0, input: 0, output: 0, tokensReported: false, charge: null } }, goal, budgets: [], group: id });
const usage = { lifecycle: "active", totals: { workMs: 0, input: 0, output: 0, tokensReported: false, charge: null }, byBot: [], notReported: [], budgets: [] };
const changed409 = () => Object.assign(new Error("changed"), { status: 409, body: { error: "changed" } });
const GOAL_LINE = "This goal changed, so it was reloaded. Try again.";
const ACTIVITY_LINE = "The project changed, so it was reloaded. Try again.";
// jsdom has no modal dialog; the edit sheet opens one (ProjectBoardDialog).
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.removeAttribute("open"); };
let root: Root, host: HTMLDivElement;
const ticks = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); api.mockReset();
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

const surfaces = [
  ["goal page Approve plan", "g-goal", "Approve plan", GOAL_LINE, (id: string) => createElement(ProjectGoalView, { group: { id, name: "Team" }, members: [], project: project(id), initialBoard: { cards: [] }, initialUsage: usage } as never),
    (path: string, id: string) => path === `/api/groups/${id}/project/goals/goal-1`],
  ["activity digest switch", "g-act", "Daily digest", ACTIVITY_LINE, (id: string) => createElement(ProjectActivity, { group: { id, name: "Team" }, members: [], project: project(id) } as never),
    (path: string, id: string) => path === `/api/groups/${id}/project/settings`],
  // The stale form is the edit sheet: its PATCH carries the revision it opened with (Astra fa6fb2328a: create has no "changed").
  ["goal edit form Save goal", "g-form", "Edit>Save goal", GOAL_LINE, (id: string) => createElement(ProjectGoalView, { group: { id, name: "Team" }, members: [], project: { ...project(id), goal: { ...goal, state: "draft" } }, initialBoard: { cards: [] }, initialUsage: usage } as never),
    (path: string, id: string) => path === `/api/groups/${id}/project/goals/goal-1`],
] as const;

// The goal form submits through its form element (its button is outside it, form="project-goal-form").
function typeTitle() {
  const input = document.querySelector<HTMLInputElement>("input[required]");
  if (!input) return;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "A new goal");
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
async function pressAndStall(id: string, label: string, view: (id: string) => ReturnType<typeof createElement>, isWrite: (path: string, id: string) => boolean, read: () => Promise<unknown>) {
  let projectReads = 0;
  api.mockImplementation(async (path: string) => {
    if (isWrite(path, id)) throw changed409();
    if (path === `/api/groups/${id}/project`) { projectReads += 1; return read(); }
    if (path.includes("/activity")) return { items: [], next: null };
    if (path.includes("/usage")) return usage;
    if (path.includes("/board")) return { cards: [] };
    return {};
  });
  await act(async () => root.render(view(id)));
  await ticks();
  const find = (text: string) => [...document.querySelectorAll("button")].find(node => node.textContent?.trim().startsWith(text));
  const [open, press] = label.includes(">") ? label.split(">") : [undefined, label];
  if (open) { const opener = find(open); expect(opener, `${open} button`).toBeDefined(); await act(async () => { opener!.click(); }); await ticks(); }
  const button = find(press!);
  expect(button, `${press} button`).toBeDefined();
  await act(async () => { typeTitle(); });
  const form = button!.getAttribute("form") ? document.getElementById(button!.getAttribute("form")!) as HTMLFormElement | null : null;
  await act(async () => { if (form) form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); else button!.click(); });
  await ticks();
  return () => projectReads;
}

it.each(surfaces)("SE28 class %s: the reloaded line waits for the project re-read", async (_name, id, label, line, view, isWrite) => {
  let land!: (value: unknown) => void;
  const reads = await pressAndStall(id, label, view, isWrite, () => new Promise(resolve => { land = resolve; }));
  expect(reads()).toBe(1);
  expect(document.body.textContent).not.toContain(line);
  await act(async () => { land(project(id)); });
  await ticks();
  expect(document.querySelector("[role=alert]")?.textContent).toBe(line);
});

it.each(surfaces)("SE28 class %s: a failed project re-read makes no reloaded claim", async (_name, id, label, line, view, isWrite) => {
  const reads = await pressAndStall(id + "-fail", label, view, isWrite, async () => { throw Object.assign(new Error("down"), { status: 503 }); });
  expect(reads()).toBe(1);
  expect(document.body.textContent).not.toContain(line);
  // What the owner reads instead names a step that exists on this page, never a Refresh control (base: "... Refresh and try again.").
  expect(document.querySelector("[role=alert]")?.textContent).toBe("This changed while you were working on it. Open it again to see the latest, then try again.");
});
