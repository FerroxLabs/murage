// The workspace server is closed for the whole capture.
const words = {
  en: {
    first: "First backup", backup: "Backup", update: "Backup before the update",
    started: t => `Started ${t}`, step: n => `Step ${n} of 4`, of: " of ",
    labels: ["Ready", "Copy", "Check", "Reopen"],
    headings: ["This backup didn’t finish", "Checking your folder and key", "Copying your work", "Checking the copy opens", "Backup saved and checked"],
    ready: "Making sure both are still there", copy: "Copying your conversations and records", prepare: "Getting your files ready",
    encrypt: "Locking the copy", check: "Reading the copy back", done: "Murage is reopening now.", finishing: "Finishing the backup", save: "Saving the copy",
    run: "Murage reopens by itself.", why: "It is closed so nothing changes while your work is copied.", initial: "The first backup can take a while.",
    slow: "Still working.", longer: "A large workspace takes longer.", saved: "The copy is in your backup folder.", failed: "Backups you already have were not replaced.",
  },
  de: {
    first: "Erste Sicherung", backup: "Sicherung", update: "Sicherung vor dem Update",
    started: t => `Seit ${t} Uhr`, step: n => `Schritt ${n} von 4`, of: " von ",
    labels: ["Bereit", "Kopie", "Prüfung", "Öffnen"],
    headings: ["Sicherung nicht abgeschlossen", "Ordner und Schlüssel prüfen", "Deine Arbeit wird kopiert", "Die Kopie wird geprüft", "Sicherung gespeichert und geprüft"],
    ready: "Beide müssen noch da sein", copy: "Unterhaltungen und Einträge werden kopiert", prepare: "Deine Dateien werden vorbereitet",
    encrypt: "Kopie wird verschlossen", check: "Kopie wird zurückgelesen", done: "Murage öffnet sich jetzt wieder.", finishing: "Sicherung abschließen", save: "Kopie wird gespeichert",
    run: "Murage öffnet sich von selbst wieder.", why: "Es ist geschlossen, damit sich beim Kopieren nichts ändert.", initial: "Die erste Sicherung kann dauern.",
    slow: "Es läuft noch.", longer: "Ein großer Arbeitsbereich braucht länger.", saved: "Die Kopie liegt in deinem Sicherungsordner.", failed: "Vorhandene Sicherungen wurden nicht ersetzt.",
  },
  es: {
    first: "Primera copia", backup: "Copia de seguridad", update: "Copia antes de actualizar",
    started: t => `Inicio: ${t}`, step: n => `Paso ${n} de 4`, of: " de ",
    labels: ["Listo", "Copiar", "Revisar", "Reabrir"],
    headings: ["La copia no se completó", "Revisando tu carpeta y clave", "Copiando tu trabajo", "Comprobando que la copia se abre", "Copia guardada y verificada"],
    ready: "Comprobando que ambas siguen ahí", copy: "Copiando tus conversaciones y registros", prepare: "Preparando tus archivos",
    encrypt: "Cifrando la copia", check: "Leyendo la copia", done: "Murage se está abriendo de nuevo.", finishing: "Finalizando la copia", save: "Guardando la copia",
    run: "Murage se vuelve a abrir solo.", why: "Se cierra para que nada cambie durante la copia.", initial: "La primera copia puede tardar.",
    slow: "Seguimos trabajando.", longer: "Los espacios grandes tardan más.", saved: "La copia está en tu carpeta de copias de seguridad.", failed: "No se sustituyó ninguna copia anterior.",
  },
  fr: {
    first: "Première sauvegarde", backup: "Sauvegarde", update: "Sauvegarde avant la mise à jour",
    started: t => `Début à ${t}`, step: n => `Étape ${n} sur 4`, of: " sur ", units: ["Mo", "Go"],
    labels: ["Prêt", "Copie", "Test", "Ouvrir"],
    headings: ["Sauvegarde inachevée", "Vérification du dossier et de la clé", "Copie de ton travail", "Test d’ouverture de la copie", "Copie enregistrée et vérifiée"],
    ready: "Vérification de leur présence", copy: "Copie de tes conversations et données", prepare: "Préparation de tes fichiers",
    encrypt: "Chiffrement de la copie", check: "Relecture de la copie", done: "Murage se rouvre.", finishing: "Fin de la sauvegarde", save: "Enregistrement de la copie",
    run: "Murage se rouvre tout seul.", why: "Il reste fermé pour que rien ne change pendant la copie.", initial: "La première copie peut prendre du temps.",
    slow: "Toujours en cours.", longer: "Un grand espace de travail prend plus de temps.", saved: "La copie est dans ton dossier de sauvegarde.", failed: "Tes sauvegardes précédentes n’ont pas été remplacées.",
  },
  hi: {
    first: "पहला बैकअप", backup: "बैकअप", update: "अपडेट से पहले बैकअप",
    started: t => `${t} पर शुरू`, step: n => `चरण ${n} / 4`, of: " / ",
    labels: ["तैयार", "कॉपी", "जाँच", "फिर खोलें"],
    headings: ["बैकअप पूरा नहीं हुआ", "फ़ोल्डर और कुंजी की जाँच", "आपके काम की कॉपी बन रही है", "कॉपी खुल रही है या नहीं, इसकी जाँच", "बैकअप सहेजा और जाँचा गया"],
    ready: "देख रहे हैं कि दोनों अभी भी मौजूद हैं", copy: "बातचीत और रिकॉर्ड की कॉपी बन रही है", prepare: "फ़ाइलें तैयार हो रही हैं",
    encrypt: "कॉपी एन्क्रिप्ट हो रही है", check: "कॉपी फिर से पढ़ रहे हैं", done: "Murage फिर खुल रहा है।", finishing: "बैकअप पूरा हो रहा है", save: "कॉपी सहेज रहे हैं",
    run: "Murage अपने आप फिर खुलेगा।", why: "कॉपी बनते समय कोई बदलाव न हो, इसलिए यह बंद है।", initial: "पहले बैकअप में समय लग सकता है।",
    slow: "काम जारी है।", longer: "बड़े कार्यक्षेत्र में ज़्यादा समय लगता है।", saved: "कॉपी आपके बैकअप फ़ोल्डर में है।", failed: "आपके पुराने बैकअप नहीं बदले गए हैं।",
  },
  ja: {
    first: "初回のバックアップ", backup: "バックアップ", update: "更新前のバックアップ",
    started: t => `${t} 開始`, step: n => `ステップ ${n}/4`, of: " / ",
    labels: ["準備", "コピー", "確認", "再起動"],
    headings: ["バックアップ未完了", "フォルダと鍵を確認中", "作業内容をコピー中", "コピーが開けるか確認中", "保存と確認が完了しました"],
    ready: "両方ともあるか確認しています", copy: "会話と記録をコピーしています", prepare: "ファイルを準備しています",
    encrypt: "コピーを暗号化中", check: "コピーを読み取り中", done: "Murage を再起動しています。", finishing: "バックアップの仕上げ", save: "コピーを保存中",
    run: "Murage は自動で再起動します。", why: "コピー中に変更が入らないように閉じています。", initial: "初回は時間がかかることがあります。",
    slow: "作業を続けています。", longer: "ワークスペースが大きいほど時間がかかります。", saved: "コピーはバックアップフォルダにあります。", failed: "以前のバックアップは上書きされていません。",
  },
  "pt-br": {
    first: "Primeira cópia", backup: "Backup", update: "Backup antes de atualizar",
    started: t => `Início: ${t}`, step: n => `Etapa ${n} de 4`, of: " de ",
    labels: ["Pronto", "Copiar", "Testar", "Reabrir"],
    headings: ["Backup incompleto", "Verificando a pasta e a chave", "Copiando seu trabalho", "Testando a abertura da cópia", "Backup salvo e verificado"],
    ready: "Conferindo se as duas ainda estão lá", copy: "Copiando suas conversas e registros", prepare: "Preparando seus arquivos",
    encrypt: "Criptografando a cópia", check: "Relendo a cópia", done: "O Murage está reabrindo.", finishing: "Finalizando o backup", save: "Salvando a cópia",
    run: "O Murage reabre sozinho.", why: "Ele fica fechado para que nada mude durante a cópia.", initial: "O primeiro backup pode demorar.",
    slow: "Ainda trabalhando.", longer: "Um espaço de trabalho grande leva mais tempo.", saved: "A cópia está na sua pasta de backups.", failed: "Seus backups anteriores não foram substituídos.",
  },
  zh: {
    first: "首次备份", backup: "备份", update: "更新前备份",
    started: t => `${t} 开始`, step: n => `第 ${n} 步，共 4 步`, of: " / ",
    labels: ["准备", "复制", "检查", "重新打开"],
    headings: ["备份未完成", "正在检查文件夹和密钥", "正在复制你的工作内容", "正在检查副本能否打开", "备份已保存并检查完毕"],
    ready: "正在确认两者都还在", copy: "正在复制你的对话和记录", prepare: "正在准备你的文件",
    encrypt: "正在加密副本", check: "正在回读副本", done: "Murage 正在重新打开。", finishing: "正在完成备份", save: "正在保存副本",
    run: "Murage 会自动重新打开。", why: "为防止复制期间内容发生变化，Murage 暂时关闭。", initial: "首次备份可能需要一些时间。",
    slow: "仍在处理中。", longer: "工作区越大，所需时间越长。", saved: "副本已存入你的备份文件夹。", failed: "已有的备份未被替换。",
  },
};

const G = { // done = tick, running = filled dot in a ring, coming = empty ring, failed = cross: different shapes, not only colours
  done: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7.5l3 3 6-7"/></svg>`,
  now: `<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="7" cy="7" r="2.8" fill="currentColor"/></svg>`,
  todo: `<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>`,
  fail: `<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7"/></svg>`,
};
const big = (name, color) => `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="var(${color})" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/>${name === "ok" ? '<path d="M7.5 12.5l3 3 6-7"/>' : '<path d="M12 7v6M12 16.5v.5"/>'}</svg>`;
const query = new URLSearchParams(window.location.search);
const language = query.get("language");
const t = Object.hasOwn(words, language) ? words[language] : words.en;
document.documentElement.lang = t === words.en ? "en" : language;
const kind = query.get("kind");
const failed = /^[1-3]$/.test(query.get("failedStep")) ? Number(query.get("failedStep")) : 0;
const node = id => document.getElementById(id);
const bar = node("bar");
const start = new Date();
node("kind").textContent = kind === "first" || kind === "update" ? t[kind] : t.backup;
node("started").textContent = t.started(start.toTimeString().slice(0, 5));
let step = 0, slow = false;

function note() {
  const status = node("status");
  if (failed) status.innerHTML = `<b>${t.failed}</b>`;
  else if (step === 4) status.textContent = t.saved;
  else if (slow) status.innerHTML = `<b>${t.slow}</b> ${t.longer} ${t.run}`;
  else status.innerHTML = `<b>${t.run}</b> ${t.why}${kind === "first" ? " " + t.initial : ""}`;
}

function detail(phase, done, total) {
  const current = bar.children[step - 1];
  let size = "";
  if (total > 0) {
    const mb = total < 1e9;
    const format = new Intl.NumberFormat(document.documentElement.lang, { useGrouping: false, minimumFractionDigits: mb ? 0 : 1, maximumFractionDigits: mb ? 0 : 1 });
    const unit = t.units ?? ["MB", "GB"];
    size = [done, total].map(n => format.format(n / (mb ? 1e6 : 1e9))).join(t.of) + " " + unit[mb ? 0 : 1];
    current.firstChild.style.width = 100 * done / total + "%";
  } else current.firstChild.style.width = "";
  if (!failed) current.classList.toggle("unc", !size);
  const heading = phase === "save" ? t.finishing : t.headings[failed ? 0 : step];
  if (step === 3 && !failed) node("heading").firstChild.textContent = heading;
  node("detail").innerHTML = failed ? t.done : t[phase] + (size ? `: <b>${size}</b>` : "");
  bar.setAttribute("aria-valuetext", `${t.step(step)}. ${heading}${size ? ". " + size : ""}`);
}

let previous;
window.setBackupDetail = view => {
  if (!view || failed || view.step !== step || !["copy", "prepare", "encrypt", "check", "save"].includes(view.phase)) return;
  if (previous?.step === step && previous.total === view.total && previous.done > view.done) return;
  previous = view;
  detail(view.phase, view.done, view.total);
};
window.setBackupProgress = (next, skin) => {
  if (skin === "light" || skin === "dark") document.documentElement.dataset.skin = skin;
  if (next <= step || !Number.isInteger(next) || next > 4 || (failed && step)) return;
  step = next;
  const end = step === 4;
  document.body.classList.toggle("failed", Boolean(failed));
  node("started").hidden = node("step").hidden = Boolean(failed || end);
  node("step").textContent = t.step(step);
  const icon = failed ? big("no", "--color-danger") : end ? big("ok", "--color-success") : "";
  node("heading").innerHTML = icon + `<span>${t.headings[failed ? 0 : step]}</span>`;
  const states = t.labels.map((_, i) => i + 1 < step ? "done" : i + 1 > step ? "todo" : failed ? "fail" : "now");
  bar.innerHTML = states.map(state => `<div class="sg ${state}"><i></i></div>`).join("");
  node("labels").innerHTML = states.map((state, i) => `<div class="${state}">${G[state]}<span>${t.labels[i]}</span></div>`).join("");
  bar.setAttribute("aria-valuenow", step);
  detail(["", "ready", "copy", "check", "done"][step]);
  if (step === 1 || failed || end) note();
};
window.setBackupProgress(failed || 1, query.get("skin"));
if (!failed) {
  const timer = window.setInterval(() => {
    if (Date.now() - start < 600_000) return;
    window.clearInterval(timer);
    if (step < 4) { slow = true; note(); }
  }, 1000);
}
