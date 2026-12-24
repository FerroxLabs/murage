// @vitest-environment jsdom
// 1.0.26 D9: the bot's "Suggest next steps" switch shows what the bot does now (its own choice, else off, in a project too: P08),
// and one tap stores the opposite of what it shows.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ groups: [] as Array<{ id: string; memberIds: string[]; channelProject?: object }> }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { groups: mocks.groups } }) }));
vi.mock("../VoiceSettings", () => ({ VoiceSettings: () => null }));
vi.mock("../BotCallsSettings", () => ({ BotCallsSettings: () => null }));
vi.mock("../SettingsAskLine", () => ({ SettingsAskLine: () => null }));
vi.mock("@/lib/notify", () => ({ requestNotificationPermission: vi.fn() }));
import { VoicePart } from "./BotVoicePage";

let root: Root, host: HTMLDivElement;
const patch = vi.fn();
const render = async (suggestNextSteps?: boolean) => {
  const ctx = { bot: { id: "nova", name: "Nova", notifications: false, ...(suggestNextSteps === undefined ? {} : { suggestNextSteps }) }, section: "voice", desktop: false, patch };
  await act(async () => { root.render(createElement(VoicePart, { ctx } as never)); });
  return host.querySelector<HTMLButtonElement>("#bot-setting-suggest-next-steps [role=switch]");
};
/** The bot's Voice & alerts page carries the switch at all (before 1.0.26 it has none). */
const shown = (toggle: HTMLButtonElement | null): HTMLButtonElement => { expect(toggle, "Suggest next steps switch").not.toBeNull(); return toggle!; };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  patch.mockReset(); mocks.groups = [];
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("Suggest next steps switch", () => {
  it("reads off for a project bot that never chose (P08), and one tap turns it on", async () => {
    mocks.groups = [{ id: "p", memberIds: ["nova"], channelProject: {} }];
    const toggle = shown(await render());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => { toggle.click(); });
    expect(patch).toHaveBeenCalledWith({ suggestNextSteps: true });
  });

  it("reads off for a bot only in plain chats, and one tap turns it on", async () => {
    mocks.groups = [{ id: "room", memberIds: ["nova"] }];
    const toggle = shown(await render());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => { toggle.click(); });
    expect(patch).toHaveBeenCalledWith({ suggestNextSteps: true });
  });

  it("follows the bot's own choice over the default", async () => {
    mocks.groups = [{ id: "p", memberIds: ["nova"], channelProject: {} }];
    expect(shown(await render(false)).getAttribute("aria-checked")).toBe("false");
    const on = shown(await render(true));
    expect(on.getAttribute("aria-checked")).toBe("true");
    await act(async () => { on.click(); });
    expect(patch).toHaveBeenCalledWith({ suggestNextSteps: false });
  });
});
