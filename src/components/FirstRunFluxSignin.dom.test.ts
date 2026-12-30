// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The first run's Flux step signs in through the browser. Every state is
// driven through the card a person sees (FirstRunCard on the `key` variant)
// against a stand-in for the desktop bridge; the flow behind that bridge has
// its own tests in electron/flux-desktop-signin.node-test.mjs.
import type { InstanceInfo } from "@/state/store";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  refresh: vi.fn(async () => {}),
  instances: [] as { instanceId: string; snapshot: { authenticated?: boolean } }[],
  features: undefined as Record<string, unknown> | undefined,
}));
vi.mock("@/state/store", () => ({
  api: mocks.api,
  useStore: () => ({ state: { instances: mocks.instances, config: { features: mocks.features } }, dispatch: mocks.dispatch, refreshAfterKey: mocks.refresh }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/lib/first-run-gate", () => ({ identifyEmail: () => {}, setEmailGateDone: () => {} }));
vi.mock("@/lib/trusted-html", () => ({ trustedPreviewDocument: () => "", trustedSvg: () => "", useSanitizerReady: () => false }));

const { FirstRunCard } = await import("./FirstRunCard");
const { forgetSetupView, readSetupView, useRefreshSetupOnBotChange, BOT_CHANGE_REREAD_MS } = await import("./FirstRunChrome");
const { recheckFluxSignin } = await import("@/lib/flux-signin");
const { setupCardKey } = await import("../../shared/setup-card");

type Result = { ok: true; status: { configured: boolean; revision: string } } | { ok: false; code: string; message: string };
const DONE: Result = { ok: true, status: { configured: true, revision: "rev-2" } };
const CANCELLED: Result = { ok: false, code: "cancelled", message: "Sign-in was cancelled. Nothing was changed." };
const REFUSED = { ok: false, code: "rejected", message: "Sign-in did not finish. Try again, or paste your key instead." } as const satisfies Result;

const KEY_REFUSED = "Murage saved your new Flux Router key, but Flux Router does not accept it yet. Wait a moment, then try again.";

const ENGINE = [{ id: "claude", name: "Claude Code", installed: true }];
let view: Record<string, unknown>;
let proof: Record<string, unknown>;
/** Whether a Flux key is saved here: from the desktop's "done" on, until the owner removes it. */
let saved = false;
/** The open sign-in: what the desktop answers, and when. */
let settle: (result: Result) => void, refuse: (cause: Error) => void;
let host: HTMLDivElement, root: Root;
const start = vi.fn(), cancel = vi.fn();

const calls = (path: string) => mocks.api.mock.calls.filter(([p]) => p === path);
const bodies = (path: string) => calls(path).map(([, init]) => JSON.parse((init as RequestInit).body as string));
const text = () => host.textContent ?? "";
const find = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const press = async (name: string) => {
  const button = find(name);
  expect(button, `button ${name} in: ${text()}`).toBeDefined();
  await act(async () => { button!.click(); });
};
const field = () => host.querySelector<HTMLInputElement>('input[name="flux-router-key"]');
const type = async (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field()!, value);
  field()!.dispatchEvent(new Event("input", { bubbles: true }));
});
const online = (value: boolean) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(value);

async function open(settled = false): Promise<void> {
  forgetSetupView();
  await readSetupView(true);
  root = createRoot(host);
  await render(settled);
}
async function render(settled: boolean): Promise<void> {
  await act(async () => root.render(createElement(FirstRunCard, {
    bot: { id: "chief", threadId: "t", name: "Chief of Staff" } as never,
    message: { id: "m", role: "bot", kind: "options", at: 1, card: { title: "Setup", options: [], setup: { step: "flux", variant: "key", key: setupCardKey("flux", "key"), settled } } } as never,
  })));
}
const close = () => act(async () => root.unmount());

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.instances = [];
  mocks.features = undefined;
  view = { steps: [], agents: [], signedOutAgents: [], ownerName: "Alex", nothingToThinkWith: true };
  proof = { modelCount: 3 };
  saved = false;
  for (const mock of [mocks.api, mocks.dispatch, mocks.refresh, start, cancel]) mock.mockReset();
  mocks.api.mockImplementation(async (path: string) =>
    path === "/api/setup" ? view : path === "/api/flux-connection" ? { configured: saved, revision: "rev-1" } : path === "/api/flux-connection/test" ? proof : {});
  start.mockImplementation(() => new Promise<Result>((resolve, reject) => { settle = (result) => { if (result.ok) saved = true; resolve(result); }; refuse = reject; }));
  // The desktop ends an open flow as "cancelled"; with none open it does nothing.
  cancel.mockImplementation(async () => { if (start.mock.calls.length) settle(CANCELLED); });
  (window as { muragebox?: unknown }).muragebox = { fluxSignin: { start, cancel } };
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  if (start.mock.calls.length) await act(async () => settle(CANCELLED));
  await close();
  // The refused key is remembered for the window, not for one card: the next row starts without it.
  await recheckFluxSignin({ request: async () => ({ configured: true, modelCount: 1 }), refresh: async () => {}, answer: async () => {} });
  document.body.replaceChildren();
  delete (window as { muragebox?: unknown }).muragebox;
  vi.restoreAllMocks();
});

describe("the first run signs in to Flux Router in the browser", () => {
  it("ready: one main button, no key field, and the small ways out", async () => {
    await open();
    expect(text()).toContain("Your bots need a brain first.");
    expect(find("Sign in with Flux Router")).toBeDefined();
    expect(text()).toContain("Opens your browser. New here? Make your account there.");
    for (const name of ["Paste a key instead", "Use another AI tool", "Not now"]) expect(find(name), name).toBeDefined();
    expect(field()).toBeNull();
    expect(find("I need a key")).toBeUndefined();
    expect(text()).toContain("Smart routing");
    expect(text()).toContain("To save private chats to Flux, turn on memory in your Flux account and in Murage’s Memory settings.");
  });

  it("waiting, then connected: the key is proved, the step is answered, and no key passes through here", async () => {
    await open();
    await press("Sign in with Flux Router");
    expect(start).toHaveBeenCalledExactlyOnceWith({ action: "connect", revision: "rev-1" });
    expect(text()).toContain("Finish in your browser");
    expect(text()).toContain("Sign in there. Murage carries on by itself.");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Waiting for your browser…");
    for (const name of ["Cancel sign-in", "Paste a key instead", "Not now"]) expect(find(name), name).toBeDefined();
    expect(find("Use another AI tool")).toBeUndefined();
    expect(calls("/api/setup/answer")).toHaveLength(0);
    await act(async () => settle(DONE));
    expect(text()).toContain("Signed in. Flux Router is connected.");
    expect(text()).toContain("Your key is locked away on this computer.");
    expect(text()).toContain("Next, your first job.");
    for (const name of ["Sign in with Flux Router", "Cancel sign-in", "Paste a key instead", "Not now"]) expect(find(name), name).toBeUndefined();
    expect(calls("/api/flux-connection/test")).toHaveLength(1);
    expect(bodies("/api/setup/answer")).toEqual([{ step: "flux", answer: "key proved" }]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(calls("/api/flux-connection/mutate")).toHaveLength(0);
  });

  it("replaces the saved key when there is one", async () => {
    const base = mocks.api.getMockImplementation()!;
    mocks.api.mockImplementation(async (path: string) => (path === "/api/flux-connection" ? { configured: true, revision: "rev-9" } : base(path)));
    await open();
    await press("Sign in with Flux Router");
    expect(start).toHaveBeenCalledExactlyOnceWith({ action: "replace", revision: "rev-9" });
  });

  it("claims no connection when Flux Router could not be asked about the new key", async () => {
    proof = { code: "offline" };
    await open();
    await press("Sign in with Flux Router");
    await act(async () => settle(DONE));
    expect(bodies("/api/setup/answer")).toEqual([{ step: "flux", answer: "key saved, not proved" }]);
    expect(text()).not.toContain("Flux Router is connected");
  });

  it("does not answer the step when Flux Router refuses the new key", async () => {
    proof = { code: "unauthorized" };
    await open();
    await press("Sign in with Flux Router");
    await act(async () => settle(DONE));
    expect(calls("/api/setup/answer")).toHaveLength(0);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(KEY_REFUSED);
  });

  it("Try again after Flux Router refused the new key asks about the saved key, and signs in no second time", async () => {
    proof = { code: "unauthorized" };
    await open();
    await press("Sign in with Flux Router");
    await act(async () => settle(DONE));
    await press("Try again");
    expect(start).toHaveBeenCalledTimes(1);
    expect(calls("/api/flux-connection/test")).toHaveLength(2);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(KEY_REFUSED);
    // No answer this time: Flux's refusal stands, and the step is not called done.
    proof = { code: "offline" };
    await press("Try again");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(KEY_REFUSED);
    expect(calls("/api/setup/answer")).toHaveLength(0);
    // The card was closed and opened in between: the key is still the saved one.
    await close();
    await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(KEY_REFUSED);
    proof = { modelCount: 3 };
    await press("Try again");
    expect(start).toHaveBeenCalledTimes(1);
    expect(bodies("/api/setup/answer")).toEqual([{ step: "flux", answer: "key proved" }]);
    expect(text()).toContain("Signed in. Flux Router is connected.");
  });

  it("the refused key was removed meanwhile: Try again signs in, and nothing is called saved", async () => {
    proof = { code: "unauthorized" };
    await open();
    await press("Sign in with Flux Router");
    await act(async () => settle(DONE));
    saved = false;
    await press("Try again");
    expect(start).toHaveBeenCalledTimes(2);
    expect(text()).toContain("Finish in your browser");
    expect(calls("/api/setup/answer")).toHaveLength(0);
  });

  it("after a refused key, a new sign-in is still there under Paste a key instead", async () => {
    proof = { code: "forbidden" };
    await open();
    await press("Sign in with Flux Router");
    await act(async () => settle(DONE));
    await press("Paste a key instead");
    await press("Sign in instead");
    await press("Sign in with Flux Router");
    expect(start).toHaveBeenCalledTimes(2);
    await act(async () => settle(CANCELLED));
    await press("Try again");
    expect(start).toHaveBeenCalledTimes(3);
  });

  it("cancelled: says nothing changed and offers another try", async () => {
    await open();
    await press("Sign in with Flux Router");
    await press("Cancel sign-in");
    expect(text()).toContain("Sign in to Flux Router");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Sign-in was cancelled. Nothing was changed.");
    for (const name of ["Try again", "Paste a key instead", "Use another AI tool", "Not now"]) expect(find(name), name).toBeDefined();
    expect(calls("/api/setup/answer")).toHaveLength(0);
    expect(calls("/api/setup/skip")).toHaveLength(0);
    await press("Try again");
    expect(start).toHaveBeenCalledTimes(2);
    expect(text()).toContain("Finish in your browser");
  });

  it.each([
    ["timed out", { ok: false, code: "timeout", message: "Sign-in timed out. Try again, or paste your key instead." }],
    ["refused", REFUSED],
    ["browser would not open", { ok: false, code: "browser", message: "Could not open your browser. Paste your key instead." }],
  ] as [string, Result & { ok: false }][])("%s: shows the desktop's own sentence", async (_name, result) => {
    await open();
    await press("Sign in with Flux Router");
    await act(async () => settle(result));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(result.message);
    expect(find("Try again")).toBeDefined();
  });

  it("keyring refusal: says what to install, in the words Settings uses", async () => {
    await open();
    await press("Sign in with Flux Router");
    await act(async () => refuse(new Error("Error invoking remote method 'flux-signin:start': Error: Murage will not save this key yet. This computer has no unlocked keyring, so MURAGE_ALLOW_PLAINTEXT_SECRETS")));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("This computer has no unlocked keyring, so a saved key would only be hidden, not protected.");
    expect(calls("/api/setup/answer")).toHaveLength(0);
  });

  it("offline: opens no browser and says why", async () => {
    online(false);
    await open();
    await press("Sign in with Flux Router");
    expect(start).not.toHaveBeenCalled();
    expect(text()).toContain("This needs the internet.");
    expect(find("Sign in with Flux Router")).toBeDefined();
  });

  it("switched off by config, or no desktop bridge: pasting a key stays the main way", async () => {
    mocks.features = { fluxDesktopSignin: false };
    await open();
    expect(find("Sign in with Flux Router")).toBeUndefined();
    expect(field()).not.toBeNull();
    for (const name of ["I need a key", "Not now", "Connect Flux Router"]) expect(find(name), name).toBeDefined();
    await close();
    mocks.features = undefined;
    delete (window as { muragebox?: unknown }).muragebox;
    await open();
    expect(find("Sign in with Flux Router")).toBeUndefined();
    expect(field()).not.toBeNull();
    expect(find("I need a key")).toBeDefined();
  });

  it("switched off while this window was open: the refusal is said and the paste way takes over", async () => {
    await open();
    await press("Sign in with Flux Router");
    await act(async () => settle({ ok: false, code: "FLUX_SIGNIN_UNAVAILABLE", message: "Sign in with Flux is turned off on this computer. Paste your key instead." }));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("turned off on this computer");
    expect(field()).not.toBeNull();
    expect(find("Try again")).toBeUndefined();
  });

  it("closed while waiting: the sign-in still finishes the step, once", async () => {
    await open();
    await press("Sign in with Flux Router");
    await close();
    await act(async () => settle(DONE));
    expect(bodies("/api/setup/answer")).toEqual([{ step: "flux", answer: "key proved" }]);
    await open(true);
    expect(find("Sign in with Flux Router")).toBeUndefined();
  });

  it("closed while waiting, and the new key could not be saved: the card says so when it is opened again, until the next try", async () => {
    const message = "Flux Router made a key, but Murage could not save it on this computer. Remove that key in your Flux Router account, then try again. If this keeps happening, restart Murage.";
    await open();
    await press("Sign in with Flux Router");
    await close();
    await act(async () => settle({ ok: false, code: "unsaved", message }));
    await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
    await press("Try again");
    await act(async () => settle(DONE));
    await close();
    await open();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("closed and opened again while waiting: still waiting, still cancellable, no second sign-in", async () => {
    await open();
    await press("Sign in with Flux Router");
    await close();
    await open();
    expect(text()).toContain("Finish in your browser");
    expect(start).toHaveBeenCalledTimes(1);
    await act(async () => settle(DONE));
    expect(text()).toContain("Signed in. Flux Router is connected.");
    expect(bodies("/api/setup/answer")).toHaveLength(1);
  });

  it("Not now while waiting ends the sign-in first, then passes the step over as it does today", async () => {
    view = { ...view, agents: ENGINE, nothingToThinkWith: false };
    await open();
    await press("Sign in with Flux Router");
    cancel.mockClear();
    await press("Not now");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(bodies("/api/setup/skip")).toEqual([{ step: "flux" }]);
  });

  it("Not now before the desktop has been asked: no browser opens, and the step is passed over", async () => {
    view = { ...view, agents: ENGINE, nothingToThinkWith: false };
    let answerStatus = (_status: object) => {};
    const base = mocks.api.getMockImplementation()!;
    await open();
    mocks.api.mockImplementation((path: string) => (path === "/api/flux-connection" ? new Promise((resolve) => { answerStatus = resolve; }) : base(path)));
    await press("Sign in with Flux Router");
    await press("Not now");
    await act(async () => answerStatus({ configured: false, revision: "rev-1" }));
    expect(start).not.toHaveBeenCalled();
    expect(bodies("/api/setup/skip")).toEqual([{ step: "flux" }]);
  });

  it("the step finished somewhere else while waiting: the sign-in ends and the card stops asking", async () => {
    await open();
    await press("Sign in with Flux Router");
    await render(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    for (const words of ["Finish in your browser", "Sign-in was cancelled"]) expect(text()).not.toContain(words);
    for (const name of ["Cancel sign-in", "Try again", "Sign in with Flux Router"]) expect(find(name), name).toBeUndefined();
  });

  it("Not now while waiting on a machine with nothing to think with keeps the card, as it does today", async () => {
    await open();
    await press("Sign in with Flux Router");
    await press("Not now");
    expect(calls("/api/setup/skip")).toHaveLength(0);
    expect(text()).toContain("Then I do need something else to think with");
    expect(find("Sign in with Flux Router")).toBeDefined();
  });

  it("never passes the step over when the sign-in had already finished", async () => {
    view = { ...view, agents: ENGINE, nothingToThinkWith: false };
    cancel.mockImplementation(async () => {});
    await open();
    await press("Sign in with Flux Router");
    await press("Not now");
    await act(async () => settle(DONE));
    expect(calls("/api/setup/skip")).toHaveLength(0);
    expect(text()).toContain("Signed in. Flux Router is connected.");
  });

  it("Paste a key instead while waiting ends the sign-in, and the pasted key takes the road it always took", async () => {
    const mutate = vi.fn(async () => ({ configured: true, revision: "rev-2", conflict: false, choices: [] }));
    (window as { muragebox?: { mutateFluxConnection?: unknown } }).muragebox!.mutateFluxConnection = mutate;
    await open();
    await press("Sign in with Flux Router");
    cancel.mockClear();
    await press("Paste a key instead");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Your Flux Router key");
    expect(text()).toContain("It never appears in our conversation.");
    for (const name of ["Sign in instead", "Use another AI tool", "Not now"]) expect(find(name), name).toBeDefined();
    expect(find("Connect Flux Router")!.disabled).toBe(true);
    const key = "sk-flux-" + "a1b2c3d4".repeat(4);
    await type(key);
    await press("Connect Flux Router");
    expect(mutate).toHaveBeenCalledExactlyOnceWith({ action: "connect", revision: "rev-1", key });
    expect(bodies("/api/setup/answer")).toEqual([{ step: "flux", answer: "key proved" }]);
    expect(host.innerHTML).not.toContain(key);
  });

  it("a refused pasted key stays on the paste screen, and Sign in instead goes back to the button", async () => {
    (window as { muragebox?: { mutateFluxConnection?: unknown } }).muragebox!.mutateFluxConnection = async () => ({ configured: true, revision: "rev-2", conflict: false, choices: [] });
    proof = { code: "unauthorized" };
    await open();
    await press("Paste a key instead");
    await type("sk-flux-" + "a1b2c3d4".repeat(4));
    await press("Connect Flux Router");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Flux Router did not accept that key.");
    expect(field()!.value).toBe("");
    await press("Sign in instead");
    expect(find("Sign in with Flux Router")).toBeDefined();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("Use another AI tool opens the engines page", async () => {
    await open();
    await press("Use another AI tool");
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "toggleAppSettings", open: true, section: "engines" });
  });
});

it("FIRSTCARD follows a sign-in refusal and recovery after setup stops polling", async () => {
  const codex = { id: "codex", name: "Codex", installed: true };
  const bots = [{ id: "chief", modelSelection: { instanceId: codex.id } }];
  function Report() {
    useRefreshSetupOnBotChange(bots);
    return createElement(FirstRunCard, {
      bot: bots[0] as never,
      message: { role: "bot", kind: "options", card: { title: "Setup", options: [], setup: { step: "detect", variant: "found", key: setupCardKey("detect", "found"), settled: true } } } as never,
    });
  }
  vi.useFakeTimers();
  try {
    root = createRoot(host);
    for (const authenticated of [true, false, true]) {
      mocks.instances = [{ instanceId: codex.id, snapshot: { authenticated } }];
      view = { ...view, chiefInstanceId: codex.id, agents: authenticated ? [codex, ...ENGINE] : ENGINE,
        signedOutAgents: authenticated ? [] : [codex], complete: true, next: null };
      if (!host.childElementCount) forgetSetupView();
      await act(async () => root.render(createElement(Report)));
      await act(async () => { await vi.advanceTimersByTimeAsync(BOT_CHANGE_REREAD_MS); });
      expect(text()).toContain("Claude Code");
      expect(text().includes("Codex")).toBe(authenticated);
      expect(text().includes("using this now")).toBe(authenticated);
    }
  } finally { vi.useRealTimers(); }
});

const pick = { instanceId: "pi", model: "srv_fixture01::small" };
const chief = { id: "chief", threadId: "t", modelSelection: pick };
const cached = {
  chiefInstanceId: pick.instanceId, chiefUsesFlux: false,
  chiefLocalModel: { id: pick.model, model: "small", host: "Workshop", place: "here" },
  agents: [{ id: "pi", name: "Pi", installed: true }], nothingToThinkWith: false, nothingCanAnswer: false,
  connectedJobApps: [], complete: true, next: null,
};

it("FIRSTJOBS an address edit with the same model id cannot leave a location in idle Jobs", async () => {
  const { initialState, reducer } = await vi.importActual<typeof import("@/state/store")>("@/state/store");
  const engine: InstanceInfo = { instanceId: "pi", displayName: "Pi", driverKind: "pi", snapshot: { state: "available", authenticated: true },
    models: { default: pick.model, options: [{ id: pick.model, label: "small · Workshop", localServer: "Workshop", localPlace: "here" }] } };
  const before = reducer(initialState, { type: "instances", instances: [engine] });
  const after = reducer(before, { type: "instancesChanged", moved: true });
  const show = () => act(async () => root.render(createElement(FirstRunCard, {
    bot: chief as never,
    message: { role: "bot", kind: "options", card: { title: "Setup", options: [], setup: { step: "chat", variant: "jobs", key: setupCardKey("chat", "jobs") } } } as never,
  })));
  view = { ...view, ...cached, fluxReady: true };
  forgetSetupView();
  root = createRoot(host);
  mocks.instances = before.instances;
  await show();
  expect(text()).toContain("small");
  const reads = calls("/api/setup").length;
  mocks.instances = after.instances;
  expect(after.instances[0].models.options[0].localPlace).toBeUndefined();
  await show();
  expect(calls("/api/setup")).toHaveLength(reads);
  expect(text()).not.toMatch(/\bhere\b|this computer|Workshop|local model/i);
  expect(text()).toContain("This chat uses Pi · small.");
});

it.each([false, true])("FIRSTJOBS research after an acknowledged send adds no location, saved key %s", async fluxReady => {
  view = { ...view, ...cached, fluxReady, steps: [{ id: "chat", note: "research", done: true }] };
  mocks.dispatch.mockImplementation(action => action.onSent());
  forgetSetupView();
  root = createRoot(host);
  vi.useFakeTimers();
  try {
    await act(async () => root.render(createElement(FirstRunCard, {
      bot: chief as never,
      message: { role: "bot", kind: "options", card: { title: "Setup", options: [], setup: { step: "flow", variant: "do-it", key: setupCardKey("flow", "do-it") } } } as never,
    })));
    const box = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Weather patterns");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Go on then");
    await act(async () => { await vi.advanceTimersByTimeAsync(2300); });
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", text: "Weather patterns" }));
    expect(find("Take something else off my plate")).toBeDefined();
    expect(text()).not.toMatch(/local model|this computer|\bhere\b|Flux Router/i);
  } finally { vi.useRealTimers(); }
});

it.each([
  ["detect", "found", "Found small running on this computer"],
  ["hello", "welcome", "Found small running on this computer"],
  ["flux", "key", "Not yet, start me on the local model"],
] as const)("DETECTMOVE %s drops a stale local claim when a server moves", async (step, variant, claim) => {
  const agent = { ...cached.agents[0], localModel: cached.chiefLocalModel };
  view = { ...view, ...cached, agents: [agent], fluxReady: false };
  forgetSetupView();
  root = createRoot(host);
  const show = async (localPlace?: "here" | "elsewhere") => {
    const engine: InstanceInfo = { instanceId: pick.instanceId, displayName: "Pi", driverKind: "pi", snapshot: { state: "available", authenticated: true },
      models: { default: pick.model, options: [{ id: pick.model, label: "small", localPlace }, { id: "ollama::other", label: "other", localPlace: "here" }] } };
    mocks.instances = [engine];
    await act(async () => root.render(createElement(FirstRunCard, {
      bot: chief as never,
      message: { role: "bot", kind: "options", card: { title: "Setup", options: [], setup: { step, variant, key: setupCardKey(step, variant) } } } as never,
    })));
  };
  await show("here");
  expect(text()).toContain(claim);
  const reads = calls("/api/setup").length;
  for (const place of [undefined, "elsewhere"] as const) {
    await show(place);
    expect(text()).not.toMatch(/running on this computer|runs on this computer|start me on the local model/i);
    expect(text()).toContain(step === "detect" ? "using this now" : step === "hello" ? "Welcome" : "Not now");
  }
  await show("here");
  expect(text()).toContain(claim);
  expect(calls("/api/setup")).toHaveLength(reads);
});

async function openReport(variant: "found" | "bare" | "signed-out" | "notify" | "hire") {
  const step = variant === "notify" ? "flux" : variant === "hire" ? "chat" : "detect";
  forgetSetupView();
  await readSetupView(true);
  root = createRoot(host);
  await act(async () => root.render(createElement(FirstRunCard, {
    bot: { id: "chief", threadId: "t", name: "Chief of Staff" } as never,
    message: { id: "m", role: "bot", kind: "options", at: 1, card: { title: "Setup", options: [], setup: { step, variant, key: setupCardKey(step, variant) } } } as never,
  })));
}

it.each(["found", "bare", "signed-out"] as const)("B1 %s report advances once without a Next button", async variant => {
  view.agents = variant === "found" ? ENGINE : [];
  await openReport(variant);
  expect(text().trim()).not.toBe("");
  expect(host.querySelector("button")).toBeNull();
  expect(bodies("/api/setup/answer")).toEqual([{ step: "detect", answer: "detection read" }]);
});

it("B2 first start keeps device defaults without a chooser or permission request", async () => {
  const { notifySurfaceDefaults } = await import("../../shared/notify-surfaces.mjs");
  const bridge = {
    get: async () => notifySurfaceDefaults("new", "darwin"), set: vi.fn(), ensurePermission: vi.fn(),
    capabilities: async () => ({ platform: "darwin", surfaces: {} }),
  };
  Object.assign(window.muragebox!, { notifySurfaces: bridge });
  await openReport("notify");
  expect(host.querySelector("button, input, [data-first-run=notify]")).toBeNull();
  expect(bodies("/api/setup/card")).toEqual([{ key: "flux:notify", action: "settle" }]);
  expect(bridge.set).not.toHaveBeenCalled();
  expect(bridge.ensurePermission).not.toHaveBeenCalled();
});

it.each([true, false])("A13 first start offers only a found folder (%s) and leaves import to Settings", async available => {
  localStorage.clear();
  mocks.api.mockImplementation(async (path: string) => path === "/api/setup" ? view : { available });
  await openReport("hire");
  const label = "Claude Code found. Open import settings";
  expect(Boolean(find(label))).toBe(available);
  if (available) {
    await press(label);
    expect(mocks.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "connections", anchor: "claude-code-import-heading" });
  }
  expect(bodies("/api/claude-code-import")).toEqual([{ checkFolder: true }]);
  expect(calls("/api/config")).toHaveLength(0);
});
