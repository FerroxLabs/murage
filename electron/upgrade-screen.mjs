// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the one wait window says while the memory upgrade runs before the server listens. The server and the start-up note give one reading in
// the contract's shape (shared/upgrade-contract.mjs, read by memory-upgrade-status.mjs); the window family of the reducer (shared/upgrade-machine.mjs)
// owns every figure (the percent, the time left, whether the work is moving, whether to stay open), and this module only turns its selection into
// words (1.0.27, the picture Sean approved): one big sentence (the time left, or the title when there is no honest time), the name of the step beside
// the percent, one quiet line about quitting, and a sentence for screen readers. The window (startup-splash.mjs) draws the view; it knows no words
// and no numbers of its own.
//
// Words: English plus the seven shipped languages, like the rest of the shell. Never on this screen: raw ids, file names, schema versions,
// seconds in an estimate, a bar that goes backwards, and anything that reads as the data being wrong.
import { initialContext, reduce, selectWindow } from "../shared/upgrade-machine.mjs";
import { UPGRADE_PART, memoryUpgradeLocale } from "./memory-upgrade-status.mjs";

export const UPGRADE_TEXT = {
  en: {
    "counting.title": "Getting Murage ready", "counting.line": "Looking at what you have", title: "Updating your memory",
    "left.under": "Under a minute left", "left.one": "About a minute left", "left.many": "About {n} minutes left",
    "slow.line": "This step is taking a little longer", "working.title": "Murage is still working",
    "line.checking": "Looking at what you have", "line.copying": "Making a copy first", "line.migrating": "Setting up the new memory format", "line.committing": "Writing the change", "line.generic": "Getting your memory ready", "line.indexing": "Finishing a one-time step",
    "quit.note": "Nothing is removed. If you quit, Murage continues next time.", "quit.note.indexing": "Nothing is removed. If you quit, this step starts over next time.",
    "finishing.title": "Opening Murage", "finishing.line": "Murage opens in a moment", "aria.percent": "{percent} percent done.", minimize: "Minimize", quit: "Quit Murage",
  },
  de: {
    "counting.title": "Murage wird vorbereitet", "counting.line": "Murage sieht sich an, was du hast", title: "Dein Gedächtnis wird aktualisiert",
    "left.under": "Weniger als eine Minute übrig", "left.one": "Noch etwa eine Minute", "left.many": "Noch etwa {n} Minuten",
    "slow.line": "Dieser Schritt dauert etwas länger", "working.title": "Murage arbeitet noch",
    "line.checking": "Murage sieht sich an, was du hast", "line.copying": "Zuerst wird eine Kopie angelegt", "line.migrating": "Das neue Gedächtnisformat wird eingerichtet", "line.committing": "Die Änderung wird geschrieben", "line.generic": "Dein Gedächtnis wird vorbereitet", "line.indexing": "Ein einmaliger Schritt wird abgeschlossen",
    "quit.note": "Nichts wird entfernt. Wenn du Murage beendest, geht es beim nächsten Mal weiter.", "quit.note.indexing": "Nichts wird entfernt. Wenn du Murage beendest, beginnt dieser Schritt beim nächsten Mal von vorn.",
    "finishing.title": "Murage wird geöffnet", "finishing.line": "Murage öffnet sich gleich", "aria.percent": "{percent} Prozent erledigt.", minimize: "Minimieren", quit: "Murage beenden",
  },
  es: {
    "counting.title": "Preparando Murage", "counting.line": "Revisando lo que tienes", title: "Actualizando tu memoria",
    "left.under": "Queda menos de un minuto", "left.one": "Queda aproximadamente un minuto", "left.many": "Quedan unos {n} minutos",
    "slow.line": "Este paso está tardando un poco más", "working.title": "Murage sigue trabajando",
    "line.checking": "Revisando lo que tienes", "line.copying": "Haciendo primero una copia", "line.migrating": "Preparando el nuevo formato de memoria", "line.committing": "Escribiendo el cambio", "line.generic": "Preparando tu memoria", "line.indexing": "Terminando un paso que solo se hace una vez",
    "quit.note": "No se elimina nada. Si sales, Murage continúa la próxima vez.", "quit.note.indexing": "No se elimina nada. Si sales, este paso empieza de nuevo la próxima vez.",
    "finishing.title": "Abriendo Murage", "finishing.line": "Murage se abre en un momento", "aria.percent": "{percent} por ciento completado.", minimize: "Minimizar", quit: "Salir de Murage",
  },
  fr: {
    "counting.title": "Préparation de Murage", "counting.line": "Examen de ce que tu as", title: "Mise à jour de ta mémoire",
    "left.under": "Il reste moins d'une minute", "left.one": "Il reste environ une minute", "left.many": "Il reste environ {n} minutes",
    "slow.line": "Cette étape prend un peu plus de temps", "working.title": "Murage travaille toujours",
    "line.checking": "Examen de ce que tu as", "line.copying": "Création d'une copie d'abord", "line.migrating": "Mise en place du nouveau format de mémoire", "line.committing": "Enregistrement du changement", "line.generic": "Préparation de ta mémoire", "line.indexing": "Finalisation d'une étape unique",
    "quit.note": "Rien n'est supprimé. Si tu quittes, Murage continue la prochaine fois.", "quit.note.indexing": "Rien n'est supprimé. Si tu quittes, cette étape reprend depuis le début la prochaine fois.",
    "finishing.title": "Ouverture de Murage", "finishing.line": "Murage s'ouvre dans un instant", "aria.percent": "{percent} pour cent effectué.", minimize: "Réduire", quit: "Quitter Murage",
  },
  hi: {
    "counting.title": "Murage तैयार हो रहा है", "counting.line": "देखा जा रहा है कि आपके पास क्या है", title: "आपकी मेमोरी अपडेट हो रही है",
    "left.under": "एक मिनट से कम बचा है", "left.one": "लगभग एक मिनट बचा है", "left.many": "लगभग {n} मिनट बचे हैं",
    "slow.line": "इस चरण में थोड़ा ज़्यादा समय लग रहा है", "working.title": "Murage अभी भी काम कर रहा है",
    "line.checking": "देखा जा रहा है कि आपके पास क्या है", "line.copying": "पहले एक कॉपी बनाई जा रही है", "line.migrating": "मेमोरी का नया फ़ॉर्मेट तैयार किया जा रहा है", "line.committing": "बदलाव लिखा जा रहा है", "line.generic": "आपकी मेमोरी तैयार की जा रही है", "line.indexing": "एक बार होने वाला चरण पूरा हो रहा है",
    "quit.note": "कुछ भी हटाया नहीं जाता। बंद करने पर Murage अगली बार आगे बढ़ेगा।", "quit.note.indexing": "कुछ भी हटाया नहीं जाता। बंद करने पर यह चरण अगली बार शुरू से होगा।",
    "finishing.title": "Murage खुल रहा है", "finishing.line": "Murage कुछ ही पल में खुलेगा", "aria.percent": "{percent} प्रतिशत पूरा।", minimize: "छोटा करें", quit: "Murage बंद करें",
  },
  ja: {
    "counting.title": "Murage を準備しています", "counting.line": "お持ちのデータを確認しています", title: "メモリを更新しています",
    "left.under": "残り1分未満", "left.one": "残り約1分", "left.many": "残り約{n}分",
    "slow.line": "このステップには少し時間がかかっています", "working.title": "Murage は作業を続けています",
    "line.checking": "お持ちのデータを確認しています", "line.copying": "最初にコピーを作成しています", "line.migrating": "新しいメモリ形式を準備しています", "line.committing": "変更を書き込んでいます", "line.generic": "メモリを準備しています", "line.indexing": "一度だけの処理を仕上げています",
    "quit.note": "何も削除されません。終了しても、次回 Murage が続きから進めます。", "quit.note.indexing": "何も削除されません。終了すると、次回この処理を最初からやり直します。",
    "finishing.title": "Murage を開いています", "finishing.line": "まもなく Murage が開きます", "aria.percent": "{percent}パーセント完了。", minimize: "最小化", quit: "Murage を終了",
  },
  pt: {
    "counting.title": "Preparando o Murage", "counting.line": "Vendo o que você tem", title: "Atualizando sua memória",
    "left.under": "Falta menos de um minuto", "left.one": "Falta cerca de um minuto", "left.many": "Faltam cerca de {n} minutos",
    "slow.line": "Esta etapa está demorando um pouco mais", "working.title": "O Murage ainda está trabalhando",
    "line.checking": "Vendo o que você tem", "line.copying": "Primeiro, fazendo uma cópia", "line.migrating": "Preparando o novo formato de memória", "line.committing": "Gravando a mudança", "line.generic": "Preparando sua memória", "line.indexing": "Concluindo uma etapa feita uma única vez",
    "quit.note": "Nada é removido. Se você sair, o Murage continua na próxima vez.", "quit.note.indexing": "Nada é removido. Se você sair, esta etapa recomeça na próxima vez.",
    "finishing.title": "Abrindo o Murage", "finishing.line": "O Murage abre em instantes", "aria.percent": "{percent} por cento concluído.", minimize: "Minimizar", quit: "Sair do Murage",
  },
  zh: {
    "counting.title": "正在准备 Murage", "counting.line": "正在查看你拥有的内容", title: "正在更新你的记忆",
    "left.under": "剩余不到一分钟", "left.one": "大约还剩一分钟", "left.many": "大约还剩 {n} 分钟",
    "slow.line": "这一步需要多花一点时间", "working.title": "Murage 仍在工作",
    "line.checking": "正在查看你拥有的内容", "line.copying": "先创建一份副本", "line.migrating": "正在设置新的记忆格式", "line.committing": "正在写入更改", "line.generic": "正在准备你的记忆", "line.indexing": "正在完成一次性步骤",
    "quit.note": "不会删除任何内容。如果退出，Murage 下次会继续。", "quit.note.indexing": "不会删除任何内容。如果退出，此步骤下次会从头开始。",
    "finishing.title": "正在打开 Murage", "finishing.line": "Murage 即将打开", "aria.percent": "已完成百分之 {percent}。", minimize: "最小化", quit: "退出 Murage",
  },
};

const fill = (template, params) => template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));

/** How much of the wait is behind at each milestone of the start that follows the upgrade (server/startup-trace.ts). */
const OPENING_SHARES = { "database.open": UPGRADE_PART, "store.ready": 0.85, "skillSweep.done": 0.95 };

/** The sentence for a number of minutes from `etaMinutes`: 0 under a minute, 1 about a minute, more "about N minutes". */
export function etaSentence(text, minutes) {
  if (minutes === 0) return text["left.under"];
  if (minutes === 1) return text["left.one"];
  return fill(text["left.many"], { n: minutes });
}

/** A step named by the phase. The last of the migration's steps writes the change (the heartbeat's step label says which one is running). */
function lineKey(phaseId, step) {
  if (phaseId === "checking") return "line.checking";
  if (phaseId === "copying") return "line.copying";
  if (phaseId === "indexing") return "line.indexing";
  if (phaseId === "migrating") return step === "committing" ? "line.committing" : "line.migrating";
  return "line.generic";
}

/** The words for one selection of the reducer (`selectWindow`): `title` is the big sentence, `line` the name of the step, `heading` what the big
 * sentence falls back to when the time left no longer holds, `aria` the spoken sentence and `ariaPlain` the one while no number is shown. The figures (`percent`, `etaMinutes`) are the selection's own, never made here. */
export function upgradeView(text, locale, v, step = "") {
  const view = (mode, title, line, heading = title) => {
    const ariaPlain = `${title}. ${line}.`;
    const aria = v.percent === null ? ariaPlain : `${fill(text["aria.percent"], { percent: v.percent })} ${title}.`;
    // The one-time index is one statement: quitting starts it over, where every other step carries on.
    const quitNote = text[v.phaseId === "indexing" ? "quit.note.indexing" : "quit.note"];
    return { locale, mode, title, heading, line, percent: v.percent, indeterminate: v.indeterminate, keepOpen: v.keepOpen, controls: { minimize: text.minimize, quit: text.quit, quitNote }, aria, ariaPlain };
  };
  if (v.mode === "finishing") return view("finishing", text["finishing.title"], text["finishing.line"]);
  if (v.mode === "counting") return view("counting", text["counting.title"], text["counting.line"]);
  const key = lineKey(v.phaseId, step);
  // a real stall, or no reading for a minute: never an estimate made from movement that has stopped
  if (v.late || v.neutral) return view("blocking", text["working.title"], text[key], text.title);
  const left = v.etaMinutes === null ? "" : etaSentence(text, v.etaMinutes);
  // the main step is called what the title says, so with a time in the big sentence it takes the title's name
  const line = v.slow ? text["slow.line"] : left && key === "line.migrating" ? text.title : text[key];
  return view(v.slow ? "slow" : "blocking", left || text.title, line, text.title);
}

/** The wait window's view of an upgrade, one per shell launch. It holds the window family of the reducer, so what it has shown (the percent, the time
 * left) never goes back, and it says only what the reading knows: a percent only once a known launch has said how far it is, "still working" only when
 * nothing has advanced for a minute (and then no estimate), and nothing about how long is left unless a steady estimate holds. */
export function createUpgradeScreen({ language, now = Date.now } = {}) {
  const lang = memoryUpgradeLocale(language);
  const text = UPGRADE_TEXT[lang] ?? UPGRADE_TEXT.en;
  const locale = typeof language === "string" && language ? language.replace("_", "-") : "en";
  let ctx = initialContext("window");
  let step = "", last = null;
  const render = () => {
    const v = selectWindow(ctx);
    return v && upgradeView(text, locale, v, step);
  };
  const dispatch = (event) => { ctx = reduce(ctx, { at: now(), ...event }); return render(); };
  return {
    text,
    /** The view for one reading of the note (or of the 503 body): `status.upgrade` is the contract's parsed result. A reading that does not parse is
     * kept out of the figures and the view carries on (a server that predates the contract shows activity only). */
    update(status, _percent, { copiedBytes } = {}) {
      if (!status) return dispatch({ type: "READ_FAILED" });
      step = typeof status.step === "string" ? status.step : step;
      const parsed = status.upgrade;
      if (!parsed?.ok) return dispatch({ type: "MALFORMED", reason: parsed?.reason ?? "legacy" });
      const copy = copiedBytes > 0 && status.copyBytes > 0 ? { done: Math.min(copiedBytes, status.copyBytes), total: status.copyBytes } : null;
      last = parsed.state;
      return dispatch({ type: "READING", state: parsed.state, copy });
    },
    /** A milestone of the server's start (startup-trace.ts), or null when it says nothing here. The upgrade's note is gone by then, so these carry the
     * number on to the opening; with no number before them they make none. */
    stage(name) {
      if (name === "listen" || name === "ready") return this.finishing({ ready: name === "ready" });
      if (!last || last.overall === "unknown" || !Object.hasOwn(OPENING_SHARES, name)) return null;
      last = { ...last, phase: "settling", overall: OPENING_SHARES[name], step: { awakeElapsedMs: 0, unit: "none" }, eta: { stable: false } };
      return dispatch({ type: "READING", state: last });
    },
    /** Nothing could be read this time (the note is missing or unwritable and the server did not answer either): the view carries on. */
    failed() { return dispatch({ type: "READ_FAILED" }); },
    /** Time passes with no new reading (the sleep gap is noticed here too). */
    tick() { return dispatch({ type: "TICK" }); },
    /** The computer is going to sleep (the shell's power hook): the time asleep is not time waited. */
    suspend() { return dispatch({ type: "SUSPEND" }); },
    /** The computer woke: estimates made before sleep say nothing about after, so the gate and the sense of "moving" start again. */
    wake() { return dispatch({ type: "RESUME" }); },
    /** The server is listening (or the window is about to open): the same window says the app is opening. */
    finishing({ ready = false } = {}) { return dispatch({ type: "LISTEN", ready }) ?? render(); },
    /** The machine's context, for tests. */
    context: () => ctx,
  };
}
