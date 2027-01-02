import "../../shared/win-hide-child-process.mjs";
import { NotModelRequest } from "../../shared/engine-transport.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { releaseProxyFrame, proxyUpstreamResponse, reserveProxyUpstream, proxyTransportLost } from "../proxy-turn-release.ts";
import type { Readable, Writable } from "node:stream";
import { browserServerProof, hash, readPrivateBrowserClientJson } from "../browser-extension-clients.ts";
import { createLineSplitter } from "../mcp-bridge.ts";
import { isBrowserArgumentsRefusal, listHeadlessBrowserTools, validateHeadlessBrowserCall } from "../browser-engine-policy.ts";
import { BROWSER_EXTENSION_CALL_TIMEOUT_MS } from "../../shared/browser-extension-protocol.ts";
import { EXTENSION_CALL_FAILED_TEXT } from "../browser-extension-refusals.ts";
import { readBrowserRefusal } from "../browser-floor-builtin.ts";
import { TURN_RELEASE_WAIT_MS } from "../turn-release-wait.ts";
export type BrowserExtensionMcpConfig = { endpoint: string; clientId: string; token: string };
export function parseBrowserExtensionMcpConfig(value: unknown): BrowserExtensionMcpConfig {
  const config=value as BrowserExtensionMcpConfig;
  if (!config || typeof config!=="object" || Array.isArray(config) || Object.keys(config).sort().join(",")!=="clientId,endpoint,token" || typeof config.clientId!=="string" || !/^[A-Za-z0-9_-]{1,128}$/.test(config.clientId) || typeof config.token!=="string" || !/^[A-Za-z0-9_-]{43}$/.test(config.token) || typeof config.endpoint!=="string") throw new Error("Invalid browser MCP configuration");
  let url: URL; try {url=new URL(config.endpoint);} catch {throw new Error("Invalid browser MCP endpoint");}
  if (url.protocol!=="http:" || !["127.0.0.1","[::1]"].includes(url.hostname) || !url.port || url.username || url.password || url.pathname!=="/api/browser-extension/mcp" || url.search || url.hash) throw new Error("Invalid browser MCP endpoint");
  return {...config,endpoint:url.href};
}
async function boundedResponse(response: Response): Promise<unknown> {
  if (response.status === 401 || response.status === 403) throw Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED" });
  if (!response.ok) throw Object.assign(new Error("Unavailable"), { refusal: await readBrowserRefusal(response) });
  if (!response.body) throw new Error("Unavailable");
  const reader=response.body.getReader();const chunks:Uint8Array[]=[];
  try {for (;;) {const chunk=await reader.read();if(chunk.done)break;chunks.push(chunk.value);}return JSON.parse(Buffer.concat(chunks).toString("utf8"));}
  catch(error){await reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
}
/** Protocol progress metadata (RMCP sends params._meta.progressToken). Only that one key, string or safe integer; never forwarded, the upstream body is rebuilt from name and arguments. */
/** Requests one client may have in flight at once. */
const MAX_PARALLEL=16;
function validProgressMeta(meta: unknown): boolean {
  if (meta === undefined) return true;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const keys = Object.keys(meta);
  if (keys.some(key => key !== "progressToken")) return false;
  const token = (meta as { progressToken?: unknown }).progressToken;
  return token === undefined || (typeof token === "string" && token.length <= 256) || (typeof token === "number" && Number.isSafeInteger(token));
}
/** Who lets an answer out. `begin` is called when a request arrives; its `answer` is that request's one way to stdout. Letting it out takes a
 * while, so `answer` also gets the request's `cancel`: one the client cancelled in that time is left unsaid. */
export interface BrowserMcpRelease {
  reserve(bytes: number): Promise<void>;
  upstream(response: Response): Response;
  begin(): { ready?: Promise<void>; answer(frame: string, cancel?: AbortSignal): Promise<void> };
  lost(): void;
}
/** A Murage turn's process: the turn's own release door decides (proxy-turn-release.ts). Without its binding nothing is answered. */
const turnRelease: BrowserMcpRelease = {
  reserve: bytes => reserveProxyUpstream("browser-extension", bytes),
  upstream: response => proxyUpstreamResponse("browser-extension", response),
  begin: () => ({ answer: (frame, cancel) => releaseProxyFrame("browser-extension", frame, cancel) }),
  lost: () => proxyTransportLost("browser-extension"),
};
/** The paired app's fetch: before every request that carries the pairing token, whoever listens on the configured port must prove it is
 * the Murage that made this pairing (browserServerProof). Otherwise, for example when another program took the port, nothing is sent. */
export function provenFetch(config: BrowserExtensionMcpConfig, request: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const nonce = randomBytes(32).toString("base64url");
    const hello = () => NotModelRequest("Asks the local Murage server to prove itself to a paired browser client.", request(config.endpoint, { method: "POST", headers: { "x-murage-browser-client": config.clientId, "content-type": "application/json" }, body: JSON.stringify({ method: "release/hello", params: { nonce } }), redirect: "error", signal: AbortSignal.timeout(TURN_RELEASE_WAIT_MS) }));
    // The first request after an idle while: one more try when its kept connection was already closed. It carries nothing and changes nothing.
    const response = await hello().catch(error => { if (error instanceof TypeError) return hello(); throw error; });
    const proof = response.ok ? (await response.json() as { proof?: unknown }).proof : undefined;
    if (!response.ok) await response.body?.cancel();
    const expected = browserServerProof(hash(config.token), new URL(config.endpoint).port, nonce);
    if (typeof proof !== "string" || proof.length !== expected.length || !timingSafeEqual(Buffer.from(proof), Buffer.from(expected)))
      throw Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED" });
    return NotModelRequest("Sends a paired browser client's request to the proven local Murage server.", request(input, init));
  };
}
/** An app the owner paired in Settings has no turn. Each request opens one release with this client's own pairing token before any work,
 * and its answer is written only after the server spends that release (server/index.ts /api/browser-extension/mcp, release/open and
 * release/frame). Any refusal or lost connection ends the process with the answer unsaid: a release is never renewed. */
export function pairedClientRelease(config: BrowserExtensionMcpConfig, output: Writable, request: typeof fetch): BrowserMcpRelease {
  let ended = false;
  const refused = () => { ended = true; return Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED" }); };
  output.on("error", () => { ended = true; });
  const ask = async (body: unknown): Promise<Record<string, unknown>> => {
    if (ended) throw refused();
    try {
      const response = await NotModelRequest("Asks the local Murage server to release a paired browser client's answer.", request(config.endpoint, { method: "POST", headers: { authorization: `Bearer ${config.token}`, "x-murage-browser-client": config.clientId, "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(TURN_RELEASE_WAIT_MS) }));
      if (!response.ok) { await response.body?.cancel(); throw refused(); }
      return await response.json() as Record<string, unknown>;
    } catch { throw refused(); }
  };
  return {
    reserve: async () => {}, upstream: response => response, lost: () => { ended = true; },
    begin() {
      let release: unknown;
      return {
        ready: ask({ method: "release/open" }).then(opened => { release = opened.release; }),
        async answer(frame, cancel) {
          const digest = createHash("sha256").update(frame).digest("hex");
          const spent = await ask({ method: "release/frame", params: { release, digest } });
          if (ended || spent.released !== digest) throw refused();
          if (cancel?.aborted) return;
          await new Promise<void>((resolve, reject) => { NotModelRequest("Writes a released reply to the paired MCP app's own stdio; this adapter does not submit model inference", output.write(frame + "\n", error => error ? reject(refused()) : resolve())); });
        },
      };
    },
  };
}
export async function runBrowserExtensionMcp(options: { config: BrowserExtensionMcpConfig; input?: Readable; output?: Writable; fetch?: typeof fetch; release?: BrowserMcpRelease }): Promise<void> {
  const config=parseBrowserExtensionMcpConfig(options.config),input=options.input??process.stdin,request=options.fetch??fetch,release=options.release??turnRelease;
  /** A reply that needs no browser work: opened and answered at once. */
  const say=async(frame:string)=>{const one=release.begin();if(one.ready)await one.ready;await one.answer(frame);};
  const lines:string[]=[];const splitter=createLineSplitter(line=>lines.push(line));
  // Requests run side by side (a slow click no longer holds a ping or a list behind it), each with its own abort, so the client's
  // notifications/cancelled reaches the request it names: its HTTP call is aborted and, as MCP asks, no reply is written for it.
  const inflight=new Map<string,AbortController>();const running=new Set<Promise<void>>();let failure:unknown;
  const key=(id:string|number)=>`${typeof id}:${id}`;
  const handle=async(rpc:{id:string|number;method?:unknown;params?:unknown},cancel:AbortController)=>{
    let readingUpstream = false;
    const one=release.begin();
    try {
      if(one.ready)await one.ready;
      let result: unknown;
      if(rpc.method==="initialize") result={protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"murage-browser",version:"1"}};
      else if(rpc.method==="ping") result={};
      else if(rpc.method==="tools/list"||rpc.method==="tools/call") {
        let params: Record<string,unknown>={};
        if(rpc.method==="tools/call") {
          if(!rpc.params||typeof rpc.params!=="object"||Array.isArray(rpc.params)||Object.keys(rpc.params).some(key=>!["name","arguments","_meta"].includes(key))||!validProgressMeta((rpc.params as Record<string,unknown>)._meta))throw new Error("Invalid tool request");
          const supplied=rpc.params as Record<string,unknown>;params=validateHeadlessBrowserCall(supplied.name,supplied.arguments);
        } else if(rpc.params!==undefined && (!rpc.params||typeof rpc.params!=="object"||Array.isArray(rpc.params)||Object.keys(rpc.params).length))throw new Error("Invalid tool list request");
        readingUpstream = true;
        const response=release.upstream(await NotModelRequest("Sends a browser extension tool request to its registered local broker.", request(config.endpoint,{method:"POST",headers:{authorization:`Bearer ${config.token}`,"x-murage-browser-client":config.clientId,"content-type":"application/json"},body:JSON.stringify({method:rpc.method,params}),redirect:"error",signal:AbortSignal.any([AbortSignal.timeout(BROWSER_EXTENSION_CALL_TIMEOUT_MS),cancel.signal])})));
        readingUpstream = false;
        result=await boundedResponse(response);
        if(rpc.method==="tools/list")result={tools:listHeadlessBrowserTools((result as {tools?:unknown}|null)?.tools)};
      } else {await one.answer(JSON.stringify({jsonrpc:"2.0",id:rpc.id,error:{code:-32601,message:"Method not available"}}),cancel.signal);return;}
      if(cancel.signal.aborted)return;
      await one.answer(JSON.stringify({jsonrpc:"2.0",id:rpc.id,result}),cancel.signal);
    }catch(error){
      if ((error as { code?: string })?.code === "MEMORY_CONTEXT_REVOKED") { release.lost(); throw error; }
      if(cancel.signal.aborted)return;
      const refusal=(error as {refusal?:{code:string;text:string}}|undefined)?.refusal;
      if (readingUpstream && !refusal) {
        release.lost();
        throw Object.assign(new Error("MEMORY_CONTEXT_REVOKED"), { code: "MEMORY_CONTEXT_REVOKED" });
      }
      const message=refusal?.text??(isBrowserArgumentsRefusal(error) ? error.message : EXTENSION_CALL_FAILED_TEXT);
      await one.answer(JSON.stringify(rpc.method==="tools/call"?{jsonrpc:"2.0",id:rpc.id,result:{isError:true,...(refusal?{code:refusal.code}:{}),content:[{type:"text",text:message}]}}:{jsonrpc:"2.0",id:rpc.id,error:{code:-32000,message,...(refusal?{data:{code:refusal.code}}:{})}}),cancel.signal);
    }
  };
  const drain=async()=>{for(const line of lines.splice(0)){
    if(failure)return;
    let rpc: {id?:unknown;method?:unknown;params?:unknown};
    try {rpc=JSON.parse(line);}catch{await say(JSON.stringify({jsonrpc:"2.0",id:null,error:{code:-32700,message:"Invalid JSON"}}));continue;}
    if (!rpc || typeof rpc!=="object" || Array.isArray(rpc)) {await say(JSON.stringify({jsonrpc:"2.0",id:null,error:{code:-32600,message:"Invalid request"}}));continue;}
    if (rpc.id===undefined) {
      if(rpc.method==="notifications/cancelled"&&rpc.params&&typeof rpc.params==="object"){
        const requestId=(rpc.params as {requestId?:unknown}).requestId;
        if(typeof requestId==="string"||typeof requestId==="number")inflight.get(key(requestId))?.abort(new Error("Cancelled by the client"));
      }
      continue;
    }
    if (!(typeof rpc.id==="string"&&rpc.id.length<=128)&&!(typeof rpc.id==="number"&&Number.isSafeInteger(rpc.id))) {await say(JSON.stringify({jsonrpc:"2.0",id:null,error:{code:-32600,message:"Invalid request id"}}));continue;}
    const id=rpc.id;
    if (inflight.has(key(id))) {await say(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32600,message:"Request id already in use"}}));continue;}
    if (inflight.size>=MAX_PARALLEL) {await say(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32000,message:"Too many browser requests at once. Try again when one finishes."}}));continue;}
    const cancel=new AbortController();inflight.set(key(id),cancel);
    const task=handle({...rpc,id},cancel).catch(error=>{failure??=error;for(const controller of inflight.values())controller.abort();input.destroy();}).finally(()=>{inflight.delete(key(id));running.delete(task);});
    running.add(task);
  }};
  try {
    for await(const chunk of input){await release.reserve(Buffer.byteLength(chunk));splitter.push(chunk);await drain();}
    if(!failure){splitter.flush();await drain();}
  } catch(error) {failure??=error;for(const controller of inflight.values())controller.abort();input.destroy();}
  while(running.size)await Promise.all([...running]);
  if(failure)throw failure;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {const file=process.env.MURAGE_BROWSER_MCP_CONFIG;if(!file)throw new Error();const config=parseBrowserExtensionMcpConfig(readPrivateBrowserClientJson(file));
    // Any part of a turn binding, even a broken one, keeps the turn release: a process with one never becomes a paired client.
    const turnBound=["MURAGE_RELEASE_INSTANCE","MURAGE_RELEASE_TOKEN","MURAGE_RELEASE_URL"].some(name=>process.env[name]!==undefined);
    const paired=turnBound?undefined:provenFetch(config);
    void runBrowserExtensionMcp({config,fetch:paired,release:paired&&NotModelRequest("Opens the paired MCP app's reply release; this adapter does not submit model inference", pairedClientRelease(config,process.stdout,paired))}).catch(()=>{NotModelRequest("MCP tool/control traffic to the harness or tool server; this adapter does not submit model inference", process.stderr.write("browser mcp failures=1\n"));process.exitCode=1;});}
  catch {NotModelRequest("MCP tool/control traffic to the harness or tool server; this adapter does not submit model inference", process.stderr.write("Browser MCP configuration is unavailable. If Murage's data folder moved, pair this client again in Murage and replace its configuration in your MCP app.\n"));process.exitCode=1;}
}
