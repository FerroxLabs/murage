// SPDX-License-Identifier: AGPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect,it } from "vitest";
import { BrowserSetupCard } from "./BrowserSetupCard";
import type {Bot,Message} from "@/state/store";
const bot={id:"bot",name:"Mira"} as Bot;
const message={id:"message",role:"bot",kind:"options",at:1,card:{title:"Use your browser?",subtitle:"Your signed-in task",options:[],browserSetup:{requestKey:"key",botId:"bot",threadId:"thread",ownerMessageId:"original"}}} as Message;
it("renders optional owner decision without pretending connected",()=>{const html=renderToStaticMarkup(createElement(BrowserSetupCard,{bot,message}));expect(html).toContain("Set up my browser");expect(html).toContain("Not now");expect(html).toContain("This is optional");expect(html).toContain("Browser to connect");expect(html).toContain('value="brave"');expect(html).toContain("Setup also enables browser tools in this workspace.");expect(html).not.toContain("Connection checked");});
it("accepted card waits for explicit connection check",()=>{const next={...message,card:{...message.card!,browserSetup:{...message.card!.browserSetup!,decision:"accepted" as const}}};const html=renderToStaticMarkup(createElement(BrowserSetupCard,{bot,message:next}));expect(html).toContain("Your task has not restarted");expect(html).toContain("Check connection and continue");expect(html).not.toContain("href=");});
it("declined card preserves original conversation",()=>{const next={...message,card:{...message.card!,browserSetup:{...message.card!.browserSetup!,decision:"declined" as const,resumed:true}}};const html=renderToStaticMarkup(createElement(BrowserSetupCard,{bot,message:next}));expect(html).toContain("You chose not to connect");expect(html).not.toContain("Set up my browser");});
import { BrowserSetupCardView } from "./BrowserSetupCard";
const setup=message.card!.browserSetup!;
const view=(extra:Record<string,unknown>)=>renderToStaticMarkup(createElement(BrowserSetupCardView,{bot,subtitle:"Your signed-in task",setup,profiles:[],profile:"",pending:false,browser:"chrome",error:"",storeUrl:null,extensionBuild:"development",onBrowser:()=>{},onProfile:()=>{},onAct:()=>{},...extra} as any));
it("a release build without a store link still offers Set up for an installed extension",()=>{const html=view({extensionBuild:"release"});expect(html).toContain("If you already have Murage for Chrome installed, set it up here.");expect(html).not.toMatch(/coming|not available|not in the Chrome Web Store/);expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Set up my browser<\/button>/);expect(html).toContain("Set up my browser");expect(html).toContain("Not now");expect(html).not.toContain("href=");expect(html).not.toContain("Add to Chrome");const accepted=view({extensionBuild:"release",setup:{...setup,decision:"accepted"}});expect(accepted).not.toContain("href=");expect(accepted).not.toContain("not in the Chrome Web Store");});
it("a copy without the helper still disables Set up and keeps Not now",()=>{const html=view({extensionBuild:"none"});expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Set up my browser<\/button>/);expect(html).toContain("Not now");});
// B16 (MAIN-RULING :20087, q1026-browserfix r10): in Chrome the listing is a button that opens it in Chrome itself (ChromeStoreButton,
// witnessed in browser-ui-1026.dom.test.ts UI-W6c); was a link = the OS default browser. Edge and Brave keep the link.
it("an accepted card offers the listing when it is public",()=>{const url="https://chromewebstore.google.com/detail/"+"c".repeat(32);const html=view({extensionBuild:"release",storeUrl:url,setup:{...setup,decision:"accepted"}});expect(html).not.toContain(`href="${url}"`);expect(html).toContain('data-action="open-store"');expect(view({extensionBuild:"release",storeUrl:url,browser:"edge",setup:{...setup,decision:"accepted"}})).toContain(`href="${url}"`);expect(html).toContain("Open Chrome Web Store");expect(html).not.toContain("unpacked development extension");expect(html).toContain("Check connection and continue");const offer=view({extensionBuild:"release",storeUrl:url});expect(offer).not.toMatch(/coming|not available|not in the Chrome Web Store|If you already have/);expect(offer).toContain("Set up my browser");});
it("a development build keeps its truthful development line",()=>{const html=view({setup:{...setup,decision:"accepted"}});expect(html).toContain("unpacked development extension");expect(html).not.toContain("href=");expect(html).not.toContain("not published");});
it("a remembered connection names its browser and does not ask which browser again",()=>{
 const remembered={...setup,decision:"accepted" as const,profileId:"profile_a",browser:"brave" as const};
 const waiting=view({setup:remembered});
 expect(waiting).toContain("Brave");expect(waiting).not.toContain("Browser to connect");expect(waiting).toContain("Your task has not restarted");
 const ready=view({setup:remembered,profiles:[{profileId:"profile_a",browser:"chromium"},{profileId:"profile_b",browser:"chromium"}]});
 expect(ready).toContain("connected");expect(ready).not.toContain("Choose a profile");
 // Only a different profile is online: the owner chooses, nothing switches silently.
 const other=view({setup:remembered,profiles:[{profileId:"profile_b",browser:"chromium"}]});
 expect(other).toContain("Browser profile");expect(other).toContain("Choose a profile");
});
it("the offer starts on the browser this bot used before",()=>{const html=renderToStaticMarkup(createElement(BrowserSetupCard,{bot:{...bot,browserExtensionBrowser:"edge"} as Bot,message}));expect(html).toMatch(/<option value="edge" selected="">/);});
it("a remembered card keeps Not now next to Continue; a freshly accepted one does not",()=>{
 const remembered=view({setup:{...setup,decision:"accepted" as const,remembered:true as const,profileId:"profile_a",browser:"brave" as const}});
 expect(remembered).toContain("Not now");expect(remembered).toContain("Check connection and continue");
 expect(view({setup:{...setup,decision:"accepted" as const}})).not.toContain("Not now");
});

it("SABLE-LIVE: a connected profile never shows the Chrome Web Store install copy",()=>{const accepted={...setup,decision:"accepted" as const,remembered:true,profileId:"p1",browser:"chrome" as const};const html=view({extensionBuild:"release",storeUrl:"https://chromewebstore.google.com/detail/x",setup:accepted,profiles:[{profileId:"p1",browser:"chrome"}]});expect(html).not.toContain("Chrome Web Store");expect(html).not.toContain("href=");expect(html).toContain("is connected");const other=view({extensionBuild:"release",storeUrl:"https://chromewebstore.google.com/detail/x",setup:{...setup,decision:"accepted"},profiles:[{profileId:"p2",browser:"chrome"}]});expect(other).not.toContain("Chrome Web Store");const none=view({extensionBuild:"release",storeUrl:"https://chromewebstore.google.com/detail/x",setup:{...setup,decision:"accepted"},profiles:[]});expect(none).toContain("Open Chrome Web Store");});
it('a direct offer works without the extension helper and promises only direct guards',()=>{
 const html=view({extensionBuild:'none',setup:{...setup,browserChoice:{mode:'chrome-direct',baseRevision:0,disclosureKey:'direct',lines:['From now on, your Chrome.']}}});
 expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Use your Chrome<\/button>/);
 expect(html).not.toContain('You choose each site');expect(html).toContain('bot');
});
