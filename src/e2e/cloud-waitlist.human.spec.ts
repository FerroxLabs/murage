// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, openSidebar, test } from "./fixtures";

test("Cloud cards stack below 960 and submit once by keyboard", async ({ page }) => {
  const submitted: string[] = [];
  await page.exposeFunction("recordJoin", (address: string) => { submitted.push(address); return "joined"; });
  await page.addInitScript(() => {
    localStorage.setItem("help.seen.chat.level-chip", "1");
    localStorage.setItem("murage-email-gate", "skipped");
    Object.assign(window, { muragebox: { cloudHome: {
      state: async () => ({ enabled: true, cpSignedIn: false, paired: [] }),
      connectStatus: async () => ({ open: true, pending: false, paired: false }),
      joinWaitlist: Reflect.get(window, "recordJoin"),
    } } });
  });
  await page.goto("/");
  await openSidebar(page);
  await page.getByRole("button", { name: "Murage Cloud", exact: true }).click();
  const connect = page.getByRole("region", { name: "Connect my Cloud" });
  const join = page.getByRole("region", { name: "Join the waiting list" });
  const email = join.getByRole("textbox", { name: "Email address" });
  await expect(email).toBeVisible();
  for (const width of [960, 959, 360]) {
    await page.setViewportSize({ width, height: 740 });
    const left = (await connect.boundingBox())!;
    const right = (await join.boundingBox())!;
    if (width === 960) {
      expect(left.y).toBe(right.y);
      expect(right.x - left.x - left.width).toBe(20);
      expect(right.height).toBe(left.height);
    } else {
      expect(right.y).toBeGreaterThanOrEqual(left.y + left.height);
      expect(await join.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    }
  }
  await connect.getByRole("button", { name: "Connect my Cloud" }).focus();
  await page.keyboard.press("Tab");
  await expect(email).toBeFocused();
  await email.fill("reader@example.com");
  await page.keyboard.press("Tab");
  await expect(join.getByRole("button", { name: "Join the waiting list" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  expect(submitted).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "You are on the waiting list" }).getByRole("status")).toContainText("reader@example.com");
  expect(submitted).toEqual(["reader@example.com"]);
});
