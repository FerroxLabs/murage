// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// SE14 (SWEEP-1210): a failed project write (5xx, no answer) told the owner "Project details are not available yet", so they
// waited instead of trying again. The Close project dialog now shows what the server said; a read that finds nothing keeps that line.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import CloseProjectDialog from "./CloseProjectDialog";
import { projectClient } from "@/lib/use-project";

const originalFetch = globalThis.fetch;
let root: Root, host: HTMLDivElement;
function server(answer: (path: string, method: string) => Response) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === "string" ? input : String(input);
    if (path.includes("/api/desktop-secret")) return new Response("{}", { status: 404 });
    return answer(path, init?.method ?? "GET");
  }) as typeof fetch;
}
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // jsdom has no modal dialogs; the dialog only needs to open.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch; });

async function pressClose(): Promise<string> {
  await act(async () => root.render(<CloseProjectDialog groupId="g1" onClose={() => {}} />));
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === "Close project")!;
  await act(async () => { button.click(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return host.querySelector("[role=alert]")?.textContent ?? "";
}

it.each([
  ["server answered 500 with its sentence", () => json(500, { error: "The project action could not finish." }), "The project action could not finish."],
  ["no answer at all", () => { throw new TypeError("Failed to fetch"); }, "This action could not be completed."],
])("Close project, %s: the dialog never says details are not available yet", async (_name, answer, expected) => {
  server((path, method) => { if (method === "POST" && path === "/api/groups/g1/project/close") return answer(); return json(200, {}); });
  const alert = await pressClose();
  expect(alert).toBe(expected);
});

it("a read that finds nothing keeps the not-available line", async () => {
  server(() => json(500, { error: "The project action could not finish." }));
  expect(await projectClient.project("g1")).toMatchObject({ ok: false, unavailable: true, reason: "Project details are not available yet" });
});
