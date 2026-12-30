// @vitest-environment jsdom
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
const { NewTeamDialogBody, newTeamBotDetail } = await import("./NewTeamDialog");
const { SidebarCreateMenu } = await import("./SidebarMenus");
import type { Bot } from "@/state/store";

const bot = (id: string, extra: Partial<Bot> = {}): Bot =>
  ({ id, name: id[0].toUpperCase() + id.slice(1), messages: [], modelSelection: { instanceId: "i" }, ...extra }) as unknown as Bot;
const moss = bot("moss");
const rex = bot("rex", { section: "Operations" });
const kessler = bot("kessler", { section: "Operations", chiefOfStaff: true });

afterAll(installDOMHarness());
afterEach(cleanup);

function createButton(html: string) {
  const box = new DOMParser().parseFromString(html, "text/html");
  return Array.from(box.querySelectorAll("button")).find(b => b.textContent?.startsWith("Create Team"));
}

function body(overrides: Partial<Parameters<typeof NewTeamDialogBody>[0]> = {}) {
  return renderToStaticMarkup(createElement(NewTeamDialogBody, {
    bots: [moss, rex, kessler],
    existing: ["Operations"],
    canLead: () => true,
    draft: { name: "", picked: new Set<string>(), lead: undefined, instructions: "" },
    busy: false,
    error: null,
    onName: vi.fn(), onToggle: vi.fn(), onLead: vi.fn(), onInstructions: vi.fn(), onCreate: vi.fn(), onClose: vi.fn(),
    ...overrides,
  }));
}

describe("the + menu", () => {
  it("offers every creation and archive action from the keyboard", () => {
    const actions = {
      onNewChat: vi.fn(), onNewBot: vi.fn(), onNewTeam: vi.fn(), onNewChannel: vi.fn(), onNewProject: vi.fn(),
      onBrowseTemplates: vi.fn(), onExport: vi.fn(), onArchived: vi.fn(), onArchivedChannels: vi.fn(),
    };
    const { container } = mount(createElement(SidebarCreateMenu, { ...actions, archivedCount: 3, archivedChannelCount: 1 }));
    for (const [action, label, detail] of [
      [actions.onNewChat, "New chat", "Choose a bot. Ctrl+Shift+N uses the current bot."], [actions.onNewBot, "New bot", "Ctrl+N creates a blank bot."], [actions.onNewTeam, "New team", ""],
      [actions.onNewChannel, "New channel", "A chat with several bots"], [actions.onNewProject, "New project", "Work, files and chat in one place"],
      [actions.onBrowseTemplates, "Browse the Library", "Ready-made bots, teams and skills"], [actions.onExport, "Export bots", ""],
      [actions.onArchived, "Archived bots", "3"], [actions.onArchivedChannels, "Archived channels", "1"],
    ] as const) {
      const row = document.activeElement as HTMLButtonElement;
      expect(row.textContent).toContain(label);
      expect(row.textContent).toContain(detail);
      act(() => row.click());
      expect(action).toHaveBeenCalledOnce();
      act(() => { row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    }
    expect(container.querySelector('[role="separator"]')).not.toBeNull();
    expect(document.activeElement?.textContent).toContain("New chat");
  });

  it("hides unavailable project and archive actions without losing channel creation or export", () => {
    const { container } = mount(createElement(SidebarCreateMenu, {
      archivedCount: 0, onNewBot: vi.fn(), onNewTeam: vi.fn(), onNewChannel: vi.fn(), onNewProject: vi.fn(), showNewProject: false, onExport: vi.fn(), onArchived: vi.fn(),
    }));
    expect(container.textContent).not.toMatch(/Archived|New project/);
    expect(container.textContent).toContain("New channel");
    expect(container.textContent).toContain("Export bots");
    expect(document.activeElement?.textContent).toContain("New bot");
  });
});

describe("the New Team dialog", () => {
  it("starts with a name field and the bots, and says why it cannot create yet", () => {
    const html = body();
    expect(html).toContain('aria-label="Team name"');
    expect(html).toContain("Bots in this team");
    expect(html).not.toContain('aria-label="Team lead"');
    expect(html).toContain("Give the team a name.");
    expect(createButton(html)?.disabled).toBe(true);
  });

  it("refuses a name that is already a team", () => {
    expect(body({ draft: { name: "operations", picked: new Set(["moss"]), lead: undefined, instructions: "" } })).toContain(
      "There is already a team called Operations.",
    );
  });

  it("names where a chosen bot is now and that it moves", () => {
    expect(newTeamBotDetail(rex, false)).toBe("Now in Operations");
    expect(newTeamBotDetail(rex, true)).toBe("Now in Operations. Moves to this team.");
    expect(newTeamBotDetail(kessler, true)).toBe("Leads Operations. Moves to this team.");
    expect(newTeamBotDetail(moss, true)).toBeUndefined();
    expect(body({ draft: { name: "Research", picked: new Set(["rex"]), lead: undefined, instructions: "" } })).toContain("Now in Operations. Moves to this team.");
  });

  it("offers a lead among the chosen bots and explains one that cannot lead", () => {
    const html = body({
      canLead: (b) => b.id !== "moss",
      draft: { name: "Research", picked: new Set(["moss", "rex"]), lead: undefined, instructions: "" },
    });
    expect(html).toContain('aria-label="Team lead"');
    expect(html).toContain('<option value="moss" disabled="">Moss (can&#x27;t lead yet)</option>');
    expect(html).toContain('<option value="rex">Rex</option>');
    expect(html).toContain("Moss can&#x27;t lead yet. Choose an engine with Murage delegation support first.");
    expect(createButton(html)?.textContent).toBe("Create Team · 2 bots");
    expect(createButton(html)?.disabled).toBe(false);
  });

  it("defaults the lead to a chosen bot that already leads", () => {
    const html = body({ draft: { name: "Research", picked: new Set(["kessler", "moss"]), lead: undefined, instructions: "" } });
    expect(html).toMatch(/<option value="kessler" selected="">Kessler<\/option>/);
  });

  it("shows a failure from the harness in place of the hint", () => {
    const html = body({ error: "A team can have only one lead.", draft: { name: "Research", picked: new Set(["moss"]), lead: undefined, instructions: "" } });
    expect(html).toMatch(/text-danger[^>]*>A team can have only one lead\.</);
  });
});
