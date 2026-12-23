// Folder trust for Murage-managed thread desks (0.1.54 option C).
//
// A task or room turn with pinned skills links each skill into its private
// desk, `<dataDir>/workspaces/<botId>/threads/<threadId>`, under
// `.claude/skills` and `.agents/skills` (procedure-bundles.ts). Fuigo gates
// those directories like any project skill root, so every new task raised
// the "Trust this folder?" card for a folder Murage created itself.
//
// This module decides when such a desk may run trusted without asking. It is
// deliberately narrow, because Fuigo 1.0.20 has no per-session trust: the
// `--trust` a trusted turn passes persists a grant for the turn's workspace
// key (fuigo-workspace/src/folder_trust.rs `grant_folder_trust`). So every
// condition below is about that grant, and all of them must hold:
//
//   - the folder resolves (realpath) to exactly this turn's thread desk, and
//     no path component from the data dir down to the desk is a symlink. A
//     `..` spelling, a symlinked desk or a symlinked `threads` dir fails;
//   - the engine's workspace key for the folder is the desk itself. No git
//     root above it (that key would cover a parent) and no registry collapse.
//     Outside a repository, upstream `is_trusted` matches a record only for a
//     query whose own key equals it, so the grant covers this one folder;
//   - every trust-sensitive source the scan names is a skill root Murage links
//     into (`.claude/skills`, `.agents/skills`). Anything else, such as an
//     AGENTS.md, .mcp.json, hooks or `.fuigo/skills`, keeps the card;
//   - every entry in every project skill or command root (including
//     `.grok/skills`) is a symlink whose target resolves to
//     `<desk>/.murage-procedures/<bundleId>/skills/<same name>` of a published
//     bundle (`.complete` present) this turn pinned. A foreign directory, a
//     file, or a link that leaves the bundle keeps the card.
//
// User-chosen folders never match: they are not the thread desk.
//
// 1.0.8 thread-trust (docs/designs/THREAD-TRUST-108.md): the desk is the one
// Murage itself computes for this bot and thread (`taskWorkspacePath`), which
// for a bot whose work is partitioned lives under a partition root —
// `workspaces/<botId>.teams/<teamId>/threads/<threadId>`, `.projects/<groupId>`,
// `.rooms/<key>` or `<botId>.general` — not only `workspaces/<botId>/threads`.
// Hand-offs to a team member or a project desk run there, and each one raised
// the card. The shape is still checked here, not taken on trust from the
// caller: inside `<dataDir>/workspaces`, owned by this bot by name, ending in
// `threads/<threadId>`, every component a real directory (no symlink, no `..`).
import { trustFs } from "./trust-fs.ts";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { canonicalFolder, gitRootOf, type FolderTrustScan } from "./folder-trust.ts";

/** The skill roots `preparePinnedProcedures` links into that Murage's scan
 * reports. */
const MURAGE_LINKED_SOURCES = new Set([".claude/skills", ".agents/skills"]);
/** Every project skill or command root upstream loads, plus Murage's own
 * `.grok/skills`. Each one that exists must hold only Murage links. */
const SKILL_ROOTS = [".fuigo", ".agents", ".claude", ".cursor", ".grok"].flatMap((d) => [`${d}/skills`, `${d}/commands`]);

const SAFE_ID = /^[\w-]+$/;

export interface ManagedWorkspaceTrustInput {
  /** Murage's data dir (`DATA_DIR`). */
  dataDir: string;
  botId: string;
  threadId: string;
  /** Bundle ids pinned for this turn. A link into any other bundle fails. */
  bundleIds: readonly string[];
  /** The desk Murage made for this bot and thread (`taskWorkspacePath`,
   * partition-aware). Omitted = the home desk
   * `<dataDir>/workspaces/<botId>/threads/<threadId>`. Either way it must
   * have a Murage desk's shape (`deskComponents`), or nothing matches. */
  desk?: string;
}

/** Partition suffixes `partitionRoots` (execution-audience.ts) appends to a
 * bot id: `.general` is a root of its own, the others hold one keyed folder. */
const KEYED_SUFFIXES = new Set(["teams", "projects", "rooms"]);

/** The components of `desk` below `dataDir` when it has the shape of a desk
 * Murage makes for `botId`/`threadId`, else null:
 * `workspaces/<botId>[.general]/threads/<threadId>` or
 * `workspaces/<botId>.<teams|projects|rooms>/<key>/threads/<threadId>`. */
export function deskComponents(dataDir: string, desk: string, botId: string, threadId: string): string[] | null {
  if (!SAFE_ID.test(botId) || !SAFE_ID.test(threadId) || !isAbsolute(desk) || desk.split(/[\\/]+/).includes("..")) return null;
  const rel = relative(resolve(dataDir), resolve(desk));
  if (!rel || isAbsolute(rel)) return null;
  const parts = rel.split(/[\\/]+/);
  if (parts[0] !== "workspaces" || !["threads", "project-threads"].includes(parts.at(-2) ?? "") || parts.at(-1) !== threadId) return null;
  const owner = parts[1] ?? "";
  if (parts.length === 4) return owner === botId || owner === `${botId}.general` ? parts : null;
  if (parts.length !== 5 || !SAFE_ID.test(parts[2] ?? "")) return null;
  const dot = owner.indexOf(".");
  return dot > 0 && owner.slice(0, dot) === botId && KEYED_SUFFIXES.has(owner.slice(dot + 1)) ? parts : null;
}

function realDirectory(path: string): boolean {
  try {
    const stat = trustFs.lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function realFile(path: string): boolean {
  try {
    const stat = trustFs.lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** The canonical thread desk when `folder` is this turn's desk reached
 * without any symlink below the data dir; null otherwise. */
export function managedThreadDesk(folder: string, input: Pick<ManagedWorkspaceTrustInput, "dataDir" | "botId" | "threadId" | "desk">): string | null {
  if (!SAFE_ID.test(input.botId) || !SAFE_ID.test(input.threadId)) return null;
  if (!isAbsolute(folder) || folder.split(/[\\/]+/).includes("..")) return null;
  const parts = deskComponents(input.dataDir, input.desk ?? join(input.dataDir, "workspaces", input.botId, "threads", input.threadId), input.botId, input.threadId);
  if (!parts) return null;
  let data: string;
  try {
    data = trustFs.realpathNative(input.dataDir);
  } catch {
    return null;
  }
  let at = data;
  for (const part of parts) {
    at = join(at, part);
    if (!realDirectory(at)) return null;
  }
  let real: string;
  try {
    real = trustFs.realpathNative(folder);
  } catch {
    return null;
  }
  return real === at ? at : null;
}

/** Whether `entry` in a skill root is a link to a pinned, published bundle
 * skill of the same name inside `desk`. */
function isMurageSkillLink(desk: string, root: string, name: string, bundleIds: ReadonlySet<string>): boolean {
  const link = join(root, name);
  try {
    if (!trustFs.lstatSync(link).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  let target: string;
  try {
    target = trustFs.realpathNative(link);
  } catch {
    return false; // dangling
  }
  const procedures = join(desk, ".murage-procedures");
  if (!target.startsWith(procedures + sep)) return false;
  const parts = target.slice(procedures.length + 1).split(sep);
  if (parts.length !== 3 || parts[1] !== "skills" || parts[2] !== name) return false;
  const bundleId = parts[0]!;
  if (!SAFE_ID.test(bundleId) || !bundleIds.has(bundleId)) return false;
  const bundle = join(procedures, bundleId);
  // realpath already proved no symlink on the way, but the bundle must be a
  // published one and the skill a real directory
  return realDirectory(procedures) && realDirectory(bundle) && realDirectory(join(bundle, "skills")) && realDirectory(target) && realFile(join(bundle, ".complete"));
}

/** Whether this Fuigo turn may run trusted without a card: `folder` is the
 * turn's own managed thread desk and holds nothing trust-sensitive except
 * Murage's links to the skills it pinned. `scan` is
 * `scanFolderTrustSources(folder, { fuigoHome })` for the same turn. */
export function managedWorkspaceAutoTrust(folder: string, scan: FolderTrustScan, input: ManagedWorkspaceTrustInput): boolean {
  const desk = managedThreadDesk(folder, input);
  if (!desk) return false;
  // grant scope: the engine keys the grant on exactly the desk
  if (scan.key !== desk || canonicalFolder(scan.folder) !== desk) return false;
  // a repository above the desk widens the loaders' walk past it, even when
  // its root is unrecordable (a dotfiles home) and the key falls back
  const gitRoot = gitRootOf(desk);
  if (gitRoot !== null && gitRoot !== desk) return false;
  if (!scan.sources.length || !scan.sources.every((source) => MURAGE_LINKED_SOURCES.has(source))) return false;
  const bundleIds = new Set(input.bundleIds.filter((id) => SAFE_ID.test(id)));
  if (!bundleIds.size) return false;
  let linked = 0;
  for (const rel of SKILL_ROOTS) {
    const [parent, leaf] = rel.split("/") as [string, string];
    const parentDir = join(desk, parent);
    const root = join(parentDir, leaf);
    let exists = false;
    try {
      trustFs.lstatSync(root);
      exists = true;
    } catch {
      try {
        // a symlinked `.claude` whose `skills` is missing is still not ours
        if (trustFs.lstatSync(parentDir).isSymbolicLink()) return false;
      } catch {
        /* no parent: nothing to check */
      }
    }
    if (!exists) continue;
    if (!realDirectory(parentDir) || !realDirectory(root)) return false;
    let names: string[];
    try {
      names = trustFs.readdirSync(root);
    } catch {
      return false;
    }
    for (const name of names) {
      if (!isMurageSkillLink(desk, root, name, bundleIds)) return false;
      linked++;
    }
  }
  return linked > 0;
}

/** Whether `folder` is this turn's own Murage-made thread desk with nothing of
 * its own for Fuigo to load (FUIGO-DESK-AUTOTRUST-1014, GrokBuild ruling).
 * Bare: the desk proof holds, the engine's key is the desk, no repository
 * above it, the scan names no source and no skill or command root exists
 * (`.grok` included, which the scan does not name). Linked: today's
 * `managedWorkspaceAutoTrust`. Run on the live tree at dispatch and again
 * when Fuigo asks; it never says who chose the folder, the caller does. */
export function managedDeskQualifies(folder: string, scan: FolderTrustScan, input: ManagedWorkspaceTrustInput): "bare" | "linked" | null {
  const desk = managedThreadDesk(folder, input);
  if (!desk) return null;
  if (scan.key !== desk || canonicalFolder(scan.folder) !== desk) return null;
  const gitRoot = gitRootOf(desk);
  if (gitRoot !== null && gitRoot !== desk) return null;
  if (!scan.sources.length) {
    for (const rel of SKILL_ROOTS) {
      const [parent] = rel.split("/") as [string, string];
      try {
        trustFs.lstatSync(join(desk, rel));
        return null;
      } catch {
        // a symlinked parent such as `.claude` is not Murage's, skills or not
        try {
          if (trustFs.lstatSync(join(desk, parent)).isSymbolicLink()) return null;
        } catch {
          /* no parent */
        }
      }
    }
    return "bare";
  }
  return managedWorkspaceAutoTrust(folder, scan, input) ? "linked" : null;
}
