// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CloudDevicesSettingsView, DEVICES_COPY, factorText } from "./CloudDevicesSettings";
import { CloudDisconnectComputer, CloudDisconnectComputerView } from "./CloudDisconnectComputer";
import type { HomeDevice } from "@/lib/cloud-door";
import { CloudReconnectingBannerView, CloudUnreachableBannerView, REATTACH_WINDOW_MS, bannerState, nextReachabilityCheckMs, wokeFromSleep } from "./CloudUnreachableBanner";
import { ConnectHomeView, connectSecondsLeft, formatCountdown, resultText, retrySecondsLeft, type ConnectHomeViewProps } from "./ConnectHome";
import en from "../../locales/en.json";
import { EngineSignInsView, type EngineSignInsViewProps } from "./EngineSignIns";
import { BotSignInOfferView, ChatComposerGate, ChatSignInGate, linesKey, readHeld, runOfferSignIn, type HeldLines } from "./BotSignInOffer";
import { ownSignInNeeded, ownSignedInOf, type HomeBot } from "@/lib/cloud-signin-status";
import { WorkspaceSwitch, WorkspaceSwitchView } from "./WorkspaceSwitch";
import { CLAUDE_CLOUD_RENEW_COPY } from "../EngineLoginTerminal";
// the words this product never uses, built from pieces so the guard itself carries none of them
const BANNED = new RegExp(["\\b(?:sa", "fe|sa", "fely|sa", "fety|unsa", "fe)\\b"].join(""), "i");
const DASHES = /[\u2013\u2014]/;

const noop = () => {};
const signInBase: EngineSignInsViewProps = { homeId: "h2", busy: false, signIn: null, botChoices: null, onSignIn: noop, onChooseBot: noop, onCloseSignIn: noop };
const signIns = (over: Partial<EngineSignInsViewProps>) => renderToStaticMarkup(createElement(EngineSignInsView, { ...signInBase, ...over }));

describe("Cloud UI", () => {
  it("the banner says the home isn't reachable, that settings wait and that chat is kept", () => {
    const html = renderToStaticMarkup(createElement(CloudUnreachableBannerView, {}));
    expect(html).toContain("Your Cloud home isn&#x27;t reachable");
    expect(html).toContain("Anything you type in chat is kept");
    expect(html).toContain('role="status"');
    expect(nextReachabilityCheckMs(false)).toBeLessThan(nextReachabilityCheckMs(true));
  });

  it("the switch offers This computer and Murage Cloud (BUYCONNECT G2)", () => {
    const html = renderToStaticMarkup(createElement(WorkspaceSwitchView, { view: "computer", onComputer: noop, onCloud: noop }));
    expect(html).toContain("This computer");
    expect(html).toContain("Murage Cloud");
  });

  it("without the bridge (flag off, or a browser) the switch renders nothing", () => {
    expect(renderToStaticMarkup(createElement(WorkspaceSwitch, {}))).toBe("");
  });

  it("a connected home on the Connect panel offers the engine sign-ins; without them wired the row has Open and Disconnect only", () => {
    const connectRow = (over: Partial<ConnectHomeViewProps>) => renderToStaticMarkup(createElement(ConnectHomeView, {
      phase: "paired", secondsLeft: 0, paired: [{ homeId: "h2", origin: "https://h.example" }], lastResult: null, retrySeconds: 0, busy: false, error: "", notice: "",
      joinWaitlist: async () => "error" as const, onConnect: noop, onCancel: noop, onPaste: noop, onOpen: noop, onDisconnect: noop, ...over,
    }));
    expect(connectRow({})).not.toContain("Sign in to Claude");
    const wired = connectRow({ signIns: (homeId) => createElement(EngineSignInsView, { ...signInBase, homeId }) });
    expect(wired).toContain("Sign in to Claude");
    expect(wired).toContain("Sign in to Codex");
    expect(wired).toContain("Sign in to OpenCode");
    expect(wired).toContain("Save a Codex API key");
    expect(wired).not.toContain("Email me a code");
    expect(wired).not.toContain("6-digit code");
  });

  it("each bot shows its engine's sign-in line, with the one button that changes it, and the next bot is offered one at a time", () => {
    const bots = [
      { id: "atlas", name: "Atlas", signIn: { engine: "codex", label: "Codex", signedIn: true, uses: null } },
      { id: "nova", name: "Nova", signIn: { engine: "codex", label: "Codex", signedIn: false, uses: null } },
      { id: "ada", name: "Ada", signIn: { engine: "claudeAgent", label: "Claude", signedIn: true, uses: "home" as const } },
      { id: "bo", name: "Bo", signIn: { engine: "claudeAgent", label: "Claude", signedIn: true, uses: "own" as const } },
    ];
    const html = signIns({ bots, onSignInBot: noop });
    expect(html).toContain("Codex: signed in");
    expect(html).toContain("Codex: needs sign-in");
    expect(html).toContain("Claude: signed in with the home&#x27;s account");
    expect(html).toContain("Claude: signed in with its own account");
    expect(html).toContain("Use a different Claude account for this bot");
    expect(html).toContain("Use the home&#x27;s Claude account");
    expect(html.match(/>Sign in</g)?.length).toBe(1);
    const offered = signIns({ bots, onSignInBot: noop, offer: { bot: bots[1]!, engine: "codex", label: "Codex" } });
    expect(offered).toContain("Codex is signed in on another bot. Nova needs its own Codex sign-in.");
    expect(offered).toContain("Sign Nova in to Codex and use it");
    expect(offered).toContain("Not now");
    expect(signIns({ bots, onSignInBot: noop, offer: { bot: bots[1]!, engine: "codex", label: "Codex" }, signIn: { homeId: "h2", engine: "claudeAgent", action: "login", bot: { id: "ada", name: "Ada" } } })).not.toContain("Not now");
    expect(signIns({ bots: null })).not.toContain("Bot sign-ins");
  });

  it("a per-bot sign-in asks which bot it is for before any terminal opens; Claude's opens at once", () => {
    const loading = signIns({ signIn: { homeId: "h2", engine: "codex", action: "login", bot: null }, botChoices: null });
    expect(loading).toContain("Choose which bot to sign this engine in for.");
    expect(loading).toContain("Loading the bots on this home");
    const choose = signIns({ signIn: { homeId: "h2", engine: "grokAgent", action: "login", bot: null }, botChoices: [{ id: "bot-atlas", name: "Atlas" }] });
    expect(choose).toMatch(/<button[^>]*>Atlas<\/button>/);
    expect(signIns({ signIn: { homeId: "h2", engine: "kimiAgent", action: "login", bot: null }, botChoices: [] })).toContain("This home has no bots yet");
    const chosen = signIns({ signIn: { homeId: "h2", engine: "codex", action: "login", bot: { id: "bot-atlas", name: "Atlas" } } });
    expect(chosen).not.toContain("Choose which bot");
    for (const signIn of [{ homeId: "h2", engine: "claudeAgent" as const, action: "login" as const }, { homeId: "h2", engine: "codex" as const, action: "enroll-key" as const }]) {
      expect(signIns({ signIn })).not.toContain("Choose which bot");
    }
    expect(signIns({ homeId: "h3", signIn: { homeId: "h2", engine: "codex", action: "login", bot: null } })).not.toContain("Choose which bot");
  });

  it("the engine card's renewal line starts with the home's own renewal words", () => {
    const source = readFileSync(new URL("../EnginesSettings.tsx", import.meta.url), "utf8");
    const line = /export const ENGINE_RENEW_COPY = "([^"]+)"/.exec(source)?.[1] ?? "";
    expect(line.startsWith(`${CLAUDE_CLOUD_RENEW_COPY}:`)).toBe(true);
    expect(readFileSync(new URL("../../../server/cloud-home/copy.ts", import.meta.url), "utf8")).toContain(`cloudClaudeSigninRenew: "${CLAUDE_CLOUD_RENEW_COPY}"`);
    expect(source).toContain("instance.snapshot.renewSignIn === true");
  });

  describe("Connect panel (Door v2)", () => {
    const connectBase: ConnectHomeViewProps = {
      phase: "idle", secondsLeft: 0, paired: [], lastResult: null, retrySeconds: 0, busy: false, error: "", notice: "",
      joinWaitlist: async () => "error" as const, onConnect: noop, onCancel: noop, onPaste: noop, onOpen: noop, onDisconnect: noop,
    };
    const connect = (over: Partial<ConnectHomeViewProps>) => renderToStaticMarkup(createElement(ConnectHomeView, { ...connectBase, ...over }));
    const at = 1_000_000;

    it("idle offers the two ways in and no code entry", () => {
      const html = connect({});
      // 1.0.23 (Sean's top bar): the not-connected line, said once. r171 (1.0.26) styles it under a headline, so the match is on the
      // line's own words, not a bare <p>. BUYCONNECT G2 (MC63 2026-12-02): then Connect my Cloud and Join the waiting list.
      expect(html).toContain(">Your Cloud home is not connected yet. Pick the way that fits you.</p>");
      expect(html).toContain(">Connect my Cloud</button>");
      expect(html).toContain(">Join the waiting list</button>");
      expect(html).not.toContain("6-digit");
      expect(html.match(/<input[^>]*>/g)).toEqual([expect.stringContaining('type="email"')]);
    });

    it("pending says to finish in the browser, counts down, and offers Having trouble? and Cancel, with no text field", () => {
      const html = connect({ phase: "pending", secondsLeft: 125 });
      expect(html).toContain("Finish in your browser. This window carries on by itself.");
      expect(html).toContain("2:05");
      // BUYCONNECT G8: Use copied link is behind Having trouble?, off the main path.
      expect(html).not.toContain(">Use copied link</button>");
      expect(html).toContain(">Having trouble?</button>");
      expect(html).toContain("Cancel");
      expect(html).not.toContain("<input");
      expect(html).not.toContain("Paste link");
      expect(html).not.toContain("Connect again");
    });

    it("while Cloud is not open on this build it says so in plain words and offers no Connect, no paste and no countdown", () => {
      const html = connect({ phase: "closed", lastResult: { code: "expired", message: "m", at } });
      expect(html).toContain("Murage Cloud is not open yet. Connect will be here as soon as it is.");
      expect(html).toContain('role="status"');
      expect(html).not.toContain("<button");
      expect(html).not.toContain("Use copied link");
      expect(html).not.toContain("Time left");
    });

    it("connect: refusal stays visible after pending ends", () => {
      const refused = { code: "hold-required", message: "main's words", at };
      const whilePending = connect({ phase: "pending", secondsLeft: 300, lastResult: refused });
      expect(whilePending).toContain("Start adding this computer on My Cloud. It can connect after the 72-hour check.");
      // The countdown ran out (or Cancel was pressed): no pending Connect any more, and the refusal is still there.
      const afterwards = connect({ phase: "idle", lastResult: refused });
      expect(afterwards).toContain("Start adding this computer on My Cloud. It can connect after the 72-hour check.");
      expect(afterwards).toContain('role="alert"');
      expect(afterwards).toContain(">Connect my Cloud</button>");
      const tooLong = connect({ phase: "idle", lastResult: { code: "took-too-long", message: "m", at } });
      expect(tooLong).toContain("That took longer than ten minutes. Press Connect to start again.");
      expect(tooLong).toContain('role="status"');
    });

    it("a lost answer has no countdown and offers Connect again with the same key, Having trouble? and Cancel", () => {
      const html = connect({ phase: "attempted", lastResult: { code: "lost", message: "m", at } });
      expect(html).toContain("the answer didn&#x27;t arrive. Press Connect again; it uses the same key, so no new 72-hour check.");
      expect(html).not.toContain("Time left");
      expect(html).toContain(">Connect again</button>");
      expect(html).toContain(">Having trouble?</button>"); // G8: Use copied link sits behind it
      expect(html).toContain(">Cancel</button>");
      expect(connect({ phase: "idle", lastResult: { code: "remove-on-my-cloud", message: "m", at } })).toContain("If this computer appears on My Cloud, remove it there.");
    });

    it("a 429 counts down before Connect can run again", () => {
      const tries = { code: "too-many-tries", message: "m", at, retryAfterMs: 600_000 };
      expect(retrySecondsLeft(tries, at + 19_000)).toBe(581);
      expect(retrySecondsLeft(tries, at + 700_000)).toBe(0);
      expect(retrySecondsLeft({ code: "refused", message: "m", at }, at)).toBe(0);
      const html = connect({ phase: "idle", lastResult: tries, retrySeconds: 581 });
      expect(html).toContain("Too many tries. Wait ten minutes, then press Connect again.");
      expect(html).toContain("9:41");
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Connect my Cloud<\/button>/);
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Join the waiting list<\/button>/);
    });

    it("every wire reason and outcome has its own words, from en.json, plain and without dashes or banned words", () => {
      const codes = ["expired", "hold-required", "too-many-devices", "refused", "too-many-tries", "home-busy", "lost", "took-too-long", "remove-on-my-cloud", "other-connect", "bad-link", "pin-mismatch", "unreachable"];
      const texts = codes.map((code) => resultText({ code, message: "FALLBACK", at }));
      expect(new Set(texts).size).toBe(codes.length);
      for (const text of texts) {
        expect(text).not.toBe("FALLBACK");
        expect(Object.values(en)).toContain(text);
        expect(text).not.toMatch(DASHES), expect(text).not.toMatch(BANNED);
      }
      expect(resultText({ code: "something-new", message: "main's own words", at })).toBe("main's own words");
    });

    it("a read-only (full-disk) home's refusal shows main's message, the home's own words, as an alert (MAIN-RULING 2026-12-06T21:44:54Z)", () => {
      const words = "Your disk is almost full. Chats are read-only. Free some space, then press Fix it on your Murage Cloud page.";
      const html = connect({ lastResult: { code: "home-read-only", message: words, at } });
      expect(html).toMatch(/<p role="alert"[^>]*>Your disk is almost full\. Chats are read-only\. Free some space, then press Fix it on your Murage Cloud page\.<\/p>/);
    });

    it("a revoked computer says so; paired offers Open and Disconnect", () => {
      expect(connect({ notice: "This computer was disconnected from your Cloud home. Connect it again." })).toContain("disconnected from your Cloud home");
      const paired = connect({ phase: "paired", paired: [{ homeId: "h1", origin: "https://h.example" }], lastResult: { code: "lost", message: "m", at } });
      expect(paired).toContain("Open");
      expect(paired).toContain("Disconnect this computer");
      expect(paired).not.toContain("answer didn");
    });

    it("the countdown is ten minutes and never goes below zero", () => {
      expect(connectSecondsLeft(1_000, 1_000)).toBe(600);
      expect(connectSecondsLeft(1_000, 1_000 + 600_000)).toBe(0);
      expect(connectSecondsLeft(1_000, 9_999_999)).toBe(0);
      expect(formatCountdown(600)).toBe("10:00");
      expect(formatCountdown(59)).toBe("0:59");
    });
  });

  describe("reattach after sleep or a network change", () => {
    const down = { ok: false as const, code: "unreachable", message: "Your Cloud home isn't reachable" };
    it("says Reconnecting while main reattaches, and the unreachable banner only after that", () => {
      const now = 1_000_000;
      expect(bannerState({ ok: true }, now + REATTACH_WINDOW_MS, now)).toEqual({ kind: "ok" });
      expect(bannerState(down, now + 1, now)).toEqual({ kind: "reconnecting" });
      // clouddiskdesk P2: a home that did not answer carries the pointer flag (the view adds the My Cloud line).
      expect(bannerState(down, now, now)).toEqual({ kind: "unreachable", message: down.message, pointer: true });
      expect(bannerState(down, 0, now)).toEqual({ kind: "unreachable", message: down.message, pointer: true });
      expect(nextReachabilityCheckMs(false, true)).toBeLessThan(nextReachabilityCheckMs(false));
    });
    it("goes to the Connect panel only when the sign-in is refused", () => {
      expect(bannerState({ ok: false, code: "disconnected", message: "m" }, 0, 1)).toEqual({ kind: "disconnected" });
      expect(bannerState({ ok: false, code: "disconnected", message: "m" }, 10, 1)).toEqual({ kind: "disconnected" });
      expect(bannerState({ ok: false, code: "suspended", message: "paused" }, 0, 1)).toEqual({ kind: "suspended", message: "paused" });
      for (const code of ["unreachable", undefined]) expect(bannerState({ ok: false, code, message: "" }, 10, 1).kind).toBe("reconnecting");
      for (const code of ["pin-mismatch", "needs-repair", "sign-in-refused"]) expect(bannerState({ ok: false, code, message: "" }, 10, 1).kind).toBe("unreachable");
    });
    it("a late heartbeat is a wake from sleep", () => {
      expect(wokeFromSleep(0, 5_000)).toBe(false);
      expect(wokeFromSleep(0, 120_000)).toBe(true);
    });
    it("the reconnecting line is plain and polite, not an alert", () => {
      const html = renderToStaticMarkup(createElement(CloudReconnectingBannerView, {}));
      expect(html).toContain("Reconnecting to your Cloud home");
      expect(html).toContain('role="status"');
      expect(html).not.toContain('role="alert"');
    });
  });

  describe("Disconnect this computer in the Cloud window's Settings", () => {
    it("offers the one button with plain copy", () => {
      const html = renderToStaticMarkup(createElement(CloudDisconnectComputerView, { busy: false, error: "", done: false, onDisconnect: noop }));
      expect(html).toContain(">Disconnect this computer</button>");
      expect(html).not.toMatch(DASHES), expect(html).not.toMatch(BANNED);
      expect(renderToStaticMarkup(createElement(CloudDisconnectComputerView, { busy: false, error: "Could not disconnect this computer. Try again.", done: false, onDisconnect: noop }))).toContain('role="alert"');
    });
    it("shows nothing without the Cloud window's bridge", () => {
      expect(renderToStaticMarkup(createElement(CloudDisconnectComputer, {}))).toBe("");
      expect(renderToStaticMarkup(createElement(CloudDisconnectComputer, { bridge: { disconnectThisComputer: async () => ({ disconnected: true as const }) } }))).toContain("Disconnect this computer");
    });
  });

  describe("Devices on a Cloud home: owner state and Make chat-only", () => {
    const device = (over: Partial<HomeDevice>): HomeDevice => ({ id: "d", scope: "browser", addedAt: 0, lastSeenAt: 1_700_000_000_000, keyHash: "aa", ...over });
    const view = (devices: HomeDevice[]) => renderToStaticMarkup(createElement(CloudDevicesSettingsView, { devices, mine: null, failed: false, busy: false, onForget: noop, onMakeChatOnly: noop }));
    const expiresAt = 1_800_000_000_000;

    it("a remembered-owner row says Owner until the date and offers Make chat-only", () => {
      const html = view([device({ id: "r1", factor: "remembered-owner", factorExpiresAt: expiresAt })]);
      expect(html).toContain(`${DEVICES_COPY.ownerUntil} ${new Date(expiresAt).toLocaleDateString()}`);
      expect(html).toContain(`>${DEVICES_COPY.makeChatOnly}</button>`);
      expect(factorText(device({ factor: "remembered-owner", factorExpiresAt: expiresAt }))).toBe(`Owner until ${new Date(expiresAt).toLocaleDateString()}`);
    });

    it("a chat-only row (no factor) says Chat only and offers no factor action", () => {
      const html = view([device({ id: "c1", factor: null })]);
      expect(html).toContain(DEVICES_COPY.chatOnly);
      expect(html).not.toContain(DEVICES_COPY.makeChatOnly);
      expect(html).not.toContain(DEVICES_COPY.ownerUntil);
      expect(factorText(device({ factor: false }))).toBe("Chat only");
    });

    it("a passkey row says Owner with no expiry and offers no Make chat-only", () => {
      const html = view([device({ id: "p1", factor: "passkey" })]);
      expect(html).toContain(`>${DEVICES_COPY.owner}</span>`);
      expect(html).not.toContain(DEVICES_COPY.ownerUntil);
      expect(html).not.toContain(DEVICES_COPY.makeChatOnly);
      expect(factorText(device({ factor: "passkey" }))).toBe("Owner");
    });

    it("keeps Forget this browser and uses plain words with no dashes or banned words", () => {
      const html = view([device({ id: "r1", factor: "remembered-owner", factorExpiresAt: expiresAt }), device({ id: "c1", factor: null })]);
      expect(html).toContain(`>${DEVICES_COPY.forget}</button>`);
      for (const text of Object.values(DEVICES_COPY)) expect(text).not.toMatch(DASHES), expect(text).not.toMatch(BANNED);
    });
  });

  it("the create step and the bot-surface offer name the bot and the engine, with one way on and one way out", () => {
    const step = { engine: "codex", label: "Codex" }, bot = { id: "bea", name: "Bea" };
    const made = renderToStaticMarkup(createElement(BotSignInOfferView, { bot, step, variant: "step", onSignIn: noop, onDismiss: noop }));
    expect(made).toContain("Sign Bea in to Codex");
    expect(made).toContain("Skip for now");
    expect(made).toContain("Bea starts on Fuigo");
    const banner = renderToStaticMarkup(createElement(BotSignInOfferView, { bot, step, variant: "banner", onSignIn: noop, onDismiss: noop }));
    expect(banner).toContain("Sign Bea in to Codex and use it");
    expect(banner).toContain("Not now");
    expect(banner).toContain("Bea uses Fuigo");
    expect(banner).not.toContain("signed out");
    expect(made + banner).not.toMatch(DASHES); expect(made + banner).not.toMatch(BANNED);
  });

  describe("a bot's chat reads the bot's own sign-in", () => {
    const codex = (id: string, name: string, signedIn: boolean): HomeBot => ({ id, name, signIn: { engine: "codex", label: "Codex", signedIn, uses: null } });
    const lines: HomeBot[] = [codex("a", "Atlas", true), codex("b", "Bea", false)];
    const gate = (bot: { id: string; name: string }, over: HomeBot[] | null = lines) =>
      renderToStaticMarkup(createElement(ChatSignInGate, { bot, lines: over ?? undefined, onSignIn: noop, children: createElement("div", { id: "composer" }, "COMPOSER") }));
    it("a turn still running keeps its Stop under the sign-in card, and the composer keeps its own", () => {
      const over = (bot: { id: string; name: string }) => renderToStaticMarkup(createElement(ChatComposerGate, {
        bot, signIn: { lines, inUseEngine: "codex", refetch: noop },
        stop: createElement("button", { id: "stop" }),
        children: createElement("div", null, createElement("button", { id: "composer-stop" })),
      }));
      const signedOut = over({ id: "b", name: "Bea" });
      expect(signedOut).toContain('id="stop"');
      expect(signedOut).not.toContain('id="composer-stop"');
      const signedIn = over({ id: "a", name: "Atlas" });
      expect(signedIn).not.toContain('id="stop"');
      expect(signedIn).toContain('id="composer-stop"');
      const view = readFileSync(new URL("../ChatView.tsx", import.meta.url), "utf8");
      expect(view).toMatch(/stop=\{<StopTurn bot=\{bot\} alone \/>\}>\s*\{composer\}\s*<\/ChatComposerGate>/);
    });
    it("A signed in to Codex, B not: B sees the sign-in prompt and no composer, A chats", () => {
      const b = gate({ id: "b", name: "Bea" });
      expect(b).toContain("Sign Bea in to Codex");
      expect(b).toContain("Bea needs its own Codex sign-in before you can chat.");
      expect(b).not.toContain("COMPOSER");
      expect(b).not.toContain("Skip for now");
      expect(b).not.toMatch(DASHES); expect(b).not.toMatch(BANNED);
      expect(gate({ id: "a", name: "Atlas" })).toContain("COMPOSER");
      expect(ownSignedInOf(lines, "a")).toBe(true);
      expect(ownSignedInOf(lines, "b")).toBe(false);
    });
    it("says nothing and blocks nothing when the home did not answer, or the bot is on Fuigo", () => {
      expect(gate({ id: "b", name: "Bea" }, null)).toContain("COMPOSER");
      const fuigo: HomeBot[] = [{ id: "f", name: "Fay", signIn: { engine: "fuigoAgent", label: "Fuigo", signedIn: true, uses: null, signedInEngines: [] } }];
      expect(ownSignInNeeded(fuigo, "f")).toBeNull();
      expect(ownSignedInOf(fuigo, "f")).toBeUndefined();
      expect(ownSignInNeeded(lines, "unknown")).toBeNull();
    });
    it("Claude counts as signed in when the home's sign-in is valid; a signed out Claude bot is asked", () => {
      const claude = (signedIn: boolean, uses: "home" | "own" | null): HomeBot[] => [{ id: "c", name: "Cy", signIn: { engine: "claudeAgent", label: "Claude", signedIn, uses } }];
      expect(ownSignInNeeded(claude(true, "home"), "c")).toBeNull();
      expect(ownSignInNeeded(claude(true, "own"), "c")).toBeNull();
      expect(ownSignInNeeded(claude(false, null), "c")).toEqual({ engine: "claudeAgent", label: "Claude" });
    });
  });

  describe("the gate follows the engine the shown chat uses", () => {
    const emberLines: HomeBot[] = [{ id: "e", name: "Ember", instanceId: "claude", signIn: { engine: "claudeAgent", label: "Claude", signedIn: false, uses: null } }];
    const shownFor = (instanceId: string | undefined) =>
      renderToStaticMarkup(createElement(ChatSignInGate, { bot: { id: "e", name: "Ember", ...(instanceId ? { modelSelection: { instanceId } } : {}) }, lines: emberLines, onSignIn: noop, children: createElement("div", null, "COMPOSER") }));
    it("the bot's own engine unsigned: gate, no composer", () => {
      expect(shownFor("claude")).toContain("chat-signin-gate");
      expect(shownFor("claude")).not.toContain("COMPOSER");
    });
    it("the header picker (a chat's own pick) set to Fuigo: no gate, composer shown", () => {
      expect(shownFor("fuigo")).toContain("COMPOSER");
      expect(shownFor("fuigo")).not.toContain("chat-signin-gate");
      expect(ownSignInNeeded(emberLines, "e", "fuigo")).toBeNull();
      expect(ownSignInNeeded(emberLines, "e", "claude")).toEqual({ engine: "claudeAgent", label: "Claude" });
    });
    it("cause: the home builds the line from the bot's stored engine, so before this fix the picker never reached the gate", () => {
      expect(ownSignInNeeded(emberLines, "e")).toEqual({ engine: "claudeAgent", label: "Claude" });
    });
  });

  describe("a chat on another engine than the bot's own is gated for that engine (H)", () => {
    // Ember's own engine is Claude and signed in; the chat's header picker set it to Codex.
    const signedInto = (engines: string[]): HomeBot[] => [{ id: "e", name: "Ember", instanceId: "claude", signIn: { engine: "claudeAgent", label: "Claude", signedIn: true, uses: "home", signedInEngines: engines } }];
    const chatOn = (lines: HomeBot[], instanceId: string, inUseEngine: string) =>
      renderToStaticMarkup(createElement(ChatSignInGate, { bot: { id: "e", name: "Ember", modelSelection: { instanceId } }, lines, inUseEngine, onSignIn: noop, children: createElement("div", null, "COMPOSER") }));
    it("a signed-out Codex chat keeps the gate, for Codex, and no composer", () => {
      expect(ownSignInNeeded(signedInto(["claudeAgent"]), "e", "codex", "codex")).toEqual({ engine: "codex", label: "Codex" });
      const html = chatOn(signedInto(["claudeAgent"]), "codex", "codex");
      expect(html).toContain("chat-signin-gate");
      expect(html).not.toContain("COMPOSER");
    });
    it("a signed-in Codex chat, or a Fuigo one, shows the composer", () => {
      expect(chatOn(signedInto(["claudeAgent", "codex"]), "codex", "codex")).toContain("COMPOSER");
      expect(chatOn(signedInto(["claudeAgent"]), "fuigo", "fuigoAgent")).toContain("COMPOSER");
      expect(ownSignInNeeded(signedInto(["claudeAgent"]), "e", "fuigo", "fuigoAgent")).toBeNull();
    });
    it("when the home did not say which engines the bot is signed in to, nothing blocks (the turn check stays the backstop)", () => {
      const unsaid: HomeBot[] = [{ id: "e", name: "Ember", instanceId: "claude", signIn: { engine: "claudeAgent", label: "Claude", signedIn: true, uses: "home" } }];
      expect(ownSignInNeeded(unsaid, "e", "codex", "codex")).toBeNull();
    });
  });

  describe("the chat gate across a refetch", () => {
    const codex = (id: string, name: string, signedIn: boolean): HomeBot => ({ id, name, signIn: { engine: "codex", label: "Codex", signedIn, uses: null } });
    const bea = { id: "b", name: "Bea" };
    const shown = (lines: readonly HomeBot[] | undefined) =>
      renderToStaticMarkup(createElement(ChatSignInGate, { bot: bea, lines, onSignIn: noop, children: createElement("div", null, "COMPOSER") }));
    it("a tick or focus refetch keeps the last lines, so the gate never unmounts and the composer never mounts while signed out", () => {
      const key = linesKey("b", "m1");
      let held: HeldLines = { key, lines: [codex("a", "Atlas", true), codex("b", "Bea", false)] };
      const before = shown(readHeld(held, key));
      expect(before).toContain("chat-signin-gate");
      // The tick starts a refetch: the hook sets nothing, so what is read is unchanged until the new answer lands.
      for (let i = 0; i < 3; i++) {
        expect(readHeld(held, key)).toBe(held.lines);
        const during = shown(readHeld(held, key));
        expect(during).toBe(before);
        expect(during).not.toContain("COMPOSER");
      }
      held = { key, lines: [codex("a", "Atlas", true), codex("b", "Bea", true)] };
      expect(shown(readHeld(held, key))).toContain("COMPOSER");
    });
    it("lines held for another bot or another engine choice never gate this one", () => {
      const held: HeldLines = { key: linesKey("a", "m1"), lines: [codex("b", "Bea", false)] };
      expect(readHeld(held, linesKey("b", "m1"))).toBeUndefined();
      expect(readHeld(held, linesKey("a", "m2"))).toBeUndefined();
      expect(shown(readHeld(held, linesKey("b", "m1")))).toContain("COMPOSER");
    });
  });

  describe("starting a sign-in from the offer", () => {
    const run = async (bridge: unknown) => {
      const g = globalThis as { window?: unknown };
      const had = g.window;
      g.window = bridge === undefined ? {} : { muragecloud: bridge };
      const seen: string[] = [];
      try {
        const started = await runOfferSignIn("b", "codex", { setBusy: (busy) => seen.push(`busy:${busy}`), setError: (message) => seen.push(`error:${message}`) });
        return { started, seen };
      } finally { if (had === undefined) delete g.window; else g.window = had; }
    };
    it("without the local app it fails with the plain message, so the step stays open and shows it", async () => {
      const { started, seen } = await run(undefined);
      expect(started).toBe(false);
      expect(seen).toEqual(["busy:true", "error:", "busy:false", "error:Open Settings, then Connect, to sign in."]);
      const html = renderToStaticMarkup(createElement(BotSignInOfferView, { bot: { id: "b", name: "Bea" }, step: { engine: "codex", label: "Codex" }, variant: "step", error: "Open Settings, then Connect, to sign in.", onSignIn: noop, onDismiss: noop }));
      expect(html).toContain("Open Settings, then Connect, to sign in.");
    });
    it("a bridge that throws fails with its message; one that works returns true", async () => {
      expect((await run({ requestSignIn: async () => { throw new Error("No luck."); } })).started).toBe(false);
      const ok = await run({ requestSignIn: async () => undefined });
      expect(ok.started).toBe(true);
      expect(ok.seen).toEqual(["busy:true", "error:", "busy:false"]);
    });
  });
});

describe("the browser sign-in dialog follows the visual viewport", () => {
  it("is sized to --vvh with a 100dvh fallback, so its buttons stay above the iOS keyboard", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./BotSignInOffer.tsx", import.meta.url), "utf8");
    const overlays = source.match(/className="overlay-inset[^"]*"/g) ?? [];
    expect(overlays.length).toBe(2);
    for (const overlay of overlays) { expect(overlay).toContain("h-[var(--vvh,100dvh)]"); expect(overlay).not.toMatch(/\binset-0\b/); }
  });
});
