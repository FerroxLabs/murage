// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE06 (1.0.26), the card side: under "This account has reached its computer limit" the sign-in panel lists the
// account's other computers with Remove; Remove asks the bridge (companion-account:remove-computer) and then retries this computer.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { PhoneSetupFlowView } from "./PhoneSetupFlow";

vi.mock("../lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); delete (window as any).muragebox; });

it("SE06 the sign-in panel at the computer limit lists the other computer; Remove frees the slot, then retries", async () => {
  const bridge = { computers: vi.fn(async () => [{ id: "old", name: "Old laptop", platform: "win32" }]), removeComputer: vi.fn(async () => []) };
  (window as any).muragebox = { companionAccount: bridge };
  const onFreed = vi.fn();
  const controller: any = { phase: "sign-in", account: { available: true, status: "error", email: "owner@example.com", computerLimit: true,
    message: "This account has reached its computer limit. Remove a computer you no longer use from the list below, then this one connects." },
    accountError: null, email: "owner@example.com", code: "", codeSent: false, busy: false, accountBusy: false, setupTimedOut: false,
    retryAccount: onFreed, cancel: vi.fn(), setEmail: vi.fn(), setCode: vi.fn(), requestCode: vi.fn(), verifyCode: vi.fn(), useLocal: vi.fn() };
  mount(h(PhoneSetupFlowView, { controller, variant: "settings" }));
  await settle();
  const list = document.querySelector('[data-testid="computer-limit-list"]');
  expect(list?.textContent ?? "", "the computer-limit list is on the panel").toContain("Old laptop");
  const remove = [...document.querySelectorAll("button")].find(b => b.textContent === "Remove");
  expect(remove).toBeDefined();
  remove!.click();
  await settle();
  expect(bridge.removeComputer).toHaveBeenCalledWith("old");
  expect(onFreed).toHaveBeenCalledTimes(1);
});
