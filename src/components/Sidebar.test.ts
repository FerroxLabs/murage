import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdaterState } from "@/types/muragebox";

const updaterState = vi.hoisted(() => ({ value: null as UpdaterState | null }));
vi.mock("@/lib/updater", () => ({ useUpdaterState: () => updaterState.value }));

// posthog-js boots on import and reaches for a real browser. Nothing under
// test here reports anything, so the module is stubbed rather than shimmed.

// Sidebar's import graph reads `window` at module scope (DesktopCapabilities
// asks the desktop shell what it is running on), and this suite runs in node.
// A bare object is the honest answer: no shell, browser capabilities.
(globalThis as unknown as { window?: unknown }).window ??= {};
const { teamImportFeedback, teamImportShortfall, teamUndoRestores, sidebarBotVisible, sidebarBotPreview, sidebarGroupPreview,
  archivedBotDeleteDetail, botDeleteDetail, SidebarRowMark, sidebarThreadOwed, sidebarSnoozedUntil, SidebarUpdateControl } =
  await import("./Sidebar");
const { TeamFeedbackToast } = await import("./TeamFeedbackToast");
const { archivedBotsDeleteDetail, archivedBotsDeleteItems, archivedBotsDeletePhrase } = await import("./SidebarArchived");
import type {
  ArchivedTeamBot,
  TeamImportResult,
  TeamImportSkillError,
} from "./TeamLibraryPanel";
import { botRole } from "@/lib/bot-role";
import { visibleMessages, type Bot, type Group, type Message } from "@/state/store";
import { sidebarLineOf } from "../../shared/sidebar-line";
import { stateForBot } from "@/lib/mascot";

describe("the sidebar footer has one update control", () => {
  const densities = ["icons", "compact", "comfortable"] as const;
  const html = (density: typeof densities[number]) =>
    renderToStaticMarkup(createElement(SidebarUpdateControl, { density }));

  beforeEach(() => {
    vi.stubGlobal("window", { muragebox: { updater: {} } });
  });
  afterEach(() => {
    updaterState.value = null;
    vi.unstubAllGlobals();
  });

  it("mounts the shared update slot once in the real footer", () => {
    const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
    const footer = source.slice(source.indexOf("{/* Footer."), source.indexOf("{menu && ("));
    expect(footer.match(/<SidebarUpdateControl density=\{density\} \/>/g)).toHaveLength(1);
    expect(footer).not.toMatch(/<UpdateIndicator\b|<UpdateButton\b/);
  });

  it.each(densities)("renders only the appropriate update control at %s density", (density) => {
    for (const status of ["available", "downloading", "downloaded", "installing", "error", "handed-off", "deferred"] as const) {
      updaterState.value = { status, version: "1.0.8" };
      const markup = html(density);
      expect(markup.match(/<button\b/g)).toHaveLength(1);
      expect(markup).toContain(`data-testid="${density === "icons" ? "update-indicator" : "update-button"}"`);
      expect(markup).not.toContain(`data-testid="${density === "icons" ? "update-button" : "update-indicator"}"`);
    }
  });

  it.each(densities)("renders exactly one spinning element while downloading at %s density", (density) => {
    updaterState.value = { status: "downloading", version: "1.0.8", percent: 42 };
    expect(html(density).match(/<[^>]+class="[^"]*\banimate-spin\b[^"]*"[^>]*>/g)).toHaveLength(1);
  });

  it.each(densities)("during a download the update control stays clickable, to bring the progress back, at %s density", (density) => {
    updaterState.value = { status: "downloading", version: "1.0.8", percent: 42 };
    expect(html(density)).not.toContain("disabled=");
  });

  it.each(["compact", "comfortable"] as const)("keeps update guidance accessible at %s density", (density) => {
    const labels = {
      error: "Update needs attention, view details",
      "handed-off": "Finish updating in a terminal, view instructions",
      deferred: "Update waiting for backup, view details",
    } as const;
    for (const [status, label] of Object.entries(labels)) {
      updaterState.value = { status: status as UpdaterState["status"] };
      const markup = html(density);
      expect(markup).toContain(`aria-label="${label}"`);
      expect(markup).not.toContain("disabled=");
      expect(markup).not.toContain("Check for updates");
      expect(markup).not.toContain("—");
    }
    // Static rendering cannot click. Guard the real handler's early return
    // so every guidance label opens the card before any updater action.
    const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
    const button = source.slice(source.indexOf("function UpdateButton()"), source.indexOf("export function SidebarUpdateControl"));
    expect(source).toContain('import { openUpdateCard, showUpdatePopup, updatePopupAnchorRef } from "@/lib/update-card"');
    expect(button).toMatch(/onClick=\{\(\) => \{\s*if \(cardLabel\) return openUpdateCard\(\);/);
  });

  it.each(densities)("renders nothing without the desktop updater at %s density", (density) => {
    vi.stubGlobal("window", {});
    expect(html(density)).toBe("");
  });
});

describe("plain-text sidebar message previews", () => {
  const message = (text: string, extra: Partial<Message> = {}): Message => ({
    id: "preview-message", role: "bot", kind: "text", text, at: 1, ...extra,
  } as Message);
  // The sidebar reads only the line (shared/sidebar-line.ts); these rows hold no transcript, as an unopened conversation does.
  const bot = (messages: Message[], extra: Partial<Bot> = {}): Bot => {
    const held = { id: "preview-bot", name: "Kessler", messages, ...extra } as Bot;
    const head = visibleMessages(held).at(-1);
    return { ...held, messages: [], messagesUnloaded: true, ...(head ? { sidebarLine: sidebarLineOf(head) } : {}) } as Bot;
  };
  const room = (messages: Message[], extra: Partial<Group> = {}): Group => {
    const head = messages.at(-1);
    return { memberIds: ["preview-bot"], ...extra, messages: [], messagesUnloaded: true, ...(head ? { sidebarLine: sidebarLineOf(head) } : {}) } as Group;
  };

  it("strips message Markdown without modifying the transcript", () => {
    const original = message("**Kessler secured** the `report` and [sources](https://example.com).\n- Ready for review");
    const before = JSON.stringify(original);
    expect(sidebarBotPreview(bot([original]))).toBe("Kessler secured the report and sources. Ready for review");
    expect(JSON.stringify(original)).toBe(before);
  });

  it("a connection card reads \"<app> · <state>\" in the reader's language (item 140)", async () => {
    const card = (status: "required" | "authorizing" | "connected" | "failed", label = "GitHub") =>
      bot([message("Connect GitHub to continue.", { kind: "connector", connector: { slug: "github", label, description: "x", status, resumeKey: "r" } } as Partial<Message>)]);
    expect(sidebarBotPreview(card("required"))).toBe("GitHub · waiting to connect");
    expect(sidebarBotPreview(card("connected"))).toBe("GitHub · connected");
    expect(sidebarBotPreview(card("required", "GitHub (work)"))).toBe("GitHub (work) · waiting to connect");
    const { setLocale } = await import("@/lib/i18n");
    await setLocale("ja");
    try {
      expect(sidebarBotPreview(card("required"))).toBe("GitHub · 接続待ち");
    } finally {
      await setLocale("en");
    }
  });

  it("flattens setup-card titles too", () => {
    expect(sidebarBotPreview(bot([message("", { kind: "options", card: { title: "## **Choose** a setup", subtitle: "", options: [] } })])))
      .toBe("Choose a setup");
  });

  it("preserves status labels and ordinary punctuation", () => {
    const messages = [message("**Ready**")];
    expect(sidebarBotPreview(bot(messages, { busy: true }))).toBe("Working…");
    expect(sidebarBotPreview(bot(messages, { busy: true, activity: "waiting-on-you" }))).toBe("Waiting for you…");
    expect(sidebarBotPreview(bot([message("2 * 3 * 4 and snake_case")]))).toBe("2 * 3 * 4 and snake_case");
    expect(sidebarBotPreview(bot([]))).toBe("");
  });

  it("uses the selected conversation branch, not the last stored fork", () => {
    const messages = [message("**Root**", { id: "root" }), message("**Selected**", { id: "selected", parentId: "root" }), message("**Other fork**", { id: "other", parentId: "root" })];
    expect(sidebarBotPreview(bot(messages, { activeLeafId: "selected" }))).toBe("Selected");
  });

  it("shows a failed turn as a plain sentence, never the engine's raw error (COPY)", () => {
    const failed = (tool: NonNullable<Message["tool"]>) => message("", { kind: "activity", tool });
    const raw = "error: API error (status 429 Too Many Requests): api_error: Available credit is low because other requests have temporarily reserved it.";
    const rateLimited = sidebarBotPreview(bot([failed({ name: raw, ok: false, errorKind: "rate_limited" })]));
    expect(rateLimited).toBe("Your AI service is limiting requests right now. Wait a moment, then retry.");
    expect(sidebarBotPreview(bot([failed({ name: raw, ok: false })]))).toBe("This request hit a problem.");
    expect(sidebarBotPreview(bot([failed({ name: "error: Flux Router needs credits", ok: false, providerError: { provider: "flux-router", kind: "credits", httpStatus: 402 } as never })])))
      .toBe("Flux Router needs credits.");
    expect(sidebarBotPreview(bot([failed({ name: "error: claude is not signed in", ok: false, setup: true })]))).toBe("This engine needs setup.");
    const group = room([failed({ name: raw, ok: false })]);
    expect(sidebarGroupPreview(group, [])).toBe("This request hit a problem.");
    for (const text of [rateLimited, sidebarGroupPreview(group, [])]) expect(text).not.toMatch(/\bstatus [45]\d\d\b|api_error|^error:/i);
    // An ordinary tool activity still shows its name.
    expect(sidebarBotPreview(bot([failed({ name: "Bash", ok: true })]))).toBe("Bash");
  });

  it("keeps the failed step in the sidebar after an earlier reply", () => {
    const earlier = message("I will check the plan.", { id: "earlier" });
    const failed = message("", {
      id: "later", parentId: earlier.id, kind: "activity", tool: { name: "error: Unable to continue", ok: false },
    });
    expect(sidebarBotPreview(bot([earlier, failed], { activeLeafId: failed.id }))).toBe("This request hit a problem.");
  });

  it("strips team message Markdown while preserving the sender label", () => {
    const original = message("**Ready** with [notes](https://example.com)", { from: { botId: "preview-bot", name: "Kessler", color: "blue" } });
    const group = room([original]);
    expect(sidebarGroupPreview(group, [])).toBe("Kessler: Ready with notes");
    expect(original.text).toBe("**Ready** with [notes](https://example.com)");
    expect(sidebarGroupPreview(room([message("__Reviewed__", { role: "user" })]), [])).toBe("You: Reviewed");
  });

  // design test 14: every preview kind from the line alone (no rows held)
  it("reads screen, card, activity labels, goal runs and the provider's safety refusal from the sidebar line", () => {
    expect(sidebarBotPreview(bot([message("", { kind: "screen", hasImage: true })]))).toBe("Screen frame");
    const long = "a".repeat(2_000);
    const cut = bot([message(long)]);
    expect(cut.sidebarLine!.text).toHaveLength(160);
    expect(sidebarBotPreview(cut)).toBe("a".repeat(160));
    const blocked = message("", { kind: "activity", tool: { name: "error: request failed", ok: false, errorDetails: "Your request was blocked by our safety systems." } });
    const line = bot([blocked]).sidebarLine!;
    expect(line.tool).toEqual({ name: "error: request failed", ok: false, blocked: true });
    expect(JSON.stringify(line)).not.toContain("safety systems");
    expect(sidebarBotPreview(bot([blocked]))).toBe("Your AI service blocked this request.");
    const run = message("", { kind: "goal.run", goalRun: { runId: "r", goal: "Ship the **launch** plan", status: "working", coordinatorBotId: "b", coordinatorName: "Kessler", turnCount: 1, maxTurns: 5, startedAt: 1 } });
    expect(sidebarGroupPreview(room([run]), [])).toMatch(/Ship the \*\*launch\*\* plan|Ship the launch plan/);
    expect(room([run]).sidebarLine!.goalRun).toEqual({ status: "working", goal: "Ship the **launch** plan" });
    expect(sidebarGroupPreview(room([]), [])).toBe("1 bot");
  });

  it("the avatar's state reads the line: a failed activity alerts, a card is curious", () => {
    expect(stateForBot(bot([message("", { kind: "activity", tool: { name: "Bash", ok: false } })]))).toBe("alerting");
    expect(stateForBot(bot([message("", { kind: "options", card: { title: "Pick", subtitle: "", options: [] } })]))).toBe("curious");
  });
});

describe("presentation-only sidebar hiding", () => {
  it("restores visibility without admitting archived bots", () => {
    expect(sidebarBotVisible({}, false)).toBe(true);
    expect(sidebarBotVisible({ sidebarHidden: true }, false)).toBe(false);
    expect(sidebarBotVisible({ sidebarHidden: true }, true)).toBe(true);
    expect(sidebarBotVisible({ sidebarHidden: true, hidden: true }, true)).toBe(false);
  });
});

/** The chair a bot lands in when the undo's PATCH is applied.
 *
 *  Asserted through `botRole` rather than against field names on purpose:
 *  the org chart is three fields read together, and the bug this guards was
 *  a body that looked right field by field and still put the workspace
 *  Chief one rung down. The only question worth asking a restore body is
 *  what chair it produces. */
const chairAfterUndo = (archived: ArchivedTeamBot) => {
  const [restore] = teamUndoRestores([archived]);
  return botRole({
    chiefOfStaff: restore.body.chiefOfStaff === true,
    chiefScope: restore.body.chiefScope === "workspace" ? "workspace" : undefined,
  });
};

const chief: ArchivedTeamBot = { id: "chief", chiefOfStaff: true, chiefTier: "workspace" };
const lead: ArchivedTeamBot = { id: "lead", chiefOfStaff: true, chiefTier: "section" };
const plain: ArchivedTeamBot = { id: "plain", chiefOfStaff: false, chiefTier: null };

describe("undoing a team import puts the old roster back in its own chairs", () => {
  it("returns the workspace Chief to the workspace chair", () => {
    expect(chairAfterUndo(chief)).toBe("chief");
  });

  it("returns a section lead as a section lead, not as the Chief", () => {
    // The opposite mistake to the one that started this. A restore that
    // reached for the workspace tier on every leader would seat the wrong
    // bot at the top and trip the harness's single-holder guard on the way.
    expect(chairAfterUndo(lead)).toBe("leader");
  });

  it("returns a bot that led nothing leading nothing", () => {
    expect(chairAfterUndo(plain)).toBe("member");
  });

  it("leaves no archived bot behind, whatever chair it held", () => {
    // The demotion arrived inside a branch split: chiefs down one path,
    // everyone else down another. One map over the whole archive is what
    // makes a second, divergent path impossible.
    const restores = teamUndoRestores([chief, lead, plain]);
    expect(restores.map((restore) => restore.id)).toEqual(["chief", "lead", "plain"]);
  });

  it("un-hides every one of them", () => {
    for (const restore of teamUndoRestores([chief, lead, plain])) {
      expect(restore.body.hidden).toBe(false);
    }
  });

  it("asks for nothing at all when nothing was archived", () => {
    // WEAKER THAN IT LOOKS: an empty archive maps to an empty list under any
    // implementation of this function, so no realistic mistake turns this
    // one red. Kept because an additive import must send no PATCH at all,
    // and that fact is worth stating even where a test cannot defend it.
    expect(teamUndoRestores([])).toEqual([]);
  });
});

const failure = (
  stage: TeamImportSkillError["stage"],
  skillId: string,
  botName = "Clerk",
): TeamImportSkillError => ({ botId: botName, botName, skillId, stage, error: "nope" });

const imported = (skillErrors: TeamImportSkillError[], archived: ArchivedTeamBot[] = []): TeamImportResult => ({
  name: "Ops crew",
  members: 3,
  importedBotIds: ["a", "b", "c"],
  importedGroupIds: [],
  importedRoutineIds: [],
  archived,
  skillErrors,
});

describe("a team that landed short of the skills it promised says so", () => {
  it("says nothing when the import was whole", () => {
    expect(teamImportShortfall({ skillErrors: [] })).toBe("");
  });

  it("speaks up when a skill did not make it", () => {
    expect(teamImportShortfall({ skillErrors: [failure("install", "web-search")] })).not.toBe("");
  });

  it("counts what is missing", () => {
    const detail = teamImportShortfall({
      skillErrors: [failure("install", "a"), failure("install", "b")],
    });
    expect(detail).toContain("2");
  });

  it("tells a skill that never arrived apart from one that arrived switched off", () => {
    // Two different things to go and fix. A summary that folds them into one
    // number sends somebody looking in the wrong place.
    const neverArrived = teamImportShortfall({ skillErrors: [failure("install", "a")] });
    const switchedOff = teamImportShortfall({ skillErrors: [failure("enable", "a")] });
    expect(switchedOff).not.toBe(neverArrived);
  });

  it("names the one bot that is short, and stops naming them past that", () => {
    const one = teamImportShortfall({ skillErrors: [failure("install", "a", "Clerk")] });
    expect(one).toContain("Clerk");
    const many = teamImportShortfall({
      skillErrors: [
        failure("install", "a", "Clerk"),
        failure("install", "b", "Scout"),
        failure("enable", "c", "Runner"),
      ],
    });
    expect(many).not.toContain("Clerk");
    expect(many).toContain("3");
  });

  it("never quotes a total it was not given", () => {
    // The response carries the failures, not the number of skills the
    // profile declared. "7 of 9" would be invented.
    const detail = teamImportShortfall({ skillErrors: [failure("install", "a"), failure("enable", "b")] });
    expect(detail).not.toMatch(/\bof\s+\d/);
  });

  it("carries no em dash", () => {
    expect(teamImportShortfall({ skillErrors: [failure("install", "a"), failure("enable", "b")] })).not.toMatch(
      /[–—]/,
    );
  });
});

describe("the toast a finished import puts up", () => {
  it("is not an error, even when skills were lost", () => {
    // The bots landed and the rooms landed. A red toast over a working team
    // would be wrong in the other direction, and would teach people to
    // dismiss the one that matters.
    expect(teamImportFeedback(imported([failure("install", "a")])).error).toBe(false);
  });

  it("carries the shortfall as a second line rather than in the headline", () => {
    const feedback = teamImportFeedback(imported([failure("install", "a")]));
    expect(feedback.detail).toBe(teamImportShortfall({ skillErrors: [failure("install", "a")] }));
    // Guarded, because `not.toContain("")` would report a missing detail as a
    // headline problem and send the next reader to the wrong place.
    expect(feedback.detail).not.toBe("");
    expect(feedback.text).not.toContain(feedback.detail);
  });

  it("says nothing extra about a whole import", () => {
    expect(teamImportFeedback(imported([])).detail).toBe("");
  });

  it("offers Undo only when there is a previous roster to put back", () => {
    expect(teamImportFeedback(imported([])).undo).toBeUndefined();
    expect(teamImportFeedback(imported([], [chief])).undo).toBeDefined();
  });

  it("renders the shortfall where a person will read it", () => {
    const feedback = teamImportFeedback(imported([failure("install", "a"), failure("enable", "b")]));
    const markup = renderToStaticMarkup(
      createElement(TeamFeedbackToast, { feedback, onUndoTeam: () => {}, onUndoBot: () => {} }),
    );
    expect(feedback.detail).not.toBe("");
    expect(markup).toContain(feedback.detail);
  });

  it("renders no second line at all when there is nothing to add", () => {
    const markup = renderToStaticMarkup(
      createElement(TeamFeedbackToast, {
        feedback: teamImportFeedback(imported([])),
        onUndoTeam: () => {},
        onUndoBot: () => {},
      }),
    );
    expect(markup).not.toContain("<p");
  });

  it("does not dress a short import in the error styling", () => {
    const markup = renderToStaticMarkup(
      createElement(TeamFeedbackToast, {
        feedback: teamImportFeedback(imported([failure("install", "a")])),
        onUndoTeam: () => {},
        onUndoBot: () => {},
      }),
    );
    expect(markup).not.toContain("text-danger");
  });
});

describe("what the archived-bot delete confirmation says", () => {
  const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot =>
    ({ id, name, title: "", hidden: true, messages: [], ...extra }) as Bot;
  const group = (id: string, name: string, memberIds: string[], extra: Partial<Group> = {}): Group =>
    ({ id, name, memberIds, messages: [], ...extra }) as Group;
  const tasks = (n: number) => Array.from({ length: n }, (_, i) => ({ threadId: `t${i}` })) as Bot["tasks"];

  it("counts the conversations that go and names the channels that stay", () => {
    const kessler = bot("k", "Kessler", { tasks: tasks(3) });
    const detail = archivedBotDeleteDetail(kessler, [
      group("g1", "Launch", ["k", "other"]),
      group("g2", "Ops", ["other"]),
      group("dm", "Kessler & Aria", ["k", "a"], { dm: true }),
    ]);
    expect(detail).toContain("Permanently deletes Kessler: 3 conversations with it");
    expect(detail).toContain("There is no undo and nothing to restore from.");
    expect(detail).toContain("Kept: the channel it was in (Launch), with every message it said there.");
    expect(detail).not.toContain("Ops");
    expect(detail).not.toContain("Kessler & Aria");
  });

  it("says so plainly when the bot was in no channel, and counts one conversation for a bot with no task list", () => {
    const detail = archivedBotDeleteDetail(bot("k", "Kessler"), [group("g2", "Ops", ["other"])]);
    expect(detail).toContain("1 conversation with it");
    expect(detail).toContain("It was in no channels, so nothing else changes.");
    expect(detail).not.toContain("Kept:");
  });

  it("says the same counts when a bot still in use is deleted from its menu, and offers Archive", () => {
    const detail = botDeleteDetail(bot("k", "Kessler", { tasks: tasks(12), hidden: false }), [group("g1", "Launch", ["k"])]);
    expect(detail).toContain("Permanently deletes Kessler: 12 conversations with it");
    // SU07: the server removes a deleted bot's routines, so the dialog names them (1.0.25 only paused them).
    expect(detail, "SU07 the owner is told the routines go").toContain("plus its files, memory, routines and any skills");
    expect(archivedBotsDeleteDetail([bot("a", "Aria"), bot("b", "Bram")], []), "SU07 bulk delete names the routines").toContain("memory, routines and skills");
    expect(detail).toContain("Kept: the channel it was in (Launch)");
    expect(detail).toMatch(/Archive it instead if you might want it back\.$/);
    expect(detail).not.toMatch(/—|\bsafe/i);
    // The menu's Delete uses it, and the dialog counts the messages too.
    const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
    expect(source).toContain("botDeleteDetail(state.bots.find((bot) => bot.id === pendingDelete.id)");
    expect(source).toContain('preview={pendingDelete.kind === "bot" ? { botId: pendingDelete.id } : { groupId: pendingDelete.id }}');
  });

  it("pluralises the channels that are kept", () => {
    const detail = archivedBotDeleteDetail(bot("k", "Kessler"), [group("g1", "Launch", ["k"]), group("g2", "Ops", ["k"])]);
    expect(detail).toContain("Kept: the 2 channels it was in (Launch, Ops)");
  });

  it("totals the bulk delete and lists every bot by name with its conversation count", () => {
    const bots = [bot("a", "Aria", { tasks: tasks(2), title: "Researcher" }), bot("b", "Bram"), bot("c", "Cass", { tasks: tasks(5) })];
    const groups = [group("g1", "Launch", ["a", "b"]), group("g2", "Ops", ["c"]), group("dm", "dm", ["a", "b"], { dm: true })];
    const detail = archivedBotsDeleteDetail(bots, groups);
    expect(detail).toContain("Permanently deletes these 3 archived bots and their 8 conversations");
    expect(detail).toContain("Kept: all 2 channels they were in, with every message said there.");
    expect(detail).toContain("is left alone and named afterwards");
    expect(archivedBotsDeleteItems(bots)).toEqual([
      "Aria (Researcher): 2 conversations",
      "Bram: 1 conversation",
      "Cass: 5 conversations",
    ]);
    expect(archivedBotsDeletePhrase(3)).toBe("delete 3 bots");
  });

  it("says nothing else changes when none of the bulk set sat in a channel", () => {
    expect(archivedBotsDeleteDetail([bot("a", "Aria"), bot("b", "Bram")], [group("g2", "Ops", ["other"])]))
      .toContain("None of them was in a channel, so nothing else changes.");
  });

  it("never promises an undo or a backup, and carries no em dash", () => {
    const bots = [bot("a", "Aria"), bot("b", "Bram")];
    for (const text of [archivedBotDeleteDetail(bots[0]!, []), archivedBotsDeleteDetail(bots, []), ...archivedBotsDeleteItems(bots)]) {
      expect(text).not.toMatch(/undo (is|will be) available|restore (it|them) later|backup/i);
      expect(text).not.toContain(String.fromCodePoint(0x2014));
    }
  });
});

// Customer journey, screen reader pass: the bot row's "More actions" button
// announced a menu (aria-haspopup="menu") that was a plain stack of buttons,
// New Channel was an unnamed popup, and a channel row read its members'
// avatar names run into its own ("Pearl Ember Launch team").
describe("sidebar menus, dialogs and rows say what they are", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
  const cut = (text: string) => (start: string, end: string) => text.slice(text.indexOf(start), text.indexOf(end, text.indexOf(start)));
  const between = cut(source);
  // The menus are their own file since 1.0.28.
  const menuBetween = cut(`${readFileSync(new URL("./SidebarRowMenus.tsx", import.meta.url), "utf8")}\nEND OF FILE`);

  it("opens a real menu of menu items from More actions", () => {
    const menu = menuBetween("export function BotContextMenu", "END OF FILE");
    expect(menu).toMatch(/data-bot-menu\s+role="menu"/);
    expect(menu).toContain("aria-label={`Actions for ${bot.name}`}");
    expect(menu).toMatch(/<button\s+key=\{label\}\s+role="menuitem"/);
    expect(menu).toContain('role="separator"');
    // arrow keys move between items and Escape closes, as a menu promises
    expect(menu).toMatch(/ArrowDown/);
    expect(menu).toMatch(/Escape/);
  });

  it("names the New Channel popup as a dialog, and its name field", () => {
    const panel = readFileSync(new URL("./NewRoomPanel.tsx", import.meta.url), "utf8");
    expect(panel).toMatch(/role="dialog"\s+aria-modal="true"\s+aria-labelledby="new-channel-title"/);
    expect(panel).toContain('id="new-channel-title"');
    // One panel makes both, so the name field is labelled for whichever is
    // being made. Both labels have to exist, and neither may be a template.
    expect(panel).toContain('"Channel name"');
    expect(panel).toContain('"Project name"');
  });

  it("gives a project a picker of existing teams, never a free-text team box", () => {
    const panel = readFileSync(new URL("./NewRoomPanel.tsx", import.meta.url), "utf8");
    expect(panel).toContain("<select");
    expect(panel).toContain('t("project.team.none")');
    expect(panel).toContain("section: project ? projectSection(section, teams)");
    // the free-text box survives only on the channel branch
    expect(panel).toMatch(/\) : \(\s*<input\s+value=\{section\}/);
    const picker = menuBetween("function SectionPicker", "/** The + menu.");
    expect(picker).toContain("{allowCreate && (");
  });

  it("offers Channel and Project as two named choices, each saying what it is", () => {
    const menu = menuBetween("export function SidebarCreateMenu", "/** Why this bot cannot be archived");
    expect(menu).toContain("New Channel");
    expect(menu).toContain("A chat with some bots.");
    expect(menu).toContain("New Project");
    expect(menu).toContain("A place for work, files and chat. A goal is optional.");
  });

  it("gives a channel row a More-actions control that a touch screen can reach", () => {
    const row = between("function GroupListItem", "export { leadershipPromotionBlocked }");
    // A touch device fires no `contextmenu` event and has no Shift+F10, so
    // a visible control is the only way into the menu there.
    expect(row).toContain("aria-haspopup=\"menu\"");
    expect(row).toContain("More actions for ${group.name}");
    expect(row).toContain("[@media(hover:none)]:opacity-100");
  });

  it("keeps member avatars out of a channel row's name", () => {
    const stacked = between("function StackedEmbers", "function GroupListItem");
    // One hidden wrapper holds every face, whatever their number.
    expect(stacked.match(/aria-hidden="true"/g)?.length).toBe(1);
    expect(stacked.indexOf('aria-hidden="true"')).toBeLessThan(stacked.indexOf("<BotAvatar"));
  });
});

describe("a dot in the sidebar means one thing", () => {
  const html = (mark: Parameters<typeof SidebarRowMark>[0]["mark"]) =>
    renderToStaticMarkup(createElement(SidebarRowMark, { mark }));

  it("says Needs you for one thing waiting, and a count for more", () => {
    const one = html({ kind: "waiting", count: 1 });
    expect(one).toContain('data-sidebar-mark="waiting"');
    expect(one).toContain('class="sb-need"');
    // One thing waiting is the words, not the number 1.
    expect(one).toContain(">Needs you<");
    expect(one).not.toContain(">1<");

    const many = html({ kind: "waiting", count: 4 });
    expect(many).toContain(">4<");
    expect(many).toContain('class="sb-need"');
  });

  it("turns a ring for working, with no dot and no number", () => {
    const working = html({ kind: "working" });
    expect(working).toContain('data-sidebar-mark="working"');
    expect(working).toContain("animate-spin");
    // Motion plus the brand orange ring (text-accent); no dot fill: nothing here is amber, accent or success as a background.
    expect(working).toContain("text-accent");
    expect(working).not.toContain("text-ink-secondary");
    expect(working).not.toContain("bg-warning");
    expect(working).not.toContain("bg-accent");
    expect(working).not.toContain("bg-success");
    // and it never carries a count: working resolves by itself.
    expect(working).not.toMatch(/>\s*\d+\s*</);
  });

  it("draws a plain dot for unread, with no number, and nothing for nothing", () => {
    // 1.0.28 design lock: a bold name and a dot. The row says "Unread" out loud, so the dot is decoration.
    expect(html({ kind: "unread" })).toBe('<span data-sidebar-mark="unread" aria-hidden="true" class="sb-new"></span>');
    expect(html({ kind: "none" })).toBe("");
  });
});

// WHAT IS NOT PROVEN HERE, SAID OUT LOUD.
//
// Four checks stood here and read `Sidebar.tsx` AS TEXT, asserting that
// `BotListItem` contained `const mark = sidebarBotMark(bot);` and no longer
// contained `rounded-full bg-accent"`. One of them pinned the shape of an
// `aria-label` expression with a regex over source whitespace.
//
// They are deleted, and `816c3377` earlier on this same branch is why: it
// removed seven tests of exactly this shape from `server/index.ts` with the
// reason that they "go green on a call sitting in dead code and red on a
// reformat that changes nothing, which is the wrong way round in both
// directions". Re-adding four of them the same day would be re-adding a
// defect somebody had already argued out.
//
// So this is the honest state. PROVEN, by rendering: `SidebarRowMark` draws
// the words or a count for waiting, a ring with no number for working, a dot
// for unread and nothing for nothing (above); and a collapsed
// section badges waiting alone (SidebarSectionHeader.test.ts). PROVEN, as
// pure functions: the whole mark ladder, the waiting count, the accessible
// label, the name weight and the row tint (sidebar-attention.test.ts).
//
// NOT PROVEN ANYWHERE IN VITEST: that `BotListItem` and `GroupListItem`
// actually mount that component and spend those classes. Both are unexported
// and need the store provider, so this suite cannot render them. That wiring
// is covered only by the first-run human specs, which drive the real
// renderer — and if it is ever worth pinning properly, the way is to render
// the row, not to read the file that draws it.

describe("snoozing from a sidebar row", () => {
  const bots = [{ id: "b", threadId: "open", activity: "waiting-on-you",
    tasks: [{ threadId: "open", activity: "idle" }, { threadId: "asking", activity: "waiting-on-you" }] }] as unknown as Bot[];
  it("will not snooze a conversation that is waiting on the owner", () => {
    expect(sidebarThreadOwed("asking", bots, {})).toBe(true);
    expect(sidebarThreadOwed("open", bots, {})).toBe(false);
    expect(sidebarThreadOwed("open", bots, { open: 1 })).toBe(true);
    expect(sidebarThreadOwed("room", bots, {})).toBe(false);
  });
  it("only reports a snooze that is still ahead", () => {
    const snoozes = new Map([["open", 2_000]]);
    expect(sidebarSnoozedUntil("open", snoozes, 1_000)).toBe(2_000);
    expect(sidebarSnoozedUntil("open", snoozes, 2_000)).toBeUndefined();
  });
  it("offers Snooze in both row menus only when the desktop passes a handler", () => {
    const source = readFileSync(new URL("./SidebarRowMenus.tsx", import.meta.url), "utf8");
    expect(source).toContain('...(snoozable && onSnooze ? [item(');
    const sidebar = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
    expect(sidebar.match(/snoozable=\{desktop === true\}/g)).toHaveLength(2);
  });
});

it("P7 keeps defaults-only New project for non-desktop surfaces", () => {
  const source = readFileSync(new URL("./Sidebar.tsx", import.meta.url), "utf8");
  expect(source).not.toContain('showNewProject={desktop === true}');
  expect(source).toContain('(newRoom === "project" && desktop === false)) && <LazyOverlay name="new-room-load"');
});

describe("the delete dialogs count every conversation, not the window of them a frame carries", () => {
  it("uses the server's total", () => {
    const windowed = { id: "b", name: "Old", threadId: "t0", tasks: [{ threadId: "t0", title: "a", createdAt: 1 }], tasksTotal: 5000 } as never;
    expect(archivedBotDeleteDetail(windowed, [])).toContain("5000 conversations");
    expect(archivedBotsDeleteDetail([windowed], [])).toContain("5000 conversations");
    expect(archivedBotsDeleteItems([windowed])[0]).toContain("5000 conversations");
  });
});
