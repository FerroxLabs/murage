// SPDX-License-Identifier: AGPL-3.0-or-later
/** Cards whose yes grants something that stays: a trusted folder, a server's
 *  tools, a skill, an app, a share. Only a press on the card itself says that
 *  yes, on every client; the server checks it again. A no can still be said,
 *  and a tool permission is not one of these. */
const TOOLS: ReadonlySet<string> = new Set([
  "folder_trust", "mcp_approval", "mcp_enable", "request_bot_access", "ask_owner_to_share", "propose_library_add", "local_computer_consent",
]);
type Card = { tool?: unknown; folderTrust?: unknown; mcpEnable?: unknown; skillRequest?: unknown; libraryAdd?: unknown; browserSetup?: unknown };
export function pressOnly(card: object | null | undefined): boolean {
  const { tool, folderTrust, mcpEnable, skillRequest, libraryAdd, browserSetup } = (card ?? {}) as Card;
  return Boolean(folderTrust || mcpEnable || skillRequest || libraryAdd || browserSetup) || typeof tool === "string" && TOOLS.has(tool);
}
