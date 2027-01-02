// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// SIGNINNOTICE-1029: a sign-in from Settings says how many questions still wait, and the list of engines is read again at the same moment.
// The engine is signed in then, so its set-up card goes; the count has to stay until Done. Booted server, real store and refresh, the real
// page, button, dialog and desktop login runner. Only the sign-in program itself is this test's.
import { act, createElement as h } from "react";
import { EventEmitter } from "node:events";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createLocalEngineLogin, LOCAL_ENGINE_LOGIN_CHANNELS as channels } from "../../electron/engine-login-local.mjs";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { setDesktopSurfaceSecretForTest } from "../lib/live-events";
import "../lib/settings-copy";
import { StoreProvider, useStore, type InstanceInfo } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { EnginesSettings } from "./EnginesSettings";

const LINE = "You're signed in. 1 question is waiting in your chat. Open it and press Send again.";
let server: VerificationServer, headers: Record<string, string>, restore: () => void;
const transport = globalThis.fetch;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await transport(server.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const flag = () => join(server.info.dataDir, "signedout-flag");

beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
    const driver = makeLateTerminalDriver();
    BUILT_IN_DRIVERS.push({ ...driver, async create(input) { return { ...await driver.create(input), async checkReply() { return 'ready'; } }; }, install: { command: { linux: 'fixture' }, signInCommand: 'fixture login', docsUrl: 'https://docs.invalid' } });
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir, 'config.json'), cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.instances.fixture = { driver: 'fakeLateTerminal', displayName: 'Fixture engine', environment: { FAKE_LATE_SIGNED_OUT: path.join(dir, 'signedout-flag'), FAKE_LATE_BILLING: 'unknown' } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  headers = {};
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  setDesktopSurfaceSecretForTest(headers["x-murage-surface-secret"]!);
  restore = installDOMHarness();
}, 120_000);
afterAll(async () => { restore?.(); await server?.close(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); Reflect.deleteProperty(window, "muragebox"); });

const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await check());) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); }); }
};
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(one => one.textContent?.trim() === label);

it("the waiting count stays until Done while the engines are read again", async () => {
  writeFileSync(flag(), "");
  const bot = (await api("POST", "/api/bots", { name: "Sable", modelSelection: { instanceId: "fixture", model: "late-1" } })).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "What is on my list?" });
  await until("the question stopped", async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages.some((row: any) => row.tool?.authRequired));

  const events = new EventEmitter(), child = new EventEmitter();
  const sender = Object.assign(new EventEmitter(), { send: (channel: string, value: unknown) => events.emit(channel, value) });
  const runner = createLocalEngineLogin({ platform: "darwin", spawn: () => child, killTree() {}, async api(path: string, body: any) {
    const reply = await api("POST", path, body);
    return path.endsWith("recipe") && reply.status === 200 && !body.cancelAttempt ? { status: 200, body: { ...reply.body, kind: "headless", driverKind: "fakeLateTerminal", argv: ["fixture"], env: {} } } : reply;
  } });
  const hear = (channel: string) => (fn: (value: any) => void) => { events.on(channel, fn); return () => { events.off(channel, fn); }; };
  (window as any).muragebox = { platform: "darwin", localEngineLogin: {
    preview: (request: object) => runner.preview({ sender, ...request } as any), start: (request: object) => runner.start({ sender, ...request } as any),
    stop: (request: object) => runner.stop({ sender, ...request } as any), openTerminal: vi.fn(), onData: hear(channels.data), onClosed: hear(channels.closed),
  } };
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", class { onopen = null; onerror = null; onmessage = null; close() {} });
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => transport(String(input).startsWith("/") ? server.info.url + input : input, init));

  let listed: InstanceInfo | undefined;
  function Page() { listed = useStore().state.instances.find(one => one.instanceId === "fixture"); return h(EnginesSettings); }
  mount(h(StoreProvider, null, h(Page)));
  const signIn = () => button("Sign in to Fixture engine");
  await until("the sign-in button", () => listed?.snapshot.authenticated === false && !!signIn()).catch(error => { throw new Error(`${error.message} ${JSON.stringify(listed)} ${document.body.textContent}`); });
  const words = () => document.querySelector("dialog[open]")?.textContent ?? "";
  await act(async () => signIn()!.click());
  await until("the sign-in program runs", () => child.listenerCount("close") > 0);

  rmSync(flag());
  await act(async () => { child.emit("close", 0); });
  await until("the sign-in is confirmed", async () => (await api("GET", "/api/instances?fresh=1")).body.instances.find((one: any) => one.instanceId === "fixture").snapshot.authenticated === true);
  // the person comes back from the browser: the window reads the engines again
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await until("the page lists the engine as signed in", () => listed?.snapshot.authenticated === true);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 3500)); });
  expect(words()).toContain(LINE);

  await act(async () => button("Done")!.click());
  expect(words()).toBe("");
  await until("the list is fresh", () => !!document.body.textContent?.includes("To use another account"));
  expect(existsSync(flag())).toBe(false);
}, 90_000);
