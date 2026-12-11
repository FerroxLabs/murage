// 1.0.25 memory core: which places a reader may read (DESIGN-MEMRAW-1025 section 7).
// Owners: this file = lane q1025-memcore; the roster adapter at the call sites = lane q1025-memcore until MAIN seats the cutover.
// One pure function over the live roster: no cache, no epoch. Callers pass the result into the search WHERE clause
// (MemoryIndex.search `allowed`) and call it again just before dispatch (stillReadable).

export interface PlaceRoster {
  bots:Array<{id:string}>;
  rooms:Array<{id:string;memberIds:string[]}>;
  teams:Array<{id:string;memberIds:string[]}>;
  projects:Array<{id:string;memberIds:string[]}>;
}
export type Audience=
  |{kind:"owner"}                                  // the owner alone with the bot
  |{kind:"room"|"team"|"project";id:string}        // other people or bots present
  |{kind:"guest";personId:string};                 // someone else talking to the bot through a channel
export interface Reader {botId:string;audience:Audience}

/** Notes migrated from workspace-wide records. Read only by owner-alone turns. */
export const WORKSPACE_PLACE="workspace";
export const directPlace=(botId:string)=>`direct:${botId}`;
export const sharedPlace=(kind:"room"|"team"|"project",id:string)=>`${kind}:${id}`;
export const guestPlace=(botId:string,personId:string)=>`guest:${botId}:${personId}`;

const KINDS=[["room","rooms"],["team","teams"],["project","projects"]] as const;

export function places(reader:Reader,roster:PlaceRoster):string[] {
  const {botId,audience}=reader;
  if(!botId||!roster.bots.some(bot=>bot.id===botId))return [];
  if(audience.kind==="owner"){
    const out=[directPlace(botId),WORKSPACE_PLACE];
    for(const [kind,list] of KINDS)for(const group of roster[list])if(group.id&&group.memberIds.includes(botId))out.push(sharedPlace(kind,group.id));
    return out;
  }
  if(audience.kind==="guest")return audience.personId?[guestPlace(botId,audience.personId)]:[];
  const list=KINDS.find(([kind])=>kind===audience.kind)?.[1];
  const group=list&&roster[list].find(entry=>entry.id===audience.id);
  // A name that matches is never a membership: the bot must be on the member list now.
  return group&&group.id&&group.memberIds.includes(botId)?[sharedPlace(audience.kind,group.id)]:[];
}

/** The owner-only tools (forget, saving into another place) exist only here. */
export const ownerAlone=(reader:Reader)=>reader.audience.kind==="owner";

/** The one check just before dispatch: drop anything whose place the reader can no longer read. */
export function stillReadable<T extends {place:string}>(items:T[],reader:Reader,roster:PlaceRoster):T[] {
  const now=new Set(places(reader,roster));
  return items.filter(item=>now.has(item.place));
}
