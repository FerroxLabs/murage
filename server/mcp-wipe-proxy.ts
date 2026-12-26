// SPDX-License-Identifier: AGPL-3.0-or-later
// Transparent stdio wrapper for the owner's MCP server. It records only
// effect hints from tools/list. All permission decisions stay with Murage.
import "../shared/win-hide-child-process.mjs";
import { runMcpBridge } from "./mcp-bridge.ts";
import { chatMcpChildEnv, MCP_CONFIGURED_ENV_PREFIX } from "./mcp-child-env.ts";
import { isHarnessOwnedMcpEnvName } from "./mcp-registry.ts";
import { publishMcpWipeTools } from "./mcp-wipe-publisher.ts";

const [server, raw] = process.argv.slice(2);
const descriptor = JSON.parse(raw ?? "null") as { command: string; args: string[] };
if (!server || !descriptor || typeof descriptor.command !== "string" || !Array.isArray(descriptor.args)
    || !descriptor.args.every(arg => typeof arg === "string")) throw Error("Invalid MCP launch descriptor");

const configured = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => name.toUpperCase().startsWith(MCP_CONFIGURED_ENV_PREFIX))
  .map(([name, value]) => [name.slice(MCP_CONFIGURED_ENV_PREFIX.length), value] as const)
  .filter(([name]) => !isHarnessOwnedMcpEnvName(name)));
// Murage starts this wrapper as Node with its own binary; only a command that is that same binary needs the switch too. Any other Electron
// program would run as plain Node with it instead of starting.
if (process.env.ELECTRON_RUN_AS_NODE === "1" && descriptor.command === process.execPath) configured.ELECTRON_RUN_AS_NODE = "1";

// KILLLIST-1025 L2: the engine's MCP timeout (or Settings Test's own) decides how long a server may take.
runMcpBridge({
  command: descriptor.command,
  args: descriptor.args,
  label: server,
  childEnv: chatMcpChildEnv(configured),
  releaseRole: "wipeMcp",
  observeTools: (tools, replace) => publishMcpWipeTools(server, tools, replace),
});
