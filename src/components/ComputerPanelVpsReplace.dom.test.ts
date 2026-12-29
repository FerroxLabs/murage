// @vitest-environment jsdom
// A VPS container has no saved folder: replacing it deletes what is inside. After an update that needs a new container the panel says so,
// and nothing is removed until the owner has agreed to exactly that. The real ComputerPanel; only the server's answers are set here.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ ready: true, capabilities: { host: { platform: "linux", label: "Desktop", homeDir: "" }, localComputer: { available: false, enabled: false }, screenPreview: { available: false, message: "" } } }),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  const state = {
    ...actual.initialState,
    config: { harness: { platform: "linux" }, box: { configured: false } },
    instances: [{ instanceId: "inst", driverKind: "claude", snapshot: { state: "available" }, capabilities: { localComputerMcp: true, computerMcp: true } }],
  };
  const api = async (path: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    return { configured: true, managed: true, imageMatches: false, container: "running", ready: false, problem: "This VPS computer uses an older desktop or Cua Driver." };
  };
  return { ...actual, api, useStore: () => ({ state, dispatch: () => {} }), useStoreIfAny: () => ({ state, dispatch: () => {} }) };
});
const { ComputerPanel } = await import("./ComputerPanel");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.restoreAllMocks(); calls.length = 0; });

it.each([{ agrees: false }, { agrees: true }])("replacing a VPS computer names the deleted files first (owner agrees: $agrees)", async ({ agrees }) => {
  const asked: string[] = [];
  window.confirm = (text) => { asked.push(text ?? ""); return agrees; };
  mount(h(ComputerPanel, { bot: { id: "b1", name: "Kessler", color: "orange", messages: [], threadId: "t1", busy: false, modelSelection: { instanceId: "inst" }, computer: "cloud", cloudBackend: "vps" } as never }));
  await settle();
  const replace = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Replace VPS computer");
  expect(replace).toBeDefined();
  await act(async () => { replace!.click(); });
  await settle();
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain("Files stored only inside the disposable container will be deleted.");
  expect(calls.includes("POST /api/bots/b1/computer/remove")).toBe(agrees);
});
