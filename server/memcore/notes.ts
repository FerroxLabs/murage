// 1.0.25 memory core: which pinned notes load into a turn (DESIGN-MEMRAW-1025 sections 4 and 5).
// Owners: this file = lane q1025-memcore; the note rows (store, save, forget) = lane q1025-memcore until MAIN seats the cutover.
// A note is one row, written once, never edited. A correction is a NEW note with `replaces`. The newest wins.
// The cap limits what is LOADED. It never throws and never stops a turn (MAIN-RULING local-memory-budget).

import { ownerTimeZone, utcOffsetMinutes } from "../owner-time-zone.ts";

export interface Note {id:string;place:string;text:string;at:number;pinned:boolean;archived?:boolean;replaces?:string|null;kind?:string}
export interface PinnedNotes {loaded:Note[];notLoaded:number;lines:string[];bytes:number}

/** The bound the notebook already uses (MEMORY_MAX_BYTES). */
export const PINNED_NOTES_MAX_BYTES=24_000;

/**
 * Notes a reader may be shown: in one of its places, not archived, and not replaced.
 * A `replaces` link counts only from a note in the SAME place, so a note written in a room can never hide the
 * owner's private note. A replaced note stays hidden even when its replacement is archived (fail closed: the
 * owner said the old text was wrong).
 */
export function liveNotes(notes:Note[],placeSet:Iterable<string>):Note[] {
  const allowed=new Set(placeSet);
  const mine=notes.filter(note=>allowed.has(note.place));
  const replaced=new Set(mine.filter(note=>note.replaces).map(note=>`${note.place}\n${note.replaces}`));
  return mine.filter(note=>!note.archived&&!replaced.has(`${note.place}\n${note.id}`))
    .sort((a,b)=>b.at-a.at||(a.id<b.id?1:a.id>b.id?-1:0));
}

/** The note's date in the owner's zone, the zone of the clock line in the same prompt (SWEEP-1210 SP16: a UTC date put a note saved at
 *  6 pm in Los Angeles on the next day, so its "tomorrow" landed a day late). */
let dayFormat:{zone:string;format:Intl.DateTimeFormat}|undefined;
export const noteDay=(at:number,zone=ownerTimeZone())=>{
  if(dayFormat?.zone!==zone)dayFormat={zone,format:new Intl.DateTimeFormat("en-CA",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit"})};
  return dayFormat.format.format(at);
};
/** The instant a `yyyy-mm-dd` written by noteDay in `zone` reads back as: noon of that day there, so noteDay gives the same date again.
 *  NaN for a date that is not one (a hand-edited notebook line), as Date.parse gives. */
export const noteDayAt=(day:string,zone:string)=>{const noon=Date.parse(`${day}T12:00:00Z`);return Number.isFinite(noon)?noon-utcOffsetMinutes(noon,zone)*60_000:NaN;};
export const noteLine=(note:Note)=>`[${noteDay(note.at)}] ${note.text}`;

/** Pinned notes for the prompt: newest first, whole notes only, up to the byte cap, then one line with the rest. */
export function pinnedNotes(notes:Note[],placeSet:Iterable<string>,maxBytes=PINNED_NOTES_MAX_BYTES):PinnedNotes {
  const pinned=liveNotes(notes,placeSet).filter(note=>note.pinned);
  const loaded:Note[]=[],lines:string[]=[];
  let bytes=0;
  for(const note of pinned){
    const line=noteLine(note),size=Buffer.byteLength(line)+1;
    if(bytes+size>maxBytes)break; // newest wins: never skip a newer note to fit an older one
    loaded.push(note);lines.push(line);bytes+=size;
  }
  const notLoaded=pinned.length-loaded.length;
  if(notLoaded>0)lines.push(`(${notLoaded} more saved ${notLoaded===1?"note":"notes"} not loaded here; search memory to read ${notLoaded===1?"it":"them"})`);
  return {loaded,notLoaded,lines,bytes};
}
