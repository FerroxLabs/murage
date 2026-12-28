// @vitest-environment jsdom
// up2-1225 #9928: a copy opened while the original is still loading stays open.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../../testing/dom-harness";
import { SkillReader } from "./SkillReader";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: fixture.api, useStore: () => ({ state: { bots: [] }, dispatch: () => {} }), useStoreIfAny: () => undefined }));
vi.mock("./SkillEditor", () => ({ SkillEditor: ({ onSaved }: { onSaved(result: { needsLook: string[] }): void }) => h("button", { onClick: () => onSaved({ needsLook: [] }) }, "Save the edit") }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const detail = (ref: string, name: string) => ({
  ref, name, kind: "collection", description: `About ${name}`, text: `# ${name}`, files: [], supportFiles: [], bots: [], findings: [], usedBy: [],
  source: "Yours", verdict: "clean", scan: { verdict: "clean", findings: [], contentHash: "0".repeat(64), scannerVersion: "1", scannedAt: "2026-12-25T00:00:00.000Z" },
});
const click = async (label: string) => {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  expect(button, label).toBeTruthy();
  await act(async () => { button!.click(); });
};

it("keeps the copy on the page when the original's reload answers last", async () => {
  let answerOriginal: ((skill: unknown) => void) | undefined, originals = 0;
  fixture.api.mockImplementation(async (path: string) => {
    if (path.endsWith("/duplicate")) return { skill: detail("collection:copy", "The copy") };
    if (decodeURIComponent(path).endsWith("collection:copy")) return detail("collection:copy", "The copy");
    if (++originals === 1) return detail("collection:original", "The original");
    return new Promise((resolve) => { answerOriginal = resolve; });
  });
  mount(h(SkillReader, { skillRef: "collection:original", mode: { kind: "library" } as never, onBack: () => {} }));
  await act(async () => {});
  await click("Edit");
  await click("Save the edit"); // the original is read again, slowly
  await click("Duplicate");
  await act(async () => {});
  expect(document.body.textContent).toContain("About The copy");
  await act(async () => { answerOriginal!(detail("collection:original", "The original")); });
  expect(document.body.textContent).toContain("About The copy");
  expect(document.body.textContent).not.toContain("About The original");
});
