// Adapted from OpenMausBot #960, fef5542f462ca95843524f279936b9f4d13f615c (Apache-2.0).
// Named native accounts are provider instances. Claude owns their credentials.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename,dirname,isAbsolute,join,normalize,win32 } from "node:path";
import { z } from "zod";
import { DATA_DIR } from "./config.ts";
import { rootFor } from "./data-roots.ts";
import { LocalSetupError } from "./local-setup-failure.ts";
import type { InstanceConfig,InstanceConfigMap } from "./contracts.ts";
import { resolveCli } from "./procs.ts";
import { BEDROCK_PROFILE_RE, BEDROCK_REGION_RE, decodeBedrockBinding, maskAccount } from "./bedrock-env.ts";

export const CLAUDE_ACCOUNT_ENV_KEYS = [
  "CLAUDE_CODE_OAUTH_TOKEN","CLAUDE_CODE_OAUTH_REFRESH_TOKEN","CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR","CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR","ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL","ANTHROPIC_CUSTOM_HEADERS","ANTHROPIC_PROFILE",
  "CLAUDE_CODE_USE_BEDROCK","CLAUDE_CODE_USE_VERTEX","CLAUDE_CODE_USE_FOUNDRY",
] as const;

export function resolveClaudeConfigDir(configDir?:string,env:NodeJS.ProcessEnv=process.env):string {
  const home=env.HOME||env.USERPROFILE||homedir();
  const chosen=configDir?.trim()||env.CLAUDE_CONFIG_DIR||join(home,".claude");
  const expanded=chosen==="~"?home:chosen.startsWith("~/")?join(home,chosen.slice(2)):chosen;
  if(!isAbsolute(expanded)||expanded.length>4096||/[\p{Cc}\p{Cf}]/u.test(expanded))throw new Error("Use an absolute Claude configuration directory or a path beginning with ~/.");
  return normalize(expanded);
}

/** No explicit named root means no change to the default login namespace,
 * including the exact inherited CLAUDE_CONFIG_DIR string and Claude-Mem hooks. */
export function claudeAccountEnvironment(source:NodeJS.ProcessEnv,configDir?:string):NodeJS.ProcessEnv {
  const env={...source};if(!configDir?.trim())return env;
  for(const key of Object.keys(env))if(key.toUpperCase()==="CLAUDE_CONFIG_DIR"||(CLAUDE_ACCOUNT_ENV_KEYS as readonly string[]).includes(key.toUpperCase())||key.toUpperCase().startsWith("CLAUDE_CODE_OAUTH_"))delete env[key];
  const directory=resolveClaudeConfigDir(configDir,source);
  // RH4: an account whose folder could not be re-homed never gets CLAUDE_CONFIG_DIR at its old path.
  const unavailable=unavailableAccounts.get(configDir.trim())??unavailableAccounts.get(directory);
  if(unavailable)throw new LocalSetupError("working-folder",unavailable);
  env.CLAUDE_CONFIG_DIR=canonicalProvidersDir(directory);
  return env;
}

const text=z.string().trim().max(4096).refine(value=>!/[\p{Cc}\p{Cf}]/u.test(value),"Control characters are not allowed");
/** S5-DATADIR-PATHS sites 6 RH4: accounts whose folder could not be re-homed, by stored configDir. In memory only. */
const unavailableAccounts=new Map<string,string>();
export function markClaudeAccountUnavailable(configDir:string,text:string):void{unavailableAccounts.set(configDir.trim(),text);}
export function claudeAccountUnavailable(configDir:string):string|undefined{return unavailableAccounts.get(configDir.trim());}
/** C8 + DR5: a configDir under the providers root is handed to the engine in its canonical form; the providers root
 * must be ok (else the turn ends with the providers card through WT4). Lexical stays in config.json. */
function canonicalProvidersDir(directory:string):string{
  const providers=join(DATA_DIR,"providers");
  const rel=relativeInside(providers,directory);if(rel===undefined)return directory;
  const snapshot=rootFor("providers");
  return snapshot.state==="ok"?join(snapshot.canonical,...rel.split(/[\\/]/).filter(Boolean)):directory;
}
function relativeInside(root:string,path:string,platform:NodeJS.Platform=process.platform):string|undefined{
  if(platform==="win32"){
    const a=win32.normalize(root),b=win32.normalize(path);
    if(b.toLowerCase()===a.toLowerCase())return "";
    const prefix=a.endsWith("\\")?a:a+"\\";
    return b.toLowerCase().startsWith(prefix.toLowerCase())?b.slice(prefix.length):undefined;
  }
  const a=normalize(root),b=normalize(path);
  if(b===a)return "";
  const prefix=a.endsWith("/")||a.endsWith("\\")?a:a+"/";
  return b.startsWith(prefix)?b.slice(prefix.length):undefined;
}
export { relativeInside as relativeInsideForTest };
/** M9: the client sends only profile and region; the server writes accountId and epoch. */
const bedrockInput=z.object({profile:z.string().regex(BEDROCK_PROFILE_RE),region:z.string().regex(BEDROCK_REGION_RE)}).strict();
export const createClaudeAccountSchema=z.object({displayName:text.min(1).max(80),configDir:text.optional(),bedrock:bedrockInput.optional()}).strict();
export const claudeAccountSettingsSchema=z.object({displayName:text.min(1).max(80).optional(),configDir:text.optional(),bedrock:bedrockInput.optional()}).strict().refine(value=>Object.keys(value).length>0,"No settings supplied");
function rawConfig(entry:InstanceConfig):Record<string,unknown>{return entry.config&&typeof entry.config==="object"&&!Array.isArray(entry.config)?entry.config as Record<string,unknown>:{};}
export function accountDirectory(entry:InstanceConfig):string {
  const value=rawConfig(entry).configDir;if(value!==undefined&&typeof value!=="string")throw new Error("Invalid saved Claude configuration directory.");
  return resolveClaudeConfigDir(value as string|undefined,{...process.env,...entry.environment});
}
function directoryIdentity(path:string):string {
  // Login may not have created the leaf yet. Resolve its existing parent so
  // symlink aliases cannot reserve two names for one future credential root.
  const missing:string[]=[];let current=path;
  for(;;){
    try{const canonical=join(realpathSync.native(current),...missing.reverse());return process.platform==="win32"?canonical.toLowerCase():canonical;}
    catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw new Error("Claude configuration directory cannot be resolved.");const parent=dirname(current);if(parent===current)throw new Error("Claude configuration directory cannot be resolved.");missing.push(basename(current));current=parent;}
  }
}
export function assertSeparateClaudeAccount(instances:InstanceConfigMap,id:string,entry:InstanceConfig):void {
  const directory=directoryIdentity(accountDirectory(entry));
  const defaultDirectory=directoryIdentity(resolveClaudeConfigDir());
  if(directory===defaultDirectory)throw Object.assign(new Error("Use the existing default Claude account or choose a separate configuration directory."),{status:409});
  for(const [otherId,other] of Object.entries(instances)){
    if(otherId===id||other.driver!=="claudeAgent")continue;
    let otherDirectory:string;try{otherDirectory=directoryIdentity(accountDirectory(other));}catch{continue;}
    if(otherDirectory===directory)throw Object.assign(new Error("That Claude directory is already configured. Select its existing account."),{status:409});
  }
}

/** The caller supplies a persistable map, never runtime-injected credentials. */
export function newClaudeAccount(instances:InstanceConfigMap,body:unknown,dataDir=DATA_DIR){
  const input=createClaudeAccountSchema.parse(body),next=structuredClone(instances),instanceId=`claude-${randomUUID()}`;
  const installed=Object.values(next).find(entry=>entry.driver==="claudeAgent");
  const cli=installed?rawConfig(installed).cli:undefined;
  const entry:InstanceConfig={driver:"claudeAgent",displayName:input.displayName,config:{...(typeof cli==="string"&&cli?{cli}:{}),configDir:resolveClaudeConfigDir(input.configDir||join(dataDir,"providers",instanceId)),...(input.bedrock?{bedrock:{profile:input.bedrock.profile,region:input.bedrock.region}}:{})}};
  assertSeparateClaudeAccount(next,instanceId,entry);next[instanceId]=entry;return {instanceId,instances:next};
}

/** A user-pasted native login command. No credential values appear in argv;
 * the subshell/process block restores the user's shell environment on exit. */
export function claudeSignInCommand(cli:string,directory:string,platform:NodeJS.Platform=process.platform):string {
  const resolved=resolveCli(cli,directory?["auth","login"]:[]);
  if(platform==="win32"){
    const quote=(value:string)=>`'${value.replaceAll("'","''")}'`;
    const command=`& ${[resolved.command,...resolved.args].map(quote).join(" ")}`;
    if(!directory)return command;
    const keys=[...CLAUDE_ACCOUNT_ENV_KEYS,"CLAUDE_CONFIG_DIR"];
    return `& { $murageAccountKeys = ${keys.map(quote).join(",")}; $murageAccountSaved = @{}; foreach ($key in $murageAccountKeys) { $murageAccountSaved[$key] = [Environment]::GetEnvironmentVariable($key, 'Process'); [Environment]::SetEnvironmentVariable($key, $null, 'Process') }; try { $env:CLAUDE_CONFIG_DIR = ${quote(directory)}; ${command} } finally { foreach ($key in $murageAccountKeys) { [Environment]::SetEnvironmentVariable($key, $murageAccountSaved[$key], 'Process') } } }`;
  }
  const quote=(value:string)=>`'${value.replaceAll("'",`'"'"'`)}'`;
  const command=[resolved.command,...resolved.args].map(quote).join(" ");
  return directory?`(unset ${CLAUDE_ACCOUNT_ENV_KEYS.join(" ")}; export CLAUDE_CONFIG_DIR=${quote(directory)}; ${command})`:command;
}

/** M9: what Settings shows for a Bedrock account: profile, region and the masked account (the full id only in the Save response). */
export function bedrockInfo(entry:InstanceConfig){
  const block=rawConfig(entry).bedrock;if(!block||typeof block!=="object"||Array.isArray(block))return undefined;
  const b=block as Record<string,unknown>,bound=decodeBedrockBinding(block);
  const profile=typeof b.profile==="string"?b.profile:"",region=typeof b.region==="string"?b.region:"";
  return {profile,region,bound:!!bound,...(bound?{accountSuffix:maskAccount(bound.accountId),label:`Claude on Bedrock (AWS ${maskAccount(bound.accountId)}, ${bound.region})`}:{label:"Claude on Bedrock (not set up)"})};
}
export function claudeAccountInfo(instanceId:string,entry:InstanceConfig,cli:string){
  const raw=rawConfig(entry).configDir;
  if(raw!==undefined&&typeof raw!=="string")throw new Error("Invalid saved Claude configuration directory.");
  const configDir=typeof raw==="string"&&raw.trim()?accountDirectory(entry):"";
  // RH4: sign-in is disabled for an account whose folder could not be re-homed
  const unavailable=typeof raw==="string"?claudeAccountUnavailable(raw):undefined;
  const bedrock=bedrockInfo(entry);
  return {configDir,managed:!!configDir,isDefault:instanceId==="claude",signInCommand:unavailable||bedrock?"":claudeSignInCommand(cli,configDir),...(bedrock?{bedrock}:{}),...(unavailable?{unavailable}:{}),signInShell:process.platform==="win32"?"powershell" as const:"sh" as const};
}

/** Test seam, never in production: a NODE_ENV=test launch with MURAGE_TEST_ACCOUNT_RELOAD_FAIL=1 (not packaged) fails the account
 * route's engine reload, so the undo's reload fails too and the change ends unconfirmed (SE20 route witness). Registry reloads
 * never throw on their own (a bad entry becomes a shadow), so nothing else reaches that answer in a booted server. */
export function accountReloadFaultSeam(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === "test" && env.MURAGE_TEST_ACCOUNT_RELOAD_FAIL === "1" && !env.MURAGE_PACKAGED && !env.MURAGE_RESOURCES_PATH && !env.OMB_RESOURCES_PATH;
}
/** SWEEP-1210 SE20: both the change and its undo went unconfirmed. Names a
 * step the owner can take and the page that exists, never "inspect Engines". */
export const CLAUDE_ACCOUNT_UNCONFIRMED = "Murage could not confirm that this Claude account change took effect or was undone. Restart Murage, then check the account in Settings, Models & engines before you try again.";
