// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
vi.mock("@/state/store", () => ({ api: {}, useStore: () => ({ state: { bots: [] }, dispatch: vi.fn() }) }));
import { phoneCallsCardShown, ResultCard, SettingsSteps } from "./PhoneCallsSettings";
import { defaultPhoneSettings, PHONE_PACK_LOADERS, phoneText, type PhoneCallCard, type PhoneCopy } from "@/lib/phone-calls";
it.each([
  ["en", "On hold"], ["de", "Angehalten"], ["es", "En espera"], ["fr", "En attente"],
  ["hi", "होल्ड पर"], ["ja", "保留中"], ["pt-br", "Em espera"], ["zh", "已暂停"],
])("shows a held call separately from a cancellation in %s", async (locale, title) => {
  const pack = locale === "en" ? {} : await PHONE_PACK_LOADERS[locale]();
  const copy: PhoneCopy = (key, params) => phoneText(pack, key, params);
  const render = (state?: PhoneCallCard["state"], outcome?: string) => renderToStaticMarkup(createElement(ResultCard, {
    copy, card: { id: "call", state, outcome, status: "cancelled", to: "123", dashboard: "" },
  }));
  expect(render("held")).toContain(`>${title}</span>`);
  expect(render("held", "failed")).toContain(`>${title}</span>`);
  expect(render("settled")).toContain(`>${copy("phoneCalls.status.cancelled")}</span>`);
  expect(render()).toContain(`>${copy("phoneCalls.status.cancelled")}</span>`);
});

it("renders Cancel on a current-revision scheduled result card, but not an ended card", () => {
  const card = { id: "call", call: "call", status: "scheduled", to: "+15550123456", settings_revision: 1, language: "en", dashboard: "https://dashboard.vapi.ai/calls/vendor" } as PhoneCallCard;
  const copy: PhoneCopy = key => key;
  const html = renderToStaticMarkup(createElement(ResultCard, { card, copy }));
  expect(html).toMatch(/<button[^>]*>phoneCalls.cancel<\/button>/);
  expect(renderToStaticMarkup(createElement(ResultCard, { card: { ...card, status: "ended" }, copy }))).not.toContain("phoneCalls.cancel");
});

it("renders the localized abandonment explanation without offering Cancel again", () => {
  const card = { id: "call", call: "call", status: "abandoned", to: "+15550123456",
    settings_revision: 1, language: "en", dashboard: "" } as PhoneCallCard;
  const html = renderToStaticMarkup(createElement(ResultCard, { card, copy: key => key }));
  expect(html).toContain("phoneCalls.status.abandoned");
  expect(html).not.toContain("phoneCalls.cancel");
});

// G9 Calls ruling (MAIN 2026-11-17T13:06Z, bar 1): the saved-settings counter is internal and is not rendered.
it("renders the saved call settings without the settings-version counter", async () => {
  const copy: PhoneCopy = (key, params) => `${key}${params ? JSON.stringify(params) : ""}`;
  const status = { supported: true, keyPresent: true, active: { revision: 4242, settings: defaultPhoneSettings("pn-1", "Sam") }, olderScheduled: [] };
  const node = document.createElement("div");
  const root = createRoot(node);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(createElement(SettingsSteps, { copy, status, ownerName: "Sam", onChanged: async () => {} })));
    const buttons = (label: string) => [...node.querySelectorAll("button")].find(button => button.textContent === label);
    await act(async () => buttons("phoneCalls.form.title")!.click());
    expect(buttons("phoneCalls.form.save")?.disabled).toBe(false);
    expect(node.textContent).not.toContain("4242");
    expect(node.textContent).not.toContain("phoneCalls.form.inUse");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

// 1.0.21 polish (STANDING, Sean's live 1.0.20 walk): Calls and Connected apps both showed the same Vapi setup card for a
// voice account nobody connected. The card is invisible unless the account is connected (its key is saved).
it("shows the phone calls card only once a voice account is connected or the owner still holds a call history", () => {
  const bridge = {} as Parameters<typeof phoneCallsCardShown>[1];
  const status = (keyPresent: boolean) => ({ supported: true, keyPresent, active: null, olderScheduled: [] });
  expect(phoneCallsCardShown({ kind: "loading" }, bridge)).toBe(false);
  expect(phoneCallsCardShown({ kind: "failed" }, bridge)).toBe(false);
  expect(phoneCallsCardShown({ kind: "ready", status: null }, bridge)).toBe(false);
  expect(phoneCallsCardShown({ kind: "ready", status: status(false) }, bridge)).toBe(false);
  // 1.0.23 F4 (FABLE-DESIGN 2060 H1, W10): without a key the card shows only while the store holds calls (hasCalls)
  expect(phoneCallsCardShown({ kind: "ready", status: { ...status(false), hasCalls: false } }, bridge)).toBe(false);
  expect(phoneCallsCardShown({ kind: "ready", status: { ...status(false), hasCalls: true } }, bridge)).toBe(true);
  expect(phoneCallsCardShown({ kind: "ready", status: { ...status(false), hasCalls: true, supported: false } }, bridge)).toBe(false);
  expect(phoneCallsCardShown({ kind: "ready", status: { ...status(false), hasCalls: true } }, undefined)).toBe(false);
  expect(phoneCallsCardShown({ kind: "ready", status: { ...status(true), supported: false } }, bridge)).toBe(false);
  expect(phoneCallsCardShown({ kind: "ready", status: status(true) }, undefined)).toBe(false);
  expect(phoneCallsCardShown({ kind: "ready", status: status(true) }, bridge)).toBe(true);
});
