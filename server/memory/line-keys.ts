import { createHash } from "node:crypto";

/** MAIN-RULING :17995 (2): a forgotten memory's words stay out of memory when the kept notebook (MEMORY.md, never touched) holds them too.
 * A record Forget keys each of its lines (an 'import' tombstone in the record's scope, content_hash "line:<sha256>"; the prefix keeps it
 * from ever matching a whole-notebook hash) and the import leaves a keyed line out of what it stores, in any scope. A line is compared
 * trimmed, without a list marker, with its spaces collapsed. Offline (no configuration): restore.ts reads it too. */
// Every line holding words is keyed, however short (a forgotten "PIN 4827" or "# Fernhill" stays out too): only an empty line, a rule and a
// mark with no words ("#", "```") are not (MAIN-RULING :19871 bound (1), q1026-forgetheadings: the bare heading exemption is gone; the Forget
// blanks only the line in each notebook copy, so a shared "# Notes" takes no other line with it). A heading or a fence is keyed by its words
// alone, without its marks: a forgotten "# Gate code 4827" is left out as "## Gate code 4827", "~~~Gate code 4827" or the plain line.
export const forgottenLineKey=(line:string)=>{
  let text=line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/,"").replace(/\s+/g," ");
  const marked=/^(?:#{1,6}(?:\s|$)|```|~~~)/.test(text);
  if(marked)text=text.replace(/^(?:#{1,6}(?: |$)|`{3,}|~{3,})/,"").replace(/ #+$/,"").trim();
  return !text||/^[-*_=]{3,}$/.test(text)?undefined:`line:${createHash("sha256").update(text).digest("hex")}`;
};
export function forgottenLineKeys(text:string):string[]{return [...new Set(text.split(/\r?\n/).map(forgottenLineKey).filter((key):key is string=>Boolean(key)))];}
/** A notebook source version's stored payload with each keyed line blanked to spaces of its byte length, never cut (the chunks' evidence
 * offsets into this text stay true for a later Forget); undefined when nothing changes. */
export function blankKeyedLines(payload:unknown,keyed:ReadonlySet<string>):string|undefined{
  let stored:{text?:unknown};try{stored=JSON.parse(String(payload));}catch{return undefined;}
  if(typeof stored.text!=="string")return undefined;
  const text=stored.text.split("\n").map(line=>forgottenLineKeys(line).some(key=>keyed.has(key))?" ".repeat(Buffer.byteLength(line)):line).join("\n");
  return text===stored.text?undefined:JSON.stringify({...stored,text});
}
