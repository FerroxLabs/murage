// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The home door's Go press (ported from tools/back-restore.test.ts, Door part): the first press holds the button at Opening...,
// a second press while it works does nothing, a failure turns it on again with one line, and Back (a restored pageshow) gives the
// button back. CloudDoor runs on a small hook runtime (react's useState/useRef/useEffect replaced below) against a fake window.
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rt = vi.hoisted(() => {
  let slots: unknown[] = [];
  let effects: { deps?: unknown[]; cleanup?: unknown }[] = [];
  let queued: (() => void)[] = [];
  let seeds: unknown[] = [];
  let i = 0, e = 0, dirty = false;
  let last: { component: (props: never) => unknown; props: unknown } | null = null;
  let out: unknown = null;
  const api = {
    useState(init: unknown) {
      const k = i++;
      if (!(k in slots)) slots[k] = typeof init === "function" ? (init as () => unknown)() : init;
      const set = (v: unknown) => {
        const next = typeof v === "function" ? (v as (p: unknown) => unknown)(slots[k]) : v;
        if (!Object.is(next, slots[k])) { slots[k] = next; dirty = true; }
      };
      return [slots[k], set];
    },
    useRef(init: unknown) {
      const k = i++;
      if (!(k in slots)) slots[k] = { current: seeds.length ? seeds.shift() : init };
      return slots[k];
    },
    useEffect(fn: () => unknown, deps?: unknown[]) {
      const k = e++;
      const prev = effects[k];
      if (prev && deps && prev.deps && deps.every((d, j) => Object.is(d, prev.deps![j]))) return;
      queued.push(() => {
        if (typeof prev?.cleanup === "function") (prev.cleanup as () => void)();
        effects[k] = { deps, cleanup: fn() };
      });
    },
    /** Renders, runs the effects, renders again while state moved. Returns the last output. */
    render<P>(component: (props: P) => unknown, props: P): unknown {
      last = { component: component as never, props };
      for (let pass = 0; pass < 20; pass++) {
        i = 0; e = 0; dirty = false; queued = [];
        out = component(props);
        for (const run of queued) run();
        if (!dirty) return out;
      }
      throw new Error("render loop");
    },
    rerender() { return last ? api.render(last.component, last.props as never) : null; },
    seedRefs(...values: unknown[]) { seeds = values; },
    reset() {
      for (const fx of effects) if (typeof fx?.cleanup === "function") (fx.cleanup as () => void)();
      slots = []; effects = []; queued = []; seeds = []; last = null; out = null;
    },
  };
  return api;
});

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  return { ...real, useState: rt.useState, useRef: rt.useRef, useEffect: rt.useEffect };
});
const door = vi.hoisted(() => ({ bindOf: async (): Promise<string> => "ab".repeat(32) }));
vi.mock("@/lib/cloud-door", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/cloud-door")>();
  return {
    ...real,
    homeMeta: () => ({ homeId: "home-1", siteOrigin: "https://murage.ai" }),
    ensureDevice: async () => ({ deviceId: null, publicKey: {} }),
    bindOf: () => door.bindOf(),
    refreshSession: async () => false,
    reportDoorProblem: () => undefined,
  };
});

import { StorageBlocked, StorageRefused, doorCopy, onBackRestore } from "@/lib/cloud-door";
import { CloudDoor, GO_REARM_MS } from "./Door";

type El = ReactElement<Record<string, unknown>>;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const pageshow = (persisted: boolean) => Object.assign(new Event("pageshow"), { persisted });
/** Every element in an output tree (function components are not run: their props are what the parent decided). */
function elements(node: ReactNode): El[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const el = node as El;
  return [el, ...elements(el.props.children as ReactNode), ...elements(el.props.action as ReactNode), ...elements(el.props.text as ReactNode)];
}
const buttons = (node: unknown) => elements(node as ReactNode).filter((el) => el.type === "button");
/** The door's buttons: CloudDoor answers with its view (a plain function, no hooks), run here to see what it draws. */
const doorButtons = (out: unknown) => { const view = out as El; return buttons((view.type as (p: unknown) => ReactNode)(view.props)); };

let page: EventTarget & { location: { assign: (url: string) => void } };
let doc: EventTarget & { visibilityState: string };
let assigned: string[];
beforeEach(() => {
  assigned = [];
  page = Object.assign(new EventTarget(), { location: { assign: (url: string) => { assigned.push(url); } } });
  vi.stubGlobal("window", page);
  vi.stubGlobal("location", { pathname: "/", hash: "", assign: (url: string) => { assigned.push(url); }, replace: () => undefined });
  vi.stubGlobal("history", { replaceState: () => undefined });
  doc = Object.assign(new EventTarget(), { visibilityState: "visible", querySelector: () => null, documentElement: { dataset: {} } });
  vi.stubGlobal("document", doc);
});
afterEach(() => { rt.reset(); vi.unstubAllGlobals(); vi.useRealTimers(); });
afterEach(() => { door.bindOf = async () => "ab".repeat(32); });
const OPEN = `https://murage.ai/home/cloud/open?home=home-1&auto=1&k=${"ab".repeat(32)}`;
const alerts = (out: unknown) => { const view = out as El; return elements((view.type as (p: unknown) => ReactNode)(view.props)).filter((el) => el.props.role === "alert"); };

describe("onBackRestore", () => {
  it("runs on a restored pageshow only, and stops after cleanup", () => {
    const target = new EventTarget();
    let runs = 0;
    const stop = onBackRestore(target, () => { runs++; });
    target.dispatchEvent(pageshow(false));
    expect(runs).toBe(0);
    target.dispatchEvent(pageshow(true));
    expect(runs).toBe(1);
    stop();
    target.dispatchEvent(pageshow(true));
    expect(runs).toBe(1);
  });
});

describe("CloudDoor Go press", () => {
  it("a double press leaves for the site once", async () => {
    rt.render(CloudDoor, { children: "the app" });
    await settle();
    const [go] = doorButtons(rt.rerender());
    (go.props.onClick as () => void)();
    (go.props.onClick as () => void)();
    await settle();
    expect(assigned).toEqual([OPEN]);
  });

  it("a failed press turns the button on again with one line, and a second press leaves", async () => {
    rt.render(CloudDoor, { children: "the app" });
    await settle();
    door.bindOf = async () => { throw new Error("key hash failed"); };
    let [go] = doorButtons(rt.rerender());
    (go.props.onClick as () => void)();
    await settle();
    const out = rt.rerender();
    [go] = doorButtons(out);
    expect(assigned).toEqual([]);
    expect(go.props.disabled).toBe(false);
    expect(go.props.children).toBe(doorCopy.goButton);
    expect(alerts(out).map((el) => el.props.children)).toEqual([doorCopy.goFailed]);
    door.bindOf = async () => "ab".repeat(32);
    (go.props.onClick as () => void)();
    await settle();
    expect(assigned).toEqual([OPEN]);
  });

  it("Door: Go to murage.ai is at Opening... while the page leaves; Back gives the button back, and a second Go leaves again", async () => {
    let out = rt.render(CloudDoor, { children: "the app" });
    await settle();
    out = rt.rerender();
    let [go] = doorButtons(out);
    expect(go.props.children).toBe(doorCopy.goButton);
    (go.props.onClick as () => void)();
    await settle();
    out = rt.rerender();
    [go] = doorButtons(out);
    expect(assigned).toEqual([`https://murage.ai/home/cloud/open?home=home-1&auto=1&k=${"ab".repeat(32)}`]);
    expect(go.props.disabled).toBe(true);
    expect(go.props.children).toBe(doorCopy.goBusy);
    // A normal pageshow (first load) changes nothing.
    page.dispatchEvent(pageshow(false));
    [go] = doorButtons(rt.rerender());
    expect(go.props.disabled).toBe(true);
    page.dispatchEvent(pageshow(true));
    [go] = doorButtons(rt.rerender());
    expect(go.props.disabled).toBe(false);
    expect(go.props["aria-busy"]).toBeUndefined();
    expect(go.props.children).toBe(doorCopy.goButton);
    (go.props.onClick as () => void)();
    await settle();
    expect(assigned.length).toBe(2);
  });
});

// homedoor1r (fr-homedoor1r-REVIEW.md) Mediums 1 to 3.
describe("CloudDoor Go press: a cancelled leave, and the blocked or storage screen", () => {
  const press = (out: unknown) => { const [go] = doorButtons(out); (go.props.onClick as () => void)(); };
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  it("Medium 1: the page is still here GO_REARM_MS after the press left (a cancelled navigation): the button is on again, no failed line", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    rt.render(CloudDoor, { children: "the app" });
    await tick();
    press(rt.rerender());
    await tick();
    let out = rt.rerender();
    expect(assigned).toEqual([OPEN]);
    expect(doorButtons(out)[0].props.children).toBe(doorCopy.goBusy);
    await tick(GO_REARM_MS - 1);
    expect(doorButtons(rt.rerender())[0].props.disabled, "still at Opening... while the site may be slow").toBe(true);
    await tick(1);
    out = rt.rerender();
    const [go] = doorButtons(out);
    expect(go.props.disabled).toBe(false);
    expect(go.props.children).toBe(doorCopy.goButton);
    expect(alerts(out)).toEqual([]);
    press(out);
    await tick();
    expect(assigned).toEqual([OPEN, OPEN]);
  });

  it("Medium 1: back to this tab after the press left and the page is still here: the button is on again", async () => {
    rt.render(CloudDoor, { children: "the app" });
    await settle();
    press(rt.rerender());
    await settle();
    expect(doorButtons(rt.rerender())[0].props.disabled).toBe(true);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(doorButtons(rt.rerender())[0].props.disabled, "hidden: the page may be leaving").toBe(true);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    const out = rt.rerender();
    expect(doorButtons(out)[0].props.disabled).toBe(false);
    expect(doorButtons(out)[0].props.children).toBe(doorCopy.goButton);
    expect(alerts(out)).toEqual([]);
  });

  it("a shown tab before anything left (the press still works) changes nothing: one press, one leave", async () => {
    let release: (value: string) => void = () => undefined;
    door.bindOf = () => new Promise<string>((resolve) => { release = resolve; });
    rt.render(CloudDoor, { children: "the app" });
    await settle();
    press(rt.rerender());
    await settle();
    doc.dispatchEvent(new Event("visibilitychange"));
    const [go] = doorButtons(rt.rerender());
    expect(go.props.disabled).toBe(true);
    (go.props.onClick as () => void)();
    release("ab".repeat(32));
    await settle();
    expect(assigned).toEqual([OPEN]);
  });

  it("Mediums 2 and 3: a Go press that hits a blocked key store shows Try again; Try again comes back to Go with no failed line, and Go leaves", async () => {
    rt.render(CloudDoor, { children: "the app" });
    await settle();
    door.bindOf = async () => { throw new StorageBlocked(); };
    press(rt.rerender());
    await settle();
    let out = rt.rerender() as El;
    expect(out.props.state).toEqual({ kind: "blocked" });
    const [again] = doorButtons(out);
    expect(again.props.children).toBe(doorCopy.tryAgain);
    expect(alerts(out)).toEqual([]);
    door.bindOf = async () => "ab".repeat(32);
    (again.props.onClick as () => void)();
    rt.rerender();
    await settle();
    out = rt.rerender() as El;
    expect(out.props.state).toEqual({ kind: "openFromSite", button: true });
    expect(doorButtons(out)[0].props.children).toBe(doorCopy.goButton);
    expect(alerts(out), "no failed line under a button nobody pressed in this pass").toEqual([]);
    press(out);
    await settle();
    expect(assigned).toEqual([OPEN]);
  });

  it("Medium 3: a Go press whose key store is refused shows the storage screen, with no button and no failed line", async () => {
    rt.render(CloudDoor, { children: "the app" });
    await settle();
    door.bindOf = async () => { throw new StorageRefused(); };
    press(rt.rerender());
    await settle();
    const out = rt.rerender() as El;
    expect(out.props.state).toEqual({ kind: "message", text: doorCopy.storage });
    expect(doorButtons(out)).toEqual([]);
    expect(alerts(out)).toEqual([]);
    expect(assigned).toEqual([]);
  });
});
