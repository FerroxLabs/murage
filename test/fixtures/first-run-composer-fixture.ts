// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import googleCalendar from "@/assets/brand/google-calendar.png";
import outlook from "@/assets/brand/outlook.svg";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { act, createElement as h, useEffect } from "react";
import { afterEach, beforeEach, expect, it, onTestFailed, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { OWNER_SEND_QUEUE_MS } from "../../server/db-busy.ts";
import { fixtureOwnerShellSource } from "../../server/testing/owner-shell-fixture.ts";
import { LOCAL_HOSTS } from "../../server/drivers/local-inject.ts";
import { installDOMHarness, mount } from "../../src/testing/dom-harness";
import type { Bot } from "@/state/store";
import { heldForgetStamp } from "@/lib/forget-stamp";
import { jobTitle } from "@/lib/first-run-pending";

vi.mock("@xterm/xterm", () => ({ Terminal: class {
  parser = { registerOscHandler: () => this };
  registerLinkProvider() { return this; }
  open() {} resize() {} dispose() {}
} }));

const openPage = async () => ({ ...await import("@/state/store"), ...await import("@/lib/drafts"), ...await import("@/components/FirstRunChrome"), ...await import("@/components/ChatView"), ...await import("@/components/cloud/EngineSignIns") });
let { StoreProvider, useStore, persistPendingDrafts, forgetSetupView, readSetupView, ChatView, EngineSignIns, EngineSignInsView } = await openPage();

const transport = globalThis.fetch;
const words = "Review the workshop notes";
const key = ["sk", "flux", crypto.randomUUID()].join("-");
const pause = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function waitFor(check: () => unknown) {
  for (let i = 0; i < 180 && !check(); i++) await pause();
}
const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
const cancelLogin = () => [...document.querySelectorAll<HTMLButtonElement>("[data-engine-signin-dialog] button")].find(b => b.textContent?.trim() === "Cancel");
const box = () => document.querySelector<HTMLTextAreaElement>("[data-composer-pill] textarea")!;
const input = () => document.querySelector<HTMLTextAreaElement>("label > textarea")!;
const choice = () => ["is signed out","Uses your Flux credit"].filter(text => document.body.textContent?.includes(text));
const go = () => input()?.parentElement?.nextElementSibling?.querySelector("button");
const click = async (target: HTMLElement | null | undefined) => {
  expect(target, "control on the current card").toBeTruthy();
  await act(async () => target!.click());
};
const goReady = async () => {
  await waitFor(() => go()?.disabled === false);
  expect(go()?.disabled, "the current setup card can send").toBe(false);
  return go();
};
const type = async (field: HTMLTextAreaElement | HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

let testSignal: AbortSignal;
async function waitForReceipt(received: () => unknown) {
  const signal = testSignal;
  while (!await received()) {
    signal.throwIfAborted();
    await pause();
  }
}

let server: VerificationServer;
let headers: Record<string, string>;
let restore: () => void;
let chat: ReturnType<typeof mount>;
let bot: Bot;
/** `local`: this computer's own server still answers while the internet is gone. */
let offline: boolean, local: boolean, lost: boolean, ready: boolean;
let probing = false;
let posts: (string | undefined)[], accepted: (string | undefined)[];
let starts: number, closeLogin: (event: { id: string; reason: string }) => void;
const file = (name: string) => join(server.info.dataDir, name);
// The engine itself is signed in, so the server sees it too.
const signInAs = (account: string) => writeFileSync(file(account), "owner@example.invalid");
const log = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
const request = async (path: string, body?: unknown, method = "POST") => {
  const response = await transport(server.info.url + "/api/" + path, { headers, ...(body === undefined ? {} : { method, body: JSON.stringify(body) }) });
  if (!response.ok) throw new Error(path + " " + response.status + " " + await response.text());
  return response.json() as Promise<any>;
};
/** Another bot than Ember, once a row made one. */
let other: string | undefined;
/** The business job has no field to type into. */
let fieldless = false;
/** The list of AIs on this computer, while it is still on its way to the window. */
let engines: Promise<void> | undefined;
/** This window's event stream has gone quiet: what changes on the server is not heard here. */
let deaf = false;
/** What another window changes after a press, just before the server hears of it. */
let atSwitch: (() => Promise<unknown>) | undefined;
const chief = async () => (await request("bots")).bots.find((b: Bot) => other ? b.id === other : b.chiefOfStaff);
const lines = async () => (await chief()).messages.filter((m: {role:string}) => m.role === "user").map((m: {text:string}) => m.text);
const save = (change: object) => request("flux-connection/mutate", change);

beforeEach(({ signal }) => {
  testSignal = signal;
  restore = installDOMHarness();
  localStorage.clear();
  probing = false;
  offline = local = lost = ready = false;
  other = undefined;
  fieldless = false;
  engines = undefined;
  deaf = false;
  atSwitch = undefined;
  posts = []; accepted = []; starts = 0;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => !offline);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  HTMLElement.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (_: string, work: () => unknown) => work() } });
  vi.spyOn(window, "open").mockReturnValue(null);
  vi.stubGlobal("muragebox", {
    mutateFluxConnection: save,
    fluxSignin: { start: async (change: object) => ({ ok: true, status: await save({ ...change, key }) }), cancel: async () => {} },
    cloudEngineLogin: {
      start: async () => ({ ok: true, id: String(++starts) }), stop: async () => ({ ok: true }),
      onData: () => () => {}, onClosed: (fn: typeof closeLogin) => { closeLogin = fn; return () => {}; },
    },
  });
});
afterEach(async () => {
  chat?.unmount();
  await Promise.resolve(); // Native dialogs close in a microtask while the harness is installed.
  restore();
  document.querySelector('meta[name="murage-home-id"]')?.remove();
  Reflect.deleteProperty(navigator, "locks");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await server?.close();
});

async function authenticate() {
  const proof = await transport(server.info.url + "/api/desktop-secret").then(r => r.json() as Promise<{secret:string}>);
  headers = { "content-type":"application/json", "x-murage-surface":"desktop", "x-murage-surface-secret":proof.secret, "x-murage-start":"jobs" };
}

// Deliver the verification server's real event stream to the mounted store.
class Events {
  controller = new AbortController();
  onopen?: () => void;
  onmessage?: (event: {data:string; lastEventId:string}) => void;
  close() { this.controller.abort(); }
  constructor(path: string) {
    const {signal} = this.controller;
    void transport(new URL(path, server.info.url), {headers, signal}).then(async response => {
      this.onopen?.();
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      let pending = "";
      while (!signal.aborted) {
        const {done, value} = await reader.read();
        if (done) return;
        const blocks = (pending + decoder.decode(value, {stream:true})).split("\n\n");
        pending = blocks.pop()!;
        for (const block of blocks) {
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (data && !deaf) this.onmessage?.({data, lastEventId:/^id: (.*)$/m.exec(block)?.[1] ?? ""});
        }
      }
    }).catch(error => { if (!signal.aborted) throw error; });
  }
}
let openSettings: () => void;
/** The window closes and opens again: everything the page held in memory is gone. */
async function reload() {
  await persistPendingDrafts();
  chat.unmount();
  vi.resetModules();
  ({ StoreProvider, useStore, persistPendingDrafts, forgetSetupView, readSetupView, ChatView, EngineSignIns, EngineSignInsView } = await openPage());
  await show(true);
}
function LiveChat() {
  const {state, dispatch} = useStore();
  openSettings = () => { dispatch({type:"settingsFrame",on:true}); dispatch({type:"toggleAppSettings",open:true}); };
  const live = state.bots.find(b => b.id === bot.id);
  useEffect(() => { if (live) dispatch({type:"select", id:live.id}); }, [live?.id]);
  return live && !live.messagesUnloaded ? h(ChatView, {bot:live}) : null;
}

async function show(live = false) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), server.info.url);
    const path = url.pathname;
    const message = path.endsWith("/messages") && init?.method === "POST";
    if (offline && !local) throw new TypeError("Offline");
    if (path === "/api/instances") await engines;
    if (ready) signInAs("account");
    const sendId = message ? JSON.parse(String(init.body)).sendId as string | undefined : undefined;
    if (message) posts.push(sendId);
    if (path === "/api/setup" && url.searchParams.has("engines") && document.querySelector('meta[name="murage-home-id"]')) return Response.json({ engines:[{id:"verification",status:ready ? "ready" : "signed-out"}] });
    if (path === "/api/cloud/engine-signins") return Response.json({bots:[{id:bot.id,engine:"claudeAgent",signedIn:ready}]});
    if (atSwitch && init?.method && /^\/api\/(routines|setup\/routine)/.test(path)) { const change = atSwitch; atSwitch = undefined; await change(); }
    const response = await transport(url, { ...init, headers });

    if (probing && path === "/api/setup" && !init?.method) {
      const reading = await response.json() as object;
      return Response.json({ ...reading, signedOutAgents: [], nothingCanAnswer: true });
    }
    if (message && response.ok) {
      accepted.push(sendId);
      if (lost) { lost = false; throw new TypeError("Lost response"); }
    }
    return response;
  });
  forgetSetupView();
  await readSetupView(true);
  bot = await chief();
  if (live) {
    (await import("@/lib/live-events")).setDesktopSurfaceSecretForTest(headers["x-murage-surface-secret"]!);
    vi.stubGlobal("EventSource", Events);
  }
  chat = mount(h(StoreProvider, null, live ? h(LiveChat) : h(ChatView, { bot })));
  await waitFor(() => (other || fieldless || input() && !input().disabled) && box() && !box().readOnly);
  if (!other && !fieldless) expect(input(), "first task").toBeTruthy();
  expect(box(), "ordinary composer").toBeTruthy();
}

async function start(job: "brief" | "notes" | "research", engine = "ready") {
  const signedOut = ["out","both","existing"].includes(engine);
  server = await launchVerificationServer(process.env, undefined, { separateHome: true, dumpLog: true, instrumentationSource: `
    const cache = ${JSON.stringify(process.env.MURAGE_FIXTURE_IMPORT_ROOT ? join(process.env.MURAGE_FIXTURE_IMPORT_ROOT, "first-run-code") : null)};
    if (cache) (await import("node:module")).enableCompileCache(cache);
    process.env.MURAGE_MEMCORE = "1";
    process.env.FAKE_CLAUDE_ACCOUNT_FILE = process.env.MURAGE_DATA_DIR + "/account";
    process.env.FAKE_CLAUDE_AUTH = "${signedOut ? "account" : "in"}";
    const dir = process.env.MURAGE_DATA_DIR;
    const fs = await import("node:fs");
    if (${!signedOut} && !fs.existsSync(dir + "/account")) fs.writeFileSync(dir + "/account", "owner@example.invalid");
    if (${["chatgpt","vendor"].includes(engine)}) {
      const { instances } = JSON.parse(fs.readFileSync(dir + "/config.json", "utf8")), home = dir + "/codex";
      if (!instances.codex) {
        fs.mkdirSync(home);
        const claims = Buffer.from(JSON.stringify({sub:"owner"})).toString("base64url");
        fs.writeFileSync(home + "/auth.json", JSON.stringify({tokens:{account_id:"workspace",id_token:"e30." + claims + ".e30"}}));
        if (${engine === "vendor"}) fs.writeFileSync(home + "/config.toml", 'model_provider = "vendor"\\nmodel = "vendor-chat"\\n[model_providers.vendor]\\nname = "Vendor"\\nbase_url = "http://127.0.0.1:9/v1"\\n');
        instances.codex = { driver:"codex", config:{cli:${JSON.stringify(join(process.cwd(),"server/testing/fake-codex-app-server.ts"))}},
          environment:{CODEX_HOME:home,FAKE_CODEX_CALL_LOG:dir + "/codex-calls"} };
        fs.writeFileSync(dir + "/config.json", JSON.stringify({ engineDiscovery:"explicit", instances }));
      }
    }
    if (${engine.startsWith("pi/")}) {
      const { instances } = JSON.parse(fs.readFileSync(dir + "/config.json", "utf8"));
      instances.pi = { driver:"piAgent", displayName:"Pi", config:{cli:${JSON.stringify(join(process.cwd(),"server/testing/fake-pi-cli.ts"))}},
        environment:{ FAKE_PI_MODELS:"${engine.slice(3)}/fixture-chat" } };
      fs.writeFileSync(dir + "/config.json", JSON.stringify({ engineDiscovery:"explicit", instances }));
    }
    // The sign-in check of the plan waits while "slow" is there.
    if (${engine === "existing"}) setInterval(() => {
      const slow = fs.existsSync(dir + "/slow"), gate = process.env.FAKE_CLAUDE_AUTH_GATE;
      if (slow && !gate) { fs.rmSync(dir + "/checked", { force:true }); process.env.FAKE_CLAUDE_AUTH_GATE = dir + "/checked"; }
      if (!slow && gate) { fs.writeFileSync(gate, ""); delete process.env.FAKE_CLAUDE_AUTH_GATE; }
    }, 20).unref();
    if (${engine === "metered"}) process.env.FAKE_CLAUDE_AUTH_METHOD = "api_key";
    if (${engine === "unknown"}) process.env.FAKE_CLAUDE_AUTH_METHOD = "omit";
    if (${engine === "terminal"}) process.env.FAKE_CLAUDE_AUTH = fs.existsSync(dir + "/signed-in") ? "in" : "out";
    if (${engine === "accounts"}) {
      const { instances } = JSON.parse(fs.readFileSync(dir + "/config.json", "utf8"));
      instances.second = { driver:"claudeAgent", displayName:"Second", config:{...instances.verification.config, configDir:dir+"/second"},
        environment:{ FAKE_CLAUDE_AUTH:"account", FAKE_CLAUDE_ACCOUNT_FILE:dir + "/second-account" } };
      fs.writeFileSync(dir + "/config.json", JSON.stringify({ engineDiscovery:"explicit", instances }));
    }
    if (${engine === "calendar"} && fs.existsSync(dir + "/pending")) process.env.FAKE_CLAUDE_AUTH_GATE = dir + "/release";
    if (${engine === "lock"}) {
      process.env.FAKE_CLAUDE_HOLD_MARKER = ${JSON.stringify(words)};
      process.env.FAKE_CLAUDE_HOLD_GATE = dir + "/release";
    }
    if (${engine === "existing"}) {
      process.env.FAKE_CLAUDE_HOLD_MARKER = "Work from the other window";
      process.env.FAKE_CLAUDE_HOLD_GATE = dir + "/release";
    }
    if (${engine === "cursor"}) {
      // The only engine here, and its sign-in check dies without an answer.
      fs.writeFileSync(dir + "/config.json", JSON.stringify({ engineDiscovery:"explicit", instances:{cursor:{
        driver:"cursorAgent", displayName:"Cursor", config:{cli:${JSON.stringify(join(process.cwd(),"server/testing/fake-acp-cli.ts"))}},
        environment:{ FAKE_ACP_AUTH:"crash", FAKE_ACP_MODELS:"auto", FAKE_ACP_RPC_FULL_LOG:dir+"/rpc" }
      }}}));
    }
    if (${["fuigo","forget","both","existing","calendar"].includes(engine)}) {
      process.env.NODE_ENV = "test";
      globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
      const instances = ${engine === "fuigo" || engine === "forget"} ? {} : JSON.parse(fs.readFileSync(dir + "/config.json", "utf8")).instances;
      if (!instances.fuigo) fs.writeFileSync(dir + "/config.json", JSON.stringify({ engineDiscovery:"explicit", instances:{...instances, fuigo:{
        driver:"fuigoAgent", config:{cli:${JSON.stringify(join(process.cwd(),"server/testing/fake-acp-cli.ts"))}},
        environment:{ FAKE_ACP_MODELS:"flux-auto,flux-fast", FAKE_ACP_RPC_FULL_LOG:dir+"/rpc", FAKE_ACP_MCP_READY:"1", FAKE_ACP_MCP_READY_METHOD:"_fuigo/mcp_initialized" }
      }}}));
    }
    ${fixtureOwnerShellSource}
    const localModelOrigins = new Set(${JSON.stringify([...new Set(LOCAL_HOSTS.map(host => new URL(host.baseUrl).origin))])});
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const address = String(url instanceof Request ? url.url : url);
      if (localModelOrigins.has(new URL(address).origin)) throw new TypeError("No local model server in this fixture");
      if (address.startsWith("https://api.openai.com/v1/models")) return Response.json({data:[{id:"gpt-4o",object:"model"}]});
      if (!address.startsWith("https://api.fluxrouter.ai/")) return original(url, init);
      if (address.endsWith("/key/info")) return Response.json({info:{blocked:false}});
      return Response.json({data:[{id:"flux-fast",object:"model"}]});
    };
  ` });
  await authenticate();
  await request("setup");
  await request("setup/skip", {step:"hello"});
  await request("setup/answer", {step:"chat",answer:job});
  if (engine === "pin") {
    const before = await chief();
    await save({ action:"connect", revision:(await request("flux-connection")).revision, key });
    const path = "bots/" + before.id;
    await request(path, {settingsScope:"defaults",modelSelection:{...before.modelSelection,connectionId:"legacy-flux",model:"flux-fast"}}, "PATCH");
    await request(path + "/tasks/" + before.threadId, {modelSelection:before.modelSelection}, "PATCH");
  }
  if (engine === "accounts") {
    const before = await chief();
    await request("bots/" + before.id, {modelSelection:{...before.modelSelection,instanceId:"second"}}, "PATCH");
  }
  if (engine === "both" || engine === "existing" || engine === "calendar") {
    const before = await chief();
    if (before.modelSelection.instanceId !== "verification") {
      const row = (await request("setup?engines=1")).engines.find((e:any) => e.id === "verification");
      await request("bots/" + before.id, {modelSelection:{instanceId:row.id, model:row.model}}, "PATCH");
    }
    if (engine === "existing") await save({action:"connect", revision:(await request("flux-connection")).revision, key});
  }
  await show(["lock","forget","existing"].includes(engine));
}

/** The desktop's own sign-in for an engine on this computer. */
function engineLogin() {
  const login = {closed:(_: {id:string;result:string}) => {}};
  Object.assign(window.muragebox!, { localEngineLogin: {
    preview:async () => ({ok:true,kind:"headless",driverKind:"claudeAgent",label:"Claude",accountRoot:"fixture"}),
    start:async () => ({ok:true,id:"session"}),stop:async () => ({ok:true}),
    onData:() => () => {}, onClosed:(listener:typeof login.closed) => { login.closed=listener; return () => {}; },
  } });
  return login;
}

/** Go on a list with no internet. This computer's server still answers, as it does in the desktop app. */
const list = words + "\nCall tomorrow";
async function goOffline() {
  offline = local = true;
  await type(input(), list);
  await click(go());
}

/** Another bot whose AI is paid from Flux credit. */
async function helperOnFlux() {
  await save({action:"connect", revision:(await request("flux-connection")).revision, key});
  const own = (await chief()).modelSelection;
  const modelSelection = {...own, connectionId:"legacy-flux", model:"flux-fast"};
  return {id:(await request("bots", {name:"Helper", modelSelection})).bot.id as string, own, modelSelection};
}
const payer = () => document.querySelector("[data-routine-payer]")?.textContent;
const onFlux = "Runs on Flux credit.", onPlan = "Runs on Verification fixture subscription.";

/** The business review on its card, and a second paused one of the same name that Flux credit pays for. `heard`: this window hears of what changes next. */
async function twoReviews(heard = true) {
  await start("notes");
  const helper = await helperOnFlux();
  chat.unmount();
  await request("setup/reopen", {step:"flow"});
  await request("setup/answer", {step:"chat",answer:"business"});
  fieldless = true;
  await show(true);
  const on = () => button("Switch the Monday review on");
  await waitFor(() => on()?.disabled === false);
  const [shown] = (await request("routines")).routines;
  const second = (await request("routines", {botId:helper.id,name:shown.name,prompt:shown.prompt,schedule:shown.schedule,enabled:false})).routine;
  await pause(300);
  expect(payer()).toBe(onPlan);
  deaf = !heard;
  const running = async () => (await request("routines")).routines.filter((row:any) => row.enabled).map((row:any) => row.id);
  return {on, helper, shown, second, path:"routines/" + shown.id, running};
}

/** A card right before the press that starts scheduled runs. `bot`: whose AI pays for them. */
const presses = {Yes:"Yes, every day at 8", Resume:"Resume", Switch:"Switch the Monday review on", Save:"Save routine", Undo:"Undo"};
type Press = keyof typeof presses;
async function beforePress(press: Press, gated?: () => Promise<unknown>, engine = "calendar", paused = {}) {
  await start("notes",engine);
  if (gated) {
    // Claude's sign-in answers only while the file "release" is there. What `gated` sets up is there before the window opens.
    chat.unmount();
    writeFileSync(file("pending"), "");
    writeFileSync(file("release"), "");
    await server.restart();
    await authenticate();
    await gated();
    await show();
  }
  const routine = async () => (await request("routines")).routines[0];
  const idle = () => expect.poll(async () => !!(await chief()).busy,{timeout:7000}).toBe(false);
  let pays = bot.id;
  chat.unmount();
  if (press === "Yes" || press === "Resume") {
    await request("setup/reopen", {step:"flow"});
    await request("setup/answer", {step:"chat",answer:"brief"});
    if (press === "Resume") {
      const { routineId } = await request("setup/routine", {template:"brief",time:"08:00",weekdaysOnly:true});
      await request("routines/" + routineId, {enabled:false,...paused}, "PATCH");
    }
    await show(true);
    await click(go());
    await waitFor(() => button(presses.Yes)?.disabled === false);
    if (press === "Resume") await click(button(presses.Yes));
  } else if (press === "Switch") {
    await request("setup/reopen", {step:"flow"});
    await request("setup/answer", {step:"chat",answer:"business"});
    fieldless = true;
    await show(true);
    await waitFor(() => button(presses.Switch)?.disabled === false);
    pays = (await routine()).botId;
  } else {
    await show(true);
    const { kinds } = await import("@/lib/ember-starters");
    const { starterRequest } = await import("@/lib/ember-start");
    await type(box(), starterRequest(kinds[1], kinds[1].points[0]));
    await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})); });
    await waitFor(() => accepted.length && button(presses.Save)?.disabled === false);
    if (press === "Undo") {
      await idle();
      await click(button(presses.Save));
      await waitFor(() => button("Stop"));
      await click(button("Stop"));
    }
  }
  const now = () => button(presses[press]);
  /** The button is there and the card is not busy: a busy card can switch off all its buttons at once. */
  const free = () => now()?.disabled === false && !now()!.closest("fieldset")?.disabled;
  await waitFor(free);
  await idle();
  return {now, free, routine, running:async () => (await request("routines")).routines.filter((row:any) => row.enabled).length,
    pay:(modelSelection: object) => request("bots/" + pays, {settingsScope:"defaults",modelSelection}, "PATCH")};
}
/** Two saved OpenAI keys. Neither was given a name, so both are called OpenAI. */
async function twoKeys() {
  const ids: string[] = [];
  for (const _ of [1,2]) {
    const key = ["sk","proj",crypto.randomUUID().replaceAll("-","")].join("-");
    const { connections } = await request("provider-connections/mutate", {action:"create",preset:"openai",key});
    ids.push(connections.find((row:any) => !row.legacy && !ids.includes(row.id)).id);
    await request(`provider-connections/${ids.at(-1)}/refresh`, {});
  }
  await expect.poll(async () => (await request("provider-connections")).connections.filter((row:any) => !row.legacy && row.state === "catalog-ready").length,{timeout:7000}).toBe(2);
  return ids.map(connectionId => ({instanceId:"fuigo",connectionId,model:"gpt-4o"}));
}
const each = Object.keys(presses) as Press[];

async function handoff(reason: "calendar" | "no-ai" | "paid" | "ready") {
  await type(box(), words);
  // The earlier screens pass the same draft through Go. Keep this witness replayable there.
  const entry = import.meta.glob<typeof import("@/lib/start-connect")>("../../src/lib/start-connect.ts")["../../src/lib/start-connect.ts"];
  if (!entry) return click(go());
  const { startConnect } = await entry();
  await act(async () => startConnect({botId:bot.id, threadId:bot.threadId, text:words, withoutApp:"Make a plan from my list"}, reason));
}

const subscriptions: Record<string,string> = {ChatGPT:"codex",Claude:"claudeAgent",Gemini:"geminiAgent",Grok:"grokAgent"};
const ways = [...Object.keys(subscriptions),"Other","Flux","Paste","Cloud browser","Paired","Google Calendar","Outlook"];

const fluxTurns = () => log(file("rpc")).filter(line => line.includes("session/prompt") && line.includes(words)).length;
const claudeTurns = () => log(server.fixtureDumpLogPath).filter(line => line.includes(words)).length;
const onCard = (label:string) => [...document.querySelectorAll<HTMLButtonElement>("[data-start-connect] button")].find(b => b.textContent?.trim() === label);
const keyField = () => document.querySelector<HTMLInputElement>('[data-start-connect] input[name="flux"]');
const pasteKey = async (value:string) => {
  await waitFor(keyField);
  const form = keyField()!.form!;
  await type(keyField()!,value);
  await click(form.querySelector<HTMLButtonElement>('button[type="submit"]'));
};
/** Flux Router's first answer about a saved key is lost on the way. */
function loseFirstProof() {
  const original = globalThis.fetch;
  let lose = true;
  vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
    const response = await original(input,init);
    if (!lose || !String(input).endsWith("/flux-connection/test")) return response;
    lose = false;
    throw new TypeError("Lost proof");
  });
}
/** Claude as this chat finds it: signed out until `signed.in`. */
function signedOutClaude() {
  const signed = {in:false};
  const original = globalThis.fetch;
  vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
    const response = await original(input,init);
    const path = new URL(String(input),server.info.url).pathname;
    if (signed.in || !["/api/setup","/api/instances"].includes(path) || (path === "/api/setup" && !String(input).includes("engines"))) return response;
    const data = await response.json();
    const row = (data.engines ?? data.instances)?.find((row:any) => (row.id ?? row.instanceId) === "verification");
    if (row?.snapshot) row.snapshot = {...row.snapshot,authenticated:false,billing:undefined};
    else if (row) row.status = "signed-out";
    return Response.json(data);
  });
  return signed;
}

// One way fails, the person presses another, and something they did not press becomes ready meanwhile.
const routes = ["Flux","Paste","Claude","Other"];

/** ChatGPT's sign-in ends well in the terminal of this card. */
async function signInToChatGPT() {
  let closed!: (event:{id:string;result:string}) => void;
  const startLogin = vi.fn(async () => ({ok:true,id:"plan"}));
  Object.assign(window.muragebox!, {localEngineLogin:{
    preview:async () => ({ok:true,kind:"headless",driverKind:"codex",label:"ChatGPT",accountRoot:"fixture"}), start:startLogin,
    stop:async () => ({ok:true}), onData:() => () => {}, onClosed:(fn:typeof closed) => { closed = fn; return () => {}; },
  }});
  await handoff("paid");
  await waitFor(() => onCard("ChatGPT"));
  await click(onCard("ChatGPT"));
  const login = (name:string) => document.querySelector<HTMLButtonElement>(`[data-engine-signin-${name}]`);
  await waitFor(() => login("button"));
  await click(login("button"));
  await waitFor(() => startLogin.mock.calls.length);
  expect(startLogin).toHaveBeenCalledExactlyOnceWith({instanceId:"codex",scoped:true});
  expect(login("open")).toBeNull();
  await act(async () => closed({id:"plan",result:"signed-in"}));
}
const codexTurns = () => log(file("codex-calls")).filter(line => line.endsWith(" turn/start")).length;

const promise = () => ["It starts by itself when I'm connected.","Your job is waiting in the message box."]
  .filter(text => document.querySelector("[data-start-connect]")?.textContent?.includes(text));
const [byItself, forSend] = [["It starts by itself when I'm connected."],["Your job is waiting in the message box."]];

// The chat can run on another AI than its bot. A routine runs on the bot's, so the offer says which before the press.
const unsure = (name: string) => `You reach these models through ${name}. Murage can't tell where they run or who pays.`;

/** The person's press on a plan that is signed in already: the job goes out held to that plan and its account. */
async function pressPlan(atServer: (send: () => Promise<Response>, sendId: string) => Promise<Response>) {
  signInAs("account");
  await request("instances?fresh=1");
  const { heldForgetStamp } = await import("@/lib/forget-stamp");
  const { stamp } = await request("forget-stamp");
  await waitFor(() => heldForgetStamp() === stamp);
  expect(heldForgetStamp()).toBe(stamp);
  const original = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const send = () => original(input, init);
    return new URL(String(input), server.info.url).pathname.endsWith("/messages") && init?.method === "POST"
      ? atServer(send, JSON.parse(String(init.body)).sendId) : send();
  });
  await handoff("paid");
  await waitFor(() => button("Claude"));
  await click(button("Claude"));
  const card = () => [...document.querySelectorAll<HTMLButtonElement>("[data-start-connect=engine] button")].find(b => b.textContent?.trim() === "Send");
  await waitFor(card);
  await click(card());
}
/** From here the server's check of the plan waits until the file is gone. */
const slowCheck = async () => {
  writeFileSync(file("slow"), "");
  await new Promise(resolve => setTimeout(resolve, 200));
  void request("instances?fresh=1").catch(() => { /* the server may end first */ });
  await new Promise(resolve => setTimeout(resolve, 200));
};
const later = () => document.querySelector("[data-start-connect=later]");
const waitingCardSend = () => [...later()?.querySelectorAll("button") ?? []].find(b => b.textContent?.trim() === "Send");
const sendWaiting = () => waitingCardSend()
  ?? document.querySelector<HTMLButtonElement>('[data-composer-pill] button:is([aria-label="Send message"],[aria-label="Queue message"],[aria-label="Send into the running turn"])');
const stopChat = async () => {
  const receipt = await request(`bots/${bot.id}/interrupt`, {threadId:bot.threadId});
  expect(receipt.ok).toBe(true);
  expect(receipt.unconfirmed).not.toBe(true);
  expect(receipt.stopped).not.toBe(false);
};

export function sendCases() {
  it("offline Notes then Forget never reach the chat on reconnect", async () => {
    await start("notes");
    await type(input(), words);
    const press = await goReady();
    const stamp = (await request("forget-stamp")).stamp;
    expect(stamp).toEqual(expect.any(String));
    await waitFor(() => heldForgetStamp() === stamp);
    expect(heldForgetStamp()).toBe(stamp);
    offline = true;
    await click(press);
    await waitFor(() => box().readOnly);
    const held = box().readOnly;
    await request("memory/action", {action:"notes-forget", phrase:words, idempotencyKey:Date.now() + "-notes"});
    expect((await request("forget-stamp")).stamp).not.toBe(stamp);
    offline = false;
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await pause(6000); // Past ordinary delivery’s first retry after a network failure.
    expect({posts, held, released:!box().readOnly, lines:await lines(), draft:box().value})
      .toEqual({posts:[], held:true, released:true, lines:[], draft:words});
  });


  it("signed-out Claude, Back, restart and Connect Google leave the Brief unsent", async () => {
    await start("brief", "out");
    await type(input(), words);
    await click(go());
    await waitFor(() => button("Back"));
    await click(button("Back"));
    await persistPendingDrafts();
    chat.unmount();
    await server.restart();
    await authenticate();
    await show();
    expect(!!button("Connect Google")).toBe(false);
    await click(button("Connect Flux Router"));
    await waitFor(() => button("Connect Google")?.disabled === false);
    await click(button("Connect Google"));
    await waitFor(() => button("Connect your calendar"));
    await click(button("Connect your calendar"));
    await waitFor(() => posts.length || button("Connect by hand") === undefined);
    await pause(500);
    expect((await request("flux-connection")).configured).toBe(true);
    expect({posts, draft:box().value}).toEqual({posts:[], draft:words});
    await type(box(), "");
    await persistPendingDrafts();
    chat.unmount();
    await show();
    expect(input().value).toBe("");
  });


  it("a pasted key is saved by the composer and never reaches Claude or the transcript", async () => {
    await start("notes");
    await type(input(), words + " " + key);
    await click(await goReady());
    await waitFor(() => posts.length || box().value === words);
    await pause(500);
    expect({saved:(await request("flux-connection")).configured, cleaned:box().value === words, posts,
      leaked:JSON.stringify(await lines()).includes(key) || log(server.fixtureDumpLogPath).some(line => line.includes(key))})
      .toEqual({saved:true, cleaned:true, posts:[], leaked:false});
  });


  it("cancelling Cloud login then signing in from Settings cannot send Notes", async () => {
    await start("notes","out");
    document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
    await type(input(), words);
    await click(go());
    const signIn = () => [...document.querySelectorAll("button")].find(b => b.textContent?.startsWith("Sign in to "));
    await waitFor(signIn);
    await click(signIn());
    await waitFor(() => starts === 1);
    await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === "Cancel"));
    await pause(100);
    const settings = mount(h(EngineSignInsView, {homeId:"fixture",busy:false,signIn:{homeId:"fixture",engine:"claudeAgent"},
      botChoices:[],onSignIn:vi.fn(),onChooseBot:vi.fn(),onCloseSignIn:vi.fn()}));
    await waitFor(() => starts === 2);
    expect(starts).toBe(2);
    ready = true;
    await act(async () => closeLogin({id:"2",reason:"done"}));
    settings.unmount();
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await pause(5200);
    expect({posts,draft:box().value}).toEqual({posts:[],draft:words});
  });


  it.each(["browser", "by hand"])("the first Flux key sends once on a fresh keyless Fuigo via %s", async path => {
    await start("notes","fuigo");
    expect(bot.modelSelection.model).toBe("");
    await type(input(), words);
    await click(await goReady());
    await waitFor(() => button("Sign in with Flux Router"));
    if (path === "browser") await click(button("Sign in with Flux Router"));
    else {
      await waitFor(() => button("Connect by hand")?.disabled === false);
      await click(button("Connect by hand"));
      const field = document.querySelector<HTMLInputElement>('input[name="flux-router-key"]')!;
      const connect = () => field.closest("label")?.parentElement?.querySelector("button");
      await type(field, key);
      await waitFor(() => connect()?.disabled === false);
      expect(connect()?.disabled, "the key can be submitted").toBe(false);
      await click(connect());
    }
    const prompts = () => log(file("rpc")).filter(line => line.includes("session/prompt") && line.includes(words));
    await waitForReceipt(() => prompts().length);
    expect((await request("flux-connection")).configured).toBe(true);
    expect({engine:(await chief()).modelSelection.instanceId, lines:await lines(), sends:accepted.length, prompts:prompts().length})
      .toEqual({engine:"fuigo", lines:[words], sends:1, prompts:1});
  });


  it("a lost response locks Go on an empty Brief until the same send is acknowledged", async () => {
    await start("brief");
    lost = true;
    await click(await goReady());
    await waitFor(() => accepted.length && !lost);
    expect(go()?.disabled).toBe(true);
    expect(box().readOnly).toBe(true);
    expect(box().value).toBe(jobTitle("brief"));
    await click(go());
    expect(posts).toHaveLength(1);
    await waitFor(() => accepted.length > 1);
    const title = jobTitle("brief");
    await waitFor(() => log(server.fixtureDumpLogPath).some(line => line.includes(title)));
    expect(accepted.every(Boolean)).toBe(true);
    expect({requests:accepted.length, ids:new Set(accepted).size, lines:await lines(),
      turns:log(server.fixtureDumpLogPath).filter(line => line.includes(title)).length})
      .toEqual({requests:2, ids:1, lines:[title], turns:1});
  });


  it("a database lock cannot offer a false Stop before the ordinary turn starts", async () => {
    await start("notes", "lock");
    const stopButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop this turn"]') ?? button("Stop");
    await type(input(), words);
    const press = await goReady();
    const db = new DatabaseSync(file("messages.db"));
    db.exec("BEGIN IMMEDIATE");
    let stop;
    try {
      await click(press);
      await waitFor(() => posts.length);
      await pause(100);
      expect(posts).toHaveLength(1);
      stop = stopButton();
      if (stop) await click(stop);
    } finally { db.exec("ROLLBACK"); db.close(); }
    await waitFor(() => log(server.fixtureDumpLogPath).some(line => line.includes(words)));
    expect({stop:!!stop, lines:await lines(), turns:log(server.fixtureDumpLogPath).filter(line => line.includes(words)).length})
      .toEqual({stop:false, lines:[words], turns:1});
    await waitFor(stopButton);
    await click(stopButton());
    await waitFor(() => !stopButton());
    expect(stopButton()).toBeFalsy();
    expect((await chief()).busy).toBeFalsy();
  });


  it.each(["ready", "pin"])("research follows the real thread and settles only after acknowledgement, %s", async engine => {
    await start("research",engine);
    const original = globalThis.fetch;
    const reply = Promise.withResolvers<void>();
    const order: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const result = await original(input, init);
      if (String(input).endsWith("/messages") && init?.method === "POST") {
        order.push("accepted");
        await reply.promise;
        order.push("acknowledged");
      }
      if (String(input).endsWith("/setup/answer") && init?.method === "POST") order.push("settled");
      return result;
    });
    await type(input(), words);
    await click(await goReady());
    await waitFor(() => log(server.fixtureDumpLogPath).some(line => line.includes(words)));
    await waitFor(() => order.length);
    expect(order).toEqual(["accepted"]);
    expect((await request("setup")).steps.find((s:any) => s.id === "flow").done).toBe(false);
    expect(button("Take something else off my plate")).toBeUndefined();
    expect(box().value).toBe(words);
    await act(async () => reply.resolve());
    if (engine === "pin") expect((await chief()).modelSelection.connectionId).toBe("legacy-flux");
    expect(log(server.fixtureDumpLogPath).map(line => JSON.parse(line)).filter(row => JSON.stringify(row.prompt).includes(words))
      .map(row => row.env.ANTHROPIC_BASE_URL ?? "own")).toEqual(["own"]);
    await waitFor(() => order.includes("settled") && button("Take something else off my plate"));
    expect(order).toEqual(["accepted", "acknowledged", "settled"]);
    expect((await request("setup")).steps.find((s:any) => s.id === "flow").done).toBe(true);
    const result = button("Take something else off my plate");
    expect(result).toBeDefined();
    expect(result!.parentElement!.textContent).not.toMatch(/local model|this computer|\bhere\b|Flux Router/i);
    expect(await lines()).toEqual([words]);
  });


  it.each(["edit", "cancel", "leave", "forget", "forget without stream"])("a late Flux success cannot send after %s", async path => {
    await start("notes",path === "forget" ? "forget" : "fuigo");
    const login = Promise.withResolvers<void>();
    let opened = false;
    Object.assign(window.muragebox!.fluxSignin!, { start: async (change: object) => {
      opened = true;
      await login.promise;
      return {ok:true,status:await save({...change,key})};
    } });
    await type(input(), words);
    await click(go());
    await waitFor(() => button("Sign in with Flux Router"));
    await click(button("Sign in with Flux Router"));
    await waitFor(() => opened);
    expect(opened).toBe(true);
    if (path.startsWith("forget")) {
      const stamp = (await request("forget-stamp")).stamp;
      const {note} = await request("memory/action", {action:"remember", actionId:crypto.randomUUID(), text:words});
      await request("memory/action", {action:"notes-forget", noteIds:[note.noteId]});
      expect((await request("forget-stamp")).stamp).not.toBe(stamp);
    } else if (path === "edit") {
      await type(box(), "Changed");
      await type(box(), words);
    } else if (path === "cancel") await click(button("Cancel sign-in"));
    else chat.unmount();
    const { openFluxSignin } = await import("@/lib/flux-signin");
    await act(async () => { login.resolve(); await openFluxSignin(); });
    if (path === "leave") await show();
    expect((await request("flux-connection")).configured).toBe(true);
    await pause(500);
    expect({posts, draft:box().value, lines:await lines()}).toEqual({posts:[], draft:words, lines:[]});
  });


  it.each(["signed-in", "stopped", "left"])("the desktop engine login belongs to this card only, %s", async outcome => {
    let closed!: (event: {id:string;result:string}) => void;
    await start("notes", "out");
    Object.assign(window.muragebox!, { localEngineLogin: {
      preview:async () => ({ok:true,kind:"headless",driverKind:"claudeAgent",label:"Claude",accountRoot:"fixture"}),
      start:async () => ({ok:true,id:"session"}),stop:async () => ({ok:true}),
      onData:() => () => {}, onClosed:(listener:typeof closed) => { closed=listener; return () => {}; },
    } });
    await type(input(), words);
    await click(go());
    await waitFor(() => document.querySelector("[data-engine-signin-button]"));
    await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-button]"));
    await waitFor(() => document.querySelector("[data-engine-signin-open]"));
    await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-open]"));
    await act(async () => closed({id:"older",result:"signed-in"}));
    expect(posts).toEqual([]);
    if (outcome === "left") chat.unmount();
    await act(async () => closed({id:"session",result:outcome === "stopped" ? outcome : "signed-in"}));
    if (outcome === "signed-in") await waitFor(() => posts.length);
    await pause(500);
    expect(posts).toEqual(outcome === "signed-in" ? [expect.any(String)] : []);
  });


  it.each([true, false])("a completed Cloud login sends only on confirmed sign-in, confirmed %s", async confirmed => {
    await start("notes","out");
    document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
    await type(input(), words);
    await click(go());
    const signIn = () => [...document.querySelectorAll("button")].find(b => b.textContent?.startsWith("Sign in to "));
    await waitFor(signIn);
    await click(signIn());
    await waitFor(() => starts === 1);
    ready = confirmed;
    await act(async () => closeLogin({id:"1",reason:"done"}));
    if (confirmed) await waitFor(() => posts.length);
    await pause(500);
    expect(posts).toEqual(confirmed ? [expect.any(String)] : []);
    if (!confirmed) expect(box().value).toBe(words);
  });


  it("a refused research send leaves the step open and the question editable", async () => {
    await start("research");
    const original = globalThis.fetch;
    const refused = vi.fn(() => Response.json({error:"Refused"}, {status:400}));
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/messages") && init?.method === "POST"
        ? Promise.resolve(refused()) : original(input, init));
    await type(input(), words);
    await click(go());
    await pause(500);
    expect(refused).toHaveBeenCalledOnce();
    expect((await request("setup")).steps.find((s:any) => s.id === "flow").done).toBe(false);
    expect(box().value).toBe(words);
    expect(box().readOnly).toBe(false);
    expect(await lines()).toEqual([]);
  });



  it("a Flux key with no proof cannot deliver on a later reconnect", async () => {
    await start("notes","fuigo");
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/flux-connection/test") ? Promise.resolve(Response.json({})) : original(input, init));
    await type(input(), words);
    await click(go());
    await waitFor(() => button("Sign in with Flux Router"));
    await click(button("Sign in with Flux Router"));
    const { openFluxSignin } = await import("@/lib/flux-signin");
    await act(async () => { await openFluxSignin(); });
    expect((await request("flux-connection")).configured).toBe(true);
    vi.stubGlobal("fetch", original);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await pause(500);
    expect({posts, draft:box().value}).toEqual({posts:[], draft:words});
  });


  it.each(["browser", "by hand", "existing"])("signed-out Claude delivers Notes once through Flux via %s", async path => {
    await start("notes", path === "existing" ? "existing" : "both");
    expect(bot.modelSelection.instanceId).toBe("verification");
    engineLogin();
    const revision = (await request("flux-connection")).revision;
    await type(input(), words);
    await click(go());
    const signin = () => button("Sign in with Flux Router");
    const instead = () => button("Use Flux Router instead");
    await waitFor(() => signin() || instead() || posts.length);
    const offered = !!signin() || !!button("Connect by hand") || !!instead();
    if (path === "existing") {
      await pause(500);
      expect({posts, engine:(await chief()).modelSelection.instanceId, says:choice(), signIn:!!document.querySelector("[data-engine-signin-button]")})
        .toEqual({posts:[], engine:"verification", says:["is signed out","Uses your Flux credit"], signIn:true});
      await click(instead());
    }
    if (path === "browser") await click(signin());
    if (path === "by hand") {
      await click(button("Connect by hand"));
      await type(document.querySelector<HTMLInputElement>('input[name="flux-router-key"]')!, key);
      await click(button("Connect"));
    }
    const turns = () => log(file("rpc")).filter(line => line.includes("session/prompt") && line.includes(words));
    await waitForReceipt(() => turns().length);
    const status = await request("flux-connection");
    expect(status.configured).toBe(true);
    const selected = (await chief()).modelSelection;
    expect({offered, replaced:status.revision !== revision, engine:selected.instanceId, model:selected.model,
      sends:accepted.length, lines:await lines(), turns:turns().length, native:log(server.fixtureDumpLogPath).some(line => line.includes(words))})
      .toEqual({offered:true, replaced:path !== "existing", engine:"fuigo", model:"flux-auto",
        sends:1, lines:[words], turns:1, native:false});
  });


  it.each(["sign in again", "back"])("signed-out Claude with a saved Flux key never pays with Flux after %s", async path => {
    await start("notes", "existing");
    const login = engineLogin();
    await type(input(), words);
    await click(go());
    await waitFor(() => button("Use Flux Router instead") || posts.length);
    if (path === "back") {
      await click(button("Back"));
      signInAs("account");
      await act(async () => { window.dispatchEvent(new Event("focus")); });
    } else {
      await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-button]"));
      await waitFor(() => document.querySelector("[data-engine-signin-open]"));
      await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-open]"));
      signInAs("account");
      await act(async () => login.closed({id:"session",result:"signed-in"}));
      await waitFor(claudeTurns);
    }
    await pause(900);
    expect({engine:(await chief()).modelSelection.instanceId, flux:fluxTurns(), claude:claudeTurns() > 0, sends:accepted.length, lines:await lines()})
      .toEqual({engine:"verification", flux:0, claude:path !== "back", sends:path === "back" ? 0 : 1, lines:path === "back" ? [] : [words]});
  });


  it("paired Cloud sign-in says where the unsent draft is", async () => {
    await start("notes","out");
    document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
    const requestSignIn = vi.fn(async () => {});
    vi.stubGlobal("muragecloud", {requestSignIn});
    await type(input(), words);
    await click(go());
    const signIn = () => [...document.querySelectorAll("button")].find(b => b.textContent?.startsWith("Sign in to "));
    await waitFor(signIn);
    await click(signIn());
    expect(requestSignIn).toHaveBeenCalledWith({bot:bot.id,engine:"claudeAgent"});
    ready = true;
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await pause(500);
    expect({posts,draft:box().value,notice:/still in the message box/i.test(document.body.textContent ?? "")})
      .toEqual({posts:[],draft:words,notice:true});
  });


  it("Sort without AI releases offline Notes and cancels delivery on reconnect", async () => {
    await start("notes");
    const list = words + "\nCall tomorrow";
    offline = true;
    await type(input(), list);
    await click(go());
    await waitFor(() => box().readOnly);
    expect(box().readOnly).toBe(true);
    await click(button("Sort without AI"));
    await pause(200);
    const sorted = !!document.body.textContent?.includes("Not sorted, left as written");
    offline = false;
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await pause(6000);
    expect({sorted,posts,lines:await lines(),editable:!box().readOnly,draft:box().value})
      .toEqual({sorted:true,posts:[],lines:[],editable:true,draft:list});
  });


  it.each(["nothing","model","engine","account","who pays is unknown"])("Go without internet sends the list later only on the AI it was pressed for, changed: %s", async change => {
    await start("notes", change === "who pays is unknown" ? "unknown" : "existing");
    signInAs("account");
    await request("instances?fresh=1");
    const flux = {instanceId:(await request("instances")).instances.find((row:any) => row.driverKind === "fuigoAgent")?.instanceId, model:"flux-fast"};
    const path = "bots/" + bot.id;
    if (change === "account") await request(path, {modelSelection:flux}, "PATCH");
    await act(async () => { forgetSetupView(); await readSetupView(true); });
    await pause(300);
    await goOffline();
    await waitFor(() => box().readOnly);
    await pause(300);
    expect({waiting:box().readOnly, posts}).toEqual({waiting:true, posts:[]});
    if (change === "model") await request(path, {modelSelection:{...(await chief()).modelSelection,model:"claude-opus-5"}}, "PATCH");
    if (change === "engine") await request(path, {modelSelection:flux}, "PATCH");
    if (change === "account") await save({action:"replace",revision:(await request("flux-connection")).revision,key:["sk","flux",crypto.randomUUID()].join("-")});
    await pause(500);
    offline = false;
    await act(async () => { window.dispatchEvent(new Event("online")); });
    if (change === "nothing") await waitFor(() => accepted.length);
    else await pause(1500);
    expect({sends:accepted.length, lines:await lines(), draft:box().value, editable:!box().readOnly})
      .toEqual(change === "nothing" ? {sends:1,lines:[list],draft:"",editable:true} : {sends:0,lines:[],draft:list,editable:true});
  });


  it("Go without internet does not wait on a model that runs on this computer", async () => {
    await start("notes", "existing");
    signInAs("account");
    await request("instances?fresh=1");
    await request("bots/" + bot.id, {modelSelection:{instanceId:"verification",model:"ollama::fixture-chat"}}, "PATCH");
    await act(async () => { forgetSetupView(); await readSetupView(true); });
    await pause(300);
    await goOffline();
    await waitForReceipt(async () => (await lines()).includes(list));
    expect({posts:posts.length, lines:await lines()}).toEqual({posts:1, lines:[list]});
  });
}

export function routineCases() {
  it("a paused Brief accepted again says it is paused, and Resume switches it on", async () => {
    await start("brief");
    const brief = async () => (await request("routines")).routines[0];
    const offer = () => button("Yes, every day at 8");
    await click(go());
    await waitFor(() => offer()?.disabled === false);
    await click(offer());
    await waitFor(() => document.body.textContent?.includes("Morning brief saved"));
    await request("routines/" + (await brief()).id, {enabled:false}, "PATCH");
    chat.unmount();
    await request("setup/reopen", {step:"flow"});
    await request("setup/answer", {step:"chat",answer:"brief"});
    await show();
    await click(go());
    await waitFor(() => offer()?.disabled === false);
    await click(offer());
    await waitFor(() => button("Resume") || document.body.textContent?.includes("Morning brief saved"));
    const says = () => document.querySelector("[data-routine-payer]")?.parentElement?.textContent ?? document.body.textContent ?? "";
    expect({promises:/Next run|building now/.test(says()), paused:says().includes("is paused"), on:(await brief()).enabled})
      .toEqual({promises:false, paused:true, on:false});
    await click(button("Resume"));
    await waitFor(() => !button("Resume"));
    expect({promises:says().includes("Next run"), building:says().includes("building now"), on:(await brief()).enabled})
      .toEqual({promises:true, building:false, on:true});
  });


  it("Resume on a paused Brief names who pays for the bot it runs on now, and follows a change while the card is open", async () => {
    await start("brief");
    const brief = async () => (await request("routines")).routines[0];
    const offer = () => button("Yes, every day at 8");
    // Saved before this chat has any answer: a window without heights mounts only its last rows, and the card is the first.
    await request("setup/routine", {template:"brief",time:"08:00",weekdaysOnly:true});
    const helper = await helperOnFlux(), ember = bot.id, path = "routines/" + (await brief()).id;
    await request(path, {botId:helper.id, enabled:false}, "PATCH");
    chat.unmount();
    await show(true);
    await click(go());
    await waitFor(() => offer()?.disabled === false);
    await click(offer());
    await waitFor(() => button("Resume")?.disabled === false);
    expect(payer()).toBe(onFlux);
    const room = (await request("groups", {name:"Launch room", memberIds:[ember,helper.id], setup:{bulletin:"",defaultResponder:{kind:"member",botId:ember}}})).group;
    const seen = [payer()];
    const change = async (to: string, body: object, says: string | RegExp) => {
      await request(to, body, "PATCH");
      await waitFor(() => typeof says === "string" ? payer() === says : says.test(payer() ?? ""));
      seen.push(payer());
    };
    await change(path, {botId:ember}, onPlan);
    await change(path, {botId:helper.id}, onFlux);
    await change("bots/" + helper.id, {modelSelection:helper.own}, onPlan);
    await change("bots/" + helper.id, {modelSelection:helper.modelSelection}, onFlux);
    await change(path, {runOn:"cloud"}, /can't tell/);
    await change(path, {runOn:"ember"}, onFlux);
    await change(path, {target:"room-goal",groupId:room.id}, /Launch room.*can't tell/);
    await change(path, {target:"bot",groupId:null}, onFlux);
    expect({seen:seen.map(line => /can't tell/.test(line ?? "") ? "can't tell" : line), on:(await brief()).enabled})
      .toEqual({seen:[onFlux,onPlan,onFlux,onPlan,onFlux,"can't tell",onFlux,"can't tell",onFlux], on:false});
    await click(button("Resume"));
    await waitFor(() => !button("Resume"));
    expect(await brief()).toMatchObject({enabled:true, botId:helper.id});
  });


  it("switching on the business review names who pays for the bot it runs on", async () => {
    await start("notes");
    const helper = await helperOnFlux();
    chat.unmount();
    await request("setup/reopen", {step:"flow"});
    await request("setup/answer", {step:"chat",answer:"business"});
    fieldless = true;
    await show(true);
    const on = () => button("Switch the Monday review on");
    await waitFor(on);
    await waitFor(() => on()?.disabled === false);
    const [review] = (await request("routines")).routines, first = payer();
    expect(review.enabled).toBe(false);
    await request("routines/" + review.id, {botId:helper.id}, "PATCH");
    await waitFor(() => payer() === onFlux);
    expect([first, payer()]).toEqual([onPlan, onFlux]);
    await click(on());
    await waitFor(() => !on());
    expect((await request("routines")).routines).toMatchObject([{id:review.id, enabled:true, botId:helper.id}]);
  });


  it("of two paused reviews with one name, the card keeps to the one it shows when that is renamed", async () => {
    const {on, shown, path, running} = await twoReviews();
    await request(path, {name:"Monday numbers"}, "PATCH");
    await waitFor(() => document.body.textContent?.includes("Monday numbers, "));
    const renamed = document.body.textContent?.includes("Monday numbers, "), line = payer();
    await click(on());
    await waitFor(() => !on());
    expect({renamed, line, running:await running()}).toEqual({renamed:true, line:onPlan, running:[shown.id]});
  });


  it.each([true,false])("a review deleted while its card is open leaves nothing to switch on, not another of its name, heard %s", async heard => {
    const {on, path, running} = await twoReviews(heard);
    await request(path, {}, "DELETE");
    if (heard) await waitFor(() => !on());
    else await click(on());
    await waitFor(() => !on());
    if (on() && !on()!.disabled) await click(on());
    await pause(300);
    expect({offered:!!on(), says:document.querySelector("[data-routine-payer]")?.textContent, promised:document.body.textContent?.includes("On. It runs"), running:await running()})
      .toEqual({offered:false, says:undefined, promised:false, running:[]});
  });


  it.each(["bot","AI of its bot"])("a review whose payer changed unheard is not switched on, and the card names the new one: %s", async what => {
    const {on, helper, shown, path, running} = await twoReviews(false);
    if (what === "bot") await request(path, {botId:helper.id}, "PATCH");
    else await request("bots/" + shown.botId, {modelSelection:helper.modelSelection}, "PATCH");
    await click(on());
    await waitFor(() => payer() === onFlux || !on());
    await waitFor(() => on()?.disabled === false);
    expect({payer:payer(), running:await running()}).toEqual({payer:onFlux, running:[]});
    await click(on());
    await waitFor(() => !on());
    expect(await running()).toEqual([shown.id]);
  });


  it.each([true,false])("a paused Brief deleted while its card is open is offered anew and never said to be saved, heard %s", async heard => {
    await start("brief");
    const offer = () => button("Yes, every day at 8");
    await request("setup/routine", {template:"brief",time:"08:00",weekdaysOnly:true});
    const [brief] = (await request("routines")).routines;
    await request("routines/" + brief.id, {enabled:false}, "PATCH");
    chat.unmount();
    await show(true);
    await click(go());
    await waitFor(() => offer()?.disabled === false);
    await click(offer());
    await waitFor(() => button("Resume")?.disabled === false);
    deaf = !heard;
    await request("routines/" + brief.id, {}, "DELETE");
    if (!heard) await click(button("Resume"));
    await waitFor(() => !button("Resume"));
    await pause(300);
    expect({resume:!!button("Resume"), offered:!!offer(), saved:document.body.textContent?.includes("Morning brief saved"), left:(await request("routines")).routines.length})
      .toEqual({resume:false, offered:true, saved:false, left:0});
  });


  it.each(["Yes","Resume"])("a Brief whose payer changed unheard is not switched on by %s, and the card names the new one", async press => {
    await start("brief");
    const offer = () => button("Yes, every day at 8");
    const helper = await helperOnFlux();
    const running = async () => (await request("routines")).routines.filter((row:any) => row.enabled).length;
    if (press === "Resume") {
      const { routineId } = await request("setup/routine", {template:"brief",time:"08:00",weekdaysOnly:true});
      await request("routines/" + routineId, {enabled:false}, "PATCH");
    }
    chat.unmount();
    await show(true);
    await click(go());
    await waitFor(() => offer()?.disabled === false);
    if (press === "Resume") { await click(offer()); await waitFor(() => button("Resume")?.disabled === false); }
    const pressed = () => press === "Resume" ? button("Resume") : offer();
    expect(payer()).toBe(onPlan);
    await expect.poll(async () => !!(await chief()).busy,{timeout:7000}).toBe(false);
    deaf = true;
    await request("bots/" + bot.id, {settingsScope:"defaults",modelSelection:helper.modelSelection}, "PATCH");
    await click(pressed());
    await waitFor(() => payer() === onFlux || !pressed());
    await waitFor(() => pressed()?.disabled === false);
    expect({payer:payer(), running:await running()}).toEqual({payer:onFlux, running:0});
    await click(pressed());
    await expect.poll(running,{timeout:7000}).toBe(1);
  });


  it("a routine of a first answer is saved and switched on again only for the payer on its card", async () => {
    await start("notes");
    const helper = await helperOnFlux(), path = "bots/" + bot.id;
    chat.unmount();
    await show(true);
    const { kinds } = await import("@/lib/ember-starters");
    const { starterRequest } = await import("@/lib/ember-start");
    await type(box(), starterRequest(kinds[1], kinds[1].points[0]));
    await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})); });
    await waitFor(() => accepted.length && button("Save routine")?.disabled === false);
    await expect.poll(async () => !!(await chief()).busy,{timeout:7000}).toBe(false);
    const running = async () => (await request("routines")).routines.map((row:any) => row.enabled);
    const pays = async (modelSelection: object, press: string, before: boolean[], after: boolean[]) => {
      const line = payer();
      deaf = true;
      await request(path, {settingsScope:"defaults",modelSelection}, "PATCH");
      await click(button(press));
      await waitFor(() => payer() !== line);
      await pause(300);
      expect({changed:payer() !== line, running:await running()}).toEqual({changed:true, running:before});
      deaf = false;
      // The card is busy, all its buttons at once, until it has read who pays again.
      await waitFor(() => button(press)?.disabled === false && !button(press)!.closest("fieldset")?.disabled);
      await click(button(press));
      await expect.poll(running,{timeout:7000}).toEqual(after);
    };
    await pays(helper.modelSelection, "Save routine", [], [true]);
    await waitFor(() => button("Stop"));
    await click(button("Stop"));
    await waitFor(() => button("Undo")?.disabled === false);
    expect(await running()).toEqual([false]);
    await pays(helper.own, "Undo", [false], [true]);
  });
}

export function routineReviewCases() {
  it.each(each.flatMap(press => ["before the press","between press and switch"].map(when => [press, when] as const)))
  ("of two OpenAI keys without names, %s starts nothing on the one that came %s", async (press, when) => {
    const {now, free, pay, running} = await beforePress(press);
    const [first, second] = await twoKeys();
    await pay(first!);
    await waitFor(() => /OpenAI/.test(payer() ?? "") && free());
    const shown = payer();
    await pause(300);
    deaf = true;
    if (when === "before the press") await pay(second!);
    else atSwitch = () => pay(second!);
    await click(now());
    await pause(700);
    await waitFor(free);
    expect({running:await running(), offered:!!now(), payer:payer()}).toEqual({running:0, offered:true, payer:shown});
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it.each(each)("signed in to another Claude account without this window hearing of it, %s starts nothing until it is pressed again", async press => {
    const {now, free, running} = await beforePress(press);
    writeFileSync(file("account"), "other@example.invalid");
    await click(now());
    await pause(700);
    await waitFor(free);
    expect({running:await running(), offered:!!now()}).toEqual({running:0, offered:true});
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it.each([true,false])("a Monday review set to every 15 minutes is shown and switched on as that, heard %s", async heard => {
    const {now, routine, running} = await beforePress("Switch");
    deaf = !heard;
    const says = () => document.body.textContent ?? "";
    await request("routines/" + (await routine()).id, {name:"Fresh numbers",schedule:{type:"interval",everyMinutes:15,anchorAt:Date.now()}}, "PATCH");
    if (!heard) await click(now());
    await waitFor(() => says().includes("Every 15 minutes") && button("Resume")?.disabled === false);
    expect({name:says().includes("Fresh numbers, "), true:says().includes("Every 15 minutes"), monday:!!now() || says().includes("Mondays at"), running:await running()})
      .toEqual({name:true, true:true, monday:false, running:0});
    await click(button("Resume"));
    await expect.poll(running,{timeout:7000}).toBe(1);
    await waitFor(() => !button("Resume"));
    expect({monday:says().includes("It runs on Monday"), type:(await routine()).schedule.type}).toEqual({monday:false, type:"interval"});
  }, 60_000);


  it.each(["Resume","Undo"] as const)("a paused routine moved to 6:15 unheard is not switched on by %s before the card says so", async press => {
    const {now, free, routine, running} = await beforePress(press);
    const says = () => document.body.textContent ?? "", {id, schedule} = await routine();
    const before = says().includes("8:00");
    deaf = true;
    await request("routines/" + id, {schedule:{...schedule,time:"06:15"}}, "PATCH");
    await click(now());
    await pause(700);
    await waitFor(free);
    expect({running:await running(), before, said:says().includes("6:15")}).toEqual({running:0, before:true, said:true});
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it.each([["Yes","payer"],["Resume","payer"],["Resume","time"],["Save","payer"],["Yes","nothing"],["Resume","nothing"],["Save","nothing"]] as const)
  ("while the server still reads the sign-in for %s, what changes counts: %s", async (press, what) => {
    let other: object | undefined;
    const {now, free, pay, routine, running} = await beforePress(press, async () => { [other] = await twoKeys(); });
    deaf = true;
    rmSync(file("release"));
    await click(now());
    await pause(1500);
    const waiting = !free();
    if (what === "payer") await pay(other!);
    if (what === "time") { const {id, schedule} = await routine(); await request("routines/" + id, {schedule:{...schedule,time:"06:15"}}, "PATCH"); }
    writeFileSync(file("release"), "");
    if (what === "nothing") {
      await expect.poll(running,{timeout:7000}).toBe(1);
      return expect(waiting).toBe(true);
    }
    await waitFor(free);
    const said = document.body.textContent?.includes("6:15") ? "time" : /OpenAI/.test(payer() ?? "") ? "payer" : "";
    expect({waiting, running:await running(), said}).toEqual({waiting:true, running:0, said:what});
  }, 60_000);


  it.each([...each.map(press => ["Claude",press] as const), ["Codex","Resume"], ["Codex","Undo"]] as const)
  ("Flux Fast through %s: when the Flux key is another one unheard, %s starts nothing until it is pressed again", async (engine, press) => {
    // Saved before the window opens: a key saved while it is open makes it read its engines again, and that alone can cost a press.
    const {now, free, pay, running} = await beforePress(press, async () => save({action:"connect", revision:(await request("flux-connection")).revision, key}), "chatgpt");
    await pay(engine === "Claude" ? {instanceId:"verification",model:"flux-fast"} : {instanceId:"codex",model:"flux::flux-fast"});
    await waitFor(() => payer() === onFlux && free());
    const shown = payer();
    await pause(300);
    deaf = true;
    await save({action:"replace", revision:(await request("flux-connection")).revision, key:key + "b"});
    await click(now());
    await pause(700);
    await waitFor(free);
    expect({shown, running:await running(), offered:!!now()}).toEqual({shown:onFlux, running:0, offered:true});
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it.each([["Resume","its lead pays with another key"],["Resume","another member pays with another key"],["Resume","one more member"],["Resume","nothing"],
    ["Switch","its lead pays with another key"],["Undo","its lead pays with another key"]] as const)
  ("a paused routine of a room: %s after a change unheard, %s", async (press, what) => {
    const {now, free, pay, routine, running} = await beforePress(press);
    const [first, second] = await twoKeys();
    const {id, botId} = await routine();
    const own = (await chief()).modelSelection;
    const helper = async (name: string, modelSelection: object) => (await request("bots", {name, modelSelection})).bot.id as string;
    // With nothing changed, one member pays by its engine's own sign-in, which its lead does not use.
    const member = await helper("Helper", what === "nothing" ? own : first!), spare = await helper("Spare", first!);
    const room = (await request("groups", {name:"Launch room", memberIds:[botId,member], setup:{bulletin:"",defaultResponder:{kind:"member",botId}}})).group;
    await pay(first!);
    await request("routines/" + id, {target:"room-goal",groupId:room.id}, "PATCH");
    await waitFor(() => payer()?.includes("Launch room") && free());
    const shown = payer();
    await pause(300);
    deaf = true;
    if (what === "its lead pays with another key") await pay(second!);
    if (what === "another member pays with another key") await request("bots/" + member, {settingsScope:"defaults",modelSelection:second}, "PATCH");
    if (what === "one more member") await request("groups/" + room.id, {memberIds:[botId,member,spare]}, "PATCH");
    await click(now());
    if (what !== "nothing") {
      await pause(700);
      await waitFor(free);
      expect({room:shown?.includes("Launch room"), running:await running(), offered:!!now()}).toEqual({room:true, running:0, offered:true});
      await click(now());
    }
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it.each([["backup","heard"],["backup","unheard"],["folder","heard"],["folder","unheard"]] as const)
  ("a %s taken away from the bot, %s, does not keep Resume from starting", async (what, when) => {
    const {now, free, pay, running} = await beforePress("Resume");
    const own = (await chief()).modelSelection, [saved] = await twoKeys(), path = "bots/" + bot.id;
    if (what === "backup") {
      await pay(saved!);
      await request(path + "/limit-backup", {selection:own,routines:true}, "PUT");
      await waitFor(() => /at its limit/.test(payer() ?? "") && free());
    } else {
      mkdirSync(file("folder"));
      await request(path, {cwd:file("folder")}, "PATCH");
    }
    await waitFor(() => /at its limit|can't tell/.test(payer() ?? "") && free());
    const shown = payer();
    await pause(300);
    deaf = when === "unheard";
    if (what === "backup") await transport(server.info.url + "/api/" + path + "/limit-backup", {method:"DELETE",headers});
    else await request(path, {cwd:null}, "PATCH");
    if (when === "heard") await waitFor(() => !/at its limit|can't tell/.test(payer() ?? ""));
    else {
      await click(now());
      await pause(700);
      await waitFor(free);
      expect(await running()).toBe(0);
    }
    expect({before:/at its limit|can't tell/.test(shown ?? ""), after:/at its limit|can't tell/.test(payer() ?? "")}).toEqual({before:true, after:false});
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it.each([
    ["wider approvals", {permissionMode:"ask"}, {permissionMode:"auto"}, false],
    ["stricter approvals", {permissionMode:"auto"}, {permissionMode:"ask"}, true],
    ["longer run", {timeoutMinutes:10}, {timeoutMinutes:20}, false],
    ["no run limit", {timeoutMinutes:10}, {timeoutMinutes:null}, false],
    ["shorter run", {timeoutMinutes:20}, {timeoutMinutes:10}, true],
    ["new run limit", {timeoutMinutes:null}, {timeoutMinutes:10}, true],
  ] as const)("Resume after %s checks the limits on the card", async (_what, before, after, allowed) => {
    const {now, free, routine, running} = await beforePress("Resume", undefined, "calendar", before);
    const { id } = await routine();
    deaf = true;
    atSwitch = () => request("routines/" + id, after, "PATCH");
    await click(now());
    if (!allowed) {
      await pause(700);
      await waitFor(() => !now() || free());
      expect(await running()).toBe(0);
      await click(now());
    }
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it("Resume after the bot moves from Ask to Auto requires a fresh press", async () => {
    const {now, free, routine, running} = await beforePress("Resume", undefined, "calendar", {permissionMode:"auto"});
    const path = "bots/" + (await routine()).botId;
    await request(path, {settingsScope:"defaults",autoApprove:false,fullAccess:false,noLimits:false}, "PATCH");
    await pause(300);
    deaf = true;
    await request(path, {settingsScope:"defaults",autoApprove:true,acknowledgeLocalAuto:true}, "PATCH");
    expect((await chief()).autoApprove).toBe(true);
    await click(now());
    await pause(700);
    await waitFor(() => !now() || free());
    expect(await running()).toBe(0);
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it("Resume after a file becomes an image at the same path requires a fresh press", async () => {
    const attachment = {id:"photo",name:"photo.png",path:join(process.cwd(),"src/assets/brand/google-calendar.png"),size:1};
    const {now, free, routine, running} = await beforePress("Resume", undefined, "calendar", {attachments:[{...attachment,kind:"file"}]});
    const { id } = await routine();
    deaf = true;
    atSwitch = () => request("routines/" + id, {attachments:[{...attachment,kind:"image"}]}, "PATCH");
    await click(now());
    await pause(700);
    await waitFor(() => !now() || free());
    expect(await running()).toBe(0);
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it("Resume after the unused room takes its Claude lead's folder requires a fresh press", async () => {
    const {now, free, routine, running} = await beforePress("Resume");
    const {id, botId} = await routine(), cwd = file("project");
    mkdirSync(cwd);
    await request("bots/" + botId, {cwd}, "PATCH");
    await waitFor(() => /can't tell/.test(payer() ?? "") && free());
    const member = (await request("bots", {name:"Helper",modelSelection:(await chief()).modelSelection})).bot.id;
    await request("bots/" + member, {cwd}, "PATCH");
    const room = (await request("groups", {name:"Launch room",memberIds:[botId,member],setup:{bulletin:"",defaultResponder:{kind:"member",botId}}})).group;
    await request("routines/" + id, {target:"room-goal",groupId:room.id}, "PATCH");
    await waitFor(() => payer()?.includes("Launch room") && free());
    deaf = true;
    atSwitch = () => request("groups/" + room.id, {cwd}, "PATCH");
    await click(now());
    await pause(700);
    await waitFor(() => !now() || free());
    expect(await running()).toBe(0);
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);


  it.each([["Resume","other instructions"],["Switch","other instructions"],["Undo","other instructions"],["Resume","another attached file"]] as const)
  ("a routine paused on the card, %s after a change unheard, %s, starts nothing before the card was read again", async (press, what) => {
    const {now, free, routine, running} = await beforePress(press);
    const {id, prompt} = await routine(), other = what === "other instructions" ? "Send the guest list to the caterer" : prompt;
    deaf = true;
    await request("routines/" + id, what === "other instructions" ? {prompt:other}
      : {attachments:[{id:"guests",kind:"file",name:"guests.txt",path:file("guests.txt"),size:1}]}, "PATCH");
    await click(now());
    await pause(700);
    // The card of a first answer is about that one task: with other instructions it is no longer its routine, and it offers its own again.
    const again = () => press === "Undo" ? button(presses.Save) : now();
    await waitFor(() => again()?.disabled === false && (press !== "Undo" || !again()!.closest("fieldset")?.disabled) && (press === "Undo" || free()));
    expect({running:await running(), offered:!!again()}).toEqual({running:0, offered:true});
    await click(again());
    await expect.poll(running,{timeout:7000}).toBe(1);
    const on = (await request("routines")).routines.filter((row:any) => row.enabled).map((row:any) => row.prompt);
    expect(on).toEqual([press === "Undo" ? prompt : other]);
  }, 60_000);


  it.each(["Resume","Switch","Undo"] as const)("a new name alone does not stop %s", async press => {
    const {now, routine, running} = await beforePress(press);
    deaf = true;
    await request("routines/" + (await routine()).id, {name:"Fresh numbers"}, "PATCH");
    await click(now());
    await expect.poll(running,{timeout:7000}).toBe(1);
  }, 60_000);
}

export function signInCases() {
  it("Sign in to Claude pressed after Sign in with Flux Router keeps the job from a late Flux answer", async () => {
    await start("notes","both");
    const claude = engineLogin();
    const release = Promise.withResolvers<void>();
    let entered = false;
    Object.assign(window.muragebox!.fluxSignin!, {start:async (change:object) => { entered = true; await release.promise; return {ok:true,status:await save({...change,key})}; }});
    await type(input(), words);
    await click(go());
    await waitFor(() => button("Sign in with Flux Router"));
    await click(button("Sign in with Flux Router"));
    await waitFor(() => entered);
    await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-button]"));
    await waitFor(() => document.querySelector("[data-engine-signin-open]"));
    await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-open]"));
    const {openFluxSignin} = await import("@/lib/flux-signin");
    await act(async () => { release.resolve(); await openFluxSignin(); });
    await pause(1500);
    expect({posts,draft:box().value,engine:(await chief()).modelSelection.instanceId}).toEqual({posts:[],draft:words,engine:"verification"});
    signInAs("account");
    await act(async () => claude.closed({id:"session",result:"signed-in"}));
    await waitFor(claudeTurns);
    await pause(300);
    expect({flux:fluxTurns(),claude:claudeTurns(),sends:accepted.length}).toEqual({flux:0,claude:1,sends:1});
  });


  it("Go on a model that runs on this computer sends the job although Claude is signed out", async () => {
    await start("notes", "existing");
    await request("bots/" + bot.id, {modelSelection:{instanceId:"verification",model:"ollama::fixture-chat"}}, "PATCH");
    await act(async () => { forgetSetupView(); await readSetupView(true); });
    await pause(300);
    await type(input(), words);
    await click(go());
    await waitForReceipt(async () => (await lines()).includes(words));
    expect({signIn:!!document.querySelector("[data-engine-signin-button]"), posts:posts.length, lines:await lines()})
      .toEqual({signIn:false, posts:1, lines:[words]});
  });


  it("a posted list cannot be presented as a local sort while the database is locked", async () => {
    await start("notes", "lock");
    const list = words + "\nCollect the minutes";
    await type(input(), list);
    const db = new DatabaseSync(file("messages.db"));
    db.exec("BEGIN IMMEDIATE");
    let offered;
    try {
      await click(go());
      await waitFor(() => posts.length);
      expect(posts).toHaveLength(1);
      offered = !!button("Sort without AI");
      if (offered) await click(button("Sort without AI"));
    } finally { db.exec("ROLLBACK"); db.close(); }
    await waitFor(() => log(server.fixtureDumpLogPath).some(line => line.includes(words)));
    expect({ offered, lines:await lines() }).toEqual({ offered:false, lines:[list] });
  });


  it("Flux takes the kept job even when the Claude probe settles after Go", async () => {
    probing = true;
    await start("notes", "both");
    await type(input(), words);
    await click(go());
    await waitFor(() => button("Sign in with Flux Router"));
    probing = false;
    await act(async () => { await readSetupView(true); });
    await click(button("Sign in with Flux Router"));
    await waitFor(() => posts.length);
    const turns = () => log(file("rpc")).filter(line => line.includes("session/prompt") && line.includes(words));
    await waitFor(() => turns().length || accepted.length && (log(server.fixtureDumpLogPath).length > 0));
    expect({engine:(await chief()).modelSelection.instanceId, sends:posts.length, turns:turns().length})
      .toEqual({engine:"fuigo", sends:1, turns:1});
  });


  it("Settings covering the chat ends consent before Flux returns", async () => {
    await start("notes","forget");
    const login = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    Object.assign(window.muragebox!.fluxSignin!, { start: async (change: object) => {
      entered.resolve();
      await login.promise;
      return {ok:true,status:await save({...change,key})};
    } });
    await type(input(), words);
    await click(go());
    await click(button("Sign in with Flux Router"));
    await entered.promise;
    await act(async () => openSettings());
    const { openFluxSignin } = await import("@/lib/flux-signin");
    await act(async () => { login.resolve(); await openFluxSignin(); });
    await pause(500);
    expect({posts, draft:box().value, lines:await lines()}).toEqual({posts:[], draft:words, lines:[]});
  });


  it("a rejected key can be corrected in place without sending on the first one", async () => {
    await start("notes","fuigo");
    const original = globalThis.fetch;
    let proofs = 0;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/flux-connection/test") && ++proofs === 1
        ? Promise.resolve(Response.json({code:"unauthorized"})) : original(input, init));
    await type(input(), words);
    await click(go());
    await click(button("Connect by hand"));
    const field = () => document.querySelector<HTMLInputElement>('input[name="flux-router-key"]');
    await type(field()!, key);
    await click(button("Connect"));
    await waitFor(() => proofs > 0 && (!field() || !field()!.disabled));
    await pause(200);
    expect({correctable:!!field(), posts, draft:box().value}).toEqual({correctable:true,posts:[],draft:words});
    const first = (await request("flux-connection")).revision;
    await type(field()!, key + "b");
    await click(button("Connect"));
    await waitFor(() => accepted.length);
    expect((await request("flux-connection")).revision).not.toBe(first);
    expect(await lines()).toEqual([words]);
    expect(accepted).toHaveLength(1);
  });


  it("another bot's Cloud session cannot submit this chat", async () => {
    await start("notes");
    document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/cloud/engine-signins") ? Promise.resolve(Response.json({bots:[
        {id:"another",engine:"claudeAgent",signedIn:true},{id:bot.id,engine:"claudeAgent",signedIn:false},
      ]})) : original(input, init));
    await type(input(), words);
    await click(go());
    await pause(500);
    expect({posts,draft:box().value,offer:!!button("Sign in to Claude")}).toEqual({posts:[],draft:words,offer:true});
  });


  it("a Cloud browser login confirms the chat engine even when the default is Fuigo", async () => {
    await start("notes","out");
    document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/cloud/engine-signins") ? Promise.resolve(Response.json({bots:[
        {id:bot.id,instanceId:"fuigo",engine:"fuigoAgent",signedIn:true,signedInEngines:ready ? ["claudeAgent"] : []},
      ]})) : original(input, init));
    await type(input(), words);
    await click(go());
    const signIn = () => [...document.querySelectorAll("button")].find(b => b.textContent?.startsWith("Sign in to "));
    await waitFor(signIn);
    await click(signIn());
    await waitFor(() => starts === 1);
    expect(starts).toBe(1);
    ready = true;
    await act(async () => closeLogin({id:"1",reason:"done"}));
    await waitFor(() => accepted.length);
    expect({posts:posts.length,lines:await lines()}).toEqual({posts:1,lines:[words]});
  });


  it("the connection card keeps Later editable and never sends an edited draft", async () => {
    await start("notes","fuigo");
    await handoff("no-ai");
    await waitFor(() => button("Switch Ember on"));
    expect(!!button("Later") && !!button("Use an AI I already pay for")).toBe(true);
    await click(button("Later"));
    expect({draft:box().value,posts,card:!!button("Switch Ember on")}).toEqual({draft:words,posts:[],card:false});
    await handoff("no-ai");
    const login = Promise.withResolvers<void>();
    Object.assign(window.muragebox!.fluxSignin!, {start:async (change: object) => {
      await login.promise;
      return {ok:true,status:await save({...change,key})};
    }});
    await waitFor(() => button("Switch Ember on"));
    await click(button("Switch Ember on"));
    await type(box(),"Edited");
    await type(box(),words);
    const {openFluxSignin} = await import("@/lib/flux-signin");
    await act(async () => {login.resolve(); await openFluxSignin()});
    await pause(500);
    expect({posts,draft:box().value}).toEqual({posts:[],draft:words});
  });


  it("the connection card offers one subscription setup at a time", async () => {
    await start("notes","out");
    Object.assign(window.muragebox!, {localEngineLogin:{
      preview:async () => ({ok:true,kind:"headless",label:"Claude",accountRoot:"fixture"}),
      start:async () => ({ok:true,id:"session"}),stop:async () => ({ok:true}),
      onData:() => () => {}, onClosed:() => () => {},
    }});
    await handoff("paid");
    await waitFor(() => button("Other"));
    expect(["ChatGPT","Claude","Gemini","Grok","Other"].filter(button)).toHaveLength(5);
    await click(button("Claude"));
    await waitFor(() => document.querySelector("[data-engine-signin-button]"));
    expect({signIn:!!document.querySelector("[data-engine-signin-button]"),other:!!button("Other"),posts})
      .toEqual({signIn:true,other:false,posts:[]});
  });


  it("the connection card routes the first job through a proved Flux sign-in once", async () => {
    await start("notes","fuigo");
    await handoff("no-ai");
    await waitFor(() => button("Switch Ember on"));
    expect(!!button("Switch Ember on")).toBe(true);
    await click(button("Switch Ember on"));
    await waitFor(() => accepted.length);
    await act(async () => {window.dispatchEvent(new Event("focus"));window.dispatchEvent(new Event("online"));});
    await pause(500);
    expect({sends:posts.length,lines:await lines(),draft:box().value}).toEqual({sends:1,lines:[words],draft:""});
  });


  it.each(["googlecalendar","outlook","existing","legacy","refused","without","cancel"])("the connection card requires a Flux calendar: %s", async path => {
    await start("notes");
    const original = globalThis.fetch;
    let authorized = "", active = path === "existing", alias = "", opened = false;
    const provider = path === "outlook" ? "outlook" : "googlecalendar";
    const service = () => ({connected:active,accounts:authorized ? [{alias,status:active ? "ACTIVE" : path === "refused" ? "FAILED" : "INITIATED"}] : []});
    Object.assign(window.muragebox!,{openExternal: async () => {opened = true;}});
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input),server.info.url);
      if (url.pathname === "/api/connectors") return Promise.resolve(Response.json({
        configured:true,fluxConfigured:true,broker:path === "legacy" ? "legacy" : "flux",
        services:{googlecalendar:{connected:false},outlook:{connected:false},[provider]:service()},
      }));
      if (url.pathname.endsWith("/authorize")) {
        authorized = url.pathname.split("/")[3]!;
        alias = JSON.parse(String(init?.body)).alias;
        return Promise.resolve(Response.json({url:"https://calendar.example.invalid/approve"}));
      }
      return original(input,init);
    });
    if (path !== "without") await save({action:"connect",revision:(await request("flux-connection")).revision,key});
    await handoff("calendar");
    await waitFor(() => button("Google Calendar") || button("Not now") || accepted.length || document.querySelector("[data-start-connect] [role=alert]"));
    if (path === "existing") {
      expect({card:!!button("Google Calendar"),sends:accepted.length,lines:await lines(),opened}).toEqual({card:false,sends:1,lines:[words],opened:false});
      return;
    }
    if (path === "without" || path === "legacy") {
      expect({offered:!!button("Google Calendar"),posts,opened,kept:box().value}).toEqual({offered:false,posts:[],opened:false,kept:words});
      if (path === "without") {
        expect(!!button("Connect Flux Router")).toBe(true);
        await click(button("Not now"));
        await waitFor(() => accepted.length);
        expect(await lines()).toEqual(["Make a plan from my list"]);
      }
      return;
    }
    expect(!!button("Google Calendar") && !!button("Outlook")).toBe(true);
    expect([button("Google Calendar"),button("Outlook")].map(choice =>
      choice?.querySelector('img[alt=""]')?.getAttribute("src"))).toEqual([googleCalendar,outlook]);
    expect({authorized,opened}).toEqual({authorized:"",opened:false});
    await click(button(path === "outlook" ? "Outlook" : "Google Calendar"));
    await waitFor(() => opened);
    expect({authorized,opened,posts}).toEqual({authorized:provider,opened:true,posts:[]});
    expect(alias).toBe("personal");
    if (path === "cancel") await click(button("Cancel"));
    active = path !== "refused";
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    if (path === "refused" || path === "cancel") {
      await pause(2400);
      expect({draft:box().value,posts}).toEqual({draft:words,posts:[]});
      return;
    }
    await waitFor(() => accepted.length);
    expect({sends:posts.length,lines:await lines()}).toEqual({sends:1,lines:[words]});
  });


  it("the connection card reopens on Send after Later without bypassing consent", async () => {
    await start("notes","fuigo");
    await handoff("no-ai");
    await waitFor(() => button("Later"));
    expect(!!button("Later")).toBe(true);
    await click(button("Later"));
    await click(document.querySelector<HTMLButtonElement>('[aria-label="Send message"]'));
    await waitFor(() => button("Switch Ember on") || posts.length);
    expect({reopened:!!button("Switch Ember on"),draft:box().value,posts}).toEqual({reopened:true,draft:words,posts:[]});
  });


  it("the connection card cannot replace a key connected in another window", async () => {
    await start("notes","fuigo");
    await handoff("no-ai");
    await waitFor(() => button("Switch Ember on"));
    expect(!!button("Switch Ember on")).toBe(true);
    await save({action:"connect",revision:(await request("flux-connection")).revision,key});
    const current = await request("flux-connection");
    Object.assign(window.muragebox!.fluxSignin!, {start:async (change: object) => {starts++;return {ok:true,status:await save({...change,key:key+"b"})};}});
    await click(button("Switch Ember on"));
    await waitFor(() => accepted.length || starts);
    await pause(500);
    expect({starts,unchanged:(await request("flux-connection")).revision===current.revision}).toEqual({starts:0,unchanged:true});
  });


  it("the connection card gives a setup route for the missing subscription tool", async () => {
    await start("notes","fuigo");
    await handoff("paid");
    await waitFor(() => button("ChatGPT"));
    expect(!!button("ChatGPT")).toBe(true);
    await click(button("ChatGPT"));
    expect({guide:!!button("Set up Codex"),kept:box().value,posts}).toEqual({guide:true,kept:words,posts:[]});
  });


  it.each(["timeout","departure"])("unacknowledged research keeps the question through %s", async outcome => {
    await start("research");
    const original = globalThis.fetch;
    const response = Promise.withResolvers<Response>();
    const attempted = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", (path: RequestInfo | URL, init?:RequestInit) =>
      String(path).endsWith("/messages") && init?.method === "POST" ? attempted() : original(path,init));
    await type(input(),words);
    await click(go());
    await waitFor(() => attempted.mock.calls.length);
    expect(attempted).toHaveBeenCalledOnce();
    if (outcome === "departure") chat.unmount();
    response.reject(new DOMException("Delivery timed out","TimeoutError"));
    await pause(500);
    expect((await request("setup")).steps.find((s:any) => s.id === "flow").done).toBe(false);
    expect(await lines()).toEqual([]);
    if (outcome === "timeout") expect(box().value).toBe(words);
  });


  it("the paid link opens over an unsent draft without treating it as a job", async () => {
    await start("notes","fuigo");
    await type(box(), words);
    const entry = import.meta.glob<typeof import("@/lib/start-connect")>("../../src/lib/start-connect.ts")["../../src/lib/start-connect.ts"];
    if (entry) {
      const { startConnect } = await entry();
      await act(async () => startConnect({botId:bot.id,threadId:bot.threadId,text:""}, "paid"));
    }
    await waitFor(() => button("ChatGPT"));
    expect({picker:!!button("ChatGPT"),draft:box().value,posts}).toEqual({picker:true,draft:words,posts:[]});
    await click(button("ChatGPT"));
    await click(button("Use Flux Router instead"));
    await click(button("Switch Ember on"));
    await waitFor(() => !document.querySelector("[data-start-connect]"));
    expect({configured:(await request("flux-connection")).configured,draft:box().value,posts,lines:await lines()})
      .toEqual({configured:true,draft:words,posts:[],lines:[]});
  });


  it("the connection card disarms a cancelled desktop login before a later terminal login", async () => {
    await start("notes","terminal");
    const stop = vi.fn(async () => ({ok:true}));
    Object.assign(window.muragebox!, {localEngineLogin:{
      preview:async () => ({ok:true,kind:"headless",driverKind:"claudeAgent",label:"Claude",accountRoot:"fixture"}),
      start:async () => ({ok:true,id:"session"}), stop,
      onData:() => () => {}, onClosed:() => () => {},
    }});
    await handoff("no-ai");
    const control = (name:string) => document.querySelector<HTMLButtonElement>(`[data-engine-signin-${name}]`);
    await waitFor(() => control("button"));
    await click(control("button"));
    await waitFor(() => control("open"));
    await click(control("open"));
    await click(cancelLogin());
    expect(stop).toHaveBeenCalledWith({id:"session"});
    writeFileSync(file("signed-in"), "");
    await server.restart();
    await authenticate();
    const original = globalThis.fetch;
    let authenticated = false;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const response = await original(input, init);
      if (new URL(String(input),server.info.url).pathname === "/api/instances") {
        authenticated = (await response.clone().json()).instances.some((row:any) => row.instanceId === "verification" && row.snapshot.authenticated);
      }
      return response;
    });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => authenticated);
    await pause(500);
    expect({authenticated,waiting:!!button("Send") && document.body.textContent?.includes("Your job is waiting in the message box."),posts,draft:box().value,lines:await lines()})
      .toEqual({authenticated:true,waiting:true,posts:[],draft:words,lines:[]});
    await click(button("Send"));
    await waitFor(() => accepted.length || button("Switch Ember on"));
    expect({engine:(await chief()).modelSelection.instanceId,posts:posts.length,lines:await lines()})
      .toEqual({engine:"verification",posts:1,lines:[words]});
  });


  it.each(["no-ai","paid"] as const)("the connection card keeps the selected second subscription via %s", async reason => {
    await start("notes","accounts");
    const { engines } = await request("setup?engines=1");
    expect(engines.map((row:any) => [row.id,row.status])).toEqual([["verification","ready"],["second","signed-out"]]);
    expect(bot.modelSelection.instanceId).toBe("second");
    let preview = "";
    let closed!: (event:{id:string;result:string}) => void;
    Object.assign(window.muragebox!, {localEngineLogin:{
      preview:async ({instanceId}:{instanceId:string}) => {
        preview = instanceId;
        return {ok:true,kind:"headless",driverKind:"claudeAgent",label:"Claude",accountRoot:"second"};
      }, start:async ({instanceId}:{instanceId:string}) => ({ok:true,id:instanceId}),
      onData:() => () => {}, onClosed:(listener:typeof closed) => { closed=listener; return () => {}; },
    }});
    await handoff(reason);
    if (reason === "paid") {
      await waitFor(() => button("Claude"));
      await click(button("Claude"));
    }
    const login = () => document.querySelector<HTMLButtonElement>("[data-engine-signin-button]");
    await waitFor(() => login() || accepted.length);
    if (login()) await click(login());
    await waitFor(() => preview || accepted.length);
    expect({preview,posts,draft:box().value,lines:await lines()}).toEqual({preview:"second",posts:[],draft:words,lines:[]});
    await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-open]"));
    signInAs("second-account");
    await act(async () => closed({id:"second",result:"signed-in"}));
    await waitFor(() => accepted.length);
    expect({engine:(await chief()).modelSelection.instanceId,posts:posts.length,lines:await lines()})
      .toEqual({engine:"second",posts:1,lines:[words]});
  });


  it("the connection card keeps Claude through a pending probe on calendar restart", async () => {
    await start("notes","calendar");
    const original = globalThis.fetch;
    let alias = "", opened = false, restarted = false, pending = false;
    Object.assign(window.muragebox!,{openExternal: async () => {opened = true;}});
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const url = new URL(String(input),server.info.url);
      if (url.pathname === "/api/connectors") return Response.json({
        configured:true,fluxConfigured:true,broker:"flux",services:{outlook:{connected:false},
          googlecalendar:{connected:restarted,accounts:alias ? [{alias,status:restarted ? "ACTIVE" : "INITIATED"}] : []}},
      });
      if (url.pathname.endsWith("/authorize")) {
        alias = JSON.parse(String(init?.body)).alias;
        return Response.json({url:"https://calendar.example.invalid/approve"});
      }
      const response = await original(input,init);
      if (restarted && url.pathname === "/api/setup" && url.searchParams.has("engines")) {
        const { engines } = await response.clone().json();
        pending ||= engines.some((row:any) => row.id === "verification" && row.status === "pending");
        writeFileSync(file("release"), "");
      }
      return response;
    });
    await handoff("calendar");
    await waitFor(() => button("Connect Flux Router"));
    await click(button("Connect Flux Router"));
    await waitFor(() => button("Google Calendar"));
    await click(button("Google Calendar"));
    await waitFor(() => opened);
    expect({opened,posts}).toEqual({opened:true,posts:[]});
    const revision = (await request("flux-connection")).revision;
    writeFileSync(file("pending"), "");
    await server.restart();
    await authenticate();
    expect((await request("flux-connection")).revision === revision).toBe(true);
    restarted = true;
    const native = () => log(server.fixtureDumpLogPath).some(line => line.includes(words));
    await waitFor(() => button("Send") || accepted.length);
    expect({pending,engine:(await chief()).modelSelection.instanceId,posts,draft:box().value,lines:await lines()})
      .toEqual({pending:true,engine:"verification",posts:[],draft:words,lines:[]});
    await click(button("Send"));
    await waitForReceipt(() => native() || fluxTurns());
    expect({pending,engine:(await chief()).modelSelection.instanceId,native:native(),posts:posts.length,lines:await lines()})
      .toEqual({pending:true,engine:"verification",native:true,posts:1,lines:[words]});
  });


  it("the connection card replaces a browser key only after refusal", async () => {
    await start("notes","fuigo");
    const original = globalThis.fetch;
    let refused = "";
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      if (String(input).endsWith("/flux-connection/test")) {
        const {revision} = await request("flux-connection");
        refused ||= revision;
        if (revision === refused) return Response.json({code:"unauthorized"});
      }
      return original(input,init);
    });
    await handoff("no-ai");
    await waitFor(() => button("Switch Ember on"));
    await click(button("Switch Ember on"));
    const field = () => document.querySelector<HTMLInputElement>('[data-start-connect] input[name="flux"]');
    await waitFor(field);
    expect({refused:!!refused,posts,draft:box().value}).toEqual({refused:true,posts:[],draft:words});
    await type(field()!,key+"b");
    await click(document.querySelector<HTMLButtonElement>('[data-start-connect] button[type="submit"]'));
    await waitFor(() => accepted.length || field());
    expect({changed:(await request("flux-connection")).revision !== refused,posts:posts.length,lines:await lines()})
      .toEqual({changed:true,posts:1,lines:[words]});
  });


  it.each(["confirmed","cancelled"])("the connection card requires Send after paired Cloud confirms this chat: %s", async outcome => {
    await start("notes");
    document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
    const opened = Promise.withResolvers<void>();
    const requestSignIn = vi.fn(async () => { await opened.promise; return {requested:true}; });
    vi.stubGlobal("muragecloud", {requestSignIn});
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      if (String(input).endsWith("/setup?engines=1")) return Response.json(await request("setup?engines=1"));
      if (String(input).endsWith("/cloud/engine-signins")) return Response.json({bots:[
        {id:"another",engine:"claudeAgent",signedIn:true},
        {id:bot.id,engine:"fuigoAgent",instanceId:"fuigo",signedIn:true,signedInEngines:ready ? ["claudeAgent"] : []},
      ]});
      return original(input,init);
    });
    await handoff("ready");
    const signIn = () => document.querySelector<HTMLButtonElement>('[data-start-connect="engine"] button');
    await waitFor(signIn);
    await click(signIn());
    expect(requestSignIn).toHaveBeenCalledWith({bot:bot.id,engine:"claudeAgent"});
    await pause(300);
    expect({posts,draft:box().value}).toEqual({posts:[],draft:words});
    if (outcome === "cancelled") {
      await click(button("Cancel") ?? button("Back"));
      await act(async () => opened.resolve());
      ready = true;
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await pause(2400);
      expect({posts,draft:box().value}).toEqual({posts:[],draft:words});
      return;
    }
    await act(async () => opened.resolve());
    ready = true;
    await pause(2400);
    expect({posts,draft:box().value}).toEqual({posts:[],draft:words});
    await click(button("Send"));
    await waitFor(() => accepted.length);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await pause(300);
    expect({posts:posts.length,lines:await lines(),draft:box().value}).toEqual({posts:1,lines:[words],draft:""});
  });


  it("the connection card describes the plan, manual steps and key field before selection", async () => {
    await start("notes","fuigo");
    await handoff("paid");
    await waitFor(() => button("Other"));
    const description = (name:string) => document.getElementById(button(name)?.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(["ChatGPT","Claude","Gemini","Grok","Other"].map(description)).toEqual([
      "Uses your ChatGPT plan","Uses your Claude plan","Needs one step by hand","Needs one step by hand","Opens the field for its API key",
    ]);
    await click(button("Back"));
    expect({draft:box().value,posts}).toEqual({draft:words,posts:[]});
  });


  it.each(["timeout","departure"])("research never settles after a send %s", async outcome => {
    await start("research");
    const original = globalThis.fetch;
    const response = Promise.withResolvers<void>();
    let waiting = false, returned = false;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      if (!String(input).endsWith("/messages") || init?.method !== "POST") return original(input,init);
      const accepted = outcome === "departure" ? await original(input,init) : undefined;
      waiting = true;
      await response.promise;
      returned = true;
      if (!accepted) throw new DOMException("No answer","TimeoutError");
      return accepted;
    });
    await type(input(), words);
    await click(go());
    await waitFor(() => waiting);
    expect(waiting).toBe(true);
    if (outcome === "departure") chat.unmount();
    await act(async () => response.resolve());
    await pause(500);
    expect(returned).toBe(true);
    expect((await request("setup")).steps.find((s:any) => s.id === "flow").done).toBe(false);
    expect(await lines()).toEqual(outcome === "departure" ? [words] : []);
  });


  it("the ticket ends when the paired desktop panel is cancelled before a separate sign-in", async () => {
    await start("notes");
    document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
    const stop = vi.fn(async () => ({ok:true}));
    Object.assign(window.muragebox!.cloudEngineLogin!, {stop});
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) =>
      String(input).endsWith("/setup?engines=1") ? Response.json(await request("setup?engines=1")) : original(input,init));
    let panel!: ReturnType<typeof mount>;
    const bridge = {listBots:async () => [{id:bot.id,name:bot.name}]} as unknown as import("@/lib/cloud-workspace").CloudHomeBridge;
    vi.stubGlobal("muragecloud", {requestSignIn:async (target:{bot:string;engine:string}) => {
      panel = mount(h(EngineSignIns, {homeId:"fixture",bridge,busy:false,onError:vi.fn(),request:{...target,homeId:"fixture"}}));
      return {requested:true};
    }});
    await handoff("ready");
    const signIn = () => document.querySelector<HTMLButtonElement>('[data-start-connect="engine"] button');
    await waitFor(signIn);
    await click(signIn());
    await waitFor(() => starts === 1);
    const local = (label:string) => [...panel.container.querySelectorAll("button")].find(b => b.textContent === label);
    await click(local("Cancel"));
    expect(stop).toHaveBeenCalledOnce();
    await click(local("Sign in to Claude"));
    await waitFor(() => starts === 2);
    expect(starts).toBe(2);
    ready = true;
    await act(async () => closeLogin({id:"2",reason:"done"}));
    await pause(2400);
    expect({posts,draft:box().value,lines:await lines(),waiting:!!button("Send")})
      .toEqual({posts:[],draft:words,lines:[],waiting:true});
  });


  it("the ticket sends through explicit Flux even when Claude becomes ready during signup", async () => {
    await start("notes","calendar");
    const original = globalThis.fetch;
    let signedOut = true;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const response = await original(input,init);
      if (!signedOut || !String(input).endsWith("/setup?engines=1")) return response;
      const data = await response.json();
      data.engines.find((row:any) => row.id === "verification").status = "signed-out";
      return Response.json(data);
    });
    const login = Promise.withResolvers<void>();
    Object.assign(window.muragebox!.fluxSignin!, {start:async (change: object) => {
      await login.promise;
      return {ok:true,status:await save({...change,key})};
    }});
    await handoff("no-ai");
    await waitFor(() => button("Use Flux Router instead"));
    await click(button("Use Flux Router instead"));
    await click(button("Switch Ember on"));
    signedOut = false;
    expect((await request("setup?engines=1")).engines.find((row:any) => row.id === "verification").status).toBe("ready");
    await act(async () => login.resolve());
    const flux = () => log(file("rpc")).filter(line => line.includes("session/prompt") && line.includes(words));
    const native = () => log(server.fixtureDumpLogPath).some(line => line.includes(words));
    await waitFor(() => native() || flux().length);
    expect({engine:(await chief()).modelSelection.instanceId,native:native(),flux:flux().length,posts:posts.length,lines:await lines()})
      .toEqual({engine:"fuigo",native:false,flux:1,posts:1,lines:[words]});
  });


  it.for(["card","legacy"])("the ticket proves the replacement paste after a lost proof on the %s", async (path, { signal }) => {
    await start("notes","fuigo");
    const original = globalThis.fetch;
    let first = "", saved = false, proved = false;
    Object.assign(window.muragebox!, {mutateFluxConnection:async (change:{key:string}) => {
      const result = await save(change);
      saved = change.key === key+"b";
      return result;
    }});
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const response = await original(input,init);
      if (String(input).endsWith("/flux-connection/test")) {
        const {revision} = await request("flux-connection");
        if (!first) { first = revision; throw new TypeError("Lost proof"); }
        proved = saved && revision !== first && response.ok;
      }
      return response;
    });
    if (path === "card") {
      await handoff("no-ai");
      await waitFor(() => button("Switch Ember on"));
      await click(button("Switch Ember on"));
      await waitFor(() => button("Paste a key instead"));
      await click(button("Paste a key instead"));
    } else {
      await type(input(), words);
      await click(go());
      await click(button("Sign in with Flux Router"));
      await waitFor(() => first && button("Connect by hand")?.disabled === false);
      if (button("Connect by hand")) await click(button("Connect by hand"));
    }
    const field = document.querySelector<HTMLInputElement>('input[name="flux"],input[name="flux-router-key"]');
    expect({first:!!first,correctable:!!field,posts,draft:box().value}).toEqual({first:true,correctable:true,posts:[],draft:words});
    await type(field!,key+"b");
    await click(field!.form?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? button("Connect"));
    const turns = () => log(file("rpc")).filter(line => line.includes("session/prompt") && line.includes(words));
    while (turns().length === 0) {
      signal.throwIfAborted();
      await pause();
    }
    expect({saved,proved,turns:turns().length,posts:posts.length,lines:await lines()})
      .toEqual({saved:true,proved:true,turns:1,posts:1,lines:[words]});
  });


  it("the ticket restores the list fallback across a calendar approval restart", async () => {
    await start("notes");
    await save({action:"connect",revision:(await request("flux-connection")).revision,key});
    let opened = false;
    Object.assign(window.muragebox!, {openExternal: async () => {opened = true;}});
    function calendar() {
      const original = globalThis.fetch;
      vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
        const path = new URL(String(input),server.info.url).pathname;
        if (path.endsWith("/authorize")) return Response.json({url:"https://calendar.example.invalid/approve"});
        if (path === "/api/connectors") return Response.json({configured:true,fluxConfigured:true,broker:"flux",
          services:{googlecalendar:{connected:false,accounts:[]},outlook:{connected:false,accounts:[]}}});
        return original(input,init);
      });
    }
    calendar();
    await handoff("calendar");
    await waitFor(() => button("Google Calendar"));
    await click(button("Google Calendar"));
    await waitFor(() => opened);
    expect(opened).toBe(true);
    // A crash keeps the last persisted draft, without running React's graceful cleanup.
    const snapshot = {...localStorage};
    chat.unmount();
    await server.restart();
    await authenticate();
    Object.assign(localStorage,snapshot);
    window.dispatchEvent(new StorageEvent("storage"));
    await show();
    calendar();
    await waitFor(() => button("Send"));
    expect({posts,draft:box().value}).toEqual({posts:[],draft:words});
    await click(button("Send"));
    await waitFor(() => button("Google Calendar"));
    await click(button("Not now"));
    await waitFor(() => accepted.length || button("Send"));
    expect({posts:posts.length,lines:await lines()}).toEqual({posts:1,lines:["Make a plan from my list"]});
  });
}

export function ticketCases() {
  it.each(ways.flatMap(way => ["ready","cancel","switch"].map(when => ({way,when}))))(
    "ticket matrix $way / $when", async ({way,when}) => {
      const cloud = way === "Cloud browser" || way === "Paired";
      const app = way === "Google Calendar" || way === "Outlook";
      const driver = subscriptions[way];
      const flux = way === "Flux" || way === "Paste";
      await start("notes",way === "ChatGPT" ? "chatgpt" : driver ? "out" : cloud || app ? "ready" : flux ? "both" : "fuigo");
      const release = Promise.withResolvers<void>();
      let waiting = false, alias = "", account = "";
      let closed!: (event:{id:string;result:string}) => void;
      const original = globalThis.fetch;
      const wait = async () => { waiting = true; await release.promise; };
      vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
        const url = new URL(String(input),server.info.url);
        if (app && url.pathname.endsWith("/authorize")) {
          alias = JSON.parse(String(init?.body)).alias;
          return Response.json({url:"https://calendar.example.invalid/approve"});
        }
        if (app && url.pathname === "/api/connectors") {
          if (alias) await wait();
          return Response.json({configured:true,fluxConfigured:true,broker:"flux",services:{
            googlecalendar:{connected:false},outlook:{connected:false},
            [way === "Outlook" ? "outlook" : "googlecalendar"]:{connected:!!alias,accounts:alias ? [{alias,status:"ACTIVE"}] : []},
          }});
        }
        if (cloud && url.pathname === "/api/setup" && url.searchParams.has("engines")) return Response.json(await request("setup?engines=1"));
        if (flux && url.pathname === "/api/flux-connection/test") await wait();
        const response = await original(input,init);
        if (driver && way !== "ChatGPT" && url.pathname === "/api/instances") {
          // The verification CLI stands in for each installed plan at the same instance id.
          const data = await response.json();
          const row = data.instances.find((row:any) => row.instanceId === "verification");
          row.driverKind = driver;
          if (ready) Object.assign(row.snapshot,{authenticated:true,billing:"subscription"});
          return Response.json(data);
        }
        return response;
      });
      const startLogin = vi.fn(async ({instanceId}:{instanceId:string}) => {account = instanceId;waiting = true;return {ok:true,id:account};});
      Object.assign(window.muragebox!, {
        localEngineLogin:{
          preview:async () => ({ok:true,kind:"headless",driverKind:driver,label:way,accountRoot:"fixture"}),
          start:startLogin,
          stop:async () => ({ok:true}), onData:() => () => {}, onClosed:(fn:typeof closed) => {closed=fn;return () => {};},
        },
        mutateProviderConnection:async (change:object) => {
          const saved = await request("provider-connections/mutate",change);
          account = saved.connections.find((row:any) => !row.legacy).id;
          await wait();
          return saved;
        },
        openExternal:async () => {},
      });
      if (app) await save({action:"connect",revision:(await request("flux-connection")).revision,key});
      if (cloud) document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
      if (way === "Paired") vi.stubGlobal("muragecloud", {requestSignIn:async () => {await wait();return {requested:true};}});
      if (way === "Paste") Reflect.deleteProperty(window.muragebox!, "fluxSignin");
      await handoff(app ? "calendar" : cloud ? "ready" : flux ? "no-ai" : "paid");
      if (flux) {
        await waitFor(() => button("Use Flux Router instead"));
        await click(button("Use Flux Router instead"));
      }
      const first = cloud ? "Sign in to Claude" : flux ? "Switch Ember on" : way;
      const control = (label:string) => [...document.querySelectorAll<HTMLButtonElement>("[data-start-connect] button")].find(b => b.textContent?.trim() === label);
      await waitFor(() => control(first));
      await click(control(first));
      if (driver) {
        const login = (name:string) => document.querySelector<HTMLButtonElement>(`[data-engine-signin-${name}]`);
        await waitFor(() => login("button"));
        await click(login("button"));
        if (way === "Claude" || way === "Grok") {
          await waitFor(() => login("open"));
          expect(account).toBe("");
          await click(login("open"));
        } else {
          await waitFor(() => account);
          expect(login("open")).toBeNull();
        }
      } else if (way === "Paste") {
        const field = document.querySelector<HTMLInputElement>('input[name="flux"]')!;
        await type(field,key);
        await click(field.form!.querySelector("button"));
      } else if (way === "Other") {
        const field = document.querySelector<HTMLInputElement>('[aria-label="Model API key"]')!;
        await waitFor(() => !field.disabled);
        await type(field,["sk","proj",crypto.randomUUID().replaceAll("-","")].join("-"));
        if (control("OpenAI")) await click(control("OpenAI"));
        await click(control("Add connection"));
      }
      await waitFor(() => waiting || starts);
      expect(waiting || starts === 1).toBe(true);
      if (driver) expect(startLogin).toHaveBeenCalledExactlyOnceWith({instanceId:way === "ChatGPT" ? "codex" : "verification",scoped:true});
      if (when === "cancel") {
        await click(driver ? cancelLogin() : control("Cancel") ?? control("Back"));
      } else if (when === "switch") {
        if (driver) await click(control("Use Flux Router instead"));
        else {
          await handoff("paid");
          await waitFor(() => control("Gemini"));
          await click(control("Gemini"));
        }
      }
      ready = true;
      await act(async () => {
        release.resolve();
        if (driver) closed({id:account,result:"signed-in"});
        if (way === "Cloud browser") closeLogin({id:"1",reason:"done"});
      });
      // Gemini and Grok do not say whose account they run on, so their job waits for Send.
      const unknown = way === "Gemini" || way === "Grok";
      const send = when === "ready" && way !== "Paired" && !unknown;
      if (send) await waitFor(() => accepted.length);
      else if (unknown && when === "ready") await waitFor(() => onCard("Send"));
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await pause(way === "Paired" ? 2400 : 500);
      // A pick from this card belongs to this chat.
      const seated = await chief();
      const selection = seated.tasks?.find((task:any) => task.threadId === bot.threadId)?.modelSelection ?? seated.modelSelection;
      expect({accepted:accepted.length,lines:await lines(),draft:box().value,engine:selection.instanceId,connection:selection.connectionId})
        .toEqual({accepted:send ? 1 : 0,lines:send ? [words] : [],draft:send ? "" : words,engine:send && (flux || way === "Other") ? "fuigo" : driver && (send || way !== "ChatGPT") ? account : bot.modelSelection.instanceId,
          connection:send && way === "Other" ? account : undefined});
    },
  );


  it.each(["card","legacy"])("the ticket discards a proof for a superseded paste on the %s", async path => {
    await start("notes","fuigo");
    const original = globalThis.fetch;
    let changed = false;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const response = await original(input,init);
      if (String(input).endsWith("/flux-connection/test") && response.ok) {
        await save({action:"replace",revision:(await request("flux-connection")).revision,key:key+"c"});
        changed = true;
      }
      return response;
    });
    if (path === "card") {
      Reflect.deleteProperty(window.muragebox!, "fluxSignin");
      await handoff("no-ai");
      await waitFor(() => button("Switch Ember on"));
      await click(button("Switch Ember on"));
    } else {
      await type(input(), words);
      await click(go());
      await click(button("Connect by hand"));
    }
    const field = document.querySelector<HTMLInputElement>('input[name="flux"],input[name="flux-router-key"]')!;
    await type(field,key);
    await click(field.form?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? button("Connect"));
    await waitFor(() => changed);
    await pause(900);
    // The server refuses a press whose key was replaced, so what counts is what it took.
    expect({changed,accepted,draft:box().value,lines:await lines()}).toEqual({changed:true,accepted:[],draft:words,lines:[]});
  });


  it("the ticket cannot adopt a cancelled browser sign-in when the job is opened again", async () => {
    await start("notes","fuigo");
    const release = Promise.withResolvers<void>();
    let started = false;
    Object.assign(window.muragebox!.fluxSignin!, {start:async (change: object) => {
      started = true;
      await release.promise;
      return {ok:true,status:await save({...change,key})};
    }});
    await handoff("no-ai");
    await waitFor(() => button("Switch Ember on"));
    await click(button("Switch Ember on"));
    await waitFor(() => started);
    await click(button("Cancel"));
    await click(button("Send"));
    await waitFor(() => button("Switch Ember on"));
    await click(button("Switch Ember on"));
    const {openFluxSignin} = await import("@/lib/flux-signin");
    await act(async () => {release.resolve();await openFluxSignin();});
    await pause(900);
    expect({posts,draft:box().value,lines:await lines()}).toEqual({posts:[],draft:words,lines:[]});
  });


  it("the ticket switches to an existing Flux connection and leaves the job for Send", async () => {
    await start("notes","existing");
    const status = await request("flux-connection");
    await handoff("no-ai");
    await waitFor(() => button("Use Flux Router instead"));
    expect({posts,engine:(await chief()).modelSelection.instanceId}).toEqual({posts:[],engine:"verification"});
    await click(button("Use Flux Router instead"));
    await click(button("Switch Ember on"));
    const turns = () => log(file("rpc")).filter(line => line.includes("session/prompt") && line.includes(words));
    await waitFor(() => turns().length || button("Send"));
    await pause(500);
    expect({turns:turns().length,posts,draft:box().value,engine:(await chief()).modelSelection.instanceId})
      .toEqual({turns:0,posts:[],draft:words,engine:"fuigo"});
    await click(button("Send"));
    await waitFor(() => turns().length);
    expect({unchanged:(await request("flux-connection")).revision === status.revision,engine:(await chief()).modelSelection.instanceId,
      turns:turns().length,posts:posts.length,lines:await lines()}).toEqual({unchanged:true,engine:"fuigo",turns:1,posts:1,lines:[words]});
  });


  it("retry after an incomplete paste asks for the key again and never sends through the key saved before", async () => {
    await start("notes","fuigo");
    loseFirstProof();
    await handoff("no-ai");
    await waitFor(() => button("Switch Ember on"));
    await click(button("Switch Ember on"));
    await waitFor(() => button("Paste a key instead"));
    const first = (await request("flux-connection")).revision;
    await click(button("Paste a key instead"));
    await pasteKey("sk-flux-");
    await waitFor(() => button("Try again"));
    await click(button("Try again"));
    await waitFor(() => keyField() || posts.length);
    await pause(900);
    expect({posts,turns:fluxTurns(),field:!!keyField(),draft:box().value}).toEqual({posts:[],turns:0,field:true,draft:words});
    await pasteKey(key+"b");
    await waitFor(fluxTurns);
    expect({replaced:(await request("flux-connection")).revision !== first,turns:fluxTurns(),posts:posts.length,lines:await lines()})
      .toEqual({replaced:true,turns:1,posts:1,lines:[words]});
  });


  it("retry after a failed Flux sign-in signs in to Flux again while Claude has become ready", async () => {
    await start("notes","calendar");
    loseFirstProof();
    const claude = signedOutClaude();
    const second = Promise.withResolvers<void>();
    Object.assign(window.muragebox!.fluxSignin!, {start:async (change:object) => {
      if (++starts === 2) await second.promise;
      return {ok:true,status:await save({...change,key:key+starts})};
    }});
    await handoff("no-ai");
    await waitFor(() => button("Use Flux Router instead"));
    await click(button("Use Flux Router instead"));
    await click(button("Switch Ember on"));
    await waitFor(() => button("Try again"));
    claude.in = true;
    await click(button("Try again"));
    await waitFor(() => starts === 2 || posts.length);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await pause(900);
    expect({starts,posts,claude:claudeTurns(),draft:box().value}).toEqual({starts:2,posts:[],claude:0,draft:words});
    await act(async () => second.resolve());
    await waitForReceipt(fluxTurns);
    expect({engine:(await chief()).modelSelection.instanceId,claude:claudeTurns(),flux:fluxTurns(),posts:posts.length,lines:await lines()})
      .toEqual({engine:"fuigo",claude:0,flux:1,posts:1,lines:[words]});
  });


  it.each(["ChatGPT","Claude"].flatMap(plan => ["metered","unknown"].map(billing => ({plan,billing}))))(
    "a plan button never sends on a $billing sign-in: $plan", async ({plan,billing}) => {
      await start("notes",billing);
      const original = globalThis.fetch;
      vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
        const response = await original(input,init);
        if (new URL(String(input),server.info.url).pathname !== "/api/instances") return response;
        const data = await response.json();
        data.instances.find((row:any) => row.instanceId === "verification").driverKind = plan === "ChatGPT" ? "codex" : "claudeAgent";
        return Response.json(data);
      });
      let closed!: (event:{id:string;result:string}) => void;
      Object.assign(window.muragebox!, {localEngineLogin:{
        preview:async () => ({ok:true,kind:"headless",driverKind:plan === "ChatGPT" ? "codex" : "claudeAgent",label:plan,accountRoot:"fixture"}), start:async () => ({ok:true,id:"plan"}),
        stop:async () => ({ok:true}), onData:() => () => {}, onClosed:(fn:typeof closed) => { closed = fn; return () => {}; },
      }});
      await handoff("paid");
      await waitFor(() => onCard(plan));
      await click(onCard(plan));
      const login = (name:string) => document.querySelector<HTMLButtonElement>(`[data-engine-signin-${name}]`);
      await waitFor(() => login("button"));
      const row = (await request("instances?fresh=1")).instances.find((row:any) => row.instanceId === "verification");
      expect({in:row.snapshot.authenticated,billing:row.snapshot.billing}).toEqual({in:true,billing:billing === "metered" ? "metered" : undefined});
      // An API key that is already signed in is no plan either.
      if (onCard("Send")) await click(onCard("Send"));
      else {
        await click(login("button"));
        await waitFor(() => login("open"));
        await click(login("open"));
        await act(async () => closed({id:"plan",result:"signed-in"}));
      }
      await waitFor(() => posts.length || document.querySelector('[data-start-connect="later"]'));
      await pause(500);
      await waitFor(() => onCard("Send"));
      // The server answers the press, so what counts is what it took.
      expect({accepted,lines:await lines(),claude:claudeTurns(),draft:box().value,waiting:!!onCard("Send")}).toEqual({accepted:[],lines:[],claude:0,draft:words,waiting:true});
    },
  );


  it.each(["card","legacy"])("a pasted key never replaces a connection made while its field was open on the %s", async path => {
    await start("notes","fuigo");
    if (path === "card") {
      Reflect.deleteProperty(window.muragebox!, "fluxSignin");
      await handoff("no-ai");
      await waitFor(() => button("Switch Ember on"));
      await click(button("Switch Ember on"));
    } else {
      await type(input(), words);
      await click(go());
      await click(button("Connect by hand"));
    }
    await pause(500);
    await save({action:"connect",revision:(await request("flux-connection")).revision,key:key+"c"});
    const {revision} = await request("flux-connection");
    const field = document.querySelector<HTMLInputElement>('input[name="flux"],input[name="flux-router-key"]')!;
    await type(field,key);
    await click(field.form?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? button("Connect"));
    await pause(900);
    expect({kept:(await request("flux-connection")).revision === revision,posts,draft:box().value,said:!!document.querySelector('[role="alert"]')})
      .toEqual({kept:true,posts:[],draft:words,said:true});
  });


  it("a refused model change shows the failure with Try again and Later", async () => {
    await start("notes","calendar");
    chat.unmount();
    await request("bots/" + bot.id, {modelSelection:{instanceId:"fuigo",model:"flux-auto"}}, "PATCH");
    await show();
    const original = globalThis.fetch;
    let refuse = true;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) =>
      refuse && init?.method === "PATCH" && String(init.body).includes("modelSelection") ? Response.json({error:"Not now"},{status:409}) : original(input,init));
    await handoff("paid");
    await waitFor(() => onCard("Claude"));
    await click(onCard("Claude"));
    await waitFor(() => onCard("Send"));
    await click(onCard("Send"));
    await waitFor(() => onCard("Try again"));
    expect({again:!!onCard("Try again"),later:!!onCard("Later"),posts,draft:box().value}).toEqual({again:true,later:true,posts:[],draft:words});
    refuse = false;
    await click(onCard("Try again"));
    await waitFor(() => onCard("Send"));
    expect(posts).toEqual([]);
    await click(onCard("Send"));
    await waitFor(claudeTurns);
    // The pick belongs to this chat. The bot's own default stays.
    expect({claude:claudeTurns(),flux:fluxTurns(),posts:posts.length}).toEqual({claude:1,flux:0,posts:1});
  });

  it.each(routes.flatMap(failed => ["Try again",...routes,"Later"].flatMap(pressed => ["Claude","Flux key"].map(ready => ({failed,pressed,ready})))))(
    "ticket table: $failed fails, $pressed pressed, $ready becomes ready", async ({failed,pressed,ready:arrives}) => {
      await start("notes","calendar");
      const claude = signedOutClaude();
      if (failed === "Flux" || failed === "Paste") loseFirstProof();
      const original = globalThis.fetch;
      let refuse = failed === "Claude" || failed === "Other", reading = false;
      vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
        const lose = refuse && (failed === "Other" ? init?.method === "PATCH" && String(init.body).includes("modelSelection")
          : reading && String(input).includes("/start-route?"));
        if (lose) { refuse = false; throw new TypeError("No answer"); }
        return original(input,init);
      });
      let hold = Promise.withResolvers<void>(), connection = "";
      let closed!: (event:{id:string;result:string}) => void;
      const signin = {start:async (change:object) => {
        const key_ = key + ++starts, held = hold.promise;
        await held;
        return {ok:true,status:await save({...change,key:key_})};
      }, cancel:async () => {}};
      Object.assign(window.muragebox!, {fluxSignin:signin,
        localEngineLogin:{
          preview:async () => ({ok:true,kind:"headless",driverKind:"claudeAgent",label:"Claude",accountRoot:"fixture"}), start:async () => ({ok:true,id:"claude"}),
          stop:async () => ({ok:true}), onData:() => () => {}, onClosed:(fn:typeof closed) => { closed = fn; return () => {}; },
        },
        mutateProviderConnection:async (change:object) => {
          const before = new Set((await request("provider-connections")).connections.map((row:any) => row.id));
          const saved = await request("provider-connections/mutate",change);
          connection = saved.connections.find((row:any) => !row.legacy && !before.has(row.id)).id;
          return saved;
        },
      });
      const login = (name:string) => document.querySelector<HTMLButtonElement>(`[data-engine-signin-${name}]`);
      const providerField = () => document.querySelector<HTMLInputElement>('[data-start-connect] [aria-label="Model API key"]');
      // Each way up to the point where only its own sign-in or key is missing, and then that.
      const begin: Record<string,() => Promise<void>> = {
        Flux:async () => { hold = Promise.withResolvers<void>(); await click(onCard("Switch Ember on")); await waitFor(() => starts || onCard("Send")); },
        Paste:async () => { await waitFor(keyField); },
        Claude:async () => { await waitFor(() => login("button")); await click(login("button")); await waitFor(() => login("open")); await click(login("open")); await pause(100); },
        Other:async () => { await waitFor(() => providerField() && !providerField()!.disabled); },
      };
      const finish: Record<string,() => Promise<void>> = {
        Flux:async () => { await act(async () => hold.resolve()); },
        Paste:async () => pasteKey(key+"pasted"),
        Claude:async () => { claude.in = true; reading = true; await act(async () => closed({id:"claude",result:"signed-in"})); },
        Other:async () => {
          await type(providerField()!,["sk","proj",crypto.randomUUID().replaceAll("-","")].join("-"));
          if (onCard("OpenAI")) await click(onCard("OpenAI"));
          await click(onCard("Add connection"));
        },
      };
      await handoff("no-ai");
      await waitFor(() => onCard("Use Flux Router instead"));
      if (failed === "Other") { await click(onCard("Back")); await click(onCard("Other")); }
      if (failed === "Flux" || failed === "Paste") await click(onCard("Use Flux Router instead"));
      if (failed === "Paste") { Reflect.deleteProperty(window.muragebox!, "fluxSignin"); await click(onCard("Switch Ember on")); }
      await begin[failed]!();
      await finish[failed]!();
      await waitFor(() => onCard("Try again") || posts.length);
      expect({failed:!!onCard("Try again"),posts,draft:box().value}).toEqual({failed:true,posts:[],draft:words});
      Object.assign(window.muragebox!, {fluxSignin:signin});
      claude.in = false;
      starts = 0;

      const saved = failed === "Flux" || failed === "Paste";
      if (pressed === "Later" || pressed === "Try again") {
        hold = Promise.withResolvers<void>();
        await click(onCard(pressed));
        if (pressed === "Try again") await (failed === "Flux" ? waitFor(() => starts) : begin[failed]!());
      } else {
        await click(onCard("Paste a key instead"));
        if (pressed !== "Paste") {
          await click(onCard("Back"));
          if (pressed !== "Flux") { await click(onCard("Use an AI I already pay for")); await click(onCard(pressed)); }
        }
        await begin[pressed]!();
      }
      const way = pressed === "Try again" ? failed : pressed;
      // Nobody signed in for a connection that was saved before the press.
      const waits = pressed === "Flux" && saved;
      const elsewhere = arrives === "Flux key", other = key + "elsewhere";
      if (arrives === "Claude") claude.in = true;
      if (elsewhere) await save({action:saved ? "replace" : "connect",revision:(await request("flux-connection")).revision,key:other});
      const before = (await request("flux-connection")).revision;
      await act(async () => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("online")); });
      await pause(700);
      expect({posts,draft:box().value,lines:await lines(),turns:claudeTurns()+fluxTurns()}).toEqual({posts:[],draft:words,lines:[],turns:0});

      if (way !== "Later" && !waits) await finish[way]!();
      const send = way !== "Later" && !waits && !(elsewhere && (way === "Flux" || way === "Paste"));
      if (send) await waitForReceipt(() => claudeTurns() + fluxTurns() || onCard("Try again") || onCard("Send"));
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await pause(500);
      // A pick from this card belongs to this chat, the bot's own default stays.
      const seated = await chief();
      const picked = seated.tasks?.find((task:any) => task.threadId === bot.threadId)?.modelSelection ?? seated.modelSelection;
      expect({posts:posts.length,lines:await lines(),draft:box().value,claude:claudeTurns()})
        .toEqual({posts:send ? 1 : 0,lines:send ? [words] : [],draft:send ? "" : words,claude:send && way === "Claude" ? 1 : 0});
      if (send) expect({engine:picked.instanceId,connection:picked.connectionId})
        .toEqual({engine:way === "Claude" ? "verification" : "fuigo",connection:way === "Other" ? connection : undefined});
      // The revision covers every saved provider, so adding a key of another AI moves it too.
      if (elsewhere && way !== "Other") expect((await request("flux-connection")).revision).toBe(before);
      if (elsewhere) expect(JSON.parse(readFileSync(file("config.json"),"utf8")).flux.apiKey === other,"the key connected elsewhere is kept").toBe(true);
    },
  );


  it("a key of another AI saved before the list of AIs has arrived sends the job once, without a failure in between", async () => {
    await start("notes","calendar");
    chat.unmount();
    const list = Promise.withResolvers<void>();
    engines = list.promise;
    await show();
    signedOutClaude();
    window.muragebox!.mutateProviderConnection = async (change:object) => request("provider-connections/mutate",change);
    await handoff("no-ai");
    await waitFor(() => onCard("Use Flux Router instead"));
    await click(onCard("Back"));
    await click(onCard("Other"));
    const field = () => document.querySelector<HTMLInputElement>('[data-start-connect] [aria-label="Model API key"]');
    await waitFor(() => field() && !field()!.disabled);
    await type(field()!,["sk","proj",crypto.randomUUID().replaceAll("-","")].join("-"));
    if (onCard("OpenAI")) await click(onCard("OpenAI"));
    await click(onCard("Add connection"));
    await expect.poll(async () => (await request("provider-connections")).connections.some((row:any) => !row.legacy && row.state === "catalog-ready"),{timeout:7000}).toBe(true);
    await pause(400);
    const failed = !!onCard("Try again");
    await act(async () => list.resolve());
    await waitForReceipt(async () => onCard("Try again") || (!box().value && (await lines()).includes(words)));
    expect({failed,posts:posts.length,lines:await lines(),draft:box().value}).toEqual({failed:false,posts:1,lines:[words],draft:""});
  });


  it.each(["while the second key is being saved","together with the second","last"])("of two keys saved while the AIs are still searched, only the second pays for the job; the first one's answer comes %s", async when => {
    await start("notes","calendar");
    chat.unmount();
    const first = Promise.withResolvers<void>(), saving = Promise.withResolvers<void>();
    engines = first.promise;
    await show();
    signedOutClaude();
    const saved: string[] = [];
    window.muragebox!.mutateProviderConnection = async (change:object) => {
      const before = new Set((await request("provider-connections")).connections.map((row:any) => row.id));
      if (saved.length && when === "while the second key is being saved") await saving.promise;
      const next = await request("provider-connections/mutate",change);
      saved.push(next.connections.find((row:any) => !row.legacy && !before.has(row.id)).id);
      return next;
    };
    await handoff("no-ai");
    await waitFor(() => onCard("Use Flux Router instead"));
    await click(onCard("Back"));
    await click(onCard("Other"));
    const field = () => document.querySelector<HTMLInputElement>('[data-start-connect] [aria-label="Model API key"]');
    const add = async () => {
      await waitFor(() => field() && !field()!.disabled);
      await type(field()!,["sk","proj",crypto.randomUUID().replaceAll("-","")].join("-"));
      if (onCard("OpenAI")) await click(onCard("OpenAI"));
      await waitFor(() => onCard("Add connection")?.disabled === false);
      await click(onCard("Add connection"));
    };
    const listed = (count:number) => expect.poll(async () => (await request("provider-connections")).connections.filter((row:any) => !row.legacy && row.state === "catalog-ready").length,{timeout:7000}).toBe(count);
    await add();
    await listed(1);
    await pause(400);
    if (when === "last") engines = undefined;
    await add();
    if (when === "while the second key is being saved") {
      await act(async () => first.resolve());
      await pause(1000);
      expect({posts,draft:box().value}).toEqual({posts:[],draft:words});
      saving.resolve();
    } else if (when === "together with the second") {
      await listed(2);
      await pause(400);
      await act(async () => first.resolve());
    }
    await waitFor(() => accepted.length || onCard("Try again"));
    await act(async () => first.resolve());
    await pause(700);
    const paid = (await chief()).tasks?.find((task:any) => task.threadId === bot.threadId)?.modelSelection?.connectionId;
    expect({keys:saved.length,paid:saved.indexOf(paid),posts:posts.length,lines:await lines()}).toEqual({keys:2,paid:1,posts:1,lines:[words]});
  });


  it("the job runs once by itself on the ChatGPT plan just signed in to", async () => {
    await start("notes","chatgpt");
    await signInToChatGPT();
    await waitFor(codexTurns);
    await pause(500);
    expect({accepted:accepted.length,lines:await lines(),draft:box().value}).toEqual({accepted:1,lines:[words],draft:""});
  });


  it("a ChatGPT sign-in never sends the job through Codex's own paid provider, and Send still does", async () => {
    await start("notes","vendor");
    await signInToChatGPT();
    await waitFor(() => accepted.length || document.querySelector('[data-start-connect="later"]'));
    await pause(500);
    expect({accepted,lines:await lines(),turns:codexTurns(),draft:box().value,waiting:!!onCard("Send")})
      .toEqual({accepted:[],lines:[],turns:0,draft:words,waiting:true});
    await click(onCard("Send"));
    await waitFor(codexTurns);
    await pause(300);
    expect({accepted:accepted.length,lines:await lines()}).toEqual({accepted:1,lines:[words]});
  });


  it("a reopened waiting card leaves an unproven ChatGPT account for ordinary Send", async () => {
    await start("notes", "vendor");
    const first = Promise.withResolvers<{status: number; pressed: unknown}>();
    const fetchBefore = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetchBefore(input, init);
      if (new URL(String(input), server.info.url).pathname.endsWith("/messages") && init?.method === "POST") {
        first.resolve({ status:response.status, pressed:JSON.parse(String(init.body)).pressed });
      }
      return response;
    });
    await signInToChatGPT();
    await waitFor(later);
    expect(await first.promise).toMatchObject({ status:409, pressed:{ way:"codex", account:null } });
    await reload();
    expect({ draft:box().value, posts:posts.length, turns:codexTurns(), lines:await lines() })
      .toEqual({ draft:words, posts:1, turns:0, lines:[] });
    const second = Promise.withResolvers<{status: number; pressed: unknown}>();
    const fetchAfter = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetchAfter(input, init);
      if (new URL(String(input), server.info.url).pathname.endsWith("/messages") && init?.method === "POST") {
        second.resolve({ status:response.status, pressed:JSON.parse(String(init.body)).pressed });
      }
      return response;
    });
    await waitFor(() => sendWaiting()?.disabled === false);
    await click(sendWaiting());
    expect(await second.promise).toEqual({ status:202, pressed:undefined });
    await waitFor(codexTurns);
    await waitFor(() => !box().value);
    expect({ turns:codexTurns(), lines:await lines(), draft:box().value }).toEqual({ turns:1, lines:[words], draft:"" });
  });


  it("connecting Flux Router for a calendar already there never sends through Codex's paid provider, and Send still does", async () => {
    await start("notes","vendor");
    chat.unmount();
    const model = (await request("instances?fresh=1")).instances.find((row:any) => row.instanceId === "codex").models.default;
    expect(model).toContain("vendor");
    await request("bots/" + bot.id, {modelSelection:{instanceId:"codex",model}}, "PATCH");
    await show();
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      if (new URL(String(input),server.info.url).pathname !== "/api/connectors") return original(input,init);
      return Response.json({configured:true,fluxConfigured:true,broker:"flux",services:{outlook:{connected:false,accounts:[]},googlecalendar:{connected:true,accounts:[]}}});
    });
    await handoff("calendar");
    await waitFor(() => button("Connect Flux Router"));
    await click(button("Connect Flux Router"));
    await waitFor(() => accepted.length || document.querySelector('[data-start-connect="later"]'));
    await pause(500);
    expect({accepted,turns:codexTurns(),draft:box().value,waiting:!!onCard("Send")}).toEqual({accepted:[],turns:0,draft:words,waiting:true});
    await click(onCard("Send"));
    await waitFor(codexTurns);
    await pause(300);
    expect({accepted:accepted.length,lines:await lines()}).toEqual({accepted:1,lines:[words]});
  });


  it.each(["chooser","approval"])("a Flux account replaced while the calendar's %s is open leaves the job, and Send asks again", async open => {
    await start("notes","fuigo");
    const original = globalThis.fetch;
    let active = false, alias = "", asked:string[] = [], opened = 0;
    Object.assign(window.muragebox!, {openExternal:async () => { opened++; }});
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const path = new URL(String(input),server.info.url).pathname;
      if (path === "/api/connectors") return Response.json({configured:true,fluxConfigured:true,broker:"flux",
        services:{outlook:{connected:false,accounts:[]},googlecalendar:{connected:active,accounts:alias ? [{alias,status:active ? "ACTIVE" : "INITIATED"}] : []}}});
      if (path.endsWith("/authorize")) {
        // The provider is a stand-in. The server refuses another account than the one asked for (composio-flux-broker.test.ts).
        const body = JSON.parse(String(init?.body));
        asked.push(body.flux);
        if (body.flux && body.flux !== (await request("flux-connection")).revision) return Response.json({error:"changed"},{status:409});
        alias = body.alias;
        return Response.json({url:"https://calendar.example.invalid/approve"});
      }
      return original(input,init);
    });
    await handoff("calendar");
    await waitFor(() => button("Switch Ember on"));
    await click(button("Switch Ember on"));
    await waitFor(() => button("Google Calendar"));
    const first = (await request("flux-connection")).revision;
    const replace = () => save({action:"replace",revision:first,key:key+"b"});
    if (open === "chooser") await replace();
    await click(button("Google Calendar"));
    if (open === "approval") { await waitFor(() => opened); await replace(); active = true; }
    await waitFor(() => accepted.length || document.querySelector('[data-start-connect="later"]'));
    await pause(500);
    expect({accepted,lines:await lines(),turns:fluxTurns(),draft:box().value,asked}).toEqual({accepted:[],lines:[],turns:0,draft:words,asked:[first]});
    active = false; alias = "";
    await click(onCard("Send"));
    await waitFor(() => button("Google Calendar"));
    await click(button("Google Calendar"));
    await waitFor(() => opened === (open === "chooser" ? 1 : 2));
    active = true;
    await waitFor(() => fluxTurns());
    expect({accepted:accepted.length,lines:await lines(),asked:asked.at(-1) === (await request("flux-connection")).revision}).toEqual({accepted:1,lines:[words],asked:true});
  });


  it.each(["card","legacy"])("a paste whose opening reading got no answer keeps the connection made meanwhile on the %s", async path => {
    await start("notes","fuigo");
    const original = globalThis.fetch;
    let silent = false;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      if (silent && String(input).endsWith("/api/flux-connection")) throw new TypeError("No answer");
      return original(input,init);
    });
    if (path === "card") {
      Reflect.deleteProperty(window.muragebox!, "fluxSignin");
      await handoff("no-ai");
      await waitFor(() => button("Switch Ember on"));
      silent = true;
      await click(button("Switch Ember on"));
    } else {
      await type(input(), words);
      await click(go());
      silent = true;
      await click(button("Connect by hand"));
    }
    await pause(300);
    silent = false;
    await save({action:"connect",revision:(await request("flux-connection")).revision,key:key+"c"});
    const {revision} = await request("flux-connection");
    const field = () => document.querySelector<HTMLInputElement>('input[name="flux"],input[name="flux-router-key"]')!;
    await type(field(),key);
    await click(field().form?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? button("Connect"));
    await pause(900);
    expect({kept:(await request("flux-connection")).revision === revision,accepted,draft:box().value}).toEqual({kept:true,accepted:[],draft:words});
    // The pasted words are gone with it: a second press cannot carry them over the other connection either.
    if (path === "legacy") expect(field()?.value ?? "").toBe("");
  });
}

export function deliveryCases() {
  it.each([
    {at:"a new Flux Router sign-in",engine:"fuigo",path:[],says:byItself},
    {at:"a Flux Router key saved before",engine:"existing",path:["Use Flux Router instead"],says:forSend},
    {at:"Claude",engine:"out",path:["Back","Claude"],says:byItself},
    {at:"ChatGPT signed in already",engine:"chatgpt",path:["ChatGPT"],says:forSend,reason:"paid" as const},
    {at:"ChatGPT",out:true,engine:"chatgpt",path:["ChatGPT"],says:byItself,reason:"paid" as const},
    {at:"Codex on its own provider",out:true,engine:"vendor",path:["ChatGPT"],says:forSend,reason:"paid" as const},
    {at:"the list of plans",engine:"fuigo",path:["Use an AI I already pay for"],says:forSend},
    {at:"Gemini",engine:"fuigo",path:["Use an AI I already pay for","Gemini"],says:forSend},
    {at:"Grok",engine:"fuigo",path:["Use an AI I already pay for","Grok"],says:forSend},
    {at:"another AI's key",engine:"fuigo",path:["Use an AI I already pay for","Other"],says:byItself},
  ])("the card says the job starts by itself only where it does: $at", async ({engine,path,says,reason,out}) => {
    await start("notes",engine);
    const original = globalThis.fetch;
    if (out) vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const response = await original(input,init);
      if (new URL(String(input),server.info.url).pathname !== "/api/instances") return response;
      const data = await response.json();
      const row = data.instances.find((row:any) => row.instanceId === "codex");
      row.snapshot = {...row.snapshot,authenticated:false,billing:undefined};
      return Response.json(data);
    });
    await handoff(reason ?? "no-ai");
    for (const label of path) { await waitFor(() => onCard(label)); await click(onCard(label)); }
    await waitFor(() => onCard("Switch Ember on") || onCard("Back"));
    // The card shows which state of Codex it has read: signed out, or ready for Send.
    const read = () => out ? document.querySelector("[data-start-connect]")?.textContent?.includes("please sign in to ChatGPT") : !reason || !!onCard("Send");
    await waitFor(read);
    expect(read()).toBe(true);
    await pause(300);
    expect(promise()).toEqual(says);
  });


  it.each(["browser","paired"])("a Cloud home's card says the job starts by itself only where it does: %s", async way => {
    await start("notes");
    document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
    if (way === "paired") vi.stubGlobal("muragecloud", {requestSignIn:async () => ({requested:true})});
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) =>
      String(input).endsWith("/setup?engines=1") ? Response.json(await request("setup?engines=1")) : original(input,init));
    await handoff("ready");
    await waitFor(() => onCard("Sign in to Claude"));
    expect(promise()).toEqual(way === "browser" ? byItself : forSend);
  });


  it("a setup page that can't open says so and can be tried again", async () => {
    await start("notes","fuigo");
    let refuse = true;
    const opened:string[] = [];
    Object.assign(window.muragebox!, {openExternal:async (url:string) => { if (refuse) throw new Error("no browser"); opened.push(url); }});
    await handoff("paid");
    await waitFor(() => onCard("ChatGPT"));
    await click(onCard("ChatGPT"));
    const said = () => [...document.querySelectorAll("[data-start-connect] [role=alert]")].map(line => line.textContent);
    await click(onCard("Set up Codex"));
    await pause(100);
    expect(said()).toEqual(["Could not open your browser. Try again."]);
    refuse = false;
    await click(onCard("Set up Codex"));
    await pause(100);
    expect({said:said(),opened}).toEqual({said:[],opened:["https://github.com/openai/codex"]});
  });


  it("a list of AIs that can't be read is said on the card until it can", async () => {
    await start("notes","out");
    const original = globalThis.fetch;
    let silent = true;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      if (silent && String(input).includes("/instances?fresh")) throw new TypeError("No answer");
      return original(input,init);
    });
    await handoff("paid");
    await waitFor(() => onCard("Claude"));
    const said = () => [...document.querySelectorAll("[data-start-connect] [role=alert]")].map(line => line.textContent);
    await waitFor(() => said().length);
    expect(said()).toEqual(["I couldn't confirm the connection. Please try again."]);
    silent = false;
    await waitFor(() => !said().length);
    expect({said:said(),posts,draft:box().value}).toEqual({said:[],posts:[],draft:words});
  });


  it("the person's own Send of a calendar job stops when its Flux account changes on the way", async () => {
    await start("notes","vendor");
    chat.unmount();
    const model = (await request("instances?fresh=1")).instances.find((row:any) => row.instanceId === "codex").models.default;
    await request("bots/" + bot.id, {modelSelection:{instanceId:"codex",model}}, "PATCH");
    await save({action:"connect",revision:(await request("flux-connection")).revision,key});
    await show();
    const original = globalThis.fetch;
    let swap = false;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const path = new URL(String(input),server.info.url).pathname;
      if (path === "/api/connectors") return Response.json({configured:true,fluxConfigured:true,broker:"flux",services:{outlook:{connected:false,accounts:[]},googlecalendar:{connected:true,accounts:[]}}});
      if (swap && path.endsWith("/messages") && init?.method === "POST") {
        swap = false;
        await save({action:"replace",revision:(await request("flux-connection")).revision,key:key+"b"});
      }
      return original(input,init);
    });
    await handoff("calendar");
    await waitFor(() => onCard("Send"));
    expect(accepted).toEqual([]);
    swap = true;
    await click(onCard("Send"));
    await waitFor(() => !swap && (accepted.length || onCard("Send")));
    await pause(500);
    expect({accepted,lines:await lines(),turns:codexTurns(),draft:box().value,waiting:!!onCard("Send")}).toEqual({accepted:[],lines:[],turns:0,draft:words,waiting:true});
    await click(onCard("Send"));
    await waitFor(codexTurns);
    await pause(300);
    expect({accepted:accepted.length,lines:await lines(),turns:codexTurns()}).toEqual({accepted:1,lines:[words],turns:1});
  });


  it("Go's choice closes when Claude was signed in elsewhere, and the next Go sends once through Claude", async () => {
    await start("notes","existing");
    engineLogin();
    await type(input(), words);
    await click(go());
    await waitFor(() => button("Use Flux Router instead"));
    expect(choice()).toContain("is signed out");
    signInAs("account");
    await request("instances?fresh=1");
    await expect.poll(async () => (await request("setup")).agents.map((row:any) => row.id), {timeout:10_000}).toContain("verification");
    await act(async () => { await readSetupView(true); });
    await waitFor(() => !choice().length);
    await pause(300);
    expect({says:choice(),go:!!go(),posts,draft:box().value}).toEqual({says:[],go:true,posts:[],draft:words});
    await click(go());
    await waitFor(claudeTurns);
    expect({flux:fluxTurns(),claude:claudeTurns(),lines:await lines(),sends:accepted.length}).toEqual({flux:0,claude:1,lines:[words],sends:1});
  });


  it("Go's choice stays through its own sign-in when Claude reads as ready before that sign-in ends, and sends once", async () => {
    await start("notes","existing");
    const login = engineLogin();
    await type(input(), words);
    await click(go());
    await waitFor(() => document.querySelector("[data-engine-signin-button]"));
    await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-button]"));
    await waitFor(() => document.querySelector("[data-engine-signin-open]"));
    await click(document.querySelector<HTMLButtonElement>("[data-engine-signin-open]"));
    signInAs("account");
    await request("instances?fresh=1");
    await expect.poll(async () => (await request("setup")).agents.map((row:any) => row.id), {timeout:10_000}).toContain("verification");
    await act(async () => { await readSetupView(true); });
    await pause(300);
    expect({open:!!document.querySelector("[data-engine-signin-dialog]"),posts,draft:box().value}).toEqual({open:true,posts:[],draft:words});
    await act(async () => login.closed({id:"session",result:"signed-in"}));
    await waitFor(claudeTurns);
    await pause(300);
    expect({flux:fluxTurns(),claude:claudeTurns(),lines:await lines(),sends:accepted.length}).toEqual({flux:0,claude:1,lines:[words],sends:1});
  });


  it.each(["no key","a saved key"])("an only engine whose sign-in can't be read is offered beside Flux Router, %s", async saved => {
    await start("notes","cursor");
    engineLogin();
    if (saved === "a saved key") {
      chat.unmount();
      await save({action:"connect",revision:(await request("flux-connection")).revision,key});
      await show();
    }
    await type(input(), words);
    await click(go());
    await waitFor(() => button("Back") || posts.length);
    await pause(300);
    expect({signIn:document.querySelector("[data-engine-signin-button]")?.textContent,says:choice().includes("is signed out"),
      flux:!!button("Sign in with Flux Router") || !!button("Use Flux Router instead"),posts,draft:box().value})
      .toEqual({signIn:"Sign in to Cursor",says:false,flux:true,posts:[],draft:words});
  });


  it("Go on a resumed Brief offers the morning routine only after delivery", async () => {
    await start("brief");
    const offer = () => button("Yes, every day at 8");
    expect(offer()).toBeUndefined();
    await click(go());
    await waitFor(() => accepted.length && button("Take something else off my plate"));
    expect({lines:await lines(), offered:!!offer(), routines:(await request("routines")).routines.length})
      .toEqual({lines:[jobTitle("brief")], offered:true, routines:0});
    await waitFor(() => !offer()!.disabled);
    await click(offer());
    await waitFor(() => document.body.textContent?.includes("Morning brief saved"));
    expect((await request("routines")).routines).toMatchObject([{enabled:true,schedule:{time:"08:00",weekdays:[0,1,2,3,4,5,6]}}]);
  });

  it.each((["Brief","starter"] as const).flatMap(path => [
    ["pin", "Runs on Flux credit."],
    ["ready", "Runs on Verification fixture subscription."],
    ["metered", "Runs on Verification fixture, you pay them."],
    ["unknown", unsure("Verification fixture")],
    ["vendor", unsure("vendor")],
    // Ember cannot run on Pi. Any other bot can, and gets the same offer.
    ...path === "Brief" ? [] : [["pi/groq", "Runs on Groq, you pay them."], ["pi/workshop", unsure("workshop")],
      ["pi/groq", "Runs on Groq, you pay them. When this engine is at its limit: Runs on Verification fixture subscription.", "with a backup"]],
  ].map(([engine, payer, backup = ""]) => [path, engine!, backup, payer!] as const)))("the %s offer names who pays for the routine before it is saved, %s %s", async (path, engine, backup, payer) => {
    await start(path === "Brief" ? "brief" : "notes", engine);
    const claude = (await chief()).modelSelection;
    if (engine === "vendor" || engine.startsWith("pi/")) {
      const {instanceId, models} = (await request("instances")).instances.find((row:any) => ["piAgent","codex"].includes(row.driverKind));
      const modelSelection = {instanceId, model:models.default};
      if (engine === "vendor") await request("bots/" + bot.id, {settingsScope:"defaults",modelSelection}, "PATCH");
      else other = (await request("bots", {name:"Helper",modelSelection})).bot.id;
      const row = await chief();
      await request("bots/" + row.id + "/tasks/" + row.threadId, {modelSelection:{instanceId:"verification",model:claude.model}}, "PATCH");
      if (backup) await request("bots/" + row.id + "/limit-backup", {selection:{instanceId:"verification",model:claude.model},routines:true}, "PUT");
      if (path === "Brief") {
        chat.unmount();
        await show();
      }
    }
    const wait = (label:string) => waitFor(() => accepted.length && button(label));
    if (path === "Brief") {
      await click(go());
      await wait("Yes, every day at 8");
    } else {
      chat.unmount();
      await show(true);
      const { kinds } = await import("@/lib/ember-starters");
      const { starterRequest } = await import("@/lib/ember-start");
      await type(box(), starterRequest(kinds[1], kinds[1].points[0]));
      await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true})); });
      await wait("Save routine");
    }
    const save = button(path === "Brief" ? "Yes, every day at 8" : "Save routine")!;
    const says = () => document.querySelector("[data-routine-payer]")?.textContent;
    await waitFor(() => !save.disabled && says());
    const used = (await chief()).tasks.find((task:any) => task.threadId === bot.threadId)?.modelSelection ?? claude;
    const answered = used.instanceId === "verification" ? used.connectionId : used.instanceId;
    await waitFor(() => says() === payer);
    expect({answered, says:says(), routines:(await request("routines")).routines.length})
      .toEqual({answered:undefined, says:payer, routines:0});
    await click(save);
    await waitFor(() => button("Edit") || document.body.textContent?.includes("Morning brief saved"));
    expect((await request("routines")).routines).toMatchObject([{enabled:true, botId:bot.id}]);
  });


  it("a slow selected engine stays checking through Go and never offers a substitute", async () => {
    await start("notes","calendar");
    writeFileSync(file("pending"), "");
    await server.restart();
    await authenticate();
    const original = globalThis.fetch;
    let pending = false;
    vi.stubGlobal("fetch", async (input:RequestInfo | URL, init?:RequestInit) => {
      const response = await original(input, init);
      if (String(input).includes("setup?engines=1")) {
        const { engines } = await response.clone().json();
        pending ||= engines.some((row:any) => row.id === "verification" && row.status === "pending");
      }
      return response;
    });
    await handoff("no-ai");
    await waitFor(() => pending);
    await pause(300);
    writeFileSync(file("release"), "");
    expect(pending).toBe(true);
    expect({step:document.querySelector("[data-start-connect]")?.getAttribute("data-start-connect"), posts, draft:box().value})
      .toEqual({step:"check",posts:[],draft:words});
    await waitFor(() => accepted.length);
    expect({engine:(await chief()).modelSelection.instanceId, lines:await lines()}).toEqual({engine:"verification",lines:[words]});
  });


  it.each(["restart","refresh"])("a slow engine on resumed Notes keeps Go waiting without offering Flux on %s", async path => {
    await start("notes","calendar");
    if (path === "restart") chat.unmount();
    else await type(input(),words);
    writeFileSync(file("pending"), "");
    await server.restart();
    await authenticate();
    if (path === "restart") {
      await show();
      await type(input(),words);
    } else {
      await act(async () => { forgetSetupView(); await readSetupView(true); });
    }
    await click(go());
    writeFileSync(file("release"), "");
    expect({checking:document.body.textContent?.includes("Checking the connection"), flux:!!button("Sign in with Flux Router"), posts, draft:box().value})
      .toEqual({checking:true,flux:false,posts:[],draft:words});
    await waitFor(() => go()?.disabled === false);
    await click(go());
    await waitFor(() => accepted.length);
    expect(await lines()).toEqual([words]);
  });


  it("typed Stop still stops another window's turn after a waiting job is refused as busy", async () => {
    await start("notes", "existing");
    const earlier = "Work from the other window";
    const refusal = Promise.withResolvers<{status: number; error: string}>();
    let stopReceipt: unknown;
    await pressPlan(async send => {
      if (posts.length) {
        const response = await send();
        stopReceipt = await response.clone().json();
        return response;
      }
      await request(`bots/${bot.id}/messages`, { threadId:bot.threadId, text:earlier, stamp:(await request("forget-stamp")).stamp });
      await expect.poll(async () => !!(await chief()).busy, {timeout:7000}).toBe(true);
      const response = await send();
      refusal.resolve({ status:response.status, error:(await response.clone().json()).error });
      return response;
    });
    await waitFor(later);
    expect(await refusal.promise).toEqual({ status:409, error:expect.stringContaining("bot is busy") });
    expect({ busy:!!(await chief()).busy, draft:box().value }).toEqual({ busy:true, draft:words });
    await type(box(), "stop");
    const cardAfterEdit = !!later();
    await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true})); });
    await waitFor(() => stopReceipt);
    expect(stopReceipt).toMatchObject({ ok:true, stopped:true });
    expect(stopReceipt).not.toHaveProperty("unconfirmed", true);
    await expect.poll(async () => !!(await chief()).busy, {timeout:7000}).toBe(false);
    expect({ cardAfterEdit, card:!!later(), lines:await lines(), draft:box().value })
      .toEqual({ cardAfterEdit:false, card:false, lines:[earlier], draft:"" });
  });


  it.each(["newline", "edited"])("a waiting job in the write queue survives reload and %s without a duplicate", async edit => {
    let phase = "mount";
    const started = performance.now();
    onTestFailed(() => { console.info("waiting job receipt", { edit, phase, ms: Math.round(performance.now() - started), posts: posts.length, accepted: accepted.length }); });
    await start("notes", "existing");
    const edited = edit === "edited";
    const text = edited ? `${words} tomorrow` : `${words}\n`;
    const db = new DatabaseSync(file("messages.db"));
    const original = Promise.withResolvers<Response>();
    let first: string | undefined;
    let locked = false;
    try {
      phase = "send under write lock";
      await pressPlan(send => {
        db.exec("BEGIN IMMEDIATE");
        locked = true;
        void send().then(original.resolve, original.reject);
        return new Promise<Response>(() => {});
      });
      await waitFor(() => posts.length);
      first = posts[0];
      expect(first).toBeTruthy();
      const lookup = () => transport(`${server.info.url}/api/sends/${bot.threadId}/${first}`, { headers });
      await pause(300);
      expect([404, 200]).toContain((await lookup()).status);
      expect(await lines()).toEqual([]);
      phase = "reload while waiting";
      await reload();
      await waitFor(later);
      expect(box().value).toBe(words);
      // The local budget can elapse while the server is still checking or waiting to write.
      const now = Date.now.bind(Date);
      if (edited) vi.spyOn(Date, "now").mockImplementation(() => now() + OWNER_SEND_QUEUE_MS);
      phase = "edit and send while waiting";
      await type(box(), text);
      expect(!!later()).toBe(!edited);
      await click(sendWaiting());
      if (!edited) await waitFor(() => posts.length === 2);
      else await pause(500);
      expect(posts).toEqual(edited ? [first] : [first, first]);
    } finally {
      if (locked) db.exec("ROLLBACK");
      db.close();
    }
    phase = "first accepted receipt";
    const status = (await original.promise).status;
    if (!edited) {
      await waitFor(() => !box().value);
      const prompts = () => log(server.fixtureDumpLogPath).filter(line => line.includes(words));
      await waitFor(() => prompts().length);
      expect({ status, lines:await lines(), draft:box().value, prompts:prompts().length }).toEqual({ status:202, lines:[words], draft:"", prompts:1 });
      return;
    }
    await waitFor(() => !box().readOnly && !later());
    expect({ status, lines:await lines(), draft:box().value, posts:posts.length }).toEqual({ status:202, lines:[words], draft:text, posts:1 });
    phase = "edited message delivery";
    const earlierArrived = () => document.body.textContent?.includes("Your earlier message already reached the bot.");
    await waitForReceipt(() => sendWaiting()?.disabled === false);
    const alreadyShown = earlierArrived();
    await click(sendWaiting());
    await waitForReceipt(() => posts.length === 2 || (!alreadyShown && earlierArrived()));
    if (posts.length === 1) {
      expect({ posts, accepted, draft: box().value, lines: await lines() })
        .toEqual({ posts: [first], accepted: [first], draft: text, lines: [words] });
      await waitForReceipt(() => sendWaiting()?.disabled === false);
      await click(sendWaiting());
    }
    await waitForReceipt(() => accepted.length === 2);
    expect(posts).toEqual([first, expect.any(String)]);
    expect(posts[1]).not.toBe(first);
    expect(accepted).toEqual(posts);
    await waitFor(() => log(server.fixtureDumpLogPath).some(line => line.includes(text)));
    await waitForReceipt(async () => (await lines()).includes(text));
    expect(await lines()).toEqual([words, text]);
  });


  it("a waiting job edited after a missing receipt survives a second reload", async () => {
    await start("notes", "existing");
    const release = Promise.withResolvers<void>();
    const original = Promise.withResolvers<Response>();
    const text = `${words} tomorrow`;
    let first = "";
    try {
      await pressPlan((send, id) => {
        first = id;
        const reply = release.promise.then(send);
        void reply.then(original.resolve, original.reject);
        return reply;
      });
      await waitFor(() => first);
      expect(first).toBeTruthy();
      await reload();
      await waitFor(later);
      await type(box(), text);
      await reload();
      await waitFor(() => sendWaiting()?.disabled === false);
      expect((await transport(`${server.info.url}/api/sends/${bot.threadId}/${first}`, { headers })).status).toBe(404);
      await click(sendWaiting());
      await pause(500);
      expect({ posts, draft:box().value, card:!!later(), lines:await lines() }).toEqual({ posts:[], draft:text, card:false, lines:[] });
      deaf = true;
    } finally { release.resolve(); }
    expect((await original.promise).status).toBe(202);
    const shown = () => [...document.querySelectorAll('[data-testid="msg-bubble"]')].some(bubble => bubble.textContent?.trim() === words);
    await waitFor(shown);
    expect({ posts, lines:await lines(), draft:box().value, shown:shown() }).toEqual({ posts:[first], lines:[words], draft:text, shown:true });
  });


  it("another device's selection cannot receive Send from a restored waiting card", async () => {
    await start("notes", "existing");
    const own = (await chief()).modelSelection, path = `bots/${bot.id}`;
    const flux = {instanceId:(await request("instances")).instances.find((row:any) => row.driverKind === "fuigoAgent").instanceId, model:"flux-fast"};
    let refused = false;
    await pressPlan(async send => {
      await request(path, {modelSelection:flux}, "PATCH");
      void send().then(response => { refused = response.status === 409; });
      return new Promise<Response>(() => {});
    });
    await waitFor(() => refused);
    expect(refused).toBe(true);
    await request(path, {modelSelection:own}, "PATCH");
    await reload();
    await waitFor(later);
    await pause(200);
    deaf = true;
    await request(path, {modelSelection:flux}, "PATCH");
    await click(waitingCardSend());
    await waitFor(() => posts.length === 2 && (!!later() || accepted.length > 0));
    expect({ lines:await lines(), draft:box().value, card:!!later(), posts:posts.length }).toEqual({ lines:[], draft:words, card:true, posts:2 });
  });


  it.each(["refused", "accepted", "still being checked"])("a waiting job the server %s, its answer lost and the window opened again after Stop, never starts twice or by itself", async became => {
    await start("notes", "existing");
    const own = (await chief()).modelSelection, path = `bots/${bot.id}`;
    const flux = {instanceId:(await request("instances")).instances.find((row:any) => row.driverKind === "fuigoAgent").instanceId, model:"flux-fast"};
    let answered: number | undefined;
    await pressPlan(async send => {
      if (became === "refused") await request(path, {modelSelection:flux}, "PATCH");
      if (became === "still being checked") await slowCheck();
      void send().then(response => { answered = response.status; });
      return new Promise<Response>(() => {});
    });
    await waitFor(() => posts.length && (answered || became === "still being checked"));
    await pause(300);
    expect({answered, posts:posts.length}).toEqual({answered:became === "refused" ? 409 : became === "accepted" ? 202 : undefined, posts:1});
    await request(path, {modelSelection:own}, "PATCH");
    if (became === "refused") await stopChat();
    fieldless = became !== "refused"; // a first message closes the first task
    await reload();
    // Nobody can say yet: the words wait with their Send, and leave as their message arrives.
    if (became === "still being checked") { await waitFor(later); rmSync(file("slow")); }
    await waitForReceipt(async () => became === "refused" ? later() : !box().value && (await lines()).includes(words));
    await pause(1500);
    const kept = became === "refused";
    expect({posts:posts.length, lines:await lines(), draft:box().value, editable:!box().readOnly, card:!!later()})
      .toEqual({posts:1, lines:kept ? [] : [words], draft:kept ? words : "", editable:true, card:kept});
    if (!kept) return;
    await slowCheck();
    await click(waitingCardSend());
    await waitFor(() => posts.length === 2);
    expect({ answered:accepted.length, lines:await lines() }).toEqual({ answered:0, lines:[] });
    rmSync(file("slow"));
    await waitFor(() => accepted.length);
    await pause(300);
    expect({lines:await lines(), sends:accepted.length, draft:box().value}).toEqual({lines:[words], sends:1, draft:""});
  });


  it("a waiting job whose server ended during its check stays for Send once Stop is confirmed", async () => {
    await start("notes", "existing");
    // The event stream of this window ends with the server; the window itself stays open.
    chat.unmount();
    vi.stubGlobal("EventSource", class { close() {} });
    await show();
    let cut = false;
    await pressPlan(async send => {
      if (posts.length) return send();
      await slowCheck();
      return send().catch(error => { cut = true; throw error; });
    });
    await waitFor(() => posts.length);
    await pause(300);
    offline = true;
    await server.restart();
    await waitFor(() => cut);
    expect(cut, "the server ended before it answered").toBe(true);
    rmSync(file("slow"));
    await authenticate();
    await stopChat();
    offline = false;
    await waitFor(() => later() || accepted.length);
    await pause(1500);
    expect({posts:posts.length, lines:await lines(), draft:box().value, editable:!box().readOnly, card:!!later()})
      .toEqual({posts:1, lines:[], draft:words, editable:true, card:true});
    await slowCheck();
    await click(waitingCardSend());
    await waitFor(() => posts.length === 2);
    expect({ answered:accepted.length, lines:await lines() }).toEqual({ answered:0, lines:[] });
    rmSync(file("slow"));
    await waitFor(() => accepted.length);
    await pause(300);
    expect({lines:await lines(), sends:accepted.length, draft:box().value}).toEqual({lines:[words], sends:1, draft:""});
  });
}
