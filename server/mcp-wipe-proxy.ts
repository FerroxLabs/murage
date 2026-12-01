// SPDX-License-Identifier: AGPL-3.0-or-later
// Transparent stdio wrapper for the owner's MCP server. It records only
// effect hints from tools/list; all permission decisions stay with Murage.
import "../shared/win-hide-child-process.mjs";
import {runMcpBridge} from './mcp-bridge.ts';
import {publishMcpWipeTools} from './mcp-wipe-publisher.ts';
const [server,raw]=process.argv.slice(2),descriptor=JSON.parse(raw??'null') as {command:string;args:string[];startMs?:unknown};
if(!server||!descriptor||typeof descriptor.command!=='string'||!Array.isArray(descriptor.args)||!descriptor.args.every(arg=>typeof arg==='string'))throw Error('Invalid MCP launch descriptor');
// q1022-connparity: a Settings Test with first-run patience (an installer command downloading before it starts) names
// its own window; a chat mount cannot carry this name (the owner's environment may not name MURAGE_*, and the relay's
// child environment is an allowlist), so a chat keeps the bridge's start window.
// GH22: a chat on an engine that waits longer for a starting server than the bridge's 10 s (Fuigo, 30 s) names its window in the
// descriptor Murage writes (custom-mcp-mounts.ts wipeStartMs); 10 to 30 s only, anything else keeps the bridge's own.
const patience=Number(process.env.MURAGE_MCP_TEST_START_MS),chatStart=descriptor.startMs;
const startMs=Number.isSafeInteger(patience)&&patience>=10_000&&patience<=310_000?patience
  :typeof chatStart==='number'&&Number.isSafeInteger(chatStart)&&chatStart>=10_000&&chatStart<=30_000?chatStart:undefined;
const env={...process.env};
for(const name of Object.keys(env))if(name.startsWith('MURAGE_'))delete env[name];
runMcpBridge({command:descriptor.command,args:descriptor.args,label:server,childEnv:env,releaseRole:'wipeMcp',startMs,observeTools:(tools,replace)=>publishMcpWipeTools(server,tools,replace)});
