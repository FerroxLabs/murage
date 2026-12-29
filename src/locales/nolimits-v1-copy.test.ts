// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// No limits copy follows the 1.0.19 ruling: wipe-only questions, saved permission rules bypassed, disabled features off,
// MAIN RULING (sc-activate-r3 binding): other people’s threads always stay at Ask; no explicit-bot exception.
// At No limits only the wipe check may card; saved denies do not block actions. No Windows exception.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OUTSIDE_SOURCE_KEYS, localizeCallCardText, localizeOutsideNote, localizePaymentRefusal } from "@/lib/outside-note";
import { outsideTurnNote } from "../../server/auto-approve.ts";
import { callCardText } from "../../server/bot-calls-card.ts";
import type { CallIntent } from "../../server/bot-calls-machine.ts";
import { en as allEnglish } from "./index";
import { exactHash } from "../../scripts/locale-partitions.mjs";

const DIR = fileURLToPath(new URL(".", import.meta.url));
const codes = readdirSync(DIR).filter((file) => file.endsWith(".json") && file !== "source-hashes.json").map((file) => file.slice(0, -5)).sort();
const load = (code: string) => JSON.parse(readFileSync(join(DIR, `${code}.json`), "utf8")) as Record<string, string>;
const KEYS = ["noLimits.v1.warning", "noLimits.v1.outsideNote", "noLimits.v1.callOutside", "noLimits.v1.callOutsideUnnamed", "noLimits.v1.openclaw", "noLimits.v1.windows", "noLimits.v1.engineAsks", "permissionMenu.ownTools", ...Object.values(OUTSIDE_SOURCE_KEYS)];

describe("NOLIMITS v1 copy in every pack", () => {
  it("ships the 8 packs", () => {
    expect(codes).toEqual(["de", "en", "es", "fr", "hi", "ja", "pt-br", "zh"]);
  });
  for (const code of codes) {
    it(`${code} has the warning, engine and shell limits, and every source name; N keeps {source}`, () => {
      const pack = load(code);
      for (const key of KEYS) expect(pack[key], `${code}:${key}`).toBeTruthy();
      expect(pack["noLimits.v1.outsideNote"]).toContain("{source}");
      for (const key of KEYS) expect(pack[key]).not.toMatch(/—|\bfree\b|\bForge\b/i);
    });
  }
  const permissionAndFeatureCopy = {
  "en": {
    "run": "Saved permission rules do not block actions.",
    "off": "Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on.",
    "wipe": "The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder.",
    "guest": "Other people's chats stay at Ask."
  },
  "de": {
    "run": "Gespeicherte Berechtigungsregeln blockieren keine Aktionen.",
    "off": "Gespeicherte Berechtigungsregeln blockieren keine Aktionen. Vollständig ausgeschaltete Funktionen bleiben aus, bis du sie einschaltest.",
    "wipe": "Die Prüfung hält nur bei Anzeichen einer vollständigen Löschung an, etwa bei einer Festplatte oder deinem persönlichen Ordner.",
    "guest": "Chats anderer Personen bleiben bei „Fragen“."
  },
  "es": {
    "run": "Las reglas de permisos guardadas no bloquean acciones.",
    "off": "Las reglas de permisos guardadas no bloquean acciones. Las funciones que desactivaste por completo siguen desactivadas hasta que las actives.",
    "wipe": "La comprobación solo detiene la acción si detecta indicios de un borrado total, como borrar un disco o tu carpeta personal.",
    "guest": "Los chats de otras personas siguen en Preguntar."
  },
  "fr": {
    "run": "Les règles d’autorisation enregistrées ne bloquent aucune action.",
    "off": "Les règles d’autorisation enregistrées ne bloquent aucune action. Les fonctions que tu as entièrement désactivées le restent jusqu’à leur réactivation.",
    "wipe": "La vérification ne les interrompt qu’en cas de risque d’effacement complet, par exemple d’un disque ou de ton dossier personnel.",
    "guest": "Les chats des autres restent sur Demander."
  },
  "hi": {
    "run": "सहेजे गए अनुमति नियम कार्रवाई नहीं रोकते।",
    "off": "सहेजे गए अनुमति नियम कार्रवाई नहीं रोकते। जिन सुविधाओं को आपने पूरी तरह बंद किया है, वे आपके चालू करने तक बंद रहती हैं।",
    "wipe": "जाँच तभी रोकती है जब सब कुछ मिटने के संकेत मिलें, जैसे पूरी डिस्क या आपका होम फ़ोल्डर मिटना।",
    "guest": "दूसरों की चैट पूछें पर रहती हैं।"
  },
  "ja": {
    "run": "保存済みの権限ルールは操作を止めません。",
    "off": "保存済みの権限ルールは操作を止めません。完全にオフにした機能は、あなたがオンにするまでオフのままです。",
    "wipe": "消去のチェックで一時停止するのは、ディスクやホームフォルダの全消去などの兆候を検出したときだけです。",
    "guest": "他の人のチャットは「確認する」のままです。"
  },
  "pt-br": {
    "run": "As regras de permissão salvas não bloqueiam ações.",
    "off": "As regras de permissão salvas não bloqueiam ações. Os recursos que você desativou por completo continuam desativados até você ativá-los.",
    "wipe": "A verificação só interrompe a ação se detectar sinais de apagamento total, como apagar um disco ou sua pasta pessoal.",
    "guest": "Os chats de outras pessoas continuam em Perguntar."
  },
  "zh": {
    "run": "已保存的权限规则不会阻止操作。",
    "off": "已保存的权限规则不会阻止操作。你完全关闭的功能会保持关闭，直到你重新开启。",
    "wipe": "只有检测到清空整个磁盘或个人主文件夹等大规模擦除的迹象时，擦除检查才会暂停操作。",
    "guest": "其他人的聊天保持在询问级别。"
  }
};
  for (const code of codes) {
    it(`${code}: stored permission rules cannot block; disabled features stay off without a card`, () => {
      const pack = code === "en" ? allEnglish : load(code);
      const expected = permissionAndFeatureCopy[code as keyof typeof permissionAndFeatureCopy];
      for (const key of ["noLimits.v1.warning", "noLimits.v1.outsideNote", "noLimits.v1.windows", "noLimits.v1.engineAsks", "permissionMenu.ownTools", "ux.l1.level.unlimitedDetail", "ux.l1.confirm.unlimitedBody", "ux.lcopyb.level.unlimited", "ux.lcopyb.level.unlimitedHere"] as const) {
        expect(pack[key], `${code}:${key}`).toContain(expected.run);
        expect(pack[key], `${code}:${key}`).toContain(expected.off);
      }
    });
  }
  it("both level descriptions use the same wipe-only rule, including the computer controls", () => {
    const levels = JSON.parse(readFileSync(join(DIR, "en-ux/lcopyb.json"), "utf8")) as Record<string, string>;
    expect(levels["ux.lcopyb.level.unlimited"]).toBe("Your bots run commands and tools without asking, even with outside content or commands Murage cannot read. This can change protected files and read or send keys and passwords. The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder. Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on. Murage says what is off and where to turn it on, without a card. Channel messages off stays off. Trigger links use the bot's level. Routines can run at a lower level. Other people's chats stay at Ask. A Full access setting from 1.0.18 does not count as an explicit choice.");
    expect(levels["ux.lcopyb.level.unlimitedHere"]).toBe("Your bots run commands and tools without asking, even with outside content or commands Murage cannot read. This can change protected files and read or send keys and passwords. The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder. Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on. Murage says what is off and where to turn it on, without a card. Channel messages off stays off. Trigger links use the bot's level. Routines can run at a lower level. Other people's chats stay at Ask. A Full access setting from 1.0.18 does not count as an explicit choice. This includes clicking and typing on this computer.");
    expect(levels["ux.lcopyb.level.channelHint"]).toBe("On unless you turn it off. At No limits, your own channel messages run without asking. Other people's chats stay at Ask. Trigger links use the bot's level. Routines can run at a lower level.");
    expect(levels["ux.lcopyb.level.peerSkip"]).toBe("On, but {level} skips this in your own chats and in routines at that level. Trigger links from other apps still ask at Full access. Trigger links use the bot's level. Routines can run at a lower level. Switch to Auto to be asked each time.");
  });
  it("the note under the level table promises only the wipe check at No limits", () => {
    const levels = JSON.parse(readFileSync(join(DIR, "en-ux/l1.json"), "utf8")) as Record<string, string>;
    expect(levels["ux.l1.level.underTable"]).toBe("At No limits, actions can run without asking. The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder.");
  });
  it("English carries the approved text", () => {
    const en = load("en");
    expect(en["noLimits.v1.warning"]).toBe("No limits: Your bots run commands and tools without asking, even with outside content or commands Murage cannot read. This can change protected files and read or send keys and passwords. Murage asks only if a wipe or catastrophe looks likely. It can miss some. Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on. Murage says what is off and where to turn it on, without a card. Channel messages off stays off. Trigger links from other apps and routines use the bot's level. Other people's chats stay at Ask. A setting carried over from 1.0.18 does not count. Chats with no known sender stay at Ask. An unclear delete runs unless Murage can see it would wipe the whole computer, your home folder or system folders.");
    expect(en["noLimits.v1.outsideNote"]).toBe("This chat read outside content ({source}). At No limits, Murage asks only if a wipe or catastrophe looks likely. It can miss some. Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on.");
    expect(en["noLimits.v1.openclaw"]).toBe("OpenClaw runs its own commands. Murage can check for a likely wipe or catastrophe only when OpenClaw sends it a request. Your OpenClaw settings still apply.");
    expect(en["noLimits.v1.windows"]).toBe("No limits works the same in bash, zsh, PowerShell and cmd. Murage asks only if a wipe or catastrophe looks likely. It can miss some. Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on.");
    expect(en["noLimits.v1.engineAsks"]).toBe("{engine} uses its own tools and settings. At No limits, Murage adds no permission cards except for a likely wipe or catastrophe in requests it receives. Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on.");
    expect(en["permissionMenu.ownTools"]).toBe("{engine} uses its own tools. At Ask, it only reads and answers. At other levels, your {engine} settings still apply. At No limits, Murage asks only about a likely wipe or catastrophe in requests it receives. Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on.");
  });
  it("H8 all No limits entry points describe the same wipe-only rule", () => {
    for (const key of ["ux.l1.level.unlimitedDetail", "ux.l1.confirm.unlimitedBody", "ux.lcopyb.level.unlimitedHere", "ux.lcopyb.level.unlimited"] as const) {
      const text = allEnglish[key];
      expect(text, key).toContain("The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder.");
      expect(text, key).toContain("Other people's chats stay at Ask.");
      expect(text, key).not.toMatch(/still asks before|keep their own approvals|keeps its cards/);
      for (const code of codes.filter(code => code !== "en")) {
        const translated = load(code)[key];
        const expected = permissionAndFeatureCopy[code as keyof typeof permissionAndFeatureCopy];
        for (const phrase of [expected.wipe, expected.guest, expected.run, expected.off])
          expect(translated, `${code}:${key}`).toContain(phrase);
      }
    }
  });
});

describe("N on the card: the server's English note, shown in the owner's language", () => {
  const packT = (code: string) => {
    const pack = load(code);
    const en = load("en");
    return (key: string, params?: Record<string, string>) => (pack[key] ?? en[key]!).replace(/\{(\w+)\}/g, (m, name: string) => params?.[name] ?? m);
  };
  it("every source the server can name has a translated name", () => {
    for (const source of Object.keys(OUTSIDE_SOURCE_KEYS)) {
      const held = outsideTurnNote(source as never);
      expect(localizeOutsideNote(held, packT("en"))).toBe(packT("en")("noLimits.v1.outsideNote", { source }));
      const de = localizeOutsideNote(held, packT("de"));
      expect(de).not.toBe(held);
      expect(de).toBe(packT("de")("noLimits.v1.outsideNote", { source: packT("de")(OUTSIDE_SOURCE_KEYS[source]!) }));
      expect(de).toContain("geht die Arbeit weiter");
    }
  });
  it("a call card's outside line, as the server really writes it, shows in the owner's language; the older call words stay as they came", () => {
    const card = (outside: unknown) => callCardText({ state: "waiting", createdAt: 0, rangAt: null, factFields: { runId: "r", outside } } as unknown as CallIntent, "Scout", () => "14:02")!;
    expect(localizeCallCardText(card("web page"), packT("en"))).toBe(card("web page"));
    expect(localizeCallCardText(card("web page"), packT("de"))).toBe("Scout needs you\nDieser Chat hat zuvor Inhalte von außen gelesen (Webseite).");
    expect(localizeCallCardText(card("not a label"), packT("de"))).toBe("Scout needs you\nDieser Chat hat zuvor Inhalte von außen gelesen.");
    // a line a bot could have typed elsewhere with a source Murage never names is left alone, never turned into our sentence
    expect(localizeCallCardText("Earlier, this chat read outside content (moon rock).", packT("fr"))).toBe("Earlier, this chat read outside content (moon rock).");
    expect(localizeCallCardText("Scout tried to call you at 14:02", packT("ja"))).toBe("Scout tried to call you at 14:02");
    for (const code of codes) {
      expect(load(code)["noLimits.v1.callOutside"], code).toContain("{source}");
      expect(load(code)["noLimits.v1.callOutsideUnnamed"], code).not.toContain("{source}");
    }
  });
  it("renders the owner's new-chat advice in all eight packs", () => {
    const refusal = "I couldn't verify owner authority for this payment. Nothing was paid.";
    const hinted = `${refusal} Ask again in a new chat.`;
    for (const code of codes) {
      expect(load(code)["noLimits.v1.payNewChat"], code).toBeTruthy();
      expect(localizePaymentRefusal(hinted, packT(code)), code).toBe(load(code)["noLimits.v1.payNewChat"]);
      expect(localizePaymentRefusal(refusal, packT(code)), code).toBe(refusal);
    }
  });
  it("a note that is not N is shown as it came", () => {
    expect(localizeOutsideNote("Murage could not read this action whole. Review it before allowing it.", packT("ja"))).toBe("Murage could not read this action whole. Review it before allowing it.");
    // an unknown source name keeps the sentence, with the name as the server wrote it
    expect(localizeOutsideNote("This chat read outside content (moon rock), so Murage asks before running this. Allow to run it.", packT("fr"))).toContain("(moon rock)");
  });
});

// Preserve the integrated semantic and all-entry-point checks against the
// approved 1.0.19 wording, including the reviewed translations.
// MAIN RULING 2026-11-13 wipe-only: saved permission rules cannot block; disabled features remain off.
describe("NOLIMITS v1 copy in every pack",()=>{
 it("English describes the wipe-only owner rule and native request coverage",()=>{
  // MAIN RULING: wipe-only at No limits; saved permission denies cannot add a hold.
  const en=load('en');
  expect(en['noLimits.v1.warning']).toContain('Murage asks only if a wipe or catastrophe looks likely. It can miss some.');
  for(const action of ['change protected files','read or send keys and passwords','outside content','Trigger links from other apps and routines',"Other people's chats stay at Ask.",'Channel messages off stays off','Saved permission rules do not block actions.','Features you switched off entirely stay off'])expect(en['noLimits.v1.warning']).toContain(action);
  expect(en['noLimits.v1.outsideNote']).toContain('Murage asks only if a wipe or catastrophe looks likely. It can miss some');
  expect(en['noLimits.v1.openclaw']).toContain('only when OpenClaw sends it a request');
  expect(en['noLimits.v1.windows']).toContain('No limits works the same in bash, zsh, PowerShell and cmd.');
  expect(en['noLimits.v1.windows']).not.toContain('keeps asking');
 });
 it("H8 all No limits entry points describe the same wipe-only rule",()=>{
  const ledger=JSON.parse(readFileSync(join(DIR,'copy-lint/reviewed.json'),'utf8')) as {strings:Record<string,{sha256:string;review:string}>};
  // MAIN RULING: assert the same wipe-only and unconditional guest-Ask wording at every entry point.
  for(const key of ['ux.l1.level.unlimitedDetail','ux.l1.confirm.unlimitedBody','ux.lcopyb.level.unlimitedHere','ux.lcopyb.level.unlimited'] as const){
   const text=allEnglish[key];
   for(const clause of ['The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder.','Saved permission rules do not block actions.','Features you switched off entirely stay off','without a card',"Other people's chats stay at Ask.",'1.0.18 does not count as an explicit choice.'])expect(text,key).toContain(clause);
   expect(text,key).not.toMatch(/still asks before|keep their own approvals|keeps its cards/);
   for(const code of codes.filter(code=>code!=='en')){
    const entry=ledger.strings[code+':'+key];
    expect(entry,code+':'+key).toBeDefined();expect(entry.review).not.toBe('');
    expect(exactHash(load(code)[key]!),code+':'+key).toBe(entry.sha256);
   }
  }
 });
});
