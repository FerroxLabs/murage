// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { directory } from "./project-folder-leases.ts";
import { isOwnWorkspaceFileTool, within } from "./own-workspace-approval.ts";
import { CLAUDE_DRIVER_KIND } from "./contracts.ts";
import { commandArgument, resolveCall, type GrantCall } from "../shared/app-action-grant.ts";
import { requiredDriverFields } from "./drivers/contracts.ts";
export interface ProjectWorkRoot { path: string; dev: string; ino: string; label?: string }
/** A removed work folder whose slot an old card still holds (design r4 6.4): a path in Murage's data folder that does
 * not exist, so every use that checks the disk (writer-roots.ts, projectFileApproval) refuses it and no slot shifts. */
export const removedWorkRootPath = (dataDir: string, slot: number, now: number): string => join(dataDir, "removed-work-folders", `${slot}-${now}`);
export const isRemovedWorkRoot = (path: string, dataDir: string): boolean => path.startsWith(join(dataDir, "removed-work-folders") + sep);
export type EffectiveProjectProfile = "ask" | "auto-in-roots" | "engine";
const scopedAcpDrivers = new Set(["copilotAgent", "cursorAgent", "clineAgent", "droidAgent", "kiroAgent"]);
export function canonicalProjectRoots(roots: Array<{ path: string; label?: string }>, options: { dataDir: string }): ProjectWorkRoot[] {
  if (roots.length > 8) throw new Error("Choose up to eight work folders.");
  return roots.map(root => {
    if (!isAbsolute(root.path) || (root.label?.length ?? 0) > 60) throw new Error("Choose a folder with a label of up to 60 characters.");
    const current = directory(root.path); const path = current.canonicalPath;
    let home = homedir(); try { home = directory(home).canonicalPath; } catch { /* exact lexical home still refused */ }
    let data = options.dataDir; try { data = directory(data).canonicalPath; } catch { /* a missing data dir still has a lexical path */ }
    const parent = statSync(dirname(path), { bigint: true });
    const mounted=process.platform === "linux" && readFileSync("/proc/self/mountinfo","utf8").split("\n").some(line=>line.split(" ")[4]?.replace(/\\([0-7]{3})/g,(_all,octal:string)=>String.fromCharCode(parseInt(octal,8)))===path);
    if (mounted || path === parse(path).root || path === home || path === data || within(data,path,false) || within(path,data,false)
      || /^\/Volumes\/[^/]+$/.test(path) || parent.dev.toString() !== current.dev || parent.ino.toString() === current.ino) throw new Error("Choose a work folder inside your home or drive, outside Murage's data folder.");
    return { path, dev: current.dev, ino: current.ino, ...(root.label ? { label: root.label } : {}) };
  });
}
export function effectiveProjectProfile(profile: string, enabled: boolean, engine: string, raw: unknown, enforcement: { routeAsks?: true; stopLine?: true } = {}): EffectiveProjectProfile {
  const askingProfile = enabled && profile === "auto-in-roots" ? "auto-in-roots" : "ask";
  const config = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const skipAll = config.fullAuto === true && !enforcement.routeAsks && !enforcement.stopLine;
  // "Ask before every change" (index.ts projectAsksEveryChange: an enabled project at 'ask') puts askEveryChange on every turn, and Claude then runs
  // in default mode (drivers/claude.ts askEveryChange), so the owner is told the bot asks, not that it keeps its own mode (ASTRA :20650).
  const askEveryChange = enabled && profile === "ask";
  // The Claude driver's kind is CLAUDE_DRIVER_KIND = "claudeAgent" (contracts.ts); "claude" never matched, so every Claude member read "engine" and no
  // project folder exemption reached it. Claude runs every mode as default or acceptEdits (drivers/claude.ts: bypassPermissions and auto become
  // acceptEdits), so it still asks about a file outside its folder and auto-in-roots answers that ask; 'ask' under acceptEdits is kept by the
  // askEveryChange turn (D2, design r4 5.4); only a project with the switch disabled leaves Claude's own mode in charge ("engine").
  if (engine === CLAUDE_DRIVER_KIND) return config.permissionMode === "default" || askingProfile === "auto-in-roots" || askEveryChange ? askingProfile : "engine";
  if (engine === "piAgent") return skipAll ? "engine" : askingProfile;
  // Only engines whose structured file asks are supported, in a asking mode.
  if ((scopedAcpDrivers.has(engine) || ["fuigoAgent", "geminiAgent", "kimiAgent", "qwenAgent", "hermesAgent", "grokAgent", "opencodeGo"].includes(engine))
    && !skipAll && !["auto","bypassPermissions","acceptEdits","yolo"].includes(String(config.mode ?? config.permissionMode ?? ""))) return askingProfile;
  return "engine";
}
/** The project folder (group.cwd, "Saves here") is one of the project's folders (D2 rule 1, design r4 5.1 and 5.6) while it passes the same refusals
 * as a work folder, is named by its own canonical path and is still the folder (device and inode) it was when set; a folder that fails either gets no root, so its files ask as before. */
export function projectFolderRoot(cwd: string | undefined, dataDir: string, folderId: string | undefined): ProjectWorkRoot | undefined {
  if (!cwd || !folderId) return undefined;
  // the folder at that path is still the one the owner set (store.ts patchGroup pins folderId), not a replacement made at the same path
  try { const root = canonicalProjectRoots([{ path: cwd }], { dataDir })[0]!; return root.path === cwd && `${root.dev}:${root.ino}` === folderId ? root : undefined; } catch { return undefined; }
}
export function currentWorkRoot(root: ProjectWorkRoot): boolean {
  try { const current = directory(root.path); return current.canonicalPath === root.path && current.dev === root.dev && current.ino === root.ino; } catch { return false; }
}
export function projectFileApproval(input: { tool: unknown; paths?: readonly string[]; roots: readonly ProjectWorkRoot[]; deskRoots?: readonly string[]; ownerAudience: boolean; effectiveProfile: EffectiveProjectProfile; driverKind?: string; call?: GrantCall }): boolean {
  const { paths, call } = input;
  if (!input.ownerAudience || input.effectiveProfile !== "auto-in-roots" || !isOwnWorkspaceFileTool(input.tool) || !paths?.length) return false;
  if (input.driverKind && scopedAcpDrivers.has(input.driverKind)) {
    const resolved = resolveCall(call);
    if (call?.engine !== "acp" || resolved.kind !== "engine" || !resolved.byKind || commandArgument(resolved.input) !== undefined) return false;
    const contract = requiredDriverFields("acp", resolved, call);
    // The approval and partition fences must have seen every target the engine supplied.
    if (!contract.ok || !contract.paths?.every(path => paths.includes(path))) return false;
  }
  const roots = input.roots.filter(currentWorkRoot).map(root => root.path);
  const desks=(input.deskRoots??[]).filter(root=>{try{return directory(root).canonicalPath===resolve(root);}catch{return false;}});
  return paths.every(path => roots.some(root => within(root,path,false)) || desks.some(root => within(root,path,true)));
}
