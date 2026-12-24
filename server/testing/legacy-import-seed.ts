// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// L4b (DESIGN-MEMRAW D3): notebook import is gone from the product, so no owner route writes an imported source any more, yet stores a
// 1.0.3-1.0.25 build wrote still hold them (bot- and section-scope chunks an owner could pin). A verification-server test that needs such
// records seeds them through the frozen 1.0.25 importer (server/memory/testing/legacy-notebook-import.ts) INSIDE the server process:
// LEGACY_IMPORT_SEED_HOOK goes into launchVerificationServer's instrumentationSource, and seedLegacyImport asks it (a request file in the
// data dir) to preview and commit the selections with an owner ticket, exactly as the removed import-preview/import-commit actions did.
// Pinning and everything after stay on the real HTTP routes.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
const REQUEST = "legacy-import.req", ANSWER = "legacy-import.res";

/** Main-thread instrumentation (a block of its own, so it shares no names with the rest of the source). */
export const LEGACY_IMPORT_SEED_HOOK = `
{
  const fs=await import('node:fs'),path=await import('node:path');
  const dir=process.env.MURAGE_DATA_DIR,req=path.join(dir,${JSON.stringify(REQUEST)}),res=path.join(dir,${JSON.stringify(ANSWER)});
  setInterval(async()=>{
    if(!fs.existsSync(req))return;
    const ask=JSON.parse(fs.readFileSync(req,'utf8'));fs.rmSync(req,{force:true});
    let answer;
    try{
      const {ownerMemoryTicket}=await import(${url("../memory/authority.ts")});
      const {previewMemoryImport,commitMemoryImport}=await import(${url("../memory/import.ts")});
      const ticket=ownerMemoryTicket(),preview=previewMemoryImport(ticket,ask.selections,ask.roster);
      answer={recordIds:commitMemoryImport(ticket,preview.previewId,ask.roster,false).recordIds};
    }catch(error){answer={error:String(error?.message??error)};}
    fs.writeFileSync(res+'.tmp',JSON.stringify(answer));fs.renameSync(res+'.tmp',res);
  },50).unref();
}
`;

export type LegacyImportSelection = { kind: "bot"; botId: string; topic?: string } | { kind: "section"; section: string };
/** The importer reads the roster only to admit a selection's bot id and section. */
export type LegacyImportRoster = { bots: Array<{ id: string; section?: string }>; groups?: Array<{ section?: string }> };

/** Imports `selections` in the server process (LEGACY_IMPORT_SEED_HOOK) and answers the committed record ids; throws on the importer's error. */
export async function seedLegacyImport(dataDir: string, selections: LegacyImportSelection[], roster: LegacyImportRoster): Promise<string[]> {
  const res = join(dataDir, ANSWER);
  rmSync(res, { force: true });
  writeFileSync(join(dataDir, `${REQUEST}.tmp`), JSON.stringify({ selections, roster: { bots: roster.bots, groups: roster.groups ?? [] } }));
  renameSync(join(dataDir, `${REQUEST}.tmp`), join(dataDir, REQUEST));
  const deadline = Date.now() + 30_000;
  while (!existsSync(res)) {
    if (Date.now() > deadline) throw new Error("legacy import seed: no answer from the server (is LEGACY_IMPORT_SEED_HOOK in its instrumentationSource?)");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const answer = JSON.parse(readFileSync(res, "utf8")) as { recordIds?: string[]; error?: string };
  rmSync(res, { force: true });
  if (!answer.recordIds) throw new Error(`legacy import seed: ${answer.error}`);
  return answer.recordIds;
}
