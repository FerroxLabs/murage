// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H109, second round: the stored stamp is never changed by reading it, and only the chat hover reads a Fuigo route alias as
// "asked for <model> through <connection>". Arbiter ruling (arb-modellabel1): a row never carries the Connection's name; the hover
// takes it live from the labels route, and without it says "asked for <model>". Pure parts: the one decoder of a stored row (a
// restore and every reread go through it), the hover rule, the stamp builder and the three translated lines.
import { describe, expect, it } from "vitest";

import * as notes from "../shared/chat-engine-notes.ts";
import de from "../src/locales/de.json" with { type: "json" };
import en from "../src/locales/en.json" with { type: "json" };
import es from "../src/locales/es.json" with { type: "json" };
import fr from "../src/locales/fr.json" with { type: "json" };
import hi from "../src/locales/hi.json" with { type: "json" };
import ja from "../src/locales/ja.json" with { type: "json" };
import ptBr from "../src/locales/pt-br.json" with { type: "json" };
import zh from "../src/locales/zh.json" with { type: "json" };
import { engineStamp } from "./engine-profile.ts";
import { rowToMessage } from "./transcript-seq.ts";

const ALIAS = "murage_selected";
const stored = (engine: Record<string, unknown>) => ({ seq: 4, json: JSON.stringify({ id: "m1", role: "bot", kind: "text", text: "hi", at: 1, engine }) });
const label = (e: { instanceId: string }) => e.instanceId === "fuigo" ? "Fuigo" : e.instanceId === "codex" ? "Codex" : e.instanceId;

describe("H109 the stored stamp is read back as stored", () => {
  it("a row stamped with the alias decodes unchanged, with or without a Connection, Fuigo or not", () => {
    for (const engine of [
      { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1", capabilityHash: "h" },
      { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-gone", capabilityHash: "h" },
      { instanceId: "codex", driverKind: "codex", model: ALIAS, capabilityHash: "h" },
      { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1", asked: { model: "m-5" }, capabilityHash: "h" },
    ]) {
      const row = stored(engine);
      expect(rowToMessage(row).engine).toEqual(engine);
      // decode then encode (a restore, a patch) gives back the same bytes for the stamp
      expect(JSON.parse(JSON.stringify(rowToMessage(row))).engine).toEqual(JSON.parse(row.json).engine);
    }
  });
});

describe("H109 the hover", () => {
  it("a Fuigo answer on the owner's Connection says what was asked for and through which Connection, never that it answered", () => {
    const engine = { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1", asked: { model: "m-5" } };
    expect(notes.isRoutedAliasStamp(engine)).toBe(true);
    // the name is today's, from the labels route; a rename shows the new name
    expect(notes.engineHoverLabel(engine, label, (id) => id === "conn-1" ? "Research" : undefined)).toBe("Fuigo, asked for m-5 through Research");
    expect(notes.engineHoverLabel(engine, label, () => "Renamed later")).toBe("Fuigo, asked for m-5 through Renamed later");
  });
  it("a name the labels route leaves out (deleted, or it holds a saved key) leaves only the model asked for; a name on the row is never read", () => {
    const engine = { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1", asked: { model: "m-5" } };
    expect(notes.engineHoverLabel(engine, label, () => undefined)).toBe("Fuigo, asked for m-5");
    expect(notes.engineHoverLabel(engine, label)).toBe("Fuigo, asked for m-5");
    // a row written by the earlier round of this branch carried a name: it is never shown
    expect(notes.engineHoverLabel({ ...engine, asked: { model: "m-5", connection: "Team KEYLIKE" } } as never, label)).toBe("Fuigo, asked for m-5");
  });
  it("an older row without `asked` names its Connection while it exists, else only the engine; never the alias", () => {
    const engine = { instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS, connectionId: "conn-1" };
    expect(notes.engineHoverLabel(engine, label, (id) => id === "conn-1" ? "Research" : undefined)).toBe("Fuigo, through Research");
    expect(notes.engineHoverLabel(engine, label, () => undefined)).toBe("Fuigo");
    expect(notes.engineHoverLabel(engine, label)).toBe("Fuigo");
  });
  it("a model really called murage_selected on any other engine, or on Fuigo without a Connection, is shown as before", () => {
    expect(notes.engineHoverLabel({ instanceId: "codex", driverKind: "codex", model: ALIAS }, label, () => "Research")).toBe(`Codex, ${ALIAS}`);
    expect(notes.engineHoverLabel({ instanceId: "codex", driverKind: "codex", model: ALIAS, connectionId: "conn-1" }, label, () => "Research")).toBe(`Codex, ${ALIAS}`);
    expect(notes.engineHoverLabel({ instanceId: "fuigo", driverKind: "fuigoAgent", model: ALIAS }, label, () => "Research")).toBe(`Fuigo, ${ALIAS}`);
    // a routed Fuigo answer whose engine reported a real model keeps that model
    expect(notes.engineHoverLabel({ instanceId: "fuigo", driverKind: "fuigoAgent", model: "served-x", connectionId: "conn-1", asked: { model: "m-5" } }, label, () => "Research")).toBe("Fuigo, served-x");
    expect(notes.FUIGO_ROUTE_ALIAS).toBe(ALIAS);
  });
  it("the three lines exist in all 8 languages with the same placeholders", () => {
    for (const pack of [en, de, es, fr, hi, ja, ptBr, zh] as Array<Record<string, string>>) {
      expect(pack["chat.engine.askedFor"]?.match(/\{\w+\}/g)?.sort()).toEqual(["{connection}", "{engine}", "{model}"]);
      expect(pack["chat.engine.through"]?.match(/\{\w+\}/g)?.sort()).toEqual(["{connection}", "{engine}"]);
      expect(pack["chat.engine.asked"]?.match(/\{\w+\}/g)?.sort()).toEqual(["{engine}", "{model}"]);
    }
    expect(en["chat.engine.askedFor"]).toBe("{engine}, asked for {model} through {connection}");
    expect(en["chat.engine.asked"]).toBe("{engine}, asked for {model}");
  });
});

describe("H109 the stamp", () => {
  const instance = { instanceId: "fuigo", driverKind: "fuigoAgent", adapter: { capabilities: { sessionModelSwitch: "in-session" } }, models: { default: "d", options: [{ id: "d", contextWindow: 200_000 }] } } as never;
  it("keeps the reported model and carries `asked` unchanged; without it the stamp is the 1.0.25 stamp", () => {
    const asked = { model: "m-5" };
    const withAsked = engineStamp(instance, ALIAS, "conn-1", asked), without = engineStamp(instance, ALIAS, "conn-1");
    expect(withAsked).toMatchObject({ model: ALIAS, connectionId: "conn-1", asked });
    expect(without).not.toHaveProperty("asked");
    expect(withAsked.capabilityHash).toBe(without.capabilityHash);
  });
});
