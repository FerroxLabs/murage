// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Puts files on a page's file field without the system file picker (agent_browser_upload).
//
// The bot used to have only the page's upload button. That opens the operating system's picker, a window no browser tool reaches. Here
// the field itself is found (hidden ones, open shadow roots and frames included) and given File objects made from the bytes Murage read
// (browser-upload-files.ts), over the page check's own connection (browser-document-guard.ts), in a world the page's scripts cannot
// see. While the bot clicks, a picker the page asks for is held back and its field remembered, so a field that is in no document (made
// by the button's script) works too.
import { createHash } from "node:crypto";
import type { FloorFacts, FloorResult } from "./browser-floor.ts";
import { floorRefusalText } from "./browser-floor-builtin.ts";
import { murageToolOnThisServer } from "./murage-tool-surface.ts";
import { uploadFacts, type UploadFacts } from "../shared/browser-note.ts";
import { uploadFileKey, type UploadFile } from "./browser-upload-files.ts";

export type PageSend = (method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number) => Promise<any>;
/** The field a page asked the picker for. */
export type AskedField = { session: string; frameId: string; backendNodeId: number };
export type UploadRequest = {
  files: readonly UploadFile[]; site: string; field?: number;
  /** The owner-in-person floor for the chosen field; undefined lifts it (No limits). */
  floor?: (facts: FloorFacts) => FloorResult;
  /** Below No limits the owner says yes to each upload. Undefined: no yes is needed. "": not asked yet, so the reply carries `ask` and
   * nothing is handed over. Otherwise the `ask.key` the owner allowed: files or a field that differ from it are refused. */
  approved?: string;
  /** The page as this conversation's last snapshot found it: the field must still be in one of its documents, at the same address. null: it
   * took none, or another conversation has looked since. Undefined: the caller keeps no such record. */
  seen?: SeenPage | null;
};
/** A tab, and by frame the document in it (Chrome's loader id) with its full address. A reload is another document. */
export type SeenPage = { target: string; documents: ReadonlyMap<string, string> };
/** What the owner is asked: these files, to the site the field is on (checked, not the bot's word). */
export type UploadAsk = { key: string; site: string; files: { path: string; name: string; size: string }[] };
export type UploadReply = { isError?: true; content: { type: "text"; text: string }[]; ask?: UploadAsk; /** For the chat (shared/browser-note.ts); the bot never gets it. */ facts?: UploadFacts };
type Field = { connected: boolean; name: string; id: string; label: string; title: string; near: string; accept: string; multiple: boolean; disabled: boolean; visible: boolean; asked: boolean };
type Found = Field & { session: string; frame: string; document: string; url: string; context: number; index: number; host: string; origin: string };

const WORLD = "murage-upload-v1";
/** Raw bytes per message: three bytes make four characters of base64, so parts join cleanly. */
const PART_BYTES = 3 * 512 * 1024;
const TOOL = "agent_browser_upload";

const FIND = String.raw`(()=>{
  const query=(root)=>(root===document?Document.prototype:DocumentFragment.prototype).querySelectorAll.call(root,'*');
  const text=n=>String(n&&n.textContent||'').replace(/\s+/g,' ').trim().slice(0,120);
  const fields=[];
  const walk=(root,depth)=>{if(depth>12)return;for(const e of query(root)){if(e.localName==='input'&&e.type==='file')fields.push(e);if(e.shadowRoot)walk(e.shadowRoot,depth+1);}};
  const describe=(e,asked)=>{
    let near='';for(let n=e.parentElement,i=0;n&&i<3&&!near;n=n.parentElement,i++)near=text(n);
    let visible=false;try{const r=e.getBoundingClientRect(),s=getComputedStyle(e);visible=e.isConnected&&r.width>1&&r.height>1&&s.visibility==='visible'&&Number(s.opacity)>0;}catch{}
    return {connected:e.isConnected,name:e.name.slice(0,120),id:e.id.slice(0,120),label:[e.getAttribute('aria-label'),...[...(e.labels||[])].map(text)].filter(Boolean).join(' ').slice(0,200),
      title:e.title.slice(0,120),near,accept:e.accept.slice(0,120),multiple:e.multiple||e.webkitdirectory,disabled:e.disabled,visible,asked};
  };
  globalThis.__murageUpload={fields,parts:[],describe,ask(e){let i=fields.indexOf(e);if(i<0)i=fields.push(e)-1;return JSON.stringify({index:i,field:describe(e,true)});},
    part(i,data){const s=atob(data),b=new Uint8Array(s.length);for(let k=0;k<s.length;k++)b[k]=s.charCodeAt(k);(this.parts[i]??=[]).push(b);return true;},
    async put(index,metas,was){
      const e=fields[index],live=describe(e,false);
      if(self.origin!==was.origin||location.href!==was.url||e.type!=='file'||e.isConnected!==was.connected||live.disabled||live.name!==was.name||live.id!==was.id||(metas.length>1&&!live.multiple)){this.parts=[];return JSON.stringify({moved:true});}
      const dt=new DataTransfer(),list=()=>[...e.files].map(f=>({name:f.name,size:f.size}));
      metas.forEach((m,i)=>dt.items.add(new File(this.parts[i]||[],m.name,{type:m.type,lastModified:m.modified})));this.parts=[];
      e.files=dt.files;const taken=list();
      e.dispatchEvent(new Event('input',{bubbles:true,composed:true}));e.dispatchEvent(new Event('change',{bubbles:true}));
      await new Promise(done=>setTimeout(done,300));
      return JSON.stringify({taken,now:list()});
    }};
  walk(document,0);
  return JSON.stringify({origin:self.origin,url:location.href,fields:fields.map(e=>describe(e,false))});
})()`;

const hostOf = (address: unknown): string => { try { const url = new URL(String(address)); return /^https?:$/u.test(url.protocol) ? url.host : ""; } catch { return ""; } };
/** The site as the bot may have written it: an address or a bare host. */
export const siteHost = (site: string): string => hostOf(/^[a-z][a-z0-9+.-]*:\/\//iu.test(site.trim()) ? site.trim() : `https://${site.trim()}`);
const sameSite = (given: string, host: string): boolean => { const site = siteHost(given); return site !== "" && (site === host || site === host.replace(/:(?:80|443)$/u, "")); };
const said = (text: string): string => JSON.stringify(text.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 120));
const reply = (text: string, isError = true): UploadReply => ({ ...(isError ? { isError: true as const } : {}), content: [{ type: "text", text }] });
const size = (bytes: number): string => bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const listed = (files: readonly { name: string; size: number }[]): string => files.map(file => `${said(file.name)} (${size(file.size)})`).join(", ");

function describeField(field: Found, number: number): string {
  const title = field.label || field.title || field.name || field.id || field.near;
  return `${number}: ${title ? said(title) : "no name"} on ${field.host || "an unknown site"}${field.visible ? "" : ", hidden"}${field.multiple ? ", takes several files" : ", takes one file"}${field.accept ? `, accepts ${said(field.accept)}` : ""}${field.disabled ? ", switched off by the page" : ""}`;
}

const OTHER_PAGE = "Nothing was attached: this is not the page as you last looked at it (it changed, or another conversation used the browser), so take a fresh snapshot, look at the page again and, if it is still the right place, ask for the upload again.";

/** What the bot is told when the owner's card did not end in Allow. */
export const UPLOAD_ANSWERS: Readonly<Record<"deny" | "cancelled", UploadReply>> = {
  deny: reply("The owner said no to attaching these files, so nothing was attached. Do not ask for the same upload again unless the owner tells you to."),
  cancelled: reply("The owner did not answer the card in time, so nothing was attached. Tell the owner which files are waiting for which site."),
};

/** Said once, after a step whose click made the page ask for a file. */
export const PICKER_HELD_TEXT = `The page asked for a file. Murage kept the system file picker closed, because it cannot be used from here. Attach the file with ${murageToolOnThisServer(TOOL)}: it goes to the field this page just asked with.`;

const documentOf = (frame: any): string => JSON.stringify([frame.loaderId, `${frame.url}${frame.urlFragment ?? ""}`]);
/** The documents the page holds now, by frame. */
export async function documentsIn(send: PageSend, sessions: readonly string[]): Promise<Map<string, string>> {
  const documents = new Map<string, string>();
  const visit = (node: any): void => { documents.set(node.frame.id, documentOf(node.frame)); (node.childFrames ?? []).forEach(visit); };
  for (const session of sessions) visit((await send("Page.getFrameTree", {}, session)).frameTree);
  return documents;
}

async function findFields(send: PageSend, sessions: readonly string[], asked: AskedField | undefined): Promise<Found[]> {
  const found: Found[] = [];
  for (const session of sessions) {
    const tree = (await send("Page.getFrameTree", {}, session)).frameTree;
    const visit = async (node: any, parentHost: string): Promise<void> => {
      let host = parentHost;
      try {
        const context = (await send("Page.createIsolatedWorld", { frameId: node.frame.id, worldName: WORLD }, session)).executionContextId as number;
        const value = (await send("Runtime.evaluate", { expression: FIND, contextId: context, returnByValue: true }, session)).result?.value;
        // The site as this very document says it, not as the frame list had it before. An embedded about:blank or srcdoc frame is its parent's own content.
        const seen = JSON.parse(String(value)) as { origin: string; url: string; fields: Field[] }, origin = seen.origin;
        host = hostOf(origin) || hostOf(seen.url) || parentHost;
        const place = { session, frame: node.frame.id as string, document: documentOf(node.frame), url: seen.url, context, host, origin };
        const fields = seen.fields.map((field, index) => ({ ...field, ...place, index }));
        if (asked && asked.session === session && asked.frameId === node.frame.id) {
          try {
            const object = (await send("DOM.resolveNode", { backendNodeId: asked.backendNodeId, executionContextId: context }, session)).object;
            const answer = JSON.parse(String((await send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){return globalThis.__murageUpload.ask(this);}", returnByValue: true }, session)).result?.value)) as { index: number; field: Field };
            const at = fields.findIndex(field => field.index === answer.index), field = { ...answer.field, ...place, index: answer.index };
            if (at >= 0) fields[at] = field; else fields.push(field);
          } catch { /* the page it was asked on is gone */ }
        }
        found.push(...fields);
      } catch { /* a frame that left while it was looked at holds no field */ }
      for (const child of node.childFrames ?? []) await visit(child, host);
    };
    await visit(tree, "");
  }
  return found;
}

/** Sets the files on one field of the page in tab `target` and reads back what the page holds. `sessions`: the page's own session first, then its
 * out-of-process frames. */
export async function uploadToPage(send: PageSend, target: string, sessions: readonly string[], request: UploadRequest, asked?: AskedField): Promise<UploadReply> {
  const fields = await findFields(send, sessions, asked);
  // Advice is about the page the bot last looked at. On another page it would only send the bot on blindly: it looks again first.
  const otherPage = async (): Promise<boolean> => {
    if (request.seen === undefined) return false;
    const [top] = await documentsIn(send, sessions.slice(0, 1));
    return request.seen?.target !== target || !top || request.seen.documents.get(top[0]) !== top[1];
  };
  if (!fields.length) return reply(await otherPage() ? OTHER_PAGE : "This page has no file field right now, so nothing was attached. If the page shows an upload button, click it once and then call this tool again. Never use the system file picker.");
  const list = () => fields.map((field, index) => describeField(field, index + 1)).join("; ");
  let chosen: Found | undefined;
  if (request.field !== undefined) {
    chosen = fields[request.field - 1];
    if (!chosen) return reply(await otherPage() ? OTHER_PAGE : `There is no file field ${request.field} on this page. Nothing was attached. The file fields are ${list()}.`);
  } else {
    chosen = fields.find(field => field.asked) ?? (fields.length === 1 ? fields[0] : undefined);
    if (!chosen) return reply(await otherPage() ? OTHER_PAGE : `This page has ${fields.length} file fields, so nothing was attached yet. Call this tool again with \`field\` set to the number you mean. ${list()}.`);
  }
  // The field was found in `chosen.context`, which ends with its document: unchanged after the look means that context is this very document,
  // and what is put there later reaches this document or none. The address is checked once more in the step that sets the files.
  const now = (await documentsIn(send, [chosen.session])).get(chosen.frame);
  if (now !== chosen.document || (request.seen !== undefined && (request.seen?.target !== target || request.seen.documents.get(chosen.frame) !== now))) return reply(OTHER_PAGE);
  if (!sameSite(request.site, chosen.host)) return reply(chosen.host ? `Nothing was attached: this file field belongs to ${chosen.host}, not ${said(request.site)}. If that is where the files should go, call this tool again with \`site\` set to ${said(chosen.host)}.` : "Nothing was attached: Murage cannot tell which site this file field belongs to.");
  if (chosen.disabled) return reply("Nothing was attached: the page has switched this file field off. Fill in what the page asks for first.");
  if (request.files.length > 1 && !chosen.multiple) return reply(`Nothing was attached: this field takes one file and you gave ${request.files.length}.${fields.length > 1 ? ` The file fields are ${list()}.` : " Attach one file, then look at the page for the next."}`);
  const stop = request.floor?.({ operation: "upload", tag: "input", type: "file", name: chosen.label || undefined, title: chosen.title || undefined, fieldName: [chosen.id, chosen.name].filter(Boolean).join(" ") || undefined });
  if (stop?.floor) return reply(floorRefusalText(stop));
  if (request.approved !== undefined) {
    const key = createHash("sha256").update(JSON.stringify([target, chosen.frame, chosen.document, chosen.url, chosen.host, fields.indexOf(chosen), chosen.name, chosen.id, chosen.label, chosen.title, request.files.map(uploadFileKey)])).digest("hex");
    if (!request.approved) return { ...reply("Nothing was attached yet: the owner has not answered."), ask: { key, site: chosen.host, files: request.files.map(({ path, name, bytes }) => ({ path, name, size: size(bytes.length) })) } };
    if (request.approved !== key) return reply("Nothing was attached: the files or the page changed while the owner was deciding, so take a fresh snapshot, look at the page again and, if it is still the right place, ask for the upload again.");
  }
  const world = (expression: string, awaitPromise = false) => send("Runtime.evaluate", { expression, contextId: chosen!.context, returnByValue: true, ...(awaitPromise ? { awaitPromise } : {}) }, chosen!.session, 20_000);
  // The document ended before the page got anything: what was asked never ran.
  const gone = (error: unknown) => String((error as Error | undefined)?.cause).startsWith("Cannot find context");
  try { for (const [index, file] of request.files.entries()) for (let at = 0; at < file.bytes.length; at += PART_BYTES) {
    const answer = await world(`__murageUpload.part(${index},"${file.bytes.toString("base64", at, Math.min(file.bytes.length, at + PART_BYTES))}")`);
    if (answer.result?.value !== true) return reply("Nothing was attached: the page changed while the files were being handed over. Take a fresh snapshot and try again.");
  } } catch (error) { if (gone(error)) return reply(OTHER_PAGE); throw error; }
  let held: { moved?: true; taken: { name: string; size: number }[]; now: { name: string; size: number }[] };
  try { held = JSON.parse(String((await world(`__murageUpload.put(${chosen.index},${JSON.stringify(request.files.map(({ name, type, modified }) => ({ name, type, modified })))},${JSON.stringify({ origin: chosen.origin, url: chosen.url, connected: chosen.connected, name: chosen.name, id: chosen.id })})`, true)).result?.value)); }
  // The page moved on in answer to the files (a form that sends itself): said as it is, never as a success or a failure.
  catch (error) { if (gone(error)) return reply(OTHER_PAGE); return reply("The files were handed to the page, but the page changed at once, so Murage could not read back what it holds. Take a fresh snapshot to see what happened before you try again."); }
  if (held.moved) return reply("Nothing was attached: the page changed its file field while the files were being handed over. Take a fresh snapshot and try again.");
  const same = (files: { name: string; size: number }[]) => files.length === request.files.length && files.every((file, index) => file.name === request.files[index]!.name && file.size === request.files[index]!.bytes.length);
  const facts = uploadFacts(chosen.host, request.files.map(({ name, bytes }) => ({ name, size: bytes.length })), held.now);
  if (same(held.now)) return { ...reply(`Attached. The page's file field on ${chosen.host} now holds ${listed(held.now)}. Murage pressed no button; some pages start sending on their own, so take a fresh snapshot to see where the page is.`, false), ...(facts ? { facts } : {}) };
  if (same(held.taken)) return { ...reply(`The file field on ${chosen.host} took ${listed(held.taken)}. ${held.now.length ? `The page then changed it: it now holds ${listed(held.now)}.` : "The page then emptied the field, which pages do when they start the upload themselves."} Take a fresh snapshot to check that the page shows the files.`, false), ...(facts ? { facts } : {}) };
  return { ...reply(`The page did not keep the files. Its file field on ${chosen.host} now holds ${held.now.length ? listed(held.now) : "nothing"}.`), ...(facts ? { facts } : {}) };
}
