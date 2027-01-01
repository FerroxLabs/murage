// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// U22 E20 (upstream 65bb767f0, #3606): the engine that takes over at a limit
// lets the owner choose its model, not only the engine's default. Upstream
// edits a multi-engine fallback list; Murage has one limit backup per bot
// (LimitBackupRow), whose model could not be changed after it was picked.
// @vitest-environment jsdom
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot, InstanceInfo } from "@/state/store";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";

const fixture = vi.hoisted(() => ({ instances: [] as unknown[], api: vi.fn(async (..._args: unknown[]) => ({})) }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: fixture.api, useStore: () => ({ state: { ...original.initialState, instances: fixture.instances }, dispatch: vi.fn() }) };
});

const { LimitBackupRow, backupModelOptions } = await import("./BotModelRows");

const engine = (instanceId: string, displayName: string, options: string[]) => ({
  instanceId, displayName, driverKind: "openai-compat", enabled: true,
  snapshot: { state: "available", version: "1", authenticated: true },
  models: { default: options[0], options: options.map((id) => ({ id, label: id.toUpperCase() })) },
}) as unknown as InstanceInfo;

const bot = (limitBackup?: Bot["limitBackup"]) => ({ id: "bot-1", modelSelection: { instanceId: "claude", model: "opus" }, ...(limitBackup ? { limitBackup } : {}) }) as unknown as Bot;

function renderBackup(backup?: Bot["limitBackup"]) {
  return mount(createElement(LimitBackupRow, { bot: bot(backup) })).container;
}
const selectFor = (pane: HTMLElement, label: string) => pane.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
async function choose(pane: HTMLElement, label: string, value: string) {
  const select = selectFor(pane, label)!;
  expect(select?.disabled).toBe(false);
  await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
}
const switchRoutinesOn = async (pane: HTMLElement) => {
  const control = pane.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Also for routines"]')!;
  expect(control?.getAttribute("aria-checked")).toBe("false");
  await act(async () => { control.click(); });
};

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(cleanup);
beforeEach(() => {
  fixture.api.mockClear();
  fixture.instances.splice(0, fixture.instances.length, engine("claude", "Claude", ["opus"]), engine("codex", "Codex", ["gpt-a", "gpt-b"]));
});

describe("the limit backup's model", () => {
  it("lets the owner choose any model the backup engine offers", () => {
    const markup = renderToStaticMarkup(createElement(LimitBackupRow, { bot: bot({ selection: { instanceId: "codex", model: "gpt-a" }, routines: false, at: 1 }) }));
    const picker = markup.match(/<select[^>]*aria-label="Model for Codex"[^>]*>(.*?)<\/select>/)?.[1];
    expect(picker).toBeDefined();
    expect(picker).toContain('<option value="gpt-a" selected="">GPT-A</option>');
    expect(picker).toContain('<option value="gpt-b">GPT-B</option>');
  });

  it("shows no model picker until a backup engine is chosen", () => {
    expect(renderToStaticMarkup(createElement(LimitBackupRow, { bot: bot() }))).not.toContain("Model for");
  });

  it("keeps showing a saved model the engine no longer lists", () => {
    const markup = renderToStaticMarkup(createElement(LimitBackupRow, { bot: bot({ selection: { instanceId: "codex", model: "gpt-old" }, routines: false, at: 1 }) }));
    expect(markup).toMatch(/aria-label="Model for Codex"[^>]*>.*<option value="gpt-old" selected="">gpt-old<\/option>/);
    expect(backupModelOptions(undefined, "gone")).toEqual([{ id: "gone", label: "gone" }]);
  });

  it("saves the chosen model and keeps the routines choice", async () => {
    const pane = renderBackup({ selection: { instanceId: "codex", model: "gpt-a" }, routines: true, at: 1 });
    await choose(pane, "Model for Codex", "gpt-b");
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/limit-backup", {
      method: "PUT",
      body: JSON.stringify({ selection: { instanceId: "codex", model: "gpt-b" }, routines: true }),
    });
  });

  it("offers no engine model list for a backup on a provider account, and keeps the account", async () => {
    const pane = renderBackup({ selection: { instanceId: "codex", model: "acct-model", connectionId: "acct-2" }, routines: false, at: 1 });
    await settle();
    const saved = selectFor(pane, "Model for Codex")!;
    expect(saved?.disabled).toBe(true);
    expect(saved.value).toBe("acct-model");
    expect([...saved.options].map(option => option.value)).toEqual(["acct-model"]);
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/provider-connections");
    fixture.api.mockClear();
    await switchRoutinesOn(pane);
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/limit-backup", {
      method: "PUT",
      body: JSON.stringify({ selection: { instanceId: "codex", model: "acct-model", connectionId: "acct-2" }, routines: true }),
    });
  });

  it("turning routines on keeps the chosen model instead of resetting it to the default", async () => {
    const pane = renderBackup({ selection: { instanceId: "codex", model: "gpt-b" }, routines: false, at: 1 });
    await switchRoutinesOn(pane);
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/limit-backup", {
      method: "PUT",
      body: JSON.stringify({ selection: { instanceId: "codex", model: "gpt-b" }, routines: true }),
    });
  });

  it("picking an engine still starts on its default model, when that adds no bill", async () => {
    Object.assign((fixture.instances[1] as InstanceInfo).snapshot, { billing: "subscription" });
    await choose(renderBackup(), "When this engine is at its limit", "codex");
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/limit-backup", {
      method: "PUT",
      body: JSON.stringify({ selection: { instanceId: "codex", model: "gpt-a" }, routines: false }),
    });
  });
});

it("offers the same native alias for a backup as for a direct turn", () => {
  const options = [{ id: "sonnet", label: "Sonnet", selectionId: "claude@sonnet" }];
  expect(backupModelOptions({ models: { options } }, "sonnet").map(row => row.id)).toEqual(["sonnet", "claude@sonnet"]);
});

it("saves the advertised native default when choosing a backup engine", async () => {
  fixture.instances.push({ ...engine("other", "Other", []), driverKind: "claudeAgent",
    models: { default: "opus", options: [{ id: "opus", selectionId: "claude@opus", label: "Opus" }] } });
  await choose(renderBackup(), "When this engine is at its limit", "other");
  expect(fixture.api).not.toHaveBeenCalled();
  cleanup();
  Object.assign((fixture.instances.at(-1) as InstanceInfo).snapshot, { billing: "subscription" });
  await choose(renderBackup(), "When this engine is at its limit", "other");
  expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/bots/bot-1/limit-backup", {
    method: "PUT", body: JSON.stringify({ selection: { instanceId: "other", model: "claude@opus" }, routines: false }),
  });
});
