// SPDX-License-Identifier: AGPL-3.0-or-later
// First-paint splash. The real window loads the app from the local server, so
// it cannot exist before the server's port is known. Until then this tiny,
// inert window (no preload, no node, no app origin) says Murage is starting.
// It carries no app UI, so nothing in it can Send: the readiness gate stays
// exactly where it was (the real window is created only after /api/health).

import { windowStyles } from "./look.mjs";
import { startupDisplayCode } from "./installation-recovery-controller.mjs";
import { UPGRADE_TEXT } from "./upgrade-screen.mjs";
import fs from "node:fs";
import path from "node:path";
import { formatElapsed } from "../shared/upgrade-wait.mjs";
import { GALAXY_CORE, GALAXY_PATHS, GALAXY_STROKE, lockupSvg } from "../shared/murage-lockup.mjs";
import { memoryUpgradeLocale } from "./memory-upgrade-status.mjs";

// Said only when it is true: the first start of a new version is the slow one
// (macOS checks the new app, nothing is cached yet). A vague "still starting"
// on a timer reads as "something is wrong"; a specific reason does not.
export const FIRST_AFTER_UPDATE_NOTE = "First start after an update takes a little longer";
const LAUNCHED_VERSION_FILE = "last-started-version";

// Timing (FIRSTRUN-1019 section 0). All times are milliseconds since launch.
/** The splash is not drawn before this: a window that is ready inside it just opens. */
export const SPLASH_GRACE_MS = 600;
/** Once drawn, the splash stays at least this long before the main window replaces it. */
export const SPLASH_MIN_DWELL_MS = 1200;
/** Show the line here. Keep the former daily fade deadline for handoff. */
export const SPLASH_FADE_AT_MS = 1600;
export const SPLASH_FADE_MS = 800;
export const SPLASH_SLOW_MS = 15_000;
export const SPLASH_SIZE = Object.freeze({ width: 480, height: 270 });
/** The wait window during an upgrade; on a screen with less room it takes the room there is (`upgradeSize`). */
export const UPGRADE_SIZE = Object.freeze({ width: 480, height: 470 });
export function upgradeSize(area, size = UPGRADE_SIZE) {
  const fit = (want, room) => (Number.isFinite(room) && room > 0 ? Math.min(want, Math.floor(room)) : want);
  return { width: fit(size.width, area?.width), height: fit(size.height, area?.height) };
}
/** The splash screens: a daily start (legacy mode name), the first start after an update, and a brand-new install. */
export const SPLASH_MODES = Object.freeze(["tip", "update", "first"]);

/** True when a different app version last finished starting on this machine.
 * A brand-new install (no record yet) is not an update, so it is false. Any read failure counts as "not first": the note is never shown by mistake. */
export function firstStartOfVersion({ userData, appVersion, fsImpl = fs } = {}) {
  try {
    if (typeof userData === "function") userData = userData();
    if (typeof appVersion === "function") appVersion = appVersion();
    if (typeof userData !== "string" || !path.isAbsolute(userData) || !appVersion) return false;
    const file = path.join(userData, LAUNCHED_VERSION_FILE);
    if (!fsImpl.existsSync(file)) return false;
    return fsImpl.readFileSync(file, "utf8").trim() !== String(appVersion);
  } catch { return false; }
}
/** Record that this version started (called once the real window is up). */
export function noteVersionStarted({ userData, appVersion, fsImpl = fs } = {}) {
  try {
    if (typeof userData === "function") userData = userData();
    if (typeof appVersion === "function") appVersion = appVersion();
    if (typeof userData !== "string" || !path.isAbsolute(userData) || !appVersion) return;
    fsImpl.writeFileSync(path.join(userData, LAUNCHED_VERSION_FILE), `${appVersion}\n`, { mode: 0o600 });
  } catch { /* cosmetic */ }
}

/** Which splash this start shows: "update" on the first start of a new version, "first" on a true first start (no record of any
 * version and no saved picture), otherwise "tip". Any read failure counts as a daily start. */
export function splashMode({ userData, appVersion, picture = null, fsImpl = fs } = {}) {
  if (firstStartOfVersion({ userData, appVersion, fsImpl })) return "update";
  try {
    const dir = typeof userData === "function" ? userData() : userData;
    if (typeof dir === "string" && path.isAbsolute(dir) && !picture && !fsImpl.existsSync(path.join(dir, LAUNCHED_VERSION_FILE))) return "first";
  } catch { /* a daily start */ }
  return "tip";
}

// The order rejects stale stages. Only completed milestones earn a part.
export const STARTUP_STAGES = Object.freeze({
  "module.loaded": { done: 0, line: "Opening your conversations" },
  "database.open": { done: 1, line: "Loading your memory" },
  "store.ready": { done: 2, line: "Checking your skills" },
  "skillSweep.done": { done: 3, line: "Almost ready" },
  listen: { done: 3, line: "Almost ready" },
  ready: { done: 4, line: "Almost ready" },
});
const stageNames = Object.keys(STARTUP_STAGES);
const FIRST_LINE = "Starting Murage";
const LINE_ORDER = ["Opening your conversations", "Loading your memory", "Checking your skills", "Almost ready"];
export const STARTUP_TEXT = Object.freeze({
  en: { copying: "Making a copy first", first: FIRST_LINE, note: FIRST_AFTER_UPDATE_NOTE, lines: LINE_ORDER, updating: "Finishing the update", whatsNew: "What's new",
    failed: "Murage couldn't finish starting",
    retry: "Try again", more: "More options", kept: "Your data is kept as it is.", code: "Code",
    STARTUP_SLOW: "Murage took longer than usual to start, so it stopped. Try again.",
    PORT_CONFLICT: "Another program is using Murage's ports. Quit it, then try again.",
    DISK_FULL: "Your disk is full. Free some space, then try again.",
    STARTUP_FAILED: "Try again. If it stops the same way, More options has the details." },
  de: { copying: "Zuerst wird eine Kopie angelegt", first: "Murage wird gestartet", note: "Der erste Start nach einem Update dauert etwas länger", lines: ["Deine Unterhaltungen werden geöffnet", "Dein Gedächtnis wird geladen", "Deine Skills werden angesehen", "Gleich fertig"], updating: "Das Update wird abgeschlossen", whatsNew: "Was ist neu",
    failed: "Murage konnte nicht fertig starten",
    retry: "Erneut versuchen", more: "Weitere Optionen", kept: "Deine Daten bleiben, wie sie sind.", code: "Code",
    STARTUP_SLOW: "Murage hat länger als üblich zum Starten gebraucht und deshalb gestoppt. Versuche es erneut.",
    PORT_CONFLICT: "Ein anderes Programm benutzt die Ports von Murage. Beende es und versuche es erneut.",
    DISK_FULL: "Dein Speicher ist voll. Gib etwas Platz frei und versuche es erneut.",
    STARTUP_FAILED: "Versuche es erneut. Stoppt es wieder so, stehen die Details unter Weitere Optionen." },
  es: { copying: "Haciendo primero una copia", first: "Iniciando Murage", note: "El primer inicio tras una actualización tarda un poco más", lines: ["Abriendo tus conversaciones", "Cargando tu memoria", "Revisando tus habilidades", "Casi listo"], updating: "Terminando la actualización", whatsNew: "Novedades",
    failed: "Murage no pudo terminar de iniciarse",
    retry: "Reintentar", more: "Más opciones", kept: "Tus datos se conservan como están.", code: "Código",
    STARTUP_SLOW: "Murage tardó más de lo habitual en iniciarse y se detuvo. Inténtalo de nuevo.",
    PORT_CONFLICT: "Otro programa está usando los puertos de Murage. Ciérralo y vuelve a intentarlo.",
    DISK_FULL: "El disco está lleno. Libera espacio y vuelve a intentarlo.",
    STARTUP_FAILED: "Inténtalo de nuevo. Si se detiene igual, los detalles están en Más opciones." },
  fr: { copying: "Création d'une copie d'abord", first: "Démarrage de Murage", note: "Le premier démarrage après une mise à jour prend un peu plus de temps", lines: ["Ouverture de tes conversations", "Chargement de ta mémoire", "Examen de tes compétences", "Presque prêt"], updating: "Fin de la mise à jour", whatsNew: "Nouveautés",
    failed: "Murage n'a pas pu finir de démarrer",
    retry: "Réessayer", more: "Plus d'options", kept: "Tes données restent telles quelles.", code: "Code",
    STARTUP_SLOW: "Murage a mis plus de temps que d'habitude à démarrer et s'est arrêté. Réessaie.",
    PORT_CONFLICT: "Un autre programme utilise les ports de Murage. Ferme-le et réessaie.",
    DISK_FULL: "Ton disque est plein. Libère de l’espace et réessaie.",
    STARTUP_FAILED: "Réessaie. Si cela s'arrête de la même façon, les détails sont dans Plus d'options." },
  hi: { copying: "पहले एक कॉपी बनाई जा रही है", first: "Murage शुरू हो रहा है", note: "अपडेट के बाद पहली बार शुरू होने में थोड़ा ज़्यादा समय लगता है", lines: ["आपकी बातचीत खुल रही है", "आपकी मेमोरी लोड हो रही है", "आपके स्किल देखे जा रहे हैं", "लगभग तैयार"], updating: "अपडेट पूरा हो रहा है", whatsNew: "नया क्या है",
    failed: "Murage शुरू नहीं हो सका",
    retry: "फिर कोशिश करें", more: "और विकल्प", kept: "आपका डेटा जैसा है वैसा ही रहता है।", code: "कोड",
    STARTUP_SLOW: "Murage शुरू होने में ज़्यादा समय लगा, इसलिए यह रुक गया। फिर कोशिश करें।",
    PORT_CONFLICT: "कोई और प्रोग्राम Murage के पोर्ट इस्तेमाल कर रहा है। उसे बंद करके फिर कोशिश करें।",
    DISK_FULL: "डिस्क भर गई है। कुछ जगह खाली करके फिर कोशिश करें।",
    STARTUP_FAILED: "फिर कोशिश करें। दोबारा ऐसे ही रुके तो और विकल्प में जानकारी देखें।" },
  ja: { copying: "最初にコピーを作成しています", first: "Murage を起動しています", note: "アップデート後の最初の起動は少し時間がかかります", lines: ["会話を開いています", "メモリを読み込んでいます", "スキルを確認しています", "まもなく完了"], updating: "アップデートを仕上げています", whatsNew: "新機能",
    failed: "Murage を起動できませんでした",
    retry: "再試行", more: "その他のオプション", kept: "データはそのまま保たれます。", code: "コード",
    STARTUP_SLOW: "Murage の起動に時間がかかったため停止しました。もう一度お試しください。",
    PORT_CONFLICT: "別のプログラムが Murage のポートを使用しています。終了してから再試行してください。",
    DISK_FULL: "ディスクがいっぱいです。空き容量を増やしてから再試行してください。",
    STARTUP_FAILED: "もう一度お試しください。同じように停止する場合は、その他のオプションで詳細をご覧ください。" },
  pt: { copying: "Primeiro, fazendo uma cópia", first: "Iniciando o Murage", note: "A primeira inicialização após uma atualização demora um pouco mais", lines: ["Abrindo suas conversas", "Carregando sua memória", "Conferindo suas habilidades", "Quase pronto"], updating: "Concluindo a atualização", whatsNew: "Novidades",
    failed: "O Murage não conseguiu terminar de iniciar",
    retry: "Tentar de novo", more: "Mais opções", kept: "Seus dados continuam como estão.", code: "Código",
    STARTUP_SLOW: "O Murage demorou mais que o normal para iniciar e parou. Tente de novo.",
    PORT_CONFLICT: "Outro programa está usando as portas do Murage. Feche-o e tente de novo.",
    DISK_FULL: "Seu disco está cheio. Libere espaço e tente de novo.",
    STARTUP_FAILED: "Tente de novo. Se parar do mesmo jeito, os detalhes estão em Mais opções." },
  zh: { copying: "先创建一份副本", first: "正在启动 Murage", note: "更新后的首次启动会稍慢一些", lines: ["正在打开你的对话", "正在加载你的记忆", "正在检查你的技能", "即将就绪"], updating: "正在完成更新", whatsNew: "新功能",
    failed: "Murage 未能完成启动",
    retry: "重试", more: "更多选项", kept: "你的数据保持原样。", code: "代码",
    STARTUP_SLOW: "Murage 启动时间比平时长，已停止。请重试。",
    PORT_CONFLICT: "其他程序正在使用 Murage 的端口。请关闭该程序后重试。",
    DISK_FULL: "磁盘已满。请腾出一些空间后重试。",
    STARTUP_FAILED: "请重试。如果仍以同样方式停止，详情见“更多选项”。" },
});
/** 1.0.22 q1022-startmem: the shell's boot watch (main.mjs, boot-progress-watch.mjs onStatus) hands every read of the start-up note here.
 * The rescue copy's step goes to the start-up window (`bootStep`), made by `create` when this start has none (unpackaged, or opened at
 * login), as an upgrade does; every other step changes nothing. Returns the window to keep. */
export function showBootStep(splash, step, create) {
  if (typeof step !== "string" || !step.startsWith("database.memory-rescue-copy")) return splash;
  const shown = splash ?? create();
  shown?.bootStep?.(step);
  return shown;
}
/** The words for a stage line, in a language. */
export function startupLine(language, line) {
  const table = STARTUP_TEXT[memoryUpgradeLocale(language)] ?? STARTUP_TEXT.en;
  const at = LINE_ORDER.indexOf(line);
  return at < 0 ? table.first : table.lines[at];
}
/** The value for the page's `lang`: the system language tag when it is well formed, else the matched table's code. */
export function pageLanguage(language) {
  const tag = typeof language === "string" ? language.replace("_", "-") : "";
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(tag) ? tag : memoryUpgradeLocale(language);
}

/** The same mark for the upgrade window, large and cut off at the top right (1.0.27). Decoration: the words say what is happening. */
const BIG_MARK = `<svg class="big" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="${GALAXY_STROKE}" stroke-linecap="round" stroke-linejoin="round">` +
  GALAXY_PATHS.map((d) => `<path ${d.includes("h.01") ? 'class="dot"' : 'pathLength="1"'} d="${d}"/>`).join("") + `<circle cx="${GALAXY_CORE.cx}" cy="${GALAXY_CORE.cy}" r="${GALAXY_CORE.r}" fill="currentColor" stroke="none"/></svg>`;

const ALERT = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>`;

// The page's own script. It receives every change as one object through `window.__set` (the shell calls it with executeJavaScript), so
// the window is never reloaded between stages: nothing flashes. The elapsed-time helper is embedded from shared/upgrade-wait.mjs (it is
// self-contained for exactly this). Everything on the page is text set with textContent.
export const SPLASH_SCRIPT = `(() => {
const $ = (id) => document.getElementById(id);
const reduce = Boolean(document.body.dataset.reduce || window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
const formatElapsed = ${formatElapsed.toString()};
const ARIA_EVERY_MS = 10000;
let locale = "en", elapsed = null, ticker = 0, mode = "", heading = "", ariaAt = 0, ariaText = "", ariaTimer = 0, high = 0, sent = 0;
const text = (id, value) => { const el = $(id); if (el && el.textContent !== value) el.textContent = value; };
const formatPercent = (n) => { try { return new Intl.NumberFormat(locale, { style: "percent" }).format(n / 100); } catch (e) { return n + "%"; } };
const paintElapsed = () => { if (elapsed) text("e", formatElapsed(elapsed.base + (performance.now() - elapsed.at), locale)); };
const setElapsed = (ms) => {
  if (typeof ms !== "number") { elapsed = null; text("e", ""); if (ticker) { clearInterval(ticker); ticker = 0; } return; }
  elapsed = { base: ms, at: performance.now() };
  paintElapsed();
  if (!reduce && !ticker) ticker = setInterval(paintElapsed, 1000);
};
// one bar for the whole wait, and it never goes back: start-up milestones carry no percent (the bar only shows activity) until the upgrade
// reports real progress, and every figure after that can only move the single high-water mark forward. The number beside the bar is that same
// figure; with no figure now, or one below the mark, there is no number and the bar only shows movement.
const setBar = (pct) => {
  const bar = $("bar"), box = $("pb");
  const known = typeof pct === "number" && Number.isFinite(pct) && pct >= high;
  if (known) high = Math.min(100, pct);
  if (bar) bar.style.width = high + "%";
  text("pc", known && mode ? formatPercent(Math.round(high)) : "");
  if (!box) return known;
  if (known) box.setAttribute("aria-valuenow", String(Math.round(high))); else if (box.removeAttribute) box.removeAttribute("aria-valuenow");
  if (box.classList) { box.classList.toggle("act", !known); box.classList.toggle("on", known && Boolean(mode) && high < 100); }
  return known;
};
const send = (action) => { sent += 1; document.title = "murage-splash:" + action + ":" + sent; };
const onClick = (id, action) => { const el = $(id); if (el && el.addEventListener) el.addEventListener("click", () => send(action)); };
onClick("min", "minimize"); onClick("quit", "quit"); onClick("wn", "whatsnew");
onClick("failedQuit", "quit"); onClick("retry", "retry"); onClick("more", "more");
// the bar always carries the sentence of now; it is spoken at most every ten seconds, and one that came too soon is spoken when they are up (a
// view that does not change is not sent again, so nothing else would ever correct what was said last)
const speak = () => { ariaTimer = 0; ariaAt = performance.now(); text("s", ariaText); };
const announce = (sentence, force) => {
  ariaText = sentence;
  const box = $("pb"), wait = ariaAt + ARIA_EVERY_MS - performance.now();
  if (box) box.setAttribute("aria-valuetext", sentence);
  if (force || wait <= 0) { if (ariaTimer) clearTimeout(ariaTimer); speak(); } else if (!ariaTimer) ariaTimer = setTimeout(speak, wait);
};
const body = document.body, dataset = body && body.dataset ? body.dataset : null;
const layout = dataset?.layout;
locale = document.documentElement.lang || "en";
let stage = dataset?.first || "", step = "", done = 0, copy = null, slowAt = null;
const opening = $("t")?.textContent;
const paint = (state) => {
  const box = $("pb"), failed = state.kind === "failed";
  if (state.kind === "show" && !reduce) dataset.go = "1";
  if (state.kind === "line") dataset.line = "1";
  if (state.kind === "stage") {
    delete dataset.end;
    done = state.done; stage = state.line; step = ""; copy = null;
  }
  if (state.kind === "step") { step = state.text; copy = null; }
  if (state.kind === "copy") { step = state.line; copy = state.percent; }
  if (state.kind === "slow") { slowAt = performance.now() - state.elapsedMs; dataset.slow = "1"; }
  if (failed || done === 4) {
    step = ""; stage = ""; copy = null; slowAt = null; delete dataset.slow;
    dataset.end = failed ? "failed" : "ready";
  }
  if (failed) {
    delete dataset.go;
    box.classList.remove("act", "on");
    done = Math.min(done, 3);
    text("why", state.reason);
    text("code", state.code);
  }
  const title = failed ? state.title : done === 4 ? dataset.opening : dataset.slow && layout !== "update" ? dataset.working : opening;
  const line = step || (dataset.line || dataset.slow ? stage : "");
  text("t", title);
  text("p", step ? "" : line);
  text("c", step);
  const known = typeof copy === "number";
  if (known) box.setAttribute("aria-valuenow", copy); else box.removeAttribute("aria-valuenow");
  for (let i = 0; i < 4; i++) {
    const part = $("part" + i);
    part.className = "sg" + (i < done ? " done" : i > done ? "" : failed ? " fail" : known ? " num" : " now");
  }
  if (known) $("fill").style.width = copy + "%";
  if (known || slowAt === null) setElapsed(null);
  else if (!elapsed) setElapsed(performance.now() - slowAt);
  if (known) text("e", formatPercent(copy));
  const detail = failed ? state.reason : line && line + (known ? " " + formatPercent(copy) : "") + ".";
  announce(title + "." + (detail ? " " + detail : ""), state.kind === "show" || failed);
  return $("col").offsetHeight;
};
window.__set = (state) => {
  if (!state || typeof state !== "object") return;
  if (state.kind === "failed") {
    dataset.start = "1"; dataset.layout = layout;
    delete dataset.mode;
  }
  if (dataset?.start && state.kind !== "upgrade") return paint(state);
  if (state.kind === "stage") { setBar(state.pct); text("p", state.line); if (mode) { text("t", heading); announce(heading + ". " + state.line + "."); } return; }
  // the inner step a slow start is in (1.0.21 N2 bootprog), in its own slot; an upgrade view (mode set) owns that slot
  if (state.kind === "step") { if (!mode) text("c", typeof state.text === "string" ? state.text : ""); return; }
  if (state.kind === "bar") { setBar(state.pct); return; }
  if (state.kind !== "upgrade") return;
  locale = state.locale || "en";
  if (document.documentElement) document.documentElement.lang = locale;
  const changed = state.mode !== mode;
  mode = state.mode;
  document.body.dataset.mode = mode;
  document.body.dataset.layout = "upgrade";
  delete dataset.start; delete dataset.go;
  heading = state.heading || state.title || "";
  text("n", ""); text("c", ""); setElapsed(null);
  text("t", state.title || ""); text("p", state.line || "");
  const numbered = setBar(state.percent);
  const ctl = state.controls || {};
  text("min", ctl.minimize || ""); text("quit", ctl.quit || ""); text("q", ctl.quitNote || "");
  announce((numbered ? state.aria : state.ariaPlain || state.aria) || state.line || "", changed);
};
})();`;

const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function splashPage({ dark = false, pct = 0, line, note = "", language, mode, version = "", reducedMotion = false } = {}) {
  const words = STARTUP_TEXT[memoryUpgradeLocale(language)] ?? STARTUP_TEXT.en;
  line = line ?? words.first;
  const layout = SPLASH_MODES.includes(mode) ? mode : "classic";
  // a note given as `true` (or the English text) is said in the page's language; the update screen always has its one true line
  note = note || layout === "update" ? words.note : "";
  const fresh = layout !== "classic";
  const width = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const fg = dark ? "#e8e8ea" : "#1b1b1f";
  const quiet = dark ? "#a4a4ac" : "#5a5a62";
  const orange = dark ? "#ff6b35" : "#e8541a";
  const labels = UPGRADE_TEXT[memoryUpgradeLocale(language)] ?? UPGRADE_TEXT.en;
  const logo = lockupSvg({ size: 30, light: !dark, ember: "none" });
  const heading = layout === "update" ? words.updating : labels["finishing.title"];
  const pill = layout === "update" ? `<button type="button" id="wn" class="pill">${esc(words.whatsNew)}</button>` : "";
  const html = `<!doctype html><html lang="${esc(pageLanguage(language))}" data-skin="${dark ? "dark" : "light"}"><meta charset="utf-8"><title>Murage</title>` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">` +
    `<style>${windowStyles()}html,body{margin:0;height:100%;background:var(--color-app);color:${fg};` +
    `font:15px -apple-system,Segoe UI,sans-serif;display:flex;flex-direction:column;align-items:center;` +
    `justify-content:center;gap:16px;-webkit-app-region:drag;user-select:none}` +
    `body{box-sizing:border-box;padding:0 28px;text-align:center}` +
    `.m{color:#e8541a}@media (prefers-color-scheme:dark){.m{color:#ff6b35}}` +
    `.r{display:flex;align-items:center;justify-content:center}` +
    `.bar{position:relative;width:200px;height:4px;border-radius:2px;background:${fg}26;overflow:hidden}` +
    `.bar b{display:block;height:100%;width:${width}%;background:#ff6b35;transition:width .4s ease-out}` +
    `.bar.act::after{content:"";position:absolute;top:0;bottom:0;width:30%;background:linear-gradient(90deg,transparent,#ffffff55,transparent);animation:s 1.6s ease-in-out infinite}` +
    `@keyframes s{from{left:-30%}to{left:100%}}` +
    `i{display:inline-block;width:8px;height:8px;border-radius:50%;background:${fg};` +
    `margin-right:10px;opacity:.4;animation:p 1s ease-in-out infinite}` +
    `@keyframes p{50%{opacity:1}}` +
    `h1{font-size:17px;font-weight:600;margin:0}` +
    `.n,.c,.e{opacity:.7;line-height:1.5;max-width:380px}` +
    `.c,.e{font-size:13px;font-variant-numeric:tabular-nums}` +
    `.n{font-size:12px;margin-top:-6px}.n:empty{display:none}` +
    `.ctl,.q,.big{display:none}h1:empty,.c:empty,.e:empty,.ctl button:empty{display:none}` +
    `.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}` +
    `.col,.headline,.foot{display:contents}
.sg,.ver,.pill,#why,#code,.actions,.headline svg,#c:empty,#e:empty{display:none}
.lk{line-height:0}.lk svg{display:block;height:30px;width:auto}
body[data-start]{--ink:${dark ? "#f5f5f5" : "#0d0d0d"};--muted:${dark ? "#a8a8a8" : "#555"};--control:${dark ? "#2a2a2a" : "#e2e2e2"};--danger:${dark ? "#f87171" : "#b3261e"};
  align-items:stretch;justify-content:flex-start;position:relative;width:100%;padding:111px 32px 26px;overflow-x:hidden;overflow-y:auto;scrollbar-width:none;text-align:left;color:var(--ink);font:14px/20px -apple-system,"Segoe UI",system-ui,sans-serif;overflow-wrap:anywhere}
body[data-start]::after{pointer-events:none;content:"";position:fixed;inset:0;box-shadow:inset 0 0 0 1px ${dark ? "#ffffff1a" : "#00000024"}}
[data-start] .lk{position:absolute;top:22px;left:28px}
[data-start] .big{display:block;position:absolute;top:-70px;right:-20px;width:184px;height:184px;color:#ff6b35;pointer-events:none}
[data-start] .col{display:block;position:relative;flex:none;margin-top:auto}
[data-start] .headline{display:flex;align-items:flex-start;gap:9px}
[data-start] h1{font:700 26px/30px -apple-system,"Segoe UI",system-ui,sans-serif;letter-spacing:-.025em;text-wrap:balance}
[data-start] h1:is(:lang(hi),:lang(ja),:lang(zh)){font-size:23px;line-height:32px;letter-spacing:0}
[data-start] .bar{display:grid;grid-template-columns:repeat(4,1fr);gap:5px;width:100%;height:6px;margin-top:14px;background:none;border-radius:0}
[data-start] .bar b,[data-start] i,[data-start] #p:empty{display:none}
[data-start] .sg{display:block;border-radius:99px;overflow:hidden;box-shadow:inset 0 0 0 1.5px ${dark ? "#5c5c5c" : "#8c8c8c"}}
[data-start] .done,[data-start] #fill{background:${orange};box-shadow:none}
[data-start] .now{box-shadow:none;background:repeating-linear-gradient(-45deg,${orange} 0 5px,var(--control) 5px 10px);background-size:28.28px 100%;animation:slide 1.2s linear infinite}
[data-start] .num{box-shadow:none;background:var(--control)}
.num #fill{display:block;height:100%;border-radius:99px;transition:width .4s ease}
[data-start] .fail{box-shadow:inset 0 0 0 1.5px var(--danger)}
[data-start] .r{align-items:baseline;justify-content:space-between;gap:12px;margin-top:9px;min-height:20px;color:var(--muted)}
[data-start] :is(#e,.ver){margin-left:auto}
[data-start] #e{color:var(--ink);font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums}
[data-start][data-layout=update]:not([data-slow]):not([data-end]) :is(.ver,.pill){display:block;flex:none}
[data-start][data-layout=update]:not([data-end]) .foot{display:flex;align-items:flex-end;gap:16px;margin-top:10px}
[data-start] .foot{display:none;font-size:12.5px;line-height:18px;color:var(--muted);text-wrap:pretty}
[data-start] .n{flex:1;margin:0;font-size:inherit;line-height:inherit;opacity:1}
.foot button{flex:none;white-space:nowrap}
.foot button,.actions button{font:inherit;font-size:13px;font-weight:600;line-height:20px;color:var(--ink);background:var(--control);border:0;border-radius:8px;padding:6px 14px;cursor:pointer;-webkit-app-region:no-drag}
.foot button:focus-visible,.actions button:focus-visible{outline:2px solid ${orange};outline-offset:2px}
.foot .pill{font-size:12px;line-height:16px;border-radius:99px;padding:5px 12px}
[data-end=failed] .headline svg{display:block;flex:none;margin-top:4px;color:var(--danger)}
[data-end=failed] .r{display:none}
[data-end=failed] #why,[data-end=failed] #code{display:block;margin-top:8px;color:var(--muted);text-wrap:pretty}
#code{font-size:12px;line-height:16px}
[data-end=failed] .actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
#retry{background:${dark ? "#ff6b35" : "#c2410c"};color:${dark ? "#160800" : "#fff"}}
#failedQuit{background:none;color:var(--muted);padding-inline:8px}
@keyframes slide{to{background-position:28.28px 0}}
@keyframes rise{from{opacity:0;transform:translateY(6px)}}
@keyframes draw{to{stroke-dashoffset:0}}
@keyframes show{from{opacity:0}}
[data-go] :is(.lk,h1,.bar,.r){animation:rise .36s cubic-bezier(.2,.7,.2,1) both}
[data-go] h1{animation-delay:.06s}[data-go] .bar{animation-delay:.12s}[data-go] .r{animation-delay:.18s}
[data-go] .big path:not(.dot){stroke-dasharray:1;stroke-dashoffset:1;animation:draw .9s cubic-bezier(.3,.6,.2,1) .05s forwards}
[data-go] .big :is(circle,.dot){animation:show .4s ease .55s both}
[data-start][data-line] #p{animation:show .24s ease both}
[data-reduce][data-start] *{animation:none!important;transition:none!important}
@media (prefers-reduced-motion:reduce){[data-start] *{animation:none!important;transition:none!important}}
` +
    // the upgrade window: the big mark behind, and everything else in one left-aligned column that stands on the bottom edge
    `body[data-layout=upgrade]{background:${dark ? "#111" : "#f7f7f8"};align-self:stretch;align-items:stretch;justify-content:flex-end;gap:0;padding:0 32px 26px;text-align:left;overflow:hidden}` +
    `body[data-layout=upgrade] .lk,body[data-layout=upgrade] i{display:none}` +
    `body[data-layout=upgrade] .big{--g:min(320px,68vh);display:block;pointer-events:none;position:fixed;width:var(--g);height:var(--g);top:calc(var(--g)*-.38);right:calc(var(--g)*-.11);color:${orange}}` +
    `body[data-layout=upgrade] h1,body[data-layout=upgrade] .r,body[data-layout=upgrade] .q,body[data-layout=upgrade] .ctl{position:relative}` +
    `body[data-layout=upgrade] h1{font-size:36px;font-weight:700;line-height:1.14;letter-spacing:-.025em;text-wrap:balance;overflow-wrap:break-word;word-break:auto-phrase}` +
    `body[data-layout=upgrade] h1:lang(hi),body[data-layout=upgrade] h1:lang(ja),body[data-layout=upgrade] h1:lang(zh){font-size:32px;line-height:1.3;letter-spacing:0}` +
    `body[data-layout=upgrade] .bar{flex:none;width:100%;height:8px;border-radius:4px;margin-top:18px;background:${dark ? "#48484c" : "#d6d6da"}}` +
    `body[data-layout=upgrade] .bar b{background:${orange};border-radius:4px}` +
    // no figure now: what was reached stays, dimmed, and an orange stretch moves over the whole bar
    `body[data-layout=upgrade] .bar.act b{opacity:.4}body[data-layout=upgrade] .bar.act::after{border-radius:4px;background:${orange}}` +
    // a figure that stands for a while: a quiet light passes over the bar, as in 1.0.26
    `body[data-layout=upgrade] .bar.on::after{content:"";position:absolute;top:0;bottom:0;width:30%;background:linear-gradient(90deg,transparent,${dark ? "#ffffff55" : "#ffffffb3"},transparent);animation:s 2.4s ease-in-out infinite}` +
    `body[data-layout=upgrade] .r{align-items:baseline;justify-content:space-between;gap:16px;margin-top:10px;font-size:15px;line-height:1.4;color:${quiet}}` +
    `.pc{display:none}body[data-layout=upgrade] .pc{display:block;flex:none;font-weight:600;font-variant-numeric:tabular-nums;color:${fg}}` +
    `body[data-layout=upgrade] .q{display:block;margin-top:22px;font-size:13px;line-height:1.5;color:${quiet};text-wrap:balance;word-break:auto-phrase}` +
    `body[data-layout=upgrade] .ctl{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;-webkit-app-region:no-drag}` +
    `.ctl button{font:inherit;font-size:14px;font-weight:600;line-height:20px;color:${fg};background:${dark ? "#2c2c2f" : "#e4e4e8"};border:0;border-radius:8px;padding:8px 16px;cursor:pointer;-webkit-app-region:no-drag}` +
    `.ctl button:hover{background:${dark ? "#3a3a3e" : "#d6d6da"}}.ctl #quit{background:none;color:${quiet}}.ctl #quit:hover{color:${fg}}` +
    `.ctl button:focus-visible{outline:2px solid ${orange};outline-offset:2px}` +
    // opening: nothing left to minimize or quit; the room stays, so the big sentence does not jump
    `body[data-mode=finishing] .ctl,body[data-mode=finishing] .q{visibility:hidden}` +
    `@media (max-height:400px){body[data-layout=upgrade]{padding-bottom:18px}body[data-layout=upgrade] .big{--g:50vh}body[data-layout=upgrade] h1,body[data-layout=upgrade] h1:lang(hi),body[data-layout=upgrade] h1:lang(ja),body[data-layout=upgrade] h1:lang(zh){font-size:26px}body[data-layout=upgrade] .q{margin-top:12px}}` +
    `@media (prefers-reduced-motion:reduce){i,.bar.act::after{animation:none}.bar b{transition:none}body[data-layout=upgrade] .bar.act::after{left:0;width:100%;background:repeating-linear-gradient(90deg,${orange} 0 8px,transparent 8px 16px)}body[data-layout=upgrade] .bar.on::after{display:none}}</style>` +
    `<body data-layout="${layout}"${fresh ? ' data-start="1"' : ""}${reducedMotion ? ' data-reduce="1"' : ""} data-first="${esc(words.first)}" data-opening="${esc(labels["finishing.title"])}" data-working="${esc(labels["working.title"])}">` +
    `<div class="lk">${logo}</div>${BIG_MARK}<div class="col" id="col"><div class="headline">${ALERT}<h1 id="t">${fresh ? esc(heading) : ""}</h1></div><div id="why"></div>` +
    `<div class="bar${!fresh && !width ? " act" : ""}" id="pb" role="progressbar" aria-label="Murage" aria-valuemin="0" aria-valuemax="100"${width ? ` aria-valuenow="${width}"` : ""}><b id="bar"></b>` +
    `<div id="part0" class="sg now"><span id="fill"></span></div><div id="part1" class="sg"></div><div id="part2" class="sg"></div><div id="part3" class="sg"></div></div>` +
    `<div class="r"><i></i><span id="p">${fresh ? "" : esc(line)}</span><span id="c" aria-hidden="true"></span><strong id="e" aria-hidden="true"></strong>` +
    `${layout === "update" ? `<span class="ver">Murage ${esc(version)}</span>` : ""}<span class="pc" id="pc" aria-hidden="true"></span></div>` +
    `<div class="foot"><div class="n" id="n">${esc(note)}</div>${pill}</div><div id="code"></div>` +
    `<div class="actions"><button id="retry">${esc(words.retry)}</button><button id="more">${esc(words.more)}</button><button id="failedQuit">${esc(labels.quit)}</button></div>` +
    `<div class="q" id="q"></div><div class="ctl" id="ctl"><button type="button" id="min"></button><button type="button" id="quit" aria-describedby="q"></button></div></div>` +
    `<div class="sr" id="s" role="status" aria-live="polite"></div><script>${SPLASH_SCRIPT}</script></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

const TITLE_ACTION = /^murage-splash:(minimize|quit|whatsnew|retry|more):\d+$/;

/**
 * The splash window and its clock.
 *
 * The window is created hidden and drawn only after the grace (SPLASH_GRACE_MS since launch); a start that finishes first never shows it
 * (`whenRevealable` cancels the grace). `whenRevealable(fn)` is how the main window is revealed: it calls `fn` at
 * max(ready, shownAt + dwell, fadeStart + fade), so the splash never flashes and never holds the window more than its dwell. A window
 * with `grace: 0` (the memory-upgrade window made when there was no splash) is drawn at once, as before.
 *
 * `workArea(win)` gives the room on the window's screen, so the larger upgrade window never goes past a small one.
 * `timers` ({ now, setTimeout, clearTimeout }) is for tests.
 */
export function createStartupSplash({ BrowserWindow, dark = false, icon, note = "", language, onUserClose, onWhatsNew, onMark, mode, version = "", reducedMotion = false, workArea, sinceLaunchMs = 0, grace, timers } = {}) {
  // a monotonic clock: a system clock change mid-start can neither stretch nor cut the dwell
  const clock = { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle), ...timers };
  const layout = SPLASH_MODES.includes(mode) ? mode : "classic";
  const graceMs = layout === "classic" ? 0 : Math.max(0, Number.isFinite(grace) ? grace : SPLASH_GRACE_MS);
  // `version` and `sinceLaunchMs` may be given as functions: asked once, and a failure reads as "unknown" (the splash is cosmetic)
  const asked = (value, fallback) => { try { return typeof value === "function" ? value() : value; } catch { return fallback; } };
  dark = asked(dark, false);
  version = String(asked(version, "") ?? "");
  const early = Math.max(0, Number(asked(sinceLaunchMs, 0)) || 0);
  const createdAt = clock.now();
  const handles = new Set();
  const later = (fn, ms) => {
    const handle = clock.setTimeout(() => { handles.delete(handle); fn(); }, Math.max(0, ms));
    try { handle?.unref?.(); } catch { /* cosmetic */ }
    handles.add(handle);
    return handle;
  };
  const cancel = (handle) => { if (handle) { try { clock.clearTimeout(handle); } catch { /* cosmetic */ } handles.delete(handle); } };
  const mark = (name) => { try { onMark?.(name); } catch { /* cosmetic */ } };
  let win = null;
  const words = STARTUP_TEXT[memoryUpgradeLocale(language)] ?? STARTUP_TEXT.en;
  let stageIndex = -1;
  let failure = null, acting = false, pageLost = false;
  let shownAt = null;
  let fadeStartedAt = null;
  let graceTimer = null;
  let lineTimer = null;
  let revealRequested = false;
  // true from the first upgrade view on: the stage messages stop writing text (the upgrade view owns it) and closing the window is a choice to quit
  let upgrading = false;
  let closing = false;
  let size = SPLASH_SIZE, revision = 0;
  const call = async (state) => {
    const current = ++revision;
    const deadline = state.kind === "failed" ? later(more, 3_000) : null;
    try {
      const height = await win.webContents.executeJavaScript(`window.__set(${JSON.stringify(state)})`);
      if (!win || upgrading || current !== revision || !Number.isFinite(height)) return;
      const next = upgradeSize(asked(() => workArea?.(win), null), { width: SPLASH_SIZE.width, height: Math.max(SPLASH_SIZE.height, height + 137) });
      if (next.width === size.width && next.height === size.height) return;
      win.setSize(next.width, next.height);
      size = next;
      win.center();
    } catch { if (state.kind === "failed") more(); }
    finally { cancel(deadline); }
  };
  const more = () => {
    if (!win || !failure || acting) return;
    acting = true;
    failure.more();
  };
  /** Draw the window now (once). */
  const showNow = () => {
    if (!win || shownAt !== null) return;
    cancel(graceTimer); graceTimer = null;
    shownAt = clock.now();
    try { win.show?.(); } catch { /* cosmetic */ }
    if (!upgrading && !failure) call({ kind: "show" });
    mark("splash.shown");
  };
  const showLine = () => {
    lineTimer = null;
    if (!win || revealRequested || upgrading || failure) return;
    if (layout === "tip" && !reducedMotion) fadeStartedAt = clock.now();
    call({ kind: "line" });
    mark("splash.line");
  };
  const makeAccessible = () => {
    try { win.setMinimizable?.(true); win.setSkipTaskbar?.(false); } catch { /* cosmetic */ }
  };
  const showSlow = () => {
    if (!win || revealRequested || upgrading || failure || stageNames[stageIndex] === "ready") return;
    makeAccessible();
    call({ kind: "slow", elapsedMs: early + clock.now() - createdAt });
  };
  try {
    win = new BrowserWindow({
      width: SPLASH_SIZE.width,
      height: SPLASH_SIZE.height,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      center: true,
      show: graceMs <= 0,
      skipTaskbar: true,
      backgroundColor: dark ? "#0a0a0a" : "#f7f7f7",
      ...(icon ? { icon } : {}),
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    // This isolated page has no preload. Only its fixed button names are commands.
    win.webContents.on("page-title-updated", (event, title) => {
      const action = TITLE_ACTION.exec(String(title))?.[1];
      if (!action || closing) return;
      try { event?.preventDefault?.(); } catch { /* cosmetic */ }
      switch (action) {
        case "minimize": try { win?.minimize?.(); } catch { /* cosmetic */ } break;
        case "quit": if (upgrading || failure) { try { onUserClose?.(); } catch { /* cosmetic */ } } break;
        case "more": more(); break;
        case "retry":
          if (failure && !acting) {
            acting = true;
            void failure.retry().catch(() => { acting = false; more(); });
          }
          break;
        case "whatsnew": try { onWhatsNew?.(); } catch { /* cosmetic */ } break;
        default: break;
      }
    });
    win.on?.("close", () => { if (upgrading && !closing) { try { onUserClose?.(); } catch { /* cosmetic */ } } });
    const unavailable = () => { pageLost = true; more(); };
    win.webContents.on("render-process-gone", unavailable);
    win.on?.("unresponsive", unavailable);
    void Promise.resolve(win.loadURL(splashPage({ dark, note, language, mode: layout, version, reducedMotion }))).catch(unavailable);
    if (graceMs <= 0) { shownAt = createdAt; } else {
      graceTimer = later(showNow, graceMs - early);
    }
    if (graceMs > 0 || layout === "first") {
      lineTimer = later(showLine, SPLASH_FADE_AT_MS - early);
      later(showSlow, SPLASH_SLOW_MS - early);
    }
  } catch {
    win = null; // a splash is cosmetic: never let it break startup
  }
  return {
    restart() {
      if (!win || failure || upgrading) return;
      stageIndex = -1;
      call({ kind: "stage", done: 0, line: words.first });
    },
    stage(name) {
      const index = stageNames.indexOf(name);
      if (!win || failure || index <= stageIndex) return false;
      stageIndex = index;
      if (upgrading) { if (name === "ready") call({ kind: "bar", pct: 100 }); return true; }
      const entry = STARTUP_STAGES[name];
      call({ kind: "stage", done: entry.done, line: startupLine(language, entry.line) });
      return true;
    },
    step(text) {
      if (!win || failure || upgrading || typeof text !== "string") return false;
      call({ kind: "step", text: text.slice(0, 120) });
      return true;
    },
    bootStep(step) {
      const match = typeof step === "string" ? /^database\.memory-rescue-copy(?::(\d{1,2}))?$/.exec(step) : null;
      if (!win || failure || !match) return false;
      const percent = match[1] === undefined ? null : Number(match[1]);
      showNow();
      if (upgrading || layout === "classic") call({ kind: "stage", pct: null, line: percent === null ? words.copying : `${words.copying} (${percent}%)` });
      else call({ kind: "copy", percent, line: words.copying });
      return true;
    },
    fail(reason, code, retry, openRecovery) {
      if (!win || pageLost || win.isDestroyed() || failure || layout === "classic") return false;
      failure = { retry, more: openRecovery };
      upgrading = false;
      makeAccessible();
      showNow();
      if (win.isMinimized?.()) win.restore();
      const detail = reason === "STARTUP_FAILED" ? ` ${words.code} ${startupDisplayCode(code)}` : "";
      call({ kind: "failed", title: words.failed, reason: words[reason], code: words.kept + detail });
      return true;
    },
    /** Show an upgrade view (electron/upgrade-screen.mjs) in this same window. The first one makes the window larger, and, while the view says
     * the upgrade needs Murage to stay open, minimizable and listed in the taskbar. An upgrade is never held back by the grace and never fades. */
    set(view) {
      if (!win || failure || !view || typeof view !== "object") return false;
      if (!upgrading) {
        upgrading = true;
        cancel(lineTimer); lineTimer = null;
        showNow();
        size = upgradeSize(asked(() => workArea?.(win), null));
        try { win.setSize?.(size.width, size.height); win.center?.(); } catch { /* cosmetic */ }
      }
      try { win.setMinimizable?.(view.keepOpen !== false); win.setSkipTaskbar?.(view.keepOpen === false); } catch { /* cosmetic */ }
      call({ ...view, kind: "upgrade" });
      return true;
    },
    /**
     * Run `fn` (the main window's reveal) when the splash allows it: at once when the splash was never drawn (the window was ready inside the
     * grace, so nothing of ours appears), or at max(now, shownAt + minimum dwell, fadeStart + fade). The wait is never more than the dwell
     * (1.2 s) and fires once per call; closing the splash first drops it (the caller's own checks cover a window closed or swapped meanwhile).
     * Returns the milliseconds waited.
     */
    whenRevealable(fn) {
      if (typeof fn !== "function") return 0;
      revealRequested = true;
      cancel(lineTimer); lineTimer = null;
      const now = clock.now();
      let at = now;
      if (win && !closing && !upgrading && shownAt !== null) {
        at = Math.max(at, shownAt + SPLASH_MIN_DWELL_MS);
        if (fadeStartedAt !== null) at = Math.max(at, fadeStartedAt + SPLASH_FADE_MS);
      } else { cancel(graceTimer); graceTimer = null; }
      const wait = at - now;
      if (wait <= 0) { fn(); return 0; }
      later(fn, wait);
      return wait;
    },
    close() {
      const w = win;
      win = null;
      closing = true;
      for (const handle of [...handles]) cancel(handle);
      graceTimer = lineTimer = null;
      try { if (w && !w.isDestroyed()) w.destroy(); } catch { /* already gone */ }
    },
    get win() { return win; },
    get open() { return Boolean(win); },
    get upgrading() { return upgrading; },
    /** True once the window has been drawn (the grace has passed or an upgrade needed it). */
    get visible() { return shownAt !== null && Boolean(win); },
    get failed() { return Boolean(failure); },
  };
}
