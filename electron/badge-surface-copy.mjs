// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Checked mirror of src/locales: main does not load the renderer catalogues.
const WORDS = {
  en: ["New task for Chief", "Open Needs you", "Pause automations", "Needs you: {count}", "Resume automations", "Automations paused", "1 needs you", "{count} need you"],
  de: ["Neue Aufgabe für Chief", "„Braucht dich“ öffnen", "Automatisierungen pausieren", "Braucht dich: {count}", "Automatisierungen fortsetzen", "Automatisierungen pausiert", "1 braucht dich", "{count} brauchen dich"],
  es: ["Nueva tarea para Chief", "Abrir «Te necesita»", "Pausar automatizaciones", "Te necesita: {count}", "Reanudar automatizaciones", "Automatizaciones en pausa", "1 te necesita", "{count} te necesitan"],
  fr: ["Nouvelle tâche pour Chief", "Ouvrir « Besoin de toi »", "Mettre les automatisations en pause", "Besoin de toi : {count}", "Reprendre les automatisations", "Automatisations en pause", "1 a besoin de toi", "{count} ont besoin de toi"],
  hi: ["Chief के लिए नया काम", "“आपकी ज़रूरत है” खोलें", "ऑटोमेशन रोकें", "आपकी ज़रूरत है: {count}", "ऑटोमेशन फिर शुरू करें", "ऑटोमेशन रुके हुए हैं", "1 को आपकी ज़रूरत है", "{count} को आपकी ज़रूरत है"],
  ja: ["Chiefに新しいタスクを依頼", "「対応待ち」を開く", "自動処理を一時停止", "対応待ち: {count}", "自動処理を再開", "自動処理は一時停止中", "対応待ち 1件", "対応待ち {count}件"],
  "pt-br": ["Nova tarefa para Chief", "Abrir “Precisa de você”", "Pausar automações", "Precisa de você: {count}", "Retomar automações", "Automações pausadas", "1 precisa de você", "{count} precisam de você"],
  zh: ["给Chief分配新任务", "打开“需要你处理”", "暂停自动化", "需要你处理：{count}", "恢复自动化", "自动化已暂停", "1 项需要你处理", "{count} 项需要你处理"],
};
export const BADGE_SURFACE_KEYS = Object.freeze([
  "badgeSurfaces.newChief", "badgeSurfaces.openNeedsYou", "badgeSurfaces.pauseAutomations", "badgeSurfaces.needsYouCount",
  "badgeSurfaces.resumeAutomations", "badgeSurfaces.paused", "badgeSurfaces.needsYouOne", "badgeSurfaces.needsYouMany",
]);
export function badgeSurfaceText(language, key, values = {}) {
  const index = BADGE_SURFACE_KEYS.indexOf(key);
  const pack = Object.hasOwn(WORDS, language) ? WORDS[language] : WORDS.en;
  return (pack[index] ?? "").replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(values, name) ? String(values[name]) : match);
}
