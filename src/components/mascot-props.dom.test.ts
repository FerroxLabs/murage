// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// H63 avatar props, in a real DOM: the avatar editor's Prop row and the one mascot component every surface draws through.
//  W1  picking a prop in the editor patches the bot; the avatar every surface uses (BotAvatar) then draws the prop layer.
//  W2  every body x every prop: the prop layer, as drawn, stays inside the avatar box.
//  W3  a photo avatar: no Prop row, no layer.
//  W4  an unknown prop id on the bot: the mascot draws, without a prop, without an error.
//      Below MASCOT_PROP_MIN_PX the prop is not drawn.
import { createElement as h } from "react";
import { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { MASCOT_BODY_IDS } from "../../shared/mascot-bodies";
import { MASCOT_PROP_IDS, MASCOT_PROP_MIN_PX, MASCOT_PROP_NAMES } from "../../shared/mascot-props";
import { FACE_BOX } from "./EmberAvatar";

vi.mock("./bot-settings-drafts", () => ({ useBotSettingsDraft: () => {} }));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()),
  useStore: () => ({ state: { config: null }, dispatch: vi.fn(), flushBotPatches: vi.fn() }),
}));

import { BotAvatar, EmberAvatar } from "./Avatar";
import { BotProfileAvatarCard } from "./BotProfileAvatarCard";

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

const layer = (root: ParentNode) => root.querySelector("g[data-mascot-prop]");
const card = (bot: Record<string, unknown>, onPatch = vi.fn()) => ({
  onPatch,
  app: mount(h(BotProfileAvatarCard, { bot: { id: "b1", name: "Vega", color: "orange", ...bot } as never, activeState: "idle", mascotMotion: null, onPatch })),
});

describe("W1 the avatar editor's Prop row", () => {
  it("offers None first and the six props; a press patches the bot, and None takes the prop off", () => {
    const { app, onPatch } = card({ mascotBody: "circle" });
    const group = app.container.querySelector('[role="group"][aria-label="Mascot prop"]')!;
    expect(group).not.toBeNull();
    const buttons = [...group.querySelectorAll("button")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["No prop", ...MASCOT_PROP_IDS.map((id) => `Wear the ${MASCOT_PROP_NAMES[id]}`)]);
    expect(buttons[0]!.getAttribute("aria-pressed")).toBe("true");
    act(() => buttons[1]!.click());
    expect(onPatch).toHaveBeenLastCalledWith({ mascotProp: "glasses" });
    act(() => buttons[0]!.click());
    expect(onPatch).toHaveBeenLastCalledWith({ mascotProp: null });
  });

  it("marks the bot's prop as chosen and each tile shows that prop on the bot's own body", () => {
    const { app } = card({ mascotBody: "star", mascotProp: "crown" });
    const group = app.container.querySelector('[role="group"][aria-label="Mascot prop"]'); expect(group).not.toBeNull();
    const pressed = group!.querySelector('button[aria-pressed="true"]')!;
    expect(pressed.getAttribute("aria-label")).toBe("Wear the Crown");
    expect(layer(pressed)?.getAttribute("data-mascot-prop")).toBe("crown");
  });

  it("the avatar every surface draws (sidebar, chat header, team faces) wears the saved prop", () => {
    for (const prop of MASCOT_PROP_IDS) {
      const app = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", mascotBody: "squircle", mascotProp: prop }, size: 44, animated: false }));
      expect(layer(app.container)?.getAttribute("data-mascot-prop"), prop).toBe(prop);
      expect(layer(app.container)!.children.length, prop).toBeGreaterThan(0);
      app.unmount();
    }
    const plain = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue" }, size: 44, animated: false }));
    expect(layer(plain.container)).toBeNull();
  });
});

/** The box the drawing occupies in viewBox units, read back from the rendered prop layer. */
function drawnBounds(g: Element): [number, number, number, number] {
  const m = /^translate\(([-\d.]+) ([-\d.]+)\) scale\(([-\d.]+)\) translate\(([-\d.]+) ([-\d.]+)\)$/.exec(g.getAttribute("transform") ?? "");
  if (!m) throw new Error(`unexpected prop transform ${g.getAttribute("transform")}`);
  const [ax, ay, s, tx, ty] = m.slice(1).map(Number) as [number, number, number, number, number];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x: number, y: number, pad: number) => {
    x0 = Math.min(x0, x - pad); x1 = Math.max(x1, x + pad); y0 = Math.min(y0, y - pad); y1 = Math.max(y1, y + pad);
  };
  for (const el of g.children) {
    const n = (name: string) => Number(el.getAttribute(name) ?? 0);
    const pad = n("stroke-width") / 2;
    if (el.tagName === "circle") { add(n("cx") - n("r"), n("cy") - n("r"), pad); add(n("cx") + n("r"), n("cy") + n("r"), pad); }
    else if (el.tagName === "rect") { add(n("x"), n("y"), pad); add(n("x") + n("width"), n("y") + n("height"), pad); }
    else if (el.tagName === "polygon" || el.tagName === "polyline") {
      for (const pair of (el.getAttribute("points") ?? "").trim().split(/\s+/)) { const [x, y] = pair.split(",").map(Number); add(x!, y!, pad); }
    } else throw new Error(`unexpected prop element ${el.tagName}`);
  }
  const map = (x: number, y: number) => [ax + s * (x + tx), ay + s * (y + ty)] as const;
  const [a, b] = map(x0, y0), [c, d] = map(x1, y1);
  return [a, b, c, d];
}

describe("W2 every body x every prop stays inside the avatar box", () => {
  const MIN = -15, MAX = FACE_BOX + 15; // the mascot's viewBox: the face box plus its 15-unit margin
  for (const body of MASCOT_BODY_IDS) for (const prop of MASCOT_PROP_IDS) it(`${body} wearing ${prop}`, () => {
    const app = mount(h(EmberAvatar, { color: "green", body, prop, size: 64, animated: false, trackPointer: false }));
    const g = layer(app.container);
    expect(g?.getAttribute("data-mascot-prop")).toBe(prop);
    const [x0, y0, x1, y1] = drawnBounds(g!);
    expect(x0, `${body}/${prop} left`).toBeGreaterThanOrEqual(MIN);
    expect(y0, `${body}/${prop} top`).toBeGreaterThanOrEqual(MIN);
    expect(x1, `${body}/${prop} right`).toBeLessThanOrEqual(MAX);
    expect(y1, `${body}/${prop} bottom`).toBeLessThanOrEqual(MAX);
  });
});

describe("W3 a photo avatar has no prop", () => {
  it("shows no Prop row in the editor and draws no prop layer, even with a prop saved", () => {
    const photo = { avatarCrop: "circle", avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png", mascotProp: "glasses" };
    const { app } = card(photo);
    expect(app.container.querySelector('[aria-label="Mascot prop"]')).toBeNull();
    const avatar = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", ...photo } as never, size: 44, animated: false }));
    expect(avatar.container.querySelector("img")).not.toBeNull();
    expect(layer(avatar.container)).toBeNull();
  });
});

describe("W4 an unknown prop id, and the smallest sizes", () => {
  it("draws the mascot without a prop and without an error", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", mascotProp: "jetpack" as never }, size: 44, animated: false }));
      expect(app.container.querySelector("svg")).not.toBeNull();
      expect(layer(app.container)).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally { errors.mockRestore(); }
  });

  it(`draws no prop below ${MASCOT_PROP_MIN_PX} px and draws it at ${MASCOT_PROP_MIN_PX} px`, () => {
    const small = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", mascotProp: "cap" }, size: MASCOT_PROP_MIN_PX - 1, animated: false }));
    expect(small.container.querySelector("svg")).not.toBeNull();
    expect(layer(small.container)).toBeNull();
    const edge = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", mascotProp: "cap" }, size: MASCOT_PROP_MIN_PX, animated: false }));
    expect(layer(edge.container)?.getAttribute("data-mascot-prop")).toBe("cap");
  });
});

// Base-RED controls for the two guards above (Astra r3 pass 2): each first proves the same bot DOES wear a prop where it should,
// so on a build without props the case fails at that assertion, not by passing its guard half.
describe("W3/W4 controls", () => {
  it("W3 the same bot drawn as a mascot wears its prop; drawn from its photo it wears none", () => {
    const photo = { avatarCrop: "circle", avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png" };
    const mascot = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", mascotProp: "glasses" }, size: 44, animated: false }));
    expect(layer(mascot.container)?.getAttribute("data-mascot-prop")).toBe("glasses");
    const pictured = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", mascotProp: "glasses", ...photo } as never, size: 44, animated: false }));
    expect(pictured.container.querySelector("img")).not.toBeNull();
    expect(layer(pictured.container)).toBeNull();
  });

  it("W4 a known prop id draws its layer; an unknown one draws none and logs no error", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const known = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", mascotProp: "headset" }, size: 44, animated: false }));
      expect(layer(known.container)?.getAttribute("data-mascot-prop")).toBe("headset");
      const unknown = mount(h(BotAvatar, { bot: { name: "Vega", color: "blue", mascotProp: "jetpack" as never }, size: 44, animated: false }));
      expect(unknown.container.querySelector("svg")).not.toBeNull();
      expect(layer(unknown.container)).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally { errors.mockRestore(); }
  });
});

it.each([
  ["de", "ACCESSOIRE", "Keins", "Kein Accessoire", "Brille aufsetzen", "Headset aufsetzen", "Kappe aufsetzen", "Fliege anlegen", "Bleistift tragen", "Krone aufsetzen"],
  ["es", "ACCESORIO", "Ninguno", "Sin accesorio", "Poner las gafas", "Poner los auriculares", "Poner la gorra", "Poner la pajarita", "Poner el lápiz", "Poner la corona"],
  ["fr", "ACCESSOIRE", "Aucun", "Sans accessoire", "Mettre les lunettes", "Mettre le casque", "Mettre la casquette", "Mettre le nœud papillon", "Mettre le crayon", "Mettre la couronne"],
  ["hi", "एक्सेसरी", "कोई नहीं", "कोई एक्सेसरी नहीं", "चश्मा पहनाएँ", "हेडसेट पहनाएँ", "टोपी पहनाएँ", "बो टाई पहनाएँ", "पेंसिल लगाएँ", "मुकुट पहनाएँ"],
  ["ja", "アクセサリー", "なし", "アクセサリーなし", "メガネをかける", "ヘッドセットを着ける", "キャップをかぶる", "蝶ネクタイを着ける", "鉛筆を付ける", "王冠をかぶる"],
  ["pt-br", "ACESSÓRIO", "Nenhum", "Sem acessório", "Colocar os óculos", "Colocar o fone com microfone", "Colocar o boné", "Colocar a gravata-borboleta", "Colocar o lápis", "Colocar a coroa"],
  ["zh", "配饰", "无", "不佩戴配饰", "戴上眼镜", "戴上耳麦", "戴上帽子", "戴上领结", "别上铅笔", "戴上王冠"],
])("H63s shows the prop picker and names each choice in %s", async (locale, heading, none, noProp, ...wear) => {
  const { setLocale } = await import("@/lib/i18n");
  try {
    await setLocale(locale);
    const { app } = card({});
    const group = [...app.container.querySelectorAll('[role="group"]')].find((g) => g.querySelectorAll("button").length === 7);
    const buttons = [...(group?.querySelectorAll("button") ?? [])];
    expect([
      group?.previousElementSibling?.textContent,
      group?.getAttribute("aria-label"),
      buttons[0]?.textContent,
      ...buttons.map((button) => button.getAttribute("aria-label")),
      ...buttons.map((button) => button.title),
    ]).toEqual([heading, heading, none, noProp, ...wear, none, ...wear]);
  } finally {
    await setLocale("en");
  }
});
