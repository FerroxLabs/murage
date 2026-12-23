import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { registerBusyloopPayloadSite } from "../../../shared/flux-route.ts";
import { writeFileAtomic } from "../../atomic.ts";
import { DATA_DIR } from "../../config.ts";
import { fuigoHomeFromEnv, scanFolderTrustSources } from "../../folder-trust.ts";
import { answerFromTrustFs, trustFs } from "../../trust-fs.ts";
import { folderSourcesRunCommands } from "./fuigo-trust-reply.ts";
import { ownToolSwitchedOn } from "../../../shared/own-servers.ts";

const tools = new Set(["memory_search", "memory_get", "memory_save", "memory_propose_correction", "memory_forget", "thread_search", "thread_list", "thread_read"]);
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

/** One unpredictable alias; the longest qualified tool is 61 bytes. */
export const newFuigoMemoryAlias = () => `murage-memory-${randomBytes(10).toString("hex")}`;

// H104 (1), MAIN-RULING :23906. The alias is a GUARD: fuigoMemoryAllowOnce answers allow_once, with no card, only for a
// permission request whose Fuigo-stamped MCP target is `<alias>__<memory tool>`. It keeps that silent approval to the one
// memory mount Murage handed this chat's engine; any other server name (another chat's alias, this chat's alias from
// before its memory was revoked or the chat was reset, a guess) gets the ordinary owner card. The check is by name only,
// and a stable name is known to the model, so a server declared under it in config the engine loads (the folder's
// .mcp.json, its engine config, the Fuigo home's config.toml) would pass it: such a turn gets a new name (memoryNameMayBeDeclared), and the same check runs again once the engine has
// answered session/new or session/load, before the prompt (core.ts): a declaration that appeared between the two checks ends the
// silent allow for that process and rotates the name (MAIN-RULING :24081). ACCEPTED LIMIT: a writer that adds AND removes the
// declaration between the two checks; it already runs as the owner, and the engine would start its server anyway. It used to be new every turn, which put a changing name at byte 10,441 of every request, so the
// provider cache never held anything after it. Now it is random ONCE per chat, kept on the server, the same on every
// turn; a turn whose memory was revoked, rebuilt or turned off, or whose audience moved
// (memoryAliasReset, never a mere missing cursor) gets a new one, and a copied chat (a new thread id)
// starts with its own. It is never derived from the thread id or anything about the owner.
const aliasShape = /^murage-memory-[a-f0-9]{20}$/;
/** The MCP import gates of fuigo.ts FUIGO_EXTERNAL_MCP_GATES (named here: fuigo.ts imports the core, which imports this file). */
const EXTERNAL_MCP_GATES = new Set(["FUIGO_CLAUDE_MCPS_ENABLED", "FUIGO_CURSOR_MCPS_ENABLED", "FUIGO_CODEX_MCPS_ENABLED"]);

/** True when config the engine loads could declare a server under this chat's name: any MCP or engine config file or folder
 *  from the cwd up to its git root (no parsing, so no escape or format hides a name), or a Fuigo home config.toml that names
 *  a murage-memory- server or holds an escape (the Cloud launcher's own config names only murage_selected and murage-memory__),
 *  or the owner's global MCP imports or Claude Code plugins. Fails closed: an unreadable folder counts as declared.
 *  Every file call is answered off the serving thread (trust-fs.ts, a fresh snapshot each call, nothing kept): the cwd chain is the
 *  turn's folder, and one blocked call there froze the app for 3 s (folder-trust-turn-offthread-1024, MAIN-RULING TRAIN 2 CLOSE (1)).
 *  A check that does not settle counts as declared. */
export const memoryNameMayBeDeclared = (cwd: string, env: Record<string, string | undefined>): Promise<boolean> =>
  answerFromTrustFs(new Map(), () => memoryNameDeclaredNow(cwd, env)).catch(() => true);
function memoryNameDeclaredNow(cwd: string, env: Record<string, string | undefined>): boolean {
  // The owner's global Claude Code, Cursor and Codex MCP servers, when the owner opted their import back in (fuigo.ts
  // isolateFuigoFromExternalMcp sets these gates to 0 otherwise), and Claude Code plugins, which no gate turns off.
  if (Object.entries(env).some(([name, value]) => EXTERNAL_MCP_GATES.has(name.toUpperCase()) && value !== undefined && value !== "0")) return true;
  const home = env.HOME ?? env.USERPROFILE;
  if (home && trustFs.existsSync(join(home, ".claude", "plugins"))) return true;
  try {
    if (folderSourcesRunCommands(scanFolderTrustSources(cwd).sources, false)) return true;
  } catch {
    return true;
  }
  try {
    return /murage-memory-|\\u/i.test(trustFs.readFileSync(join(fuigoHomeFromEnv(env), "config.toml")));
  } catch {
    return false;
  }
}
const aliasesPath = (dataDir: string) => join(dataDir, "native", "fuigo-memory-aliases.json");

function readAliases(dataDir: string, path = aliasesPath(dataDir), shape = aliasShape): Record<string, string> {
  try {
    const parsed = registerBusyloopPayloadSite("read", JSON.parse(readFileSync(path, "utf8"))) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([, value]) => typeof value === "string" && shape.test(value))) as Record<string, string>;
  } catch {
    return {};
  }
}

/** This chat's memory alias: the stored one, or (first turn, or `fresh` on a reset turn) a new random one, stored before it is used. */
export function fuigoMemoryAliasFor(threadId: string, opts: { fresh?: boolean } = {}, dataDir = DATA_DIR): string {
  const all = readAliases(dataDir);
  if (!opts.fresh && all[threadId]) return all[threadId];
  all[threadId] = newFuigoMemoryAlias();
  mkdirSync(join(dataDir, "native"), { recursive: true, mode: 0o700 });
  writeFileAtomic(aliasesPath(dataDir), `${JSON.stringify(all)}\n`, { mode: 0o600 });
  return all[threadId];
}

/** A deleted chat's alias goes with it (message-db.ts deleteThread). A store that cannot be rewritten keeps a random string only. */
export function forgetFuigoMemoryAlias(threadId: string, dataDir = DATA_DIR): void {
  const all = readAliases(dataDir);
  if (!Object.hasOwn(all, threadId)) return;
  delete all[threadId];
  try { writeFileAtomic(aliasesPath(dataDir), `${JSON.stringify(all)}\n`, { mode: 0o600 }); } catch { /* the chat's rows are gone; a stale random alias names nothing */ }
}

const routedHomesPath = (dataDir: string) => join(dataDir, "native", "fuigo-routed-homes.json");
const routedHomeShape = /^fuigoAgent-[a-f0-9]{24}$/;

/** H104 (2): the folder name of this chat's routed Fuigo home under native/provider-turns. The home path stands in the
 * request before the history (the skill listing), so a new one each turn means nothing after it is ever cached. Random once
 * per chat, never from the thread id, kept until the chat is deleted; the folder itself is emptied at every turn's start and end. */
export function fuigoRoutedHomeFor(threadId: string, dataDir = DATA_DIR): string {
  const all = readAliases(dataDir, routedHomesPath(dataDir), routedHomeShape);
  if (all[threadId]) return all[threadId];
  all[threadId] = `fuigoAgent-${randomBytes(12).toString("hex")}`;
  mkdirSync(join(dataDir, "native"), { recursive: true, mode: 0o700 });
  writeFileAtomic(routedHomesPath(dataDir), `${JSON.stringify(all)}\n`, { mode: 0o600 });
  return all[threadId];
}

/** H104: the session id a routed chat's engine opens its fresh session with. The engine sends its session id to the provider as the
 * conversation and cache id (x-fuigo-session-id, x-fuigo-conv-id; prompt_cache_key on the Responses API), and a routed turn's home is
 * emptied, so without this the provider sees a new conversation every turn. Derived from the chat's random home name (never the thread
 * id), so it lives and dies with that name; any other home (a one-off temp home, a Cloud per-turn path) gets none. */
export function fuigoRoutedSessionId(home: string): string | undefined {
  const name = basename(home);
  if (!routedHomeShape.test(name)) return undefined;
  const id = createHash("sha256").update(`murage-routed-session:${name}`).digest().subarray(0, 16);
  id[6] = (id[6] & 0x0f) | 0x40; id[8] = (id[8] & 0x3f) | 0x80;
  const hex = id.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A deleted chat's routed home goes with it (message-db.ts deleteThread): the folder (normally already emptied) and its name. */
export function forgetFuigoRoutedHome(threadId: string, dataDir = DATA_DIR): void {
  const all = readAliases(dataDir, routedHomesPath(dataDir), routedHomeShape);
  if (!Object.hasOwn(all, threadId)) return;
  try { rmSync(join(dataDir, "native", "provider-turns", all[threadId]), { recursive: true, force: true }); } catch { /* emptied at the next start anyway; the name is dropped below */ }
  delete all[threadId];
  try { writeFileAtomic(routedHomesPath(dataDir), `${JSON.stringify(all)}\n`, { mode: 0o600 }); } catch { /* the chat's rows are gone; a stale random name names nothing */ }
}

/** Canonical metadata is stamped by Fuigo's registered toolset. Display labels
 * or model arguments alone cannot establish ownership of a memory proxy. */
export function fuigoMemoryAllowOnce(toolCall: unknown, options: unknown, alias: string): string | null {
  if (!aliasShape.test(alias) || !record(toolCall) || !record(toolCall._meta)) return null;
  const identity = toolCall._meta["fuigo/tool"];
  if (!record(identity) || identity.version !== 1) return null;
  let target: unknown = identity.namespace === "mcp" ? identity.name : undefined;
  // Fuigo 1.0.17 stamps the registered dispatcher, not its discovered MCP target.
  // Unwrap only that typed dispatcher shape; the current turn's nonce still owns
  // the exact eight destinations (five memory_*, three thread_*). Their arguments remain checked by our proxy.
  if (identity.namespace === "fuigo_build" && identity.name === "use_tool" && identity.kind === "use_tool" && identity.read_only === false) {
    const input = toolCall.rawInput;
    if (!record(input) || input.variant !== "UseTool" || typeof input.tool_name !== "string" || !record(input.tool_input) ||
      Object.keys(input).length !== 3 || !["variant", "tool_name", "tool_input"].every(key => Object.hasOwn(input, key))) return null;
    target = input.tool_name;
  }
  // memory_forget only while the MURAGE_MEMCORE switch is on (1.0.25 core, q1025-memcore r17): with it off the name is not one of the destinations
  if (![...tools].some(tool => ownToolSwitchedOn(tool) && target === `${alias}__${tool}`) || !Array.isArray(options)) return null;
  const once = options.filter(option => record(option) && option.kind === "allow_once" && typeof option.optionId === "string" && option.optionId.length > 0);
  if (once.length !== 1) return null;
  const id = once[0].optionId as string;
  return options.filter(option => record(option) && option.optionId === id).length === 1 ? id : null;
}
