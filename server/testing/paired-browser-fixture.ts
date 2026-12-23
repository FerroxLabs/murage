// SPDX-License-Identifier: AGPL-3.0-or-later
// A real isolated Murage server whose Settings route pairs an external MCP app, and that app's launch run as a real process exactly
// as the route returned it. Declared fake: the browser broker (one connected profile; `hold` keeps a bind waiting). Declared clock:
// `advance` moves only the client registry's clock, so a release can expire without waiting half an hour.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { removeTempDirSync } from "./cleanup.ts";

const PROFILE = "fixture_profile";
const instrumentation = `
const {registerHooks}=await import('node:module');
registerHooks({load(url,context,next){
 if(url.endsWith('/server/browser-extension-clients.ts')){const result=next(url,context);return {...result,source:"import {existsSync as skewed,readFileSync as skew} from 'node:fs';const fixtureNow=()=>{const f=process.env.MURAGE_DATA_DIR+'/fixture-clock';return performance.now()+(skewed(f)?Number(skew(f,'utf8')):0)};"+String(result.source).replaceAll('= performance.now()','= fixtureNow()').replaceAll('> performance.now()','> fixtureNow()')};}
 if(url.endsWith('/browser-extension-registration.mjs'))return {format:'module',shortCircuit:true,source:"export async function connectOwnerBrowser(input){if(!input.ownerConfirmed)throw Error('consent');return {status:'installed',connected:false}};export async function removeOwnerBrowser(){return {status:'removed'}}"};
 if(!url.endsWith('/browser-extension-broker.ts'))return next(url,context);
 return {format:'module',shortCircuit:true,source:\`
 import {existsSync,writeFileSync} from 'node:fs';
 export async function startBrowserExtensionBroker(){
  const bindings=new Map();
  return {configPath:'/fixture-only/no-native-registration',profiles:()=>[{version:1,type:'hello',profileId:'${PROFILE}',browser:'chromium',extensionVersion:'1.0.2',capabilities:['scoped_cdp','durable_stop','explicit_share','manual_pause','unexpected_input_pause','engine_cdp_v1','ordered_requests_v1','app_resume_v1']}],close:async()=>{},request:async(profile,command)=>{
   const hold=process.env.MURAGE_DATA_DIR+'/fixture-hold';
   if(existsSync(hold)){writeFileSync(hold+'-reached','');while(existsSync(hold))await new Promise(done=>setTimeout(done,20));}
   let b=bindings.get(command.bindingId);
   if(!b){b={generation:command.generation,state:'active',tabs:[{tabId:bindings.size+1,navigationEpoch:1,origin:'null',url:'about:blank'}]};bindings.set(command.bindingId,b)}
   if(command.operation==='stop'||command.operation==='pause'){b.generation++;b.state=command.operation==='stop'?'stopped':'paused'}
   return{version:1,type:'response',id:command.id,bindingId:command.bindingId,generation:command.generation,result:{...b}};
  }};
 }
 \`};
}});
`;
export type PairedLaunch = { clientId: string; botId: string; command: string; args: string[]; env: Record<string, string>; configPath: string };
export type PairedRun = { code: number | null; stderr: string; frames: any[] };

export async function launchPairedBrowserFixture(options: { resourcesPath?: string } = {}) {
  const runtime = mkdtempSync(join(process.platform === "win32" ? tmpdir() : realpathSync("/tmp"), "mbe-pair-"));
  const environment = `process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT=${JSON.stringify(runtime)};`
    + (options.resourcesPath ? `process.env.MURAGE_RESOURCES_PATH=${JSON.stringify(options.resourcesPath)};` : "");
  const server = await launchVerificationServer({}, undefined, { instrumentationSource: environment + instrumentation } as never);
  const children = new Set<ReturnType<typeof spawn>>();
  let owner: Record<string, string> = {};
  const file = (name: string) => join(server.info.dataDir, name);
  const api = async (method: string, path: string, body?: unknown, headers = owner) => {
    const response = await fetch(server.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const ok = async (method: string, path: string, body?: unknown) => {
    const answer = await api(method, path, body);
    if (answer.status >= 300) throw new Error(`fixture ${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const signIn = async () => { owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret }; };
  const connect = async () => ok("POST", `/api/bots/${(await ok("GET", "/api/bots")).bots[0].id}/browser-extension`, { action: "connect" });
  const close = async () => { for (const child of children) child.kill(); await server.close(); removeTempDirSync(runtime); };
  try {
    await signIn();
    await ok("PATCH", "/api/config", { features: { browser: true } });
    await connect();
    await ok("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true });
  } catch (error) { await close(); throw error; }
  return {
    server, api, close,
    /** Murage started again after `server.stop()`: the owner signed in, the browser connected. */
    async back() { await server.restart(); await signIn(); await connect(); },
    enable: (enabled: boolean) => ok("POST", "/api/browser-extension/clients", { action: "enabled", enabled }),
    revoke: (clientId: string) => ok("POST", "/api/browser-extension/clients", { action: "revoke", clientId }),
    async pair(label: string): Promise<PairedLaunch> {
      const preview = await ok("POST", "/api/browser-extension/clients", { action: "preview", label, profileId: PROFILE });
      const paired = await ok("POST", "/api/browser-extension/clients", { action: "pair", label, profileId: PROFILE, disclosureKey: preview.disclosure.disclosureKey });
      const mcp = paired.config.mcpServers["murage-browser"];
      return { clientId: paired.clientId, botId: paired.botId, ...mcp, configPath: mcp.env.MURAGE_BROWSER_MCP_CONFIG };
    },
    /** The paired app's own HTTP credential, read from its pairing file. */
    credential(launch: PairedLaunch): { authorization: string; "x-murage-browser-client": string } {
      const saved = JSON.parse(readFileSync(launch.configPath, "utf8"));
      return { authorization: `Bearer ${saved.token}`, "x-murage-browser-client": saved.clientId };
    },
    /** One request to the paired app's route whose last byte is sent only when the returned step is called; it answers the status. */
    async slowly(launch: PairedLaunch, body: unknown): Promise<() => Promise<number>> {
      const text = JSON.stringify(body);
      const request = httpRequest(server.info.url + "/api/browser-extension/mcp", { method: "POST",
        headers: { ...this.credential(launch), "content-type": "application/json", "content-length": Buffer.byteLength(text) } });
      const status = new Promise<number>((resolve, reject) => { request.once("error", reject); request.once("response", response => { response.resume(); resolve(response.statusCode ?? 0); }); });
      await new Promise<void>(resolve => { request.write(text.slice(0, -1), () => resolve()); });
      await new Promise(resolve => setTimeout(resolve, 500)); // the route lets the client in on the headers, then waits for the body
      return () => { request.end(text.slice(-1)); return status; };
    },
    /** The same launch with one field of its private pairing file changed. */
    rewrite(launch: PairedLaunch, change: Record<string, string>) {
      writeFileSync(launch.configPath, JSON.stringify({ ...JSON.parse(readFileSync(launch.configPath, "utf8")), ...change }), { mode: 0o600 });
    },
    hold() { writeFileSync(file("fixture-hold"), ""); },
    held: () => existsSync(file("fixture-hold-reached")),
    letGo() { rmSync(file("fixture-hold"), { force: true }); rmSync(file("fixture-hold-reached"), { force: true }); },
    advance(ms: number) { writeFileSync(file("fixture-clock"), String(ms)); },
    start(launch: Pick<PairedLaunch, "command" | "args" | "env">, extra: Record<string, string> = {}) {
      const child = spawn(launch.command, launch.args, { env: { PATH: process.env.PATH ?? "", ...launch.env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
      children.add(child);
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
      child.stdin.on("error", () => { /* a refused process closes its input */ });
      const frames = () => stdout.split("\n").filter(Boolean).map(line => JSON.parse(line));
      const exited = new Promise<PairedRun>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => { children.delete(child); resolve({ code, stderr, frames: frames() }); });
      });
      return {
        exited, frames, stderr: () => stderr,
        send(rpc: { id: number; method: string; params?: unknown }) { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...rpc }) + "\n"); },
        end() { child.stdin.end(); },
        /** The answer to `id`, or undefined when the process ended, or 15 s passed, without one. */
        async answer(id: number): Promise<any> {
          let over = false; const until = performance.now() + 15_000; void exited.then(() => { over = true; }, () => { over = true; });
          for (;;) {
            const found = frames().find(frame => frame.id === id);
            if (found || over || performance.now() > until) return found;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
        },
      };
    },
  };
}
