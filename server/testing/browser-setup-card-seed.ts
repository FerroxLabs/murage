// SPDX-License-Identifier: AGPL-3.0-or-later
// Bots no longer open browser setup cards (W3r, MAIN-RULING :20076), but cards written before that are still on disk and the owner
// still reads and answers them. Tests seed such a card through the real browser queue and decision records, as 1.0.20 wrote it.
import { readApproval } from '../decision/index.ts';
import { serviceQueue, producerBase, type ServiceAuthority } from '../narrow-denials.ts';
import type { BrowserSetupCardData } from '../../shared/browser-setup-card.ts';
export function seedBrowserSetupCard(authority:ServiceAuthority|undefined,browserSetup:BrowserSetupCardData,reason='This task needs your signed-in page.',turnId?:string):{messageId:string;pending:true}{
  const queue=serviceQueue('browser'),remembered=browserSetup.decision==='accepted'&&browserSetup.remembered;
  const opened=queue.open({authority,ref:browserSetup.requestKey,tool:'request_browser_connection',input:{reason},
    action:{requestId:browserSetup.requestKey,tool:'request_browser_connection',options:remembered?['Check connection and continue','Not now']:['Set up','Not now'],browserSetup},
    view:{title:remembered?'Continue with your browser?':'Use your browser for this task?',subtitle:reason,turnId},base:producerBase(true)});
  const run=queue.executeNow(opened,()=>{throw new Error('a seeded setup card is never answered automatically');});
  if(run.kind==='executed'||run.kind==='refuse')throw new Error(`browser setup card was not shown: ${run.kind}`);
  queue.presentNow(opened,run.ref);
  return {messageId:readApproval(run.ref.approvalId)!.chatMessageId,pending:true};
}
