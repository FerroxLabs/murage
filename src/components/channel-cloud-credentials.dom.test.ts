// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// DESIGN-CHANTOKEN-1216, the paired-window half: in the paired Cloud window (murage-home:) the Slack and Discord cards save their
// tokens to the home with ONE PATCH /api/config through the pinned proxy (which asks the owner and retries it once), never to
// this computer, even when a credential bridge is present. Blank tokens are left out, the fields clear on submission, and every
// outcome is one fixed sentence beside Save. With no status (a 503) no Desktop warning shows. WhatsApp takes its place-only Cloud
// words from the window's origin when the home sends no `cloud` flag, and its storage line only from a home that says so; Telegram
// says "your Cloud home". Only the store's HTTP answers, the origin and the bridge are fixtures.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";

const fixture = vi.hoisted(() => ({
  cloud: false,
  answer: (async () => ({})) as (path: string, init?: RequestInit) => Promise<unknown>,
  calls: [] as Array<{ path: string; method: string; body?: string }>,
}));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    fixture.calls.push({ path, method: init?.method ?? "GET", ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    return fixture.answer(path, init);
  }),
}));
vi.mock("@/lib/cloud-workspace", async (original) => ({ ...(await original<typeof import("@/lib/cloud-workspace")>()), isCloudOrigin: () => fixture.cloud }));

import "@/lib/settings-copy";
import { SlackSettings } from "./SlackSettings";
import { DiscordSettings } from "./DiscordSettings";
import { WhatsAppSettings } from "./WhatsAppSettings";
import { TelegramSettings } from "./TelegramSettings";
// The approved words, literally (MAIN-RULING 18:15Z), so this file runs against a tree without the module that holds them.
const CHANNEL_CLOUD_COPY = {
  credentialStorage: "Stored encrypted on your Cloud home. Saved keys are never shown here; leave a saved key blank to keep it.",
  confirmationRequired: "Confirm this change to save your credentials.",
  credentialsUnconfirmed: "We couldn't check whether your credentials were saved. Refresh status before trying again.",
  credentialsRejected: "We couldn't save your credentials. Check the tokens and try again.",
  cancelled: "Cancelled. Nothing was changed.",
};

const APP = "xapp-canary-7f3e", BOT = "xoxb-canary-91c2", DISCORD = "discord-canary-55aa";
const idle = { state: "idle", configured: false, paired: false, enabled: false, requiresRevoke: false, busy: false, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, error: null, nextRetryAt: null };
const slackIdle = { ...idle, appConfigured: false, botConfigured: false };
const discordIdle = { ...idle, botConfigured: false };
const DESKTOP_WARNING = "Saving keys needs the Murage desktop app.";

let restore: () => void;
let setCredential: ReturnType<typeof vi.fn>;
let logged: string[];
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  fixture.cloud = true; fixture.calls.length = 0; logged = [];
  setCredential = vi.fn(async () => ({}));
  // A bridge that should never be there in a Cloud window: present on purpose, so a save that reached it fails the test.
  (window as unknown as { muragebox: object }).muragebox = { setCredential };
  for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
});
afterEach(async () => { cleanup(); await settle(); delete (window as unknown as { muragebox?: object }).muragebox; vi.restoreAllMocks(); });

const text = () => document.body.textContent ?? "";
const input = (name: string) => document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
const button = (label: string) => [...document.querySelectorAll("button")].find((node) => node.textContent === label) ?? null;
const roleText = (role: string) => [...document.querySelectorAll(`[role="${role}"]`)].map((node) => node.textContent);
async function type(name: string, value: string) {
  const field = input(name);
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { set.call(field, value); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function press(label: string) {
  const node = button(label);
  expect(node, `a "${label}" button`).not.toBeNull();
  expect(node!.disabled, `"${label}" is enabled`).toBe(false);
  await act(async () => { node!.click(); }); await settle(); await settle();
}
const patches = () => fixture.calls.filter((call) => call.path === "/api/config" && call.method === "PATCH");
const reads = (path: string) => fixture.calls.filter((call) => call.path === path && call.method === "GET").length;
/** Status answers from `status`, and the PATCH answers with `patch` (a value, or a thrown failure). */
function home(statusPath: string, status: () => unknown, patch: () => unknown) {
  fixture.answer = async (path, init) => {
    if (path === statusPath) { const next = status(); if (next instanceof Error) throw next; return next; }
    if (path === "/api/config" && init?.method === "PATCH") { const next = patch(); if (next instanceof Error) throw next; return next; }
    return {};
  };
}
const failure = (status: number | undefined, body?: object) => Object.assign(new Error("request failed"), status === undefined ? {} : { status, body });
function noSecretLeft(...tokens: string[]) {
  for (const token of tokens) {
    expect(document.body.innerHTML).not.toContain(token);
    expect(logged.join("\n")).not.toContain(token);
    expect(JSON.stringify({ ...localStorage })).not.toContain(token);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(token);
  }
}

describe("paired Cloud window: Slack saves both tokens to the home with one PATCH", () => {
  it("W1/W4/W8: the fields are enabled, Save sends exactly the two trimmed tokens, the bridge is never called, and the fields clear", async () => {
    let saved = false;
    home("/api/slack/status", () => saved ? { ...slackIdle, configured: true, appConfigured: true, botConfigured: true } : slackIdle, () => { saved = true; return {}; });
    mount(h(SlackSettings)); await settle(); await settle();
    expect(input("slack-app-token").disabled).toBe(false);
    expect(input("slack-bot-token").disabled).toBe(false);
    expect(text()).toContain(CHANNEL_CLOUD_COPY.credentialStorage);
    expect(text()).not.toContain("this computer");
    await type("slack-app-token", `  ${APP} `); await type("slack-bot-token", BOT);
    const before = reads("/api/slack/status");
    await press("Save keys");
    expect(patches().map((call) => JSON.parse(call.body!))).toEqual([{ slack: { appToken: APP, botToken: BOT } }]);
    expect(setCredential).not.toHaveBeenCalled();
    expect(input("slack-app-token").value).toBe(""); expect(input("slack-bot-token").value).toBe("");
    expect(reads("/api/slack/status")).toBeGreaterThan(before);
    expect(roleText("status")).toContain("Keys saved. Pairing has not started.");
    noSecretLeft(APP, BOT);
  });

  it("W4: replacing only the bot token sends only botToken, so the saved app token is kept", async () => {
    home("/api/slack/status", () => ({ ...slackIdle, configured: true, appConfigured: true, botConfigured: true }), () => ({}));
    mount(h(SlackSettings)); await settle(); await settle();
    await type("slack-bot-token", BOT);
    await press("Save keys");
    expect(patches().map((call) => JSON.parse(call.body!))).toEqual([{ slack: { botToken: BOT } }]);
    expect(setCredential).not.toHaveBeenCalled();
  });

  it("asks the owner to confirm while the save is open, and shows no Clear control that would reach this computer", async () => {
    let release!: () => void;
    fixture.answer = async (path, init) => {
      if (path === "/api/slack/status") return { ...slackIdle, appConfigured: true };
      if (init?.method === "PATCH") await new Promise<void>((resolve) => { release = resolve; });
      return {};
    };
    mount(h(SlackSettings)); await settle(); await settle();
    expect(button("Clear saved keys")).toBeNull();
    await type("slack-bot-token", BOT);
    await act(async () => { button("Save keys")!.click(); }); await settle();
    expect(roleText("status")).toContain(CHANNEL_CLOUD_COPY.confirmationRequired);
    expect(button("Saving keys…")!.disabled).toBe(true);
    expect(input("slack-bot-token").value).toBe("");
    await act(async () => { release(); }); await settle(); await settle();
    expect(roleText("status")).not.toContain(CHANNEL_CLOUD_COPY.confirmationRequired);
    expect(patches()).toHaveLength(1);
  });
});

describe("paired Cloud window: Discord saves its token to the home", () => {
  it("W5/W8: one PATCH with discord.botToken only, never the bridge, fields cleared", async () => {
    home("/api/discord/status", () => discordIdle, () => ({}));
    mount(h(DiscordSettings)); await settle(); await settle();
    expect(input("discord-bot-token").disabled).toBe(false);
    expect(text()).toContain(CHANNEL_CLOUD_COPY.credentialStorage);
    await type("discord-bot-token", ` ${DISCORD}  `);
    await press("Save keys");
    expect(patches().map((call) => JSON.parse(call.body!))).toEqual([{ discord: { botToken: DISCORD } }]);
    expect(setCredential).not.toHaveBeenCalled();
    expect(input("discord-bot-token").value).toBe("");
    expect(roleText("status")).toContain("Keys saved. Pairing has not started.");
    noSecretLeft(DISCORD);
  });
});

const cards = [
  { name: "Slack", render: () => h(SlackSettings), status: "/api/slack/status", idle: slackIdle, field: "slack-bot-token" },
  { name: "Discord", render: () => h(DiscordSettings), status: "/api/discord/status", idle: discordIdle, field: "discord-bot-token" },
] as const;

describe.each(cards)("paired Cloud window: $name save outcomes (W7)", ({ render, status, idle: empty, field }) => {
  async function saveWith(answer: () => unknown) {
    home(status, () => empty, answer);
    mount(render()); await settle(); await settle();
    await type(field, BOT);
    const before = reads(status);
    await press("Save keys");
    expect(patches(), "sent once, never replayed").toHaveLength(1);
    expect(setCredential, "never falls back to this computer").not.toHaveBeenCalled();
    expect(input(field).value).toBe("");
    expect(reads(status), "status read again").toBeGreaterThan(before);
    noSecretLeft(BOT);
  }

  it("the owner cancelling the confirmation (the home's own 403 step-up required) says nothing changed", async () => {
    await saveWith(() => failure(403, { error: "step-up required" }));
    expect(roleText("status")).toContain(CHANNEL_CLOUD_COPY.cancelled);
    expect(text()).not.toContain("desktop app");
  });

  it("main refusing the confirmation (step-up-refused) says nothing changed", async () => {
    await saveWith(() => failure(403, { error: "This can't be confirmed", code: "step-up-refused" }));
    expect(roleText("status")).toContain(CHANNEL_CLOUD_COPY.cancelled);
  });

  it("a refusal from the home says the tokens were not saved, in fixed words", async () => {
    await saveWith(() => failure(400, { error: `bad token ${BOT}` }));
    expect(roleText("alert")).toContain(CHANNEL_CLOUD_COPY.credentialsRejected);
    expect(text()).not.toContain("desktop app");
  });

  it.each([
    ["no answer at all", undefined],
    ["the proxy could not reach the home (502)", 502],
    ["the home went away (503)", 503],
    ["a server error after the write (500)", 500],
    // Opus Low 5: the session, not the tokens, so never "Check the tokens".
    ["the window's session lapsed (401)", 401],
  ] as const)("a lost answer (%s) is unconfirmed: refresh status, no replay", async (_name, code) => {
    await saveWith(() => failure(code, code ? { error: "cloud home unreachable" } : undefined));
    expect(roleText("alert")).toContain(CHANNEL_CLOUD_COPY.credentialsUnconfirmed);
    expect(roleText("alert")).not.toContain(CHANNEL_CLOUD_COPY.credentialsRejected);
    expect(roleText("status")).not.toContain("Keys saved. Pairing has not started.");
    // CONDITION (MAIN-RULING 18:15Z): "Refresh status" is the exact label of a real control on this card.
    expect(button("Refresh status")).not.toBeNull();
  });

  it("Astra 3: a cancelled save never shows the confirm request beside \"Cancelled\" while its status is read again", async () => {
    let saved = false, release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    fixture.answer = async (path, init) => {
      if (path === status) { if (saved) await held; return empty; }
      if (path === "/api/config" && init?.method === "PATCH") { saved = true; throw failure(403, { error: "step-up required" }); }
      return {};
    };
    mount(render()); await settle(); await settle();
    await type(field, BOT);
    await act(async () => { button("Save keys")!.click(); }); await settle(); await settle();
    expect(reads(status), "the status read after the cancel is still open").toBeGreaterThan(1);
    expect(roleText("status")).toContain(CHANNEL_CLOUD_COPY.cancelled);
    expect(text()).not.toContain(CHANNEL_CLOUD_COPY.confirmationRequired);
    await act(async () => { release(); }); await settle(); await settle();
    expect(roleText("status")).toContain(CHANNEL_CLOUD_COPY.cancelled);
    expect(text()).not.toContain(CHANNEL_CLOUD_COPY.confirmationRequired);
    expect(patches()).toHaveLength(1);
  });

  it("a save the home acknowledged keeps its acknowledgement when the status read after it fails", async () => {
    let saved = false;
    home(status, () => saved ? failure(503) : empty, () => { saved = true; return {}; });
    mount(render()); await settle(); await settle();
    await type(field, BOT);
    await press("Save keys");
    expect(roleText("status")).toContain("Keys saved. Pairing has not started.");
    expect(roleText("alert").join(" ")).toContain("Status refresh failed.");
    expect(roleText("alert")).not.toContain(CHANNEL_CLOUD_COPY.credentialsUnconfirmed);
  });

  it("with no status (a 503) the card shows no Desktop warning and nothing about this computer", async () => {
    home(status, () => failure(503, { error: "unavailable" }), () => ({}));
    delete (window as unknown as { muragebox?: object }).muragebox;
    mount(render()); await settle(); await settle();
    expect(text()).not.toContain(DESKTOP_WARNING);
    expect(text()).not.toContain("this computer");
  });
});

describe.each(cards)("$name outside the paired window", ({ render, status, idle: empty, field }) => {
  it("Desktop with its bridge still saves through the credential store and sends no token to /api/config", async () => {
    fixture.cloud = false;
    home(status, () => empty, () => ({}));
    mount(render()); await settle(); await settle();
    await type(field, BOT);
    await press("Save keys");
    expect(setCredential).toHaveBeenCalledTimes(1);
    expect(patches()).toHaveLength(0);
    expect(text()).not.toContain(CHANNEL_CLOUD_COPY.credentialStorage);
  });

  it("Desktop without the bridge keeps its Desktop warning", async () => {
    fixture.cloud = false;
    delete (window as unknown as { muragebox?: object }).muragebox;
    home(status, () => empty, () => ({}));
    mount(render()); await settle(); await settle();
    expect(text()).toContain(DESKTOP_WARNING);
    expect(input(field).disabled).toBe(true);
  });

  it("W8: a Cloud home's status (a browser) never routes to a bridge that happens to be present", async () => {
    fixture.cloud = false;
    home(status, () => ({ ...empty, cloud: true }), () => ({}));
    mount(render()); await settle(); await settle();
    expect(input(field).disabled).toBe(true);
    expect(text()).not.toContain(DESKTOP_WARNING);
    expect(text()).toContain(CHANNEL_CLOUD_COPY.credentialStorage);
    expect(setCredential).not.toHaveBeenCalled();
  });
});

// The approved WhatsApp Cloud words (wakey b3e4158103f / 3f15a7f27d7, Sean 15:13Z and 15:25Z), literally.
const WA = {
  how: "Murage links to WhatsApp the way WhatsApp Web does, from your Cloud home, using your own number. Your bot can then reply to you, and to the contacts you choose, inside WhatsApp.",
  local: "The WhatsApp session and its linking key stay on your Cloud home and are left out of its backups, so after a restore or a reset you link again. Messages and audio use the model and transcription services you configure. Replies go only to chats that message first; there is no broadcasting.",
  phoneCleanup: "If your phone still lists the old link, remove it there.",
  unlinkConfirm: "Unlink this number? The saved link is removed from your Cloud home and the bot stops replying on WhatsApp.",
  deskLocal: "The WhatsApp session and its linking credentials stay on this computer.",
  localGeneric: "Messages and audio use the model and transcription services you configure. Replies go only to chats that message first; there is no broadcasting.",
  checking: "Checking WhatsApp…",
  statusFailed: "Status could not be refreshed. Check that Murage is running, then use Refresh status again.",
};

describe("WhatsApp in a paired Cloud window", () => {
  const settings = { mode: "self-chat", allowFrom: [], groups: { policy: "disabled", allow: [], senders: "members" }, readReceipts: false, quoteReplies: "groups" };
  const waIdle = { state: "idle", linked: false, enabled: false, busy: false, error: null, blockedReason: null, nextRetryAt: null, pending: 0, uncertain: 0,
    rejected: 0, needsReview: 0, ingressWriteFailed: false, catchUpTruncated: false, number: null, pairing: [], settings };
  const waLinked = { ...waIdle, state: "connected", linked: true, enabled: true, number: "15550001111" };
  const answerWith = (answer: () => unknown) => {
    fixture.answer = async (path) => { if (path === "/api/whatsapp/status") { const next = answer(); if (next instanceof Error) throw next; return next; } return {}; };
  };
  it.each([
    ["an older home that sends no cloud flag", () => waIdle],
    ["no status at all (a 503)", () => failure(503)],
  ] as const)("Opus 1: %s gets the place-only Cloud words, and never the backups promise it may not keep", async (_name, answer) => {
    answerWith(answer);
    mount(h(WhatsAppSettings)); await settle(); await settle();
    expect(text()).toContain(WA.how);
    expect(text()).not.toContain("left out of its backups");
    expect(text()).not.toContain(WA.phoneCleanup);
    expect(text()).not.toContain("this computer");
  });
  it.each([
    ["an older home that sends no cloud flag", () => waIdle],
    ["no status at all (a 503)", () => failure(503)],
  ] as const)("Opus 1216 9 / Astra 1216 3: %s keeps the two sentences true on every home (services, no broadcasting)", async (_name, answer) => {
    answerWith(answer);
    mount(h(WhatsAppSettings)); await settle(); await settle();
    expect(text()).toContain(WA.localGeneric);
    expect(text()).not.toContain("left out of its backups");
  });
  it("Opus 1 and Low 6: a home that says it is a Cloud home (cloud: true) gets the storage line and the phone clause", async () => {
    answerWith(() => ({ ...waIdle, cloud: true }));
    mount(h(WhatsAppSettings)); await settle(); await settle();
    expect(text()).toContain(WA.how);
    expect(text()).toContain(WA.local);
    expect(text()).toContain(WA.phoneCleanup);
    expect(text()).not.toContain("this computer");
  });
  it.each([
    ["an older home that sends no cloud flag", waLinked],
    ["a home with the cloud flag", { ...waLinked, cloud: true }],
  ] as const)("Opus Low 6: the unlink confirm names the Cloud home: %s", async (_name, linked) => {
    answerWith(() => linked);
    mount(h(WhatsAppSettings)); await settle(); await settle();
    await press("Unlink");
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain(WA.unlinkConfirm);
    expect(text()).not.toContain("this computer");
  });
  it.each([
    ["an older home that sends no cloud flag", {}],
    ["a home with the cloud flag", { cloud: true }],
  ] as const)("Opus M2: a home bringing its saved link back (verifying) reads as checking, never status unavailable: %s", async (_name, extra) => {
    answerWith(() => ({ ...waLinked, ...extra, state: "verifying", enabled: false }));
    mount(h(WhatsAppSettings)); await settle(); await settle();
    expect(document.querySelector('[role="status"]')!.textContent).toBe(WA.checking);
    expect(roleText("alert")).not.toContain(WA.statusFailed);
    expect(button("Unlink"), "a linked number can still be unlinked").not.toBeNull();
  });
  it("an unreadable saved link names the Cloud home", async () => {
    answerWith(() => ({ ...waIdle, state: "blocked", blockedReason: "auth-unreadable" }));
    mount(h(WhatsAppSettings)); await settle(); await settle();
    expect(text()).toContain("cannot be opened on your Cloud home");
    expect(text()).not.toContain("this computer");
  });
  it("the desktop window keeps its own words", async () => {
    fixture.cloud = false;
    answerWith(() => waIdle);
    mount(h(WhatsAppSettings)); await settle(); await settle();
    expect(text()).toContain("from this computer, using your own number");
    expect(text()).toContain(WA.deskLocal);
    expect(text()).not.toContain("your Cloud home");
  });
  // chanrender1 item 2: the service sends "verifying" on this computer too (server/channels/whatsapp/service.ts resume()).
  it("Desktop: a saved link being brought back (verifying) reads as checking, never status unavailable, in Desktop words", async () => {
    fixture.cloud = false;
    answerWith(() => ({ ...waLinked, state: "verifying", enabled: false }));
    mount(h(WhatsAppSettings)); await settle(); await settle();
    expect(document.querySelector('[role="status"]')!.textContent).toBe(WA.checking);
    expect(roleText("alert")).not.toContain(WA.statusFailed);
    expect(button("Unlink"), "a linked number can still be unlinked").not.toBeNull();
    expect(text()).toContain(WA.deskLocal);
    expect(text()).not.toContain("your Cloud home");
  });
  it("Desktop otherwise unchanged: a state the card does not know is still status unavailable", async () => {
    fixture.cloud = false;
    answerWith(() => ({ ...waLinked, state: "rebooting" }));
    mount(h(WhatsAppSettings)); await settle(); await settle();
    expect(roleText("alert")).toContain(WA.statusFailed);
    expect(button("Unlink")).toBeNull();
  });
});

describe("Opus M3: Telegram in a paired Cloud window", () => {
  const tgIdle = { configured: false, enabled: false, paired: false, connecting: false, pending: 0, uncertain: 0 };
  const TG = {
    storeCloud: "Your token will be stored encrypted on your Cloud home and will not be shown again here.",
    savedCloud: "Your token is saved securely on your Cloud home. You do not need to enter it again.",
    storeDesk: "Your token will be stored encrypted on this computer and will not be shown again here.",
    savedDesk: "Your token is saved securely on this computer. You do not need to enter it again.",
  };
  const answerWith = (status: object) => { fixture.answer = async (path) => path === "/api/telegram/status" ? status : {}; };
  const telegramPosts = () => fixture.calls.filter((call) => call.method === "POST").map((call) => call.path);
  const revokePath = "/api/telegram/revoke";
  const pairPath = "/api/telegram/pair";
  function expiredCodeHome(failedReads = 0, pairedElsewhere = false) {
    let revoked = false;
    fixture.answer = async (path) => {
      if (path === "/api/telegram/status") {
        if (!revoked) return { ...tgIdle, configured: true, requiresRevoke: true, pairingExpired: true };
        if (failedReads-- > 0) throw failure(503, { error: "unavailable" });
        return { ...tgIdle, configured: true, paired: pairedElsewhere };
      }
      if (path === revokePath) { revoked = true; return {}; }
      if (path === pairPath) return { code: "fixturecode2", expiresAt: Date.now() + 60_000 };
      throw new Error("Unexpected Telegram request");
    };
  }
  const TelegramCard = TelegramSettings as (props: { mode?: "simple" | "advanced" }) => ReturnType<typeof TelegramSettings>;
  it.each([undefined, "simple", "advanced"] as const)("Cloud expired pairing uses one confirmation per press (%s)", async (mode) => {
    expiredCodeHome();
    mount(h(TelegramCard, { mode })); await settle(); await settle();
    await press("Create new pairing code");
    expect(telegramPosts()).toEqual([revokePath]);
    await press("Pair with Chief");
    expect(telegramPosts()).toEqual([revokePath, pairPath]);
    expect(text()).toContain("/pair fixturecode2");
  });
  it.each([undefined, "simple", "advanced"] as const)("Cloud Revoke checks stale status without revoking a newer pairing (%s)", async (mode) => {
    expiredCodeHome(2, true);
    mount(h(TelegramCard, { mode })); await settle(); await settle();
    await press("Revoke");
    await press("Revoke");
    expect(telegramPosts()).toEqual([revokePath]);
    await press("Revoke");
    expect(telegramPosts()).toEqual([revokePath]);
    if (mode === "simple") await press("Manage");
    await press("Revoke");
    expect(telegramPosts()).toEqual([revokePath, revokePath]);
  });
  it("Cloud pairing after an answered revoke checks stale status before pairing", async () => {
    expiredCodeHome(2);
    mount(h(TelegramSettings)); await settle(); await settle();
    await press("Revoke");
    await press("Create new pairing code");
    expect(telegramPosts()).toEqual([revokePath]);
    await press("Create new pairing code");
    expect(telegramPosts()).toEqual([revokePath, pairPath]);
    expect(text()).toContain("/pair fixturecode2");
  });
  it("Desktop still replaces an expired pairing in one press", async () => {
    fixture.cloud = false;
    expiredCodeHome();
    mount(h(TelegramSettings)); await settle(); await settle();
    await press("Create new pairing code");
    expect(telegramPosts()).toEqual([revokePath, pairPath]);
    expect(text()).toContain("/pair fixturecode2");
  });
  it.each([
    ["no token yet", tgIdle, TG.storeCloud],
    ["a saved token", { ...tgIdle, configured: true }, TG.savedCloud],
  ] as const)("says \"your Cloud home\", never \"this computer\": %s", async (_name, status, line) => {
    answerWith(status);
    mount(h(TelegramSettings)); await settle(); await settle();
    expect(text()).toContain(line);
    expect(text()).not.toContain("this computer");
  });
  it("a token goes to the Cloud home once, never to this computer's credential bridge", async () => {
    answerWith(tgIdle);
    mount(h(TelegramSettings)); await settle(); await settle();
    const field = document.querySelector<HTMLInputElement>('input[data-setting-control="telegram-settings-title"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, BOT); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await press("Save token");
    expect(setCredential).not.toHaveBeenCalled();
    expect(fixture.calls.filter((call) => call.path === "/api/config" && call.method === "PUT").map((call) => JSON.parse(call.body!))).toEqual([{ telegram: { botToken: BOT } }]);
    noSecretLeft(BOT);
  });
  // chanrender1 item 1: a failed token write in the Cloud window says what happened in the fixed Cloud sentences (MAIN-RULING 18:15Z).
  const setupFailed = "Telegram setup could not be completed. Check the token and connection, then refresh or try again.";
  const tgHome = (status: object, put: () => unknown) => {
    fixture.answer = async (path, init) => {
      if (path === "/api/telegram/status") return status;
      if (path === "/api/config" && init?.method === "PUT") { const next = put(); if (next instanceof Error) throw next; return next; }
      return {};
    };
  };
  const puts = () => fixture.calls.filter((call) => call.path === "/api/config" && call.method === "PUT");
  async function saveTokenWith(put: () => unknown) {
    tgHome(tgIdle, put);
    mount(h(TelegramSettings)); await settle(); await settle();
    const field = document.querySelector<HTMLInputElement>('input[data-setting-control="telegram-settings-title"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, BOT); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await press("Save token");
    expect(puts(), "one PUT, never replayed").toHaveLength(1);
    expect(setCredential).not.toHaveBeenCalled();
    // As the Slack and Discord Cloud saves: the field clears as the one request goes, so no outcome leaves the token on the page.
    expect(document.querySelector<HTMLInputElement>('input[data-setting-control="telegram-settings-title"]')!.value).toBe("");
    noSecretLeft(BOT);
  }
  it.each([
    ["the owner cancelled the confirmation (step-up required)", { error: "step-up required" }],
    ["main refused the confirmation (step-up-refused)", { error: "This can't be confirmed", code: "step-up-refused" }],
  ] as const)("Cloud save: %s says nothing changed, as a status, never the setup failure", async (_name, body) => {
    await saveTokenWith(() => failure(403, body));
    expect(roleText("status")).toContain(CHANNEL_CLOUD_COPY.cancelled);
    expect(roleText("alert")).not.toContain(setupFailed);
    expect(text()).not.toContain(setupFailed);
  });
  it.each([
    ["no answer at all", undefined],
    ["the proxy could not reach the home (502)", 502],
    ["the home went away (503)", 503],
    ["a server error after the write (500)", 500],
    ["the window's session lapsed (401)", 401],
  ] as const)("Cloud save: a lost answer (%s) is unconfirmed, with a real Refresh status control", async (_name, code) => {
    await saveTokenWith(() => failure(code, code ? { error: "cloud home unreachable" } : undefined));
    expect(roleText("alert")).toContain(CHANNEL_CLOUD_COPY.credentialsUnconfirmed);
    expect(text()).not.toContain(setupFailed);
    expect(roleText("status")).not.toContain("Token saved. Pairing has not started.");
    expect(button("Refresh status")).not.toBeNull();
  });
  it("Cloud save: a refusal from the home keeps the card's own token sentence (the Cloud one speaks of tokens; MAIN-PENDING)", async () => {
    await saveTokenWith(() => failure(400, { error: `bad token ${BOT}` }));
    expect(roleText("alert")).toContain(setupFailed);
    expect(roleText("alert")).not.toContain(CHANNEL_CLOUD_COPY.credentialsRejected);
  });
  it("Cloud clear: the owner cancelling the confirmation says nothing changed", async () => {
    tgHome({ ...tgIdle, configured: true }, () => failure(403, { error: "step-up required" }));
    mount(h(TelegramSettings)); await settle(); await settle();
    await press("Clear saved token");
    expect(puts().map((call) => JSON.parse(call.body!))).toEqual([{ telegram: { botToken: "" } }]);
    expect(setCredential).not.toHaveBeenCalled();
    expect(roleText("status")).toContain(CHANNEL_CLOUD_COPY.cancelled);
    expect(text()).not.toContain(setupFailed);
  });
  it("Desktop unchanged: a failed save through the bridge keeps the setup failure sentence", async () => {
    fixture.cloud = false;
    setCredential.mockRejectedValue(failure(403, { error: "step-up required" }));
    tgHome(tgIdle, () => ({}));
    mount(h(TelegramSettings)); await settle(); await settle();
    const field = document.querySelector<HTMLInputElement>('input[data-setting-control="telegram-settings-title"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, BOT); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await press("Save token");
    expect(setCredential).toHaveBeenCalledTimes(1);
    expect(puts()).toHaveLength(0);
    expect(roleText("alert")).toContain(setupFailed);
    expect(field.value, "this computer keeps the typed token after a failed save, as before").toBe(BOT);
    expect(text()).not.toContain(CHANNEL_CLOUD_COPY.cancelled);
  });
  it("Desktop unchanged: without the bridge a refused PUT keeps the setup failure sentence", async () => {
    fixture.cloud = false;
    delete (window as unknown as { muragebox?: object }).muragebox;
    tgHome(tgIdle, () => failure(403, { error: "step-up required" }));
    mount(h(TelegramSettings)); await settle(); await settle();
    const field = document.querySelector<HTMLInputElement>('input[data-setting-control="telegram-settings-title"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, BOT); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await press("Save token");
    expect(puts()).toHaveLength(1);
    expect(roleText("alert")).toContain(setupFailed);
    expect(text()).not.toContain(CHANNEL_CLOUD_COPY.cancelled);
  });
  // Opus 1216 M8: the home asks the owner to confirm each pairing and revoke call too, so a Cloud Save stops after the token.
  async function saveThenPairingPlan(cloud: boolean) {
    fixture.cloud = cloud;
    let saved = false;
    fixture.answer = async (path, init) => {
      if (path === "/api/telegram/status") return saved ? { ...tgIdle, configured: true } : tgIdle;
      if (path === "/api/config" && init?.method === "PUT") { saved = true; return {}; }
      if (path === "/api/telegram/pair") return { code: "fixturecode1", expiresAt: Date.now() + 600_000 };
      return {};
    };
    if (!cloud) setCredential.mockImplementation(async () => { saved = true; return {}; });
    mount(h(TelegramSettings)); await settle(); await settle();
    const field = document.querySelector<HTMLInputElement>('input[data-setting-control="telegram-settings-title"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, BOT); field.dispatchEvent(new Event("input", { bubbles: true })); });
    await press("Save token");
    return fixture.calls.filter((call) => call.method === "POST").map((call) => call.path);
  }
  it("Opus 1216 M8: a Cloud Save sends the token and nothing else the owner must confirm; pairing waits for its own press", async () => {
    const posts = await saveThenPairingPlan(true);
    expect(posts, "no pairing or revoke call after the Save").toEqual([]);
    expect(puts()).toHaveLength(1);
    expect(roleText("status")).toContain("Token saved. Pairing has not started.");
    expect(button("Pair with Chief"), "the owner pairs with one press").not.toBeNull();
    await press("Pair with Chief");
    expect(fixture.calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/telegram/pair"]);
  });
  it("Desktop unchanged: a first Save still goes straight to a pairing code", async () => {
    const posts = await saveThenPairingPlan(false);
    expect(setCredential).toHaveBeenCalledTimes(1);
    expect(posts).toEqual(["/api/telegram/pair"]);
    expect(text()).toContain("/pair fixturecode1");
  });
  it.each([
    ["no token yet", tgIdle, TG.storeDesk],
    ["a saved token", { ...tgIdle, configured: true }, TG.savedDesk],
  ] as const)("this computer's window keeps its own words and its bridge: %s", async (_name, status, line) => {
    fixture.cloud = false;
    answerWith(status);
    mount(h(TelegramSettings)); await settle(); await settle();
    expect(text()).toContain(line);
    expect(text()).not.toContain("your Cloud home");
  });
});
