// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// A close as 1.0.25 left it at step 1: the lead's summary wake queued and the close receipt at step 1.
// 1.0.26 Archive records step 2 with no turn (project-close.ts startProjectClose), so the tests of the
// step-1 resume, the close turns' authority and the close lessons start from this instead. It runs the
// real startProjectClose (same checks, stops, cancels and pause), then rewrites only its receipt into
// what 1.0.25's startProjectClose wrote in the same place (v1.0.25 server/project-close.ts:87-90).
import type { DatabaseSync } from 'node:sqlite';
import { startProjectClose, type ProjectCloseDeps } from '../project-close.ts';
import { noteProjectCloseRecords, projectSettingsFor } from '../project-records.ts';
import { insertRoomRequest } from '../room-requests.ts';

export function startProjectClose1025(db: DatabaseSync, deps: ProjectCloseDeps): {summaryRequestId: string | null} {
  const lastRow = () => db.prepare("SELECT rowid AS r, detail FROM project_activity WHERE group_id=? AND kind='close' ORDER BY rowid DESC LIMIT 1").get(deps.groupId) as {r:number;detail:string} | undefined;
  const before = lastRow()?.r ?? 0;
  const started = startProjectClose(db, deps);
  const row = lastRow();
  // An unfinished close already there: startProjectClose answered it and wrote nothing.
  if (!row || row.r === before) return started;
  const step = JSON.parse(row.detail) as {closeSeq:number;goalId?:string;stopGoal:boolean};
  const lead = projectSettingsFor(db, deps.groupId)?.leadBotId;
  const summaryRequestId = lead ? insertRoomRequest(db,{groupId:deps.groupId,verb:'wake',fromKind:'murage',toBotId:lead,
    targetThreadId:deps.threadId,projectGoalId:step.goalId,lineage:deps.lineage,admissionKey:`close:${deps.groupId}:${step.closeSeq}`,priority:'coordinator',now:deps.now,
    payloadText:'Write a close summary of what was done, what remains open, and the deliverables. Do not start new work.'}).request.id : null;
  db.prepare("UPDATE project_activity SET request_id=?, detail=? WHERE rowid=?")
    .run(summaryRequestId, JSON.stringify({closeSeq:step.closeSeq,step:1,summaryRequestId,goalId:step.goalId,stopGoal:step.stopGoal}), row.r);
  noteProjectCloseRecords(db);
  return {summaryRequestId};
}

// The same 1.0.25 step 1 for a booted server: put in launchVerificationServer's instrumentationSource, it makes the server's
// startProjectClose write what 1.0.25's did (summary wake + step 1), so POST /project/close leaves the project closing at step 1,
// as an update from 1.0.25 finds a close that was still running. Fails the boot if the 1.0.26 line it replaces moves.
const ARCHIVE_1026 = "record(db,deps,{closeSeq,step:2,summaryRequestId:null,goalId,stopGoal:deps.stopGoal === true});\n    return {summaryRequestId:null};";
const START_1025 = "const summaryRequestId = settings.leadBotId ? insertRoomRequest(db,{groupId:deps.groupId,verb:'wake',fromKind:'murage',toBotId:settings.leadBotId,"
  + "targetThreadId:deps.threadId,projectGoalId:goalId,lineage:deps.lineage,admissionKey:`close:${deps.groupId}:${closeSeq}`,priority:'coordinator',now:deps.now,"
  + "payloadText:'Write a close summary of what was done, what remains open, and the deliverables. Do not start new work.'}).request.id : null;"
  + "record(db,deps,{closeSeq,step:1,summaryRequestId,goalId,stopGoal:deps.stopGoal === true});return {summaryRequestId};";
export const CLOSE_1025_INSTRUMENTATION = `
  {
    const {registerHooks: registerClose1025} = await import('node:module');
    registerClose1025({load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/project-close.ts')) return loaded;
      const source = String(loaded.source);
      if (!source.includes(${JSON.stringify(ARCHIVE_1026)})) throw new Error('1.0.25 close fixture anchor missing');
      return {...loaded, source: source.replace(${JSON.stringify(ARCHIVE_1026)}, () => ${JSON.stringify(START_1025)})};
    }});
  }
`;
