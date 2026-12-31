// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Murage's own MCP servers (lanes/release103/APP-GRANT-DESIGN-FINAL.AGREED-r10.md
// Rule 51). Two statements that do not contradict: an own-server tool that
// asks is judged like any other ask; an own-server tool that never asks is
// listed here with the boundary that stands in for the ask, named per tool.
// This is the one table every engine reads (Claude pre-allows exactly these,
// ACP's hosted tools, Pi's unasked rows are its exact mount/tool pairs). A
// tool on an own mount that is NOT in OWN_UNASKED asks.

import { PHONE_TOOL_NAMES } from "./phone-jobs-contract.ts";

/** The built-in own mounts, by the `mountId` suffix of Rule 54
 * (`own:<builtin>`), with the server name each driver mounts them under. */
export const OWN_BUILTINS = {
  connector: "murage_connectors",
  memory: "murage-memory",
  agents: "agents",
  muragebox: "muragebox",
  computer: "computer",
  browser: "browser",
  phone: "phone",
  phoneJobs: "phoneJobs",
  dweb: "dweb",
} as const;

export type OwnBuiltin = keyof typeof OWN_BUILTINS;

/** Murage's own web search on the agents mount (CODEX-WEB-1020). A Codex turn with this mount has no native search (codex.ts
 *  turns it off there), so this is its search. */
export const OWN_WEB_SEARCH_TOOL = "web_search";

/** The Settings search providers under which own web_search runs with no card: the free default ("engine" and "auto" both go to
 *  Parallel then DuckDuckGo, anonymous, no account and no charge) and "off" (the handler refuses before anything leaves). Every
 *  other value is a paid provider the owner chose (flux, tavily, exa, firecrawl): it keeps the OWN_ALWAYS_ASK card. */
export const OWN_WEB_SEARCH_NO_CARD_PROVIDERS: readonly string[] = ["engine", "auto", "off"];

let ownWebSearchProvider: (() => string | undefined) | undefined;
/** The server names where the live provider setting is read (server/index.ts, beside the config). Unset, the search asks. */
export function setOwnWebSearchProviderProbe(probe: (() => string | undefined) | undefined): void { ownWebSearchProvider = probe; }

/** Whether own:agents/web_search runs with no card right now. Read per call, never stored on a turn, so a switch to a paid
 *  provider asks on the next call. Fail-closed: no probe, a probe that throws, or a value outside the list is an ask. The table
 *  is not changed by this: web_search is an OWN_ALWAYS_ASK row and never an OWN_UNASKED one, so no engine pre-allows it. */
export function ownWebSearchRunsUnasked(mountId: string, tool: string): boolean {
  if (mountId !== "own:agents" || tool !== OWN_WEB_SEARCH_TOOL || !ownWebSearchProvider) return false;
  try {
    const provider = ownWebSearchProvider();
    return typeof provider === "string" && OWN_WEB_SEARCH_NO_CARD_PROVIDERS.includes(provider);
  } catch { return false; }
}

/** N1 (1.0.21): `web_read {result}` names a result id the server minted for this turn's own web_search. A pure rule on the call's
 *  shape: it reads and changes no turn state, so an ask judged several times gets one answer. Every condition (audience, level,
 *  settings, budget, liveness) is enforced once per call at the route, which answers a refusal with no network for an id that is
 *  not live. `url` and `handle` reads never match, so they keep today's card. */
export const WEB_RESULT_ID = /^[0-9a-f]{4}-\d{1,3}-\d{1,2}$/;
export function ownWebReadResultRunsUnasked(mountId: string, tool: string, input: unknown): boolean {
  if (mountId !== "own:agents" || tool !== "web_read" || !input || typeof input !== "object" || Array.isArray(input)) return false;
  if (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) return false;
  const record = input as Record<string, unknown>;
  return Object.keys(record).every(key => key === "result" || key === "offset" || key === "length")
    && typeof record.result === "string" && WEB_RESULT_ID.test(record.result);
}

export interface OwnUnaskedRow {
  mount: `own:${OwnBuiltin}`;
  tools: readonly string[];
  /** the enforcement that stands in for the ask */
  boundary: string;
}

export const OWN_UNASKED: readonly OwnUnaskedRow[] = [
  {
    mount: "own:memory",
    tools: ["memory_search", "memory_get", "memory_save", "memory_propose_correction", "memory_forget"],
    boundary: "the handler scopes every call by the bot id of the mount's own session; handle and handles[].handle are turn-local record handles; the effect is confined to that bot's memory; memory_forget exists only on the mount of the owner's own typed line and the route refuses every other caller",
  },
  {
    mount: "own:memory",
    tools: ["thread_search", "thread_list", "thread_read"],
    boundary: "read-only thread recall (server/thread-recall.ts): the thread set is recallThreads of the mount's own session, recomputed from the live roster on every call; every row passes the reader door; 12 calls per turn",
  },
  {
    mount: "own:agents",
    tools: [
      "list_bots", "get_bot", "check_delegation", "wait_delegation", "get_permission_status", "list_routines", "skills_list",
      "list_reference_packs", "list_prompt_blocks", "get_prompt_block", "list_image_models", "tool_result_read", "murage_help",
      "project_read_messages", "venue_read_messages", "email_list", "email_read", "search_library", "list_teammate_cards", "propose_card_triage",
    ],
    boundary: "read handlers over Murage's own records for this bot's permitted roster; bot_id resolves against the roster; email_list and email_read read only the bot's own inbox with its own key, on a turn the email mount admitted, every sender-written field fenced (server/email/tools.ts)",
  },
  {
    mount: "own:agents",
    tools: [
      "ask_bot", "delegate_bot", "project_assign", "project_accept", "project_card_manage", "project_review_assign",
      "project_criteria", "project_blocked", "project_brief_update", "project_card_update", "project_review_result",
      "project_suggest", "project_summary_update", "project_bring_in",
    ],
    boundary: "every addressing-looking leaf is a roster id resolved against the owner's own bots; the receiving bot's turn raises its own cards; project_bring_in refuses material from anyone but the owner",
  },
  {
    mount: "own:agents",
    tools: ["allow_for_task"],
    boundary: "granted only for an owner-origin turn at depth 0 with no event id, from an owner-proven surface, for a place the latest owner message names",
  },
  {
    mount: "own:agents",
    tools: [
      "project_propose", "propose_outcome", "propose_routine", "propose_routine_action", "request_bot_access", "request_credential", "ask_user", "show_widget", "update_widget",
      "project_done", "add_mcp_server",
    ],
    boundary: "each files a proposal the owner accepts in the app; nothing is granted, created, connected or signed off until then",
  },
  {
    mount: "own:agents",
    tools: ["create_bot", "update_bot", "archive_bot", "restore_bot", "move_bot", "set_team_lead"],
    boundary: "Chief-only, revision-checked management over the owner's own roster; a created bot starts with apps, peer comms and computer control off",
  },
  {
    mount: "own:agents",
    tools: ["propose_library_add"],
    boundary: "owner-only proposal bound to a pinned revision; Add requires the owner's Library card tap, except for signed shipped templates with a clean Guard scan at No limits",
  },
  // The per-handler rows of Rule 51, read in code at build step 3:
  {
    mount: "own:agents",
    tools: ["send_voice_note"],
    boundary: "posts into the owner's own chat; no recipient leaf",
  },
  {
    mount: "own:agents",
    tools: ["generate_image"],
    boundary: "runs its own image-approval card (server/image-approval.ts) before any request leaves",
  },
  {
    mount: "own:agents",
    tools: ["venue_post"],
    boundary: "VENUE-POST-1017: mounted only on the owner's own proven line that carried a Post in… pick (MURAGE_VENUE_POST); the handler re-checks the pick, the room and the request line on every call, posts only at Full access or No limits, and holds every Ask or Auto post on Murage's own Post it / Don't post card",
  },
  {
    mount: "own:agents",
    tools: ["email_send", "email_reply", "email_trust_offer"],
    boundary: "the handler applies the bot's email setting (3.3) and holds every send that policy does not clear on Murage's own Send / Don't send card before any request leaves; Flux enforces the same inbox policy server-side; email_trust_offer only files a proposal the owner answers (server/email/tools.ts)",
  },
  {
    mount: "own:agents",
    tools: ["save_prompt_block", "save_reference_pack"],
    boundary: "writes only this bot's image library on an owner-audience turn (/api/internal/image-prompt-block, image-library-audience.ts); leaves are a name, text, reference ids and a version",
  },
  {
    mount: "own:browser",
    tools: ["agent_browser_upload"],
    boundary: "BROWSERUPLOAD-1027: below No limits the route holds every upload on Murage's own card, which names the files and the checked site, before any byte reaches the page (server/index.ts askBrowserUpload); the folders, key and private-data rules hold at every level (server/browser-upload-files.ts)",
  },
  {
    mount: "own:dweb",
    tools: ["dweb_status", "dweb_repo_status", "dweb_opencode_models"],
    boundary: "reads of Murage's own dweb state",
  },
  {
    mount: "own:phoneJobs",
    tools: PHONE_TOOL_NAMES,
    boundary: "1.0.9 phone tools (ruling in the ledger): the live phone authority, the grant intersection and the phone's own confirmation card are the gate; the owner started the turn directly",
  },
];

/** Own tools that ASK on every engine, by design (Rule 51). */
export const OWN_ALWAYS_ASK: readonly { mount: `own:${OwnBuiltin}`; tool: string }[] = [
  { mount: "own:agents", tool: "publish_site" },
  { mount: "own:agents", tool: "take_down_site" },
  { mount: "own:agents", tool: "skill_manage" },
  { mount: "own:agents", tool: "skill_switch" },
  { mount: "own:dweb", tool: "dweb_opencode_run" },
  // per handler, read at build step 3: a workspace path leaf (relative_path,
  // the file a report is saved from) or text that leaves the machine (a
  // search query) is judged by the verdict, so these ask
  { mount: "own:agents", tool: "resolve_image_reference" },
  { mount: "own:agents", tool: "register_artifact" },
  // CODEX-WEB-1020: web_search stays in this table. Its one exception is read live, per call (ownWebSearchRunsUnasked above):
  // no card while the search provider in Settings is the free default. A paid provider the owner chose keeps this ask.
  { mount: "own:agents", tool: "web_search" },
  { mount: "own:agents", tool: "web_read" },
];

/** Own tools whose handler is the only place they are cleared or held (BOT-EMAIL-MURAGE-109 3.2): every engine reaches the handler at
 *  every access level, with no engine card in front of Murage's own email card. Each is also an OWN_UNASKED row. */
export const OWN_HANDLER_CARDED: readonly { mount: `own:${OwnBuiltin}`; tool: string; /** the agents-mount env key that admits it on a turn */ mountEnv?: string }[] = [
  { mount: "own:agents", tool: "email_send" },
  { mount: "own:agents", tool: "email_reply" },
  { mount: "own:agents", tool: "email_trust_offer" },
  { mount: "own:agents", tool: "propose_library_add" },
  // VENUE-POST-1017: admitted only on a turn that mounts it (agentsIntegration sets MURAGE_VENUE_POST=1); held on the Post it card
  { mount: "own:agents", tool: "venue_post", mountEnv: "MURAGE_VENUE_POST" },
  // BROWSERUPLOAD-1027: a file leaves the computer, so it waits on Murage's one upload card below No limits
  { mount: "own:browser", tool: "agent_browser_upload" },
];

/** Whether an own tool is handler-carded: its mount and exact name are an OWN_HANDLER_CARDED row (and so also an OWN_UNASKED one). */
export function isOwnHandlerCarded(mountId: string, tool: string): boolean {
  return OWN_HANDLER_CARDED.some((row) => row.mount === mountId && row.tool === tool) && isOwnUnasked(mountId, tool);
}

/** Bot email (1.0.9, BOT-EMAIL-MURAGE-109 3.1): the email tools exist on a turn only when its email mount listed them, so an engine is
 *  handed them on a pre-allow list or an ask-free matcher only then: mode "send" lists all five, "read" lists email_list and email_read,
 *  and with no mode (the probe off, or a turn email does not mount on) none, so every engine's lists equal the build without email. */
const OWN_EMAIL_READ_TOOLS: readonly string[] = ["email_list", "email_read"];
const OWN_EMAIL_TOOLS: readonly string[] = [...OWN_EMAIL_READ_TOOLS, "email_send", "email_reply", "email_trust_offer"];
export function ownToolListedOnTurn(tool: string, emailMode: string | undefined): boolean {
  if (!ownToolSwitchedOn(tool)) return false;
  if (!OWN_EMAIL_TOOLS.includes(tool)) return true;
  if (emailMode === "send") return true;
  return emailMode === "read" && OWN_EMAIL_READ_TOOLS.includes(tool);
}

/** 1.0.25 core (q1025-memcore r17, OPUS :10820 HIGH 3): memory_forget exists only while the MURAGE_MEMCORE switch is on. With the switch off
 *  no engine is handed its name on a pre-allow list or an ask-free rule and no table answers for it, so every engine's lists equal the
 *  build without it. Read at call time; in a browser bundle (no process) the switch reads as off. (R15G q1026-gg-drivers: restored after
 *  the plain fold c6ec967503 dropped it here while Pi's gate kept it.) */
export function ownToolSwitchedOn(tool: string): boolean {
  return tool !== "memory_forget" || (typeof process !== "undefined" && process.env?.MURAGE_MEMCORE === "1");
}

/** The own tools a mount still offers while their switch is off (memory_forget asks then, H126). An engine that pre-approves the whole
 *  mount with no per-call gate of Murage's asks for them: a Cloud home's Codex by name, an old desktop Codex for the whole mount. */
export function ownToolsSwitchedOff(mountId: string | undefined): string[] {
  return mountId === "own:memory" ? ["memory_forget"].filter((tool) => !ownToolSwitchedOn(tool)) : [];
}

/** Whether an own tool runs unasked: its mount and its exact name are a row (and its switch, if it has one, is on). */
export function isOwnUnasked(mountId: string, tool: string): boolean {
  return ownToolSwitchedOn(tool) && OWN_UNASKED.some((row) => row.mount === mountId && row.tools.includes(tool));
}

/** Whether an own tool asks on every engine: its mount and exact name are an OWN_ALWAYS_ASK row. */
export function isOwnAlwaysAsk(mountId: string, tool: string): boolean {
  return OWN_ALWAYS_ASK.some((row) => row.mount === mountId && row.tool === tool);
}

/** The OWN_ALWAYS_ASK pair an engine's MCP-qualified name spells
 * (`mcp__<server>__<tool>`, or `<server>__<tool>` as a dispatcher names it),
 * as `own:<builtin>/<tool>`, or undefined. A bare tool name never matches:
 * it could be an engine's own tool of the same name. */
export function ownAlwaysAskByName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const bare = name.startsWith("mcp__") ? name.slice("mcp__".length) : name;
  for (const row of OWN_ALWAYS_ASK) {
    const server = OWN_BUILTINS[row.mount.slice("own:".length) as OwnBuiltin];
    if (bare === `${server}__${row.tool}`) return `${row.mount}/${row.tool}`;
  }
  return undefined;
}

/** The two tables never name the same mount and tool: one tool cannot both
 * run unasked and ask on every engine. Checked when this module loads. */
export function assertOwnAskTablesDisjoint(
  unasked: readonly OwnUnaskedRow[] = OWN_UNASKED,
  always: readonly { mount: string; tool: string }[] = OWN_ALWAYS_ASK,
): void {
  const both = always.filter((row) => unasked.some((u) => u.mount === row.mount && u.tools.includes(row.tool)));
  if (both.length) throw new Error(`own-servers: OWN_ALWAYS_ASK and OWN_UNASKED both name ${both.map((row) => `${row.mount}/${row.tool}`).join(", ")}`);
}
assertOwnAskTablesDisjoint();

/** The OWN_UNASKED rows that only read Murage's own records: the roster
 * and its lookups, memory search and get, thread recall, dweb status. These run with no
 * card at every level on every engine (Claude and Codex never ask for
 * them), Ask included. Every other own tool keeps its level's rules. */
export const OWN_READS: readonly { mount: `own:${OwnBuiltin}`; tools: readonly string[] }[] = [
  { mount: "own:memory", tools: ["memory_search", "memory_get", "thread_search", "thread_list", "thread_read"] },
  { mount: "own:agents", tools: OWN_UNASKED.find((row) => row.mount === "own:agents")!.tools },
  { mount: "own:dweb", tools: ["dweb_status", "dweb_repo_status", "dweb_opencode_models"] },
];

/** The owner's phone tools, run with no desktop card at every level on every engine. Not reads: add, change, compose
 * and dial act, but the live phone authority, the grant intersection and the phone's own confirmation card are the gate
 * (OWN_UNASKED ruling). Kept apart from OWN_READS so that set stays read-only. */
export const PHONE_PREALLOWED: readonly { mount: "own:phoneJobs"; tools: readonly string[] }[] = [
  { mount: "own:phoneJobs", tools: PHONE_TOOL_NAMES },
];

/** 1.0.24 memhold (MAIN-RULING memory): a bot writing its own memory is never an edge. These run with no desktop card at every
 * level on every engine, Ask included; the memory route's own authority and evidence checks are the gate. */
export const OWN_MEMORY_WRITES: readonly { mount: "own:memory"; tools: readonly string[] }[] = [
  { mount: "own:memory", tools: ["memory_save", "memory_propose_correction", "memory_forget"] },
];

/** Whether an own tool runs with no desktop card as a read, a phone tool or an own memory write: an OWN_READS, PHONE_PREALLOWED
 * or OWN_MEMORY_WRITES row, and an OWN_UNASKED one. */
export function isOwnQuiet(mountId: string, tool: string): boolean {
  return (isOwnRead(mountId, tool) || [...PHONE_PREALLOWED, ...OWN_MEMORY_WRITES].some((row) => row.mount === mountId && row.tools.includes(tool))) && isOwnUnasked(mountId, tool);
}

/** Whether an own tool only reads: its mount and exact name are an OWN_READS row (and so also an OWN_UNASKED one). */
export function isOwnRead(mountId: string, tool: string): boolean {
  return OWN_READS.some((row) => row.mount === mountId && row.tools.includes(tool)) && isOwnUnasked(mountId, tool);
}

/** Rule 56a step 1: operation-level classifications that outrank the key
 * vocabularies, keyed by (mount, tool, key). `*` matches every tool of the
 * mount. These leaves are handles Murage resolves, never people. */
export const OWN_SCHEMA_OVERRIDES: readonly { mount: `own:${OwnBuiltin}`; tool: string; key: string; as: "object" }[] = [
  { mount: "own:memory", tool: "memory_get", key: "handle", as: "object" },
  { mount: "own:memory", tool: "memory_get", key: "handles[].handle", as: "object" },
  { mount: "own:memory", tool: "memory_propose_correction", key: "handle", as: "object" },
  { mount: "own:memory", tool: "memory_propose_correction", key: "handles[].handle", as: "object" },
  { mount: "own:memory", tool: "memory_forget", key: "handle", as: "object" },
  { mount: "own:agents", tool: "*", key: "bot_id", as: "object" },
  { mount: "own:agents", tool: "*", key: "assignee", as: "object" },
  { mount: "own:agents", tool: "*", key: "assignee_bot_id", as: "object" },
  { mount: "own:agents", tool: "*", key: "reviewer_bot_id", as: "object" },
];

/** Murage's own computer mount (`own:computer`, the host computer's tools):
 * the actions that only look at the screen and never change it. They run with
 * no card at every level on every engine, Ask included, as Claude's own reads
 * do; every other computer action (click, type, key, drag, scroll, open,
 * clipboard, browser, app launch and kill) keeps its level's rules and asks
 * once at Ask. The clipboard and browser reads are not here: they can return
 * text the screen does not show. */
export const OWN_COMPUTER_READS: readonly string[] = [
  "list_windows", "list_apps", "get_window_state", "get_desktop_state", "get_accessibility_tree",
  "get_screen_size", "get_cursor_position", "screenshot", "zoom",
];

/** Whether this screen read can run without a card on Murage's computer mount. */
export function isOwnComputerRead(mountId: string, tool: string, unattendedHost = false): boolean {
  return !unattendedHost && mountId === "own:computer" && OWN_COMPUTER_READS.includes(tool);
}
