// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The whole Health page, rendered (1.0.18): the Fuigo card names the installed version (HEALTH-DOCTOR-FUIGO-VERSION),
// and the headline reads only the default and the engines bots use (HEALTH-HEADLINE-FALLBACK).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineHealthAnswer, EngineHealthRow } from "@/components/shell/shell-contract";
import { setLocale } from "@/lib/i18n";
import type { HealthSummaryResponse } from "../../../shared/sentinel-view";

// Stage this lane's German strings until the shared pack includes them. Shipped translations take precedence.
vi.mock("@/locales/de.json", async original => {
  const { default: de } = await original<{ default: typeof import("@/locales/de.json") }>();
  return { default: Object.assign({
    "ux.face-g6c.health.clear": "Keine Probleme gefunden",
    "ux.face-g6c.health.checkedNow": "Gerade geprüft.",
    "ux.face-g6c.health.areas": "Auf dieser Seite nicht geprüft: Schreiben von Dateien, Engine-Aktivität und Lernen fürs Gedächtnis.",
  }, de) };
});

const fixture: { answer: EngineHealthAnswer | null } = { answer: null };
const read = vi.hoisted(() => vi.fn());

vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return { ...real, api: read, useStore: () => ({ state: real.initialState, dispatch: () => {} }), useStoreIfAny: () => ({ state: real.initialState, dispatch: () => {} }) };
});
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/components/today/use-engine-health", async (original) => {
  const real = await original<typeof import("@/components/today/use-engine-health")>();
  const { healthEngine } = await import("@/lib/today-model");
  return {
    ...real,
    useEngineHealthAnswer: () => fixture.answer,
    useEngineReading: () => fixture.answer
      ? { engine: fixture.answer.primary, health: healthEngine(fixture.answer.engines, real.answerDefaultId(fixture.answer)), flux: fixture.answer.flux, fromServer: true }
      : { engine: null, health: null, flux: "none", fromServer: false },
  };
});

const { HealthPageBody } = await import("./HealthPageBody");
const engineHealth = await import("@/components/today/use-engine-health");

const NOW = Date.now();
const ready = (over: Partial<EngineHealthRow> = {}): EngineHealthRow => ({ id: "claude", label: "Claude", state: "ready", line: "", usedBy: 2, ...over });
const answer = (over: Partial<EngineHealthAnswer> = {}): EngineHealthAnswer => {
  const engines = over.engines ?? [ready()];
  return { engines, primary: engines[0] ?? null, defaultId: "claude", flux: "ok", fluxInfo: { spendPct: 10, expires: null }, checkedAt: NOW, ...over };
};
const page = () => renderToStaticMarkup(createElement(HealthPageBody, { onLeave: () => {}, onOpenNeedsYou: () => {} }));
const headline = (html: string) => html.match(/<h2 class="lk-answer-title">([^<]*)<\/h2>/)?.[1] ?? "";
// Before the page's own reads answer (a static render runs no effect) there is no snapshot, so no all-clear (ALLCLEAR-V3):
// the engine level's "Everything is working." waits for the read and says "Checking." until then.
// SH07: the literal the owner reads (a copy of HEALTH_COPY.unavailable would follow any wording back to a dead end)
// 1.0.27 look: the third sentence ("Press Try again ...") is now the Try again button beside it, asserted with it below.
const UNAVAILABLE = "Murage could not read its health checks.";
const BEFORE_READS = "Checking this computer...";
const WORKS = "Your engines and key are working.";
const OFF = "Not checked on this page: writing files, engine activity, memory learning.";

beforeEach(() => { fixture.answer = answer(); });

afterEach(() => { vi.unstubAllGlobals(); read.mockReset(); engineHealth.resetEngineHealthForTests(); });

describe("the Fuigo card (HEALTH-DOCTOR-FUIGO-VERSION)", () => {
  it("names the version the server read from the install receipt, without a fuigo prefix, and nothing when unknown", () => {
    fixture.answer = answer({ fuigoVersion: "1.0.39" });
    expect(page()).toContain("Fuigo 1.0.39 · Flux Router");
    fixture.answer = answer({ fuigoVersion: "fuigo 1.0.42" });
    expect(page()).toContain("Fuigo 1.0.42 · Flux Router");
    fixture.answer = answer({ fuigoVersion: null });
    expect(page()).toContain("Fuigo and Flux Router");
    expect(page()).not.toMatch(/Fuigo \d/);
  });
});

describe("the headline reads the default and the engines bots use (HEALTH-HEADLINE-FALLBACK)", () => {
  const gemini = (usedBy: number) => ready({ id: "gemini", label: "Gemini", state: "missing", usedBy });
  it("no default and a missing engine no bot uses: no red dot, no finding", () => {
    fixture.answer = answer({ defaultId: null, engines: [gemini(0), ready()] });
    const html = page();
    expect(headline(html)).toBe(BEFORE_READS);
    expect(html).not.toContain("Gemini is not");
    expect(html).not.toContain('data-tone="bad"'); // the shared parts draw red by tone
    expect(html).toContain('data-health-level="unknown"');
  });

  it("the same engine once a bot uses it is the thing to fix", () => {
    fixture.answer = answer({ defaultId: null, engines: [gemini(1), ready()] });
    const html = page();
    expect(headline(html)).toBe("Gemini is not on this computer"); // the one thing to fix is the headline itself
    expect(html).toContain('data-health-level="act"');
    expect(html).toContain('data-tone="bad"');
  });
});

describe("background checks in the mounted Health page", () => {
  const partial: HealthSummaryResponse = {
    status: "ready",
    view: {
      schemaVersion: 1, publishedAt: NOW, storeRevision: 1, rows: [],
      summary: { openCount: 0, highestSeverity: null, topTitleKey: null, lastCheckedAt: NOW, lastCompleteCheckAt: NOW, coverage: "partial", scanner: "running", recoveredCount: 0, moreCount: 0 },
    },
  };
  const retired = { backgroundChecksRetired: true } as const;

  it.each([
    ["saved partial summary", { ...partial, ...retired }, "No problems found", "Checked just now.", "en", null],
    // 1.0.27: checks that are off have no history to read, so the refused issues read is not an alarm (it was a red line on every packaged Mac)
    ["unavailable history", { status: "waiting", view: null, ...retired }, "No problems found", "Checked just now.", "en", null],
    // SH07: the Health route answers unavailable (foreign or unreadable checker files): the page says what and what to do, not "just now"
    ["unavailable summary and history", { status: "unavailable", view: null }, UNAVAILABLE, "Your bots keep working.", "en", UNAVAILABLE],
    ["German", { ...partial, ...retired }, "Keine Probleme gefunden", "Gerade geprüft.", "de", null],
    ["active checks with partial results", partial, WORKS, "Some health checks are waiting for fresh information. Last complete check just now.", "en", null],
  ])("shows the right headline for %s", async (_name, summary, line, text, language, historyAlert) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await setLocale(language);
    read.mockImplementation(async (path: string) => {
      // The page's snapshot also reads the engines (ALLCLEAR-V3): the same answer the hook shows.
      if (path === "/api/engine-health") return fixture.answer;
      if (path === "/api/sentinel/summary") return summary;
      if (path.startsWith("/api/sentinel/issues?")) {
        if (summary.view === null) throw Object.assign(new Error("unavailable"), { status: 503 });
        return { ok: true, items: [], next: null, storeRevision: 1 };
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(HealthPageBody, { onLeave: () => {}, onOpenNeedsYou: () => {} })));
      // The answer says what is known to work, and under it what was not checked or what is waited for.
      expect(container.querySelector("h2")?.textContent).toBe(line);
      expect(container.querySelector(".lk-answer-text")?.textContent).toBe(text);
      if (language === "de") {
        expect(container.textContent).toContain("Auf dieser Seite nicht geprüft: Schreiben von Dateien, Engine-Aktivität und Lernen fürs Gedächtnis.");
        expect(container.textContent).toContain("Erneut prüfen");
      }
      if (line === "No problems found") expect(container.textContent).toContain(OFF);
      expect(container.textContent?.includes("Last complete check")).toBe(summary === partial);
      expect(container.querySelector('[data-health-level="unread"] h2')?.textContent ?? null).toBe(historyAlert);
      expect(Array.from(container.querySelectorAll("button"), (button) => button.textContent).filter((word) => word === "Try again")).toHaveLength(historyAlert ? 1 : 0);
      if (historyAlert) {
        const closed = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Recently closed");
        expect(closed).toBeDefined();
        await act(async () => closed!.click());
        expect(Array.from(container.querySelectorAll(".lk-answer-title, .lk-notice-title"), (alert) => alert.textContent)).toEqual([historyAlert, historyAlert]);
        expect(container.textContent).not.toContain("Nothing has closed recently.");
      }
    } finally {
      await act(async () => root.unmount());
      await setLocale("en");
    }
  });
});
