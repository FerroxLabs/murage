import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { browserCopy } from '../shared/browser-copy.ts';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
/** Chrome's own remote-debugging switch (DESIGN-BROWSER-1026 3.4 step 3). Opened in Chrome, never printed on screen. */
export const CHROME_DEBUGGING_PAGE='chrome://inspect/#remote-debugging';
/** The longest the owner's button waits for macOS `open` to answer. */
const MAC_OPEN_ANSWER_MS=10_000;
/** Owner-only fixed launch. No command, profile or flag comes from a request; `page` is chosen by the server (the debugging switch
 *  above, or this build's own Chrome Web Store listing), so a page always opens in Chrome itself, never the OS default browser. */
export async function openOwnerChrome(page?: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  let command: string; let args: string[]=[];
  if(platform==='darwin'){command='/usr/bin/open';args=['-a','Google Chrome'];}
  else if(platform==='win32'){
    const candidates=[process.env.LOCALAPPDATA,process.env.PROGRAMFILES,process.env['PROGRAMFILES(X86)']].filter((root):root is string=>!!root).map(root=>join(root,'Google','Chrome','Application','chrome.exe'));
    const found=candidates.find(existsSync);if(!found)throw new Error(browserCopy("browser.server.browser-open-chrome.2"));command=found;
  }else{
    const found=['/usr/bin/google-chrome-stable','/usr/bin/google-chrome'].find(existsSync);if(!found)throw new Error(browserCopy("browser.server.browser-open-chrome.3"));command=found;
  }
  // macOS `open` launches Chrome and exits: non-zero = Chrome is not installed, so it waits for that answer (B16). Chrome itself
  // (Windows, Linux) keeps running, so there the launch is the answer.
  const waitExit=platform==='darwin';
  await new Promise<void>((resolve,reject)=>{const child=spawn(command,[...args,...(page?[page]:[])],withHideInherit({detached:true,stdio:'ignore',windowsHide:true}));child.once('error',reject);
    if(waitExit){
      // An `open` that never ends is closed and answered like a failed one, so the button comes back.
      const late=setTimeout(()=>{child.kill();reject(new Error(browserCopy("browser.server.browser-open-chrome.2")));},MAC_OPEN_ANSWER_MS);
      child.once('error',()=>clearTimeout(late));
      child.once('exit',code=>{clearTimeout(late);if(code===0)resolve();else reject(new Error(browserCopy("browser.server.browser-open-chrome.2")));});
    }
    else child.once('spawn',()=>{child.unref();resolve();});});
}
