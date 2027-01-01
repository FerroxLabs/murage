// Bot Settings' approval default: Ask, Auto or Full access for new
// conversations, and Full access's two extras beside it. The server enforces
// every rule (server/full-access-options-api.test.ts); this pins what the
// owner sees and which request each choice makes.
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { localeChoices } from "@/locales";

import { BotPermissionDefault, FULL_ACCESS_CHANNEL_OPTION, FULL_ACCESS_SETUP_OPTION, NO_LIMITS_TERMS_NOTE } from "./BotPermissionDefault";
import { PERMISSION_MODES } from "./PermissionModes";
import { defaultModeStep } from "@/lib/permission-mode";
import { autoVerdict, type AutoApprover, type AutoContext } from "../../server/auto-approve.ts";
import { classifyStopLine } from "../../server/stop-line.ts";
import * as card from "./BotPermissionDefault";

type Shown = Parameters<typeof BotPermissionDefault>[0]["bot"];
const render = (bot: Shown, onThisComputer = false, desktop?: boolean) =>
  renderToStaticMarkup(createElement(BotPermissionDefault, { bot, onThisComputer, desktop, onChoose: () => {}, onOption: () => {} }));
const radio = (markup: string, label: string) => {
  const end = markup.indexOf(`>${label}<`);
  expect(end, `no "${label}" radio`).toBeGreaterThan(-1);
  return markup.slice(markup.lastIndexOf("<button", end), end + 1);
};
/** One level's row: its radio button, label and sentence. */
const levelRow = (markup: string, mode: string) => {
  const at = markup.indexOf(`data-level-option="${mode}"`);
  expect(at, `no ${mode} row`).toBeGreaterThan(-1);
  const start = markup.lastIndexOf("<button", at);
  return markup.slice(start, markup.indexOf("</button>", start)).replace(/&#x27;/g, "'");
};
const levelDetail = (markup: string, mode: string) => {
  const at = markup.indexOf(`data-level-detail="${mode}"`);
  expect(at, `no ${mode} detail`).toBeGreaterThan(-1);
  return markup.slice(at, markup.indexOf("</div>", at)).replace(/&#x27;/g, "'");
};
type Node = { type: unknown; props: Record<string, unknown> & { children?: ReactNode } };
const nodes = (root: ReactNode): Node[] => {
  if (Array.isArray(root)) return root.flatMap(nodes);
  if (!isValidElement(root)) return [];
  const node = root as unknown as Node;
  return [node, ...nodes(node.props.children)];
};
const pressed = (markup: string) =>
  [...markup.matchAll(/<button[^>]*role="radio"[^>]*aria-checked="true"[^>]*>([^<]*)</g)].map((match) => match[1]);
const option = (markup: string, label: string) => {
  const at = markup.indexOf(label);
  expect(at, `no "${label}"`).toBeGreaterThan(-1);
  const start = markup.lastIndexOf("<button", markup.indexOf('role="switch"', at));
  return markup.slice(start, markup.indexOf(">", start) + 1);
};

describe("Bot Settings approval default", () => {
  it("a No limits bot on the desktop shows one line with Review until the new terms are accepted", () => {
    const at = (bot: Shown, desktop: boolean | undefined, termsPending: boolean) =>
      renderToStaticMarkup(createElement(BotPermissionDefault, { bot, onThisComputer: false, desktop, termsPending, onReviewTerms: () => {}, onChoose: () => {}, onOption: () => {} }));
    const unlimited = { autoApprove: true, fullAccess: true, noLimits: true } as Shown;
    expect(at(unlimited, true, true)).toContain(NO_LIMITS_TERMS_NOTE);
    expect(at(unlimited, true, true)).toContain(">Review<");
    expect(at(unlimited, true, false)).not.toContain(NO_LIMITS_TERMS_NOTE);
    expect(at(unlimited, false, true)).not.toContain(NO_LIMITS_TERMS_NOTE);
    expect(at({ autoApprove: true, fullAccess: true } as Shown, true, true)).not.toContain(NO_LIMITS_TERMS_NOTE);
  });

  it("the new terms bring the No limits warning back on a bot that confirmed the older one", () => {
    const acknowledged = { autoApprove: true, fullAccess: true, noLimitsAcknowledgedAt: 1 };
    expect(defaultModeStep(acknowledged, "unlimited", false)).toMatchObject({ kind: "patch" });
    expect(defaultModeStep(acknowledged, "unlimited", false, true)).toEqual({ kind: "no-limits-warning", onThisComputer: false });
    expect(defaultModeStep(acknowledged, "full", false, true).kind).not.toBe("no-limits-warning");
  });

  // CHANGED EXPECTATION (SETTINGSLEVELS-1028, owner-approved picture 11-bot): four rows in view under Ask, Auto, Full
  // access and No limits, nothing under Advanced. The stored levels and the pressed-level rule are unchanged.
  it("keeps the four levels in view as four rows with their sentences, the current default pressed", () => {
    expect(pressed(render({ autoApprove: false }))).toEqual(["Ask"]);
    expect(pressed(render({ autoApprove: true, fullAccess: false }))).toEqual(["Auto"]);
    expect(pressed(render({ autoApprove: true, fullAccess: true }))).toEqual(["Full access"]);
    expect(pressed(render({ autoApprove: true, fullAccess: true, noLimits: true }))).toEqual(["No limits"]);
    // Full access counts only on top of Auto, as the server reads it
    expect(pressed(render({ autoApprove: false, fullAccess: true }))).toEqual(["Ask"]);
    const markup = render({ autoApprove: false });
    expect(markup.indexOf("<details")).toBeGreaterThan(markup.indexOf('data-level-option="unlimited"'));
    expect(markup).toContain(">What this means</summary>");
    expect(markup).not.toContain("Advanced");
    expect([...markup.matchAll(/data-level-option="([a-z]+)"/g)].map((match) => match[1])).toEqual(["ask", "auto", "full", "unlimited"]);
    expect(levelRow(markup, "ask")).toContain("You approve what it does.");
    expect(levelRow(markup, "auto")).toContain("May ask before paying, posting in public or deleting files outside its folder.");
    expect(levelRow(markup, "full")).toContain("Keeps going without asking.");
    expect(levelRow(markup, "unlimited")).toContain("Pauses only for signs of a wipe");
    expect(levelDetail(markup, "unlimited")).toContain("The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder.");
    expect(markup).toContain("Level for new chats");
    expect(markup).toContain("New conversations start");
  });

  it("keeps the two extra switches below the level cards, outside the group of radios", () => {
    const markup = render({ autoApprove: true, fullAccess: true });
    const unlimited = markup.indexOf('data-level-option="unlimited"');
    const endOfGroup = markup.indexOf("</button></div>", unlimited);
    expect(endOfGroup).toBeGreaterThan(unlimited);
    const switches = [...markup.matchAll(/role="switch"/g)].map((match) => match.index!);
    expect(switches).toHaveLength(2);
    for (const at of switches) {
      expect(at).toBeGreaterThan(endOfGroup);
    }
  });

  // Display only: each row hands `onChoose` the same mode as before, and that mode still stores exactly this.
  it("each of the four rows stores exactly the value it stored before, and drawing the card stores nothing", () => {
    const warned = { autoApprove: false, fullAccess: false, fullAccessAcknowledgedAt: 1, noLimitsAcknowledgedAt: 1 };
    const stored = {
      ask: { autoApprove: false, fullAccess: false },
      auto: { autoApprove: true, fullAccess: false },
      full: { autoApprove: true, fullAccess: true, noLimits: false },
      unlimited: { autoApprove: true, fullAccess: true, noLimits: true },
    } as const;
    for (const [mode, patch] of Object.entries(stored)) {
      const chosen: string[] = [];
      let options = 0;
      const bot = mode === "ask" ? { ...warned, autoApprove: true } : warned;
      const tree = BotPermissionDefault({ bot, onThisComputer: false, desktop: true, onChoose: (value) => chosen.push(value), onOption: () => { options++; } });
      expect(chosen).toEqual([]);
      const row = nodes(tree).filter((node) => node.props["data-level-option"] === mode);
      expect(row, mode).toHaveLength(1);
      (row[0]!.props.onClick as () => void)();
      expect(chosen).toEqual([mode]);
      expect(options).toBe(0);
      expect(defaultModeStep(bot, mode as keyof typeof stored, false)).toEqual({ kind: "patch", patch });
    }
    // the level already in force saves nothing
    const chosen: string[] = [];
    const tree = BotPermissionDefault({ bot: warned, onThisComputer: false, onChoose: (value) => chosen.push(value), onOption: () => {} });
    (nodes(tree).find((node) => node.props["data-level-option"] === "ask")!.props.onClick as () => void)();
    expect(chosen).toEqual([]);
  });

  it("names the open chats it would change with the true count and their level", () => {
    const title = (card as unknown as { openChatsTitle(eligible: Array<{ from: string }>, target?: string): string }).openChatsTitle;
    expect(title([{ from: "auto" }, { from: "auto" }, { from: "auto" }])).toBe("3 open chats still use Auto");
    expect(title([{ from: "ask" }])).toBe("1 open chat still uses Ask");
    expect(title([{ from: "ask" }, { from: "auto" }])).toBe("2 open chats still use a lower level");
    // toward No limits a stored row can be older than the level the chat runs at, so no level is named
    expect(title([{ from: "ask" }, { from: "ask" }, { from: "ask" }], "no-limits")).toBe("Open chats to update: 3");
  });

  it.each(localeChoices)("the $code channel refusal names the level and switch in Permissions", async ({ code }) => {
    try {
      expect(await setLocale(code)).toBe(code);
      const markup = render({ autoApprove: true, fullAccess: true, fullAccessChannelMessages: false }, true, true);
      const [level] = pressed(markup);
      expect(option(markup, FULL_ACCESS_CHANNEL_OPTION)).not.toContain(' disabled=""');
      const reply = t("channelReply.messagesOffAutomatic");
      expect(reply).toContain(level);
      expect(reply).toContain(FULL_ACCESS_CHANNEL_OPTION);
      expect(level).toBe(t("slik.levelFull"));
      expect(levelRow(markup, "full")).toContain(`aria-label="${level}"`);
      const full = PERMISSION_MODES.find(entry => entry.mode === "full");
      expect(full?.label).toBe(level);
      expect(full?.chip).toBe(level);
    } finally { await setLocale("en"); }
  });

  it("shows the two extras under Full access in plain words: channel DMs on unless turned off, setup off unless set", () => {
    const markup = render({ autoApprove: true, fullAccess: true });
    expect(FULL_ACCESS_CHANNEL_OPTION).toBe("Also skip approvals for my messages from Telegram, Slack and Discord");
    expect(FULL_ACCESS_SETUP_OPTION).toBe("Also approve setup requests: installing skills, proposing routines and trusting folders");
    // 1.0.10 (NOLIMITS-CARDS r2): the owner's own channel DMs are covered unless the owner turned the option off
    expect(option(markup, FULL_ACCESS_CHANNEL_OPTION)).toContain('aria-checked="true"');
    expect(option(render({ autoApprove: true, fullAccess: true, fullAccessChannelMessages: false }), FULL_ACCESS_CHANNEL_OPTION)).toContain('aria-checked="false"');
    expect(option(markup, FULL_ACCESS_SETUP_OPTION)).toContain('aria-checked="false"');
    expect(option(markup, FULL_ACCESS_CHANNEL_OPTION)).not.toContain(' disabled=""');
    // connecting an app cannot be approved for the owner, and says why
    expect(markup).toContain("Connecting an app still asks");
    // MAIN RULING SEAN 11-12 12:40Z guest-Ask: other people never inherit the owner level.
    expect(markup.replace(/&#x27;/g, "'")).toContain("On unless you turn it off. At No limits, your own channel messages run without asking. Other people's chats stay at Ask. Trigger links use the bot's level. Routines can run at a lower level.");
    const on = render({ autoApprove: true, fullAccess: true, fullAccessChannelMessages: true, fullAccessSetupRequests: true });
    expect(option(on, FULL_ACCESS_CHANNEL_OPTION)).toContain('aria-checked="true"');
    expect(option(on, FULL_ACCESS_SETUP_OPTION)).toContain('aria-checked="true"');
  });

  it("disables the extras with a hint when the default is not Full access", () => {
    for (const bot of [{ autoApprove: true, fullAccess: false }, { autoApprove: false }] as Shown[]) {
      const markup = render({ ...bot, fullAccessChannelMessages: true });
      expect(option(markup, FULL_ACCESS_CHANNEL_OPTION)).toContain(' disabled=""');
      expect(option(markup, FULL_ACCESS_SETUP_OPTION)).toContain(' disabled=""');
      expect(markup).toContain("Switch to Full access or No limits to change the channel setting.");
    }
  });

  it("offers Full access only on the desktop app, and says so elsewhere", () => {
    // a phone or the browser door: the server would refuse it, so it is not offered
    const remote = render({ autoApprove: true, fullAccess: false }, false, false);
    expect(radio(remote, "Full access")).toContain(' disabled=""');
    expect(radio(remote, "Auto")).not.toContain(' disabled=""');
    expect(remote).toContain("Full access can only be turned on in the Murage desktop app.");
    // already on Full access: still shown as the default, options not editable here
    const remoteFull = render({ autoApprove: true, fullAccess: true }, false, false);
    expect(pressed(remoteFull)).toEqual(["Full access"]);
    expect(option(remoteFull, FULL_ACCESS_SETUP_OPTION)).toContain(' disabled=""');
    // the desktop, and not-yet-known, keep it available (the server still decides)
    for (const desktop of [true, undefined]) {
      const markup = render({ autoApprove: true, fullAccess: false }, false, desktop);
      expect(radio(markup, "Full access")).not.toContain(' disabled=""');
      expect(markup).not.toContain("can only be turned on in the Murage desktop app");
    }
  });

  it("keeps the local-computer wording", () => {
    expect(render({ autoApprove: true, fullAccess: false }, true)).toContain("on this computer");
  });
});

describe("choosing a default", () => {
  const fresh = { autoApprove: false, fullAccess: false };
  const warned = { autoApprove: true, fullAccess: false, fullAccessAcknowledgedAt: 1 };

  it("Full access shows the one-time warning first, covering this computer when it applies", () => {
    expect(defaultModeStep(fresh, "full", false)).toEqual({ kind: "full-warning", onThisComputer: false });
    expect(defaultModeStep(fresh, "full", true)).toEqual({ kind: "full-warning", onThisComputer: true });
  });

  it("after the warning, Full access asks only about this computer, else saves", () => {
    expect(defaultModeStep(warned, "full", true)).toEqual({ kind: "local-warning", mode: "full" });
    expect(defaultModeStep(warned, "full", false)).toEqual({ kind: "patch", patch: { autoApprove: true, fullAccess: true, noLimits: false } });
  });

  it("No limits has its own warning once, then this computer's, else saves", () => {
    expect(defaultModeStep(warned, "unlimited", false)).toEqual({ kind: "no-limits-warning", onThisComputer: false });
    expect(defaultModeStep({ ...warned, noLimitsAcknowledgedAt: 1 }, "unlimited", true)).toEqual({ kind: "local-warning", mode: "unlimited" });
    expect(defaultModeStep({ ...warned, noLimitsAcknowledgedAt: 1 }, "unlimited", false)).toEqual({ kind: "patch", patch: { autoApprove: true, fullAccess: true, noLimits: true } });
  });

  it("Auto keeps the local-computer warning; Ask never warns", () => {
    expect(defaultModeStep(fresh, "auto", true)).toEqual({ kind: "local-warning", mode: "auto" });
    expect(defaultModeStep(fresh, "auto", false)).toEqual({ kind: "patch", patch: { autoApprove: true, fullAccess: false } });
    expect(defaultModeStep(warned, "ask", true)).toEqual({ kind: "patch", patch: { autoApprove: false, fullAccess: false } });
  });
});

// Each sentence against the server's own rule (server/auto-approve.ts autoVerdict).
describe("the level sentences are true", () => {
  const home = "/home/owner", work = `${home}/bots/nova/workspace`;
  const place = { cwd: work, roots: [work], home, knownRecipients: new Set<string>(), realpath: (path: string) => path };
  // the fields a turn of the owner's carries when it has read nothing from outside (server/outside-wire.ts outsideContextFields)
  const ownTurn: AutoContext = { fullAccessOrigin: "owner", ownerStarted: true, turnActor: "owner", outsideRead: null,
    readOnlyHooks: { cwd: work, lookupProgram: (name: string) => `/usr/bin/${name}` } };
  const goesAhead = (bot: AutoApprover, tool: string, input: Record<string, unknown>, summary: string, context: AutoContext) =>
    autoVerdict(bot, tool, summary, { ...context, stopLine: classifyStopLine(tool, input, summary, place) }).approve !== null;
  const command = (bot: AutoApprover, text: string, context: AutoContext) =>
    goesAhead(bot, "Bash", { command: text }, text, { ...context, commandText: text, commandCwd: work });
  const keys = `${home}/.aws/credentials`;

  it("Full access: on a turn that read nothing from outside, a local delete and a key file go ahead, and both sentences say so", () => {
    const full: AutoApprover = { autoApprove: true, fullAccess: true };
    expect(command(full, `rm -rf ${home}/Documents/old`, ownTurn)).toBe(true);
    expect(command(full, `cat ${keys}`, ownTurn)).toBe(true);
    const read: AutoContext = { ...ownTurn, outsideRead: ["web"] as unknown as AutoContext["outsideRead"] };
    expect(command(full, `rm -rf ${home}/Documents/old`, read)).toBe(false);
    expect(command(full, `cat ${keys}`, read)).toBe(false);
    const sentence = "a turn that has read nothing from outside can also delete files outside its folder and read your keys without asking";
    const other = levelDetail(render({ autoApprove: false }), "full");
    const chosen = levelDetail(render({ autoApprove: true, fullAccess: true }), "full");
    expect(other.toLowerCase()).toContain("if the turn has read nothing from outside, it can delete files outside its folder and read your keys without asking");
    expect(chosen).toContain(sentence);
    expect(chosen).not.toContain("deleting outside its folder, or reading your keys");
  });

  it("Ask: its own folder goes ahead without a card, so the row does not promise that each action asks", () => {
    const ask: AutoApprover = { autoApprove: false };
    expect(goesAhead(ask, "Write", { file_path: `${work}/notes.md`, content: "n" }, "Write notes.md", { ...ownTurn, ownWorkspace: true })).toBe(true);
    const row = levelDetail(render({ autoApprove: false }), "ask");
    expect(row).not.toContain("each action");
    expect(row).toContain("Writing in its own folder");
  });
});
