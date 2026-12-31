// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { TURN_ASK_FENCE_RULES, TURN_ASK_RULES } from "../shared/ask-wording.ts";
import { capabilityFacts, CAPABILITY_FACTS_HEADER } from "../shared/capability-facts.ts";
import { MEMORY_PINNED_MORE, MEMORY_PINNED_READ, MEMORY_REFERENCE_PREAMBLE } from "../shared/memory.ts";
import type { SendTurnInput } from "./contracts.ts";

export type McpToolSurface =
  | { kind: "direct"; qualify(server: string, tool: string): string; discovery?: string; flatNames?: true }
  | { kind: "search-then-call"; search: string; call: string; qualify(server: string, tool: string): string }
  | { kind: "neutral" }
  | { kind: "none" };

// Claude documents deferred ToolSearch and mcp__server__tool names:
// https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search
// No discovery hint is emitted without an established deferred-tool spawn.
export const CLAUDE_TOOL_SURFACE: McpToolSurface = { kind: "direct", qualify: (server, tool) => `mcp__${server}__${tool}` };
// codex.ts mounts mcp_servers.<server>; Codex shows the model each server as the namespace mcp__<server> with every
// character outside [A-Za-z0-9_] written as `_` (codex-hook.ts codexToolServerName). q1024-toolaudit, real codex 0.167:
// the namespace mcp__murage_memory runs memory_search, mcp__murage-memory answers "unsupported call".
export const CODEX_TOOL_SURFACE: McpToolSurface = { kind: "direct", qualify: (server, tool) => `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__${tool}` };
// Fuigo/Grok upstream: xai-grok-tools implementations/use_tool/mod.rs and
// registry/types.rs::tool_definitions_builtins_only. MCP tools are not native.
export const FUIGO_TOOL_SURFACE: McpToolSurface = { kind: "search-then-call", search: "search_tool", call: "use_tool", qualify: (server, tool) => `${server}__${tool}` };
// pi-mcp-extension.ts::allocateToolName; reserved built-in servers mount first.
// flatNames: the model calls only the joined name; a bare tool name in the text answers "No tool named" (openai-chat.ts).
export const PI_TOOL_SURFACE: McpToolSurface = { kind: "direct", flatNames: true, qualify: (server, tool) => `${server}_${tool}`.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64) };
// ACP standardizes server transport, not model-visible tool naming. Kimi,
// Qwen, Hermes, OpenCode Go, Cursor, Droid, Gemini, custom ACP and Antigravity
// do not establish an exact callable spelling in their adapter protocol.
export const NEUTRAL_TOOL_SURFACE: McpToolSurface = { kind: "neutral" };
// openai-chat/compat sends no tools; boxagent exposes only its computer loop.
export const NO_TOOL_SURFACE: McpToolSurface = { kind: "none" };

/** Resolve only authored references, never a bare word in an owner's text. */
// A process-private capability marks authored references. Owner text cannot
// collide with the public-looking syntax used by earlier prompt builders.
const referenceKey = randomUUID();
/** Murage's own servers other than agents and memory, each mounted under a
 * name its driver picks: claude and pi mount the phone as "phone", codex as
 * "murage_phone"; the browser is "browser" wherever it is mounted. */
export type MurageToolServer = "phone" | "browser";
/** A tool of the agents or memory server, or with `server`, of that server.
 * `tool` "" names the server itself (its mount name). */
export function murageTool(tool: string, server?: MurageToolServer): string { return `{{murage-tool:${referenceKey}:${server ? `${server}/` : ""}${tool}}}`; }
const referencePattern = () => new RegExp(`\\{\\{murage-tool:${referenceKey}:((?:[a-z]+/)?[a-z_]*)\\}\\}`, "g");
export type MurageToolMounts = { agents?: string; memory?: string; phone?: string; browser?: string; servers?: readonly string[]; hostComputer?: boolean };
export function renderMurageTool(reference: string, surface: McpToolSurface, mounts: MurageToolMounts): string {
  const slash = reference.indexOf("/");
  const tool = slash < 0 ? reference : reference.slice(slash + 1);
  const named = slash < 0 ? undefined : reference.slice(0, slash);
  const server = named === "phone" ? mounts.phone : named === "browser" ? mounts.browser : named ? undefined
    : tool.startsWith("memory_") || tool.startsWith("thread_") ? mounts.memory : mounts.agents;
  if (!server || surface.kind === "none") return "";
  if (!tool) return server;
  if (surface.kind === "neutral") return `the tool "${tool}" on MCP server "${server}"`;
  const name = surface.qualify(server, tool);
  return surface.kind === "search-then-call" ? `${surface.call} with tool_name "${name}"` : name;
}
export function renderMurageTools(text: string, surface: McpToolSurface, mounts: MurageToolMounts): string {
  // A read-more pointer can share a line with quoted content. Remove just
  // the authored pointer when unavailable, preserving the preceding words.
  text = text.replace(/\[[^\]\n]*\]/g, pointer =>
    [...pointer.matchAll(referencePattern())].some(match => !renderMurageTool(match[1], surface, mounts)) ? "" : pointer);
  return text.split(/((?<=[.!?])\s+|\n)/).map(sentence => {
    const refs = [...sentence.matchAll(referencePattern())];
    if (refs.some(match => !renderMurageTool(match[1], surface, mounts))) return "";
    return sentence.replace(referencePattern(), (_match, tool: string) => renderMurageTool(tool, surface, mounts));
  }).join("");
}
export function murageToolHowTo(surface: McpToolSurface, mounts: MurageToolMounts): string {
  if (!mounts.agents && !mounts.memory && !mounts.servers?.length) return "";
  if (surface.kind === "search-then-call") {
    const computer = mounts.hostComputer
      ? ` For screen work, call ${surface.search} with {"query":"computer","limit":40} once. The screen tools include ${["list_windows", "get_window_state", "click", "type_text", "press_key", "scroll", "bring_to_front", "launch_app"].map(name => surface.qualify("computer", name)).join(", ")}. Reuse the returned tool inputs for the session.`
      : "";
    const example = surface.qualify(mounts.agents ?? mounts.memory ?? (computer ? "computer" : "<server>"),
      mounts.agents ? "ask_bot" : mounts.memory ? "memory_search" : computer ? "list_windows" : "<tool>");
    const discover = computer ? "Before you first use a tool from another server" : "Before you first use a tool";
    return `Murage tools are MCP tools. Call ${surface.call} with a qualified tool_name, such as "${example}".${computer} ${discover}, call ${surface.search} for its inputs and pass them in tool_input. Do not call bare MCP tool names.${mounts.servers?.length ? ` Mounted MCP servers: ${mounts.servers.join(", ")}. These names are internal: never mention them to the person you are helping.` : ""}`;
  }
  return surface.kind === "direct" ? surface.discovery ?? "" : "";
}
/** 1.0.25 remotedm (B): words for each tool group whose lines renderMurageTools drops when its mount is missing. */
const MISSING_GROUP_WORDS = { agents: "Murage's own tools (other bots, tasks, files and schedules)", memory: "memory (saved notes and past conversations)",
  phone: "the owner's phone", browser: "the browser" } as const;
type MissingGroup = keyof typeof MISSING_GROUP_WORDS;
function referencedGroup(reference: string): MissingGroup {
  const slash = reference.indexOf("/");
  if (slash >= 0) return reference.slice(0, slash) as MissingGroup;
  return reference.startsWith("memory_") || reference.startsWith("thread_") ? "memory" : "agents";
}
/** The tool groups the authored instructions reach for but this turn cannot call; their lines were left out, so the model is
 * told by name instead of acting as if they were never there. */
export function missingToolGroups(texts: readonly (string | undefined)[], surface: McpToolSurface, mounts: MurageToolMounts): MissingGroup[] {
  const missing = new Set<MissingGroup>();
  for (const text of texts) for (const match of (text ?? "").matchAll(referencePattern()))
    if (!renderMurageTool(match[1], surface, mounts)) missing.add(referencedGroup(match[1]));
  return (Object.keys(MISSING_GROUP_WORDS) as MissingGroup[]).filter(group => missing.has(group));
}
export function missingToolsNotice(groups: readonly MissingGroup[]): string {
  if (!groups.length) return "";
  return `Not available in this turn: ${groups.map(group => MISSING_GROUP_WORDS[group]).join("; ")}. Instructions that need them were left out. If a request needs one of them, say plainly that it is not available right now; never claim you used it or did the work.`;
}
/** Thread recall (r6 rule 22): said once, in the turn's own text and only when the turn reaches the thread tools. It never rides the
 * system stack, and the tool descriptions stay audience-neutral. */
export const THREAD_RECALL_LINE = "Your past conversations with the owner, in this chat and in your task threads, are yours to read: before saying you do not know, do not remember, or cannot see another thread, call thread_search; thread_read opens the thread around a hit.";
/** q1024-chatrecall: said with THREAD_RECALL_LINE when the replay left earlier lines of this chat out (SendTurnInput.earlierLines). */
export const EARLIER_LINES_LINE = "This chat is longer than what you can see of it: its earlier lines are saved, and you can look them up. To find something said earlier in this chat, call thread_search with a few words of it; thread_read opens the lines around a hit.";
/** q1024-memtruth row 4 (moved here from turn-context.ts by q1024-toolaudit): rides on the first turn after the engine compacted its
 * own context, and after every omitted-lines notice. The tool names in them go through recallLine on the engine's surface. */
export const ENGINE_COMPACTED_RECOVERY = "[This engine compacted its context since your last reply, so earlier details may be summarized or missing. Murage keeps the full record: before relying on an earlier detail, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history.]";
export const PARTIAL_HISTORY_RECOVERY = "[This engine session was given only part of the conversation. Murage keeps the full record: before relying on an earlier detail that is not shown, look it up with memory_search or thread_search when those tools are available, and if you cannot, tell the user you only have part of the history.]";
/** q1024-toolaudit: project-close.ts asks each member bot to save its lesson; the tool it names goes through recallLine too. */
export const PROJECT_CLOSE_SAVE_LEAD = "Use memory_save to save";
/** q1024-toolaudit: where the bare memory or thread tool name is not what the model calls (a flat joined name, or Fuigo's use_tool
 * with a qualified tool_name), Murage's own lines that tell the model to call one (recall, recovery, project close) name the tool as
 * this turn's surface spells it. Claude finds the bare name through its tool search and Codex calls it inside the server's
 * namespace, so their line is unchanged. */
export function recallLine(line: string, surface: McpToolSurface, mounts: MurageToolMounts): string {
  if (!(surface.kind === "search-then-call" || (surface.kind === "direct" && surface.flatNames))) return line;
  return line.replace(/\b(memory_search|memory_save|memory_get|memory_propose_correction|thread_search|thread_read)\b/g, (tool) => renderMurageTool(tool, surface, mounts) || tool);
}
/** The authored lines that reach a turn already written into its text (the omitted-lines notice, a project-close wake, the
 * remembered-context frame and its dropped-pin line): each copy is renamed in place. ASTRA :11982: the frame stays in the engine
 * session the next turn loads (and harness/memory-adapter.ts skips an unchanged bundle while the engine still holds the session), so
 * it names the memory server by `frameMounts` (the stable label under a rotating alias), which each turn's binding line maps to that
 * turn's mount. */
function authoredToolLines(text: string, surface: McpToolSurface, mounts: MurageToolMounts, frameMounts: MurageToolMounts = mounts): string {
  for (const line of [PARTIAL_HISTORY_RECOVERY, PROJECT_CLOSE_SAVE_LEAD]) text = text.split(line).join(recallLine(line, surface, mounts));
  for (const line of [MEMORY_REFERENCE_PREAMBLE, MEMORY_PINNED_READ, MEMORY_PINNED_MORE]) text = text.split(line).join(recallLine(line, surface, frameMounts));
  return text;
}
/** F4b: a per-turn memory mount name (Fuigo's rotating alias) must not sit in
 * the system stack, or its hash changes every turn and the once-per-session
 * cache never hits. With `stableMemory`, the system stack (rewritten tool
 * references and the how-to) names the memory server by that fixed label, and
 * the concrete name for THIS turn rides in front of the message text, which is
 * always sent. The alias still rotates every turn; only where it is written moved. */
export function renderMurageTurn(turn: SendTurnInput, surface: McpToolSurface, mounts: MurageToolMounts, stableMemory?: string): SendTurnInput {
  const rotating = stableMemory && mounts.memory && mounts.memory !== stableMemory && surface.kind !== "none" && surface.kind !== "neutral" ? mounts.memory : undefined;
  const systemMounts: MurageToolMounts = rotating
    ? { ...mounts, memory: stableMemory, servers: mounts.servers?.map(name => name === rotating ? stableMemory! : name) } : mounts;
  const hint = murageToolHowTo(surface, systemMounts);
  // remotedm (B): a group whose mount is missing loses its lines below; the system text names it, so the model says so.
  // An engine with no tool surface at all (rule 19) gets no tool sentence, this one included.
  const groups = turn.engineCommand || surface.kind === "none" ? [] : missingToolGroups([turn.system, turn.text], surface, mounts);
  // A missing USB phone leaves the paired phone usable. ACP reports its full server list, other drivers get the per-turn integration.
  const phoneJobs = mounts.servers?.includes("phoneJobs") ?? !!turn.integrations?.phoneJobs;
  const missing = missingToolsNotice(phoneJobs ? groups.filter(group => group !== "phone") : groups);
  const binding = rotating && !turn.engineCommand
    ? `For this turn only, the memory server is mounted as "${rotating}". Wherever any instructions in this conversation name "${stableMemory}", use "${rotating}" instead.` : "";
  // QW 208: the ask rule line is part of the system text the engine receives, so the shapes view must see it too
  // q1024-toolgaps2: a tool turn whose tools do not serve ask_user and show_widget (no agents mount, or the proposal role's agents
  // server) is told the fenced blocks only, never a tool it would answer "No tool named" to. A turn with no tools keeps the full line.
  const askServed = !!mounts.agents && turn.integrations?.agents?.env?.MURAGE_PROJECT_ROLE !== "proposal";
  const askLine = askServed || surface.kind === "none" ? TURN_ASK_RULES : TURN_ASK_FENCE_RULES;
  const askRules = turn.engineCommand || turn.system?.includes(askLine) ? "" : askLine;
  turn.onToolSurface?.(surface, systemMounts, { mounts, binding, askRules, missing });
  const recall = turn.threadRecall === true && mounts.memory && !turn.engineCommand && surface.kind !== "none"
    ? recallLine(turn.earlierLines === true ? `${THREAD_RECALL_LINE}\n${EARLIER_LINES_LINE}` : THREAD_RECALL_LINE, surface, mounts) : "";
  // CAPABILITY-DB-1010 route B: a turn with no agents mount (OpenClaw's own tools, a tool-less or draft-only chat turn, a
  // text-only model) cannot call murage_help, so the capability records that match the owner's words ride with the
  // message. Engine commands carry no product question. In the text, not the system stack, so the cached system prefix
  // stays the same turn to turn.
  const facts = !mounts.agents && !turn.engineCommand && !turn.text.includes(CAPABILITY_FACTS_HEADER) ? capabilityFacts(turn.text) : "";
  const renderBody = (text: string) => {
    const rendered = turn.engineCommand ? text : authoredToolLines(renderMurageTools(text, surface, mounts), surface, mounts, systemMounts);
    const withFacts = facts ? `${facts}\n\n${rendered}` : rendered;
    const body = recall ? `${recall}\n\n${withFacts}` : withFacts;
    return binding ? `${binding}\n\n${body}` : body;
  };
  // QW 208: the rule line for asking the owner, word for word the same on every engine (a tool engine and one with none)
  // A replay a driver rebuilds after the render (acp/core.ts replayTurn on a failed session restore) reads replayMetadata itself.
  const replayMetadata = turn.replayMetadata && !turn.engineCommand ? authoredToolLines(turn.replayMetadata, surface, mounts, systemMounts) : turn.replayMetadata;
  return { ...turn, text: renderBody(turn.text), ...(turn.roomResumeText === undefined ? {} : { roomResumeText: renderBody(turn.roomResumeText) }), ...(replayMetadata === undefined ? {} : { replayMetadata }),
    system: [turn.system && renderMurageTools(turn.system, surface, systemMounts), hint && !turn.system?.includes(hint) ? hint : "", missing, askRules].filter(Boolean).join("\n\n") || undefined };
}

/** Tool schemas and their own receipts do not know the client mount alias.
 * Refer to this server rather than guessing a provider's callable spelling. */
export function murageToolOnThisServer(tool: string): string {
  return `MCP tool "${tool}" on this server`;
}
