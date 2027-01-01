// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// UX-TRUST-MOMENTS-1012 test 13 (client): Settings › {bot} › Level lists
// "Things you said yes to for good" (bot keys and a group per routine, each
// with Take back), never a payment, and the 12-hour line with Clear; the
// phone lists bot-level ones read-only. Plus 3.1, 3.2 and 3.4: the chip's
// header line, the example table from LEVEL_EXAMPLES and the phone sheet.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dated = vi.hoisted(() => {
  const keys = ["b", "c"].map(letter => "routine-script-mail-v1:" + JSON.stringify(["local", "/project", "python3 intake/desk.py start", "1:2", letter.repeat(64)]));
  return { id: "desk", name: "Reports", botId: "reports", alwaysAllow: keys,
    scriptApprovedAt: { [keys[0]!]: Date.UTC(2026, 9, 3, 10), [keys[1]!]: Date.UTC(2026, 9, 3, 11) } };
});
const surface = vi.hoisted(() => ({ native: false }));
vi.mock("@/lib/native-shell", () => ({ inNativeShell: () => surface.native }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  const store = {
    state: {
      bots: [], instances: [],
      routines: [dated,
        { id: "r1", botId: "b1", name: "Morning brief", alwaysAllow: ["app-action:GMAIL_FETCH_EMAILS", "stop:pay:stripe:Brightline"] },
        { id: "r2", botId: "other", name: "Not this bot", alwaysAllow: ["Read"] },
      ],
    },
    dispatch: () => undefined,
  };
  return { ...actual, useStore: () => store, useStoreIfAny: () => store };
});

import { RememberedApprovals, listedGrants } from "@/components/RememberedApprovals";
import { RoutineGrants } from "@/components/RoutineApprovals";
import { PermissionModeMenu } from "@/components/PermissionModeMenu";
import { LevelExamples } from "./LevelExamples";
import { setLocale } from "@/lib/i18n";
import { OWNER_ROWS } from "../../../shared/level-examples";
import en from "@/locales/en.json";
import enLevel from "@/locales/en-ux/l1.json";
import enCopy from "@/locales/en-ux/lcopyb.json";
import de from "@/locales/de.json";
import es from "@/locales/es.json";
import fr from "@/locales/fr.json";
import hi from "@/locales/hi.json";
import ja from "@/locales/ja.json";
import ptBr from "@/locales/pt-br.json";
import zh from "@/locales/zh.json";

const withoutAsking = {
  en: "Some actions can run without asking", de: "Einige Aktionen können ohne Rückfrage ausgeführt werden",
  es: "Algunas acciones pueden ejecutarse sin preguntar", fr: "Certaines actions peuvent se faire sans demander",
  hi: "कुछ काम बिना पूछे हो सकते हैं", ja: "一部の操作は確認なしで実行されることがあります",
  "pt-br": "Algumas ações podem ser executadas sem perguntar", zh: "部分操作可以不经询问直接执行",
};

for (const id of ["routine", "owner-channel", "other-channel-or-webhook"]) {
  it.each(Object.entries(withoutAsking))(`No limits: ${id} can run without asking in %s`, async (code, expected) => {
    try {
      expect(await setLocale(code)).toBe(code);
      for (const props of [{ current: "unlimited" }, { only: "unlimited" }] as const) {
        const html = renderToStaticMarkup(createElement(LevelExamples, props));
        const row = html.split(`data-level-other="${id}"`)[1]?.split("</tr>")[0];
        expect(row?.match(/<td[^>]*>([^<]*)<\/td>$/)?.[1]).toBe(expected);
      }
    } finally {
      await setLocale("en");
    }
  });
}

const BOT = {
  id: "b1", name: "Nova", taskAllowanceCount: 3,
  alwaysAllow: ["Bash:git", "stop:public:github:ferrox/murage", "stop:pay:stripe:Brightline"],
};
const settings = (desktop: boolean) => renderToStaticMarkup(createElement(RememberedApprovals, { bot: BOT, desktop }));

describe("2.5: Things you said yes to for good", () => {
  beforeEach(() => { surface.native = false; });
  it("lists the bot's keys and its routines' keys with Take back, and never a payment", () => {
    const html = settings(true);
    expect(html).toContain("Things you said yes to for good");
    expect(html).toContain("Any git command");
    expect(html).toContain("Posting publicly on github:ferrox/murage");
    expect(html).toContain("For this routine: Morning brief");
    expect(html).toContain("Gmail: fetch emails");
    expect(html).not.toContain("Brightline");
    expect(html).not.toContain("Not this bot");
    expect(html.match(/>Take back</g)?.length).toBe(3);
    expect(html).toContain('aria-label="Take back: Any git command"');
  });
  it("shows the 12-hour line with Clear", () => {
    const html = settings(true);
    expect(html).toContain("Allowed for the next 12 hours in open conversations: 3");
    expect(html).toMatch(/>Clear</);
  });
  it("on the phone app lists bot-level ones read-only and keeps routine and 12-hour take back", () => {
    surface.native = true;
    const html = settings(false);
    expect(html).toContain("Take back on your computer");
    expect(html.match(/>Take back</g)?.length).toBe(1);
    expect(html).toMatch(/>Clear</);
  });
  it("drops payments from any list", () => {
    expect(listedGrants(["stop:pay:a:b", "Read"])).toEqual(["Read"]);
  });
});

describe("3.1, 3.2 and 3.4: the level menu", () => {
  const menu = (desktop: boolean) => renderToStaticMarkup(createElement(PermissionModeMenu, {
    botName: "Nova", current: "auto", botDefault: "ask", desktop, scope: {}, onPick: () => undefined,
  }));
  it("the chip's header names this conversation, routines and the default", () => {
    expect(menu(true)).toContain("Changes this conversation only. Routines keep their own level. Nova&#x27;s default for new conversations is Ask, under Nova › Level.");
  });
  it("describes Auto and Full access by what still asks", () => {
    const html = menu(true);
    expect(html).toContain("May ask before paying, posting in public or deleting files outside its folder.");
    expect(html).toContain("May still ask before paying, posting in public or deleting on GitHub or in a database. In your own chats and routines, a turn that has read nothing from outside can also delete files outside its folder and read your keys without asking; otherwise those ask unless you already allowed it.");
  });
  it("renders the table from LEVEL_EXAMPLES with the line under it", () => {
    const html = renderToStaticMarkup(createElement(LevelExamples, { current: "auto" }));
    expect(html.match(/data-level-row=/g)?.length).toBe(OWNER_ROWS.length);
    expect(html).toContain("What each level does when nothing has been approved yet");
    expect(html).toContain("At No limits, actions can run without asking. The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder.");
    // the table never words a level as "Never"
    expect(html).not.toContain("Never");
    const pay = html.slice(html.indexOf('data-level-row="pay"'));
    // a payment after something from outside was read is refused at every level, so no payment cell says only "Asks"
    expect(pay.slice(0, pay.indexOf("</tr>")).match(/>Asks\. Refused if something from outside was read</g)?.length).toBe(3);
    expect(pay.slice(0, pay.indexOf("</tr>"))).toContain(">Goes ahead. Refused if something from outside was read<");
  });
  it("on the phone greys Full access and No limits with the lock line", () => {
    const html = menu(false);
    expect(html).toMatch(/aria-disabled="true"[^>]*data-level-option="full"/);
    expect(html).toMatch(/aria-disabled="true"[^>]*data-level-option="unlimited"/);
    expect(html).not.toMatch(/aria-disabled="true"[^>]*data-level-option="auto"/);
    expect(html).toContain("Set this on your computer.");
    expect(html).toContain("Full access and No limits are set on your computer, where you can see what they change.");
  });
});

// What the server does at Full access is judged in server/level-examples.test.ts; the words here follow those cells.
describe("the Full access claims say what the level does", () => {
  const rowCells = (html: string, id: string) => { const row = html.slice(html.indexOf(`data-level-row="${id}"`)); return row.slice(0, row.indexOf("</tr>")); };
  it("words the two rows that depend on what the turn has read, and notes the other ways in", () => {
    const html = renderToStaticMarkup(createElement(LevelExamples, { current: "full", only: "full" }));
    for (const id of ["delete-outside", "read-keys"]) expect(rowCells(html, id)).toContain("Goes ahead if nothing from outside was read");
    expect(rowCells(html, "delete-remote")).toContain(">Asks<");
    expect(html).toContain("At Full access, a turn that has read nothing from outside can also delete files outside its folder and read your keys without asking.");
    expect(html).toContain("With that switch on at Full access, a turn that has read nothing from outside can also delete files outside its folder and read your keys without asking.");
    expect(renderToStaticMarkup(createElement(LevelExamples, { current: "auto", only: "auto" }))).not.toContain("a turn that has read nothing from outside");
  });
  it("words what the other ways in get on the stop line, and never says an owner's own email is held", () => {
    const stop = (level: "ask" | "full" | "unlimited") => renderToStaticMarkup(createElement(LevelExamples, { current: level, only: level }));
    expect(stop("unlimited").match(/>Some actions can run without asking</g)).toHaveLength(3);
    expect(stop("unlimited")).toContain("Goes ahead when Channel messages is on");
    expect(stop("unlimited")).not.toMatch(/Deletes ask|new recipients and public posts are refused/i);
    expect(stop("unlimited")).toContain("Send through Gmail to a new address or post in public");
    expect(stop("full")).toContain("Asks. Payments are refused");
    expect(stop("full")).toContain("Asks. A payment is refused after outside content");
    expect(stop("full")).toContain("You cannot give a routine standing permission to pay. After outside content, payments are refused.");
    expect(rowCells(stop("unlimited"), "someone-new-or-public")).toContain(">Goes ahead<");
  });
  it("says in all eight languages that something already allowed does not ask again", () => {
    const allowed: Record<string, string> = {
      en: "otherwise those ask unless you already allowed it.", de: "sonst wird dafür gefragt, außer du hast es schon erlaubt.",
      es: "en otro caso, pregunta, salvo que ya lo hayas permitido.", fr: "sinon, il demande, sauf si tu l'as déjà autorisé.",
      hi: "वरना इनके लिए पूछता है, जब तक आपने पहले ही अनुमति न दी हो।", ja: "それ以外の場合は、すでに許可したものでなければ確認します。",
      "pt-br": "caso contrário, ele pergunta, a menos que você já tenha permitido.", zh: "否则执行这些操作前会先询问，除非你已经允许过。",
    };
    const packs: Record<string, Record<string, unknown>> = { en: { ...en, ...enLevel, ...enCopy }, de, es, fr, hi, ja, "pt-br": ptBr, zh };
    for (const [id, words] of Object.entries(packs))
      for (const key of ["ux.l1.level.fullDetail", "ux.l1.confirm.fullStill", "ux.lcopyb.level.full", "ux.lcopyb.level.fullHere"])
        expect(String(words[key]), `${id} ${key}`).toContain(allowed[id]!);
  });
  it("uses the level card's own sentences in all eight languages", () => {
    const all: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["en", { ...en, ...enLevel }, { ...en, ...enCopy }],
      ...Object.entries({ de, es, fr, hi, ja, "pt-br": ptBr, zh }).map(([id, words]) => [id, words, words] as [string, Record<string, unknown>, Record<string, unknown>]),
    ];
    for (const [id, level, card] of all) {
      const [, stillAsks, cleanTurn, ...rest] = String(card["ux.lcopyb.level.full"]).split(/(?<=[.。।])\s*/);
      for (const key of ["ux.l1.level.fullDetail", "ux.l1.confirm.fullStill"]) {
        expect(String(level[key]).toLowerCase(), `${id} ${key}`).toContain(stillAsks!.toLowerCase());
        expect(String(level[key]), `${id} ${key}`).toContain(cleanTurn!);
        // Japanese says "otherwise it asks" in a sentence of its own
        if (id === "ja") expect(String(level[key]), `${id} ${key}`).toContain(rest[0]!);
      }
    }
  });
});

it.each(Object.keys(withoutAsking))("distinguishes script versions in both removal lists in %s", async code => {
  try {
    await setLocale(code);
    const approved = { en: "Approved", de: "Genehmigt", es: "Aprobado", fr: "Approuvé", hi: "मंज़ूर", ja: "承認しました", "pt-br": "Aprovado", zh: "已批准" };
    const dates = Object.values(dated.scriptApprovedAt).map(at => new Date(at).toLocaleString(code, { dateStyle: "medium", timeStyle: "medium" }));
    const editor = renderToStaticMarkup(createElement(RoutineGrants, { routine: dated }));
    const settings = renderToStaticMarkup(createElement(RememberedApprovals, { bot: { id: "reports", name: "Fern" }, desktop: true }));
    for (const html of [editor, settings]) {
      const rows = html.split("<li ").slice(1);
      expect(rows).toHaveLength(2);
      for (const [i, row] of rows.entries()) {
        expect(row.split("<button")[0]).toContain(approved[code as keyof typeof approved]);
        expect(row.split("<button")[0]).toContain(dates[i]);
        expect(row.match(/aria-label="([^"]+)"/)?.[1]).toContain(dates[i]);
        expect(row).not.toContain(dated.alwaysAllow[i]!.slice(-40, -2));
      }
    }
  } finally { await setLocale("en"); }
});
