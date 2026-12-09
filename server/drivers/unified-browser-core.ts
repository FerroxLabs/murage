import { type BuiltinFloorGate, floorToolResult } from "../browser-floor-builtin.ts";

export type BrowserRpc = { id?: string | number | null; method?: string; params?: Record<string, unknown> };

export function browserResult(id: BrowserRpc["id"], result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

export async function handleBrowserRpc(rpc: BrowserRpc, serverName: string, tools: {
  list: (params?: Record<string, unknown>) => Promise<unknown>;
  call: (params?: Record<string, unknown>) => Promise<unknown>;
}, protocolVersion = "2024-11-05") {
  const { id, method, params } = rpc;
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      return browserResult(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: serverName, version: "1" } });
    case "ping": return browserResult(id, {});
    case "tools/list": return browserResult(id, await tools.list(params));
    case "tools/call": return browserResult(id, await tools.call(params));
    default:
      // Claude Code probes server/discover before initialize. Let the catalog start even if that probe is unsupported.
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method).slice(0, 64)}` } };
  }
}

export async function dispatchFloorCheckedTool<T>(check: () => Promise<string | null>, invoke: () => Promise<T>) {
  const stop = await check();
  if (stop !== null) return floorToolResult(stop);
  return invoke();
}

export async function dispatchBrowserTool(
  gate: BuiltinFloorGate | undefined,
  name: string,
  args: Record<string, unknown>,
  readHtml: (selector: string) => Promise<unknown>,
  invoke: () => Promise<unknown>,
): Promise<unknown> {
  if (!gate || !name) return invoke();
  return dispatchFloorCheckedTool(() => gate.guardAgentBrowser(name, args, async selector => {
    const reply = await readHtml(selector) as { content?: Array<{ text?: unknown }> };
    return (reply.content ?? []).map(c => typeof c.text === "string" ? c.text : "").join("\n");
  }), async () => {
    const result = await invoke();
    gate.rememberToolResult(name, result);
    return result;
  });
}
