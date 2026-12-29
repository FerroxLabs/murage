// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F7 (design memory-files-2, picture f-facts): the saved copies of the opened file, in a fold under it.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { downloadSavedArtifact } from "../Files";
import { OlderVersions } from "./OlderVersions";

vi.mock("../Files", () => ({ downloadSavedArtifact: vi.fn() }));

let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); });
afterEach(() => clean());
const scope = { botId: "sable", threadId: "task" }, now = new Date(2026, 11, 26, 14, 30).getTime();
const copy = (id: string, createdAt: number, more: object = {}) => ({ id, name: "Plan", relativePath: "plan.md", createdAt, bytes: 2048, savedState: "available", sourceState: "changed", ...more });
async function show(api: (path: string, init?: RequestInit) => Promise<unknown>, relativePath = "plan.md") {
  const onOpen = vi.fn(), view = mount(createElement(OlderVersions, { scope, relativePath, api, stamp: "0", now, onOpen })).container;
  for (let i = 0; i < 5; i++) await settle();
  return { view, onOpen };
}
const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click(); }); await settle(); };

it("counts the copies of exactly this file and opens the one picked", async () => {
  const asked: string[] = [];
  const { view, onOpen } = await show(async path => { asked.push(path); return { items: [copy("new", now - 38 * 60_000), copy("old", now - 21 * 3_600_000), copy("x", now, { relativePath: "old-plan.md" }), copy("gone", now, { savedState: "missing" }), copy("same", now, { sourceState: "current" })], total: 5 }; });
  expect(new URLSearchParams(asked[0]!.split("?")[1]).get("path")).toBe("plan.md");
  const fold = view.querySelector("button")!;
  expect(fold.textContent).toBe("Older versions · 2");
  await click(fold);
  const rows = [...view.querySelectorAll("li")];
  expect(rows.map(row => row.querySelector("span")!.textContent)).toEqual([expect.stringMatching(/^Today /), expect.stringMatching(/^Yesterday /)]);
  await click(rows[1]!.querySelector("button")!);
  expect(onOpen).toHaveBeenCalledWith("old");
});
it("no copies, or no answer: no fold at all", async () => {
  expect((await show(async () => ({ items: [], total: 0 }))).view.textContent).toBe("");
  expect((await show(async () => { throw new Error("no answer"); })).view.textContent).toBe("");
});
it("a long list starts with five", async () => {
  const { view } = await show(async () => ({ items: Array.from({ length: 8 }, (_, index) => copy(`c${index}`, now - index * 60_000)), total: 8 }));
  await click(view.querySelector("button")!);
  expect(view.querySelectorAll("li")).toHaveLength(5);
  await click([...view.querySelectorAll("button")].find(button => button.textContent === "Show more")!);
  expect(view.querySelectorAll("li")).toHaveLength(8);
});

it("downloads the selected saved version without opening the working file and reports a refusal", async () => {
  const versions = [copy("new", now), copy("old", now - 60_000)];
  const { view, onOpen } = await show(async () => ({ items: versions }));
  await click(view.querySelector("button")!);
  const buttons = view.querySelectorAll('li button[aria-label^="Download"]');
  expect(buttons).toHaveLength(2);
  vi.mocked(downloadSavedArtifact).mockRejectedValueOnce(new Error("Unavailable"));
  await click(buttons[1]!);
  expect(downloadSavedArtifact).toHaveBeenCalledWith(versions[1]);
  expect(view.querySelector('[role="alert"]')?.textContent).toContain("couldn’t be downloaded");
  vi.mocked(downloadSavedArtifact).mockResolvedValueOnce(undefined);
  await click(buttons[0]!);
  expect(downloadSavedArtifact).toHaveBeenLastCalledWith(versions[0]);
  expect(view.querySelector('[role="alert"]')).toBeNull();
  expect(onOpen).not.toHaveBeenCalled();
});

it("CB3 offers Restore for the selected saved version", async () => {
  const { view } = await show(async () => ({ items: [copy("old", now, { ...scope })] }));
  await click(view.querySelector("button")!);
  expect([...view.querySelectorAll("li button")].some(button => button.textContent === "Restore")).toBe(true);
});

it("CB3 binds Restore to the current revision and reports an unconfirmed replacement", async () => {
  const requests: any[] = [];
  const { view } = await show(async (path, init) => {
    if (path.startsWith("/api/artifacts?")) return { items: [copy("old", now, scope)] };
    if (path.startsWith("/api/workspace-files/list?")) return { entries: [{ relativePath: "plan.md", revision: "revision-one" }] };
    if (path !== "/api/workspace-files/restore") throw Error("Unexpected request");
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return { ...body, previousRevision: body.baseRevision, revision: "revision-two", artifactId: requests.length > 1 ? "kept" : undefined };
  });
  await click(view.querySelector("button")!);
  const restore = [...view.querySelectorAll("li button")].find(button => button.textContent === "Restore")!;
  expect(restore).toBeDefined();
  await click(restore);
  expect(requests[0]).toMatchObject({ scope, relativePath: "plan.md", artifactId: "old", baseRevision: "revision-one" });
  expect(view.querySelector('[role="alert"]')?.textContent).toContain("couldn’t confirm");
  await click(restore);
  expect(view.querySelector('[role="status"]')?.textContent).toContain("restored");
});
