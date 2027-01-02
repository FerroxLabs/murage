// The folder-trust note under a working-folder picker, rendered in node the
// way the rest of the renderer suite is (no DOM): the verdict as a pure
// function of what GET /api/folder-trust said, and the room rule
// (FUIGOTRUST4 (3)): a room's note describes its Fuigo members' own turns —
// one line when they all resolve the same, one line PER MEMBER when they do
// not — never the first Fuigo instance's store as if it were the room's.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { FolderTrustRow } from "./FolderTrustRow";
import { folderTrustLabel, folderTrustNotice } from "@/lib/folder-trust";
import { FOLDER_TRUST_STORED_NO_LINE, FOLDER_TRUST_STORED_NO_NAME, folderTrustDisplayName, folderTrustPassedName, folderTrustWithheldName } from "../../shared/folder-trust";
import { FolderTrustNoteView, folderTrustStatusKind, folderTrustStatusLabel, folderTrustVerdicts, type FolderTrustResult, type FolderTrustStatus } from "./FolderTrustNote";
import { settingsPanelSource } from "../../server/testing/settings-panel-source.ts";

const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");

describe("a stored no in Fuigo's own store", () => {
  it("reads the approved sentence on every surface, and the row offers no Trust button", () => {
    expect(FOLDER_TRUST_STORED_NO_LINE).toBe("This folder's instructions were left out because you said no to trusting it.");
    expect(folderTrustLabel(FOLDER_TRUST_STORED_NO_NAME)).toBe(FOLDER_TRUST_STORED_NO_LINE);
    expect(folderTrustDisplayName(FOLDER_TRUST_STORED_NO_NAME)).toBe(FOLDER_TRUST_STORED_NO_LINE);
    const html = renderToStaticMarkup(createElement(FolderTrustRow, { kind: "storedNo", sources: "", botId: "b", threadId: "t", phone: false }));
    expect(html).toContain("left out because you said no");
    expect(html).not.toContain("folder-trust-row-trust");
  });
});

describe("a saved Trust held back at the access level (MAIN :31774 item 2)", () => {
  it("the chat row and the one-line label name the access level, offer no Trust button, and an untrusted folder keeps today's text", () => {
    const heldName = "level-held folder: MCP servers (.mcp.json)"; // the chip the driver writes (folder-trust-v2-seeds.test.ts owner Ask row)
    const row = (name: string) => {
      const notice = folderTrustNotice(name); // as ChatView reads an activity name before rendering the row
      return renderToStaticMarkup(createElement(FolderTrustRow, { kind: notice?.kind ?? "withheld", sources: notice?.sources ?? "", botId: "b", threadId: "t", phone: false }));
    };
    expect(folderTrustNotice(heldName), "the level chip is a folder-trust notice of its own kind").toEqual({ kind: "level", sources: "MCP servers (.mcp.json)" });
    const held = row(heldName);
    expect(held).toContain("Left out at this access level: MCP servers (.mcp.json)");
    expect(held).not.toContain("Folder not trusted");
    expect(held).not.toContain("folder-trust-row-trust");
    expect(folderTrustLabel(heldName)).toBe("Left out at this access level: MCP servers (.mcp.json)");
    const untrusted = row(folderTrustWithheldName(["MCP servers (.mcp.json)"]));
    expect(untrusted).toContain("Folder not trusted: MCP servers (.mcp.json) left out");
    expect(untrusted).toContain("folder-trust-row-trust");
    expect(folderTrustLabel(folderTrustWithheldName(["MCP servers (.mcp.json)"]))).toBe("Folder not trusted: MCP servers (.mcp.json) left out");
  });
});

describe("a process-only automatic reply", () => {
  it("automatic-reply-renders-transient-copy (W-T13): says it was allowed for this turn, never that the owner chose to trust", () => {
    const html = renderToStaticMarkup(createElement(FolderTrustRow, { kind: "process", sources: "", botId: "b", threadId: "t", phone: false }));
    expect(html).toContain("Folder settings allowed for this turn.");
    expect(html).not.toContain("You chose to trust this folder");
    expect(html).not.toContain("folder-trust-row-trust");
  });
});

const status = (over: Partial<FolderTrustStatus> = {}): FolderTrustStatus => ({
  gated: true,
  sources: ["AGENTS.md"],
  record: null,
  upstreamTrusted: false,
  upstreamStore: "own",
  engineGates: true,
  instanceId: "fuigo",
  refused: null,
  ...over,
});
const result = (name: string, over: Partial<FolderTrustStatus> = {}): FolderTrustResult => ({ subject: { id: name.toLowerCase(), name }, status: status(over) });
const renderAt = (folder: string | undefined, results: FolderTrustResult[] | null) =>
  renderToStaticMarkup(createElement(FolderTrustNoteView, { folder, results, error: null, busy: false, onForget: () => {} }));
const render = (results: FolderTrustResult[] | null) => renderAt("/work/repo", results);

it("shows the engine home for turns that check folder trust", () => {
  const destination = "own-local-home";
  const claude = render([result("Claude", { instanceId: "claude", upstreamStore: "none", engineGates: false, destination })]);
  expect(claude).toContain("This bot&#x27;s engine does not check folder trust");
  expect(claude).not.toContain("Own local Fuigo home");
  expect(render([result("Fuigo", { destination, trustGeneration: 2, observedVersion: "1.0.35" })]))
    .toContain("Own local Fuigo home · Fuigo generation 2, version 1.0.35");
});

describe("folderTrustStatusLabel", () => {
  it("says what the engine will do with the folder's files on this bot's turn", () => {
    expect(folderTrustStatusLabel(status())).toBe("Not decided yet. The first turn here will ask");
    expect(folderTrustStatusLabel(status({ record: { decision: "trust", decidedAt: 1, source: "picker" } }))).toBe("Trusted");
    expect(folderTrustStatusLabel(status({ record: { decision: "reject", decidedAt: 1, source: "card" } }))).toBe("Not trusted");
    expect(folderTrustStatusLabel(status({ upstreamTrusted: true, record: { decision: "reject", decidedAt: 1, source: "card" } }))).toContain("Trusted by your own Fuigo install");
    expect(folderTrustStatusLabel(status({ sources: [] }))).toBe("Nothing to trust here yet");
    expect(folderTrustStatusLabel(status({ gated: false }))).toBe("Nothing to trust here yet");
  });

  // FUIGOTRUST4 (2): a turn that would be refused consults no store; the
  // note must say the refusal, not "no upstream store"
  it("names a refused turn and an engine that gates nothing, before any trust verdict", () => {
    const refused = status({ refused: "Selected provider connection is disabled or unavailable", upstreamStore: "none", engineGates: false, instanceId: null, record: { decision: "trust", decidedAt: 1, source: "picker" } });
    expect(folderTrustStatusLabel(refused)).toBe("This bot's turns would not start: Selected provider connection is disabled or unavailable");
    expect(folderTrustStatusKind(refused)).toBe("refused");
    const cloud = status({ upstreamStore: "none", engineGates: false, instanceId: "computer", upstreamTrusted: false });
    expect(folderTrustStatusLabel(cloud)).toBe("This bot's engine does not check folder trust: it continues to use the folder's files as before");
    expect(folderTrustStatusKind(cloud)).toBe("not-gated");
    // an older server without the fields: the FUIGOTRUST3 verdicts, unchanged
    const legacy: FolderTrustStatus = { gated: true, sources: ["AGENTS.md"], record: null, upstreamTrusted: true };
    expect(folderTrustStatusKind(legacy)).toBe("upstream");
  });
});

describe("folderTrustVerdicts", () => {
  it("describes a room once when every member's turn resolves the folder the same way", () => {
    const a = result("Ada", { upstreamTrusted: true });
    const b = result("Bob", { upstreamTrusted: true });
    expect(folderTrustVerdicts([a, b])).toEqual({ shared: a, perMember: [] });
    const html = render([a, b]);
    expect(html).toContain("Trusted by your own Fuigo install");
    expect(html).not.toContain("Per member");
    expect(html).not.toContain("Ada:");
  });

  it("lists each member's own verdict when they differ: a routed member runs without the user's store while a native one runs trusted", () => {
    const native = result("Ada", { upstreamTrusted: true, upstreamStore: "own" });
    const routed = result("Bob", { upstreamTrusted: false, upstreamStore: "temporary" });
    const otherHome = result("Cy", { upstreamTrusted: false, upstreamStore: "own", instanceId: "fuigo-other-home", record: { decision: "reject", decidedAt: 1, source: "card" } });
    expect(folderTrustVerdicts([native, routed, otherHome])).toEqual({ shared: null, perMember: [native, routed, otherHome] });
    const html = render([native, routed, otherHome]);
    expect(html).toContain("Per member. Each member&#x27;s own engine decides:");
    expect(html).toContain('data-folder-trust-status="per-member"');
    // each member, by name, with its own verdict — the first member's is
    // never shown as the room's
    expect(html).toMatch(/data-folder-trust-status="upstream" data-folder-trust-member="Ada"[^<]*<svg.*?<\/svg><span[^>]*>Ada:<\/span>Trusted by your own Fuigo install/);
    expect(html).toMatch(/data-folder-trust-status="undecided" data-folder-trust-member="Bob"/);
    expect(html).toContain("Bob:</span>Not decided yet. The first turn here will ask");
    expect(html).toMatch(/data-folder-trust-status="reject" data-folder-trust-member="Cy"/);
    expect(html).toContain("Cy:</span>Not trusted");
    // one Forget for the record that exists, and the sources line once
    expect(html.match(/>Forget</g)).toHaveLength(1);
    expect(html.match(/font-mono[^>]*>AGENTS\.md</g)).toHaveLength(1);
  });

  it("differs on the engine instance alone: two members on different Fuigo installs are two verdicts even when both say undecided", () => {
    const one = result("Ada", { instanceId: "fuigo" });
    const two = result("Bob", { instanceId: "fuigo-other-home" });
    expect(folderTrustVerdicts([one, two]).perMember).toHaveLength(2);
    expect(folderTrustVerdicts([one, result("Bob", { instanceId: "fuigo" })]).perMember).toHaveLength(0);
  });

  it("a room without Fuigo members, or nothing fetched yet, shows only the picker sentence", () => {
    for (const html of [render([]), render(null), renderAt(undefined, [result("Ada")])]) {
      expect(html).toContain("Fuigo asks before it uses a folder");
      expect(html).not.toContain("data-folder-trust-status");
      expect(html).not.toContain("Forget");
    }
  });

  it("a single bot's picker renders one verdict with Forget when Murage remembers the folder", () => {
    const html = render([{ subject: { id: "b1", name: "" }, status: status({ record: { decision: "trust", decidedAt: 1, source: "picker" } }) }]);
    expect(html).toContain('data-folder-trust-status="trust"');
    expect(html).toContain(">Trusted<");
    expect(html).toContain(">Forget<");
    expect(html).not.toContain("Per member");
  });
});

describe("where it is rendered", () => {
  const group = read("./GroupView.tsx");
  const settings = settingsPanelSource();
  const note = read("./FolderTrustNote.tsx");

  it("a room passes its Fuigo members, chosen by the engine their selection runs on; a bot's settings pass the bot", () => {
    expect(group).toContain("<FolderTrustNote folder={shownCwd} members={fuigoMembers} />");
    expect(group).toContain('i.driverKind === "fuigoAgent"');
    expect(settings).toContain("<FolderTrustNote folder={bot.cwd} botId={bot.id} threadId={bot.threadId} />");
  });

  it("asks the server about each subject and forgets per subject, so a card's record under a bot's engine key is reached", () => {
    expect(note).toContain("Promise.all(subjects.map(query))");
    // MAIN RULING G2/F08: every Forget uses a returned exact key, even after the folder changes.
    expect(note).toContain("folderTrustForgetKeyPath(target(subjects[0]?.id), key)");
    expect(note).toContain("result.status.record?.key");
  });
});

// 1.0.4: a "Don't trust" answer can be undone from the screen
describe("undoing a Don't trust (1.0.4)", () => {
  const rejected = (over: Partial<FolderTrustStatus> = {}): FolderTrustResult[] => [
    { subject: { id: "b1", name: "" }, status: status({ folder: "/data/workspaces/b1/threads/t1", record: { decision: "reject", decidedAt: 1, source: "card" }, ...over }) },
  ];
  const view = (results: FolderTrustResult[], over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(createElement(FolderTrustNoteView, { folder: undefined, results, error: null, busy: false, onForget: () => {}, onTrust: () => {}, conversation: true, ...over }));

  it("the Access note names the conversation's own folder and offers Trust and Forget on it", () => {
    const html = view(rejected());
    expect(html).toContain('data-testid="folder-trust-folder"');
    expect(html).toContain("/data/workspaces/b1/threads/t1");
    expect(html).toContain("Not trusted");
    expect(html).toContain(">Trust this folder<");
    expect(html).toContain(">Forget<");
    expect(html).toContain("The bot&#x27;s files and tools still work");
    expect(html).not.toContain("Fuigo asks before it uses a folder");
  });

  it("offers no Trust on a trusted folder, one the user's own Fuigo already trusts, or nothing to trust", () => {
    expect(view(rejected({ record: { decision: "trust", decidedAt: 1, source: "card" } }))).not.toContain("Trust this folder");
    expect(view(rejected({ upstreamTrusted: true }))).not.toContain("Trust this folder");
    expect(view(rejected({ sources: [] }))).not.toContain("Trust this folder");
    expect(view(rejected(), { onTrust: undefined })).not.toContain("Trust this folder");
  });

  it("the chat notice carries a Trust this folder button for a conversation, and none without one", () => {
    const withButton = renderToStaticMarkup(createElement(FolderTrustRow, { kind: "withheld", sources: "AGENTS.md", botId: "b1", threadId: "t1" }));
    expect(withButton).toContain("Folder not trusted: AGENTS.md left out");
    expect(withButton).toContain('data-testid="folder-trust-row-trust"');
    expect(withButton).toContain(">Trust this folder<");
    expect(renderToStaticMarkup(createElement(FolderTrustRow, { kind: "withheld", sources: "AGENTS.md" }))).not.toContain("Trust this folder");
    expect(renderToStaticMarkup(createElement(FolderTrustRow, { kind: "late", sources: "AGENTS.md", botId: "b1", threadId: "t1" }))).not.toContain("Trust this folder");
  });

  it("a phone keeps the notice and carries no Trust this folder button (S7)", () => {
    const row = renderToStaticMarkup(createElement(FolderTrustRow, { kind: "withheld", sources: "AGENTS.md", botId: "b1", threadId: "t1", phone: true }));
    expect(row).toContain("Folder not trusted: AGENTS.md left out");
    expect(row).not.toContain("folder-trust-row-trust");
    expect(row).not.toContain("Trust this folder");
  });
});

describe("the chip for a decline passed to Fuigo (S5a, U2)", () => {
  const key = "/work/main";
  const U2 = "You chose not to trust /work/main, and Murage passed that answer to Fuigo for this folder. To change it, forget /work/main in this conversation's folder settings.";
  it("reads U2's text byte for byte in the row and the sidebar, with no Trust button", () => {
    const notice = folderTrustNotice(folderTrustPassedName(key))!;
    const html = renderToStaticMarkup(createElement(FolderTrustRow, { kind: notice.kind, sources: notice.sources, forgetKey: notice.key, botId: "b1", threadId: "t1" }));
    const text = html.replaceAll("&#x27;", "'");
    expect(text.replace(/<[^>]*>/gu, "")).toBe(U2);
    expect(text).toContain(`title="${U2}"`);
    expect(html).not.toContain("Trust this folder");
    expect(html).not.toContain("folder-trust-row-trust");
    expect(folderTrustLabel(folderTrustPassedName(key))).toBe(U2);
  });
});

it("does not call an unstamped Murage record effective on generation 2", () => {
  const legacy = { gated: true, sources: ["AGENTS.md"], trustGeneration: 2, record: { decision: "trust", source: "picker", decidedAt: 1 } } as import("./FolderTrustNote").FolderTrustStatus;
  expect(folderTrustStatusLabel(legacy)).toBe("Trusted before Fuigo 1.0.35. Fuigo asks once more");
});

describe("the last turn line for withheld folder settings", () => {
  const lastTurn = (reason: NonNullable<FolderTrustStatus["lastObserved"]>["reason"]) => {
    const html = render([result("Fuigo", { lastObserved: { kind: "configuration-withheld", reason, revision: "r1" } })]);
    const line = /data-testid="folder-trust-last-turn">(.*?)<\/div>/su.exec(html)?.[1] ?? "";
    return line.replace(/<[^>]*>/gu, "").replace(/\s+/gu, " ").trim();
  };

  it("names a real reason and adds nothing for reason none, never a raw key", () => {
    expect(lastTurn("unsafe-key")).toBe("Last turn: Folder settings withheld. The folder key is not valid.");
    expect(lastTurn("none")).toBe("Last turn: Folder settings withheld.");
    expect(lastTurn(undefined)).toBe("Last turn: Folder settings withheld.");
  });
});
