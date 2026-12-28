import { fileURLToPath } from "node:url";
import { normalizePath, type Plugin } from "vite";

// Keep the translator and server catalogue whole. Only partition the renderer's English fallback.
// Search needs the choice title. The transcript and timeline can name a pending switch at startup.
function browserWords(key: string) {
  if (key === "browser.BrowserChoice.1" || key === "browser.chat.act.switch") return false;
  return /^browser\.(BrowserChoice|BrowserSetupList|BrowserSetupCard|BrowserPreflight|chat|connectSteps|disclosure|more)\./.test(key)
    || /^browserExt\.(setup|mode|sites|full|activity|decision|lower|panel|preview|actionCheck|state|never|badge)\./.test(key);
}

// Float, pill, search, popout, usage and transcript readers can run without opening Settings.
const shared = new Set([
  "notificationSettings.attentionLabel", "notificationSettings.title", "settings.timeZone.loading", "searchSettings.save",
  "memorySettings.forgetHeld.title", "memorySettings.mode.off", "memorySettings.nextPage", "memorySettings.previousPage",
  "memorySettings.savedOne", "memorySettings.savedOther", "memorySettings.stillWorking", "memorySettings.openMemory",
]);

function pack(key: string) {
  if (shared.has(key)) return "";
  if (browserWords(key)) return "?browser-words";
  if (/^(memorySettings|memoryPeople|memoryHealth|memoryStorage|memoryEvolution|procedureAdmissions|settings\.reindex)\./.test(key)) return "?memory-words";
  if (/^(notificationSettings|searchSettings|settings\.(l4|timeZone))\./.test(key)) return "?settings-words";
  return "";
}

export function lazyEnglish(): Plugin {
  const catalogue = normalizePath(fileURLToPath(new URL("../src/locales/en.json", import.meta.url)));
  return {
    name: "murage-lazy-english",
    apply: "build",
    enforce: "pre",
    transform(source, id) {
      if (id !== catalogue && !id.startsWith(catalogue + "?")) return;
      const query = id.slice(catalogue.length);
      if (query && !["?browser-words", "?memory-words", "?settings-words"].includes(query)) return;
      return JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(source)).filter(([key]) => pack(key) === query)));
    },
  };
}
