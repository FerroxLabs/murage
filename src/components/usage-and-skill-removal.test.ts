// The bar's usage chip and its hover panel are gone since 1.0.28: Usage is a row of the bar's menu
// (ChatHeader.phone.test.ts) and the whole breakdown is the bot's own Usage page. What stays here is
// what this file pinned beside it.
// Source contracts, not render tests: the renderer suite runs in a node
// environment with no DOM (see SkillAffordances.test.ts for the same reason).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { settingsPanelSource } from "../../server/testing/settings-panel-source.ts";

const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");

const skillsPanel = read("./BotSkillsPanel.tsx");

describe("removing a skill actually issues the DELETE", () => {
  it("does not gate the request behind a native confirm dialog", () => {
    // ROOT CAUSE. `onRemove` opened with an early return gated on the
    // browser's own confirm() prompt, whose name is spelled out only in the
    // assertion below so this comment cannot satisfy it.
    // A native JS dialog is auto-dismissed under automation, and a dismissed
    // dialog is indistinguishable from "no", so the handler returned before
    // reaching `store.remove` — a network log across the whole click showed
    // only the `GET .../skills` re-reads and no DELETE at all.
    expect(skillsPanel).not.toContain(["window", "confirm"].join("."));
    expect(skillsPanel).toContain("onRemove={(skill) => void store.remove(skill)}");
  });

  it("still sends exactly one DELETE, to the route that was never broken", () => {
    expect(skillsPanel).toContain(
      'await request(`/api/bots/${botId}/skills/${encodeURIComponent(skill.name)}`, { method: "DELETE" });',
    );
  });

  it("says on the control what the single click will do", () => {
    // No dialog means the click IS the action, so the consequence and the way
    // back have to be on the control itself.
    // row 45 (U8) moved the sentence into skillRemoveWords: the control title is built there, and states what the click does to this bot and to the other copies.
    expect(skillsPanel).toContain("title={skillRemoveWords(skill, botName).title}");
    expect(skillsPanel).toContain("Take ${skill.name} off ${botName}. Your other bots and the shared copy keep it.");
    expect(skillsPanel).toContain("Delete ${skill.name} from ${botName}. This is the only copy and can't be undone.");
  });
});

// Upstream OpenMausBot #1557: every engine's `input` includes the cached
// re-read of the whole thread, so adding it per turn counts the same prefix
// once per message. Totals headline the fresh figure instead.
describe("usage totals count the tokens actually bought", () => {
  const usageSection = read("./UsageSection.tsx");
  const settingsPanel = settingsPanelSource();

  it("never headlines input + output in the Usage settings", () => {
    for (const source of [usageSection, settingsPanel]) {
      expect(source).not.toMatch(/formatTokens\((?:usage|total)\.input \+ (?:usage|total)\.output\)/);
    }
    // 1.0.3 Settings L6: the page shows this month by bot (monthUsageRows); each row's and the total's `tokens` is the fresh figure
    // (usageMonthTokens: input less cached, plus output; pinned in src/lib/usage.test.ts and shared/usage-month.test.ts)
    expect(usageSection).toContain("{formatTokens(tokens)}");
    expect(usageSection).toContain("{formatTokens(total.tokens)}");
    expect(usageSection).toContain("const rows = monthUsageRows(");
    expect(settingsPanel).toContain("formatTokens(freshTokens(usage))");
    expect(read("../../shared/usage-month.ts")).toContain("return Math.max(0, m.input - cached) + m.output;");
  });

  it("sorts bots by the same fresh figure it shows", () => {
    expect(read("../lib/usage.ts")).toContain("return rows.sort((a, b) => b.tokens - a.tokens || b.replies - a.replies);");
  });
});
