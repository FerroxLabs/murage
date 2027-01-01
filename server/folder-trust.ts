// Murage's own per-folder trust record (0.1.52 FUIGOTRUST1).
//
// Fuigo 1.0.13 keeps repo-local sources — project instructions (AGENTS.md,
// CLAUDE.md, rules), .mcp.json, project `.fuigo/` and `.claude/` config,
// project skills, hooks, plugins and agents — behind a per-workspace trust
// gate, and resolves "untrusted" on its own whenever it cannot ask (Murage's
// piped `agent stdio` spawn, upstream fuigo-workspace/src/folder_trust.rs
// `decide`). Murage asks the human instead, once per folder, and keeps the
// answer here: server-side, in the installation's own data dir next to
// bots.json, keyed by the same canonical workspace root Fuigo keys on (the
// git worktree root when the folder is inside a repository, else the folder
// itself). The record is the single source for both the `--trust` argv the
// driver passes and the answer it gives to Fuigo's own interactive request.
//
// The scan mirrors upstream `collect_repo_config_kinds` by NAME so the card
// can say what the folder would contribute ("AGENTS.md, .mcp.json, .fuigo/
// skills"). It walks the same cwd → git-root chain the upstream loaders walk.
// Fuigo's scan stays authoritative for the gate itself: if it gates something
// this scan did not name, its request still reaches the driver and the card.
import { buildFolderTrustSnapshot, type FolderTrustIndex } from "./folder-trust-index.ts";
import { trustFs } from "./trust-fs.ts";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { dataRoots, ownedPath } from "./data-roots.ts";
import type { Partition } from "./execution-audience.ts";
import { rebaseStoredPath, type Constructors } from "./stored-paths.ts";
import type { BotRecord, Store } from "./store.ts";

import { writeFileAtomic } from "./atomic.ts";
import { trustCaptureAuthorityRead } from "./decision/trust-capture.ts";
import { readPersistedJson } from "./persisted-state.ts";
import type { FolderTrustDecision } from "../shared/folder-trust.ts";

export type { FolderTrustDecision } from "../shared/folder-trust.ts";

/** Project instruction files upstream reads (`CompatConfig::agent_filenames`). */
const INSTRUCTION_FILES = ["AGENTS.md", "AGENT.md", "Agents.md", "CLAUDE.md", "Claude.md", "CLAUDE.local.md", ".claude/CLAUDE.md", ".claude/CLAUDE.local.md"];
/** Rules directories (`rules_dirs`). */
const RULES_DIRS = [".fuigo/rules", ".claude/rules", ".cursor/rules"];
/** Project skill and command roots (`skill_config_dirs` × SKILL_SUBDIRS + COMMAND_SUBDIR). */
const SKILL_DIRS = [".fuigo", ".agents", ".claude", ".cursor"].flatMap((d) => [`${d}/skills`, `${d}/commands`]);
/** Code-exec and policy sources: MCP, LSP, hooks, plugins, agents, permission rules, env.
 * `.fuigo/config.toml` counts by presence; upstream gates it only when it carries
 * `[mcp_servers]`, `[plugins].paths` or `[permission]` rules, so a config that
 * sets nothing of the kind may see a card the engine would not have raised —
 * an honest question about the folder either way, never a missed one. */
const CONFIG_FILES = [".mcp.json", ".fuigo/config.toml", ".fuigo/lsp.json", ".cursor/mcp.json", ".cursor/hooks.json", ".claude/settings.json", ".claude/settings.local.json", ".envrc"];
const CONFIG_DIRS = [".fuigo/hooks", ".fuigo/plugins", ".claude/plugins", ".fuigo/agents", ".claude/agents", ".fuigo/roles", ".fuigo/personas", ".fuigo/workflows"];

function isDir(path: string): boolean {
  try {
    return trustFs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}
function isFile(path: string): boolean {
  try {
    return trustFs.statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The canonical real path, or the resolved path when it does not exist. */
export function canonicalFolder(path: string): string {
  try {
    return trustFs.realpathNative(path);
  } catch {
    return resolve(path);
  }
}

/** The git worktree root containing `folder` (a directory with `.git`, file
 * or dir — a linked worktree keeps a `.git` file), or null outside a repo. */
export function gitRootOf(folder: string): string | null {
  let dir = canonicalFolder(folder);
  for (;;) {
    if (trustFs.existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `{folder}/.git` exists, as a file or a directory (the generation 2 card's worktree sentence). */
export function folderHasGit(folder: string): boolean {
  return trustFs.existsSync(join(folder, ".git"));
}

/** The user's home, canonicalized once; a repo that IS the home folder (a
 * dotfiles checkout) must never become a trust key covering everything. */
const canonicalHome = () => canonicalFolder(homedir());

/** A key Fuigo refuses to record — and so does Murage: the home folder, a
 * filesystem root, or a relative path. Such a folder is never gated upstream
 * (`is_unsafe_trust_root` → trusted), so no card is ever raised for it. */
export function isUnrecordableTrustRoot(key: string): boolean {
  if (!key || key !== resolve(key)) return true;
  if (parse(key).root === key) return true;
  return canonicalFolder(key) === canonicalHome();
}

/** `[core]` settings of a git directory that decide its working tree, read
 * the way libgit2 does when it opens the directory: `core.bare` and
 * `core.worktree`. Missing or unreadable config = neither set. */
function gitCoreConfig(gitDir: string): { bare: boolean; worktree: string | null } {
  let text: string;
  try {
    text = trustFs.readFileSync(join(gitDir, "config"));
  } catch {
    return { bare: false, worktree: null };
  }
  let inCore = false;
  let bare = false;
  let worktree: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, "").replace(/\s*[#;].*$/, "");
    if (!line) continue;
    if (line.startsWith("[")) {
      inCore = /^\[\s*core\s*\]$/i.test(line);
      continue;
    }
    if (!inCore) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const name = line.slice(0, eq).trim().toLowerCase();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (name === "bare") bare = value.toLowerCase() === "true";
    else if (name === "worktree") worktree = value;
  }
  return { bare, worktree };
}

/** The main checkout's root for a LINKED git worktree root (`<root>/.git`
 * is a file naming a gitdir under the main repository's `worktrees/`), or
 * null when `root` is not one. Mirrors the git-topology branch of upstream
 * `workspace_key` (fuigo-workspace/src/trust.rs, git2): the linked
 * worktree's common gitdir is opened as the main repository, and the
 * collapse fires ONLY for the conventional `<main>/.git` layout — the main
 * repository's inferred working tree must own the common gitdir as its
 * `.git`. A bare repository (no working tree) or a `--separate-git-dir`
 * checkout (the gitdir's parent is not the checkout) fails that guard and
 * the worktree keeps its own root, narrow and never widened. A submodule's
 * `.git` file names a gitdir with no `commondir`/`gitdir` files and is not
 * a worktree either. */
export function linkedWorktreeMainRoot(root: string): string | null {
  const dotGit = join(root, ".git");
  let link: string;
  try {
    if (!trustFs.statSync(dotGit).isFile()) return null;
    link = trustFs.readFileSync(dotGit);
  } catch {
    return null;
  }
  const named = /^gitdir:\s*(.+?)\s*$/m.exec(link);
  if (!named) return null;
  const gitDir = canonicalFolder(resolve(root, named[1]!));
  // libgit2 `repo_is_worktree`: a `gitdir` file inside the gitdir marks a
  // linked worktree; `commondir` names the shared (main) git directory
  let commonRel: string;
  try {
    if (!isFile(join(gitDir, "gitdir"))) return null;
    commonRel = trustFs.readFileSync(join(gitDir, "commondir")).trim();
  } catch {
    return null;
  }
  if (!commonRel) return null;
  const commonDir = canonicalFolder(resolve(gitDir, commonRel));
  if (commonDir === gitDir || !isDir(commonDir)) return null;
  const core = gitCoreConfig(commonDir);
  // the main repository's working tree as libgit2 infers it: `core.worktree`
  // when set (relative to the gitdir), none for a bare repository, else the
  // gitdir's parent
  const mainWorkdir = core.worktree ? resolve(commonDir, core.worktree) : core.bare ? null : dirname(commonDir);
  if (!mainWorkdir) return null;
  if (canonicalFolder(join(mainWorkdir, ".git")) !== commonDir) return null;
  return canonicalFolder(mainWorkdir);
}

export interface FolderTrustKeyOptions {
  /** The Fuigo home whose `worktrees.db` the engine consults for this turn
   * (`fuigoHomeFromEnv`); null/undefined = no registry — a provider-routed
   * turn runs under a per-turn temporary FUIGO_HOME that has none, so the
   * key is git's alone. */
  fuigoHome?: string | null;
}

/** The trust key for a folder: the canonical git root when the folder sits in
 * a repository whose root is recordable, else the canonical folder itself.
 * A linked git worktree keys on its MAIN checkout's root (FUIGOTRUST3), so
 * every worktree of a repository shares one key with the checkout a
 * standalone `fuigo --trust` was run in. With a Fuigo home, a fuigo-managed
 * worktree (`fuigo -w`, FUIGOTRUST4) keys on its RECORDED source repo's git
 * root first, whatever git says about it. Mirrors upstream `workspace_key`
 * (fuigo-workspace/src/trust.rs): registry, then git topology, then the
 * over-broad-root fallback to the folder itself. */
export function folderTrustKey(folder: string, options: FolderTrustKeyOptions = {}): string {
  const key = gitDerivedTrustKey(folder, options.fuigoHome ?? null);
  if (key && !isUnrecordableTrustRoot(key)) return key;
  return canonicalFolder(folder);
}

/** Upstream `git_derived_workspace_key`: the key before the over-broad
 * check. A managed worktree collapses onto the git root of its recorded
 * source (upstream: `Repository::discover(source).workdir()`, else the
 * recorded path itself when the source is gone); otherwise git decides. */
function gitDerivedTrustKey(folder: string, fuigoHome: string | null): string | null {
  const source = fuigoHome ? managedWorktreeSourceRepo(folder, fuigoHome) : null;
  if (source) return gitRootOf(source) ?? canonicalFolder(source);
  const root = gitRootOf(folder);
  return root ? linkedWorktreeMainRoot(root) ?? root : null;
}

// ── the engine's managed-worktree registry (read-only) ────────────────────
//
// `fuigo -w` creates its worktrees under `<FUIGO_HOME>/worktrees/<repo>/<label>`
// and records each in `<FUIGO_HOME>/worktrees.db` (SQLite, fuigo-fast-worktree
// src/db: table `worktrees`, `path` UNIQUE and `source_repo`, both stored
// canonical by `register_worktree`). Upstream `source_repo_for_cwd`
// (fuigo-workspace/src/worktree/mod.rs) answers only for a cwd under the
// worktrees dir — the prefix test is on the cwd AS GIVEN against the home as
// the engine resolves it (`FUIGO_HOME` verbatim, else the canonical
// `<home>/.fuigo`) — walks the cwd up to the worktrees dir looking each path
// up canonicalized (`WorktreeDb::get`), and returns the first record's
// `source_repo`; a record's status is not consulted. Murage reads the same
// file read-only and never creates it (the engine's own open would); a
// database it cannot open or query is treated as the engine treats one it
// cannot open: logged, and no collapse.

export const UPSTREAM_WORKTREES_DB = "worktrees.db";
const UPSTREAM_WORKTREES_DIR = "worktrees";
const warnedWorktreesDb = new Set<string>();

/** The recorded source repo of the fuigo-managed worktree containing
 * `folder`, or null (no registry I/O for a folder outside the worktrees
 * dir). Mirrors upstream `source_repo_for_cwd`. */
export function managedWorktreeSourceRepo(folder: string, fuigoHome: string): string | null {
  const worktreesDir = join(fuigoHome, UPSTREAM_WORKTREES_DIR);
  if (!pathStartsWith(folder, worktreesDir) || relative(worktreesDir, folder) === "") return null;
  const file = join(fuigoHome, UPSTREAM_WORKTREES_DB);
  if (!isFile(file)) return null;
  let path = folder;
  while (pathStartsWith(path, worktreesDir) && relative(worktreesDir, path) !== "") {
    // `WorktreeDb::get` treats a string with a `/` as a path (canonicalized
    // before the lookup) and anything else as an id or label — so a
    // backslash-only spelling never matches by path, on the engine's side
    // and on this one
    if (path.includes("/")) {
      // the open and the query are file calls: answered off the serving thread (trust-fs.ts)
      const found = trustFs.worktreeSource(file, canonicalFolder(path));
      if ("error" in found) {
        warnWorktreesDb(file, found.error);
        return null;
      }
      if (found.source) return found.source;
    }
    const parent = dirname(path);
    if (parent === path) break;
    path = parent;
  }
  return null;
}

function warnWorktreesDb(file: string, error: string): void {
  const message = `[folder-trust] could not read the Fuigo worktree registry ${file}: ${error}`;
  if (warnedWorktreesDb.has(message)) return;
  warnedWorktreesDb.add(message);
  console.warn(message);
}

/** The directories the upstream loaders walk: `folder` up to and including
 * its git root (just `folder` outside a repository). */
export function chainDirs(folder: string): string[] {
  const start = canonicalFolder(folder);
  const root = gitRootOf(start);
  const dirs = [start];
  if (!root || root === start) return dirs;
  let dir = start;
  while (dir !== root) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dirs.push(parent);
    dir = parent;
  }
  return dirs;
}

export interface FolderTrustScan {
  key: string;
  folder: string;
  /** Names of the trust-sensitive sources present, deduplicated, in the order
   * a person would recognise them (instructions first). Empty = nothing to
   * gate, so no card. */
  sources: string[];
  /** 0.1.52 FUIGOTRUST2: the user's own Fuigo install already trusts this
   * workspace (`<FUIGO_HOME>/trusted_folders.toml`, the store standalone
   * `fuigo --trust` writes and the engine re-reads per session). Such a
   * folder runs trusted whatever Murage's record says — the engine never
   * asks and cannot be told otherwise — so no card is raised for it and no
   * "untrusted folder" chip is ever shown. Present only when true. */
  upstreamTrusted?: true;
  /** The same store holds a no for this workspace (/untrust, a CLI no): the
   * engine does not ask and Murage does not override it. Present only when true. */
  upstreamDeclined?: true;
}

export interface FolderTrustScanOptions {
  /** Settings must report grants effective for the running trust protocol. */
  trustGeneration?: 1 | 2;
  upstreamState?: { trusted: boolean; declined: boolean };
  /** The Fuigo home whose `trusted_folders.toml` the engine will read for
   * this turn (`fuigoHomeFromEnv`); null/undefined = do not consult one —
   * a provider-routed turn runs under a per-turn temporary FUIGO_HOME that
   * has no such file, so only Murage's own record speaks for it. */
  fuigoHome?: string | null;
}

/** What the folder would contribute to a Fuigo turn, by name. Cheap: a
 * bounded set of stat calls along the cwd → git-root chain, no parsing. */
export function scanFolderTrustSources(folder: string, options: FolderTrustScanOptions = {}): FolderTrustScan {
  const start = canonicalFolder(folder);
  // the key the ENGINE will use for this turn: the registry prefix test is
  // on the folder as given, so the folder is passed uncanonicalized
  const key = folderTrustKey(folder, options);
  const sources: string[] = [];
  // deduplicated case-insensitively: on a case-insensitive filesystem (macOS
  // APFS, Windows) "AGENTS.md" and "Agents.md" stat as the same file
  const seen = new Set<string>();
  const hit = (name: string) => {
    const lowered = name.toLowerCase();
    if (seen.has(lowered)) return;
    seen.add(lowered);
    sources.push(name);
  };
  if (isUnrecordableTrustRoot(key)) return { key, folder: start, sources };
  const dirs = chainDirs(start);
  for (const dir of dirs) for (const name of INSTRUCTION_FILES) if (isFile(join(dir, name))) hit(name);
  for (const dir of dirs) for (const name of RULES_DIRS) if (isDir(join(dir, name))) hit(name);
  for (const dir of dirs) for (const name of SKILL_DIRS) if (isDir(join(dir, name))) hit(name);
  for (const dir of dirs) for (const name of CONFIG_FILES) if (isFile(join(dir, name))) hit(name);
  for (const dir of dirs) for (const name of CONFIG_DIRS) if (isDir(join(dir, name))) hit(name);
  const upstream = options.upstreamState ? (options.upstreamState.trusted ? true : options.upstreamState.declined ? false : null) : options.fuigoHome ? upstreamFolderVerdict(readUpstreamTrustedFolders(options.fuigoHome, options.trustGeneration), folder, options) : null;
  // Legacy grants on generation 2 are ineffective, but they are not a stored no.
  const declined = options.upstreamState ? options.upstreamState.declined : upstream === false && (options.trustGeneration !== 2 || (options.fuigoHome && upstreamFolderVerdict(readUpstreamTrustedFolders(options.fuigoHome), folder, options) === false));
  return { key, folder: start, sources, ...(upstream === true ? { upstreamTrusted: true as const } : declined ? { upstreamDeclined: true as const } : {}) };
}

// ── the user's own Fuigo trust store (read-only) ─────────────────────────
//
// Fuigo 1.0.13 keeps its grants in `<FUIGO_HOME>/trusted_folders.toml`
// (fuigo-workspace/src/trust.rs), written by standalone `fuigo --trust` and
// by the `--trust` Murage passes on a trusted turn:
//
//     [folders."/abs/repo/root"]
//     trusted = true
//     decided_at = 1780000000
//
// The engine re-reads it per session and its `decide` answers Trusted from
// the store BEFORE anything else — before the interactive request Murage
// answers, before Murage's own record. A native-login turn (the user's real
// FUIGO_HOME) in such a folder therefore runs trusted no matter what the
// person told Murage. Murage reads the same file, read-only, so the card is
// not raised and the "untrusted folder" chip is not shown for a folder the
// engine will trust anyway. Never written here: `--trust` is the only way a
// Murage decision reaches that file, and only on a trusted turn.

/** Fuigo's home for a child env: `FUIGO_HOME` verbatim when non-empty (the
 * engine uses it as-is, uncanonicalized), else `<home>/.fuigo` with the
 * home canonicalized (upstream fuigo-dirs `fuigo_home_in`: `dunce::
 * canonicalize(home)`), which is what the engine's managed-worktree prefix
 * test compares a cwd against (FUIGOTRUST4). Mirrors upstream
 * `resolve_fuigo_home_from`; the same files as `fuigoHome` in
 * drivers/acp/fuigo.ts either way. */
export function fuigoHomeFromEnv(env: Record<string, string | undefined>): string {
  if (env.FUIGO_HOME) return env.FUIGO_HOME;
  return join(canonicalFolder(env.HOME || env.USERPROFILE || homedir()), ".fuigo");
}

export const UPSTREAM_TRUST_FILE = "trusted_folders.toml";

/** A TOML basic (`"…"`, with escapes) or literal (`'…'`) string at the start
 * of `text`; null when it is neither or is unterminated. */
function tomlString(text: string): { value: string; rest: string } | null {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return null;
  let value = "";
  for (let i = 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === quote) return { value, rest: text.slice(i + 1) };
    if (quote === "'" || ch !== "\\") {
      value += ch;
      continue;
    }
    const next = text[i + 1];
    i++;
    switch (next) {
      case "\\": value += "\\"; break;
      case '"': value += '"'; break;
      case "n": value += "\n"; break;
      case "t": value += "\t"; break;
      case "r": value += "\r"; break;
      case "b": value += "\b"; break;
      case "f": value += "\f"; break;
      case "u":
      case "U": {
        const width = next === "u" ? 4 : 8;
        const hex = text.slice(i + 1, i + 1 + width);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== width) return null;
        value += String.fromCodePoint(parseInt(hex, 16));
        i += width;
        break;
      }
      default:
        return null;
    }
  }
  return null;
}

/** A TOML key: quoted, or bare (`A-Za-z0-9_-`). */
function tomlKey(text: string): { value: string; rest: string } | null {
  const quoted = tomlString(text);
  if (quoted) return quoted;
  const bare = /^[A-Za-z0-9_-]+/.exec(text);
  return bare ? { value: bare[0], rest: text.slice(bare[0].length) } : null;
}

/** Strip a trailing `# comment` (outside quotes) and whitespace. */
function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i).trim();
  }
  return line.trim();
}

/** `trusted = true|false`, or null for any other value. */
function tomlTrusted(value: string): boolean | null {
  const v = value.trim();
  return v === "true" ? true : v === "false" ? false : null;
}

/** Parse the upstream `trusted_folders.toml` document into folder → trusted.
 * Understands exactly what the engine's `toml` serializer writes (one
 * `[folders."<key>"]` table per folder) plus the two hand-edit spellings a
 * TOML reader accepts for the same data (`[folders]` with inline tables or
 * dotted keys). Anything else — any line it does not recognise — makes the
 * whole document unparseable and yields an EMPTY map, the way the engine's
 * own reader treats a document its parser rejects: Murage must never trust
 * a folder the engine would not, or the turn would run untrusted with no
 * card and no chip. Returns null for an unparseable document. */
export function parseUpstreamTrustedFolders(text: string, generation: 1 | 2 = 1): Map<string, boolean> | null {
  const folders = new Map<string, boolean>();
  const consents = new Map<string, number>();
  // table state: null = root, "folders" = inside [folders], {key} = inside [folders."key"]
  let table: null | "folders" | { key: string } | "other" = null;
  const set = (key: string, trusted: boolean | null) => {
    if (trusted === null) return false;
    folders.set(key, trusted);
    return true;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = stripTomlComment(raw);
    if (!line) continue;
    if (line.startsWith("[")) {
      if (line.startsWith("[[") || !line.endsWith("]")) return null;
      const inner = line.slice(1, -1).trim();
      if (inner === "folders") { table = "folders"; continue; }
      if (inner.startsWith("folders.")) {
        const key = tomlKey(inner.slice("folders.".length));
        if (!key || key.rest.trim()) return null;
        table = { key: key.value };
        continue;
      }
      // a table this reader does not know (a future section): skip its body
      table = "other";
      continue;
    }
    const eq = (() => {
      // find the first `=` outside quotes
      let quote: string | null = null;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!;
        if (quote) {
          if (ch === "\\" && quote === '"') i++;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "=") return i;
      }
      return -1;
    })();
    if (eq < 0) return null;
    const lhs = line.slice(0, eq).trim();
    const rhs = line.slice(eq + 1).trim();
    if (table === "other") continue;
    if (table === null) return null; // a root-level key the document never has
    if (typeof table === "object") {
      if (lhs === "trusted") { if (!set(table.key, tomlTrusted(rhs))) return null; continue; }
      if (lhs === "decided_at") { if (!/^-?\d+$/.test(rhs)) return null; continue; }
      // Generation 2 requires consent 2; generation 1 keeps the legacy trusted flag semantics.
      if (lhs === "consent") { if (!/^\d+$/.test(rhs)) return null; consents.set(table.key, Number(rhs)); continue; }
      return null;
    }
    // inside [folders]: `"key" = { trusted = true, decided_at = 1 }` or `"key".trusted = true`
    const key = tomlKey(lhs);
    if (!key) return null;
    const after = key.rest.trim();
    if (after === "" && rhs.startsWith("{") && rhs.endsWith("}")) {
      let trusted: boolean | null = null;
      for (const part of rhs.slice(1, -1).split(",").map((p) => p.trim()).filter(Boolean)) {
        const m = /^([A-Za-z_]+)\s*=\s*(.+)$/.exec(part);
        if (!m) return null;
        if (m[1] === "trusted") { trusted = tomlTrusted(m[2]!); if (trusted === null) return null; }
        else if (m[1] === "decided_at") { if (!/^-?\d+$/.test(m[2]!.trim())) return null; }
        else if (m[1] === "consent") { if (!/^\d+$/.test(m[2]!.trim())) return null; consents.set(key.value, Number(m[2])); }
        else return null;
      }
      if (trusted === null) return null;
      folders.set(key.value, trusted);
      continue;
    }
    if (after === ".trusted") { if (!set(key.value, tomlTrusted(rhs))) return null; continue; }
    if (after === ".decided_at") { if (!/^-?\d+$/.test(rhs)) return null; continue; }
    if (after === ".consent") { if (!/^\d+$/.test(rhs)) return null; consents.set(key.value, Number(rhs)); continue; }
    return null;
  }
  if (generation === 2) for (const [key, trusted] of folders) if (trusted && consents.get(key) !== 2) folders.set(key, false);
  return folders;
}

/** The user's own Fuigo grants: folder → trusted, from
 * `<fuigoHome>/trusted_folders.toml`. Missing, unreadable or unparseable →
 * empty (the engine's own rule). Read fresh every time: the engine re-reads
 * per session, and standalone Fuigo may have written it a moment ago. */
export function readUpstreamTrustedFolders(fuigoHome: string, generation: 1 | 2 = 1): Map<string, boolean> {
  let text: string;
  try {
    text = trustFs.readFileSync(join(fuigoHome, UPSTREAM_TRUST_FILE));
  } catch {
    return new Map();
  }
  if (!text.trim()) return new Map();
  return parseUpstreamTrustedFolders(text, generation) ?? new Map();
}

export interface UpstreamTrustFile {
  file: string;
  /** Keys the file answers no for, exactly as written there. */
  declines: string[];
  /** The file exists and could not be read or parsed. */
  unreadable: boolean;
}

/** What Settings says about the engine's own trust file. Same text and parser
 * as `readUpstreamTrustedFolders`, which folds every failure into empty for the
 * engine's rule; a screen needs to tell a broken file from one that is absent.
 * Absent or empty is a file with nothing in it. No turn reads this. */
export function readUpstreamTrustFile(fuigoHome: string): UpstreamTrustFile {
  const file = join(fuigoHome, UPSTREAM_TRUST_FILE);
  let text: string;
  try {
    text = trustFs.readFileSync(file);
  } catch (error) {
    return { file, declines: [], unreadable: (error as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  if (!text.trim()) return { file, declines: [], unreadable: false };
  const parsed = parseUpstreamTrustedFolders(text);
  if (!parsed) return { file, declines: [], unreadable: true };
  return { file, declines: [...parsed].filter(([, trusted]) => !trusted).map(([key]) => key), unreadable: false };
}

/** Component-wise "`path` is `prefix` or below it" (Rust `Path::starts_with`). */
export function pathStartsWith(path: string, prefix: string): boolean {
  const rel = relative(prefix, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** Whether the engine's own store trusts `folder`, by upstream `is_trusted`
 * (fuigo-workspace/src/trust.rs), which the engine queries with the
 * folder's WORKSPACE KEY (`is_trusted(workspace_key(cwd))`): among recorded
 * folders that are an ancestor-or-self of that key AND share its own
 * workspace key (the same git root — a nested repo is not covered, and a
 * hand-edited record below the root covers nothing), the deepest decides;
 * on a depth tie every tied record must say trusted; over-broad keys (home,
 * a filesystem root, a relative path) are ignored. A linked worktree is
 * queried by its main checkout's root (FUIGOTRUST3), and a fuigo-managed
 * worktree by its recorded source repo's root when `options.fuigoHome`
 * names the registry (FUIGOTRUST4), so a standalone `fuigo --trust` on the
 * source repository covers its worktrees. */
export function upstreamTrustsFolder(records: ReadonlyMap<string, boolean>, folder: string, options: FolderTrustKeyOptions = {}): boolean {
  return upstreamFolderVerdict(records, folder, options) === true;
}

/** A stored or engine path with any trailing separator removed, as Rust Path
 * components ignore it: `/a/b/` names the same folder as `/a/b`. Lexical
 * only, no realpath and no case folding, the same as upstream's comparison. */
export function trustPath(raw: string): string {
  return raw.length > 1 ? raw.replace(/[\\/]+$/, "") || raw : raw;
}

/** The same lookup, telling a stored no (false) from no record at all (null). */
export function upstreamFolderVerdict(records: ReadonlyMap<string, boolean>, folder: string, options: FolderTrustKeyOptions = {}): boolean | null {
  if (!records.size) return null;
  const query = folderTrustKey(folder, options);
  const queryKey = folderTrustKey(query, options);
  let bestDepth: number | null = null;
  let trusted = false;
  for (const [raw, decision] of records) {
    // a hand-edited `/a/b/` names the same folder as `/a/b` (Rust Path
    // components ignore a trailing separator); the tie rule then applies
    const recorded = trustPath(raw);
    if (isUnrecordableTrustRoot(recorded) || !pathStartsWith(query, recorded)) continue;
    if (folderTrustKey(recorded, options) !== queryKey) continue;
    const depth = recorded.split(/[\\/]+/).filter(Boolean).length;
    if (bestDepth !== null && depth < bestDepth) continue;
    if (bestDepth !== null && depth === bestDepth) trusted &&= decision;
    else {
      bestDepth = depth;
      trusted = decision;
    }
  }
  return bestDepth === null ? null : trusted;
}

/** Rule 3b's fields on `turn.folderTrust` (r7 addendum 3). `eligible` is the
 * server's own "owner-started turn at No limits", never `fullAuto` alone. Not
 * eligible adds nothing, so rule 5 stands. `storedNoPick` says Fuigo's own
 * store holds a no for this turn's key: the engine will not ask, so the chip
 * is the only thing that can tell the owner. */
export function noCardPickFields(eligible: boolean, pickKeys: readonly string[], gate: { key: string; upstreamDeclined?: true }): { noCardPickKeys?: string[]; storedNoPick?: true } {
  if (!eligible || !pickKeys.length) return {};
  return { noCardPickKeys: [...pickKeys], ...(gate.upstreamDeclined && pickKeys.includes(gate.key) ? { storedNoPick: true as const } : {}) };
}

/** Display names for the kinds Fuigo's own request reports (`configKinds`),
 * used when Fuigo gates something Murage's scan did not name. */
export function folderTrustKindNames(kinds: readonly unknown[]): string[] {
  const names: Record<string, string> = {
    instructions: "AGENTS.md / CLAUDE.md",
    skills: "project skills",
    mcp: "MCP servers (.mcp.json)",
    lsp: ".fuigo/lsp.json",
    hooks: "project hooks",
    plugins: "project plugins",
    agents: "project agents",
    permission: "permission rules",
    envrc: ".envrc",
    claude: ".claude settings",
    roles: ".fuigo/roles",
    personas: ".fuigo/personas",
    workflows: ".fuigo/workflows",
  };
  const out: string[] = [];
  for (const kind of kinds) {
    if (typeof kind !== "string") continue;
    const name = names[kind] ?? kind.slice(0, 40);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** Who made the record: a folder picker, the trust card, or the one-time
 * upgrade seed (FUIGOTRUST2: a folder a bot, task or room was already
 * working in before 0.1.52 — chosen by the person in Murage back then, so
 * treated as picker-chosen; Forget in the picker asks again). */
export type FolderTrustSource = "picker" | "card" | "upgrade" | "auto";

export interface FolderTrustRecord {
  decision: FolderTrustDecision;
  decidedAt: number;
  source: FolderTrustSource;
  /** the folder the decision was made on; the record is keyed by its root */
  folder: string;
  /** Stamped by a generation 2 card answer only, whose key is the engine's own
   * `workspace`. An unstamped trust never answers the engine (R2). */
  consent?: 2;
}

/** A stored "no", as the turn carries it. */
export interface FolderTrustReject {
  key: string;
  folder: string;
}

/** What R3 reads for a turn: the stored records, nothing derived. */
export interface FolderTrustTurnRecords {
  /** every consent-2 trust key */
  trustKeys: string[];
  /** every stored reject, stamped or legacy */
  rejects: FolderTrustReject[];
}

/** R3 rule 2: the stored "no" that answers for this turn, or null. A reject
 * answers when its key or its `folder` is K, or is `realCwd` or an ancestor of
 * it that is not a strict ancestor of K. By path only: no key is computed. Home
 * and root never answer. */
export function folderTrustRejectFor(rejects: readonly FolderTrustReject[], key: string, realCwd: string): FolderTrustReject | null {
  const usable = (path: string) => !isUnrecordableTrustRoot(path);
  const k = trustPath(key);
  // a stored `/K/` names the folder `/K`, so it is usable once stripped too
  const exact = rejects.find((reject) => (trustPath(reject.key) === k && usable(trustPath(reject.key))) || (trustPath(reject.folder) === k && usable(trustPath(reject.folder))));
  if (exact) return exact;
  const onCwdPath = (path: string) => pathStartsWith(realCwd, path) && (path === key || !pathStartsWith(key, path)) && usable(path); // the seed plan only (folder-trust-seed.ts), inside answerFromTrustFs: a turn answers from its snapshot (1.0.24 S03)
  return rejects.find((reject) => onCwdPath(reject.key) || onCwdPath(reject.folder)) ?? null;
}

/** The stored "no" paths that `relation` places against K, one per folder: for
 * each reject in stored order its key when that qualifies, else its folder.
 * Compared lexically on `trustPath`, never K itself, never a home or root. */
function declinesWhere(rejects: readonly FolderTrustReject[], key: string, relation: (candidate: string, k: string) => boolean): string[] {
  const k = trustPath(key);
  const qualifies = (path: string) => {
    const candidate = trustPath(path);
    return candidate !== k && relation(candidate, k) && !isUnrecordableTrustRoot(candidate); // prefix first: an unrelated No is never resolved (1.0.24 S03)
  };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const reject of rejects) {
    const named = qualifies(reject.key) ? reject.key : qualifies(reject.folder) ? reject.folder : null;
    if (named === null || seen.has(trustPath(named))) continue;
    seen.add(trustPath(named));
    out.push(named);
  }
  return out;
}

/** The rejects a generation 2 card names because a Trust of K can cover them:
 * only those strictly inside K. A sibling or an unrelated folder is never
 * named, because trusting K does not reach it. */
export function folderTrustDeclinesFor(rejects: readonly FolderTrustReject[], key: string): string[] {
  return declinesWhere(rejects, key, (candidate, k) => pathStartsWith(candidate, k));
}

/** The rejects strictly above K, deepest first. Rule 2 does not answer them,
 * and a Trust of K, being deeper, wins for K while their no still holds
 * outside it, so the card says that in its own sentence. */
export function folderTrustAncestorDeclinesFor(rejects: readonly FolderTrustReject[], key: string): string[] {
  const depth = (path: string) => trustPath(path).split(/[\\/]+/).filter(Boolean).length;
  return declinesWhere(rejects, key, (candidate, k) => pathStartsWith(k, candidate)).sort((a, b) => depth(b) - depth(a));
}

export interface FolderTrustRecordRow {
  key: string;
  folder: string;
  decision: FolderTrustDecision;
  consent?: 2;
  source: FolderTrustSource;
  decidedAt: number;
  onPath: boolean;
}

/** Every stored record for the settings surface. `onPath` is a display hint:
 * the record's key or `folder` is `folder` or an ancestor of it. It filters
 * nothing and no reply reads it. Rejects first, then on-path, then newest. */
export function folderTrustRecordRows(records: ReadonlyArray<{ key: string } & FolderTrustRecord>, folder: string): FolderTrustRecordRow[] {
  const here = canonicalFolder(folder);
  return records
    .map(({ key, folder: decidedIn, decision, consent, source, decidedAt }) => ({
      key, folder: decidedIn, decision, ...(consent === 2 ? { consent } : {}), source, decidedAt,
      onPath: pathStartsWith(here, key) || pathStartsWith(here, decidedIn),
    }))
    .sort((a, b) => Number(b.decision === "reject") - Number(a.decision === "reject")
      || Number(b.onPath) - Number(a.onPath)
      || b.decidedAt - a.decidedAt);
}

interface PersistedFolderTrust {
  version: 1;
  folders: Record<string, FolderTrustRecord>;
  /** The release whose boot seeded pre-existing working folders (once). */
  seededFrom?: string;
  /** H261 D5: sha256 hex of every key whose Trust the owner forgot and has not trusted again on a card. Present (even empty) once
   * the 1.0.25 import ran (importForgottenOnce). A digest, so a forgotten folder's path does not stay in the store. */
  forgotten?: string[];
}
export const forgottenDigest = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");

const isRecord = (value: unknown): value is FolderTrustRecord =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && ((value as FolderTrustRecord).decision === "trust" || (value as FolderTrustRecord).decision === "reject")
  && typeof (value as FolderTrustRecord).decidedAt === "number"
  && typeof (value as FolderTrustRecord).folder === "string";

function trustedDigests(records: [string, FolderTrustRecord][]): Set<string> {
  return new Set(records.filter(([, record]) => record.decision === "trust").map(([key]) => forgottenDigest(key)));
}

/** The offline step-back check counts unmatched sent Trust even when the import ran. */
export function hasFolderForgetEvidence(file: string, sentDigests: readonly string[]): boolean {
  const raw = readPersistedJson(file) as Partial<PersistedFolderTrust> | null | undefined;
  if (Array.isArray(raw?.forgotten) && raw.forgotten.length > 0) return true;
  if (!sentDigests.length) return false;
  const folders = raw?.folders;
  if (!folders || typeof folders !== "object" || Array.isArray(folders)) return true;
  const records = Object.entries(folders);
  if (records.some(([, record]) => !isRecord(record))) return true;
  const trusted = trustedDigests(records);
  return sentDigests.some(digest => !trusted.has(digest));
}

/** The durable record, one JSON file in the data dir (`folder-trust.json`).
 * Damaged state is a recovery error like bots.json, never silently reset:
 * a reset would re-ask the human questions they already answered. */
export class FolderTrustStore {
  private folders = new Map<string, FolderTrustRecord>();
  private readonly file: string;
  private seededFrom: string | undefined;
  /** H261 D5 Part A: digests of keys whose Trust was forgotten. `forgottenKnown` = the field was in the file or the import wrote it. */
  private forgotten = new Set<string>();
  private forgottenKnown = false;
  private authorityReadable = true;
  get readable(): boolean { return this.authorityReadable; }
  private indexed: FolderTrustIndex | undefined;
  private rows: Array<{ key: string } & FolderTrustRecord> | undefined;
  private recordViews = new Map<string, FolderTrustRecordRow[]>();

  index(): FolderTrustIndex { return this.indexed ??= buildFolderTrustSnapshot(this.folders, this.authorityReadable, this.forgotten); }
  snapshot(): FolderTrustIndex { return this.index(); }

  private publish(next: Map<string, FolderTrustRecord>): void {
    this.recordViews.clear();
    this.folders = new Map([...next].map(([key, record]) => [key, Object.freeze({ ...record })]));
    this.indexed = buildFolderTrustSnapshot(next, this.authorityReadable, this.forgotten);
    this.rows = [...next].map(([key, record]) => ({ key, ...record })).sort((a, b) => b.decidedAt - a.decidedAt || a.key.localeCompare(b.key));
  }

  constructor(file: string) {
    this.file = file;
    const parsed = readPersistedJson(file);
    if (parsed === undefined) { this.publish(this.folders); return; }
    const raw = parsed as Partial<PersistedFolderTrust> | null;
    if (raw && typeof raw === "object" && typeof raw.seededFrom === "string") this.seededFrom = raw.seededFrom;
    if (raw && typeof raw === "object" && Array.isArray(raw.forgotten)) {
      this.forgottenKnown = true;
      for (const digest of raw.forgotten) if (typeof digest === "string") this.forgotten.add(digest);
    }
    const folders = raw && typeof raw === "object" && raw.folders && typeof raw.folders === "object" ? raw.folders : null;
    if (!folders || Array.isArray(folders)) { this.authorityReadable = false; trustCaptureAuthorityRead(file, "folders-invalid"); this.publish(this.folders); return; }
    for (const [key, record] of Object.entries(folders)) {
      if (isRecord(record)) this.folders.set(key, record);
      else this.authorityReadable = false;
    }
    if (!this.authorityReadable) trustCaptureAuthorityRead(file, "record-invalid");
    this.publish(this.folders);
  }

  /** S5 site 12: boot-only inventory matching. Never infer ownership from a path. */
  async rebaseFromStore(store: Pick<Store, "bots" | "groups">): Promise<void> {
    if (!dataRoots().previousRoots().length) return;
    // Keep turn/driver dependencies out of ordinary trust readers; only boot needs them.
    const { cwdConstructors } = await import("./turn-paths.ts");
    const { threadPartition } = await import("./execution-audience.ts");
    const constructors: Constructors[] = [];
    const add = (bot: BotRecord, threadId: string, groupId?: string) => {
      let partition: Partition | undefined;
      try { partition = threadPartition(bot, threadId); } catch { /* no partition evidence */ }
      const sharedTeamId = bot.tasks?.find(task => task.threadId === threadId)?.sharedWork?.teamId;
      constructors.push(cwdConstructors(bot, threadId, { partition, sharedTeamId, groupId }));
    };
    for (const bot of store.bots) {
      add(bot, bot.threadId);
      for (const task of bot.tasks ?? []) add(bot, task.threadId);
      for (const group of store.groups) {
        if (!group.memberIds.includes(bot.id)) continue;
        add(bot, group.threadId, group.id);
        for (const task of group.tasks ?? []) add(bot, task.threadId, group.id);
      }
    }
    const values = new Map<string, Array<string | undefined>>();
    const all: Constructors = root => {
      if (!values.has(root)) values.set(root, constructors.flatMap(make => make(root)));
      return values.get(root)!;
    };
    const next = new Map(this.folders);
    let count = 0;
    let collisions = 0;
    for (const [key, record] of this.folders) {
      if (record.folder !== key) continue;
      const result = rebaseStoredPath(key, all);
      if (!("path" in result)) continue; // unmatched/refused trust keys remain untouched
      if (next.has(result.path)) collisions++;
      else { next.set(result.path, { ...record, folder: result.path }); count++; }
      next.delete(key);
    }
    if (!count && !collisions) return;
    const parent = ownedPath(dirname(this.file), { create: false });
    const data: PersistedFolderTrust = { version: 1, folders: Object.fromEntries(next), ...(this.seededFrom ? { seededFrom: this.seededFrom } : {}), ...this.forgottenField() };
    writeFileAtomic(join(parent.canonical, basename(this.file)), JSON.stringify(data, null, 2), { mode: 0o600 });
    this.publish(next);
    console.warn(`data-dir-rebase kind=folder-trust count=${count} collisions=${collisions}`);
  }

  /** 0.1.52 FUIGOTRUST2 upgrade seed: folders bots, tasks and rooms were
   * already working in when this record first appeared were chosen by the
   * person in Murage before it existed, so they are recorded as trusted
   * ONCE — on the first boot that finds no `seededFrom` marker — and never
   * again: a later Forget (or a card's Don't trust) is not overridden by the
   * next boot, and a folder that already has a record keeps it. Returns how
   * many folders were recorded; -1 when the seed had already run. The
   * marker is written even when nothing was recorded. */
  seedOnce(folders: Iterable<string>, release: string): number {
    if (this.seededFrom) return -1;
    let count = 0;
    const next = new Map(this.folders);
    const now = Date.now();
    for (const folder of folders) {
      const key = folderTrustKey(folder);
      // A3b (builder note): no upgrade Trust for a key whose Trust the owner forgot
      if (isUnrecordableTrustRoot(key) || this.folders.has(key) || this.forgotten.has(forgottenDigest(key))) continue;
      next.set(key, { decision: "trust", decidedAt: now, source: "upgrade", folder: canonicalFolder(folder) });
      count++;
    }
    this.seededFrom = release;
    try { this.commit(next); } catch (error) { this.seededFrom = undefined; throw error; }
    return count;
  }

  /** The release the upgrade seed ran for, if it has. */
  get seeded(): string | undefined {
    return this.seededFrom;
  }

  /** The keys a lookup consults, most specific first: the engine's key for
   * the turn (with its registry, FUIGOTRUST4) and the folder's own git key.
   * A picker records the folder by its own key (it knows no turn); a card on
   * a native turn records the engine's. Both must answer the next turn, so a
   * managed worktree is not asked again about a source repo the person
   * already decided on — in either place. */
  private keysFor(folder: string, options: FolderTrustKeyOptions): string[] {
    const own = folderTrustKey(folder);
    const engine = options.fuigoHome ? folderTrustKey(folder, options) : own;
    return engine === own ? [own] : [engine, own];
  }

  /** The recorded decision for the folder's trust key, if any. */
  decision(folder: string, options: FolderTrustKeyOptions = {}): FolderTrustDecision | undefined {
    return this.record(folder, options)?.decision;
  }

  record(folder: string, options: FolderTrustKeyOptions = {}): FolderTrustRecord | undefined {
    for (const key of this.keysFor(folder, options)) {
      const record = this.folders.get(key);
      if (record) return record;
    }
    return undefined;
  }

  /** Remember a decision for the folder's whole workspace (its trust key —
   * the engine's, when the turn's Fuigo home is known). Unrecordable roots
   * (home, a filesystem root) are never written: Fuigo never gates them, so
   * a record would only mislead. Returns the key. */
  remember(folder: string, decision: FolderTrustDecision, source: FolderTrustSource, options: FolderTrustKeyOptions & { key?: string; consent?: 2; decidedAt?: number } = {}): string | null {
    // a card answers for the key it asked about (the engine's key for that
    // turn, carried by the question), which may no longer be derivable once
    // the turn's home is gone
    const key = options.key ?? folderTrustKey(folder, options);
    if (isUnrecordableTrustRoot(key)) return null;
    // Choosing a folder again is not an answer: it never rewrites a stored no or
    // a consent-2 trust. A plain picker record may refresh. FOLDER-PICK-KEEPS-CONSENT.
    const held = source === "picker" ? this.folders.get(key) : undefined;
    if (held && (held.decision === "reject" || held.consent === 2)) return key;
    // H261 D5 A3b: while the owner's Forget of a Trust stands, only an explicit card Trust may save a Trust for the key (A3 clears the mark)
    const digest = forgottenDigest(key);
    if (decision === "trust" && source !== "card" && this.forgotten.has(digest)) return key;
    const next = new Map(this.folders);
    next.set(key, { decision, decidedAt: options.decidedAt ?? Date.now(), source, folder: canonicalFolder(folder), ...(options.consent === 2 ? { consent: 2 as const } : {}) });
    this.commit(next, decision === "trust" && source === "card" && this.forgotten.has(digest) ? { clear: digest } : undefined);
    return key;
  }

  /** Forget every record a lookup for the folder would find. */
  forget(folder: string, options: FolderTrustKeyOptions = {}): boolean {
    const next = new Map(this.folders);
    let removed = false;
    const marks: string[] = [];
    for (const key of this.keysFor(folder, options)) {
      if (this.folders.get(key)?.decision === "trust") marks.push(forgottenDigest(key));
      removed = next.delete(key) || removed;
    }
    // H261 D5 A2: forgetting a Trust marks its key, in the same atomic write as the removal (A1)
    if (removed) this.commit(next, { add: marks });
    return removed;
  }

  /** Forget one stored record by its exact key, whatever folder is asking.
   * Never writes a trust and never touches another key. */
  forgetKey(key: string): boolean {
    const record = this.folders.get(key);
    if (!record) return false;
    const next = new Map(this.folders);
    next.delete(key);
    this.commit(next, { add: record.decision === "trust" ? [forgottenDigest(key)] : [] });
    return true;
  }

  /** H261 D5 A5/A6: the owner forgot a Trust for a key this folder's lookup uses (or the scan's own key), and has not trusted it
   * again on a card. An unreadable store cannot know its marks, so every folder counts as forgotten (fail closed). */
  forgottenFor(folder: string, options: FolderTrustKeyOptions & { key?: string } = {}): boolean {
    return this.forgottenAmong(this.forgottenKeys(folder, options));
  }

  /** The keys `forgottenFor` reads (file calls: resolve once, inside the turn's snapshot). */
  forgottenKeys(folder: string, options: FolderTrustKeyOptions & { key?: string } = {}): string[] {
    return [...this.keysFor(folder, options), ...(options.key ? [options.key] : [])];
  }

  /** `forgottenFor` over keys already resolved: no file call, safe on the serving thread at every spawn (B4b). */
  forgottenAmong(keys: readonly string[]): boolean {
    if (!this.authorityReadable) return true;
    if (!this.forgotten.size) return false;
    return keys.some(key => this.forgotten.has(forgottenDigest(key)));
  }

  /** H261 D5 A7: the first boot that finds no `forgotten` field marks every key Murage once sent a lasting Trust for into the owner's
   * own home (1.0.25 `saved-choice-sent` / `own-local-home` activity digests) that holds no Trust record now: a Trust record leaves the
   * store only through Forget. Writing the field (an empty list too) is the done stamp; a failed write leaves it absent for next boot. */
  importForgottenOnce(sentDigests: Iterable<string> | (() => Iterable<string>)): number {
    if (this.forgottenKnown || !this.authorityReadable) return -1;
    // rev5: the reads run only while the field is absent (no work on later boots or turns); a read that throws stamps nothing
    if (typeof sentDigests === "function") sentDigests = sentDigests();
    const trusted = trustedDigests([...this.folders]);
    const add = [...new Set(sentDigests)].filter(digest => /^[0-9a-f]{64}$/.test(digest) && !trusted.has(digest) && !this.forgotten.has(digest));
    this.forgottenKnown = true;
    try { this.commit(this.folders, { add }); } catch (error) { this.forgottenKnown = false; throw error; }
    return add.length;
  }

  /** The stored records R3 and the seeds read, sorted so the pool digest
   * follows the set of records and not the order they were decided in. */
  turnRecords(): FolderTrustTurnRecords {
    const trustKeys: string[] = [];
    const rejects: FolderTrustReject[] = [];
    for (const [key, record] of this.folders) {
      if (record.decision === "reject") rejects.push({ key, folder: record.folder });
      else if (record.consent === 2) trustKeys.push(key);
    }
    const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return { trustKeys: trustKeys.sort(order), rejects: rejects.sort((a, b) => order(a.key, b.key)) };
  }

  /** Rule 3b: folders the owner picked and has not otherwise answered. */
  plainPickKeys(): string[] {
    return [...this.folders].filter(([, record]) => record.decision === "trust" && record.source === "picker" && record.consent !== 2).map(([key]) => key).sort();
  }

  /** Every record, for the settings surface: key → record. */
  list(): Array<{ key: string } & FolderTrustRecord> {
    return (this.rows ?? []).map(row => ({ ...row }));
  }

  /** Explicit Settings browse only. Cursors bind the immutable decision
   * revision and selected subject; no partial page is the complete store. */
  page(folder: string, search = '', cursor?: string): { records: FolderTrustRecordRow[]; next: string | null; total: number; revision: string } {
    const revision = this.snapshot().revision;
    let offset = 0;
    if (cursor) {
      let value: unknown;
      try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { throw new Error('Invalid saved-answer cursor'); }
      if (!Array.isArray(value) || value.length !== 4 || value[0] !== revision || value[2] !== folder || value[3] !== search
        || !Number.isSafeInteger(value[1]) || value[1] < 0) throw new Error('Saved answers changed; refresh the list');
      offset = value[1];
    }
    const query = search.toLocaleLowerCase();
    const viewKey = JSON.stringify([folder, query]);
    let rows = this.recordViews.get(viewKey);
    if (!rows) {
      rows = folderTrustRecordRows(this.rows ?? [], folder).filter(row => !query || row.key.toLocaleLowerCase().includes(query) || row.folder.toLocaleLowerCase().includes(query)).sort((a, b) => Number(b.onPath) - Number(a.onPath));
      if (this.recordViews.size >= 8) this.recordViews.delete(this.recordViews.keys().next().value!);
      this.recordViews.set(viewKey, rows);
    }
    const records = rows.slice(offset, offset + 50);
    return { records, revision, total: rows.length, next: offset + records.length < rows.length
      ? Buffer.from(JSON.stringify([revision, offset + records.length, folder, search])).toString('base64url') : null };
  }

  /** Records and forgotten marks land in one atomic write, or neither changes (H261 D5 A1). */
  private commit(next: Map<string, FolderTrustRecord>, marks?: { add?: readonly string[]; clear?: string }): void {
    const forgotten = new Set(this.forgotten);
    for (const digest of marks?.add ?? []) forgotten.add(digest);
    if (marks?.clear) forgotten.delete(marks.clear);
    this.persist(next, forgotten);
    // a field once written stays: clearing the last mark leaves `forgotten: []`, so the A7 import never runs again over it
    if (forgotten.size) this.forgottenKnown = true;
    this.forgotten = forgotten;
    this.publish(next);
  }

  /** The `forgotten` field is written once it is known (in the file, or the import ran) or a mark exists. */
  private forgottenField(forgotten = this.forgotten): Pick<PersistedFolderTrust, "forgotten"> {
    return this.forgottenKnown || forgotten.size ? { forgotten: [...forgotten].sort() } : {};
  }

  private persist(folders = this.folders, forgotten = this.forgotten): void {
    if (!this.authorityReadable) throw new Error("Saved folder answers need recovery; the original file was preserved");
    const data: PersistedFolderTrust = { version: 1, folders: Object.fromEntries(folders), ...(this.seededFrom ? { seededFrom: this.seededFrom } : {}), ...this.forgottenField(forgotten) };
    writeFileAtomic(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }
}
