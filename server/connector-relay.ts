// Connected-app relay authorization (owner: lane access). Extracted by core's Settings v10 SEAT from the
// /api/internal/connectors/mcp handler in index.ts, behaviour unchanged: a missing bot is a 403, then the
// bot's own access check for the call (assertRelayBot) or for the stored result it would reuse (assertRelayStored).
import { assertConnectedAppCall, assertStoredConnectedAppAccess } from "./bot-access.ts";
import { connectedAppRequestMeta } from "./bot-access-levels.ts";
import type { InventoryServices } from "./connected-inventory.ts";
import type { BotRecord } from "./store.ts";

function unavailable(): Error { return Object.assign(new Error("Bot unavailable."), { status: 403 }); }

/** Keep transport details local. Project just the token without walking arbitrary engine metadata. */
export function filterConnectorMetadata(body: unknown): void {
  for (const message of Array.isArray(body) ? body : [body]) {
    const params = message?.params;
    if (!params || typeof params !== "object" || !Object.hasOwn(params, "_meta")) continue;
    const token = connectedAppRequestMeta.shape.progressToken.safeParse(params._meta?.progressToken);
    if (token.success && token.data !== undefined) params._meta = { progressToken: token.data };
    else delete params._meta;
  }
}

export function assertRelayBot(bot: BotRecord | null | undefined, body: unknown, noLimits: boolean, inventory?: InventoryServices | null): asserts bot is BotRecord {
  if (!bot) throw unavailable();
  assertConnectedAppCall(bot, body, { noLimits, ...(inventory !== undefined ? { inventory } : {}) });
}

export function assertRelayStored(bot: BotRecord | null | undefined, used: Parameters<typeof assertStoredConnectedAppAccess>[1], noLimits: boolean, inventory?: InventoryServices | null): void {
  if (!bot) throw unavailable();
  assertStoredConnectedAppAccess(bot, used, { noLimits, ...(inventory !== undefined ? { inventory } : {}) });
}
