// SPDX-License-Identifier: AGPL-3.0-or-later
import { REQUIRED_MCP_SERVERS, mcpWaitChipTitle } from "../drivers/mcp-readiness.ts";

const labels = [...new Set(Object.values(REQUIRED_MCP_SERVERS))];
const orders = (left: string[]): string[][] => left.flatMap((label, at) => [[label], ...orders(left.filter((_, other) => other !== at)).map(rest => [label, ...rest])]);
const titles: ReadonlySet<string> = new Set(orders(labels).map(mcpWaitChipTitle));

/** Murage's own "Loading <its tools>" row, shown when a slow computer needs more than MCP_WAIT_CHIP_AFTER_MS to start them.
 * Only those exact titles as a bot's activity row; any other row is not one. */
export const toolsLoadingRow = (row: { role: string; kind: string; text?: string; tool?: { name: string } }): boolean =>
  row.role === "bot" && row.kind === "activity" && row.text === undefined && row.tool !== undefined && titles.has(row.tool.name);
