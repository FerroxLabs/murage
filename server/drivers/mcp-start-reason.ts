// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Why a tool server of a chat turn did not start, in fixed words. A server's own text, its keys and the paths of this computer are never in them.
export const MCP_START_REASONS = {
  closed: "its program closed by itself",
  "not-found": "its program was not found on this computer",
  "not-started": "its program could not be started",
  unreadable: "it sent an answer Murage could not read",
  newer: "it needs a newer kind of tool connection than Murage has",
  silent: "it did not answer",
  lost: "the connection to it was lost",
  refused: "it answered with an error",
  "owner-only": "on this computer it starts only when the owner sends the message",
} as const;
export type McpStartReason = keyof typeof MCP_START_REASONS;

/** The mount relay's cause for a lost server (cli-mount-relay.ts MountLoss) as a reason; undefined when Murage's own check ended it. */
export function mountLossReason(cause: string, reason?: string): McpStartReason | undefined {
  // the wrapper around the owner's own command says which of these it was (mcp-bridge.ts dropDownstream)
  if (cause === "server") return reason === "not-found" || reason === "not-started" || reason === "unreadable" || reason === "newer" ? reason : "closed";
  if (cause === "spawn") return "not-started";
  if (cause === "ipc" && reason !== "disconnect") return reason === "frame-invalid" ? "unreadable" : undefined;
  return "lost";
}
