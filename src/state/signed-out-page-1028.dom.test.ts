// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This device is signed out while a chat is open (another window did it, or the owner removed the device): the real store, gate, composer
// and drafts. Nothing of the chat is left in the page or in the store, the card is all there is, and an unsent draft is there again after
// the next sign-in, as after a reload.
import { act } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness } from "../testing/dom-harness";
import { A, browser, flush } from "../testing/account-drafts";

let device: ReturnType<typeof browser>, restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  HTMLElement.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); device = browser(); device.gated = true; });
afterEach(() => {
  cleanup(); device.dispose();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "locks");
});

const SAID = "the harbour plan";
const card = () => document.querySelector('[role="alertdialog"]');
const words = (page: Awaited<ReturnType<typeof device.open>>) => ({ page: document.body.textContent!.includes(SAID), store: JSON.stringify(page.held()).includes(SAID) });
/** The text the box shows once this device is signed in again: a new load of the page. */
async function signedInAgain(page: Awaited<ReturnType<typeof device.open>>) {
  page.close(); device.revoked = false;
  const next = await device.open(A);
  return next.text();
}

it("takes the chat out of the page and out of the store, and a late answer does not bring it back", async () => {
  const page = await device.open(A);
  await page.say(SAID);
  expect([words(page), card()], "setup: the chat is on screen").toEqual([{ page: true, store: true }, null]);
  const before = page.held().state;
  await page.revoke();
  expect(words(page)).toEqual({ page: false, store: false });
  expect(card()?.textContent ?? "no card").toContain("Pair again");
  expect(document.querySelectorAll("textarea, main")).toHaveLength(0);
  expect([...document.querySelectorAll("button")].map((one) => one.textContent), "the card's own button is the only one").toEqual(["Pair again"]);
  const { bots } = before;
  act(() => page.dispatch({ type: "hydrate", bots, groups: [], computerControl: {} } as never));
  await flush(60_000);
  expect(words(page)).toEqual({ page: false, store: false });
  expect(page.held().state).toMatchObject({ signedOut: true, bots: [], groups: [] });
});

it("an unsent draft is there again after the next sign-in", async () => {
  const page = await device.open(A);
  await page.type("not sent yet");
  await page.revoke();
  expect(document.querySelector("textarea")).toBeNull();
  expect(await signedInAgain(page)).toBe("not sent yet");
});

it("so is a draft that was still waiting to be saved", async () => {
  const page = await device.open(A), free = device.holdLock();
  await page.type("not sent yet");
  expect(JSON.stringify({ ...localStorage }), "setup: it is not saved yet").not.toContain("not sent yet");
  await page.revoke();
  free(); await flush(1_000);
  expect(await signedInAgain(page)).toBe("not sent yet");
});

it("the phone app is still asked for its own way to pair again", async () => {
  const rePair = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["rePair"] }), rePair });
  const page = await device.open(A);
  await page.revoke();
  expect(rePair).toHaveBeenCalledOnce();
});

it("asks for it only once a draft that was still waiting is saved, with the page already closed", async () => {
  const rePair = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["rePair"] }), rePair });
  const page = await device.open(A), free = device.holdLock();
  await page.type("not sent yet");
  await page.revoke();
  await page.click("Pair again");
  expect([document.querySelector("textarea"), rePair.mock.calls.length]).toEqual([null, 0]);
  let saved = "";
  rePair.mockImplementation(async () => { saved ||= JSON.stringify({ ...localStorage }); return undefined; });
  free(); await flush(1_000);
  expect(rePair).toHaveBeenCalled();
  expect(saved).toContain("not sent yet");
});

it("this device's own sign-out closes the page too when what it kept can't be removed, and pairing waits until it can", async () => {
  const signedOut = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: signedOut });
  const page = await device.open(A);
  await page.say(SAID); await page.type("not sent yet");
  let refuse = true;
  const write = Storage.prototype.setItem, remove = Storage.prototype.removeItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) { if (refuse) throw new DOMException("full", "QuotaExceededError"); write.call(this, key, value); });
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) { if (refuse) throw new DOMException("full", "QuotaExceededError"); remove.call(this, key); });
  await page.click("Sign out this device"); await page.click("Sign out");
  expect(device.deletes, "setup: the computer has removed this device").toBe(1);
  expect(words(page)).toEqual({ page: false, store: false });
  expect(document.querySelectorAll("textarea, main")).toHaveLength(0);
  const said = () => card()?.querySelector('[role="alert"]')?.textContent;
  expect(said()).toBe("Couldn't sign out. Try again.");
  await page.click("Pair again");
  expect([said(), signedOut.mock.calls.length]).toEqual(["Couldn't sign out. Try again.", 0]);
  refuse = false;
  await page.click("Pair again");
  expect(signedOut).toHaveBeenCalledOnce();
  expect(JSON.stringify({ ...localStorage })).not.toContain("not sent yet");
});

it("a sign-out made here whose answer is lost still removes what this device kept, and pairing does not go ahead of that", async () => {
  const signedOut = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: signedOut });
  const rest = fetch;
  let lose!: () => void;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => (init?.method === "DELETE" && String(input).endsWith("/session/device")
    ? new Promise((_done, fail) => { lose = () => fail(new TypeError("gone")); }) : rest(input, init)));
  const page = await device.open(A);
  await page.type("not sent yet");
  expect(JSON.stringify({ ...localStorage }), "setup: the draft is saved").toContain("not sent yet");
  await page.click("Sign out this device"); await page.click("Sign out");
  const free = device.holdLock();
  // the computer has removed the device and ended its connection; its answer has not come
  await page.revoke();
  expect(document.querySelector("textarea")).toBeNull();
  await page.click("Pair again");
  expect(signedOut).not.toHaveBeenCalled();
  free(); await flush(1_000);
  expect(JSON.stringify({ ...localStorage })).not.toContain("not sent yet");
  expect(signedOut).toHaveBeenCalled();
  lose(); await flush(1_000);
  expect(JSON.stringify({ ...localStorage })).not.toContain("not sent yet");
});

it("a draft this device could not save keeps the page's own card, and its button tries once more", async () => {
  const rePair = vi.fn(async () => undefined);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["rePair"] }), rePair });
  const page = await device.open(A), write = Storage.prototype.setItem;
  let full = true;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) { if (full) throw new DOMException("full", "QuotaExceededError"); write.call(this, key, value); });
  await page.type("not sent yet");
  await page.revoke(); await flush(1_000);
  expect([document.querySelector("textarea"), card() !== null, rePair.mock.calls.length]).toEqual([null, true, 0]);
  full = false;
  await page.click("Pair again");
  expect(rePair).toHaveBeenCalledOnce();
  expect(JSON.stringify({ ...localStorage })).toContain("not sent yet");
});
