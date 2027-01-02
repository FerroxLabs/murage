// SPDX-License-Identifier: AGPL-3.0-or-later
/** The scripted model can copy only what reached its MCP result. */
export const viewOf = (reply: { content?: unknown }) => /screen_view ([a-f0-9]+)/.exec(JSON.stringify(reply.content))?.[1];
