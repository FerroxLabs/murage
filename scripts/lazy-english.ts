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
  "memoryPage.didNotWork", "memoryPage.saving", "memoryPage.history.allBots", "memoryPage.loading", "memoryPage.refresh",
  "memoryPage.event.removed", "memoryPage.connection.reasonFallback", "memoryPage.limit.change",
  "memoryReview.saved", "memoryReview.forgotten", "memoryReview.stateCurrent", "memoryReview.archive", "memoryReview.archived",
  "memoryReview.error.conflict", "memoryReview.error.reused", "mcp.card.stale", "mcp.row.turnOn",
  "settings.l1.open", "settings.l1.card.connections.apps", "settings.l1.advancedPath", "settings.l1.card.models.local-servers",
  "settings.bot.header.title", "settings.bot.model.title", "settings.bot.computer.title", "settings.bot.browser.title",
  "settings.bot.notifications.title", "notifyMe.badgeCount.needsYou",
  "projects.work.needsApp", "projects.board.byBot", "projects.boardCard.retry", "projects.activity.changed",
  "projects.page.savesHere", "projects.page.sources", "projects.page.movedTo", "projects.page.main", "projects.page.newThread",
  "projects.page.rename", "projects.page.threadName", "projects.page.instructions", "projects.page.settings",
  "projects.settings.saveFailed", "projects.settings.remove", "projects.settings.makeLead",
  "projects.sheet.action.done", "projects.sheet.none", "projects.sheet.history",
]);

function pack(key: string) {
  if (shared.has(key)) return "";
  // Only the server and the desktop recovery window read these, outside Vite.
  if (/^(channelReply|updateRecovery)\./.test(key)) return null;
  if (browserWords(key)) return "?browser-words";
  if (/^(memorySettings|memoryPeople|memoryHealth|memoryStorage|memoryEvolution|procedureAdmissions|settings\.reindex)\./.test(key)) return "?memory-words";
  if (/^(notificationSettings|searchSettings|notifyMe|notifyChooser|claudeAccounts|settings\.(l1|l4|stub|timeZone|bot(?!\.identity\.)))\./.test(key)) return "?settings-words";
  if (/^(memoryReview|memoryPage(?!\.mode\.)|memoryNotes|memoryNeeds|memoryCorrection|memoryLearning|learnAboutMe)\./.test(key)) return "?review-words";
  if (/^(mcp|connectedApps\.flux)\./.test(key)) return "?apps-words";
  if (/^projects\.(?!client\.|common\.|dialog\.|state\.|tabs\.|inbox\.|autonomy\.|new\.|newErr\.|startErr\.|close\.|end\.|settings\.tabs\.)/.test(key)) return "?project-words";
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
      if (query && !["?browser-words", "?memory-words", "?settings-words", "?review-words", "?apps-words", "?project-words"].includes(query)) return;
      return JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(source)).filter(([key]) => pack(key) === query)));
    },
  };
}
