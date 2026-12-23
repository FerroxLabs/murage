// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P09 Duplicate as template (design r4 6.7 g): a new project with the same Instructions, members and Advanced
// values; no threads, no memory, no usage and none of the source's folders. It is made by the create path
// (createProjectRows, then materializeProjectCreation writes groups.json once), so it exists whole or not at all.
import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChannelProjectSource } from "../shared/project.ts";
import { exportName } from "./project-export-folder.ts";
import { onRollback, scopedTx } from "./tx-scope.ts";
import type { DatabaseSync } from "node:sqlite";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import { createProjectRows, eligibleProjectMember, type ProjectMember } from "./project-new.ts";
import { currentReadableProjectBrief, projectSettingsFor } from "./project-records.ts";

/** "<name> (2)", or the next free number, among the names already in use. */
export function projectCopyName(name: string, taken: ReadonlySet<string>): string {
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = `${name.slice(0, 120 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export class ProjectCopyFolderError extends Error {}

function newCopyFolder(name: string): string {
  const parent = join(homedir(), "Murage Projects");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!lstatSync(parent).isDirectory()) throw new Error("Cannot create the project folder.");
  const stem = exportName(name);
  for (let n = 1; ; n++) {
    const folder = join(parent, n === 1 ? stem : `${stem} (${n})`);
    try { mkdirSync(folder, { mode: 0o700 }); return folder; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
}

export function duplicateProjectRows(db: DatabaseSync, input: { sourceId: string; clientId: string; name: string; memberIds: readonly string[]; members: ProjectMember[];
  sources?: readonly ChannelProjectSource[]; workRootsCommitted: (id: string, paths: readonly string[]) => void; now: number }): { groupId: string } {
  const source = projectSettingsFor(db, input.sourceId);
  if (!source) throw new Error("not a project");
  // A retry with the same clientId finds the copy made and changes nothing, so a later edit of the copy is never overwritten.
  if (projectSettingsFor(db, input.clientId)) return createProjectRows(db, { clientId: input.clientId, purpose: input.name, members: [...input.memberIds], mode: "bots" }, input.members, input.now);
  // Members who are no longer available are not copied: the copy never gains a member the create form would refuse.
  const members = input.memberIds.filter(id => input.members.some(member => member.id === id && eligibleProjectMember(member)));
  if (!members.length) throw new Error("Choose available members.");
  const lead = source.leadBotId && members.includes(source.leadBotId) ? source.leadBotId : null;
  // Instructions as the owner reads them: text withheld or forgotten there is not copied. A summary the owner cleared to spaces
  // falls back to the name, as the create form refuses a blank purpose.
  const brief = currentReadableProjectBrief(db, input.sourceId);
  const sources = input.sources?.filter(entry => entry.kind === "link" || entry.kind === "app");
  return scopedTx(() => {
    let folder: string;
    try {
      folder = newCopyFolder(input.name);
      const made = lstatSync(folder, { bigint: true });
      onRollback(() => {
        const current = lstatSync(folder, { bigint: true });
        if (current.dev === made.dev && current.ino === made.ino) rmdirSync(folder);
      });
    } catch { throw new ProjectCopyFolderError("The project folder could not be created."); }
    beginWrite(db, "project_duplicate");
    try {
      createProjectRows(db, {
        clientId: input.clientId, folder, name: input.name, purpose: brief?.summary.trim() || input.name, members, leadBotId: lead,
        mode: source.mode === "ongoing" ? "ongoing" : lead ? "goal" : "bots",
        // withheld or no Instructions copy as empty ones: without a brief the create would make the name the owner's rules (MAIN :28684)
        brief: brief ? { summary: brief.summary, doneMeans: brief.doneMeans, rules: brief.rules } : { summary: input.name.slice(0, 200), doneMeans: "", rules: "" },
      }, input.members, input.now, input.workRootsCommitted, sources);
      db.prepare("UPDATE project_settings SET parts=?,parallel_cards=?,work_profile=? WHERE group_id=?")
        .run(JSON.stringify(source.parts), source.parallelCards, source.workProfile, input.clientId);
      endWrite(db, "project_duplicate");
      return { groupId: input.clientId };
    } catch (error) {
      undoWrite(db, "project_duplicate");
      throw error;
    }
  });
}
