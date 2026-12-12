// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Native host features that Murage's isolated bot sessions do not mount.
 * Murage owns routines, reports and its bot roster through the harness. Keep
 * explicit tool lists and other audiences on their existing launch policy. */
export const CLAUDE_UNUSABLE_TOOLS = Object.freeze([
  "Workflow",
  "ScheduleWakeup",
  "ReportFindings",
  "ListAgents",
]);

/** MCP servers the Claude CLI builds in on its own (its macOS computer use and
 * Claude in Chrome). A Murage session lists their tools to the model next to
 * Murage's own computer and browser, but a call to one answers "Unknown tool".
 * They are denied on every turn, No limits included, so a screenshot request
 * finds mcp__computer__screenshot and nothing else. An owner's own server of
 * the same name keeps its tools. */
export const CLAUDE_BUILTIN_SERVERS = Object.freeze([
  "computer-use",
  "claude-in-chrome",
]);
