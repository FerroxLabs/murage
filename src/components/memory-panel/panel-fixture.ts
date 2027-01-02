// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test support for the memory panel: the real WorkspacePaneOpen with a server that answers as server/memory/settings.ts does.
// Only the server's answers and the store are fixtures. Used by the MemoryPanel *.dom.test.ts files.
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { owedNote as deletionOwedNote } from "@/lib/deletion-notes";
import { initialWorkspacePaneState, workspacePaneReducer, type WorkspacePaneState } from "@/lib/workspace-pane";

export type Body = Record<string, any> & { action: string };
export const row = (id: string, over: Record<string, unknown> = {}) => ({ id, version: 1, scopeId: "scope-sable", kind: "fact", text: `${id} text`, assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: Date.now() - 120_000, createdAt: Date.now() - 120_000, validTo: null, chat: { threadId: "task", name: "Launch day plan" }, bot: { id: "sable", name: "Sable" }, scopeKind: "bot", ...over });
export const note = (id: string) => row(id, { kind: "checkpoint" });
export const learning = { revision: 1, settings: { version: 3, automaticFacts: true, automaticProcedures: true, reviewMode: false, learnFrom: { chats: true, channels: true }, botsPaused: [] as string[] }, defaultOn: true, connection: { instanceId: "x", label: "x", source: "default" }, ceiling: { input: 10, output: 10, paused: false } };
export const status = (over: Record<string, unknown> = {}) => ({ mode: "active", storedMode: "active", held: false, capture: "on", recall: "on", learning, model: { state: "ready" }, semantic: null, records: {}, backlog: { pending: 0 }, deletion: { pending: 0 }, scopes: [{ id: "scope-sable", kind: "bot", ownerKey: "sable", label: "Sable" }, { id: "scope-moss", kind: "bot", ownerKey: "moss", label: "Moss" }], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] }, workerError: null, ...over });
export const refusal = (code: number, error: string) => Object.assign(new Error(error), { status: code, body: { error } });

type Answer = (body: Body, init?: { signal?: AbortSignal }) => unknown;
export const server = { status: status() as Record<string, unknown> | Error, on: {} as Record<string, Answer>, sent: [] as Body[] };
export const sent = (action: string) => server.sent.filter(body => body.action === action);
const defaults: Record<string, Answer> = {
  list: () => ({ records: [], scopeIds: null }), "import-review-list": () => ({ links: [] }), "scope-labels": () => ({ scopes: [] }),
  "waiting-list": () => ({ items: [], summary: { subjects: [], total: 0, later: 0 } }), "waiting-summary": () => ({ subjects: [], total: 0, later: 0 }),
  "notes-list": () => { throw refusal(400, "INVALID_MEMORY_ARGUMENTS"); },
};
async function api(path: string, init?: { method?: string; body?: string; signal?: AbortSignal }) {
  if (path === "/api/memory/status") { if (server.status instanceof Error) throw server.status; return server.status; }
  if (path === "/api/deletions/retry" && init?.method === "POST") {
    const body = { action: "deletions-retry" };
    server.sent.push(body);
    return await server.on[body.action]?.(body, init);
  }
  if (path !== "/api/memory/action") return null;
  const body = JSON.parse(init?.body ?? "{}") as Body;
  server.sent.push(body);
  return await (server.on[body.action] ?? defaults[body.action] ?? (() => null))(body, init);
}

const bots = [{ id: "sable", name: "Sable", threadId: "task", tasks: [{ threadId: "task", title: "Launch day plan" }], resumeCursors: {} }, { id: "moss", name: "Moss", threadId: "moss-task", resumeCursors: {} }];
type State = { owedNote?: ReturnType<typeof deletionOwedNote>; bots: typeof bots; groups: unknown[]; selectedId: string; appSettingsAnchor: null; config: object; workspacePane: WorkspacePaneState };
let state: State;
const listeners = new Set<() => void>();
export const dispatched: Array<Record<string, any>> = [];
const dispatch = (action: Record<string, any>) => {
  dispatched.push(action);
  if (action.type === "workspacePane") state = { ...state, workspacePane: workspacePaneReducer(state.workspacePane, action.action) };
  if (action.type === "deletionOwed") state = { ...state, owedNote: deletionOwedNote(action.notices) };
  if (action.type === "select") state = { ...state, selectedId: action.id };
  for (const listener of [...listeners]) listener();
};
const useStore = () => ({ state: useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => state), dispatch });
/** `vi.mock("@/state/store", () => (globalThis as any).panelStore)`: one store, also after vi.resetModules(). */
(globalThis as Record<string, unknown>).panelStore = { api, useStore, useStoreIfAny: useStore };

let config: Record<string, unknown> = {};
export const surface = (answer: Record<string, unknown>) => { config = answer; };
let root: Root | null = null;
export let host: HTMLDivElement;
export function reset() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  config = { surface: "desktop", computer: true };
  Object.assign(server, { status: status(), on: {}, sent: [] }); dispatched.length = 0; window.sessionStorage.clear(); window.localStorage.clear();
  state = { bots, groups: [], selectedId: "sable", appSettingsAnchor: null, config: {}, workspacePane: { ...initialWorkspacePaneState, open: true, section: "memory", compactView: "workspace" } };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(config)));
}
export async function unmount() { await act(async () => root?.unmount()); root = null; host?.remove(); vi.unstubAllGlobals(); }
export const wait = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
export const settled = async () => { for (let turn = 0; turn < 4; turn++) await wait(); };
/** Opens the pane as the app does; call after vi.resetModules() when the surface differs per test. */
export async function open(botId = "sable") {
  const { WorkspacePaneOpen } = await import("../WorkspacePane");
  await import("./MemoryPanel"); // the panel's own chunk is read before the clock of a test starts
  const Pane = () => { const { state: now } = useStore(); return createElement(WorkspacePaneOpen, { bot: now.bots.find(bot => bot.id === now.selectedId) as never, drafts: {} as never }); };
  state = { ...state, selectedId: botId };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(createElement(Pane)); });
  for (let turn = 0; turn < 40 && !host.querySelector('[data-testid="memory-panel"],[data-testid="memory-settings"]'); turn++) await wait();
  await wait(); await wait();
}
export const owed = (notices: unknown) => act(async () => dispatch({ type: "deletionOwed", notices }));
export const select = (botId: string) => act(async () => dispatch({ type: "select", id: botId }));
export const text = () => host.textContent ?? "";
export const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll<HTMLElement>('button,[role^="menuitem"]')].find(item => item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
export const press = async (label: string, within?: ParentNode) => { const item = button(label, within); if (!item) throw new Error(`no button "${label}" in: ${text().slice(0, 600)}`); await act(async () => item.click()); await wait(); };
export async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
export const search = () => host.querySelector<HTMLInputElement>('input[role="searchbox"]') ?? host.querySelector<HTMLInputElement>("input:not([type])")!;
export const rows = () => [...host.querySelectorAll<HTMLElement>("[data-memory-row]")];
export const rowIds = () => rows().map(item => item.dataset.memoryRow!.split(":")[0]);
export const key = (target: Element, name: string, more: KeyboardEventInit = {}) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more })); });
