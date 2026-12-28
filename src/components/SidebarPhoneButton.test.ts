import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  deriveSidebarPhoneStatus,
  phoneSettingsAction,
  SIDEBAR_PHONE_RECENT_MS,
  SidebarPhoneStatusButton,
  type SidebarPhoneStatus,
} from "./SidebarPhoneButton";

const device = (lastSeenAt: number) => ({
  id: "phone-1",
  name: "iPhone",
  createdAt: lastSeenAt,
  lastSeenAt,
  cloudDesktopAccess: false,
});

describe("sidebar phone status", () => {
  const now = 1_900_000_000_000;

  it("uses neutral plus semantics when no phone is paired", () => {
    expect(deriveSidebarPhoneStatus({ enabled: true, devices: [], connectedDeviceIds: [] }, now)).toEqual({
      kind: "unpaired",
      words: "Add a phone",
      label: "Pair a phone",
      pairedCount: 0,
      connectedCount: 0,
    });
  });

  it("reports off and failed sidecars before offering to pair an empty device list", () => {
    expect(deriveSidebarPhoneStatus({
      enabled: false,
      devices: [],
      connectedDeviceIds: [],
    }, now)).toEqual({
      kind: "off",
      words: "Phone access off",
      label: "Phone access off",
      pairedCount: 0,
      connectedCount: 0,
    });
    expect(deriveSidebarPhoneStatus({
      enabled: true,
      devices: [],
      connectedDeviceIds: [],
      error: "sidecar unavailable",
    }, now)).toEqual({
      kind: "unavailable",
      words: "Phones",
      label: "Phone status unavailable",
      pairedCount: 0,
      connectedCount: 0,
    });
  });

  it("turns green only for a paired phone with a live authenticated stream", () => {
    const recent = device(now - SIDEBAR_PHONE_RECENT_MS);
    expect(deriveSidebarPhoneStatus({
      enabled: true,
      devices: [recent],
      connectedDeviceIds: ["phone-1"],
    }, now)).toMatchObject({ kind: "connected", label: "Phone connected", connectedCount: 1 });
    expect(
      deriveSidebarPhoneStatus({ enabled: true, devices: [recent], connectedDeviceIds: [] }, now),
    ).toMatchObject({ kind: "disconnected", label: "Phone paired: not connected" });
    expect(deriveSidebarPhoneStatus({
      enabled: false,
      devices: [recent],
      connectedDeviceIds: ["phone-1"],
    }, now).kind).toBe("off");
    expect(deriveSidebarPhoneStatus({
      enabled: true,
      devices: [recent],
      connectedDeviceIds: ["phone-1"],
      error: "not responding",
    }, now).kind).toBe("unavailable");
  });

  it("reports partial live connectivity without implying every paired phone is online", () => {
    expect(deriveSidebarPhoneStatus({
      enabled: true,
      devices: [device(now - 1_000), { ...device(now - SIDEBAR_PHONE_RECENT_MS - 1), id: "phone-2" }],
      connectedDeviceIds: ["phone-1"],
    }, now)).toMatchObject({
      kind: "connected",
      label: "1 of 2 phones connected",
      pairedCount: 2,
      connectedCount: 1,
    });
  });

  it("keeps the older last-seen compatibility status neutral", () => {
    expect(deriveSidebarPhoneStatus({
      enabled: true,
      devices: [device(now - 1_000)],
    }, now)).toMatchObject({
      kind: "recent",
      label: "Phone active recently",
      connectedCount: 0,
    });
  });

  it("opens Settings directly on the internal Phone section", () => {
    expect(phoneSettingsAction()).toEqual({
      type: "toggleAppSettings",
      open: true,
      section: "companion",
    });
  });
});

describe("SidebarPhoneStatusButton", () => {
  const render = (density: "comfortable" | "compact" | "icons", status: SidebarPhoneStatus) =>
    renderToStaticMarkup(createElement(SidebarPhoneStatusButton, {
      density,
      status,
      onOpen: vi.fn(),
    }));

  it("keeps its plain status accessible in the full sidebar without exposing connection details", () => {
    const markup = render("comfortable", {
      kind: "connected",
      words: "1 phone",
      label: "Phone connected",
      pairedCount: 1,
      connectedCount: 1,
    });

    expect(markup).toContain('aria-label="Phone connected"');
    expect(markup).toContain('title="Phone connected"');
    expect(markup).toContain('data-sidebar-density="comfortable"');
    expect(markup).toContain('data-phone-status="connected"');
    expect(markup).toContain("data-phone-connected");
    expect(markup).toContain("text-success");
    expect(markup).not.toMatch(/192\.168|\.local|\.ts\.net|Pairing address/);
  });

  it("is the same foot button on Pictures only and shows the plus only when unpaired", () => {
    const unpaired = render("icons", {
      kind: "unpaired",
      words: "Add a phone",
      label: "Pair a phone",
      pairedCount: 0,
      connectedCount: 0,
    });
    const stale = render("icons", {
      kind: "stale",
      words: "1 phone",
      label: "Phone paired: not recently active",
      pairedCount: 1,
      connectedCount: 0,
    });

    expect(unpaired).toContain('data-sidebar-density="icons"');
    expect(unpaired).toContain('class="sb-ib"');
    expect(unpaired).toContain("data-phone-plus");
    expect(stale).not.toContain("data-phone-plus");
    expect(stale).not.toContain("text-success");
  });

  it("uses the same fixed-size control in the compact text sidebar", () => {
    const markup = render("compact", {
      kind: "stale",
      words: "1 phone",
      label: "Phone paired: not recently active",
      pairedCount: 1,
      connectedCount: 0,
    });

    expect(markup).toContain('data-sidebar-density="compact"');
    // With words since PHONEBUTTONWORD-1028: its own thin line, .sb-phone in styles.css.
    expect(markup).toContain('class="sb-phone"');
  });
});

describe("TENJOBS-APP-GAPS job 9: the ten-jobs walk finds the phone button under every label", () => {
  const now = 1_900_000_000_000;
  const at = (id: string, lastSeenAt: number) => ({ ...device(lastSeenAt), id });
  const snapshots = [
    undefined,
    null,
    { enabled: true, devices: [], connectedDeviceIds: [], error: "down" },
    { enabled: false, devices: [], connectedDeviceIds: [] },
    { enabled: true, devices: [], connectedDeviceIds: [] },
    { enabled: true, devices: [at("a", now)], connectedDeviceIds: ["a"] },
    { enabled: true, devices: [at("a", now), at("b", now)], connectedDeviceIds: ["a", "b"] },
    { enabled: true, devices: [at("a", now), at("b", now)], connectedDeviceIds: ["a"] },
    { enabled: true, devices: [at("a", now)], connectedDeviceIds: [] },
    { enabled: true, devices: [at("a", now), at("b", now)], connectedDeviceIds: [] },
    { enabled: true, devices: [at("a", now)] },
    { enabled: true, devices: [at("a", now), at("b", now)] },
    { enabled: true, devices: [at("a", now), at("b", 1)] },
    { enabled: true, devices: [at("a", 1)] },
    { enabled: true, devices: [at("a", 1), at("b", 1)] },
  ] as Parameters<typeof deriveSidebarPhoneStatus>[0][];

  it("matches each label the button can carry, and the walk uses that pattern", async () => {
    const pathsUrl = new URL("../../scripts/ten-jobs/paths.mjs", import.meta.url).href;
    const { PATHS, PHONE_BUTTON } = (await import(/* @vite-ignore */ pathsUrl)) as {
      PATHS: { id: number; path: { name?: unknown }[] }[];
      PHONE_BUTTON: RegExp;
    };
    expect(PATHS.find((job) => job.id === 9)?.path[0]?.name).toBe(PHONE_BUTTON);
    const labels = new Set(snapshots.map((snapshot) => deriveSidebarPhoneStatus(snapshot, now).label));
    expect(labels.size).toBe(14);
    for (const label of labels) expect(label).toMatch(PHONE_BUTTON);
    expect("Phone and other devices").not.toMatch(PHONE_BUTTON);
  });
});

// PHONEBUTTONWORD-1028 and PHONECOUNT-1028: the button says its state in short words, and counts phones only.
describe("the words on the button, and whom they count", () => {
  const now = 1_900_000_000_000;
  const named = (id: string, name: string, lastSeenAt = now) => ({ ...device(lastSeenAt), id, name });
  const phone = (id: string, lastSeenAt = now) => named(id, "Safari on iPhone", lastSeenAt);
  const of = (devices: ReturnType<typeof named>[], connectedDeviceIds?: string[], enabled = true) =>
    deriveSidebarPhoneStatus({ enabled, devices, ...(connectedDeviceIds ? { connectedDeviceIds } : {}) }, now);

  it.each([
    ["none paired", of([], []), "Add a phone"],
    ["one connected", of([phone("a")], ["a"]), "1 phone"],
    ["one of two connected", of([phone("a"), phone("b")], ["a"]), "2 phones"],
    ["two connected", of([phone("a"), phone("b")], ["a", "b"]), "2 phones"],
    ["one not connected", of([phone("a")], []), "1 phone"],
    ["two not connected", of([phone("a"), phone("b")], []), "2 phones"],
    ["recent activity alone", of([phone("a")]), "1 phone"],
    ["recent activity alone, two", of([phone("a"), phone("b")]), "2 phones"],
    ["not recently active", of([phone("a", 1)]), "1 phone"],
    ["access off", of([phone("a")], ["a"], false), "Phone access off"],
    ["unknown", deriveSidebarPhoneStatus(null, now), "Phones"],
    ["not asked yet", deriveSidebarPhoneStatus(undefined, now), "Phones"],
  ])("%s: %s", (_, status, words) => expect(status.words).toBe(words));

  it("never reports a disconnection from a last-seen timestamp alone", () => {
    for (const [status, detail] of [[of([phone("a")]), "Active recently"], [of([phone("a", 1)]), "Paired"]] as const) {
      const markup = renderToStaticMarkup(createElement(SidebarPhoneStatusButton, { density: "compact", status, onOpen: vi.fn() }));
      expect(markup.replace(/<[^>]+>/g, "")).toBe("1 phone" + detail);
    }
  });

  it("says the short words and keeps the fuller sentence for the tooltip and the screen reader", () => {
    const status = of([phone("a")], []);
    const markup = renderToStaticMarkup(createElement(SidebarPhoneStatusButton, { density: "comfortable", status, onOpen: vi.fn() }));
    expect(markup).toContain('aria-label="Phone paired: not connected"');
    expect(markup).toContain('title="Phone paired: not connected"');
    expect(markup).toContain(">1 phone</span>");
    expect(markup).toContain(">Not connected</span>");
    const rail = renderToStaticMarkup(createElement(SidebarPhoneStatusButton, { density: "icons", status, onOpen: vi.fn() }));
    expect(rail).not.toContain(">1 phone</span>");
  });

  // The names a paired device gets are the ones the browser door writes (companion/src/browser.ts browserLabel).
  const agents: Array<[string, boolean]> = [
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36", false],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36 Edg/141.0", false],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", false],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15", false],
    ["", false],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1", true],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", true],
    ["Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36", true],
  ];
  it("counts a phone and never a browser on a computer", async () => {
    const { browserLabel } = await import("../../companion/src/browser");
    for (const [agent, counted] of agents) {
      expect([browserLabel(agent), of([named("a", browserLabel(agent))], ["a"]).pairedCount]).toEqual([browserLabel(agent), counted ? 1 : 0]);
    }
    // The phone apps' own names, and whatever else a device calls itself, stay phones.
    for (const name of ["Pixel 9", "iPhone", "Ada's phone"]) expect(of([named("a", name)], []).pairedCount).toBe(1);
  });

  it("leaves a computer's browser out of the number beside the button", () => {
    const chrome = named("c", "Chrome on Mac");
    expect(of([chrome, phone("a"), phone("b")], ["c", "a"])).toMatchObject({ words: "2 phones", label: "1 of 2 phones connected", pairedCount: 2, connectedCount: 1 });
    expect(of([chrome], ["c"])).toMatchObject({ kind: "unpaired", words: "Add a phone", label: "Pair a phone" });
  });
});

it("distinguishes how many phones are paired from how many are online", () => {
  const status = deriveSidebarPhoneStatus({
    enabled: true,
    devices: [device(1), { ...device(1), id: "other" }],
    connectedDeviceIds: ["other"],
  }, 2);
  const html = renderToStaticMarkup(createElement(SidebarPhoneStatusButton, { density: "compact", status, onOpen: vi.fn() }));
  expect(html).toContain("2 phones<");
  expect(html).toContain("1 of 2 connected");
  expect(html).toContain('aria-label="1 of 2 phones connected"');
});
