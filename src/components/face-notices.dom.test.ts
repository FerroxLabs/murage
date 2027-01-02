// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import App from "@/App";
import { StoreProvider, useStore } from "@/state/store";
import { chatDeletionNote } from "@/lib/deletion-notes";
import { UpdateBanner } from "./UpdateBanner";
import { TERMS_VERSION } from "@/lib/terms";
import { publishReconnectApps } from "./ReconnectAppsBanner";
import { DiskLowCard } from "./DiskLowCard";
import { BandOutlet, BandProvider } from "./ui/Band";
import { DeletionNoteBanner } from "./DeletionNoteBanner";
import { OfflineBand } from "./shell/OfflineBand";
import { LazyFallback } from "./LazyFallback";
import { OwnerCodeDialogView } from "./cloud/OwnerCodeDialog";
import { PhoneRoutineList } from "./phone/PhoneRoutineList";

it("keeps a late stop first and discloses both offline and sign-in until they clear", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const listeners = new Set<(state: unknown) => void>();
  const report = (state: unknown) => { for (const listener of listeners) listener(state); };
  Object.assign(window, { muragebox: { onServerLifecycle(cb: typeof report) { listeners.add(cb); return () => { listeners.delete(cb); }; }, openServerLog: async () => true } });
  vi.stubGlobal("fetch", async (path: string) => {
    switch (path) {
      case "/api/desktop-secret": return Response.json({}, { status: 404 });
      case "/api/terms": return Response.json({ accepted: true, version: TERMS_VERSION });
      case "/api/config": return Response.json({ surface: "remote", computer: false, composio: { configured: false } });
      case "/api/bots?view=sidebar": return new Promise(() => {});
      default: return Response.json({ instances: [], routines: [], runs: [], webhooks: [] });
    }
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label);
  try {
    await act(async () => root.render(h(App)));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => publishReconnectApps([{ slug: "calendar", label: "Calendar", accounts: [] }]));
    await act(async () => report({ state: "restarting", attempt: 1 }));
    expect(host.textContent).toContain("starting again");
    expect(button("2 more")).toBeDefined();
    expect(host.textContent).not.toContain("Calendar needs you");
    await act(async () => report({ state: "failed", attempt: 2 }));
    expect(button("Open log")).toBeDefined();
    await act(async () => button("2 more")!.click());
    expect(host.textContent).toContain("Calendar needs you");
    expect(host.textContent).toContain("No internet");
    await act(async () => button("2 more")!.click());
    expect(host.textContent).not.toContain("Calendar needs you");
    await act(async () => report({ state: "running" }));
    expect(button("1 more")).toBeDefined();
    await act(async () => { online.mockReturnValue(true); window.dispatchEvent(new Event("online")); });
    expect(host.textContent).toContain("Calendar needs you");
    expect(button("1 more")).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    publishReconnectApps([]);
    host.remove();
    Reflect.deleteProperty(window, "muragebox");
    online.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

function view(element: React.ReactElement) {
  const box = document.createElement("div");
  box.innerHTML = renderToStaticMarkup(element);
  return box;
}

it("explains how long chats stay read-only and offers a restart", () => {
  const box = view(h(DiskLowCard, { diskLow: { mode: "read-only" } }));
  expect(box.textContent).toContain("Chats are read-only until there is room.");
  expect(box.querySelector("button")?.textContent).toBe("Restart Murage");
});

it("names the wait visibly in the pane", () => {
  expect(view(h(LazyFallback, { pane: true })).textContent).toContain("Loading");
});

it("allows entering and correcting the entire owner code in one field", () => {
  const box = view(h(OwnerCodeDialogView, { session: { phase: "ready", maskedEmail: "", act: "save", resendAt: 0, error: "" },
    digits: Array.from("123456"), secondsLeft: 0, onChange: vi.fn(), onKey: vi.fn(), onConfirm: vi.fn(), onResend: vi.fn(), onCancel: vi.fn() }));
  expect(box.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')?.value).toBe("123456");
  expect(box.textContent).toContain("Continue");
});

it("gives the empty routine list a heading and a way to create a routine", () => {
  const box = view(h(PhoneRoutineList, { routines: [], botName: () => undefined, now: Date.now(), onNew: vi.fn(), onOpen: vi.fn() }));
  expect(box.querySelector("h2, h3, [role=heading]")?.textContent).toBeTruthy();
  expect(box.querySelector("button")?.textContent).toContain("New routine");
});

it("keeps a pending deletion discoverable, runs its retry and promotes it when offline clears", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const retry = vi.fn();
  const dismiss = vi.fn();
  const render = (offline: boolean) => root.render(h(BandProvider, {
    children: h("div", null, h(BandOutlet), h(DeletionNoteBanner, {
      note: { title: "Still waiting to delete a file.", items: ["The folder is in use."], retry: true },
      onRetry: retry, onDismiss: dismiss,
    }), h(OfflineBand, { desktop: true, connectivity: offline ? "offline" : "online" })),
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => render(true));
    const more = host.querySelector("button");
    expect(more?.textContent).toBe("1 more");
    await act(async () => more!.click());
    expect(host.textContent).toContain("The folder is in use.");
    expect(host.textContent).not.toContain("Everything else was deleted.");
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Try again now")!.click());
    expect(retry).toHaveBeenCalledOnce();
    await act(async () => render(false));
    expect(host.textContent).toContain("Still waiting to delete a file.");
    expect(host.textContent).not.toContain("1 more");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
    expect(dismiss).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each([
  { type: "deleteTask", botId: "bot", threadId: "thread" },
  { type: "deleteGroupTask", groupId: "room", threadId: "thread" },
  { type: "deleteGroup", groupId: "room" },
  { type: "deleteBot", source: "local", botId: "bot", attempt: "attempt" },
] as const)("$type reports the shared folder without promising a locked attachment was deleted", async action => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => Response.json(init?.method === "DELETE" ? {
    ok: true, failed: ["attachments/locked.txt"],
    leftovers: [{ what: "Files this conversation made there, and the engine's history for that folder", where: 'the folder "Shared" you chose' }],
  } : {}));
  function Conversation() {
    const { state, dispatch } = useStore();
    const note = chatDeletionNote(state.deletionNote);
    return note ? h(DeletionNoteBanner, { note, onDismiss: vi.fn() })
      : h("button", { onClick: () => dispatch(action) }, "Delete");
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(StoreProvider, { children: h(BandProvider, {
      children: h("div", null, h(BandOutlet), h(Conversation)),
    }) })));
    await act(async () => host.querySelector("button")!.click());
    const notice = host.querySelector('[role="status"]')?.textContent;
    expect(notice).toContain('the folder "Shared" you chose');
    expect(notice).toContain('Files from this conversation stay in the folder "Shared" you chose.');
    expect(notice).toContain("The engine's history for that folder also stays.");
    expect(notice).not.toContain("will finish removing these");
    expect(notice).not.toContain("locked.txt");
    expect(notice).not.toContain("Everything else was deleted.");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("warns about older drafts before restart in the downloaded update band", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const install = vi.fn(async () => {});
  Object.assign(window, { muragebox: { updater: { install, onState(report: (state: unknown) => void) {
    report({ status: "downloaded", version: "1.0.28", installMode: "restart" });
    return () => {};
  } } } });
  localStorage.setItem("murage-drafts", JSON.stringify({ "bot:one": "unfinished words" }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(h(BandProvider, { children: h("div", null, h(BandOutlet), h(UpdateBanner)) })));
    const restart = [...host.querySelectorAll("button")].find(b => b.textContent === "Restart to update");
    expect(restart).toBeDefined();
    expect(host.textContent).not.toContain("unfinished words");
    expect(host.textContent).toContain("copy your words before closing the old tab");
    await act(async () => restart!.click());
    expect(install).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    localStorage.removeItem("murage-drafts");
    Reflect.deleteProperty(window, "muragebox");
    vi.unstubAllGlobals();
  }
});
