// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.6: Murage's own read-only thread recall (thread_search, thread_list,
// thread_read on the murage-memory mount) runs with no card at Ask on every
// engine, from the one shared table (shared/own-servers.ts OWN_UNASKED and
// OWN_READS). Claude, Codex and Fuigo agree. A write keeps its card, and a
// foreign server's tool of the same name is judged like any other foreign
// tool, so it asks at Ask.
import { describe, expect, it } from "vitest";

import { autoVerdict } from "./auto-approve.ts";
import { claudeOwnUnaskedTools } from "./drivers/claude.ts";
import { routeDelivery, type HookDelivery, type RouteContext } from "./drivers/codex-hook.ts";
import { fuigoMemoryAllowOnce, newFuigoMemoryAlias } from "./drivers/acp/fuigo-memory-permission.ts";
import { GATE_UNASKED } from "./drivers/pi-permission-gate.ts";
import { isOwnHandlerCarded, isOwnQuiet, isOwnRead, isOwnUnasked } from "../shared/own-servers.ts";
import { hermesOwnUnasked } from "./drivers/acp/hermes.ts";
import { cursorOwnReadAllow } from "./drivers/acp/cursor.ts";
import type { GrantCall } from "../shared/app-action-grant.ts";
import type { McpMountRecord } from "../shared/mount-identity.ts";

const THREAD_TOOLS = ["thread_search", "thread_list", "thread_read"] as const;
const ASK = { autoApprove: false } as const;
const MOUNTS: McpMountRecord[] = [
  { engineName: "murage-memory", mountId: "own:memory", provenance: "own" },
  { engineName: "agents", mountId: "own:agents", provenance: "own" },
  { engineName: "crm", mountId: "custom:crm", provenance: "custom" },
];

describe("the shared table", () => {
  it.each(THREAD_TOOLS)("own:memory/%s is an own read, so it runs unasked at every level", (tool) => {
    expect(isOwnUnasked("own:memory", tool)).toBe(true);
    expect(isOwnRead("own:memory", tool)).toBe(true);
    // matched by Murage's own mount, never by the tool name alone
    expect(isOwnUnasked("custom:crm", tool)).toBe(false);
    expect(isOwnRead("custom:crm", tool)).toBe(false);
    expect(isOwnUnasked("own:agents", tool)).toBe(false);
  });

  it("Pi's inline copy carries the same thread tools", () => {
    expect(GATE_UNASKED.find(([mount]) => mount === "own:memory")?.[1]).toEqual(expect.arrayContaining([...THREAD_TOOLS]));
  });
});

describe("Claude at Ask", () => {
  it("pre-allows the three thread tools on murage-memory by exact name, and no write that asks", () => {
    const memory = claudeOwnUnaskedTools("memory");
    for (const tool of THREAD_TOOLS) expect(memory).toContain(`mcp__murage-memory__${tool}`);
    expect(memory).not.toContain("mcp__murage-memory");
    expect(claudeOwnUnaskedTools("agents")).not.toContain("mcp__agents__publish_site");
  });

  it("a foreign server's thread_search, filed through the broker, raises a card", () => {
    const call: GrantCall = { engine: "claude", toolCall: { name: "mcp__crm__thread_search", input: { query: "invoice" } }, mcpMounts: MOUNTS };
    expect(autoVerdict(ASK, "mcp__crm__thread_search", "thread_search", { call }).approve).toBeNull();
  });

  it("a write filed through the broker raises a card", () => {
    const call: GrantCall = { engine: "claude", toolCall: { name: "mcp__agents__publish_site", input: { name: "shop" } }, mcpMounts: MOUNTS };
    expect(autoVerdict(ASK, "mcp__agents__publish_site", "publish the site shop", { call }).approve).toBeNull();
  });
});

describe("Codex at Ask", () => {
  const ctx: RouteContext = { project: "/work/project", home: "/work/home", mounts: MOUNTS };
  const delivery = (tool_name: string, tool_input: unknown): HookDelivery => ({ tool_name, tool_input, tool_use_id: "u1", turn_id: "t1", cwd: "/work/project" });

  it.each(THREAD_TOOLS)("%s on murage-memory runs with no card", (tool) => {
    expect(routeDelivery(delivery(`mcp__murage-memory__${tool}`, { query: "invoice" }), ctx)).toEqual({ route: "allow", final: true, why: "own-unasked" });
    // as Codex writes the server name
    expect(routeDelivery(delivery(`mcp__murage_memory__${tool}`, { query: "invoice" }), ctx)).toEqual({ route: "allow", final: true, why: "own-unasked" });
  });

  it("a foreign server's thread_search is not final here and the approval path raises a card", () => {
    expect(routeDelivery(delivery("mcp__crm__thread_search", { query: "invoice" }), ctx)).toEqual({ route: "allow", final: false, why: "custom" });
    const call: GrantCall = { engine: "codex", toolCall: { name: "mcp__crm__thread_search", input: { query: "invoice" } }, mcpMounts: MOUNTS };
    expect(autoVerdict(ASK, "thread_search", "thread_search", { call }).approve).toBeNull();
  });

  it("a write asks", () => {
    expect(routeDelivery(delivery("mcp__agents__publish_site", { name: "shop" }), ctx)).toMatchObject({ route: "ask", tool: "publish_site" });
  });

  it.each(THREAD_TOOLS)("the shared verdict answers %s on Codex's own mount at Ask", (tool) => {
    const call: GrantCall = { engine: "codex", toolCall: { name: `mcp__murage-memory__${tool}`, input: { query: "invoice" } }, mcpMounts: MOUNTS };
    expect(autoVerdict(ASK, tool, tool, { call })).toMatchObject({ source: "own-unasked", rule: `own:memory/${tool}` });
  });
});

describe("Fuigo at Ask", () => {
  const alias = newFuigoMemoryAlias();
  const once = [{ optionId: "once", kind: "allow_once" }];
  const fuigoMounts: McpMountRecord[] = [
    { engineName: alias, mountId: "own:memory", provenance: "own" },
    { engineName: "agents", mountId: "own:agents", provenance: "own" },
    { engineName: "crm", mountId: "custom:crm", provenance: "custom" },
  ];
  const stamped = (name: string, input: unknown = { query: "invoice" }): GrantCall =>
    ({ engine: "acp", toolIdentity: { namespace: "mcp", name }, toolCall: { name, input }, mcpMounts: fuigoMounts });

  it.each(THREAD_TOOLS)("%s under this turn's memory alias is allowed once and the shared verdict needs no card", (tool) => {
    expect(fuigoMemoryAllowOnce({ _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: `${alias}__${tool}` } } }, once, alias)).toBe("once");
    expect(autoVerdict(ASK, tool, tool, { call: stamped(`${alias}__${tool}`) })).toMatchObject({ source: "own-unasked", rule: `own:memory/${tool}` });
  });

  it("a foreign server's thread_search is never allowed by the memory rule and raises a card", () => {
    expect(fuigoMemoryAllowOnce({ _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: "crm__thread_search" } } }, once, alias)).toBeNull();
    expect(autoVerdict(ASK, "thread_search", "thread_search", { call: stamped("crm__thread_search") }).approve).toBeNull();
  });

  it("a write raises a card", () => {
    expect(autoVerdict(ASK, "publish_site", "publish the site shop", { call: stamped("agents__publish_site", { name: "shop" }) }).approve).toBeNull();
  });
});

// 1.0.25 core (q1025-memcore r17; OPUS :10820 HIGH 3, ASTRA :10822, lane OPEN C): memory_forget on Murage's own memory mount raises no card
// on any engine at Ask while the MURAGE_MEMCORE switch is on (design section 6), and with the switch off no engine list, rule or verdict
// names it: every engine is handed exactly what the build without it handed. Owners: these rows = q1025-memcore; the tables = their own files.
describe("memory_forget at Ask follows the MURAGE_MEMCORE switch", () => {
  const withSwitch = <T>(on: boolean, read: () => T): T => {
    const before = process.env.MURAGE_MEMCORE;
    if (on) process.env.MURAGE_MEMCORE = "1"; else delete process.env.MURAGE_MEMCORE;
    try { return read(); } finally { if (before === undefined) delete process.env.MURAGE_MEMCORE; else process.env.MURAGE_MEMCORE = before; }
  };
  const ctx: RouteContext = { project: "/work/project", home: "/work/home", mounts: MOUNTS };
  const delivery: HookDelivery = { tool_name: "mcp__murage-memory__memory_forget", tool_input: { noteIds: ["n1"] }, tool_use_id: "u1", turn_id: "t1", cwd: "/work/project" };
  const alias = newFuigoMemoryAlias();
  const verdict = (engine: "claude" | "codex" | "acp") => {
    const name = engine === "acp" ? `${alias}__memory_forget` : "mcp__murage-memory__memory_forget";
    const mounts = engine === "acp" ? [{ engineName: alias, mountId: "own:memory", provenance: "own" } as McpMountRecord] : MOUNTS;
    const call: GrantCall = { engine, ...(engine === "acp" ? { toolIdentity: { namespace: "mcp", name } } : {}), toolCall: { name, input: { noteIds: ["n1"] } }, mcpMounts: mounts };
    const made = autoVerdict(ASK, engine === "claude" ? name : "memory_forget", "memory_forget", { call });
    return made.approve === null ? "card" : `${made.source} ${made.rule}`;
  };
  const read = () => ({
    table: [isOwnUnasked("own:memory", "memory_forget"), isOwnQuiet("own:memory", "memory_forget"), isOwnUnasked("custom:crm", "memory_forget")],
    claudeList: claudeOwnUnaskedTools("memory").includes("mcp__murage-memory__memory_forget"),
    hermesList: hermesOwnUnasked().includes("mcp__murage_memory__memory_forget"),
    codexHook: (route => route.route === "allow" ? route.why : route.route)(routeDelivery(delivery, ctx)),
    verdicts: [verdict("claude"), verdict("codex"), verdict("acp")],
  });

  it("W-FORGET-NOCARD-ON with the switch on, Claude, Hermes, Codex and Fuigo run memory_forget of the own memory mount with no card at Ask", () => {
    expect(withSwitch(true, read)).toEqual({ table: [true, true, false], claudeList: true, hermesList: true, codexHook: "own-unasked",
      verdicts: ["own-unasked own:memory/memory_forget", "own-unasked own:memory/memory_forget", "own-unasked own:memory/memory_forget"] });
  });

  it("W-FORGET-NOCARD-OFF with the switch off, no list names memory_forget and a call for it is not run unasked on any engine", () => {
    const off = withSwitch(false, read);
    expect({ ...off, codexHook: off.codexHook === "own-unasked" }).toEqual({ table: [false, false, false], claudeList: false, hermesList: false, codexHook: false, verdicts: ["card", "card", "card"] });
    // the lists with the switch off are the lists with the name taken out of the switch-on lists, and nothing else moves
    expect(withSwitch(false, () => [claudeOwnUnaskedTools("memory"), hermesOwnUnasked()])).toEqual(withSwitch(true, () => [claudeOwnUnaskedTools("memory"), hermesOwnUnasked()]).map(list => list.filter(name => !name.endsWith("__memory_forget"))));
  });

  it("W-FORGET-NOCARD-FUIGO Fuigo's one-time allow answers for memory_forget under this turn's memory alias only while the switch is on, and never for a foreign server", () => {
    const once = [{ optionId: "once", kind: "allow_once" }], stamped = (name: string) => ({ _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name } } });
    const fuigo = () => [fuigoMemoryAllowOnce(stamped(`${alias}__memory_forget`), once, alias), fuigoMemoryAllowOnce(stamped("crm__memory_forget"), once, alias), fuigoMemoryAllowOnce(stamped(`${alias}__memory_save`), once, alias)];
    expect({ on: withSwitch(true, fuigo), off: withSwitch(false, fuigo), piTable: GATE_UNASKED.filter(([, tools]) => tools.includes("memory_forget")).map(([mount]) => mount) })
      .toEqual({ on: ["once", null, "once"], off: [null, null, "once"], piTable: ["own:memory"] });
  });
});

// BROWSERUPLOAD-1027: an upload waits on Murage's one card (server/index.ts askBrowserUpload), so no engine puts its own in front of it, at any
// level; every other browser tool is asked about as before. The card itself, per level: server/browser-lock-turn-api.test.ts.
describe("agent_browser_upload has one card, Murage's, on every engine", () => {
  const mounts: McpMountRecord[] = [{ engineName: "browser", mountId: "own:browser", provenance: "own" }, { engineName: "shop", mountId: "custom:shop", provenance: "custom" }];
  const TOOL = "agent_browser_upload", input = { files: ["/work/cv.pdf"], site: "jobs.example.com" };
  const verdict = (engine: "claude" | "codex" | "acp", bot: Parameters<typeof autoVerdict>[0], tool: string, server = "browser") => {
    const name = engine === "acp" ? `${server}__${tool}` : `mcp__${server}__${tool}`;
    const call: GrantCall = { engine, ...(engine === "acp" ? { toolIdentity: { namespace: "mcp", name } } : {}), toolCall: { name, input }, mcpMounts: mounts };
    return autoVerdict(bot, engine === "claude" ? name : tool, tool, { call });
  };
  it("is a handler-carded own tool of the browser mount only", () => {
    expect([isOwnHandlerCarded("own:browser", TOOL), isOwnHandlerCarded("custom:shop", TOOL), isOwnRead("own:browser", TOOL)]).toEqual([true, false, false]);
  });
  it("Claude, Codex, Pi, Hermes and Cursor are handed it as unasked, and no other browser tool", () => {
    expect(claudeOwnUnaskedTools("browser")).toEqual([`mcp__browser__${TOOL}`]);
    expect(routeDelivery({ tool_name: `mcp__browser__${TOOL}`, tool_input: input, tool_use_id: "u1", turn_id: "t1", cwd: "/work/project" }, { project: "/work/project", home: "/work/home", mounts })).toEqual({ route: "allow", final: true, why: "own-unasked" });
    expect(GATE_UNASKED.find(([mount]) => mount === "own:browser")?.[1]).toEqual([TOOL]);
    expect(hermesOwnUnasked().filter(tool => tool.includes("browser"))).toEqual([`mcp__browser__${TOOL}`]);
    expect(cursorOwnReadAllow({ integrations: { browser: {} } } as never)).toEqual([`Mcp(browser:${TOOL})`]);
    expect(cursorOwnReadAllow({ integrations: {} } as never)).toEqual([]);
  });
  it.each([["Ask", { autoApprove: false }], ["Automatic", { autoApprove: true }], ["Full access", { autoApprove: true, fullAccess: true }]] as const)("at %s the shared verdict raises no card in front of that one", (_level, bot) => {
    for (const engine of ["claude", "codex", "acp"] as const) expect(verdict(engine, bot, TOOL).approve).toBeTruthy();
  });
  it("another browser tool and another server's tool of that name still ask at Ask", () => {
    for (const engine of ["claude", "codex", "acp"] as const) {
      expect(verdict(engine, ASK, "agent_browser_click").approve).toBeNull();
      expect(verdict(engine, ASK, TOOL, "shop").approve).toBeNull();
    }
  });
});
