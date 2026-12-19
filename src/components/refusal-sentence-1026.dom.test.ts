// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SE11, SE12 (SWEEP-deadend-1210): project routes refuse with `{ error: "not_allowed", reason: "<sentence>" }` (server/project-routes.ts
// refused; the brief PATCH in server/index.ts with server/project-briefs.ts reasons). The shared api() built its error from `error`, so the
// Needs-you row showed the word "not_allowed" and the instructions field showed "Saved." before a red "not_allowed" banner. Both surfaces run
// here on the real api() and the real store; only the network answer is a fixture, with the server's body shape.
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/LayerSurface", () => ({ LayerSurface: ({ children }: { children: unknown }) => children }));
vi.mock("@/lib/focus-trap", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/focus-trap")>(), useFocusTrap: () => null }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {} }) }));

import { StoreProvider, useStore, type Action, type Group } from "@/state/store";
import ProjectInboxRows from "./ProjectInboxRows";
import { ChannelDetailsPanel } from "./ChannelDetailsPanel";
import type { ProjectInboxRow } from "../../shared/inbox";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Route = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;
let root: Root, host: HTMLDivElement;
function serve(route: Route) {
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(route(String(input), init) ?? json(200, {}))) as typeof fetch);
}
const flush = async () => { for (let i = 0; i < 10; i += 1) await act(async () => { await Promise.resolve(); }); };

beforeEach(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("SE11 a refused Retry step on a Needs-you project row shows the server's sentence", () => {
  it("Retry step on a card the server refuses: the row reads the reason, never the code", async () => {
    const reason = "Card 3 has no one assigned. Assign a bot to it, then retry.";
    serve((url, init) => {
      if (url.endsWith("/api/groups/g1/board") && (init?.method ?? "GET") === "GET") return json(200, { cards: [{ id: "c3", revision: 4 }] });
      if (url.endsWith("/api/groups/g1/board/cards/c3") && init?.method === "PATCH") return json(409, { error: "not_allowed", reason });
      return undefined;
    });
    const row = { groupId: "g1", sentence: "One step is stuck", approvals: [], goals: [], deadWaitCards: [{ cardId: "c3", waitingKind: "restart" }] } as unknown as ProjectInboxRow;
    act(() => root.render(createElement(ProjectInboxRows, { rows: [row], onSettled: () => {}, onStale: () => {}, onOpen: () => {} })));
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "Retry step")!;
    expect(retry).toBeDefined();
    await act(async () => { retry.click(); });
    await flush();
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(reason);
  });
});

describe("SE12 project instructions: no \"Saved.\" before the answer, and a refusal shown in place", () => {
  const group = { id: "p1", name: "Launch", threadId: "t-p1", memberIds: [], bulletin: "Old rules", defaultResponder: { kind: "everyone" } } as unknown as Group;
  it("a closed project refuses the brief: the field shows \"This project is closed.\", never \"Saved.\" or \"not_allowed\"", async () => {
    let answer!: (response: Response) => void;
    serve((url, init) => {
      if (url.endsWith("/api/groups/p1") && init?.method === "PATCH") return new Promise<Response>(resolve => { answer = resolve; });
      return undefined;
    });
    act(() => root.render(createElement(StoreProvider, null, createElement(ChannelDetailsPanel, { group, onClose: () => {}, triggerRef: { current: null } }))));
    await flush();
    const field = host.querySelector<HTMLTextAreaElement>("#channel-details-instructions")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => { setValue.call(field, "New rules"); field.dispatchEvent(new Event("input", { bubbles: true })); });
    const save = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Save instructions")!;
    await act(async () => { save.click(); });
    await flush();
    // the PATCH is still unanswered: nothing may say it was saved
    expect(host.textContent).not.toContain("Saved.");
    expect(answer, "the save went to the server").toBeTypeOf("function");
    await act(async () => { answer(json(409, { error: "not_allowed", reason: "This project is closed." })); });
    await flush();
    expect(host.textContent).not.toContain("Saved.");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This project is closed.");
    expect(document.body.textContent).not.toContain("not_allowed");
  });
  // ASTRA 98606c63d2 High: the optimistic patch makes the stored instructions equal the field while the PATCH is unanswered, so a second
  // Save flashed "Saved." at once. Here the panel reads its group from the store, as in the app (src/App.tsx), and Save is pressed twice.
  it("a second Save while the first is unanswered says nothing, and the refusal still lands in place", async () => {
    let answer!: (response: Response) => void;
    serve((url, init) => {
      if (url.endsWith("/api/groups/p1") && init?.method === "PATCH") return new Promise<Response>(resolve => { answer = resolve; });
      return undefined;
    });
    let dispatch!: (action: Action) => void;
    const FromStore = () => {
      const store = useStore(); dispatch = store.dispatch;
      const held = store.state.groups.find(g => g.id === "p1");
      return held ? createElement(ChannelDetailsPanel, { group: held, onClose: () => {}, triggerRef: { current: null } }) : null;
    };
    act(() => root.render(createElement(StoreProvider, null, createElement(FromStore))));
    await act(async () => { dispatch({ type: "groupPatched", origin: { source: "stream" }, group: group as Group } as Action); });
    await flush();
    const field = host.querySelector<HTMLTextAreaElement>("#channel-details-instructions")!;
    expect(field).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => { setValue.call(field, "New rules"); field.dispatchEvent(new Event("input", { bubbles: true })); });
    const save = () => [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Save instructions")!;
    await act(async () => { save().click(); });
    await flush();
    await act(async () => { save().click(); });
    await flush();
    expect(host.textContent).not.toContain("Saved.");
    await act(async () => { answer(json(409, { error: "not_allowed", reason: "This project is closed." })); });
    await flush();
    expect(host.textContent).not.toContain("Saved.");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This project is closed.");
  });

  // ASTRA 72bf3a64da High: the pending save must outlive the About tab (switching tabs remounts it), and an earlier answer must not speak
  // for a later, still unanswered text.
  async function storePanel() {
    const answers: Array<(response: Response) => void> = [];
    serve((url, init) => {
      if (url.endsWith("/api/groups/p2") && init?.method === "PATCH") return new Promise<Response>(resolve => { answers.push(resolve); });
      return undefined;
    });
    let dispatch!: (action: Action) => void;
    let setShown!: (shown: boolean) => void;
    let banner: string | null = null;
    const FromStore = () => {
      const store = useStore(); dispatch = store.dispatch; banner = store.state.error ?? null;
      const [shown, show] = useState(true); setShown = show;
      const held = store.state.groups.find(g => g.id === "p2");
      return held && shown ? createElement(ChannelDetailsPanel, { group: held, onClose: () => {}, triggerRef: { current: null } }) : null;
    };
    act(() => root.render(createElement(StoreProvider, null, createElement(FromStore))));
    await act(async () => { dispatch({ type: "groupPatched", origin: { source: "stream" }, group: { ...group, id: "p2", threadId: "t-p2" } as Group } as Action); });
    await flush();
    const type = (text: string) => {
      const field = host.querySelector<HTMLTextAreaElement>("#channel-details-instructions")!;
      // a read-only field takes no typing (the browser's rule; jsdom's value setter does not apply it)
      if (field.readOnly) return;
      act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    const save = async () => { await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Save instructions")!.click(); }); await flush(); };
    const remount = async () => { act(() => setShown(false)); await flush(); act(() => setShown(true)); await flush(); };
    const field = () => host.querySelector<HTMLTextAreaElement>("#channel-details-instructions")!;
    const saveButton = () => [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Save instructions")!;
    return { answers, type, save, remount, field, saveButton, hide: async () => { act(() => setShown(false)); await flush(); }, banner: () => banner };
  }
  it("reopened while the save is unanswered: Save says nothing until the answer, then shows the refusal", async () => {
    const p = await storePanel();
    p.type("New rules"); await p.save();
    await p.remount();
    await p.save();
    expect(host.textContent).not.toContain("Saved.");
    await act(async () => { p.answers[0]!(json(409, { error: "not_allowed", reason: "This project is closed." })); });
    await flush();
    expect(host.textContent).not.toContain("Saved.");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This project is closed.");
  });
  // ASTRA db88cf7b1a High 1: Save A, Save A again, edit B and Save B while A is unanswered flashed "Saved." for A over the unanswered B.
  // One save at a time: while A is unanswered the field is read-only and Save is off, so no B is sent and A's answer speaks for the field.
  it("while a save is unanswered the field and Save wait: one request, and its answer speaks for the text on screen", async () => {
    const p = await storePanel();
    p.type("First rules"); await p.save();
    await p.save();
    p.type("Second rules"); await p.save();
    p.field().dispatchEvent(new FocusEvent("focusout", { bubbles: true })); await flush();
    expect(host.textContent).not.toContain("Saved.");
    expect(p.answers).toHaveLength(1);
    expect(p.field().readOnly).toBe(true);
    expect(p.saveButton().disabled).toBe(true);
    // an open project keeps the text in its brief and answers with the brief's rules (server/index.ts groupInstructions)
    await act(async () => { p.answers[0]!(json(200, { group: { ...group, id: "p2", bulletin: "First rules" } })); });
    await flush();
    expect(p.field().value).toBe("First rules");
    expect(host.textContent).toContain("Saved.");
    // a reopened tab reads the stored instructions: the accepted text
    await p.remount(); expect(p.field().value).toBe("First rules");
    expect(p.field().readOnly).toBe(false);
  });
  // MAIN-RULING :21880: About shows the instructions the server answers with (an open project's brief rules), never the typed text over them.
  it("an accepted save shows the instructions the server keeps", async () => {
    const p = await storePanel();
    p.type("Typed rules"); await p.save();
    await act(async () => { p.answers[0]!(json(200, { group: { ...group, id: "p2", bulletin: "Kept rules" } })); });
    await flush();
    expect(p.field().value).toBe("Kept rules");
    await p.remount(); expect(p.field().value).toBe("Kept rules");
  });
  it("an accepted save whose answer is the text already held shows that text, not the typed one", async () => {
    const p = await storePanel();
    p.type("Typed rules"); await p.save();
    await act(async () => { p.answers[0]!(json(200, { group: { ...group, id: "p2", bulletin: "Old rules" } })); });
    await flush();
    expect(p.field().value).toBe("Old rules");
  });
  // ASTRA db88cf7b1a High 2: Save A, Save B while A is unanswered, both refused: B's rollback put the already refused A back in the field.
  it("refused while a later text was typed: the field holds the text the server keeps, never a refused one", async () => {
    const p = await storePanel();
    p.type("First rules"); await p.save();
    p.type("Second rules"); await p.save();
    for (const answer of p.answers) await act(async () => { answer(json(409, { error: "not_allowed", reason: "This project is closed." })); });
    await flush();
    expect(p.field().value).toBe("Old rules");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This project is closed.");
    expect(host.textContent).not.toContain("Saved.");
  });
  // FABLE db88cf7b1a M1: a refusal that arrives while the About tab is closed is shown as the banner, not lost.
  it("refused while the panel is closed: the reason is raised as the banner", async () => {
    const p = await storePanel();
    p.type("First rules"); await p.save();
    await p.hide();
    await act(async () => { p.answers[0]!(json(409, { error: "not_allowed", reason: "This project is closed." })); });
    await flush();
    expect(p.banner()).toBe("This project is closed.");
  });

  it("an accepted save still says \"Saved.\" once the server answers", async () => {
    serve((url, init) => (url.endsWith("/api/groups/p1") && init?.method === "PATCH" ? json(200, { group: { ...group, bulletin: "New rules" } }) : undefined));
    act(() => root.render(createElement(StoreProvider, null, createElement(ChannelDetailsPanel, { group, onClose: () => {}, triggerRef: { current: null } }))));
    await flush();
    const field = host.querySelector<HTMLTextAreaElement>("#channel-details-instructions")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    act(() => { setValue.call(field, "New rules"); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Save instructions")!.click(); });
    await flush();
    expect(host.textContent).toContain("Saved.");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
