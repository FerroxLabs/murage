import type { DatabaseSync } from "../sqlite-open.ts";
import { createHash } from "node:crypto";

export const listMarker=/^(?:[-*+]|\d{1,3}[.)])\s+/;

/** MAIN-RULING :17995 (2): a forgotten memory's words stay out of memory when the kept notebook (MEMORY.md, never touched) holds them too.
 * A record Forget keys each of its lines (an 'import' tombstone in the record's scope, content_hash "line:<sha256>"; the prefix keeps it
 * from ever matching a whole-notebook hash) and the import leaves a keyed line out of what it stores, in any scope. A line is compared
 * trimmed, without a list marker, with its spaces collapsed. Offline (no configuration): restore.ts reads it too. */
// Every line holding words is keyed, however short (a forgotten "PIN 4827" or "# Fernhill" stays out too): only an empty line, a rule and a
// mark with no words ("#", "```") are not (MAIN-RULING :19871 bound (1), q1026-forgetheadings: the bare heading exemption is gone; the Forget
// blanks only the line in each notebook copy, so a shared "# Notes" takes no other line with it). A heading or a fence is keyed by its words
// alone, without its marks: a forgotten "# Gate code 4827" is left out as "## Gate code 4827", "~~~Gate code 4827" or the plain line.
export const forgottenLineKey=(line:string)=>{
  let text=line.trim().replace(listMarker,"").replace(/\s+/g," ");
  const marked=/^(?:#{1,6}(?:\s|$)|```|~~~)/.test(text);
  if(marked)text=text.replace(/^(?:#{1,6}(?: |$)|`{3,}|~{3,})/,"").replace(/ #+$/,"").trim();
  return !text||/^[-*_=]{3,}$/.test(text)?undefined:`line:${createHash("sha256").update(text).digest("hex")}`;
};
/** FORGET-DESIGN-1222 B1 (Astra r8 pass 2 High 2): the key a phrase Forget owes for a line holding the phrase names that exact line (its raw
 * text, only a trailing CR dropped), never forgottenLineKey's form without list numbers and spacing: `4827. Gate code` and `7391. Gate code`
 * share a line key, so a stop would leave the start pass an unrelated line to cut, also in another bot. Its own prefix: it never matches a
 * `line:` key or a whole-notebook hash. */
export const phraseLineKey=(line:string)=>`pline:${createHash("sha256").update(line.replace(/\r$/,"")).digest("hex")}`;
/** Whether a stored key names `line`: a `line:` key of its words, or a phrase Forget's `pline:` key of its exact text (Astra r9 High). */
export const lineKeyed=(line:string,keyed:ReadonlySet<string>)=>keyed.has(phraseLineKey(line))||matchesLineKey(line,keyed);
export function forgottenLineKeys(text:string):string[]{return [...new Set(text.split(/\r?\n/).map(forgottenLineKey).filter((key):key is string=>Boolean(key)))];}
export function matchesLineKey(text:string,keyed:ReadonlySet<string>):boolean{
  return text.split(/\r?\n/).some(line=>keyed.has(forgottenLineKey(line)??""));
}
/** A notebook source version's stored payload with each keyed span blanked to spaces of its byte length, never cut (the chunks' evidence
 * offsets into this text stay true for a later Forget); undefined when nothing changes. */
export function blankKeyedLines(payload:unknown,ranges:Array<[number,number,string?]>):string|undefined{
  let stored:{text?:unknown};try{stored=JSON.parse(String(payload));}catch{return undefined;}
  if(typeof stored.text!=="string")return undefined;
  const bytes=Buffer.from(stored.text);
  for(const [start,end] of ranges)bytes.fill(0x20,start,end);
  const text=bytes.toString();
  return text===stored.text?undefined:JSON.stringify({...stored,text});
}
/** A bring-in copy's stored payload losing the lines its record lost (FORGET-DESIGN-1222 C2): every worded line that is keyed, or that `kept`
 * (the record's successor text) does not hold, is blanked to spaces of its byte length; undefined when nothing changes. */
export function blankLinesNotIn(payload:unknown,kept:string,keyed:ReadonlySet<string>):string|undefined{
  let stored:{text?:unknown};try{stored=JSON.parse(String(payload));}catch{return undefined;}
  if(typeof stored.text!=="string")return undefined;
  const held=new Set(kept.split("\n").map(line=>line.trim()));
  const text=stored.text.split("\n").map(line=>!line.trim()||(held.has(line.trim())&&!lineKeyed(line,keyed))?line:" ".repeat(Buffer.byteLength(line))).join("\n");
  return text===stored.text?undefined:JSON.stringify({...stored,text});
}

/** Only Settings selections have an exact key on the notebook file pass. */
export function selectedNotebookKeys(db: DatabaseSync) {
  return new Set(db.prepare("SELECT content_hash FROM memory_tombstones WHERE target_type='import' AND reason IN ('notebook-pending','notebook-complete') AND content_hash LIKE 'pline:%'").all().map(row => String(row.content_hash)));
}

// A version retired for a selection carries its exact key. It never authorizes deleting a whole migrated note.
export const WHOLE_RECORD_TOMB = "NOT (reason='forgotten-copy' AND revision IS NOT NULL AND coalesce(content_hash,'') LIKE 'pline:%')";
