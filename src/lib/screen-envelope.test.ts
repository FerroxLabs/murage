// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildFeedbackRequest,
  buildScreenEnvelope,
  checkFeedbackRequest,
  checkScreenEnvelope,
  ENVELOPE_LIMITS,
  envelopeForScreen,
  FEEDBACK_CHOICE_WORDS,
  FEEDBACK_CHOICES,
  FEEDBACK_FIXED,
  feedbackEnvelopeForScreen,
  FEEDBACK_REQUEST_FIELDS,
  feedbackSurface,
  isFeedbackChoice,
  REMOVED,
  resolveHelpScreen,
  scrubSecrets,
  type HelpScreenInput,
} from "./screen-envelope";
import { hx } from "@/components/help/help-copy";
import { en } from "@/locales";
import { SCREENS } from "./screens-index";

const schema = JSON.parse(readFileSync(fileURLToPath(new URL("../../shared/screen-envelope.schema.json", import.meta.url)), "utf8"));
const FAKE_KEYS = ["sk-ant-FAKEFAKEFAKEFAKEFAKE1234", "ghp_FAKEFAKEFAKEFAKEFAKEFAKE1", "AKIAFAKEFAKEFAKE1234", "xoxb-FAKE-FAKE-FAKE-FAKE-FAKE-1"]; // secret-scan: fixture

describe("screen envelope", () => {
  it("a chat screen with a draft and a key on screen produces an envelope without either", () => {
    const draft = "my draft about the merger, password=hunter2hunter2";
    // What a careless caller might hand over: the whole state, transcript and draft included.
    const careless = {
      activeView: "chat",
      bot: { id: "bot-1", name: "Nova" },
      connected: true,
      drafts: { "bot-1": draft },
      messages: [{ text: `here is my key ${FAKE_KEYS[0]}` }],
      config: { apiKey: FAKE_KEYS[1] },
    } as unknown as HelpScreenInput;
    const envelope = envelopeForScreen(resolveHelpScreen(careless), hx);
    const wire = JSON.stringify(envelope);
    expect(wire).not.toContain("merger");
    expect(wire).not.toContain("hunter2");
    for (const key of FAKE_KEYS) expect(wire).not.toContain(key);
    expect(envelope.screen).toBe("chat:bot-1");
    expect(envelope.title).toBe("Nova");
    expect(envelope.state).toEqual({ botId: "bot-1" });
    expect(envelope.controls.map((c) => c.address)).toEqual(["murage://bots/bot-1/settings/permissions", "murage://bots/bot-1/settings"]);
    expect(checkScreenEnvelope(envelope)).toBeNull();
  });

  it("scrubs a key out of a bot name used as the title", () => {
    const envelope = envelopeForScreen(resolveHelpScreen({ activeView: "chat", bot: { id: "b", name: `Bot ${FAKE_KEYS[2]}` } }), hx);
    expect(envelope.title).toBe(`Bot ${REMOVED}`);
  });

  it("sends a secret-shaped id as \"removed\"", () => {
    const envelope = buildScreenEnvelope({ screen: `chat:${FAKE_KEYS[0]}`, title: "x", botId: FAKE_KEYS[0], selectedCard: FAKE_KEYS[2] });
    expect(envelope.screen).toBe("removed");
    expect(envelope.state.botId).toBe("removed");
    expect(envelope.state.selectedCard).toBe("removed");
    expect(JSON.stringify(envelope)).not.toContain("FAKE");
  });

  it("names the screen from the view, overlays first", () => {
    const base: HelpScreenInput = { activeView: "chat", bot: { id: "b1", name: "Max" }, connected: true };
    expect(resolveHelpScreen({ ...base, settingsPage: "usage" }).screen).toBe("settings:usage");
    for (const settingsPage of ["subscriptions", "providers", "engines", "localModels", "whoPays"]) {
      expect(resolveHelpScreen({ ...base, settingsPage }).screen, settingsPage).toBe("settings:models");
    }
    for (const [settingsPage, help] of [["tools", "webSearch"], ["browser", "computer"], ["remote", "companion"], ["mcp", "connections"], ["repair", "about"]]) {
      expect(resolveHelpScreen({ ...base, settingsPage }).screen, settingsPage).toBe(`settings:${help}`);
    }
    expect(resolveHelpScreen({ ...base, settingsPage: "nope" }).screen).toBe("settings:general");
    expect(resolveHelpScreen({ ...base, botSettingsOpen: true }).screen).toBe("bot:b1");
    expect(resolveHelpScreen({ ...base, pluginsOpen: true }).screen).toBe("apps");
    expect(resolveHelpScreen({ ...base, activeView: "all-chats" }).screen).toBe("chats");
    expect(resolveHelpScreen({ ...base, activeView: "team-map" }).screen).toBe("map");
    expect(resolveHelpScreen({ ...base, activeView: "routines" }).screen).toBe("routines");
    expect(resolveHelpScreen({ ...base, group: { id: "g1", name: "Launch" }, bot: null }).screen).toBe("group:g1");
    expect(resolveHelpScreen({ ...base, noEngines: true }).screen).toBe("no-engines");
    const first = resolveHelpScreen({ ...base, firstRun: { next: "flux", chiefBotId: "b1", blocked: ["chat"] } });
    expect(first.screen).toBe("first-run:flux");
    expect(first.gates.map((g) => g.id)).toEqual(["first-run:chat"]);
    expect(resolveHelpScreen({ ...base, firstRun: { next: "flux", chiefBotId: "other", blocked: [] } }).screen).toBe("chat:b1");
    expect(resolveHelpScreen({ ...base, connected: false }).gates.map((g) => g.id)).toEqual(["offline"]);
  });

  it("drops anything that does not fit the allowlist instead of sending it", () => {
    const envelope = buildScreenEnvelope({
      screen: "chat:bot 1 with spaces",
      title: "x".repeat(500),
      botId: "has spaces",
      openFolds: ["advanced", "not ok!"],
      selectedCard: "card:123",
      gates: [{ id: "engine", reason: "No engine" }, { id: "bad id!", reason: "x" }],
      controls: [{ id: "level", label: "Level", address: "https://evil.example" }],
    });
    expect(envelope.screen).toBe("unknown");
    expect(envelope.title.length).toBe(ENVELOPE_LIMITS.title);
    expect(envelope.state).toEqual({ openFolds: ["advanced"], selectedCard: "card:123", gates: [{ id: "engine", reason: "No engine" }] });
    expect(envelope.controls).toEqual([]);
    expect(checkScreenEnvelope(envelope)).toBeNull();
  });

  it("refuses unknown fields at every level", () => {
    const ok = { screen: "today", title: "Today", state: {}, controls: [] };
    expect(checkScreenEnvelope(ok)).toBeNull();
    expect(checkScreenEnvelope({ ...ok, messages: ["hi"] })).toMatch(/unknown field messages/);
    expect(checkScreenEnvelope({ ...ok, state: { draft: "x" } })).toMatch(/unknown field state.draft/);
    expect(checkScreenEnvelope({ ...ok, state: { gates: [{ id: "a", reason: "b", body: "c" }] } })).toMatch(/unknown field state.gates.body/);
    expect(checkScreenEnvelope({ ...ok, controls: [{ id: "a", label: "b", address: "murage://x", value: "secret" }] })).toMatch(/unknown field controls.value/);
  });

  it("matches the shared schema's fields and limits", () => {
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(["controls", "screen", "state", "title"]);
    expect(Object.keys(schema.properties.state.properties).sort()).toEqual(["botId", "gates", "openFolds", "page", "section", "selectedCard"]);
    expect(schema.properties.state.additionalProperties).toBe(false);
    expect(schema.properties.controls.items.additionalProperties).toBe(false);
    expect(schema.properties.state.properties.gates.items.additionalProperties).toBe(false);
    expect(schema.properties.screen.maxLength).toBe(ENVELOPE_LIMITS.screen);
    expect(schema.properties.title.maxLength).toBe(ENVELOPE_LIMITS.title);
    expect(schema.properties.controls.maxItems).toBe(ENVELOPE_LIMITS.controls);
    expect(schema.properties.controls.items.properties.label.maxLength).toBe(ENVELOPE_LIMITS.label);
    expect(schema.properties.state.properties.gates.items.properties.reason.maxLength).toBe(ENVELOPE_LIMITS.reason);
  });
});

describe("feedback request", () => {
  it("names the surface, never taking an unknown one for the desktop", () => {
    expect(feedbackSurface(true, false)).toBe("desktop");
    expect(feedbackSurface(false, false)).toBe("phone");
    expect(feedbackSurface(undefined, false)).toBe("phone");
    expect(feedbackSurface(true, true)).toBe("cloud");
  });

  const envelope = envelopeForScreen(resolveHelpScreen({ activeView: "routines", connected: true }), hx);

  it("carries only the envelope, the choice's fixed sentence, the surface and the time", () => {
    const request = buildFeedbackRequest({ envelope, choice: "cant-find", surface: "desktop", now: new Date("2026-11-02T12:00:00Z") });
    expect(Object.keys(request).sort()).toEqual([...FEEDBACK_REQUEST_FIELDS].sort());
    expect(request.words).toBe("I couldn't find something on this screen.");
    expect(request.createdAt).toBe("2026-11-02T12:00:00.000Z");
    expect(checkFeedbackRequest(request)).toBeNull();
  });

  it("sends only a fixed sentence per choice, never text the owner typed (1.0.12)", () => {
    expect([...FEEDBACK_CHOICES]).toEqual(["complicated", "cant-do", "cant-find"]);
    for (const choice of FEEDBACK_CHOICES) {
      const request = buildFeedbackRequest({ envelope, choice, surface: "phone", now: new Date() });
      expect(request.words).toBe(FEEDBACK_CHOICE_WORDS[choice]);
      expect(checkFeedbackRequest(request)).toBeNull();
    }
    expect(isFeedbackChoice("cant-do")).toBe(true);
    for (const bad of ["", "other", "My key is sk-ant-FAKEFAKEFAKEFAKEFAKE1234", "__proto__", "constructor", 1, null]) { // secret-scan: fixture
      expect(isFeedbackChoice(bad)).toBe(false);
      expect(() => buildFeedbackRequest({ envelope, choice: bad as never, surface: "desktop", now: new Date() })).toThrow(/unknown feedback choice/);
    }
    expect(Object.isFrozen(FEEDBACK_CHOICE_WORDS)).toBe(true);
  });

  it("refuses a request with an unknown field, owner words or a bad surface", () => {
    const request = buildFeedbackRequest({ envelope, choice: "complicated", surface: "cloud", now: new Date() });
    expect(checkFeedbackRequest({ ...request, messages: "the whole chat" })).toMatch(/unknown field messages/);
    expect(checkFeedbackRequest({ ...request, replyEmail: "a@b.c" })).toMatch(/unknown field replyEmail/);
    expect(checkFeedbackRequest({ ...request, words: "  " })).toBe("words");
    expect(checkFeedbackRequest({ ...request, words: "I typed this myself" })).toBe("words");
    expect(checkFeedbackRequest({ ...request, words: `${request.words} ` })).toBe("words");
    expect(checkFeedbackRequest({ ...request, words: "x".repeat(2001) })).toBe("words");
    expect(checkFeedbackRequest({ ...request, surface: "laptop" })).toBe("surface");
  });

  it("still scrubs secret shapes out of envelope text", () => {
    expect(scrubSecrets("Authorization: Bearer abcdefghijklmnop1234")).not.toContain("abcdefghijklmnop1234");
    expect(scrubSecrets("password: hunter2hunter2")).toBe(`password: ${REMOVED}`);
    expect(scrubSecrets("the token box was confusing")).toBe("the token box was confusing");
  });

  it("scrubs GitLab and Slack app tokens, as server/redact.ts does", () => {
    const tail = "abcdefghijklmnopqrstuvwxyz";
    for (const token of [`${"glp" + "at-"}${tail}`, `${"gld" + "t-"}${tail}`, `${"glr" + "tr-"}${tail}`, `${"xa" + "pp-"}1-A0123456789-${tail}`]) {
      expect(scrubSecrets(`see ${token} here`), token).toBe(`see ${REMOVED} here`);
    }
  });

  it("removes a whole credential, tail included, when a token shape sits inside it", () => {
    const tail = "abcdefghijklmnopqrst";
    const cases: Array<[string, string]> = [
      [`Authorization: Bearer ${"glp" + "at-"}${tail}/private-tail`, `Authorization: Bearer ${REMOVED}`],
      [`api_key=${"sk" + "-"}${tail}.private-tail`, `api_key=${REMOVED}`],
    ];
    for (const [input, expected] of cases) {
      expect(scrubSecrets(input), input).toBe(expected);
      expect(scrubSecrets(expected), `idempotent: ${input}`).toBe(expected);
      expect(scrubSecrets(input)).not.toContain("private-tail");
      expect(scrubSecrets(input)).not.toContain("glp" + "at-");
    }
  });

  it("removes a private-key block whole when a key=value name sits in front of it (PEM runs first)", () => {
    const begin = "-----BEGIN " + "PRIVATE KEY-----", end = "-----END " + "PRIVATE KEY-----";
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ";
    for (const input of [`private_key=${begin}\n${body}\n${end}`, `private_key: ${begin}${body}${end} after`, `secret=${begin}\n${body}`]) {
      const out = scrubSecrets(input);
      expect(out, input).not.toContain(body);
      expect(out, input).not.toContain("PRIVATE KEY");
      expect(scrubSecrets(out), `idempotent: ${input}`).toBe(out);
    }
    expect(scrubSecrets(`private_key: ${begin}${body}${end} after`)).toBe(`private_key: ${REMOVED} after`);
  });

  it("removes SendGrid keys and PyPI tokens, and leaves look-alikes readable (SENDGRID-PYPI-MASK)", () => {
    // Assembled at runtime so no scanner reads a fixture as a live key.
    const sendgrid = "S" + "G." + "aB3dE5fG7hI9jK1lM3nO5p" + "." + "qR7sT9uV1wX3yZ5aB7cD9eF1gH3iJ5kL7mN9oP1q_-Z";
    const pypi = "py" + "pi-AgE" + "IcHlwaS5vcmc".repeat(7) + "AbCdEf";
    expect(sendgrid.length).toBe(69);
    expect(scrubSecrets(`send with ${sendgrid} now`)).toBe(`send with ${REMOVED} now`);
    expect(scrubSecrets(`upload with ${pypi}`)).toBe(`upload with ${REMOVED}`);
    const nested = "S" + "G." + "s" + "k-" + "a".repeat(19) + "." + "b".repeat(43);
    expect(scrubSecrets(nested)).toBe(REMOVED);
    for (const ordinary of ["SG.example.com", "S" + "G." + "a".repeat(22) + "." + "b".repeat(20), sendgrid + "x" /* a 44th secret char is not a key */, "py" + "pi-AgE" + "a".repeat(40)]) {
      expect(scrubSecrets(ordinary), ordinary).toBe(ordinary);
    }
  });
});

describe("feedback envelope: fixed tables only (1.0.12)", () => {
  const HOSTILE = "Nova TOKEN=a password: \"x\" 123-45-6789"; // secret-scan: fixture
  const bot = { id: "bot-secret-id", name: HOSTILE };
  const group = { id: "group-secret-id", name: HOSTILE };
  const englishValues = new Set(Object.values(en as Record<string, string>));
  const inputs: HelpScreenInput[] = [
    { activeView: "chat", bot, connected: false, noEngines: true },
    { activeView: "chat", bot, group, enginesOff: true },
    { activeView: "chat", bot, botSettingsOpen: true },
    { activeView: "chat", bot, computerOpen: true },
    { activeView: "chat", bot, inspectorOpen: true },
    { activeView: "chat", pluginsOpen: true },
    { activeView: "all-chats" }, { activeView: "team-map" }, { activeView: "routines" }, { activeView: "skill-recorder" },
    { activeView: "chat", noEngines: true },
    { activeView: "chat", bot, firstRun: { next: "detect", chiefBotId: bot.id, blocked: ["flux", "chat"] } },
    { activeView: "chat", bot, firstRun: { next: "not-a-step", blocked: [] } },
    { activeView: "chat", settingsPage: "general" },
    { activeView: "chat", settingsPage: "no-such-page" },
    { activeView: "chat" },
  ];
  // Every screen the index knows, with every gate the panel can name.
  const allGates = [...FEEDBACK_FIXED.gates.keys()].map((id) => ({ id, reasonKey: "ux.l4a.gate.offline" }));
  const screens = [
    ...inputs.map((input) => resolveHelpScreen(input)),
    ...SCREENS.map((entry) => ({ key: entry.key, page: undefined, gates: allGates })),
    { key: "not-in-the-index", page: undefined, gates: [{ id: "made-up", reasonKey: "x" }] },
  ];

  it("every free-text field of every screen's request is a member of the fixed tables", () => {
    expect(screens.length).toBeGreaterThan(SCREENS.length);
    for (const screen of screens) for (const choice of FEEDBACK_CHOICES) {
      const request = buildFeedbackRequest({ envelope: feedbackEnvelopeForScreen(screen), choice, surface: "desktop", now: new Date() });
      const where = `${screen.key}/${choice}`;
      expect(checkFeedbackRequest(request), where).toBeNull();
      expect(FEEDBACK_FIXED.screens.has(request.screen), where).toBe(true);
      expect(request.title, where).toBe(FEEDBACK_FIXED.titles.get(request.screen));
      expect(Object.keys(request.state).every((key) => key === "page" || key === "gates"), where).toBe(true);
      if (request.state.page !== undefined) expect(FEEDBACK_FIXED.pages.has(request.state.page), where).toBe(true);
      for (const gate of request.state.gates ?? []) {
        expect(gate.reason, where).toBe(FEEDBACK_FIXED.gates.get(gate.id));
        expect(englishValues.has(gate.reason), where).toBe(true);
      }
      for (const control of request.controls) {
        expect(FEEDBACK_FIXED.controls.get(control.id), where).toEqual({ label: control.label, address: control.address });
        expect(englishValues.has(control.label), where).toBe(true);
        expect(control.address, where).toMatch(/^murage:\/\/[A-Za-z0-9_./:?=&-]+$/);
      }
      expect(request.words, where).toBe(FEEDBACK_CHOICE_WORDS[choice]);
      const wire = JSON.stringify(request);
      for (const owned of ["Nova", "TOKEN=a", "\"x\"", "123-45-6789", "secret-id"]) expect(wire, where).not.toContain(owned);
    }
  });

  it("the fixed tables hold only shipped words: titles are English copy with a fixed word for {name}", () => {
    for (const title of FEEDBACK_FIXED.titles.values()) {
      expect(title).not.toMatch(/[{}<>]/);
      expect(title.length).toBeGreaterThan(0);
      expect(title.length).toBeLessThanOrEqual(ENVELOPE_LIMITS.title);
    }
    expect(FEEDBACK_FIXED.titles.get("chat")).toBe("Chat");
    expect(FEEDBACK_FIXED.titles.get("group")).toBe("Group chat");
    expect(FEEDBACK_FIXED.titles.get("bot")).toBe("Bot settings");
    for (const { address } of FEEDBACK_FIXED.controls.values()) expect(address).not.toMatch(/[<>]/);
  });

  it("refuses a request whose text is not from the fixed tables", () => {
    const fixed = buildFeedbackRequest({ envelope: feedbackEnvelopeForScreen(resolveHelpScreen({ activeView: "chat", bot })), choice: "complicated", surface: "desktop", now: new Date() });
    expect(checkFeedbackRequest(fixed)).toBeNull();
    expect(fixed.screen).toBe("chat");
    expect(checkFeedbackRequest({ ...fixed, title: "Nova" })).toBe("title");
    expect(checkFeedbackRequest({ ...fixed, screen: "chat:bot-secret-id" })).toBe("screen");
    expect(checkFeedbackRequest({ ...fixed, state: { botId: "bot-secret-id" } })).toBe("state.botId");
    expect(checkFeedbackRequest({ ...fixed, state: { gates: [{ id: "offline", reason: "typed" }] } })).toBe("state.gates");
    expect(checkFeedbackRequest({ ...fixed, state: { page: "made-up" } })).toBe("state.page");
    expect(checkFeedbackRequest({ ...fixed, controls: [{ id: "new-bot", label: "typed", address: "murage://new/bot" }] })).toBe("controls");
    // The display envelope (names filled in) is never a valid feedback envelope.
    const named = envelopeForScreen(resolveHelpScreen({ activeView: "chat", bot }), hx);
    expect(checkFeedbackRequest(buildFeedbackRequest({ envelope: named, choice: "cant-do", surface: "desktop", now: new Date() }))).not.toBeNull();
  });
});
