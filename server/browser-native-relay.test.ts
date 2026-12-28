import { ownedCloseCli } from "./browser-owned-close.ts";
import { it, expect, vi } from "vitest";
import { browserInputEvents, createNativeBrowser } from "./browser-native-relay.ts";
import { acceptBrowserGeneration, expectedStaleBrowserFrame } from "../src/lib/browser-view-state.ts";
it("sends text as ordered native keystrokes without splitting Unicode code points", () => {
  const events = browserInputEvents({type:"input_keyboard",eventType:"char",text:"Hi 🌍"});
  expect(events.map(e=>e.text)).toEqual(["H","i"," ","🌍"]);
  expect(events.every(e=>e.eventType==="keyDown")).toBe(true);
  const press={type:"input_keyboard",eventType:"keyDown",key:"Enter"};expect(browserInputEvents(press)).toEqual([press]);
});
it("plain Cmd+A, C, V, X and Z from a Mac are the Ctrl keys of a browser that runs on Linux or Windows, and stay Cmd on a Mac", () => {
  const press=(key:string,modifiers:number)=>({type:"input_keyboard",eventType:"keyDown",key,modifiers});
  const [ALT,CTRL,META,SHIFT]=[1,2,4,8];
  for (const host of ["linux","win32"] as const) {
    for (const key of ["a","c","v","x","z"]) expect(browserInputEvents(press(key,META),host),`${host} ${key}`).toEqual([press(key,CTRL)]);
    for (const key of ["a","c","v","x","z"]) for (const more of [SHIFT,ALT,CTRL,ALT|SHIFT]) expect(browserInputEvents(press(key,META|more),host),`${host} ${key} with ${more}: another shortcut, sent as it is`).toEqual([press(key,META|more)]);
    expect(browserInputEvents(press("c",CTRL),host)).toEqual([press("c",CTRL)]);
    expect(browserInputEvents(press("w",META),host),"no other key changes its meaning").toEqual([press("w",META)]);
  }
  expect(browserInputEvents(press("c",META),"darwin")).toEqual([press("c",META)]);
});
it("closing an unused relay asks the maintenance CLI once and retains its not-running receipt", async () => {
  const native=createNativeBrowser({command:"/nonexistent/engine-must-not-launch",args:[],env:{AGENT_BROWSER_SOCKET_DIR:"/nonexistent/murage-runtime",AGENT_BROWSER_SESSION:"idle"}});
  const run = vi.spyOn(ownedCloseCli, "run").mockResolvedValue({ code: 0, stdout: JSON.stringify({
    launchId: null, closed: true, path: "not_running", groupExhausted: true, treeExhausted: false, outsideSeen: 0, unconfirmed: null,
  }) });
  try {
    await expect(native.close()).resolves.toBeUndefined(); await expect(native.close()).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
  } finally { run.mockRestore(); }
});
it("never rewinds ownership after delayed status responses",()=>{
  expect(acceptBrowserGeneration(8,7)).toBe(false);expect(acceptBrowserGeneration(8,8)).toBe(true);expect(acceptBrowserGeneration(8,9)).toBe(true);expect(acceptBrowserGeneration(undefined,2)).toBe(true);
});
it("suppresses only the expected stale frame conflict, preserving privacy and auth failures",()=>{
  expect(expectedStaleBrowserFrame(Object.assign(new Error("Browser frame generation is stale"),{status:409}))).toBe(true);
  expect(expectedStaleBrowserFrame(Object.assign(new Error("Browser document requires human review"),{status:409}))).toBe(false);
  expect(expectedStaleBrowserFrame(Object.assign(new Error("Browser frame generation is stale"),{status:401}))).toBe(false);
});

it("close-only recovery refuses a missing ownership record", async () => {
  const recovery = createNativeBrowser({command:"/nonexistent/engine-must-not-launch",args:[],env:{AGENT_BROWSER_SOCKET_DIR:"/nonexistent/murage-runtime",AGENT_BROWSER_SESSION:"idle"}}, { closeOnly: true });
  await expect(recovery.close()).rejects.toThrow('ownership is unconfirmed');
});
