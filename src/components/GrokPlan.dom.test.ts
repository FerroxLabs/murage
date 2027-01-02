// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GROKPLANWAY-1029 in the window: a Grok plan signs in through Grok's own program, and whoever has the earlier sign-in sees one calm card.
// The real Inbox, Settings section and sign-in window; only the transport and the desktop bridge are stand-ins.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GrokPlanMoveReading } from "../../shared/setup";

const env = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined, sent: [] as unknown[], who: null as unknown, version: "1.2.0", move: null as unknown, signedIn: false, state: "available", asked: [] as string[], refuse: "" as string, installs: 0, installFails: false, dispatch: vi.fn(), refreshSetup: vi.fn(), refreshInstances: vi.fn(async () => {}), oldStart: vi.fn() }));
vi.mock("./FirstRunChrome", () => ({ useSetupView: () => ({ view: { steps: [], signedOutAgents: [], agents: [], conversationLive: false, next: null, ...(env.move ? { grokMove: env.move } : {}) }, refresh: env.refreshSetup }) }));
vi.mock("./today/use-engine-health", () => ({ useEngineReading: () => ({ health: null, flux: "ready" }), useEngineHealthAnswer: () => null }));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<object>()), useDesktopSurface: () => true }));
vi.mock("@/state/store", async original => {
  const real = await original<typeof import("@/state/store")>();
  const api = async (path: string, init?: RequestInit) => {
    env.asked.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/api/grok-plan/move" && init?.method === "POST") await env.wait;
    if (path === "/api/grok-plan/move" && init?.method === "POST" && JSON.parse(String(init.body)).later) {
      if (env.refuse) throw new Error("no");
      env.sent.push(JSON.parse(String(init.body))); env.move = { ...(env.move as object), later: true };
      return {};
    }
    if (path === "/api/grok-plan/move" && init?.method === "POST") {
      if (env.refuse || !env.signedIn) throw Object.assign(new Error("no"), { body: { code: env.refuse || "signed_out" } });
      env.sent.push(JSON.parse(String(init.body)));
      env.move = { ...(env.move as object), pressed: true };
    }
    if (path === "/api/grok-plan/move") { if (env.move && env.signedIn) env.move = { ...(env.move as object), account: env.who }; return { grokMove: env.move }; }
    if (path === "/api/engine-management/grok") {
      const action = init?.method === "POST" ? JSON.parse(String(init.body)).action : "read";
      if (action === "install") {
        env.installs++;
        if (env.installFails) throw new Error("Grok could not be installed. Check your connection and try again.");
        env.state = "available";
        return { supported: true, updateAvailable: false, installedVersion: "1.2.0", message: "" };
      }
      return { supported: true, updateAvailable: false, installedVersion: null, message: "Murage downloads Grok from xAI and checks it before it runs." };
    }
    if (path.startsWith("/api/inbox?")) return { items: [], total: 0, unread: 0, decisions: 0, connections: 0, questions: 0, page: 0, pageSize: 25 };
    return {};
  };
  const store = () => ({ dispatch: env.dispatch, refreshInstances: env.refreshInstances, state: { ...real.initialState, config: { flux: { configured: true } }, bots: [], instances: [{
    instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", enabled: true, models: { default: "grok-4.6", options: [] },
    snapshot: env.state === "available" ? { state: "available", version: env.version, authenticated: env.signedIn, billing: "subscription" } : { state: "unavailable", reason: "Not installed" },
    install: { native: true, platform: "linux", command: { linux: "fixture install" }, signInCommand: "fixture login" } }] } });
  return { ...real, api, useStore: store, useStoreIfAny: store };
});
const { Inbox } = await import("./Inbox");
const { default: SubscriptionSignIn } = await import("./SubscriptionSignIn");

let root: Root;
const settle = async (until: () => boolean = () => false) => { for (let i = 0; i < 60 && !until(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); };
const render = async (view: ReactElement) => { await act(async () => root.render(view)); };
const inbox = () => render(createElement(Inbox, { door: true, initialView: "decisions", refreshKey: 0, onOpen: () => {} } as never));
const card = () => document.querySelector<HTMLElement>("[data-grok-plan]");
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(each => each.textContent === label);
const click = async (label: string) => { expect(button(label), label).toBeTruthy(); await act(async () => { button(label)!.click(); }); };
const moves = () => env.asked.filter(each => each === "POST /api/grok-plan/move").length;
const ME = { id: "me", name: "me@example.invalid", same: true }, WORK = { id: "work", name: "work@example.invalid", same: false };
const move = (more: Partial<GrokPlanMoveReading> = {}): GrokPlanMoveReading => ({ instanceId: "grok", pressed: false, earlier: ME.name, ...(env.signedIn ? { account: env.who as typeof ME } : {}), users: [{ id: "a", name: "Ada" }, { id: "b", name: "Bo" }], ...more });
/** Grok's own sign-in window: the browser part ends at once, signed in or not. */
const signInWindow = (result: "signed-in" | "stopped") => {
  let closed: (event: unknown) => void = () => {};
  return { preview: async () => ({ ok: true, kind: "headless", label: "Grok", driverKind: "grokAgent", accountRoot: "" }), onClosed: (listen: typeof closed) => { closed = listen; return () => {}; }, onData: () => () => {},
    start: async () => { env.signedIn = result === "signed-in"; closed({ id: "s", result, freshLogin: true }); return { ok: true, id: "s" }; }, cancel: async () => true, stop: async () => true };
};
const desktop = (bridge: object = {}) => Object.assign(window, { muragebox: { platform: "linux", localEngineLogin: bridge,
  modelSignIn: { start: env.oldStart, startDevice: env.oldStart, signOut: vi.fn(), cancel: vi.fn(), status: async () => ({ providers: [{ provider: "supergrok", enabled: true, state: env.move ? "connected" : "signed-out", acceptsCode: false }] }) } } });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); };
  Object.assign(env, { wait: undefined, sent: [], who: ME, version: "1.2.0", move: null, signedIn: false, state: "available", asked: [], refuse: "", installs: 0, installFails: false });
  vi.clearAllMocks(); localStorage.clear(); desktop();
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

it("the Inbox shows one calm card with the bots' names, counted once, and nothing without an earlier sign-in", async () => {
  await inbox(); await settle(() => false);
  expect(card()).toBeNull();
  env.move = move();
  await inbox(); await settle(() => Boolean(card()));
  expect(document.querySelectorAll("[data-grok-plan]")).toHaveLength(1);
  expect(card()!.textContent).toContain("Still on your earlier Grok sign-in: Ada and Bo.");
  expect(document.body.textContent).not.toContain("Nothing is waiting on you");
  expect(card()!.textContent).not.toMatch(/terminal/i);
  expect([...document.querySelectorAll("[role=tab], button")].map(each => each.textContent).join(" ")).toMatch(/Needs you\D*1/);
});

it("one press signs in with Grok's own program and then asks for the move", async () => {
  env.move = move(); desktop(signInWindow("signed-in"));
  await inbox(); await settle(() => Boolean(button("Continue with Grok")));
  await click("Continue with Grok");
  await settle(() => Boolean(button("Done")));
  expect(moves()).toBe(0);
  expect(card()!.textContent).toContain("Grok account: me@example.invalid");
  await click("Done"); await settle(() => moves() > 0);
  expect(env.sent).toEqual([{ instanceId: "grok", account: "me" }]);
  expect(env.refreshSetup).toHaveBeenCalled();
});

it.each([false, true])("Not now takes the card and its count out of Needs you, and Settings keeps the card (signed in with Grok's own program: %s)", async signedIn => {
  env.signedIn = signedIn; env.move = move({ later: false });
  await inbox(); await settle(() => Boolean(button("Not now")));
  env.refuse = "busy"; await click("Not now"); await settle(() => Boolean(document.querySelector("[role=alert]")));
  expect(card(), "not saved: the card stays").not.toBeNull();
  env.refuse = ""; await click("Not now"); await settle(() => env.sent.length > 0);
  await inbox(); await settle(() => !card());
  expect(env.sent).toEqual([{ later: true }]);
  expect(card()).toBeNull();
  expect(document.querySelector("[data-grok-later]")!.textContent).toBe("Nothing changed. Your bots keep working. Find this again in Settings under AI subscriptions.");
  expect([...document.querySelectorAll("[role=tab], button")].map(each => each.textContent).join(" ")).not.toMatch(/Needs you\D*1/);
  await render(createElement(SubscriptionSignIn, { connections: [], onChanged: () => {} }));
  await settle(() => Boolean(card()));
  expect(button(signedIn ? "Move my bots" : "Continue with Grok")).toBeTruthy();
  expect(button("Not now"), "only in Needs you").toBeUndefined();
});

it("with an earlier sign-in that stopped working there is nothing to put off", async () => {
  env.move = move();
  await inbox(); await settle(() => Boolean(card()));
  expect(button("Not now")).toBeUndefined();
});

it.each(["Move my bots", "Not now"])("the card locks both choices while %s is pending and unlocks after the answer", async label => {
  env.signedIn = true; env.move = move({ later: false }); env.refuse = "busy";
  await inbox(); await settle(() => Boolean(button("Move my bots") && button("Not now")));
  const { promise, resolve } = Promise.withResolvers<void>();
  env.wait = promise;
  await click(label);
  try {
    expect(button("Move my bots")!.disabled).toBe(true);
    expect(button("Not now")!.disabled).toBe(true);
  } finally { await act(async () => resolve()); }
  expect(button("Move my bots")!.disabled).toBe(false);
  expect(button("Not now")!.disabled).toBe(false);
});

it("signed in to another account: nothing moves, the card names that account, and the press is for it", async () => {
  env.move = move(); env.who = WORK; desktop(signInWindow("signed-in"));
  await inbox(); await settle(() => Boolean(button("Continue with Grok")));
  await click("Continue with Grok"); await settle(() => Boolean(button("Done")));
  await click("Done"); await settle(() => env.refreshSetup.mock.calls.length > 0);
  expect(moves()).toBe(0);
  await inbox(); await settle(() => Boolean(button("Move my bots")));
  expect(card()!.querySelector("[data-grok-plan-account]")!.textContent).toBe("Your bots will use work@example.invalid instead of me@example.invalid.");
  await click("Move my bots"); await settle(() => moves() > 0);
  expect(env.sent).toEqual([{ instanceId: "grok", account: "work" }]);
});

it("an earlier sign-in that doesn't say its account: the card says so, names the account signed in to, and one press is enough", async () => {
  const unknown = "Murage can't tell which Grok account your earlier sign-in used. Your bots move only after you see the account here and press Move my bots.";
  env.move = move({ earlier: undefined }); env.who = { ...ME, same: false }; desktop(signInWindow("signed-in"));
  await inbox(); await settle(() => Boolean(button("Continue with Grok")));
  expect(card()!.querySelector("[data-grok-plan-unknown]")!.textContent).toBe(unknown);
  expect(card()!.querySelector("[data-grok-plan-account]")).toBeNull();
  await click("Continue with Grok"); await settle(() => Boolean(button("Done")));
  await click("Done"); await settle(() => env.refreshSetup.mock.calls.length > 0);
  expect(moves()).toBe(0);
  await inbox(); await settle(() => Boolean(button("Move my bots")));
  expect(card()!.querySelector("[data-grok-plan-account]")!.textContent).toBe("Grok account: me@example.invalid");
  expect(card()!.querySelector("[data-grok-plan-unknown]")!.textContent).toBe(unknown);
  await click("Move my bots"); await settle(() => moves() > 0);
  expect(env.sent).toEqual([{ instanceId: "grok", account: "me" }]);
  await inbox(); await settle(() => !button("Move my bots"));
  expect(button("Move my bots")).toBeUndefined();
});

it("memory learning on the earlier sign-in is named like a bot, and keeps it from being removed unasked", async () => {
  env.signedIn = true; env.move = move({ users: [{ id: "learning", name: "", learning: true }] });
  await render(createElement(SubscriptionSignIn, { connections: [], onChanged: () => {} }));
  await settle(() => Boolean(button("Move my bots")));
  expect(card()!.textContent).toContain("Ready to move: memory learning.");
  expect(button("Remove the earlier sign-in")).toBeUndefined();
});

it("a Grok too old to run bots is updated first: no move, and no removal of a sign-in that is used", async () => {
  env.signedIn = true; env.version = "1.0.55"; env.move = move({ update: true });
  await inbox(); await settle(() => Boolean(card()));
  expect(card()!.textContent).toContain("Your bots need a newer Grok before they can move: Ada and Bo.");
  expect(button("Move my bots")).toBeUndefined();
  expect(button("Continue with Grok")).toBeUndefined();
  await settle(() => env.asked.includes("GET /api/engine-management/grok"));
  expect(env.asked).toContain("GET /api/engine-management/grok");
  env.version = "1.2.0"; await inbox(); await settle(() => env.refreshSetup.mock.calls.length > 0);
  expect(env.refreshSetup, "read again after the update").toHaveBeenCalled();
});

it("with no bot's model there, nothing is called ready: each bot gets its own choice, a chat's own model in that chat", async () => {
  env.signedIn = true; env.move = move({ users: [{ id: "a", name: "Ada", otherModel: true }, { id: "b", name: "Bo", otherModel: true, threadId: "t2" }] });
  await inbox(); await settle(() => Boolean(button("Choose a model for Bo")));
  expect(card()!.textContent).not.toContain("Ready to move");
  expect(button("Move my bots")).toBeUndefined();
  await click("Choose a model for Bo");
  expect(env.dispatch).toHaveBeenCalledWith({ type: "select", id: "b", threadId: "t2" });
});

it("who is signed in there already has one press and no second sign-in; a failure is said", async () => {
  env.signedIn = true; env.move = move();
  await inbox(); await settle(() => Boolean(button("Move my bots")));
  expect(card()!.textContent).toContain("Move your bots to Grok's own programThis is xAI's own app for Grok plans, the same way Murage already works with Claude and ChatGPT.Ready to move: Ada and Bo.");
  expect(card()!.textContent).not.toContain("Sign in once");
  env.refuse = "busy";
  await click("Move my bots"); await settle(() => Boolean(card()!.querySelector("[role=alert]")));
  expect(card()!.querySelector("[role=alert]")!.textContent).toBe("Your bots didn't move. Try again.");
  env.refuse = "";
  await click("Move my bots"); await settle(() => !card()!.querySelector("[role=alert]"));
  expect(moves()).toBe(2);
  expect(document.querySelector("[data-engine-signin-dialog]")).toBeNull();
});

const signOuts = () => (window as any).muragebox.modelSignIn.signOut;
it("Settings keeps the earlier sign-in when new bots use it and opens their account setting", async () => {
  env.move = { ...move({ users: [] }), defaultUsesEarlier: true };
  await render(createElement(SubscriptionSignIn, { connections: [], onChanged: () => {} }));
  await settle(() => Boolean(card()));
  expect(button("Remove the earlier sign-in")).toBeUndefined();
  await click("A new bot is paid by");
  expect(env.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "whoPays", anchor: "new-bot-payer-heading" });
  expect(signOuts()).not.toHaveBeenCalled();
});

it("the card names the bots that can move while their new-bot default stays available", async () => {
  env.signedIn = true; env.move = { ...move({ later: false }), defaultUsesEarlier: true };
  await inbox(); await settle(() => Boolean(button("Move my bots")));
  expect(card()!.textContent).toContain("Ada and Bo");
  expect(card()!.textContent).not.toContain("Then Murage removes the earlier sign-in");
  await click("A new bot is paid by");
  expect(env.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "whoPays", anchor: "new-bot-payer-heading" });
});

it("Settings, no bot on the earlier sign-in: one button removes it, signed in there or not, and no Sign out beside it", async () => {
  env.signedIn = true; env.move = move({ users: [] });
  await render(createElement(SubscriptionSignIn, { connections: [], onChanged: () => {} }));
  await settle(() => Boolean(button("Remove the earlier sign-in")));
  const row = () => document.querySelector("[data-signin-provider=supergrok]")!;
  expect(row().textContent).toBe("Your earlier Grok sign-in is still on this computer.Remove the earlier sign-in");
  env.refuse = "busy";
  await click("Remove the earlier sign-in"); await settle(() => Boolean(card()!.querySelector("[role=alert]")));
  expect(card()!.querySelector("[role=alert]")!.textContent).toBe("Could not sign out. Try again.");
  env.refuse = "";
  await click("Remove the earlier sign-in"); await settle(() => moves() > 1);
  expect(moves()).toBe(2);
  expect(signOuts()).not.toHaveBeenCalled();
});

it("Settings, no bot on the earlier sign-in and not signed in there: it can still be removed, as Sign out did", async () => {
  env.move = move({ users: [] }); env.state = "unavailable";
  await render(createElement(SubscriptionSignIn, { connections: [], onChanged: () => {} }));
  await settle(() => Boolean(button("Remove the earlier sign-in")));
  expect(document.querySelector("[data-signin-provider=supergrok]")!.querySelectorAll("button")).toHaveLength(1);
  signOuts().mockResolvedValue({ ok: false });
  await click("Remove the earlier sign-in"); await settle(() => document.body.textContent!.includes("Could not sign out. Try again."));
  expect(signOuts()).toHaveBeenCalledWith("supergrok");
  expect(moves()).toBe(0);
  env.state = "available";
  signOuts().mockImplementation(async () => { env.move = null; return { ok: true }; });
  await click("Remove the earlier sign-in"); await settle(() => Boolean(button("Continue with Grok")));
  expect(document.querySelector("[data-signin-provider=supergrok]")!.textContent, "gone once it is removed").not.toContain("earlier");
});

it("the move names only the bots that can go; a bot without its model there is said on its own line", async () => {
  env.signedIn = true; env.move = move({ users: [{ id: "a", name: "Ada" }, { id: "b", name: "Bo", otherModel: true }] });
  await inbox(); await settle(() => Boolean(button("Move my bots")));
  expect(card()!.textContent).toContain("Ready to move: Ada. ");
  expect(card()!.textContent).toContain("doesn't have the model chosen for: Bo.");
});

it("bots that only finish their work ask for nothing; a bot without its model there gets its own choice", async () => {
  env.signedIn = true; env.move = move({ pressed: true });
  await inbox(); await settle();
  expect(card()).toBeNull();
  env.move = move({ pressed: true, users: [{ id: "a", name: "Ada", otherModel: true }] });
  await inbox(); await settle(() => Boolean(card()));
  await click("Choose a model for Ada");
  expect(env.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true, botId: "a", intent: { section: "model" } });
});

it("without the program one press installs it and goes straight on to the sign-in; the command stays folded", async () => {
  env.move = move(); env.state = "unavailable"; env.installFails = true;
  Object.assign((window as any).muragebox, { openEngineSetupTerminal: async () => true, localEngineLogin: signInWindow("signed-in") });
  await inbox(); await settle(() => Boolean(button("Install Grok")));
  expect(card()!.textContent).not.toMatch(/terminal|command-line/i);
  const other = [...card()!.querySelectorAll("details")].find(each => each.querySelector("summary")!.textContent === "Other ways to install")!;
  expect(other.open).toBe(false);
  expect(other.textContent).toContain("fixture install");
  other.remove();
  expect(card()!.textContent, "the command stands nowhere else").not.toContain("fixture install");

  await click("Install Grok"); await settle(() => Boolean(button("Try again")));
  expect(card()!.querySelector("[role=alert]")!.textContent).toContain("Grok could not be installed");
  env.installFails = false;
  await click("Try again"); await settle(() => Boolean(document.querySelector("[data-engine-signin-dialog]")));
  expect(env.installs).toBe(2);
  expect(document.querySelector("[data-engine-signin-dialog]")).not.toBeNull();
  await settle(() => Boolean(button("Done"))); await click("Done"); await settle(() => moves() > 0);
  expect(moves(), "and then the bots move, with no further press").toBe(1);
});

it("Settings leads a new Grok plan to Grok's own program and never starts a sign-in of its own", async () => {
  desktop(signInWindow("signed-in"));
  await render(createElement(SubscriptionSignIn, { connections: [], onChanged: () => {} }));
  await settle(() => Boolean(button("Continue with Grok")));
  await click("Continue with Grok"); await settle(() => Boolean(document.querySelector("[data-engine-signin-dialog]")));
  expect(document.querySelector("[data-engine-signin-dialog]")).not.toBeNull();
  await settle(() => Boolean(button("Done"))); await click("Done"); await settle(() => env.refreshInstances.mock.calls.length > 1);
  expect(moves(), "nothing to move").toBe(0);
  expect(env.oldStart).not.toHaveBeenCalled();
});

it("Settings shows the same card for the earlier sign-in, and only its own press", async () => {
  env.move = move();
  await render(createElement(SubscriptionSignIn, { connections: [], onChanged: () => {} }));
  await settle(() => Boolean(card()));
  expect(button("Sign out")).toBeUndefined();
  expect(document.querySelector("[data-signin-provider=supergrok]")!.textContent).not.toContain("Signed in");
  expect(card()!.textContent).toContain("Sign in once with Grok's own program");
});

it("sign in again from a bot opens Grok's own sign-in at once, and a closed window moves nothing and says nothing", async () => {
  const bridge = signInWindow("stopped"), opened = vi.spyOn(bridge, "start");
  env.move = move(); desktop(bridge);
  const again = (press: number) => render(createElement(SubscriptionSignIn, { only: "supergrok", startNow: { plan: "supergrok", press }, connections: [], onChanged: () => {} } as never));
  await again(1); await settle(() => opened.mock.calls.length > 0 && !document.querySelector("[data-engine-signin-dialog]"));
  await again(1); await settle();
  expect(opened, "one press, one window").toHaveBeenCalledTimes(1);
  expect(moves()).toBe(0);
  expect(document.querySelector("[role=alert]")).toBeNull();
  await again(2); await settle(() => opened.mock.calls.length > 1);
  expect(opened, "a new press opens it again").toHaveBeenCalledTimes(2);
  expect(env.oldStart).not.toHaveBeenCalled();
});

it("away from the owner's computer the card says where to do it and has no press that would be refused", async () => {
  desktop(signInWindow("signed-in"));
  env.signedIn = true; env.move = move();
  Object.assign(window, { muragebox: undefined });
  await inbox(); await settle(() => Boolean(card()));
  expect(card()!.querySelector("button")).toBeNull();
  expect(card()!.querySelector("[role=status]")).not.toBeNull();
});
