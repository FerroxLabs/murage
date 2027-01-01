// The `test` every human spec imports. It carries the two things a spec
// should never have to remember: the app has an email gate in front of it,
// and below `md` the sidebar is a drawer rather than a column.
import { expect, test as base, type Locator, type Page } from "./page-error-guard";
import { welcomeShouldShow } from "../lib/first-run-welcome";
import type { SetupView } from "../../shared/setup";

export { expect };

/** first-run-gate.ts — set before the first script runs so the gate overlay
 *  never mounts. A spec about the gate itself can clear it. */
const EMAIL_GATE_KEY = "murage-email-gate";

export const test = base.extend<{ app: Page }>({
  app: async ({ page }, use) => {
    await page.addInitScript(
      ([key, value]) => {
        try {
          window.localStorage.setItem(key, value);
        } catch {
          /* storage blocked — the gate just renders, which specs can handle */
        }
      },
      [EMAIL_GATE_KEY, "skipped"] as const,
    );
    await page.addInitScript(() => { localStorage.setItem("help.seen.chat.level-chip", "1"); });
    await page.goto("/");
    await use(page);
  },
});

/** A spec that boots a fresh data dir meets the first-run welcome, which covers the whole window until the person
 *  presses its one button (first-run-welcome.ts). Press it the way a person would, then wait for it to leave. */
export async function dismissFirstRunWelcome(page: Page): Promise<void> {
  const welcome = page.getByRole("dialog", { name: "Welcome to Murage", exact: true });
  await welcome.getByRole("button", { name: "Get started", exact: true }).click();
  await expect(welcome).toBeHidden();
}

/** Use the start controls when a feature's shared fixture has yet to reach the workspace. */
export async function openAfterFirstStart(page: Page, url: string): Promise<void> {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.ok() && response.request().method() === "GET" && new URL(response.url()).pathname === "/api/setup" && !new URL(response.url()).search),
    page.goto(url),
  ]);
  const view: SetupView = await response.json();
  if (view.shortStart && (view.next === "hello" || view.next === "chat")) {
    const start = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: /What should I call you\?|^What would you like help with/ }) });
    await start.getByRole("button", { name: "Skip", exact: true }).click();
    await expect(start).toBeHidden();
  } else if (!view.shortStart && welcomeShouldShow(view, false)) {
    await dismissFirstRunWelcome(page);
  }
}

/** The bot list. On desktop it is always in the layout; below `md` it slides
 *  in over the chat and has to be opened first, so a spec that just asserted
 *  visibility would pass on an off-screen drawer. */
export async function openSidebar(page: Page): Promise<Locator> {
  // TermsGate renders a blank frame while the terms load; a bare isVisible()
  // right after load would skip the click and leave the drawer shut.
  await expect(page.getByRole("complementary", { name: "Bots and navigation" })).toBeAttached();
  const menu = page.getByRole("button", { name: "Open bot list" });
  // md:hidden — present in the DOM at every width, visible only on phones.
  // An already-open drawer covers its own toggle, so a second call (a spec
  // that reads the sidebar twice without closing it) must not click again.
  if (await menu.isVisible() && (await menu.getAttribute("aria-expanded")) !== "true") {
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
  }
  const sidebar = page.getByRole("complementary", { name: "Bots and navigation" });
  await expect(sidebar).toBeVisible();
  // 0.1.62: a window 768 to 1100px wide folds the sidebar to the rail until
  // the person opens it out. A spec that reads names does what they would.
  const expand = sidebar.getByRole("button", { name: "Expand sidebar", exact: true });
  if (await expand.isVisible()) await expand.click();
  return sidebar;
}

export function selectChief(sidebar: Locator | Page, id: string) {
  // The Chief's crown can sit over the button center. Press the face.
  return sidebar.locator(`[data-sidebar-select="${id}"]`).click({ position: { x: 20, y: 20 } });
}

/** Opens a project's own conversation from the sidebar: its row shows its chats (1.0.29), and Main is the first of them. */
export async function openProjectMain(page: Page, name: string): Promise<void> {
  const project = (await openSidebar(page)).locator("[data-sidebar-project]").filter({ hasText: name });
  const row = project.locator('[data-sb-kind="project"]');
  if (await row.getAttribute("aria-expanded") === "false") await row.click();
  await project.getByRole("button", { name: /^Main\b/ }).click();
}

/** The key that sends from the composer or the edit box on every project.
 *  On a touch screen Return is a newline and the arrow button sends
 *  (composer-enter.ts, 1f95efd7); Ctrl/⌘+Enter sends everywhere, as it does
 *  on a tablet with a keyboard. The mobile project has a touch screen. */
export const SEND_KEY = "ControlOrMeta+Enter";
