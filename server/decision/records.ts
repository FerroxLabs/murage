import { ownWriteCardAuthorized, sameOwnWriteCard } from "../own-write-holds.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DatabaseSync } from "node:sqlite";
import { beginWrite, endWrite, undoWrite } from '../write-tx.ts';
import { PERMISSION_CARD_KINDS, PERMISSION_CARD_KEYS, CARD_TERMINAL_FIELDS, CARD_DISPLAY_FIELDS, QUEUE_REF_PATHS, actionProjection } from '../../shared/permission-card.ts';
import { hash, canonical } from './bounds.ts';
import { afterCommit, onRollback } from '../tx-scope.ts';
import { BACKGROUND_BUSY_MS, setBusy } from '../db-busy.ts';
export const APPROVAL_OBJECTS={triggers:['approval_card_insert','approval_card_presented','approval_card_update'],indexes:['approval_request_once','approval_chat_row','approval_records_settled','approval_open_created','approval_open_thread','approval_queue_ref','decision_continuations_shared_peer','approval_open_bot_base','approval_recovery_state','approval_recovery_open'],tables:['approval_records','decision_continuations']} as const;
export const SHARED_PEER_PREDICATE = `key GLOB '{"botId":*","id":"shared-peer:*","kind":"background-job","threadId":*'`;
const sql=(s:string)=>"'"+s.replaceAll("'","''")+"'";
export const cardClassSql=(x:string)=>`CASE WHEN ${x}.kind IN (${PERMISSION_CARD_KINDS.map(sql)}) THEN CASE WHEN json_valid(${x}.json) THEN CASE WHEN json_extract(${x}.json,'$.card.kind')='own-write' THEN 0 ELSE json_extract(${x}.json,${PERMISSION_CARD_KEYS.map(k=>sql('$.card.'+k)).join(',')}) IS NOT ${sql(JSON.stringify(PERMISSION_CARD_KEYS.map(()=>null)))} END ELSE 0 END ELSE 0 END`;
const termSql=(x:string)=>`CASE WHEN json_valid(${x}.json) THEN (${CARD_TERMINAL_FIELDS.map(k=>`json_extract(${x}.json,'$.card.${k}') IS NOT NULL AND json_extract(${x}.json,'$.card.${k}') IS NOT 0 AND json_extract(${x}.json,'$.card.${k}') IS NOT ''`).map(s=>'('+s+')').join(' OR ')}) ELSE 0 END`;
const resultFields=['held','answers','expired','folderTrust.late'];
const sendReceiptSql=(value:string)=>`CASE WHEN json_extract(${value},'$.answerAsSend')=1 THEN json_remove(${value},'$.sendId','$.sentAsMessage') ELSE ${value} END`;
const resultSql=(value:string)=>`json_remove(${sendReceiptSql(value)},${resultFields.map(k=>sql('$.'+k)).join(',')})`;
const projectionSql=(x:string,display=false)=>`json_remove(${sendReceiptSql(`json_extract(${x}.json,'$.card')`)},${[...CARD_TERMINAL_FIELDS,'undone','held','answers','expired','folderTrust.late','deliveryRetry',...(display?CARD_DISPLAY_FIELDS:[])].map(k=>sql('$.'+k)).join(',')})`;
const allowedPublishSql=(x:string)=>`json_extract(${x}.json,'$.card.kind') IS 'publish' AND json_extract(${x}.json,'$.card.answered') IN ('allow','Allowed')`;
const withoutPublishProgressSql=(projection:string)=>`json_remove(${projection},'$.publish.progress')`;
const invalidSendReceiptSql=(x:string)=>`json_extract(${x}.json,'$.card.answerAsSend')=1 AND (json_extract(${x}.json,'$.card.sendId') IS NOT NULL OR json_extract(${x}.json,'$.card.sentAsMessage') IS NOT NULL) AND
 (NOT (${termSql(x)}) OR json_extract(${x}.json,'$.card.sendId') IS NOT ('ask-'||${x}.id) OR (json_extract(${x}.json,'$.card.sentAsMessage') IS NOT NULL AND (json_extract(${x}.json,'$.card.sentAsMessage') IS NOT 1 OR json_extract(${x}.json,'$.card.expired') IS NOT 1)))`;
// MAIN RULING 2026-11-17T04:53Z: the one late change a terminal card takes is sentAsMessage absent/false -> true,
// and only on an expired question card. Approval cards and every other change stay guarded.
const lateSendSql=`json_extract(OLD.json,'$.card.cardClass.reason') IS 'question' AND json_extract(NEW.json,'$.card.cardClass.reason') IS 'question' AND json_type(OLD.json,'$.card.expired') IS 'true' AND json_type(NEW.json,'$.card.expired') IS 'true' AND json_extract(OLD.json,'$.card.answerAsSend') IS NULL AND json_extract(NEW.json,'$.card.answerAsSend') IS NULL AND (json_type(OLD.json,'$.card.sentAsMessage') IS NULL OR json_type(OLD.json,'$.card.sentAsMessage') IS 'false') AND json_type(NEW.json,'$.card.sentAsMessage') IS 'true'`;
const credentialSql=(x:string)=>`CASE WHEN ${x}.kind IN ('secret','mcpSignIn','connector') AND json_valid(${x}.json) THEN json_type(${x}.json,'$.card') IS NOT NULL ELSE 0 END`;
/** A trigger's text as sqlite_schema keeps it (no IF NOT EXISTS, no trailing semicolon), for comparing an installed trigger with this build's. */
const storedTriggerSql=(text:string)=>text.trim().replace(/^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+/i,'CREATE TRIGGER ').replace(/;\s*$/,'').trim();
export function initializeApprovals(db:DatabaseSync):void {
 // This connection marker is absent in older binaries. Querying the built-in
 // function inventory keeps inherited triggers executable on a plain reinstall;
 // 1.0.19 still enforces both the SQL and application approval boundaries.
 db.function('murage_approval_guard', { deterministic: true }, () => 1);
 beginWrite(db, 'approval_migration');
 try{
 db.exec(`CREATE TABLE IF NOT EXISTS approval_records(id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, service TEXT, thread_id TEXT NOT NULL,
 request_key TEXT NOT NULL, request_id TEXT NOT NULL, bot_id TEXT NOT NULL, generation TEXT, actor_kind TEXT NOT NULL, actor_via TEXT NOT NULL, level TEXT NOT NULL,
 why TEXT NOT NULL CHECK(why IN('deny','wipe','base','question')), evidence TEXT NOT NULL, registration_hash TEXT NOT NULL, deny_rev TEXT NOT NULL,
 input_hash TEXT NOT NULL, action_hash TEXT NOT NULL, presented_action TEXT, chat_message_id TEXT NOT NULL, queue_kind TEXT, queue_ref TEXT,
 state TEXT NOT NULL CHECK(state IN('open','answered','expired','cancelled','superseded')), answer TEXT, answer_id TEXT,
 delivery TEXT NOT NULL DEFAULT 'none' CHECK(delivery IN('none','pending','accepted','failed','unconfirmed')), created_at INTEGER NOT NULL, settled_at INTEGER);
 DROP INDEX IF EXISTS approval_open_request;
 CREATE UNIQUE INDEX IF NOT EXISTS approval_request_once ON approval_records(source_kind,thread_id,request_key);
 CREATE UNIQUE INDEX IF NOT EXISTS approval_chat_row ON approval_records(thread_id,chat_message_id);
 CREATE INDEX IF NOT EXISTS approval_records_settled ON approval_records(settled_at) WHERE state <> 'open';
 CREATE INDEX IF NOT EXISTS approval_open_created ON approval_records(created_at) WHERE state='open';
 CREATE INDEX IF NOT EXISTS approval_open_thread ON approval_records(thread_id,created_at) WHERE state='open';
 CREATE INDEX IF NOT EXISTS approval_queue_ref ON approval_records(thread_id,queue_kind,queue_ref) WHERE queue_ref IS NOT NULL;
 CREATE INDEX IF NOT EXISTS approval_open_bot_base ON approval_records(bot_id,id) WHERE state='open' AND why='base';
 CREATE INDEX IF NOT EXISTS approval_recovery_open ON approval_records(source_kind,id) WHERE state='open';
 CREATE INDEX IF NOT EXISTS approval_recovery_state ON approval_records(source_kind,state,delivery,id);
 CREATE TABLE IF NOT EXISTS decision_continuations(key TEXT PRIMARY KEY, value TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS decision_continuations_shared_peer ON decision_continuations(key) WHERE ${SHARED_PEER_PREDICATE};`);
 if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='approval_card_insert'").get()){
 // the upgrade blanks an unsent email draft's words and replaces old cards' answers
 db.exec(`UPDATE messages SET json=json_set(json,'$.card.emailSend.draft.text','') WHERE kind='options' AND json_valid(json) AND json_extract(json,'$.card.approvalId') IS NULL AND json_type(json,'$.card.emailSend.draft.text') IS NOT NULL AND NOT (${termSql('messages')});`);
 db.exec(`UPDATE messages SET json=json_set(json,'$.card.orphaned',json('true'),'$.card.answered','Expired (upgrade)') WHERE (${cardClassSql('messages')}) AND json_extract(json,'$.card.approvalId') IS NULL AND NOT (${termSql('messages')});`);
 }
 refreshApprovalTriggers(db);
 endWrite(db, 'approval_migration');
 }catch(e){undoWrite(db, 'approval_migration');throw e;}
}
/** DDL only. Restore uses this before any archive trigger may run. */
export function refreshApprovalTriggers(db:DatabaseSync):void {
 const guarded="EXISTS(SELECT 1 FROM pragma_function_list WHERE name='murage_approval_guard')";
 const clsN=cardClassSql('NEW'),clsO=cardClassSql('OLD'),termN=termSql('NEW'),termO=termSql('OLD'),poN=projectionSql('NEW'),poO=projectionSql('OLD');
 const rid="json_extract(NEW.json,'$.card.approvalId')";
 // Generic queue IDs remain stable when a refreshed card receives a new public answer key.
 const queueCase=`CASE R.queue_kind ${Object.entries(QUEUE_REF_PATHS).map(([k,p])=>`WHEN ${sql(k)} THEN json_extract(NEW.json,${sql(p==='$.card.requestId'?'$.card.requestRef':p)})`).join(' ')} END`;
 const triggerSql={
 approval_card_insert:`CREATE TRIGGER IF NOT EXISTS approval_card_insert /* card-result-v4 */ BEFORE INSERT ON messages
 WHEN NEW.kind IN ('options','secret','mcpSignIn','connector') AND ((${clsN}) OR (${credentialSql('NEW')})) AND (${guarded}) BEGIN
 SELECT RAISE(ABORT,'card-without-approval') WHERE (${credentialSql('NEW')}) OR (${invalidSendReceiptSql('NEW')}) OR NOT (
 (${rid} IS NULL AND (${termN})) OR (${rid} IS NOT NULL AND EXISTS(SELECT 1 FROM approval_records R WHERE
 R.id IS ${rid} AND R.thread_id IS NEW.thread_id AND R.chat_message_id IS NEW.id AND R.action_hash IS json_extract(NEW.json,'$.card.actionHash')
 AND R.request_id IS json_extract(NEW.json,'$.card.requestRef') AND (R.queue_kind IS NULL OR R.queue_ref IS ${queueCase})
 AND (R.state='open' OR (${termN})) AND (R.presented_action IS NULL OR ${resultSql("R.presented_action")} IS ${poN}
 OR (${allowedPublishSql("NEW")} AND R.state='answered' AND ${resultSql("R.presented_action")} IS ${withoutPublishProgressSql(poN)}))))); END;`,
 approval_card_presented:` CREATE TRIGGER IF NOT EXISTS approval_card_presented AFTER INSERT ON messages WHEN (${clsN}) AND ${rid} IS NOT NULL AND (${guarded}) BEGIN
 UPDATE approval_records SET presented_action=${poN} WHERE id IS ${rid} AND presented_action IS NULL; END;`,
 approval_card_update:` CREATE TRIGGER IF NOT EXISTS approval_card_update /* card-result-v4 undo-progress answer-send-receipt late-send-receipt forget-resign */ BEFORE UPDATE ON messages WHEN (OLD.kind IN ('options') OR NEW.kind IN ('options','secret','mcpSignIn','connector')) AND ((${clsO}) OR (${clsN}) OR (${credentialSql('NEW')})) AND (${guarded}) BEGIN
 SELECT RAISE(ABORT,'card-action-changed') WHERE
 (${invalidSendReceiptSql('NEW')}) OR
 (NOT (${termN}) AND (${['answers','expired','folderTrust.late'].map(k=>`json_extract(NEW.json,'$.card.${k}') IS NOT json_extract(OLD.json,'$.card.${k}')`).join(' OR ')}))
 OR (${credentialSql('NEW')}) OR NOT (
 NEW.id IS OLD.id AND NEW.thread_id IS OLD.thread_id AND NEW.kind IS OLD.kind AND (${clsO}) AND (${clsN})
 AND (CASE WHEN NOT (${termO}) THEN (${poN} IS ${poO} OR ${poN} IS (SELECT R.presented_action FROM approval_records R WHERE R.id IS ${rid} AND R.state='open')) AND json_extract(NEW.json,'$.card.undone') IS json_extract(OLD.json,'$.card.undone') ELSE (CASE WHEN (${termN}) AND (${lateSendSql}) THEN json_remove(${projectionSql('NEW',true)},'$.sentAsMessage') IS json_remove(${projectionSql('OLD',true)},'$.sentAsMessage') ELSE (${projectionSql('NEW',true)} IS ${projectionSql('OLD',true)}
 OR (${allowedPublishSql('OLD')} AND ${allowedPublishSql('NEW')} AND ${withoutPublishProgressSql(projectionSql('NEW',true))} IS ${withoutPublishProgressSql(projectionSql('OLD',true))})) END) AND (${termN}) END)
 AND (NOT ((${termN}) AND NOT (${termO})) OR ${rid} IS NULL OR EXISTS(SELECT 1 FROM approval_records R WHERE R.id IS ${rid} AND R.state IS NOT 'open'))); END;`};
 for(const name of APPROVAL_OBJECTS.triggers){
  const installed=db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name);
  // GitHub #50: the markers above stayed the same while the body changed (1.0.20 -> 1.0.21), so an older body was kept and every
  // backup refused it. A trigger whose stored text is not exactly this build's is made again; a trigger holds no rows.
  if(installed&&(storedTriggerSql(String(installed.sql))!==storedTriggerSql(triggerSql[name as keyof typeof triggerSql])||(['approval_card_insert','approval_card_update'].includes(name)&&!String(installed.sql).includes('card-result-v4'))||(name==='approval_card_update'&&!String(installed.sql).includes('undo-progress'))||(name==='approval_card_update'&&!String(installed.sql).includes('answer-send-receipt'))||(name==='approval_card_update'&&!String(installed.sql).includes('late-send-receipt'))||!String(installed.sql).includes("'$.sentAsMessage'")||!String(installed.sql).includes("'$.undone'")||!String(installed.sql).includes('own-write')||!String(installed.sql).includes('murage_approval_guard')||String(installed.sql).includes('WHEN (EXISTS(SELECT 1 FROM pragma_function_list')))db.exec(`DROP TRIGGER ${name}`);
 }
 db.exec(APPROVAL_OBJECTS.triggers.map(name=>triggerSql[name as keyof typeof triggerSql]).join('\n'));
}
/** Each send may have several immutable presentations; patch every one. */
export const EMAIL_CARD_MESSAGES_SQL = "SELECT chat_message_id AS messageId FROM approval_records WHERE source_kind='service' AND thread_id=? AND queue_kind='email' AND queue_ref=?";
export function emailCardMessageIds(db:DatabaseSync,threadId:string,ref:string):{messageId:string}[]{
 return db.prepare(EMAIL_CARD_MESSAGES_SQL).all(threadId,ref) as {messageId:string}[];
}
export interface RecordRow {id:string;source_kind:string;service:string|null;thread_id:string;request_key:string;request_id:string;bot_id:string;generation:string|null;actor_kind:string;actor_via:string;level:string;why:string;evidence:string;registration_hash:string;deny_rev:string;input_hash:string;action_hash:string;presented_action:string|null;chat_message_id:string;queue_kind:string|null;queue_ref:string|null;state:string;answer:string|null;answer_id:string|null;delivery:string;created_at:number;settled_at:number|null}
const caches=new WeakMap<DatabaseSync,Map<string,RecordRow>>();
function cache(db:DatabaseSync){let c=caches.get(db);if(!c)caches.set(db,c=new Map());return c;}
export function remember(db:DatabaseSync,r:RecordRow):void{onRollback(()=>cache(db).delete(r.id));afterCommit(()=>{const c=cache(db);c.delete(r.id);c.set(r.id,{...r});let terminal=0;for(const v of c.values())if(v.state!=='open')terminal++;for(const [id,v] of c)if(terminal>1024&&v.state!=='open'){c.delete(id);terminal--;}});}
export function readRecord(db:DatabaseSync,id:string):RecordRow|undefined{const r=db.prepare('SELECT * FROM approval_records WHERE id=?').get(id) as unknown as RecordRow|undefined;if(r)remember(db,r);return r;}
// BASE can present a question as a generic approval; its signed card type still identifies it.
export function isQuestionRecord(row:RecordRow):boolean{return row.why==='question'||JSON.parse(row.evidence).action?.cardClass?.reason==='question';}
export function findRecord(db:DatabaseSync,source:string,thread:string,key:string):RecordRow|undefined{return db.prepare('SELECT * FROM approval_records WHERE source_kind=? AND thread_id=? AND request_key=?').get(source,thread,key) as unknown as RecordRow|undefined;}
export function openBasePage(db:DatabaseSync,botId:string,after=''):RecordRow[]{
 return db.prepare("SELECT * FROM approval_records INDEXED BY approval_open_bot_base WHERE state='open' AND why='base' AND bot_id=? AND id>? ORDER BY id LIMIT 17").all(botId,after) as unknown as RecordRow[];
}
export function recoveryPage(db:DatabaseSync,source:'engine'|'service',state:'open'|'answered',after=''):RecordRow[]{
 return (state==='open'
  ? db.prepare("SELECT * FROM approval_records INDEXED BY approval_recovery_open WHERE state='open' AND source_kind=? AND id>? ORDER BY id LIMIT 17").all(source,after)
  : db.prepare("SELECT * FROM approval_records INDEXED BY approval_recovery_state WHERE state='answered' AND delivery='pending' AND source_kind=? AND id>? ORDER BY id LIMIT 17").all(source,after)) as unknown as RecordRow[];
}
export function openRecords(db:DatabaseSync,thread?:string):RecordRow[]{return db.prepare(`SELECT * FROM approval_records WHERE state='open'${thread?' AND thread_id=?':''} ORDER BY created_at,rowid`).all(...(thread?[thread]:[])) as unknown as RecordRow[];}
/** The question record whose partial answer holds this owner press (answerQuestionReply), open or since settled; pruned with it. */
// H210: a settled question keeps its presses in its own evidence (keepPresses), so the same press sent again never answers the next question.
export function questionPressRecord(db:DatabaseSync,thread:string,press:string):RecordRow|undefined{return db.prepare("SELECT * FROM approval_records WHERE thread_id=? AND why='question' AND (answer_id IS NULL AND json_valid(answer) AND EXISTS(SELECT 1 FROM json_each(answer,'$.presses') WHERE value=?) OR json_valid(evidence) AND EXISTS(SELECT 1 FROM json_each(evidence,'$.presses') WHERE value=?)) LIMIT 1").get(thread,press,press) as unknown as RecordRow|undefined;}
/** q1026-askphone (MAIN-RULING :43598 (2)): a question record of this thread whose answer or evidence is not valid JSON (questionPressRecord
 * cannot see it, so it cannot say which line it was answered with). */
export function damagedQuestionRecord(db:DatabaseSync,thread:string):boolean{return db.prepare("SELECT 1 FROM approval_records WHERE thread_id=? AND why='question' AND (evidence IS NULL OR NOT json_valid(evidence) OR answer IS NOT NULL AND NOT json_valid(answer)) LIMIT 1").get(thread)!==undefined;}
export type TypedQuestionSend = {press:string;fingerprint:string;atomic?:boolean};
/** A record's stored answer (the JSON column `answer`), decoded. */
export function storedRecordAnswer(row:{answer:string}):unknown{return JSON.parse(row.answer);}
/** H210: the settle write of a question whose partial answer holds presses moves them into its evidence: the answer it settles with is
 * the one an engine is sent (and sent again), the evidence never is. */
export function keepPresses(row:RecordRow,admitted?:TypedQuestionSend|'legacy'):Partial<RecordRow>{
 if(row.why!=='question'||row.answer_id||!row.answer)return {};
 try{
  const {presses,pressFingerprints,typedSend,pendingTypedPresses=[]}=JSON.parse(row.answer);
  if(!Array.isArray(presses)||!presses.length)return {};
  const receipt=admitted==='legacy'?(typedSend?.atomic===true?undefined:typedSend):admitted;
  const pending=typedSend?.atomic===true?[...pendingTypedPresses,typedSend.press]:pendingTypedPresses;
  const supersededPresses=pending.filter((press:string)=>press!==receipt?.press);
  return {evidence:JSON.stringify({...JSON.parse(row.evidence),presses,...(pressFingerprints?{pressFingerprints}:{}),
   ...(receipt?{typedSend:receipt}:{}),...(supersededPresses.length?{supersededPresses}:{})})};
 }catch{return {};}
}
export function lookupRecord(db:DatabaseSync,thread:string,message:string){return db.prepare('SELECT * FROM approval_records WHERE thread_id=? AND chat_message_id=?').get(thread,message) as unknown as RecordRow|undefined;}
export function insertRecord(db:DatabaseSync,r:RecordRow){const cols=Object.keys(r);db.prepare(`INSERT INTO approval_records(${cols.join(',')}) VALUES(${cols.map(()=>'?').join(',')})`).run(...Object.values(r));remember(db,r);}
export function updateRecord(db:DatabaseSync,id:string,patch:Partial<RecordRow>){const cols=Object.keys(patch);db.prepare(`UPDATE approval_records SET ${cols.map(k=>k+'=?').join(',')} WHERE id=?`).run(...Object.values(patch),id);const r=readRecord(db,id);if(r)remember(db,r);}
export function pruneRecords(db:DatabaseSync,now=Date.now()):number{return Number(db.prepare("DELETE FROM approval_records WHERE id IN(SELECT id FROM approval_records INDEXED BY approval_records_settled WHERE state <> 'open' AND settled_at < ? ORDER BY settled_at LIMIT 500)").run(now-30*86400000).changes);}
export const isPermission=(m:any):boolean=>PERMISSION_CARD_KINDS.includes(m?.kind)&&!!m?.card&&PERMISSION_CARD_KEYS.some(k=>m.card[k]!=null);
export const isTerminal=(m:any):boolean=>CARD_TERMINAL_FIELDS.some(k=>!!m?.card?.[k]);
export class CardAuthorizationViolation extends Error {}
export class CardIdentityChange extends Error {}
const allowedPublish=(card:any)=>card?.kind==='publish'&&(card.answered==='allow'||card.answered==='Allowed');
function withoutPublishProgress(action:Record<string,unknown>){
 const publish=action.publish;
 if(!publish||typeof publish!=='object'||Array.isArray(publish))return action;
 const {progress:_progress,...target}=publish as Record<string,unknown>;
 return {...action,publish:target};
}
function projection(card:any,display=false,publishProgress=false){
 const action=actionProjection(card??{});
 if(!display)for(const k of CARD_DISPLAY_FIELDS)if(k in (card??{}))action[k]=card[k];
 if(card?.actionHash!==undefined)action.actionHash=card.actionHash;
 return publishProgress?withoutPublishProgress(action):action;
}
function resultProjection(card:any){return [card?.answers,card?.expired,card?.folderTrust?.late];}
function invalidSendReceipt(message:any):boolean {
 const card=message?.card;
 return card?.answerAsSend===true&&(card.sendId!==undefined||card.sentAsMessage!==undefined)
  &&(!isTerminal(message)||card.sendId!==`ask-${message.id}`||card.sentAsMessage!==undefined&&(card.sentAsMessage!==true||card.expired!==true));
}
/** The one late change a terminal card takes: an expired question records that its answer went out as a message. */
function lateSend(before:any,after:any):boolean {
 const was=before?.card,now=after?.card;
 return isTerminal(before)&&isTerminal(after)&&was?.cardClass?.reason==='question'&&now?.cardClass?.reason==='question'&&was.expired===true&&now.expired===true
  &&was.answerAsSend==null&&now.answerAsSend==null&&(was.sentAsMessage===undefined||was.sentAsMessage===false)&&now.sentAsMessage===true;
}
const withoutSend=(card:any)=>{const {sentAsMessage:_sent,...rest}=card??{};return rest;};
export function assertCardPatch(before:any,after:any){
 if(before?.card?.kind==='own-write'||after?.card?.kind==='own-write'){if(!sameOwnWriteCard(before,after))throw new CardIdentityChange('writer-card-action-changed');return;}
if(!isPermission(before)&&!isPermission(after))return;
 if(invalidSendReceipt(after))throw new CardIdentityChange('card-action-changed');
 const late=lateSend(before,after);
 const publishProgress=allowedPublish(before.card)&&allowedPublish(after.card);
 if(!isTerminal(after)&&canonical(resultProjection(before.card))!==canonical(resultProjection(after.card)))throw new CardIdentityChange('card-action-changed');
 if((!isTerminal(before)&&before.card?.undone!==after.card?.undone)||before.id!==after.id||before.kind!==after.kind||!isPermission(before)||!isPermission(after)||canonical(projection(late?withoutSend(before.card):before.card,isTerminal(before),publishProgress))!==canonical(projection(late?withoutSend(after.card):after.card,isTerminal(before),publishProgress))||(isTerminal(before)&&!isTerminal(after)))throw new CardIdentityChange('card-action-changed');}
/** Old cards signed their initial status copy too. Their original persisted
 * presentation proves that signature; only the newly defined result fields
 * may differ on a terminal replay. No executable field gets a compatibility bypass. */
function signedActionMatches(r:RecordRow,card:any):boolean {
 const action=actionProjection(card);
 if(r.action_hash===hash(action))return true;
 if(allowedPublish(card)&&r.state==='answered'&&r.action_hash===hash(withoutPublishProgress(action)))return true;
 if(!r.presented_action)return false;
 try{
  const original=JSON.parse(r.presented_action);
  const legacy=Object.fromEntries(Object.entries(original).filter(([key])=>![...CARD_TERMINAL_FIELDS,...CARD_DISPLAY_FIELDS,'actionHash'].includes(key as any)));
  return r.action_hash===hash(legacy)&&canonical(actionProjection(original))===canonical(action);
 }catch{return false;}
}
/** MAIN round 5 H3: a Forget's rewrite of an open card already shown. The decision record re-signs the card's display (title, subtitle,
 * detail) with the words masked, in the write that patches the line (Store.forgetWordsInCard); the card guard (assertCardPatchIn here, the
 * approval_card_update trigger in SQL) then takes exactly that display and nothing else of the card. `questions`: a question card's
 * questions with the words masked (round 9, Astra r8 High); its queue row is held by the same Forget, so its Allow never runs them. */
export function resignCardDisplay(db:DatabaseSync,approvalId:string,display:Readonly<Record<string,string>>,questions?:readonly unknown[],skillRequest?:unknown):boolean{
 const r=readRecord(db,approvalId);
 if(!r||r.state!=='open'||!r.presented_action)return false;
 const presented=JSON.parse(r.presented_action);
 for(const k of CARD_DISPLAY_FIELDS)if(typeof display[k]==='string'&&typeof presented[k]==='string')presented[k]=display[k];
 const evidence=JSON.parse(r.evidence);
 // the record's own copy of the questions (evidence.action, read by a typed answer and the next question) loses them too (Astra r9 High)
 const evidenceQuestions=!!questions&&Array.isArray(evidence.action?.questions);
 if(questions&&Array.isArray(presented.questions))presented.questions=questions;
 if(evidenceQuestions)evidence.action.questions=questions;
 // a skill card's staged SKILL.md, name and gist, in its presented copy and the record's own copy (round 17, Astra High)
 const evidenceSkill=skillRequest!==undefined&&!!evidence.action?.skillRequest&&typeof evidence.action.skillRequest==='object';
 if(skillRequest!==undefined&&presented.skillRequest&&typeof presented.skillRequest==='object')presented.skillRequest=skillRequest;
 if(evidenceSkill)evidence.action.skillRequest=skillRequest;
 updateRecord(db,approvalId,{presented_action:JSON.stringify(presented),...(evidenceQuestions||evidenceSkill?{evidence:JSON.stringify(evidence)}:{})});
 return true;
}
function resignedDisplay(db:DatabaseSync,thread:string,before:any,after:any):boolean{
 if(!isPermission(before)||!isPermission(after)||isTerminal(before)||isTerminal(after)||before.id!==after.id||before.kind!==after.kind)return false;
 const id=after.card.approvalId,r=id&&id===before.card.approvalId?readRecord(db,id):undefined;
 if(!r||r.state!=='open'||r.thread_id!==thread||r.chat_message_id!==after.id||!r.presented_action)return false;
 if(before.card.undone!==after.card.undone||canonical(resultProjection(before.card))!==canonical(resultProjection(after.card)))return false;
 const presented=JSON.parse(r.presented_action);
 // a question card's questions are what it shows (round 9, Astra r8 High): a Forget re-signs them as it re-signs the display
 // and a skill card's skill request (round 17): each re-signed field is taken only when it IS the open record's presented copy
 const resigned=(['questions','skillRequest'] as const).filter(k=>canonical(before.card[k])!==canonical(after.card[k])&&!!after.card[k]&&typeof after.card[k]==='object'
  &&canonical(presented[k])===canonical(after.card[k]));
 const fixed=(card:any)=>Object.fromEntries(Object.entries(card).filter(([k])=>!(resigned as string[]).includes(k)));
 if(canonical(projection(fixed(before.card),true))!==canonical(projection(fixed(after.card),true)))return false;
 return CARD_DISPLAY_FIELDS.every(k=>presented[k]===after.card[k]);
}
/** assertCardPatch, which also takes a display the decision record re-signed (resignCardDisplay). */
export function assertCardPatchIn(db:DatabaseSync,thread:string,before:any,after:any):void{if(!resignedDisplay(db,thread,before,after))assertCardPatch(before,after);}
export function assertCardAuthorized(db:DatabaseSync,thread:string,message:any,prior?:any):void{
 if(message?.card?.kind==='own-write'){if(!ownWriteCardAuthorized(db,thread,message))throw new CardAuthorizationViolation('writer-card-without-hold');if(prior)assertCardPatch(prior,message);return;}
 if(['secret','mcpSignIn','connector'].includes(message.kind)&&message.card!=null)throw new CardAuthorizationViolation('credential-with-card');
 if(prior){assertCardPatchIn(db,thread,prior,message);return;}
 if(!isPermission(message))return;
 if(invalidSendReceipt(message))throw new CardAuthorizationViolation('card-without-approval');
 if(!message.card.approvalId&&isTerminal(message))return;
 const r=message.card.approvalId&&readRecord(db,message.card.approvalId);
 if(!r||r.thread_id!==thread||r.chat_message_id!==message.id||r.request_id!==message.card.requestRef||r.action_hash!==message.card.actionHash||!signedActionMatches(r,message.card)||(r.state!=='open'&&!isTerminal(message)))throw new CardAuthorizationViolation('card-without-approval');
}
export function canEmit(db:DatabaseSync,thread:string,message:any,patch:boolean):boolean{
 if(message?.card?.kind==='own-write')return ownWriteCardAuthorized(db,thread,message);
 if(['secret','mcpSignIn','connector'].includes(message.kind)&&message.card!=null)return false;
 if(!isPermission(message))return true;
 const id=message.card.approvalId;
 if(!id)return patch && !!db.prepare('SELECT 1 FROM messages WHERE thread_id=? AND id=?').get(thread,message.id) && isTerminal(message);
 const r=readRecord(db,id);
 return !!r&&r.thread_id===thread&&r.chat_message_id===message.id&&(r.state==='open'||isTerminal(message));
}
/** Record first, then same-action row terminalization, used by offline restore/downgrade. */
export function cancelOpenRecords(db:DatabaseSync,label:string):void{
 if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='approval_records'").get())return;
 db.prepare("UPDATE approval_records SET state='cancelled',settled_at=? WHERE state='open'").run(Date.now());
 // An answer that was pending delivery belongs to the former installation.
 // Keep its outcome history, but never replay the old engine permission.
 db.exec("UPDATE approval_records SET delivery='unconfirmed' WHERE state='answered' AND delivery='pending'");
 db.prepare(`UPDATE messages SET json=json_set(json,'$.card.answered',?,'$.card.dismissed',json('true'),'$.card.orphaned',json('true')) WHERE (${cardClassSql('messages')}) AND json_extract(json,'$.card.approvalId') IN(SELECT id FROM approval_records WHERE state='cancelled')`).run(label);
}
/** Backup display redaction cannot rewrite a hash-bound action. Reject a staged
 * archive containing a mail body there; producers must keep it in display data. */
export function assertBackupEmailActions(db:DatabaseSync):void{
 if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='approval_records'").get())return;
 if(db.prepare("SELECT 1 FROM approval_records WHERE coalesce(json_extract(evidence,'$.action.emailSend.draft.text'),'') <> '' OR coalesce(json_extract(presented_action,'$.emailSend.draft.text'),'') <> '' LIMIT 1").get())throw new Error('EMAIL_ACTION_REDACTION_REQUIRED');
}
/** Keep the cached first presentation consistent with its redacted terminal
 * transcript. Display bytes must not remain hidden in the staged record. */
export function refreshBackupEmailPresentations(db:DatabaseSync):void{
 if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='approval_records'").get())return;
 db.exec(`UPDATE approval_records AS R SET presented_action=(SELECT ${projectionSql('M')} FROM messages M WHERE M.thread_id=R.thread_id AND M.id=R.chat_message_id)
 WHERE EXISTS(SELECT 1 FROM messages M WHERE M.thread_id=R.thread_id AND M.id=R.chat_message_id AND CASE WHEN json_valid(M.json) THEN json_type(M.json,'$.card.emailSend') END IS NOT NULL);`);
}
/** Repeated service calls reuse their exact immutable proof without taking
 * the writer. A first persistence attempt shares the serving-thread ceiling;
 * neither a conflict nor contention may widen a stricter caller timeout. */
export function saveContinuationRecord(db:DatabaseSync,key:string,value:string){
 const waitMs=Number(db.prepare('PRAGMA busy_timeout').get()!.timeout);
 let failed=false;
 try{
  setBusy(db,Math.min(waitMs,BACKGROUND_BUSY_MS));
  const existing=readContinuationRecord(db,key);
  if(existing!==undefined){
   if(existing!==value)throw new Error('continuation-conflict');
   return;
  }
  db.prepare('INSERT INTO decision_continuations(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING').run(key,value);
  // Another connection may have established this key after the first read.
  if(readContinuationRecord(db,key)!==value)throw new Error('continuation-conflict');
 }catch(error){failed=true;throw error;}
 finally{
  try{setBusy(db,waitMs);}catch(error){if(!failed)throw error;}
 }
}
export function readContinuationRecord(db:DatabaseSync,key:string):string|undefined{return db.prepare('SELECT value FROM decision_continuations WHERE key=?').get(key)?.value as string|undefined;}
export function deleteContinuationRecord(db:DatabaseSync,key:string){db.prepare('DELETE FROM decision_continuations WHERE key=?').run(key);}
export function recordStats(db:DatabaseSync){const c=cache(db);return {cache:c.size,open:[...c.values()].filter(v=>v.state==='open').length};}

export function failedEngineAnswers(db:DatabaseSync):RecordRow[]{return db.prepare("SELECT * FROM approval_records WHERE state='answered' AND delivery='failed' AND source_kind='engine'").all() as unknown as RecordRow[];}
// A lease survives only as a warning for recovery. No token, arguments or replayable job.
export const phoneLeaseKey=(id:string)=>'phone-lease:'+id;
export function openPhoneLeases(db:DatabaseSync){
 return db.prepare("SELECT key,value FROM decision_continuations WHERE key GLOB 'phone-lease:*'").all()
  .map(row=>({key:String(row.key),id:String(row.key).slice(phoneLeaseKey('').length),threadId:String(row.value)}));
}
export function waitingPhoneApprovals(db:DatabaseSync,label:string):string[]{
 return db.prepare(`SELECT r.id FROM approval_records r JOIN messages m ON m.thread_id=r.thread_id AND m.id=r.chat_message_id
  WHERE r.source_kind='service' AND r.state='answered' AND r.queue_kind='phone'
  AND json_valid(m.json) AND json_extract(m.json,'$.card.answered')=?`).all(label).map(row=>String(row.id));
}
export function pendingEngineAnswers(db:DatabaseSync):RecordRow[]{return db.prepare("SELECT * FROM approval_records WHERE state='answered' AND delivery='pending' AND source_kind='engine'").all() as unknown as RecordRow[];}

/** Lazy historical imports are non-actionable before the INSERT seam. */
export function terminalLegacy(message:any):any {
 if(!isPermission(message)||message.card?.approvalId)return message;
 let card={...message.card,...(!isTerminal(message)?{orphaned:true,answered:'Expired (upgrade)'}:{})};
 if(!isTerminal(message)&&card.emailSend?.draft?.text!==undefined)card={...card,emailSend:{...card.emailSend,draft:{...card.emailSend.draft,text:''}}};
 return {...message,card};
}

export interface QueueDelivery { kind:string; inputHash:string; answerId:string; delivery:'pending'|'accepted'|'failed' }
const queueDeliveryKey=(id:string)=>'queue-answer:'+id;
export function readQueueDelivery(db:DatabaseSync,id:string):QueueDelivery|undefined{const value=readContinuationRecord(db,queueDeliveryKey(id));return value?JSON.parse(value):undefined;}
export function writeQueueDelivery(db:DatabaseSync,id:string,value:QueueDelivery):void{db.prepare('INSERT INTO decision_continuations(key,value) VALUES(?,?),(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(queueDeliveryKey(id),JSON.stringify(value),'queue-required:'+value.kind,'1');}
export function deleteQueueDelivery(db:DatabaseSync,id:string):void{const receipt=readQueueDelivery(db,id);deleteContinuationRecord(db,queueDeliveryKey(id));if(receipt&&!db.prepare("SELECT 1 FROM decision_continuations WHERE key GLOB 'queue-answer:*' AND json_extract(value,'$.kind')=? LIMIT 1").get(receipt.kind))deleteContinuationRecord(db,'queue-required:'+receipt.kind);}
/** The durable queue owns accepted tombstones. Our pending transport receipts
 * leave only after durable acknowledgement, or when that queue no longer waits. */
export function pruneQueueDeliveries(db:DatabaseSync,pending:ReadonlySet<string>):void{for(const row of db.prepare("SELECT key FROM decision_continuations WHERE key GLOB 'queue-answer:*' ORDER BY key LIMIT 500").all())if(!pending.has(String(row.key).slice('queue-answer:'.length)))deleteQueueDelivery(db,String(row.key).slice('queue-answer:'.length));}

export function requiredQueueKinds(db:DatabaseSync):string[]{return db.prepare("SELECT key FROM decision_continuations WHERE key GLOB 'queue-required:*'").all().map(row=>String(row.key).slice('queue-required:'.length));}

export function listSharedPeerContinuations(db:DatabaseSync,after:string,limit:number):string[]{
 return db.prepare(`SELECT key FROM decision_continuations INDEXED BY decision_continuations_shared_peer WHERE ${SHARED_PEER_PREDICATE} AND key > ? ORDER BY key LIMIT ?`).all(after,limit).map(row=>String(row.key));
}
