// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// SE13 (SWEEP-1210): after the owner moved a linked data folder, every turn ended on a card that said "open Settings > Data folder"
// with only Retry, and the Data folder card on Backups hid itself when its read failed. The turn card now opens Settings on Backups at
// the card that holds Data folder, and that card says when it could not read the folders instead of showing nothing.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { initialState, reducer } from "@/state/store";
import { resolveSettingsCard } from "@/lib/settings-card-registry";
import { ErrorRow } from "./ChatView";
import { DataFolderSettings } from "./DataFolderSettings";

const originalFetch = globalThis.fetch;
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch; await setLocale("en"); });

it.each(["data-root-changed", "data-root-changed-providers"])("a %s turn card opens Settings on the Data folder card", async (failure) => {
  const actions: unknown[] = [];
  await act(async () => root.render(<ErrorRow message="error: the workspaces folder link changed" localFailure={failure} onRetry={() => {}}
    onOpenProviderSettings={() => actions.push("provider")}
    onOpenAppSettings={(section, anchor) => actions.push({ type: "toggleAppSettings", open: true, section, anchor })} />));
  const card = host.querySelector(`[data-local-failure="${failure}"]`)!;
  expect(card).not.toBeNull();
  const open = [...card.querySelectorAll("button")].find(button => button.textContent?.trim() === t("settings.dataFolder.title"));
  expect(open, "the card has a button to the Data folder card").toBeDefined();
  await act(async () => { open!.click(); });
  expect(actions).toEqual([{ type: "toggleAppSettings", open: true, section: "backups", anchor: "backups-heading" }]);
  // The dispatched action lands Settings on Backups, at the card that renders Data folder (BackupsPage.tsx backups.backups).
  const next = reducer(initialState, actions[0] as Parameters<typeof reducer>[1]);
  expect(next).toMatchObject({ appSettingsOpen: true, appSettingsSection: "backups", appSettingsAnchor: "backups-heading" });
  expect(resolveSettingsCard("backups-heading")?.section).toBe("backups");
});

// The card's words name the place by its on-screen labels in every shipped language: Settings > Backups > Data folder, then Use this folder.
it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"].flatMap(locale => ["data-root-changed", "data-root-changed-providers"].map(failure => [locale, failure])))(
  "%s: the %s card names Settings > Backups > Data folder", async (locale, failure) => {
  await setLocale(locale as Parameters<typeof setLocale>[0]);
  await act(async () => root.render(<ErrorRow message="error: the workspaces folder link changed" localFailure={failure} onRetry={() => {}} onOpenProviderSettings={() => {}} />));
  const text = host.querySelector(`[data-local-failure="${failure}"]`)?.textContent ?? "";
  expect(text).toContain(`${t("settings.title")} > ${t("settings.page.backups")} > ${t("settings.dataFolder.title")}`);
  expect(text).toContain(t("settings.dataFolder.use"));
});

function roots(answer: () => Response) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const path = typeof input === "string" ? input : String(input);
    if (path.includes("/api/desktop-secret")) return new Response("{}", { status: 404 });
    return answer();
  }) as typeof fetch;
}
async function dataFolderText(): Promise<string> {
  await act(async () => root.render(<DataFolderSettings />));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return host.textContent ?? "";
}

it("the Data folder card says its read failed instead of showing nothing", async () => {
  roots(() => new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } }));
  expect(await dataFolderText()).toContain(t("settings.dataFolder.error"));
});

it("after the folder moved, the card offers Use this folder", async () => {
  roots(() => new Response(JSON.stringify([{ name: "workspaces", state: "changed", candidate: "/Volumes/Other/workspaces" }]), { status: 200, headers: { "content-type": "application/json" } }));
  const text = await dataFolderText();
  expect(text).toContain("/Volumes/Other/workspaces");
  expect(text).toContain(t("settings.dataFolder.use"));
});
