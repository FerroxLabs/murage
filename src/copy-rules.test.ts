// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Product copy rules, held for every string a person can read: no em dash,
// never "safe", "safely", "safety" or "unsafe", and never the connection service's
// name. The Linux customer pass for 0.1.60 found each of them on screen
// after a string-by-string fix, so this scans the source instead.
//
// What counts as copy: every string literal, template text and JSX text in
// the renderer (src/), every value in the translated catalogues, and the
// strings the server hands the window. Comments are not copy and are never
// scanned: the TypeScript parser reads the literals, so a comment cannot be
// mistaken for one. Tests and end-to-end specs describe copy; they are not
// copy. Type positions, import paths, class names and console output never
// reach a person.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { PRICE_APPROVED_KEYS, SAFE_APPROVED_KEYS } from "../scripts/copy-lint.mjs";
import { removeTempDirSync } from "../server/testing/cleanup.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** A file's repository path with "/" on every OS, as the allowlists spell it. */
const rel = (file: string) => file.slice(ROOT.length).split(sep).join("/");

type Rule = { name: string; pattern: RegExp };
const EM_DASH: Rule = { name: "an em dash", pattern: /—/ };
const SAFE_WORDS = /\bsaf(?:e|ely|ety)\b(?!-area)/i;
// 0.1.61 G5: "unsafe" is held too. A lower-case code with no spaces (a status
// value such as "unsafe" or a reason code such as "unsafe-driver-owner") is
// compared, never read, and a quoted CSP keyword ('unsafe-inline',
// 'wasm-unsafe-eval') goes to a browser; everything else, "unsafe-looking"
// included, is a sentence.
const UNSAFE_WORD = /\bunsafe\b/i;
const CSP_KEYWORD = /'(?:wasm-)?unsafe-[a-z-]+'/g;
const SAFE: Rule = { name: "safe, safely, safety or unsafe", pattern: { test: (text: string) => SAFE_WORDS.test(text.replace(/\bmotion-safe:(?=[\w-])/g, "")) || (!/^[a-z0-9._-]+$/.test(text.trim()) && UNSAFE_WORD.test(text.replace(CSP_KEYWORD, ""))) } as RegExp };
// On-screen text (JSX) has no codes: any "unsafe" there is held.
const SHOWN_SAFE: Rule = { name: "safe, safely, safety or unsafe", pattern: { test: (text: string) => SAFE_WORDS.test(text) || UNSAFE_WORD.test(text) } as RegExp };
const SERVICE: Rule = { name: "the connection service's name", pattern: /\bComposio\b/ };
const RULES = [EM_DASH, SAFE, SERVICE];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "e2e" || entry === "__fixtures__" || entry === "fixtures" || entry === "node_modules" || entry === "testing" || entry === "vendor" || entry === "resources") continue;
      walk(full, out);
      continue;
    }
    if (!/\.(?:tsx|ts|mjs|cjs|js)$/.test(entry) || /\.(?:test|spec|fixture|node-test|electron\.test)\.(?:tsx?|mjs|cjs|js)$/.test(entry) || /\.d\.m?ts$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

const QUIET_ATTRIBUTES = new Set(["className", "class", "style", "key", "id", "href", "src", "rel", "target", "type", "role", "name", "value", "autoComplete", "inputMode", "pattern", "d", "viewBox", "fill", "stroke"]);

/** Where a literal sits decides whether anyone reads it. `terminal`: the
 * file is a command-line tool, whose console output IS what a person reads. */
function isQuiet(node: ts.Node, terminal = false): boolean {
  let child: ts.Node = node;
  for (let at: ts.Node | undefined = node.parent; at; child = at, at = at.parent) {
    if (ts.isTypeNode(at) || ts.isImportDeclaration(at) || ts.isExportDeclaration(at) || ts.isImportTypeNode(at)) return true;
    if (ts.isJsxAttribute(at)) return QUIET_ATTRIBUTES.has(at.name.getText()) || at.name.getText().startsWith("data-");
    if (ts.isCallExpression(at)) {
      const callee = at.expression.getText();
      if (!terminal && /^console\.|^(?:log|debug|logError|logWarn|slog)$|\.(?:log|debug|warn|error|info)$/.test(callee)) return true;
      if (/^(?:cn|clsx|classNames)$|^RegExp$|^require$/.test(callee)) return true;
      // text being searched for or split on is read, not shown
      if (/\.(?:indexOf|lastIndexOf|includes|split|startsWith|endsWith|replace|replaceAll)$/.test(callee) && at.arguments[0] === child) return true;
      // These argument slots take a setup step or reason. The buttons render separate labels.
      if (ts.isStringLiteral(node) && node.text === "paid" && (child === node || ts.isConditionalExpression(child) && (child.whenTrue === node || child.whenFalse === node))) {
        const file = rel(node.getSourceFile().fileName);
        if (file === "src/components/EmberStart.tsx" && (callee === "finish" && at.arguments[0] === child || callee === "startConnect" && at.arguments[1] === child)) return true;
        if (file === "src/components/StartConnectCard.tsx" && callee === "move" && at.arguments[0] === child) return true;
      }
      // a catalogue key: the catalogue's own values are checked below
      if (callee === "word" && at.arguments[0] === node && ts.isStringLiteral(node) && node.text === "bills"
        && at.arguments.length === 2 && rel(node.getSourceFile().fileName) === "src/components/ModelPickerDialog.tsx") {
        const values = at.arguments[1];
        if (ts.isObjectLiteralExpression(values) && values.properties.length === 1
          && ts.isShorthandPropertyAssignment(values.properties[0]) && values.properties[0].name.text === "name") return true;
      }
      if (/^(?:t|i18n\.t)$/.test(callee) && at.arguments[0] === child) return true;
    }
    // a code compared against, never a sentence
    if (ts.isBinaryExpression(at) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(at.operatorToken.kind)) return true;
    if (ts.isCaseClause(at) && at.expression === child) return true;
    // search keywords are matched against what a person types, not shown
    if (ts.isPropertyAssignment(at) && at.name.getText() === "keywords") return true;
    if (ts.isNewExpression(at) && at.expression.getText() === "RegExp") return true;
    if (ts.isElementAccessExpression(at)) return true;
    if (ts.isPropertyAssignment(at) && ["className", "class"].includes(at.name.getText())) return true;
    if (ts.isBlock(at) || ts.isSourceFile(at)) return false;
  }
  return false;
}

/** Every piece of text in a file a person could read, with its line. */
export function copyStrings(file: string, source: string, { terminal = false }: { terminal?: boolean } = {}): Array<{ line: number; end: number; text: string; shown?: boolean }> {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : /\.(?:mjs|cjs|js)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const out: Array<{ line: number; end: number; text: string; shown?: boolean }> = [];
  const lineOf = (at: number) => sf.getLineAndCharacterOfPosition(at).line + 1;
  // `shown`: JSX text or a JSX attribute's value, on screen as written, so a
  // single lower-case word there is a label, never a code.
  const push = (node: ts.Node, text: string, shown = false) => out.push({ line: lineOf(node.getStart(sf)), end: lineOf(node.getEnd()), text, ...(shown ? { shown } : {}) });
  // A literal is on screen when it is a JSX attribute's value or expression,
  // or a branch of a condition (or `a && b`) that is one; never a condition,
  // a comparison operand or a call's argument.
  const onScreen = (node: ts.Node): boolean => {
    let at = node;
    for (;;) {
      const parent = at.parent;
      if (ts.isJsxAttribute(parent) || ts.isJsxExpression(parent)) return true;
      if (ts.isParenthesizedExpression(parent)) at = parent;
      else if (ts.isConditionalExpression(parent) && parent.condition !== at) at = parent;
      else if (ts.isBinaryExpression(parent) && parent.right === at && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)) at = parent;
      else return false;
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (!isQuiet(node, terminal)) push(node, node.text, onScreen(node));
    } else if (ts.isTemplateExpression(node)) {
      if (!isQuiet(node, terminal)) push(node, [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join(" "), onScreen(node));
    } else if (ts.isJsxText(node)) {
      if (node.text.trim()) push(node, node.text, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function hits(files: string[], rules: Rule[], allow: Record<string, string> = {}, options: { terminal?: boolean } = {}): string[] {
  const found: string[] = [];
  for (const file of files) {
    const label = rel(file);
    if (allow[label]) continue;
    for (const { line, text: raw, shown } of copyStrings(file, readFileSync(file, "utf8"), options)) {
      // A whole page kept in a template: only its visible text is read, not
      // its inline script or style.
      const text = /^\s*<!doctype html>/i.test(raw) ? htmlText(raw).join(" ") : raw;
      if (PENDING.some(entry => entry.file === label && text === entry.text)) continue;
      if (MODEL_FACING_TEXT.some(entry => entry.file === label && text.startsWith(entry.starts))) continue;
      if (!shown && INTERNAL_SCHEMA_DIAGNOSTICS.some(entry => entry.file === label && text === entry.text)) continue;
      for (const rule of rules) if ((shown && rule === SAFE ? SHOWN_SAFE : rule).pattern.test(text)) found.push(`${label}:${line}: ${rule.name}: ${text.trim().slice(0, 120)}`);
    }
  }
  return found;
}

function catalogueHits(file: string, rules: Rule[], priceKeys?: Set<string>): string[] {
  const catalogue = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const warnings = PAYMENT_WARNINGS.get(rel(file));
  const found: string[] = [];
  for (const [key, value] of Object.entries(catalogue)) {
    if (typeof value !== "string") continue;
    for (const rule of rules) {
      if (rule === PRICE && (priceKeys?.has(key) || warnings?.get(key) === value)) continue;
      if (rule.pattern.test(value)) found.push(`${rel(file)}: ${key}: ${rule.name}`);
    }
  }
  return found;
}

/** Every message in an extension's `_locales/<lang>/messages.json` that breaks a rule. Descriptions are notes for translators, never shown, so they are not scanned. */
export function extensionMessageHits(dir: string, rules: Rule[]): string[] {
  const found: string[] = [];
  const base = join(dir, "_locales");
  if (!existsSync(base)) return found;
  for (const lang of readdirSync(base).sort()) {
    const file = join(base, lang, "messages.json");
    if (!existsSync(file)) continue;
    const catalogue = JSON.parse(readFileSync(file, "utf8")) as Record<string, { message?: string }>;
    for (const [key, entry] of Object.entries(catalogue))
      for (const rule of rules) if (typeof entry?.message === "string" && rule.pattern.test(entry.message)) found.push(`${lang}/messages.json: ${key}: ${rule.name}`);
  }
  return found;
}

// Copy another lane owns and is changing now. Each entry is exact, so the
// string it names is still caught the moment it changes, and each one goes
// when that lane lands.
const PENDING: Array<{ file: string; text: string; why: string }> = [
];

// Server files whose strings are instructions to a bot or a model, never
// shown in the window. Each needs its reason.
const MODEL_FACING: Record<string, string> = {
  "server/skill-guard/spector-patterns.generated.ts": "generated scanner patterns, matched against skill text",
  "shared/help-index.ts": "generated from apps/docs; its copy is fixed at the docs source",
  "shared/announcements.ts": "the announcement copy check names the words it refuses",
  "shared/intake-matches.ts": "keywords matched against what the owner types",
  "shared/public-suffix-snapshot.ts": "generated Public Suffix List data (domain names such as safety.aero), matched against hostnames and never shown",
  "server/bot-shapes.ts": "a bot's system prompt",
  "server/channels/signal/windows-security-session.ts": "the source of a worker script (WORKER template), run and never shown",
  "server/drivers/pi-wipe-check.generated.mjs": "generated delete-check tables (the typographic dashes a shell reads as '-'), matched against a command and never shown",
  "server/wipe/preflight.mjs": "release proof script: git's own safe.directory setting, written to a scratch config and never shown",
  "server/wipe/red/run-red.mjs": "release proof script: git's own safe.directory setting, written to a scratch config and never shown",
  "server/wipe-proof/fixture-tool.mjs": "proof fixture tool: its stderr is read by the proof harness, never by a person in the app",
  "server/wipe-proof/windows/driver.mjs": "proof driver: PowerShell source it runs, never shown",
  "server/email/exec-spec/restore/checker.ts": "model checker for the restore spec: `safety` is a violation kind, compared and never shown",
  "server/section-context.ts": "a bot's system prompt",
  "server/installed-playbooks.ts": "a bot's system prompt",
  "server/computer-proxy.ts": "computer tool descriptions a model reads",
  "server/drivers/agents-proxy.ts": "bot tool descriptions a model reads",
  "server/desktop-policy.ts": "route purposes for the audit log",
  "server/shell/pwsh.ts": "PowerShell tokenizer tables (the typographic dashes PowerShell reads as '-'), matched against a command and never shown",
  "server/memory/wasm-parity-corpus.ts": "fixed inputs the local model embeds for the WebAssembly parity check, pinned by stored native vectors (testdata/wasm-native-reference.json); never shown",
};

// Single strings a model reads, in files that also hold copy.
const MODEL_FACING_TEXT: Array<{ file: string; starts: string }> = [
  { file: "server/drivers/acp/core.ts", starts: "The user denied this operation." },
];

// Frozen schema diagnostics and codes, never displayed. Each exception is
// exact (file and text) and never applies to JSX copy.
// 1.0.28: two fixed codes the code only compares, never displayed.
const INTERNAL_SCHEMA_DIAGNOSTICS: Array<{ file: string; text: string }> = [
  { file: "server/drivers/openai-chat-protocol.ts", text: "safety" }, // a provider's own word for an answer its filter ended
  { file: "shared/rings-manifest.mjs", text: "kill-safety" }, // a reason code in the signed release manifest
];

// Desktop files whose strings never reach a person: a model reads them, or
// they are storage keys and reason codes. Each needs its reason.
const DESKTOP_NOT_COPY: Record<string, string> = {
  "electron/browser-surface.cjs": "built-in browser tool results a model reads",
  "electron/browser-host.cjs": "built-in browser tool results a model reads",
  "electron/browser-snapshot.cjs": "page snapshots a model reads",
  "electron/flux-composio-token.mjs": "credential storage key names",
  "electron/managed-composio.mjs": "credential storage key names and broker wiring",
  "electron/capabilities.cjs": "capability reason codes; the window words them",
  "electron/ipc-channel-classes.mjs": "IPC channel class names (cloud-safe), never shown to a person",
};

// Companion files whose strings never reach a person. Each needs its reason.
const COMPANION_NOT_COPY: Record<string, string> = {};

/** Text in a static HTML page: markup, comments and scripts stripped. */
export function htmlText(source: string): string[] {
  return source.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .split(/<[^>]+>/).map(part => part.replace(/\s+/g, " ").trim()).filter(Boolean);
}
function htmlFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) { if (!["fixtures", "node_modules", "vendor", "resources"].includes(entry)) htmlFiles(full, out); continue; }
    if (entry.endsWith(".html")) out.push(full);
  }
  return out;
}

// Backup and restore copy has rules of its own (0.1.60 customer pass): no talk
// of what a storage provider may charge, none of the tools' names or internal
// words, and never a raw error code in brackets.
const BACKUP_COPY_FILES = ["src/components/BackupSettings.tsx", "src/components/BackupRemoteSettings.tsx", "src/components/backups-section-ui.ts", "src/components/backup-schedule-ui.ts",
  "src/components/FirstRunBackupsRow.tsx", "shared/backup-capture-failure.mjs", "electron/installation-recovery-window.mjs", "electron/recovery/renderer.js", "electron/recovery/messages.js"];
const BACKUP_RULES: Rule[] = [
  { name: "provider charges", pattern: /\b(?:charges?|charged|pricing|price|fees?|billing)\b/i },
  { name: "backup tool jargon", pattern: /age-keygen|\bage recovery key\b|native age|\bfidelity\b|application-data|\brestic\b|ownership record/i },
  { name: "a raw error code", pattern: /\([A-Z][A-Z0-9]*_[A-Z0-9_]+\)/ },
];

// A lower-case word with no spaces (a schema value or a file name) is not a
// sentence anyone reads.
const sentence = (rule: Rule): Rule => ({ name: rule.name, pattern: { test: (text: string) => !/^[a-z0-9._-]+$/.test(text.trim()) && rule.pattern.test(text) } as RegExp });
const BACKUP_WORDS = BACKUP_RULES.map(sentence);

// Price talk. The product never sells on price or mentions it. "free" is
// counted only in its price sense: to free memory, free disk space, a free
// slot and "free of" are other words.
// 0.1.60 Linux D13 added the phrasings the first rule let through: "Charges
// go to that connection's account", "testing a model costs nothing" and
// "may require a paid licence".
// 0.1.60 audit C2 added what that still let through: "may incur usage
// charges", "bills the Flux key", "to keep the cost down", "what a turn
// costs" and "asks before it spends". ("In charge" and a spending limit the
// person sets are other words.)
const PRICE: Rule = { name: "price talk", pattern: /\b(?:prices?|priced|pricing|cheap(?:er|est|ly)?|discount(?:s|ed)?|paid|charges? go|costs? (?:nothing|money))\b|\bat no cost\b|\bfree\b(?! (?:slot|memory|disk|space|some (?:disk )?space\b|up\b|of\b|text\b|-text\b))|\bincur\w*|\bcharges\b|\bbill(?:s|ed)\b|\bspends?\b(?!-)|\bcosts? down\b|\bwhat (?:a|an|each|the) \w+ costs\b/i };
// An engine's raw error text: an HTTP status or a provider's error type.
const RAW_ERROR: Rule = { name: "a raw error code", pattern: /\bstatus [45]\d\d\b|\bapi_error\b|\bHTTP [45]\d\d\b/ };

// Price wording that shipped before this rule, each exact, each waiting on
// the owner's word (listed in the 0.1.60 fix2-ui report). A new or changed
// string is caught.
const PRICE_KNOWN: Array<{ file: string; text: string; why: string }> = [
  // MAIN RULING INT-CONFLICT-DEFAULT 10ebc7cfb31c / dc1038b388: the reviewed limit editor uses this exact internal action route, never displayed as copy.
  { file: "src/components/SpendLimitCard.tsx", text: "/api/spend/limit", why: "limit owner-action route, never shown" },
  // MAIN RULING INT-CONFLICT-DEFAULT 10ebc7cfb31c / dc1038b388: exact internal pause routes/row id from the reviewed pause renderer are never displayed as copy.
  { file: "src/components/LimitNotices.tsx", text: "/api/spend/warnings", why: "limit warning route, never shown" },
  { file: "src/components/LimitWarningSettings.tsx", text: "/api/spend/warnings", why: "limit warning route, never shown" },
  { file: "src/components/SpendPauseCard.tsx", text: "/api/spend/notice/dismiss", why: "pause owner-action route, never shown" },
  { file: "src/components/SpendPauseCard.tsx", text: "/api/spend/check", why: "pause owner-action route, never shown" },
  { file: "src/components/today/MonthCard.tsx", text: "spend:paused", why: "pause Needs you row id, never shown" },
  { file: "src/lib/model-metadata.ts", text: "Price varies by route", why: "model catalogue pricing column" },
  // Public provider pricing-page URLs cited as the source of a Gemini 4 rate; a link in the model catalogue pricing column, not our own price talk.
  { file: "src/lib/model-metadata.ts", text: "https://aistudio.google.com/docs/pricing#", why: "public provider pricing-page citation in the model catalogue pricing column" },
  { file: "src/lib/model-metadata.ts", text: "https://cloud.google.com/model-garden/pricing?hl=en_GB", why: "public provider pricing-page citation in the model catalogue pricing column" },
  { file: "src/lib/provider-model-picker-dialog.ts", text: "Price unavailable", why: "model catalogue pricing column" },
  { file: "src/lib/usage-report.ts", text: "equivalent: on your subscription, not billed", why: "Usage page cost column caption, left for the owner in 0.1.60 fix3" },
  { file: "src/lib/usage-report.ts", text: "billed to your API key", why: "Usage page cost column caption, left for the owner in 0.1.60 fix3" },
  { file: "src/components/BrowserActivityLog.tsx", text: "free", why: "the activity log's internal decision key `free` means no approval was needed; the owner sees \"no approval needed\", never a price" },
  { file: "src/components/BrowserActivityLog.tsx", text: "browserExt.decision.free", why: "the activity log's internal decision key `free` means no approval was needed; the owner sees \"no approval needed\", never a price" },
  { file: "src/components/ImageSettings.tsx", text: "imageSettings.rule.free", why: "the words' key for a model with free-form sizes, never shown" },
  { file: "src/lib/outside-note.ts", text: "I couldn't verify owner authority for this payment. Nothing was paid. Ask again in a new chat.", why: "the server's exact line for a payment that did not happen, matched to translate it" },
  { file: "src/components/today/MonthCard.tsx", text: "/api/spend", why: "the meter's route path, never shown" },
  { file: "src/components/today/MonthCard.tsx", text: "spend:", why: "the Needs you row id, never shown" },
  { file: "src/lib/settings-search.ts", text: "spend", why: "a search synonym the ranker matches against what a person types (cost, spend, usage), never shown (SETTINGS-SEARCH-RANKER-1019 R2)" },
];
// 1.0.12: providerError.payment.summary no longer names HTTP 402 (the code sits in the card's details fold).
// VOICE-402-CALL rev 4.1 §6.3 explicitly requires this billing boundary.
// locale-copy.test.ts pins the exact approved sentence.
// 1.0.28: the star ask's lines are the owner's own words (scripts/copy-lint.mjs PRICE_APPROVED_KEYS). payNewChat reports a payment that did not
// happen, in the server's exact words; signInResumePlan says why a message was not sent again. Both passed the independent copy reviews of
// 2026-12-19 (train5-payment-hint) and 2026-12-27 (workspace-guidance).
const PRICE_KNOWN_KEYS = new Set<string>(["settings.fluxSpendLimits", ...PRICE_APPROVED_KEYS, "noLimits.v1.payNewChat", "memoryRecall.signInResumePlan"]);
// UX-L2C monthly meter (1.0.19): the feature is Flux's own billed figure against the owner's limit, so these lines name
// what Flux billed. Copy per designs/UX-L2C-METER-FLUX-1018.md, MurageMain 11-04. Each key is exact; a new one is caught.
// MAIN RULING INT-CONFLICT-DEFAULT 10ebc7cfb31c / dc1038b388: the pause renderer's independent 2386b0e417fb copy review approves these exact account-meter explanations; all other copy and negative fixtures stay scanned.
const PRICE_KNOWN_UX_KEYS = new Set<string>(["ux.l2c.month.billed", "ux.l2c.month.ofLimit", "ux.l2c.usage.subtitle", "ux.l2c.pause.promise", "ux.l2c.pause.accountBilled", "ux.l2c.pause.accountOfLimit"]);

// Payment warnings are approved only in their reviewed catalogue, language and wording.
const PAYMENT_WARNINGS = new Map<string, Map<string, string>>();
for (const [key, file, review] of [
  ["settings.images.mayDiffer", "en.json", "2026-12-29-folder-picture-notices-12eab14cbbe6"],
  ["signInWindow.billing", "en.json", "2026-12-29-desktop-signin-window-cdff9f381ac6"],
  ["ux.face-picker.bills", "en-ux/face-picker.json", "2026-12-28-facelift-copy-38912cf6ce80"],
  ["ux.l2a.today.runCost.api", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.paidDay", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.apiMixed", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.notInTotal", "en.json", "2026-12-30-routine-cost-total-1029-9afe57907bbe"],
  ["ux.l2a.today.runCost.notInTotalOne", "en.json", "2026-12-30-routine-cost-total-1029-9afe57907bbe"],
  ["ux.l2a.today.runCost.partlyInTotal", "en.json", "2026-12-30-routine-cost-partly-1029-22e02ed9813b"],
  ["ux.l2a.today.runCost.partlyInTotalOne", "en.json", "2026-12-30-routine-cost-partly-1029-22e02ed9813b"],
  ["ux.l2a.today.runCost.cannotTell", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.apiUnknown", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.apiPrice", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.paid", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.compare", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.explainApi", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["ux.l2a.today.runCost.explainExtra", "en.json", "2026-12-30-routine-cost-1029-363917ac8548"],
  ["slik.limitHeld", "en.json", "2026-12-29-waitlimit-1029-ba06a6de7f9b"],
]) {
  const { strings } = JSON.parse(readFileSync(join(ROOT, "src/locales/copy-lint/reviews", review + ".json"), "utf8"));
  for (const locale of ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"]) {
    const entry = strings[locale + ":" + key];
    if (entry.verdict !== "pass") throw new Error("Unreviewed payment warning: " + key);
    const path = "src/locales/" + (locale === "en" ? file : locale + ".json");
    const approved = PAYMENT_WARNINGS.get(path) ?? new Map<string, string>();
    approved.set(key, entry.text);
    PAYMENT_WARNINGS.set(path, approved);
  }
}

describe("product copy rules", () => {
  it("the desktop app's own windows and dialogs show no em dash, no safe and never the connection service's name", () => {
    expect(hits(walk(join(ROOT, "electron")), RULES, DESKTOP_NOT_COPY)).toEqual([]);
    const found: string[] = [];
    for (const file of htmlFiles(join(ROOT, "electron"))) for (const text of htmlText(readFileSync(file, "utf8")))
      for (const rule of RULES) if (rule.pattern.test(text)) found.push(`${rel(file)}: ${rule.name}: ${text.slice(0, 120)}`);
    expect(found).toEqual([]);
  });

  // 0.1.61 G5: Murage for Chrome's side panel and service worker are read by
  // the person too. The extension arrives with its own lane; until then there
  // is nothing to scan.
  it("Murage for Chrome shows no em dash, no safe and never the connection service's name", () => {
    const dir = join(ROOT, "extensions/murage-browser");
    if (!existsSync(dir)) return;
    const ignore = (file: string) => file.includes("/store-assets/");
    expect(hits(walk(dir).filter(file => !ignore(file)), RULES)).toEqual([]);
    const found: string[] = [];
    for (const file of htmlFiles(dir).filter(file => !ignore(file))) for (const text of htmlText(readFileSync(file, "utf8")))
      for (const rule of RULES) if (rule.pattern.test(text)) found.push(`${file.slice(ROOT.length)}: ${rule.name}: ${text.slice(0, 120)}`);
    expect(found).toEqual([]);
  });

  it("backup and restore copy never talks price, tool names or raw error codes", () => {
    expect(hits(BACKUP_COPY_FILES.map(name => join(ROOT, name)), BACKUP_WORDS)).toEqual([]);
    const found: string[] = [];
    for (const text of htmlText(readFileSync(join(ROOT, "electron/recovery/index.html"), "utf8")))
      for (const rule of [...RULES, ...BACKUP_RULES]) if (rule.pattern.test(text)) found.push(`recovery/index.html: ${rule.name}: ${text.slice(0, 120)}`);
    expect(found).toEqual([]);
  });

  it("the backup dialogs in the desktop's main process follow the backup rules too", () => {
    const main = copyStrings("electron/main.mjs", readFileSync(join(ROOT, "electron/main.mjs"), "utf8"));
    const backup = main.filter(entry => /backup|recovery key|off-site|restore|Backup mode/i.test(entry.text));
    expect(backup.length).toBeGreaterThan(5);
    const found = backup.flatMap(entry => [...RULES, ...BACKUP_WORDS].filter(rule => rule.pattern.test(entry.text)).map(rule => `electron/main.mjs:${entry.line}: ${rule.name}: ${entry.text.slice(0, 120)}`));
    expect(found).toEqual([]);
  });

  it("the renderer shows no em dash, no safe and never the connection service's name", () => {
    expect(hits(walk(join(ROOT, "src")), RULES)).toEqual([]);
  });

  it("the browser extension follows the same visible copy rules", () => {
    const files: string[] = [];
    const collect = (directory: string) => {
      for (const entry of readdirSync(directory)) {
        const full = join(directory, entry);
        if (statSync(full).isDirectory()) collect(full);
        else if (/\.(?:mjs|js|ts|html|json)$/.test(entry)) files.push(full);
      }
    };
    collect(join(ROOT, "extensions/murage-browser"));
    const scripts = files.filter(file => /\.(?:mjs|js|ts)$/.test(file));
    const markupHits = files.filter(file => /\.(?:html|json)$/.test(file)).flatMap(file => {
      const source = readFileSync(file, "utf8").replace(/<!--[\s\S]*?-->/g, "");
      return RULES.filter(rule => rule.pattern.test(source)).map(rule => `${file.slice(ROOT.length)}: ${rule.name}`);
    });
    expect([...hits(scripts, RULES), ...markupHits]).toEqual([]);
  });

  // 0.1.62 T09: Murage for Chrome's own catalogues (_locales), side panel and
  // page overlay are read by the person: same rules, price talk included.
  it("the extension's message catalogues, side panel and overlay follow the copy rules, price talk included", () => {
    const dir = join(ROOT, "extensions/murage-browser");
    expect(extensionMessageHits(dir, [...RULES, PRICE]).length).toBe(0);
    expect(extensionMessageHits(dir, [...RULES, PRICE])).toEqual([]);
    const shown = [join(dir, "presence.mjs"), ...readdirSync(join(dir, "sidepanel")).filter(name => /\.(?:js|mjs)$/.test(name)).map(name => join(dir, "sidepanel", name))];
    expect(hits(shown, [PRICE])).toEqual([]);
    const found: string[] = [];
    for (const text of htmlText(readFileSync(join(dir, "sidepanel/index.html"), "utf8"))) if (PRICE.pattern.test(text)) found.push(text);
    expect(found).toEqual([]);
  });

  it("the extension catalogue scan reaches a bad string in a _locales fixture", () => {
    const root = mkdtempSync(join(tmpdir(), "murage-ext-copy-"));
    try {
      mkdirSync(join(root, "_locales/en"), { recursive: true });
      mkdirSync(join(root, "_locales/de"), { recursive: true });
      writeFileSync(join(root, "_locales/en/messages.json"), JSON.stringify({ ok: { message: "Pause" }, dash: { message: "Working — now" }, secure: { message: "Keep it safe" }, svc: { message: "Connect with Composio" }, cost: { message: "Only a low price" }, nested: { description: "ignored note", message: "Fine" } }));
      writeFileSync(join(root, "_locales/de/messages.json"), JSON.stringify({ dash: { message: "Arbeitet \u2014 jetzt" } }));
      const found = extensionMessageHits(root, [...RULES, PRICE]);
      expect(found.length).toBe(5);
      expect(found.join("\n")).toMatch(/en\/messages\.json: dash: an em dash/);
      expect(found.join("\n")).toMatch(/en\/messages\.json: secure: safe, safely/);
      expect(found.join("\n")).toMatch(/en\/messages\.json: svc: the connection service/);
      expect(found.join("\n")).toMatch(/en\/messages\.json: cost: price talk/);
      expect(found.join("\n")).toMatch(/de\/messages\.json: dash: an em dash/);
    } finally {
      removeTempDirSync(root);
    }
  });

  it("no translated catalogue does either", () => {
    const dir = join(ROOT, "src/locales");
    const fragments = join(dir, "en-ux");
    const found = [
      ...readdirSync(dir).filter(name => name.endsWith(".json")).flatMap(name => catalogueHits(join(dir, name), RULES)),
      // 1.0.12 to 1.0.14: the UX lanes' English fragments are part of the English pack
      ...readdirSync(fragments).filter(name => name.endsWith(".json")).flatMap(name => catalogueHits(join(fragments, name), RULES)),
      // and the help panel's words for each screen, which ride the help chunk
      ...catalogueHits(join(dir, "en-help/screens.json"), RULES),
    ];
    // The English keys the owner approved word for word (scripts/copy-lint.mjs, SEAN-YES H130w) may hold that one word; every other rule still reads them.
    const approved = new Set([...SAFE_APPROVED_KEYS].map(key => `src/locales/en.json: ${key}: ${SAFE.name}`));
    expect(found.filter(hit => !approved.has(hit))).toEqual([]);
  });

  // 0.1.60 audit M1: every pairing refusal reached the phone's sign-in page
  // with an em dash, and neither the phone's door nor the headless installer
  // was scanned. The companion's console output is its log (not scanned);
  // the installer is a command-line tool, so its console output is copy.
  it("the phone's door and the headless installer show no em dash and no safe", () => {
    expect(hits(walk(join(ROOT, "companion/src")), [EM_DASH, SAFE], COMPANION_NOT_COPY)).toEqual([]);
    expect(hits(walk(join(ROOT, "installer")).filter(file => !rel(file).includes("/test/")), [EM_DASH, SAFE], {}, { terminal: true })).toEqual([]);
  });

  it("the server hands the window no em dash and no safe", () => {
    const files = [...walk(join(ROOT, "server")), ...walk(join(ROOT, "shared"))];
    expect(hits(files, [EM_DASH, SAFE], MODEL_FACING)).toEqual([]);
  });

  it("checks visible bills and other price words but reads the picker’s bills lookup from its catalogue", () => {
    const picker = join(ROOT, "src/components/ModelPickerDialog.tsx");
    const sample = 'word("bills", { name }); word("price"); <p>bills</p>; word("bills", { name: "HTTP 500" });';
    const text = copyStrings(picker, sample).map(entry => entry.text);
    expect(text.filter(value => PRICE.pattern.test(value))).toEqual(["price", "bills", "bills"]);
    expect(text.filter(value => RAW_ERROR.pattern.test(value))).toEqual(["HTTP 500"]);
    expect(copyStrings("other.tsx", 'word("bills", { name })').map(entry => entry.text)).toEqual(["bills"]);
  });

  it("distinguishes setup navigation from visible prices and message text", () => {
    const start = join(ROOT, "src/components/EmberStart.tsx");
    const card = join(ROOT, "src/components/StartConnectCard.tsx");
    const prices = (file: string, sample: string) => copyStrings(file, sample).map(entry => entry.text).filter(text => PRICE.pattern.test(text));
    expect(prices(start, 'finish("paid"); startConnect({}, ok ? "paid" : "ready");')).toEqual([]);
    expect(prices(card, 'move("paid"); move(ok ? "flux" : "paid");')).toEqual([]);
    expect(prices(start, 'startConnect({ text: "paid" }, "ready");')).toEqual(["paid"]);
    expect(prices(card, '<p>paid</p>; move("price");')).toEqual(["paid", "price"]);
    expect(prices("other.tsx", 'move("paid");')).toEqual(["paid"]);
  });

  it("shows each payment warning exactly as reviewed in every language, without raw errors", () => {
    for (const [file, warnings] of PAYMENT_WARNINGS) {
      const catalogue = JSON.parse(readFileSync(join(ROOT, file), "utf8"));
      for (const [key, text] of warnings) {
        expect(catalogue[key], file + ": " + key).toBe(text);
        expect(text).not.toMatch(RAW_ERROR.pattern);
      }
    }
  });

  it("price exceptions still report raw errors in every approved catalogue entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "catalogue-"));
    try {
      const file = join(dir, "en.json");
      for (const keys of [PRICE_KNOWN_KEYS, PRICE_KNOWN_UX_KEYS]) {
        writeFileSync(file, JSON.stringify(Object.fromEntries([...keys].map(key => [key, "Price unavailable (HTTP 500)"]))));
        expect.soft(catalogueHits(file, [PRICE, RAW_ERROR], keys)).toEqual([...keys].map(key => `${rel(file)}: ${key}: a raw error code`));
      }
    } finally { removeTempDirSync(dir); }
  });

  it("the renderer never talks price and shows no raw error code, beyond the reviewed exceptions", () => {
    const allowText = (entries: Array<{ file: string; text: string }>) => (found: string) =>
      !entries.some(entry => found.startsWith(`${entry.file}:`) && found.endsWith(`: ${entry.text.trim().slice(0, 120)}`));
    const found = hits(walk(join(ROOT, "src")), [PRICE, RAW_ERROR]).filter(allowText(PRICE_KNOWN));
    const dir = join(ROOT, "src/locales");
    const fragments = readdirSync(join(dir, "en-ux")).filter(name => name.endsWith(".json")).flatMap(name => catalogueHits(join(dir, "en-ux", name), [PRICE, RAW_ERROR], PRICE_KNOWN_UX_KEYS));
    expect([...found, ...catalogueHits(join(dir, "en.json"), [PRICE, RAW_ERROR], PRICE_KNOWN_KEYS), ...fragments, ...catalogueHits(join(dir, "en-help/screens.json"), [PRICE, RAW_ERROR])]).toEqual([]);
  });

  it("the price and raw-error rules catch what the 0.1.60 Mac pass found, and not the other senses of free", () => {
    for (const text of ["in a container on this machine, free and separate from your own desktop.", "Only engines that report a price show one.", "Cheaper models", "error: API error (status 429 Too Many Requests): api_error: Available credit is low",
      // 0.1.60 Linux D13
      "Images use Flux. Charges go to that connection’s account.", "Nothing here is sent to a cloud provider, and testing a model costs nothing.", "Docker Desktop may require a paid licence", "Free search: Parallel, then DuckDuckGo", "{count} free runs left today.", "Free some credits with Flux.",
      // 0.1.60 audit C2
      "Its model may incur usage charges; no skill is activated by this action.", "Uses your existing key and may incur model charges.", "It bills the Flux key saved in Settings.",
      "One low quality square draft, to keep the cost down. OpenAI bills your own API account.", "Flux Router picks a model for each turn, so what a turn costs depends on which one runs.",
      "API usage is billed to that provider account", "image generation still asks before it spends.", "Search queries are sent to the selected third-party provider and may incur separate charges."])
      expect([PRICE, RAW_ERROR].some(rule => rule.pattern.test(text)), text).toBe(true);
    for (const text of ["This page was paused to free memory.", "Check free disk space.", "Waiting for a free slot", "free up space", "Free some space, then restart Murage.", "Free some disk space to make changes again.", "free of secrets", "Waiting for a slot", "HTTP headers", "On email you stay in charge.", "Your spending limit requires reliable cost information before this check can run."])
      expect([PRICE, RAW_ERROR].some(rule => rule.pattern.test(text)), text).toBe(false);
  });

  it("a one-line preview of a failed turn goes through the plain-sentence mapping, never the raw name", () => {
    // Since the 1.0.2 sidebar redesign the server ships a structured SidebarLine (shared/sidebar-line.ts: the tool's name cut to 160
    // code points plus `blocked`, read from the error details on the server) and the renderer reads it in one place, activityLineText.
    // The rule is unchanged: the raw name is only the last fallback, after the plain-sentence mapping, and no row reads the name directly.
    const sidebar = readFileSync(join(ROOT, "src/components/Sidebar.tsx"), "utf8");
    const fallbacks = sidebar.match(/[^\n]*\?\? (?:last\.)?tool\.name\b[^\n]*/g) ?? [];
    expect(fallbacks.length).toBeGreaterThan(0);
    for (const line of fallbacks) expect(line, line.trim()).toMatch(/errorPreview\((?:last\.)?tool\) \?\? (?:last\.)?tool\.name\b/);
    expect(sidebar).not.toMatch(/last\.tool\.name/);
    const readings = sidebar.match(/last\.kind === "activity" && last\.tool[^\n]*\n?[^\n]*/g) ?? [];
    expect(readings.length).toBeGreaterThan(0);
    for (const reading of readings) expect(reading, reading.trim()).toContain("activityLineText(last.tool)");
    const line = readFileSync(join(ROOT, "shared/sidebar-line.ts"), "utf8");
    expect(line).toContain("tool.blocked = true");
    expect(line).not.toMatch(/line\.text = [^\n]*tool/);
  });

  it("the safe rule holds unsafe in a sentence, and not a status code or a CSP keyword", () => {
    for (const text of ["The file location is unsafe or changed.", "Unsafe package bot addition", "unsafe support file", "The companion origin directory is unsafe", "Keep it safe", "This is an unsafe-looking file.", "This file is UNSAFE.", "This is SAFE.", "motion-safe:transition-none Keep it safe."])
      expect(SAFE.pattern.test(text), text).toBe(true);
    for (const text of ["unsafe", "unsafe-driver-owner", "style-src 'self' 'unsafe-inline'", "pb-[env(safe-area-inset-bottom)]", "motion-safe:active:before:scale-[calc(1/.98)]"])
      expect(SAFE.pattern.test(text), text).toBe(false);
  });

  it("reads literals and JSX text, never comments", () => {
    const found = copyStrings("x.tsx", '// a comment — here\nconst a = "one — two";\nconst b = <p className="pb-[env(safe-area-inset-bottom)]">Keep it safe</p>;');
    expect(found.map(entry => entry.text.trim())).toEqual(["one — two", "Keep it safe"]);
    // audit round 3 (Astra r2 L6): a one-word label on screen is not a code
    expect(copyStrings("y.tsx", 'const a = <p title="unsafe">unsafe</p>; const b = "unsafe";').map(entry => entry.shown ?? false)).toEqual([true, true, false]);
    expect(copyStrings("z.tsx", 'const a = <p title={"unsafe"}>{"unsafe"}</p>;').map(entry => entry.shown ?? false)).toEqual([true, true]);
    // audit round 4 (Astra r4 L2): a branch of a condition inside JSX is on screen too; a call's argument is not (a compared code is not read at all)
    expect(copyStrings("w.tsx", 'const a = <p title={on ? "unsafe" : ("ready")}>{on && "unsafe"}{mode === "unsafe" ? label("unsafe") : null}</p>;').map(entry => [entry.text, entry.shown ?? false]))
      .toEqual([["unsafe", true], ["ready", true], ["unsafe", true], ["unsafe", false]]);
    // audit round 5 (Kimi L1): a template shown in JSX is on screen too
    expect(copyStrings("t.tsx", 'const a = <p>{`unsafe ${kind}`}</p>; const b = `unsafe ${kind}`;').map(entry => entry.shown ?? false)).toEqual([true, false]);
  });
});
