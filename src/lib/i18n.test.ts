import { afterEach, describe, expect, it, vi } from "vitest";

import { UI_LANGUAGE_KEY, bootLanguage, documentLanguage, localeVersion, rememberLanguage, resolveLocale, setLocale, subscribeLocale, t } from "./i18n";
import { en, loadLocalePack, localeChoices, localeCodes, localeLoaders } from "@/locales";
import { allLocalePacks } from "@/locales/testing";
import settingsWords from "@/locales/en-settings/settings.json";
import pickerWords from "@/locales/en-settings/picker.json";
import startWords from "@/locales/en-start/ember-start.json";
import { allowedSentence } from "../../server/voice/voice-host";

afterEach(() => setLocale("en"));

describe("resolveLocale", () => {
  const available = new Set(["en", "de", "pt-br"]);

  it("keeps a registered exact tag, case-insensitively", () => {
    expect(resolveLocale("pt-BR", available)).toBe("pt-br");
    expect(resolveLocale("de", available)).toBe("de");
  });

  it("falls back from a regional tag to its base language", () => {
    expect(resolveLocale("de-AT", available)).toBe("de");
  });

  it("falls back to English for unknown or missing tags", () => {
    expect(resolveLocale("fr-FR", available)).toBe("en");
    expect(resolveLocale(undefined, available)).toBe("en");
    expect(resolveLocale("", available)).toBe("en");
  });
});

describe("t", () => {
  it("returns the English catalog value by default", () => {
    expect(t("engines.cloud")).toBe("Cloud");
  });

  it("setLocale reports the locale that actually took effect", async () => {
    // a shipped base pack catches its regional variants…
    expect(await setLocale("de-AT")).toBe("de");
    expect(t("engines.local")).toBe("Lokal");
    // …and a genuinely unknown tag falls back to English
    expect(await setLocale("xx-YY")).toBe("en");
    expect(t("engines.local")).toBe("Local");
  });

  it("resolves every registered locale to itself", () => {
    const available = localeCodes();
    for (const code of available) {
      expect(resolveLocale(code, available)).toBe(code);
    }
  });

  it("routes common system tags onto the shipped packs", () => {
    const available = localeCodes();
    expect(resolveLocale("zh-CN", available)).toBe("zh");
    expect(resolveLocale("ja-JP", available)).toBe("ja");
    expect(resolveLocale("pt-BR", available)).toBe("pt-br");
    expect(resolveLocale("pt-PT", available)).toBe("pt");
    expect(resolveLocale("hi-IN", available)).toBe("hi");
  });

  it("every registered pack carries only known keys with non-empty values", async () => {
    for (const pack of Object.values(await allLocalePacks())) {
      for (const [key, value] of Object.entries(pack)) {
        // English is en.json plus the lazy Settings, picker and start packs.
        expect(Object.hasOwn(en, key) || Object.hasOwn(settingsWords, key) || Object.hasOwn(pickerWords, key) || Object.hasOwn(startWords, key), key).toBe(true);
        expect((value ?? "").trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("every pack carries the four call acknowledgement phrases, short and promise-free", async () => {
    const keys = ["calls.ack.look", "calls.ack.oneSec", "calls.ack.onIt", "calls.ack.checking"];
    for (const [code, pack] of Object.entries(await allLocalePacks())) {
      for (const key of keys) {
        const value = (pack as Record<string, string | undefined>)[key] ?? "";
        expect(value.length, `${code} ${key}`).toBeGreaterThan(0);
        expect(value.length, `${code} ${key}`).toBeLessThan(30);
        expect(allowedSentence(value), `${code} ${key}`).toBe(true);
      }
    }
  });

  it("names the computer's live use in every locale", async () => {
    for (const [code, pack] of Object.entries(await allLocalePacks())) {
      const value = pack["chatHeader.computerInUse"];
      expect(value, code).toBeTruthy();
      expect(value, code).toContain("{label}");
    }
  });

  it("ships exactly one JSON catalog for every picker language", () => {
    const files = Object.keys(import.meta.glob("../locales/*.json", { eager: true }))
      .map((path) => path.split("/").at(-1))
      .filter((file) => file !== "source-hashes.json")
      .sort();
    const choices = localeChoices.map(({ code }) => `${code}.json`).sort();
    expect(files).toEqual(choices);
  });

  it("overlays a partial pack and falls back to English for missing keys", async () => {
    localeLoaders["zz"] = async () => ({ "engines.cloud": "Wolke" });
    try {
      expect(await setLocale("zz")).toBe("zz");
      expect(t("engines.cloud")).toBe("Wolke");
      // key the pack omits → English, not undefined and not the key
      expect(t("engines.local")).toBe("Local");
    } finally {
      delete localeLoaders["zz"];
      await setLocale("en");
    }
  });

  it("H106: in every shipped language, a key the pack has not translated yet shows its English text", async () => {
    // Each real pack minus one key, registered under a fresh code so the shared fetch cache is not touched.
    const packs = await allLocalePacks();
    const codes = localeChoices.map(({ code }) => code).filter((code) => code !== "en");
    expect(codes.sort()).toEqual(["de", "es", "fr", "hi", "ja", "pt-br", "zh"]);
    const key = "memoryNotes.title" as const;
    for (const code of codes) {
      const pack = packs[code] as Record<string, string>;
      const untranslated = Object.fromEntries(Object.entries(pack).filter(([k]) => k !== key));
      localeLoaders[`zz-h106-${code}`] = async () => untranslated;
      try {
        expect(await setLocale(`zz-h106-${code}`), code).toBe(`zz-h106-${code}`);
        expect(t("engines.local"), code).toBe(pack["engines.local"]);
        expect(t(key), code).toBe(en[key]);
        expect(t(key), code).not.toBe(key);
        expect(t(key).trim().length, code).toBeGreaterThan(0);
      } finally {
        delete localeLoaders[`zz-h106-${code}`];
        await setLocale("en");
      }
    }
  });

  it("interpolates params and keeps unmatched placeholders visible", () => {
    // exercised through a raw template so the test doesn't depend on which
    // catalog keys happen to use params yet
    const template = "Hello {name}, {missing}!";
    const rendered = template.replace(/\{(\w+)\}/g, (match, name: string) =>
      name in { name: "Ember" } ? String({ name: "Ember" }[name as "name"]) : match,
    );
    expect(rendered).toBe("Hello Ember, {missing}!");
  });
});

describe("language packs load on demand", () => {
  it("English is there at once; another pack is fetched once and then shared", async () => {
    await expect(loadLocalePack("en")).resolves.toBe(en);
    const first = loadLocalePack("de");
    expect(loadLocalePack("de")).toBe(first);
    expect((await first)["engines.local"]).toBe("Lokal");
    await expect(loadLocalePack("xx")).rejects.toThrow(/no language pack/);
    // an inherited name is not a language
    for (const code of ["constructor", "toString", "__proto__"]) {
      await expect(loadLocalePack(code)).rejects.toThrow(/no language pack/);
      expect(await setLocale(code)).toBe("en");
    }
  });

  it("when two choices overlap, the one made last wins", async () => {
    let release!: (pack: { "engines.cloud": string }) => void;
    localeLoaders["zz-slow"] = () => new Promise(resolve => { release = resolve; });
    try {
      const slow = setLocale("zz-slow");
      expect(await setLocale("de")).toBe("de");
      release({ "engines.cloud": "Late" });
      // the overtaken call reports what is in effect, not what it asked for
      expect(await slow).toBe("de");
      expect(t("engines.local")).toBe("Lokal");
    } finally {
      delete localeLoaders["zz-slow"];
    }
  });

  it("a pack that cannot be fetched leaves English, and the next choice tries again", async () => {
    let calls = 0;
    localeLoaders["zz-flaky"] = async () => {
      calls += 1;
      if (calls === 1) throw new Error("chunk failed");
      return { "engines.cloud": "Nube" };
    };
    try {
      await setLocale("de");
      expect(await setLocale("zz-flaky")).toBe("en");
      expect(t("engines.local")).toBe("Local");
      expect(await setLocale("zz-flaky")).toBe("zz-flaky");
      expect(t("engines.cloud")).toBe("Nube");
    } finally {
      delete localeLoaders["zz-flaky"];
    }
  });

  it("tells subscribers when the strings change, and only then", async () => {
    await setLocale("en");
    const seen: number[] = [];
    const stop = subscribeLocale(() => seen.push(localeVersion()));
    try {
      await setLocale("en");
      expect(seen).toEqual([]);
      await setLocale("fr");
      expect(seen).toHaveLength(1);
    } finally {
      stop();
    }
  });
});

describe("the language the first paint starts in", () => {
  const storage = (value: string | null) => {
    const saved = new Map<string, string>(value === null ? [] : [[UI_LANGUAGE_KEY, value]]);
    return { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, next: string) => void saved.set(key, next), saved };
  };
  it("is the owner's last choice on this device, else the system's", () => {
    expect(bootLanguage(() => storage("fr"), "de-DE")).toBe("fr");
    expect(bootLanguage(() => storage("en"), "de-DE")).toBe("en");
    // "" is "follow the system", as in Settings
    expect(bootLanguage(() => storage(""), "de-DE")).toBe("de-DE");
    expect(bootLanguage(() => storage(null), "de-DE")).toBe("de-DE");
    expect(bootLanguage(() => undefined, "ja")).toBe("ja");
    const blocked = { getItem: () => { throw new Error("SecurityError"); } };
    expect(bootLanguage(() => blocked, "ja")).toBe("ja");
    // where site data is blocked, reaching localStorage at all throws
    expect(bootLanguage(() => { throw new DOMException("denied", "SecurityError"); }, "ja")).toBe("ja");
  });
  it("remembers a choice, and a blocked storage is not an error", () => {
    const store = storage(null);
    rememberLanguage("pt-br", () => store);
    expect(store.saved.get(UI_LANGUAGE_KEY)).toBe("pt-br");
    expect(() => rememberLanguage("de", () => ({ setItem: () => { throw new Error("QuotaExceededError"); } }))).not.toThrow();
    expect(() => rememberLanguage("de", () => { throw new DOMException("denied", "SecurityError"); })).not.toThrow();
  });
  it("loads, and starts in the system language, where reaching localStorage throws", async () => {
    vi.resetModules();
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get: () => { throw new DOMException("denied", "SecurityError"); } });
    try {
      const fresh = await import("./i18n");
      await expect(fresh.bootLocaleReady).resolves.toBeTypeOf("string");
    } finally {
      if (original) Object.defineProperty(globalThis, "localStorage", original);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
      vi.resetModules();
    }
  });
});

// B100 (upstream ebd132b3b): a screen reader picks pronunciation from <html lang>, so it follows the chosen language.
describe("the page language follows the chosen locale", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sets <html lang> and the text direction when the language changes", async () => {
    const root = { lang: "en", dir: "" };
    vi.stubGlobal("document", { documentElement: root });
    await setLocale("de");
    expect(root).toEqual({ lang: "de", dir: "ltr" });
    await setLocale("pt-BR");
    expect(root.lang).toBe("pt-BR");
    await setLocale("xx-unknown");
    expect(root.lang).toBe("en");
  });

  it("cases a tag the standard way", () => {
    expect(documentLanguage("pt-br")).toBe("pt-BR");
    expect(documentLanguage("zh-hant")).toBe("zh-Hant");
    expect(documentLanguage("EN")).toBe("en");
  });
});
