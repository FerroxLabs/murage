// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// @vitest-environment jsdom
// What the composer says when a dropped file cannot be attached, on the real drop handler and notice line.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { en } from "@/locales";
import { allLocalePacks } from "@/locales/testing";
import { setLocale } from "@/lib/i18n";
import { DISK_FULL_MESSAGE } from "../../shared/attachment-storage";
import { ComposerAttachments } from "./ComposerAttachments";

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); Reflect.deleteProperty(window, "muragebox"); });
const mount = async (notice: string | null = null) => {
  const onNotice = vi.fn(), onAdd = vi.fn();
  await act(async () => root.render(createElement(ComposerAttachments, { items: [], onAdd, onRemove: () => {}, onDisplayInChatBox: () => {}, notice, onNotice, onManageStorage: () => {}, threadId: "t" })));
  return { onNotice, onAdd };
};
const drop = async (types: string[], files: File[]) => {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types, items: [], files } });
  await act(async () => { window.dispatchEvent(event); await new Promise(done => setTimeout(done, 0)); });
};

it("a drop that names files but brings none says so", async () => {
  const { onNotice, onAdd } = await mount();
  await drop(["Files"], []);
  expect(onNotice.mock.calls).toEqual([[en["composer.files.readFailed"]]]);
  expect(onAdd).not.toHaveBeenCalled();
});

it("dropped text and a file that can be read get no such line", async () => {
  Object.defineProperty(window, "muragebox", { configurable: true, value: { getPathForFile: (file: File) => `/home/someone/${file.name}` } });
  const { onNotice, onAdd } = await mount();
  await drop(["text/plain"], []);
  await drop(["Files"], [new File(["hello"], "note.txt", { type: "text/plain" })]);
  expect(onNotice).not.toHaveBeenCalled();
  expect(onAdd).toHaveBeenCalledTimes(1);
});

it("a full disk is said in the person's own language, and still offers the storage page", async () => {
  const notice = `plan.zip was not attached. ${DISK_FULL_MESSAGE}`;
  await mount(notice);
  expect(host.textContent).toContain(notice);
  await act(async () => { await setLocale("de"); });
  try {
    await mount(notice);
    expect(host.textContent).toContain((await allLocalePacks()).de!["ux.l2b.disk.refusing"]);
    expect(host.textContent).not.toContain(DISK_FULL_MESSAGE);
    expect(host.textContent).toContain("Manage storage");
  } finally { await act(async () => { await setLocale("en"); }); }
});
