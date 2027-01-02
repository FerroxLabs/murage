// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
import { EventEmitter } from "node:events";
import { act, createElement as h, StrictMode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createLocalEngineLogin, LOCAL_ENGINE_LOGIN_CHANNELS as channels, registerLocalEngineLoginIpc } from "../../electron/engine-login-local.mjs";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import type { LocalEngineLoginBridge } from "../lib/local-engine-login";
import { EngineChatLink, EngineChatLinkHost } from "./EngineChatLink";
import { EngineSignInButton } from "./EngineSignInButton";
import { EngineSignInDialog } from "./EngineSignInDialog";

const refreshInstances = vi.hoisted(() => vi.fn(async () => []));
vi.mock("@/state/store", async original => ({ ...await original<object>(), useStoreIfAny: () => ({ refreshInstances, state: { instances: [] } }),
  useStore: () => ({ refreshInstances, state: { instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude Code", snapshot: { state: "available", authenticated: false } }] } }) }));
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { vi.useFakeTimers(); refreshInstances.mockClear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); Reflect.deleteProperty(window, "muragebox"); });

const dialog = () => document.querySelector("dialog[open]");
const words = () => dialog()?.textContent;
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = async (label: string) => {
  const button = [...document.querySelectorAll("button")].find(b => b.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
};

function desktop({ kind = "headless", driverKind = "claudeAgent", instanceId = "claude", key = false, fail = false, unreachable = false, limited = false, refusal = "", accountCommand = "", waiting = 0 } = {}) {
  const events = new EventEmitter();
  const sender = Object.assign(new EventEmitter(), { send: (channel: string, value: unknown) => events.emit(channel, value) });
  const children: EventEmitter[] = [];
  let signed = false, alive = true, blocked = false;
  const stop = vi.fn(async () => { alive = false; });
  const launch = vi.fn(async () => {
    if (blocked) return { ok: false, code: "no-terminal" };
    alive = true;
    return { ok: true, supervisor: { alive: () => alive, stop } };
  });
  const api = vi.fn(async (path: string) => {
    if (unreachable) throw Error("unavailable");
    if (refusal && path.endsWith("setup-check")) return { status: 200, body: { result: "refused", line: refusal } };
    if (limited && path.endsWith("setup-check")) return { status: 200, body: { result: "limit", line: "Plan limit reached." } };
    if (path.endsWith("setup-check")) return { status: 200, body: { result: signed ? "ready" : "signin" } };
    if (path.endsWith("recipe")) return { status: 200, body: { kind, driverKind, argv: ["fixture"], env: {}, label: "Claude", accountRoot: "/accounts/fixture", ...(accountCommand && { accountCommand }) } };
    return { status: 200, body: { authenticated: signed || key, apiKeyConfigured: key, ...(waiting && { waiting }) } };
  });
  const killTree = vi.fn((child: EventEmitter) => { queueMicrotask(() => child.emit("close", null)); });
  const runner = createLocalEngineLogin({ platform: "darwin", api, launchTerminal: launch, killTree, spawn() {
    if (fail) throw Error("private program output");
    const child = new EventEmitter();
    children.push(child);
    return child;
  } });
  const handlers = new Map<string, (event: unknown, request: unknown) => Promise<any>>();
  registerLocalEngineLoginIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, async (event, request) => fn(event, request)) }, runner });
  const invoke = (channel: string) => (request: unknown) => handlers.get(channel)!({ sender }, request);
  const hear = (channel: string) => (fn: (value: any) => void) => { events.on(channel, fn); return () => { events.off(channel, fn); }; };
  const bridge: LocalEngineLoginBridge = { preview: invoke(channels.preview), start: invoke(channels.start), stop: invoke(channels.stop),
    openTerminal: invoke(channels.openTerminal), onData: hear(channels.data), onClosed: hear(channels.closed) };
  const done = vi.fn();
  const props = { bridge, instanceId, name: "Claude" };
  return { children, launch, stop, killTree, done, runner, bridge,
    grant: () => { signed = true; }, block: () => { blocked = true; }, end: () => { alive = false; },
    async button(command?: string) {
      mount(h(StrictMode, null, h(EngineSignInButton, { ...props, command, onDone: done })));
      await click("Sign in to Claude");
      await act(async () => { await import("./EngineSignInDialog"); });
      await settle();
    },
    async preview(onSignedIn?: () => Promise<{ resumed: boolean } | undefined>) {
      mount(h(EngineSignInDialog, { ...props, onSignedIn, onClose: done }));
      await settle();
    },
    async begin() {
      await this.preview();
      const first = dialog()!.querySelector("button")!;
      await act(async () => first.click());
    },
    close: (code: number) => act(async () => { children.at(-1)!.emit("close", code); }),
  };
}

it.each([1, 2])("Cancel keeps a failed stop visible after %i presses", async presses => {
  const app = desktop();
  await app.begin();
  const answer = Promise.withResolvers<Awaited<ReturnType<LocalEngineLoginBridge["stop"]>>>();
  app.bridge.stop = () => answer.promise;
  for (let i = 0; i < presses; i++) await click("Cancel");
  await act(async () => answer.resolve({ ok: false, code: "stop-failed", message: "" }));
  expect(words() ?? "").toContain("Murage couldn't confirm your Claude sign-in");
});

it.each([
  [1, "You're signed in. 1 question is waiting in your chat. Open it and press Send again."],
  [3, "3 questions are waiting in your chats. Open each one and press Send again."],
])("a sign-in that leaves %i waiting says so and stays open until Done", async (waiting, line) => {
  const app = desktop({ waiting });
  await app.begin();
  app.grant();
  await app.close(0);
  await settle();
  expect(dialog()?.querySelector('[role="status"]')?.textContent).toBe(line);
  expect(words()).not.toContain("closes by itself");
  await tick(10000);
  expect(words()).toContain(line);
  expect(refreshInstances).not.toHaveBeenCalled();
  await click("Done");
  expect(dialog()).toBeNull();
  expect(refreshInstances).toHaveBeenCalledTimes(1);
});

it("one desktop press starts once, reveals the folder and focuses reopen", async () => {
  const app = desktop();
  await app.button();
  expect(app.children).toHaveLength(1);
  expect(dialog()?.querySelector("summary")?.textContent).toBe("Where is the sign-in saved?");
  expect(dialog()?.querySelector("details")?.textContent).toContain("/accounts/fixture");
  expect(document.activeElement?.textContent).toBe("Open the page again");
  await click("Cancel");
  expect(app.killTree).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
});
it("a second account keeps its folder and waits for a separate press", async () => {
  const app = desktop({ instanceId: "second" });
  await app.button();
  expect(dialog()?.querySelector("h2")?.textContent).toBe("Sign in to Claude");
  expect(words()).toContain("Bots using this Claude account share this sign-in.");
  expect(app.children).toHaveLength(0);
  expect(dialog()?.querySelector("details")?.textContent).toContain("/accounts/fixture");
  await act(async () => dialog()!.querySelector("button")!.click());
  expect(app.children).toHaveLength(1);
});
it("no page at 45 seconds offers another way and restarts the page in place", async () => {
  const app = desktop();
  await app.begin();
  await tick(44999);
  expect(words()).not.toContain("Still waiting");
  await tick(1);
  expect(words()).toContain("Can't see Claude's page?");
  expect(dialog()?.querySelector('[role="status"]')?.textContent).toBe("Still waiting for Claude");
  await click("Open the page again");
  expect(app.killTree).toHaveBeenCalledOnce();
  expect(app.children).toHaveLength(2);
  expect(words()).toContain("Finish on Claude's page");
  await tick(45000);
  await click("Still nothing? Sign in another way");
  expect(words()).toContain("Finish in the sign-in window");
  expect(app.killTree).toHaveBeenCalledTimes(2);
  await click("Open the window again");
  expect(app.stop).toHaveBeenCalledOnce();
  expect(app.launch).toHaveBeenCalledTimes(2);
  await click("Cancel");
  expect(app.stop).toHaveBeenCalledTimes(2);
});
it("closed page stays in checking until the last negative, then offers both routes", async () => {
  const app = desktop();
  await app.begin();
  await app.close(0);
  await tick(29999);
  expect(words()).toContain("Checking that Claude is signed in");
  await tick(1);
  expect(words()).toContain("Murage couldn't confirm your Claude sign-in");
  expect(words()).toContain("Even if Claude confirmed your sign-in, Murage couldn't verify it here. Try again to open a new page.");
  expect(words()).not.toContain("Claude isn't signed in yet");
  app.block();
  await click("Open the sign-in window");
  expect(words()).toContain("The sign-in window didn't open");
  await click("Use the browser instead");
  expect(app.children).toHaveLength(2);
});
it("a late grant is checked after five seconds and refreshes before automatic dismissal", async () => {
  const app = desktop();
  await app.begin();
  await app.close(0);
  app.grant();
  await tick(4999);
  expect(words()).toContain("Checking that Claude is signed in");
  await tick(1);
  expect(words()).toContain("If a message is still waiting for Claude, open the chat and press Send.");
  expect(words()).not.toContain("waiting message");
  expect(refreshInstances).toHaveBeenCalledOnce();
  expect(document.activeElement?.textContent).toBe("Done");
  await tick(2999);
  expect(app.done).not.toHaveBeenCalled();
  await tick(1);
  expect(app.done).toHaveBeenCalledOnce();
});
it("program failure offers retry without output", async () => {
  const app = desktop({ fail: true });
  await app.begin();
  expect(words()).toContain("Claude's sign-in didn't start");
  expect(words()).not.toContain("private program output");
  await click("Try again");
  expect(words()).toContain("Nothing has changed.");
});
it("a timed out attempt stops at twenty-five minutes and can start over", async () => {
  const app = desktop();
  await app.begin();
  await tick(899999);
  expect(app.killTree).not.toHaveBeenCalled();
  await tick(600000);
  expect(app.killTree).not.toHaveBeenCalled();
  await tick(1);
  expect(words()).toContain("Stopped after 25 minutes");
  expect(words()).toContain("Murage stopped waiting after 25 minutes. Check your sign-in before trying again.");
  expect(app.killTree).toHaveBeenCalledOnce();
  await click("Start again");
  expect(app.children).toHaveLength(2);
});
it("window-only sign-in never offers the browser, even after launch failure", async () => {
  const app = desktop({ kind: "terminal", driverKind: "copilotAgent" });
  await app.preview();
  app.block();
  await act(async () => dialog()!.querySelector("button")!.click());
  expect(words()).toContain("The sign-in window didn't open");
  expect(words()).not.toMatch(/browser|terminal/i);
  await click("Try again");
  expect(app.launch).toHaveBeenCalledTimes(2);
});
it("window-only exit starts checking and reopens from a negative result", async () => {
  const app = desktop({ kind: "terminal", driverKind: "copilotAgent" });
  await app.begin();
  app.end();
  await tick(2000);
  expect(words()).toContain("Checking that Claude is signed in");
  await tick(30000);
  expect(words()).not.toMatch(/browser|terminal|page/i);
  await click("Open the sign-in window");
  expect(app.launch).toHaveBeenCalledTimes(2);
});
it("an API key is kept without starting either program", async () => {
  const app = desktop({ driverKind: "codex", instanceId: "codex", key: true });
  await app.begin();
  expect(words()).toContain("Codex already has an API key");
  expect(words()).toContain("Codex reports an API key on this computer. Using it may incur charges outside your ChatGPT plan.");
  expect(words()).not.toMatch(/switch|terminal|or use|already works/i);
  expect(app.children).toHaveLength(0);
  expect(app.launch).not.toHaveBeenCalled();
  await click("Keep the API key");
  expect(app.done).toHaveBeenCalledOnce();
});
it("a different session remains busy and cannot be cancelled by this window", async () => {
  const app = desktop();
  const owner = await app.bridge.start({ instanceId: "other" });
  await app.begin();
  expect(words()).toContain("Another sign-in is still open");
  expect(dialog()?.querySelectorAll("button")).toHaveLength(1);
  await click("Close");
  expect(app.killTree).not.toHaveBeenCalled();
  if (owner.ok) await app.bridge.stop(owner);
});
it("server still starting stays retryable", async () => {
  await desktop({ unreachable: true }).preview();
  expect(words()).toContain("Murage couldn't reach the sign-in service");
  await click("Try again");
  expect(words()).toContain("Try again in a moment.");
});
it.each([undefined, "fixture login"])("a button without a sign-in program explains the next step, command %s", async command => {
  const app = desktop({ kind: "none" });
  await app.button(command);
  expect(words()).toContain("Claude's sign-in didn't start");
  expect(words()).not.toMatch(/terminal/i);
  expect(dialog()?.querySelector("code")?.textContent).toBe(command);
  if (command) expect(dialog()?.querySelector('[aria-label="Copy the Claude sign-in command"]')).toBeTruthy();
  expect(app.children).toHaveLength(0);
  await click("Close");
  expect(dialog()).toBeNull();
});

it("the fallback shows the command for the chat account", async () => {
  const accountCommand = "CLAUDE_CONFIG_DIR=/accounts/fixture claude auth login";
  const app = desktop({ kind: "none", accountCommand });
  await app.button("claude auth login");
  expect(dialog()?.querySelector("code")?.textContent).toBe(accountCommand);
  expect(app.children).toHaveLength(0);
});

it("a slow preview shows the window immediately and can be cancelled", async () => {
  const app = desktop();
  const preview = app.bridge.preview;
  const gate = Promise.withResolvers<void>();
  app.bridge.preview = async request => { await gate.promise; return preview(request); };
  await app.button();
  expect(words()).toContain("Getting your Claude sign-in ready");
  await click("Cancel");
  await act(async () => gate.resolve());
  expect(app.children).toHaveLength(0);
  expect(dialog()).toBeNull();
});

it.each([["codex", "ChatGPT"], ["grokAgent", "Grok"]])("a named second %s account waits for its own press", async (driverKind, name) => {
  const app = desktop({ driverKind, instanceId: "second" });
  await app.button();
  expect(app.children).toHaveLength(0);
  expect(dialog()?.querySelector("details")?.textContent).toContain("/accounts/fixture");
  expect(dialog()?.querySelector("h2")?.textContent).toBe("Sign in to " + name);
  await click("Sign in to " + name);
  expect(app.children).toHaveLength(1);
});

it.each(["Go on", "Sign in to Claude", "Sign in to Grok"])("chat link labelled %s starts only its named engine on explicit sign-in", async label => {
  const app = desktop();
  Object.assign(window, { muragebox: { localEngineLogin: app.bridge } });
  mount(h("div", null, h(EngineChatLinkHost), h(EngineChatLink, { href: "murage://engine/sign-in?engine=claude" }, label)));
  await click(label);
  await act(async () => { await import("./EngineChatLinkDialog"); });
  await settle();
  const explicit = label === "Sign in to Claude";
  expect(app.children).toHaveLength(explicit ? 1 : 0);
  expect(dialog()?.querySelector("h2")?.textContent).toBe(explicit ? "Finish on Claude's page" : "Sign in to Claude");
});

it("closing while checking prevents a late grant from resuming a message", async () => {
  const app = desktop();
  await app.begin();
  await app.close(0);
  await act(async () => { dialog()!.dispatchEvent(new Event("cancel")); });
  app.grant();
  await tick(30000);
  expect(app.done).toHaveBeenCalledOnce();
  expect(refreshInstances).not.toHaveBeenCalled();
  expect(app.runner.isOpen()).toBe(false);
});


it("a second window can prove readiness without releasing the card's message", async () => {
  const app = desktop({ kind: "terminal", driverKind: "copilotAgent" });
  const confirm = vi.fn(async () => undefined);
  await app.preview(confirm);
  await act(async () => dialog()!.querySelector("button")!.click());
  app.grant();
  app.end();
  await tick(2000);
  expect(confirm).not.toHaveBeenCalled();
  expect(words()).toContain("If a message is still waiting for Claude, open the chat and press Send.");
  expect(words()).not.toContain("waiting message");
});

it("a clean change on this card requests the one send and waits for acceptance", async () => {
  const app = desktop();
  let resolve!: (value: { resumed: boolean }) => void;
  const receipt = new Promise<{ resumed: boolean }>(r => { resolve = r; });
  const confirm = vi.fn(() => receipt);
  await app.preview(confirm);
  await act(async () => dialog()!.querySelector("button")!.click());
  app.grant();
  await app.close(0);
  expect(confirm).toHaveBeenCalledOnce();
  expect(words()).toContain("Checking that Claude is signed in");
  expect(words()).not.toContain("waiting message");
  expect(words()).toContain("This may take a little while. Murage checks automatically.");
  await act(async () => resolve({ resumed: true }));
  expect(words()).toContain("Your waiting message is being sent to Claude now.");
});

it("a plan limit shows the engine line instead of asking the owner to sign in again", async () => {
  const app = desktop({ limited: true });
  app.grant();
  await app.begin();
  await app.close(0);
  expect(words()).toContain("Plan limit reached.");
  expect(words()).not.toMatch(/isn't signed in|try again|signed in yet/i);
  await click("Close");
});

it("a clean exit and positive status without a passing reply never admit a card", async () => {
  const app = desktop({ limited: true });
  const confirm = vi.fn(async () => ({ resumed: true }));
  await app.preview(confirm);
  await click("Sign in to Claude");
  app.grant();
  await app.close(0);
  expect(words()).toContain("Plan limit reached.");
  expect(words()).not.toMatch(/is signed in|being sent/);
  expect(confirm).not.toHaveBeenCalled();
  expect(refreshInstances).not.toHaveBeenCalled();
});

it("Gemini shows no substitute letter in the sign-in heading", async () => {
  await desktop({ driverKind: "geminiAgent" }).preview();
  const heading = dialog()!.querySelector("h2")!;
  expect(heading.parentElement!.textContent).toBe(heading.textContent);
});

it.each([
  "Muse Code has no quick check. Send it a message in a chat to try it.",
  "Update Claude Code to keep going.",
  "Claude Code did not answer in time. Try again.",
])("a clean exit preserves the reason and leaves Send to the owner: %s", async refusal => {
  const app = desktop({ refusal });
  const confirm = vi.fn(async () => ({ resumed: true }));
  await app.preview(confirm);
  await click("Sign in to Claude");
  app.grant();
  await app.close(0);
  expect(words()).toContain(refusal);
  expect(words()).not.toMatch(/isn't signed in|is signed in|being sent/);
  expect(confirm).not.toHaveBeenCalled();
  expect(refreshInstances).not.toHaveBeenCalled();
});

it("retrying a failed preview still waits for the sign-in press", async () => {
  const app = desktop();
  vi.spyOn(app.bridge, "preview").mockRejectedValueOnce(Error("offline"));
  await app.preview();
  await click("Try again");
  expect(app.children).toHaveLength(0);
  await click("Sign in to Claude");
  expect(app.children).toHaveLength(1);
});

it("a failed confirmation and refresh leave Send to the owner", async () => {
  const app = desktop();
  const confirm = vi.fn(async () => { throw new Error("Confirmation unavailable"); });
  await app.preview(confirm);
  await click("Sign in to Claude");
  app.grant();
  refreshInstances.mockRejectedValueOnce(new Error("Refresh unavailable"));
  await app.close(0);
  expect(confirm).toHaveBeenCalledOnce();
  expect(refreshInstances).toHaveBeenCalledOnce();
  expect(words()).toContain("If a message is still waiting for Claude, open the chat and press Send.");
  expect(words()).not.toContain("being sent");
});
