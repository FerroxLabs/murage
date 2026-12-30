// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The desktop sign-in: the button on each surface, each kind of sign-in, and a window with no bridge. The bridge is a mock.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalEngineLoginBridge, LocalLoginState } from "@/lib/local-engine-login";
import { LOCAL_LOGIN_START } from "@/lib/local-engine-login";
import type { InstanceInfo } from "@/state/store";

vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => ({ state: { instances }, dispatch: vi.fn(), refreshInstances: vi.fn() }) }));

const claude = { instanceId: "claude", displayName: "Claude", driverKind: "claudeAgent", enabled: true, snapshot: { state: "available", authenticated: false }, install: { signInCommand: "claude auth login", command: {} } } as unknown as InstanceInfo;
const instances: InstanceInfo[] = [claude];

const { EngineSignInButton } = await import("./EngineSignInButton");
const { EngineSignInBody } = await import("./EngineSignInDialog");
const { EngineSetup } = await import("./EngineSetup");
const { NoEngines } = await import("./NoEngines");

const bridge = {} as LocalEngineLoginBridge;
const actions = { reopen: async () => {}, close: () => {}, open: async () => {}, openTerminal: async () => {}, retry: () => {} };
const COMMAND = "claude auth login";
const state = (over: Partial<LocalLoginState>): LocalLoginState => ({ ...LOCAL_LOGIN_START, phase: "ready", kind: "headless", label: "Claude", accountRoot: "/Users/fixture/.claude", ...over });
const body = (over: Partial<LocalLoginState>, plan = false) => renderToStaticMarkup(createElement(EngineSignInBody, { plan, state: state(over), name: "Claude", actions }));
const button = (props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(EngineSignInButton, { instanceId: "claude", name: "Claude", command: COMMAND, bridge, ...props }));
const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const BANNED = /\b(?:safe|unsafe|safety)\b|[–—]/i;

afterEach(() => vi.unstubAllGlobals());

describe("the button", () => {
  it("is one button that names the engine, with no command text", () => {
    const out = button();
    expect(out).toContain("Sign in to Claude");
    expect(out).toContain("data-engine-signin-button");
    expect(out).not.toContain(COMMAND);
    expect(out).not.toContain("Terminal");
  });
  it("with no bridge it is the plain line and no button", () => {
    const out = button({ bridge: null });
    expect(out).toContain("Finish sign-in on the computer running Murage.");
    expect(out).not.toContain("<button");
    expect(out).not.toContain(COMMAND);
  });
});

describe("each surface carries the button", () => {
  const signedOut = (over: Record<string, unknown> = {}) => { vi.stubGlobal("window", { muragebox: { localEngineLogin: bridge }, addEventListener() {}, removeEventListener() {} }); return { instance: claude, ...over }; };
  it("EngineSetup, on the sign-in path: no Terminal words and no command", () => {
    const out = renderToStaticMarkup(createElement(EngineSetup, signedOut()));
    expect(out).toContain("data-engine-signin-button");
    expect(out).toContain("Sign in once. Murage checks automatically.");
    expect(out).not.toContain(COMMAND);
    expect(out).not.toContain("in Terminal");
  });
  it("EngineSetup, on a failed turn asking for a sign-in", () => {
    const ready = { ...claude, snapshot: { state: "available", authenticated: true } } as unknown as InstanceInfo;
    const out = renderToStaticMarkup(createElement(EngineSetup, signedOut({ instance: ready, authRequired: true })));
    expect(out).toContain("data-engine-signin-button");
    expect(out).not.toContain(COMMAND);
  });
  it("EngineSetup keeps the Flux card for Fuigo, and an inject card keeps skipping sign-in", () => {
    const fuigo = { ...claude, driverKind: "fuigoAgent" } as unknown as InstanceInfo;
    expect(renderToStaticMarkup(createElement(EngineSetup, signedOut({ instance: fuigo })))).not.toContain("data-engine-signin-button");
    expect(renderToStaticMarkup(createElement(EngineSetup, signedOut({ intent: "inject" })))).not.toContain("data-engine-signin-button");
  });
  it("NoEngines", () => {
    vi.stubGlobal("window", { muragebox: { localEngineLogin: bridge }, addEventListener() {}, removeEventListener() {} });
    const out = renderToStaticMarkup(createElement(NoEngines));
    expect(out).toContain("data-engine-signin-button");
    expect(out).not.toContain(COMMAND);
  });
  it("Inbox uses it through its Needs you row, and shows no command itself", () => {
    const inbox = source("./Inbox.tsx");
    expect(inbox).toContain("<InboxEngineSignInRow");
    expect(inbox).not.toContain("Run this in a terminal");
    expect(inbox).not.toContain("{engine.signInCommand}</code>");
    expect(source("./InboxEngineSignInRow.tsx")).toContain("<EngineSignInButton");
  });
  it("the first-run card offers no other engine's sign-in (Fuigo and Flux only, 1.0.14)", () => {
    const firstRun = source("./FirstRunCard.tsx");
    expect(firstRun).not.toContain("<EngineSignInButton");
    expect(firstRun).not.toContain("{row.command}</code>");
  });
  it("the failed turn reaches the sign-in through EngineSetup", () => {
    expect(source("./ChatView.tsx")).toMatch(/<EngineSetup instance=\{setupInstance\} authRequired=\{forceSignIn\}/);
  });
});

describe("the dialog, by state", () => {
  it("before main answers it says it is getting ready and offers Cancel", () => {
    const out = renderToStaticMarkup(createElement(EngineSignInBody, { state: LOCAL_LOGIN_START, name: "Claude", actions }));
    expect(out).toContain("Getting your Claude sign-in ready");
    expect(out).toContain(">Cancel<");
  });
  it("ready: the plan and folder, one primary sign-in press, no command", () => {
    const out = body({}, true);
    expect(body({ driverKind: "codex" }, true)).toContain("Use your ChatGPT plan");
    expect(out).toContain("/Users/fixture/.claude");
    expect(out).toContain("Use your Claude subscription");
    expect(out).toContain("data-engine-signin-open");
    expect(out).toContain(">Sign in to Claude<");
    expect(out).not.toContain(COMMAND);
    expect(out.match(/data-kind="primary"/g)).toHaveLength(1);
    expect(out.match(/<button/g)).toHaveLength(2);
  });
  it("waiting: the browser line and a second way only after 45 seconds", () => {
    expect(body({ phase: "waiting" })).toContain("Waiting for Claude");
    expect(body({ phase: "waiting" })).not.toContain("data-engine-signin-terminal");
    expect(body({ phase: "waiting", slow: true })).toContain("Still nothing? Sign in another way");
  });
  it("finishing", () => {
    expect(body({ phase: "finishing" })).toContain("Checking that Claude is signed in");
    expect(body({ phase: "finishing", testing: true })).toContain("Sending Claude one short test message");
  });
  it("signed in says so and offers only Done", () => {
    const out = body({ phase: "closed", result: "signed-in" });
    expect(out).toContain("Claude is signed in");
    expect(out).toContain("This window closes by itself.");
    expect(out).not.toContain("use Check");
    expect(out).toContain(">Done<");
    expect(out.match(/<button/g)).toHaveLength(1);
  });
  it("not finished offers both routes without any program output", () => {
    const out = body({ phase: "closed", result: "not-finished", code: "private program output" });
    expect(out).toContain("Murage couldn&#x27;t confirm your Claude sign-in");
    expect(out).toContain("data-engine-signin-terminal");
    expect(out).toContain("Open the sign-in window");
    expect(out).not.toContain("private program output");
  });
  it("a stopped session closes without any actions", () => {
    expect(body({ phase: "closed", result: "stopped" })).not.toContain("<button");
  });
  it("window only: one press, opened line after", () => {
    expect(body({ kind: "terminal" })).toContain("Open the sign-in window");
    expect(body({ kind: "terminal", phase: "waiting", terminal: "opened" })).toContain("Finish in the sign-in window");
  });
  it("none: explains the failure and offers Close", () => {
    const out = body({ kind: "none" });
    expect(out).toContain("Claude&#x27;s sign-in didn&#x27;t start");
    expect(out).toContain(">Close<");
    expect(out).not.toContain(COMMAND);
  });
  it("refused: a localized failure and Try again", () => {
    const out = body({ phase: "refused", code: "start-failed" });
    expect(out).toContain("Claude&#x27;s sign-in didn&#x27;t start");
    expect(out).toContain("data-engine-signin-retry");
  });
  it("no word in the dialog breaks the copy rules, and nothing of a code or paste box is left", () => {
    const text = source("./EngineSignInButton.tsx") + source("./EngineSignInDialog.tsx");
    for (const word of ["PasteBox", "copyCode", "openLink", "WaitingForBots", "stopBots", "sendPaste"]) expect(text).not.toContain(word);
    for (const over of [{}, { phase: "waiting" as const, slow: true }, { phase: "finishing" as const }, { phase: "closed" as const, result: "not-finished" as const }]) expect(body(over).replace(/<[^>]+>/g, " ")).not.toMatch(BANNED);
  });
});

it("the browser failure gives a terminal and a command without waiting", () => {
  const html = renderToStaticMarkup(createElement(EngineSignInBody, { state: state({ phase: "refused", code: "no-browser" }), name: "Claude", command: COMMAND, actions }));
  expect(html).toContain("Could not open your browser");
  expect(html).toContain("data-engine-signin-terminal");
  expect(html).toContain(COMMAND);
});
