// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RoutineRun } from "@/lib/routines";
import { setLocale } from "@/lib/i18n";
import { SpendCard } from "./SpendCard";
import { DoneDetailed } from "./TeamToday";

const shown = vi.hoisted(() => ({ payers: true }));
vi.mock("../../../shared/routine-run", async (original) => ({ ...await original<object>(), get ROUTINE_PAYERS_SHOWN() { return shown.payers; } }));

HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
HTMLDialogElement.prototype.close ??= function () { this.open = false; };
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const now = new Date(2026, 11, 30, 12).getTime();
const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot>;
afterEach(() => act(() => root.unmount()));
const run = (id: string, cost: number | null, payer?: RoutineRun["payer"]): RoutineRun => ({
  id, routineId: id, routineName: id, botId: "a", status: "completed", target: "bot", runOn: "ember", manual: false,
  scheduledFor: now, createdAt: now, startedAt: now - 120000, finishedAt: now, cost, payer,
} as RoutineRun);
const plan = run("Brief", 2.1, { kind: "subscription", name: "Claude" });
const key = run("Numbers", 1.14, { kind: "own-key", name: "OpenAI" });
const flux = run("Watch", 24, { kind: "flux", name: "Flux", charge: 3.01 });
const local = run("Notes", null, { kind: "local", name: "Local" });
const old = run("List", 12.5);
const mixed = [plan, flux, local, key, { ...plan, id: "again" }];
function show(runs: RoutineRun[]) {
  root = createRoot(host);
  const onOpenUsage = vi.fn();
  act(() => root.render(createElement(SpendCard, { runs, now, onOpenUsage, botNames: { a: "Wren" } })));
  return onOpenUsage;
}

it.each([
  ["subscription", [plan], "Covered by your Claude subscription", "Runs per day", "At API prices this would be about $2.10. A comparison, not a bill."],
  ["plans", [plan, run("Sort", 1, { kind: "subscription", name: "ChatGPT" })], "Covered by your subscriptions", "Runs per day", "Claude and ChatGPT usage limits"],
  ["paid", [flux, key], "$4.15 today", "Paid per day", "$3.01 from your Flux credit. About $1.14 on your OpenAI API key."],
  ["mixed", mixed, "$4.15 today", "Paid per day", "Covered runs at API prices: about $4.20. A comparison, not a bill."],
  ["legacy", [old], "1 run today", "Runs per day", "At API prices the work comes to about $12.50."],
  ["local", [local], "1 run today", "Runs per day", "on this computer"],
  ["unreported", [{ ...flux, payer: { kind: "flux", name: "Flux" } }], "1 run today", "Runs per day", "did not report a cost"],
] as const)("routine cost %s", (_, runs, headline, unit, detail) => {
  show([...runs]);
  expect(host.querySelector(".t-money b")?.textContent).toBe(headline);
  expect(host.textContent).toContain(unit);
  expect(host.textContent).toContain(detail);
  expect(host.textContent).not.toContain("$24");
  expect(host.querySelector('[role="img"]')?.getAttribute("aria-label")).toContain(unit === "Paid per day" ? "$4.15" : runs.length === 1 ? "1 run" : "2 runs");
});

it.each([
  [[flux, old, { ...old, id: "again" }], "2 runs are not in this total. Murage can't tell how they are paid for."],
  [[key, old], "1 run is not in this total. Murage can't tell how it is paid for."],
] as const)("routine cost says how many runs the paid total leaves out", (runs, words) => {
  show([...runs]);
  expect(host.querySelector(".t-money b")?.textContent).toMatch(/^\$(3\.01|1\.14) today$/);
  expect(host.textContent).toContain(words);
  expect(host.textContent).not.toContain("$12");
  expect(host.textContent!.split("Murage can't tell")).toHaveLength(2);
  act(() => host.querySelector("button")!.click());
  expect(host.querySelector("dialog")?.textContent).toContain(words);
});

const carried = (id: string, name = "Flux") => run(id, 5, { kind: "unknown", parts: [{ kind: name === "Flux" ? "flux" : "own-key", name, amount: 3 }] });
it("routine cost shows a proven part of a run as that part, never as the whole run", () => {
  show([carried("Carried")]);
  expect(host.querySelector(".t-money b")?.textContent).toBe("$3.00 today");
  expect(host.textContent).toContain("$3.00 from your Flux credit.");
  expect(host.textContent).toContain("1 run is only partly in this total. Murage can't tell how the rest was paid for.");
  expect(host.textContent).not.toContain("not in this total");
  expect(host.textContent).not.toContain("these runs are paid for");
  act(() => host.querySelector("button")!.click());
  const dialog = host.querySelector("dialog")!;
  expect([...dialog.querySelectorAll<HTMLTableRowElement>("tbody tr")].map(row => [...row.cells].map(cell => cell.textContent))).toEqual([
    ["CarriedWren", "1", "2m 00s", "Flux creditNot known", "$3.00Not knownAPI price about $5.00"],
  ]);
  expect(dialog.textContent).toContain("only partly in this total");
});

it("routine cost adds the proven part of a retried turn to what was paid today", () => {
  show([run("Retried", null, { kind: "unknown", parts: [{ kind: "flux", name: "Flux", amount: 0.2 }] }), run("Watch", null, { kind: "flux", name: "Flux", charge: 1 })]);
  expect(host.querySelector(".t-money b")?.textContent).toBe("$1.20 today");
  expect(host.textContent).toContain("1 run is only partly in this total.");
  expect(host.textContent).not.toMatch(/not in this total|did not report a cost/);
  expect(host.querySelector('[role="img"]')?.getAttribute("aria-label")).toContain("$1.20");
  act(() => host.querySelector("button")!.click());
  expect([...host.querySelectorAll<HTMLTableRowElement>("dialog tbody tr")].map(row => [...row.cells].slice(-2).map(cell => cell.textContent))).toEqual(
    expect.arrayContaining([["Flux creditNot known", expect.stringContaining("$0.20")], ["Flux credit", "$1.00"]]));
});

it("routine cost counts partly and wholly unknown runs apart, and each run once", () => {
  show([flux, carried("Carried"), carried("Keyed", "OpenAI"), old, plan]);
  expect(host.querySelector(".t-money b")?.textContent).toBe("$9.01 today");
  expect(host.textContent).toContain("$6.01 from your Flux credit. About $3.00 on your OpenAI API key.");
  expect(host.textContent).toContain("2 runs are only partly in this total.");
  expect(host.textContent).toContain("1 run is not in this total.");
  expect(host.textContent).toContain("Also today: 1 run covered by your subscriptions");
});

it("routine cost with payers switched off names none and never says covered", () => {
  shown.payers = false;
  try {
    show([plan, flux, key, local, carried("Carried")]);
    expect(host.querySelector(".t-money b")?.textContent).toBe("5 runs today");
    expect(host.textContent).toContain("Murage can't tell how these runs are paid for.");
    act(() => host.querySelector("button")!.click());
    expect(host.textContent).toContain("Not known");
    expect(host.textContent).not.toMatch(/covered|subscription runs|Flux credit|OpenAI|Claude/i);
    act(() => root.unmount());
    root = createRoot(host);
    const row = { id: plan.id, runId: plan.id, routineId: plan.routineId, botId: "a", botName: "Wren", at: now, time: "12:00", title: "Brief", status: "completed" as const, tone: "ok" as const, line: null };
    act(() => root.render(createElement(DoneDetailed, { rows: [row], runs: [plan], bots: [], instances: [], onOpen: vi.fn(), onOpenResults: vi.fn() })));
    expect(host.textContent).toContain("payment not known");
    expect(host.textContent).not.toMatch(/covered/i);
  } finally { shown.payers = true; }
});

it("routine cost leaves nothing out of a total it knows", () => {
  show([flux, key, plan, local]);
  expect(host.textContent).not.toContain("not in this total");
});

it("opens the routine breakdown, then Usage", () => {
  const usage = show([...mixed, old]);
  act(() => host.querySelector("button")!.click());
  const dialog = host.querySelector("dialog");
  expect(dialog?.textContent ?? "").toContain("What each routine used");
  expect(usage).not.toHaveBeenCalled();
  const rows = [...dialog!.querySelectorAll<HTMLTableRowElement>("tbody tr")].map(row => [...row.cells].map(cell => cell.textContent));
  expect(rows).toEqual([
    ["WatchWren", "1", "2m 00s", "Flux credit", "$3.01"],
    ["NumbersWren", "1", "2m 00s", "Your OpenAI API key", "About $1.14Our estimate"],
    ["BriefWren", "2", "4m 00s", "Claude subscription", "CoveredAPI price about $4.20"],
    ["NotesWren", "1", "2m 00s", "This computer (local model)", "Local model"],
    ["ListWren", "1", "2m 00s", "Not known", "Not knownAPI price about $12.50"],
  ]);
  expect(dialog!.querySelector("tbody tr td")?.getAttribute("aria-label")).toBe("1 run");
  expect(dialog!.textContent).toContain("$4.15");
  expect(dialog!.textContent).toContain("6 runs");
  expect(dialog!.textContent).toContain("12 min of work");
  expect(dialog!.textContent).toContain("paid extra usage");
  act(() => [...dialog!.querySelectorAll("button")].find(b => b.textContent === "Open the Usage page")!.click());
  expect(usage).toHaveBeenCalledOnce();
});

it.each([
  [plan, "covered by your Claude subscription"], [key, "about $1.14 on your OpenAI API key"],
  [flux, "$3.01 from Flux credit"], [local, "ran on this computer"],
  [old, "payment not known"], [run("Unknown", 9, { kind: "unknown" }), "payment not known"],
  [carried("Carried"), "$3.00 from Flux credit · payment for the rest not known"], [carried("Keyed", "OpenAI"), "about $3.00 on your OpenAI API key · payment for the rest not known"],
  [run("Missing", null, key.payer), "your OpenAI API key · no cost reported"],
] as const)("Done today explains $id", (receipt, detail) => {
  root = createRoot(host);
  const row = { id: receipt.id, runId: receipt.id, routineId: receipt.routineId, botId: "a", botName: "Wren",
    at: now, time: "12:00", title: receipt.routineName, status: "completed" as const, tone: "ok" as const, line: null };
  act(() => root.render(createElement(DoneDetailed, { rows: [row], runs: [receipt], bots: [], instances: [], onOpen: vi.fn(), onOpenResults: vi.fn() })));
  expect(host.textContent).toContain(detail);
  if (receipt !== key && receipt !== flux && !(receipt.payer?.kind === "unknown" && receipt.payer.parts)) expect(host.textContent).not.toContain("$");
});

it.each(["missed", "cancelled", "failed"] as const)("routine payment ignores %s work that never started", status => {
  show([plan, { ...old, status, startedAt: undefined }]);
  expect(host.querySelector(".t-money b")?.textContent).toBe("Covered by your Claude subscription");
  expect(host.textContent).toContain("1 run today, 2 min of work");
  act(() => host.querySelector("button")!.click());
  expect(host.querySelectorAll("tbody tr")).toHaveLength(1);
});

it.each(["cancelled", "failed"] as const)("routine payment ignores %s work that ended while it waited for its first folder", status => {
  show([plan, { ...old, status, seatWait: { kind: "working-folder", at: now - 60000 } }]);
  expect(host.querySelector(".t-money b")?.textContent).toBe("Covered by your Claude subscription");
  expect(host.textContent).toContain("1 run today, 2 min of work");
});

it("routine payment counts a covered day as zero paid on paid bars", () => {
  show([flux, { ...plan, finishedAt: now - 86400000 }]);
  expect(host.querySelector('[role="img"]')?.getAttribute("aria-label")).toContain("Tue $0, Wed $3.01");
});

it("routine payment describes short work on the card and in the breakdown", () => {
  show([{ ...plan, startedAt: now - 29999 }]);
  expect(host.textContent).toContain("less than a minute of work");
  act(() => host.querySelector("button")!.click());
  expect(host.querySelector("dialog")?.textContent).toContain("less than a minute of work");
});

it.each([["fr", "Inclus dans ton abonnement Claude"], ["ja", "ルーティンの費用"]])("routine payment uses the app's %s wording", async (locale, words) => {
  await setLocale(locale);
  try {
    show([plan]);
    expect(host.textContent).toContain(words);
  } finally { await setLocale("en"); }
});

it.each(["failed", "cancelled", "missed"] as const)("routine payment adds no payment warning to an unstarted %s row", status => {
  root = createRoot(host);
  const row = { id: old.id, runId: old.id, routineId: old.routineId, botId: "a", botName: "Wren",
    at: now, time: "12:00", title: old.routineName, status, tone: "bad" as const, line: null };
  act(() => root.render(createElement(DoneDetailed, { rows: [row], runs: [{ ...old, status, startedAt: undefined }], bots: [], instances: [], onOpen: vi.fn(), onOpenResults: vi.fn() })));
  expect(host.textContent).toContain("Wren");
  expect(host.textContent).not.toContain("payment not known");
});
