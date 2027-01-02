// SPDX-License-Identifier: AGPL-3.0-or-later
// Conservative AST inventory: a permission presentation/wait needs an earlier
// gate in its lexical execution scope. Unknown sites fail rather than being
// exempted by file name. Transport requests and ordinary input questions are
// listed separately; they are not authority to render a permission card.
import ts from 'typescript';
import {readdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve,relative,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
// The decision core: waitForProducerApproval (narrow-denials.ts) opens every producer wait through ProducerApprovalQueue.open
// -> decide(), so No limits runs the owner's request with no card. Six of the 27 R15G edges wait behind it, each one line:
//   browser-extension-approvals.ts ask: the browser step wait follows waitForProducerApproval at :174.
//   host-computer-consent.ts <callback>: the host computer consent wait follows waitForProducerApproval at :135.
//   image-operations.ts <callback> (this.waiting, :554): the image operation's waiting mark follows waitForProducerApproval at :540.
//   image-operations.ts <callback> (routineCard.opened, :555): the routine card's opened mark follows the same :540 wait.
//   peer-approval.ts <callback>: the peer approval wait follows waitForProducerApproval at :153.
//   publish/publish-ops.ts <callback>: the publish approval wait follows waitForProducerApproval at :348.
// Reviewed edges (MAIN-RULING GG-GUARD G4 (a), R15G): each decided before the site by a name this scan does not know, or not
// a permission ask. One reason per site, keyed file|function|kind|callee#ordinal; a key that no longer matches fails as stale.
const REVIEWED_EDGES=new Map([
 ["server/browser-turn-execution.ts|suspend|wait|this.waiting#1","Hands the browser back for a card already shown: only reached from waitForProducerApproval's presented hook (onBrowserOwnerWait -> approvalWaiting -> suspend)."],
 ["server/email/cards.ts|<callback>|card|host.appendCard#1","Archived-bot fence wrapper: it can only drop a card (returns \"\"); email cards are opened by the producer queue (open -> decide)."],
 ["server/email/send-service.ts|acceptApproval|queue|this.move#1","Runs only when the queue delivers the answer to an existing card (bindAcceptance); asks nothing new."],
 ["server/email/send-service.ts|decide|queue|this.move#1","Restart sync: aligns the row with a card decideWith already opened through ProducerApprovalQueue.open -> decide."],
 ["server/email/send-service.ts|decideWith|queue|this.move#1","Reached only when approvals.open did not run the send; decide() runs an owner No Limits send (NO_LIMITS_OWN_TURN), so no card."],
 ["server/email/send-service.ts|landRefused|queue|this.move#1","Nothing was sent; only a row the owner clicked Send on (ownerSent) goes back to awaiting_owner, a No Limits row retries as prepared."],
 ["server/index.ts|attentionAsked|wait|browserExecutions.waiting#1","Called by approvalAttention.ask for a card already presented; frees this turn's browser while the owner is asked, shows nothing."],
 ["server/index.ts|<callback>|card|store.appendMessage#1","Own-write card: drawn only from a hold ownWriteHolds.create makes when noLimitsAppliesTo(origin, bot) is false (no-limits-origin.ts)."],
 ["server/index.ts|serveVenuePost|queue|holdVenuePost#1","Held venue row written before the decision; a card only when indexService (queue.open -> decide) answers card or question."],
 ["server/memory/authority.ts|<callback>|queue|holdMemoryCandidate#1","Learning hold (external-mail): writes a review reason on the record, no card or wait; kept under No Limits by 5adbba43c."],
 ["server/memory/authority.ts|<callback>|queue|holdMemoryCandidate#2","Learning hold (correction-review) on a candidate that replaces a memory: a review reason, not a permission card (5adbba43c)."],
 ["server/memory/authority.ts|<callback>|queue|holdMemoryCandidate#3","Learning hold when a cited source is not learnable or an owner invitation is invalid: a review reason, not a card (5adbba43c)."],
 ["server/memory/authority.ts|<callback>|queue|holdMemoryCandidate#4","Learning hold (project-budget-reached): the project's grounding budget is used up; a budget hold, not an owner ask."],
 ["server/memory/automatic-learning.ts|activateGroundedMemory|queue|holdMemoryCandidate#1","Background learning hold (correction-review) on an unapproved replacement: a review reason, kept under No Limits by 5adbba43c."],
 ["server/memory/automatic-learning.ts|activateGroundedMemory|queue|holdMemoryCandidate#2","Learning hold (external-mail): 5adbba43c removed the No Limits bypass here on purpose; a review reason, not a card."],
 ["server/memory/automatic-learning.ts|activateGroundedMemory|queue|holdMemoryCandidate#3","Learning hold when ownerLearningRefusal or invitedCanonRefusal says the source is not learnable: a review reason, not a card."],
 ["server/memory/automatic-learning.ts|activateGroundedMemory|queue|holdMemoryCandidate#4","Learning hold when learningWriteDecision is not auto (5adbba43c dropped the No Limits bypass): a review reason, not a card."],
 ["server/memory/automatic-learning.ts|activateGroundedMemory|queue|holdMemoryCandidate#5","Learning hold from the owner's own learning settings (review mode, automatic off, default review): not a permission ask."],
 ["server/memory/routes.ts|<callback>|queue|holdMemoryCandidate#1","Learning hold on a correction proposal; the No Limits request already returned earlier through openMemoryRequest -> decide."],
 ["server/phones/jobs.ts|request|wait|new Promise<approval>#1","The job's result promise waiting for the phone to report back; the permission decision is approvals.open (decide)."],
 ["server/room-shares.ts|askOwnerToShare|queue|db.prepare(\"INSERT INTO room_shares(id,b#1","Draft row inserted after queue.open -> decide(); on run the share runs with no card, otherwise the row is the owner's one share card."],
]);
const gateNames=new Set(['finalDecision','approvalDecision','finalizeNoLimits','autoVerdict','routineTurnApproval','commandFolderVerdict','noLimitsSend','applyRequestedMemory','waitForProducerApproval']);
export function inventory(root,reviewed=REVIEWED_EDGES) {
 const sites=[],errors=[],functions=[];
 const walkFiles=(dir)=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walkFiles(resolve(dir,e.name)):/\.(ts|tsx|mjs|js)$/.test(e.name)&&!/(?:\.test\.|\.spec\.)/.test(e.name)?[resolve(dir,e.name)]:[]);
 const files=['server','shared'].flatMap(dir=>walkFiles(resolve(root,dir)))
  .map(path=>({path,file:relative(root,path).split(sep).join('/')}))
  .filter(({file})=>!file.includes('/testing/'));
 for(const {path,file} of files) {
  const source=ts.createSourceFile(path,readFileSync(path,'utf8'),ts.ScriptTarget.Latest,true);
  const name=node=>node.name?.getText(source)??(ts.isVariableDeclaration(node.parent)?node.parent.name.getText(source):'<callback>');
  const local=[],declarations=[];
  function expanded(node,scope,seen=new Set()) {
   let result=node.getText(source);
   if(seen.size>256)return result;
   function references(part) {
    if(ts.isIdentifier(part)&&!seen.has(part.text)) {
     const scopes=new Set();for(let current=scope;current;current=current.parent)scopes.add(current);
     const declaration=declarations.findLast(d=>d.name===part.text&&(!d.scope||scopes.has(d.scope))&&d.node.getStart()<node.getStart());
     if(declaration?.node.initializer) {seen.add(part.text);result+=' '+expanded(declaration.node.initializer,scope,seen);}
    }
    ts.forEachChild(part,references);
   }
   references(node);return result;
  }
  function visit(node,scope) {
   if(ts.isFunctionLike(node)&&node.body) {scope={node,name:name(node),parent:scope,calls:[],file};local.push(scope);functions.push(scope);}
   if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name))declarations.push({name:node.name.text,node,scope});
   if(ts.isCallExpression(node)&&scope)scope.calls.push(node);
   if(ts.isNewExpression(node)&&node.expression.getText(source)==='Promise'&&node.typeArguments?.some(t=>/^(?:ApprovalState|PeerApprovalOutcome|HostConsentOutcome|BotOutcome)$/.test(t.getText(source))))sites.push({file,line:source.getLineAndCharacterOfPosition(node.getStart()).line+1,kind:'wait',callee:'new Promise<approval>',node,scope});
   if(ts.isCallExpression(node)) {
    const callee=node.expression.getText(source);
    const append=/\b(?:appendMessage|pushMessage|appendCard)$/.test(callee);
    const rawArgs=node.arguments.map(arg=>arg.getText(source)).join(',');
    const statusLine=/\bkind\s*:\s*["'](?:activity|text)["']/.test(rawArgs);
    const args=node.arguments.map(arg=>append&&!statusLine?expanded(arg,scope):arg.getText(source)).join(',');
    const informational=/\blimitOfferCard\s*\(|\banswerAsSend\s*:\s*true|\bintakeGeneralCard\s*\(/.test(args); // missing engine capacity: selection/input, not permission
    const card=append && !informational && (/\bkind\s*:\s*["']options["']/.test(args) && /requestId|\btool\s*:|mcpEnableCard|browserSetup/.test(args) || /appendCard$/.test(callee));
    const wait=/\.(?:waiting|opened)$/.test(callee)&&(/\btrue\b/.test(args)||/routineCard/.test(callee));
    const queue=/\b(?:holdMemoryCandidate|holdVenuePost)\b/.test(callee)
      || /\.move$/.test(callee)&&/state\s*:\s*["']awaiting_owner["']/.test(args)
      || /\.patchBot$/.test(callee)&&/connectedAppAccess/.test(args)&&/requests\s*:\s*\[\.\.\./.test(args)
      || /\.run$/.test(callee)&&/INSERT INTO room_shares/.test(callee);
    if(card||wait||queue)sites.push({file,line:source.getLineAndCharacterOfPosition(node.getStart()).line+1,kind:card?'card':wait?'wait':'queue',callee,node,scope});
   }
   ts.forEachChild(node,child=>visit(child,scope));
  }
  visit(source);
 }
 const byName=new Map(),incoming=new Map();
 let functionId=0;
 for(const fn of functions) {
  const key=fn.file+':'+fn.name;
  byName.set(key,[...(byName.get(key)??[]),fn]);
  fn.id=functionId++;
  for(const call of fn.calls) {
   call.calleeName=call.expression.getText().replace(/^this\./,'');
   const called=fn.file+':'+call.calleeName;
   incoming.set(called,[...(incoming.get(called)??[]),{fn,call}]);
  }
 }
 const mayGate=new Set(functions.filter(fn=>fn.calls.some(call=>gateNames.has(call.calleeName))));
 for(let changed=true;changed;) {
  changed=false;
  for(const fn of functions)if(!mayGate.has(fn)&&fn.calls.some(call=>(byName.get(fn.file+':'+call.calleeName)??[]).some(callee=>mayGate.has(callee)))){mayGate.add(fn);changed=true;}
 }
 const proven=new Set();
 // Only local methods/functions are traversed. An arbitrary same-named method
 // in a different module cannot satisfy an edge.
 function executesBefore(call,before,scope) {
  const contains=node=>before>=node.getStart()&&before<=node.end;
  for(let child=call,parent=call.parent;parent&&parent!==scope.node;child=parent,parent=parent.parent) {
   if(ts.isIfStatement(parent)&&child!==parent.expression&&!contains(child))return false;
   if(ts.isConditionalExpression(parent)&&child!==parent.condition&&!contains(child))return false;
   if(ts.isBinaryExpression(parent)&&[ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)&&child===parent.right&&!contains(child))return false;
   if((ts.isForStatement(parent)||ts.isForOfStatement(parent)||ts.isForInStatement(parent)||ts.isWhileStatement(parent))&&child===parent.statement&&!contains(child))return false;
   if(ts.isTryStatement(parent)&&parent.catchClause&&child===parent.tryBlock&&!contains(child))return false;
  }
  return true;
 }
 function gated(scope,before,seen=new Set()) {
  if(!scope||seen.has(scope))return false;
  const proofKey=scope.id+':'+before;
  if(proven.has(proofKey))return true;
  const yes=()=>{proven.add(proofKey);return true;};
  seen=new Set(seen).add(scope);
  for(const call of scope.calls) {
   if(call.getStart()>=before||!executesBefore(call,before,scope))continue;
   const callee=call.calleeName;
   if(gateNames.has(callee))return yes();
   const candidates=byName.get(scope.file+':'+callee)??[];
   if(candidates.length===1&&mayGate.has(candidates[0])&&gated(candidates[0],Infinity,seen))return yes();
  }
  if(gated(scope.parent,scope.node.getStart(),seen))return yes();
  // Private helpers cannot originate execution. Every call site must carry
  // the gate, including the lexical parent of callback factories.
  if(scope.name === '<callback>' || scope.node.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword))return false;
  const callers=incoming.get(scope.file+':'+scope.name)??[];
  return callers.length>0 && callers.every(({fn,call})=>gated(fn,call.getStart(),seen)) ? yes() : false;
 }
 const ordinals=new Map(),seenReviews=new Set();
 const rows=sites.map(site=>{
  const terminal=functions.filter(fn=>fn.name===site.callee && fn.name==='holdMemoryCandidate');
  const gate=gated(site.scope,site.node.getStart()) || terminal.length===1 && gated(terminal[0],Infinity);
  const row={file:site.file,line:site.line,function:site.scope?.name??'<module>',kind:site.kind,callee:site.callee,gated:gate};
  const stem=`${row.file}|${row.function}|${row.kind}|${row.callee.slice(0,40)}`;
  ordinals.set(stem,(ordinals.get(stem)??0)+1);
  const key=`${stem}#${ordinals.get(stem)}`;
  if(!gate&&reviewed.has(key)) {row.reviewed=reviewed.get(key);seenReviews.add(key);}
  else if(!gate)errors.push(`${row.file}:${row.line} ${row.function}: ungated ${row.kind} [${key}]`);
  return row;
 });
 const scanned=new Set(files.map(({file})=>file));
 for(const key of reviewed.keys())if(scanned.has(key.split('|')[0])&&!seenReviews.has(key))errors.push(`stale reviewed edge: ${key}`);
 return {files:files.length,sites:rows,errors};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
 const report=inventory(resolve(process.argv[2]??'.'));
 if(process.argv[3])writeFileSync(process.argv[3],JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify({sites:report.sites.length,errors:report.errors}));
 if(report.errors.length)process.exitCode=1;
}
