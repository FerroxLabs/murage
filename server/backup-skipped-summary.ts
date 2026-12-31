// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a backup left out, for the pages that list it (0.1.60 audit A-01).
import { readFileSync } from "node:fs";
import { RECOVERED_ROWS, RECOVERED_ROWS_NOTICE } from "../shared/backup-skipped.mjs";
import type { StateSnapshotManifest } from "./installation-state-snapshot.ts";

/** Bot names by id from a staged roster, to say whose folder an item was in. */
export function botNames(file:string):Record<string,string>{
  try{
    const roster=JSON.parse(readFileSync(file,"utf8"));if(!Array.isArray(roster))return{};
    return Object.fromEntries(roster.filter(bot=>bot&&typeof bot.id==="string"&&typeof bot.name==="string"&&bot.name.trim()).map(bot=>[bot.id,bot.name.replace(/[\x00-\x1f\x7f]/g,"?").trim().slice(0,80)]));
  }catch{return{};}
}
/** What a backup left out, for the page that reports it: at most 50 items,
 * each a path inside the data folder with its reason, and the names of the
 * bots whose folders they were in. Nothing left out is said too (count 0). */
export function skippedSummary(recovery:Pick<StateSnapshotManifest,"skipped"|"skippedCount"|"ownerSkipped"|"omitted">,bots:Record<string,string>={}):{skipped:{count:number;ownerCount?:number;items:{path:string;reason:string}[];bots:Record<string,string>}}{
  const recovered=recovery.omitted.some(item=>item.reason===RECOVERED_ROWS_NOTICE)?[{path:"messages.db",reason:RECOVERED_ROWS}]:[];
  // Report the excluded workspace without reading a live VM or changing the archive's reasons.
  const vm=recovery.omitted.some(item=>item.path==="vm-home"||item.path==="vm-homes")?[{path:"Local VM folders",reason:"vm-workspace"}]:[];
  const reported = [...recovered, ...vm];
  const count=(recovery.skippedCount??0)+reported.length;if(!count)return{skipped:{count:0,items:[],bots:{}}};
  const sample = recovery.skipped ?? [];
  const rebuildable = sample.filter(item => item.reason === "rebuildable");
  const ownerCount = (recovery.ownerSkipped ?? (count - reported.length - rebuildable.length)) + reported.length;
  const items = [...reported,...sample.filter(item => item.reason !== "rebuildable"),...rebuildable].slice(0,50);
  const ids=new Set(items.map(item=>/^workspaces\/([^/]+)\//.exec(item.path)?.[1]).filter((id):id is string=>!!id&&Object.hasOwn(bots,id)));
  return{skipped:{count,...(count>items.length?{ownerCount}:{}),items,bots:Object.fromEntries([...ids].map(id=>[id,bots[id]]))}};
}

