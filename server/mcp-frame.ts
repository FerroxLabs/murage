// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The one shape of a JSON-RPC frame the release door takes, and what a tool server may say on its own. A leaf: the door
// (consuming-turn-ingress.ts) refuses the whole reply over anything else, so a bridge in front of a server Murage did not write
// asks here first (mcp-bridge.ts). What depends on the messages before it (an answer nobody waits for, a repeated request id) each keeps itself.

export type ProtocolId = string | number;
export interface RpcFrame { jsonrpc: "2.0"; id?: ProtocolId; method?: string; result?: unknown; error?: unknown; params?: unknown }

export function validProtocolId(id: unknown): id is ProtocolId {
  return typeof id === "string" && id.length > 0 && Buffer.byteLength(id) <= 128 || typeof id === "number" && Number.isSafeInteger(id);
}
/** One complete, bounded frame. No batch, trailing newline, coercion or partial JSON. */
export function decodeProxyFrame(text: string): RpcFrame {
  // MAIN-RULING cause22-no-transport-caps: a frame of any size is decoded; only its shape is checked.
  if (typeof text !== "string" || !text || /[\r\n]/.test(text)) throw new Error("MEMORY_CONTEXT_REVOKED");
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value) || value.jsonrpc !== "2.0"
    || ("id" in value && !validProtocolId(value.id))) throw new Error("MEMORY_CONTEXT_REVOKED");
  const request = typeof value.method === "string" && value.method.length > 0 && value.method.length <= 256;
  if (request ? "result" in value || "error" in value : !("id" in value) || ("result" in value) === ("error" in value) || "method" in value) throw new Error("MEMORY_CONTEXT_REVOKED");
  return value;
}
const NOTIFICATIONS: readonly string[] = ["notifications/tools/list_changed", "notifications/resources/list_changed", "notifications/resources/updated", "notifications/prompts/list_changed", "notifications/message", "notifications/progress", "notifications/cancelled"];
const REQUESTS: readonly string[] = ["ping", "roots/list", "sampling/createMessage", "elicitation/create"];
/** Whether a tool server may send this notification or request to the engine. */
export function serverMayAsk(rpc: RpcFrame): boolean {
  return rpc.method !== undefined && (rpc.id === undefined ? NOTIFICATIONS : REQUESTS).includes(rpc.method);
}
