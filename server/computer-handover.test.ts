// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { admissionRouteLine } from "./browser-ladder.ts";
import { MIDTURN_SCREEN_TEXT, computerHandoverMounted, midturnRouteLine } from "./computer-handover.ts";

const admission = (code: string | undefined, ownersBrowser: boolean, mounted = false) => admissionRouteLine({
  botName: "Fixture bot", mounted, ...(ownersBrowser ? { ownersBrowserCode: code } : { ownBrowserCode: code }),
});

describe("browser recovery at turn admission", () => {
  it.each(["builtin_missing", "builtin_check_failed", "builtin_restart", "browser_sandbox_enable", "browser_release_failed"])("offers a browser retry for %s", (code) => {
    expect(admission(code, false)).toEqual({ state: "no-web", rung: 0, code, button: "try-again",
      text: "Fixture bot's browser didn't start, so Fixture bot answered without the web." });
  });

  it.each(["browser_extension_setup_required", "browser_extension_not_ready", "host_offline", "chrome_closed", "debugging_off", "binding_capacity", "update_murage"])("leaves %s to the connection card", (code) => {
    expect(admission(code, true)).toBeUndefined();
  });

  it.each(["paused", "handoff", "uncertain", "connection_lost", "allow_not_given", "stopped", "direct_reserved", "builtin_page_locked", "constructor", undefined])("does not offer a retry for %s", (code) => {
    expect(admission(code, false)).toBeUndefined();
  });

  it("a mounted browser has no retry line", () => {
    expect(admission("builtin_restart", false, true)).toBeUndefined();
  });
});

describe("a blocked page in a mounted browser", () => {
  it.each([[false, "use Take control"], [true, "Pause in Murage for Chrome first"]] as const)("asks the owner to take over with the existing control (extension %s)", (extension, control) => {
    const text = computerHandoverMounted(extension);
    for (const word of ["tab_gone twice", "captcha", "bot check", "403", "stop and ask the owner to do that step in the browser", control]) expect(text).toContain(word);
    expect(text).toContain("Never use computer tools for a web page.");
    expect(text).not.toContain("Switching to the computer:");
  });
});

it("the allowed non-web screen step still records its route line without words", () => {
  expect(MIDTURN_SCREEN_TEXT, "COPY-PENDING-SEAN").toBe("");
  expect(midturnRouteLine(undefined)).toEqual({ state: "screen", rung: 3, code: "midturn_screen", text: "" });
});
