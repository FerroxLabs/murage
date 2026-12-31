// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { StepDetail, StepLabel } from "../shared/step-detail.ts";
import { untouched } from "./step-detail-fields.ts";

const simple = new Map<string, StepLabel["action"]>([
  ["ls", "list"], ["dir", "list"], ["tree", "list"], ["find", "find"], ["fd", "find"],
  ["pytest", "test"], ["vitest", "test"], ["jest", "test"], ["wget", "download"],
  ["cp", "copy"], ["copy", "copy"], ["mv", "move"], ["move", "move"], ["mkdir", "mkdir"], ["wc", "count"],
]);
const pathWord = /^\/?(?:[\w.-]+\/)*[\w.-]+$/;
const fileWord = /\.[a-zA-Z0-9]{1,10}$/;
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Display only. Recognise literal shapes, never expand a shell word or copy an arbitrary argument. */
function commandLabel(command: string, detail: StepDetail): StepLabel | undefined {
  const shell = /^(?:\/[^\s'"]+\/)?(?:bash|zsh|sh) -l?c (['"])([^'"\n]+)\1$/.exec(command);
  const line = (shell?.[2] ?? command).trim();
  // Split shell operators before taking a basename. An assignment or URL is never a program path.
  const assigned = /^(?:[A-Za-z_]\w*=(?:[\w.\/-]*|"[^"\\$`\n]*"|'[^'\n]*')\s+)+/.exec(line);
  const first = line.slice(assigned?.[0].length ?? 0).split(/[\s|;&<>]/, 1)[0]!.replaceAll("\\", "/");
  if (!/^(?:[a-z]:)?[\p{L}\d_.+\/-]+$/iu.test(first)) return;
  const name = baseOf(first);
  if (!name || name.startsWith("-")) return;
  const fallback: StepLabel = { action: "program", text: name };
  if (assigned || /[\p{Cc}\p{Cf}=$`?@#<>;&]|(?:^|\s)(?:-H|--header|--password|-u|--user)\b/u.test(line)) return fallback;
  if (line.includes("|")) {
    const parts = line.split("|");
    return parts.every(part => /^\s*[\w.-]+(?:\s+[\w.\/-]+)*\s*$/.test(part))
      ? { action: "pipeline", text: name, n: parts.length - 1 } : fallback;
  }
  const cmd = name.toLowerCase().replace(/\.exe$/, "");
  const args = line.split(/\s+/).slice(1);
  const [verb, next] = args;
  if (/\.(?:sh|bash|zsh|ps1|py|rb|js|mjs)$/i.test(name)) return { action: "script", text: name };
  if (/^(?:bash|sh|zsh|python3?|node|ruby)$/.test(cmd) && verb && pathWord.test(verb) && /\.(?:sh|bash|zsh|py|rb|js|mjs)$/.test(verb) && !verb.startsWith("-")) return { action: "script", text: baseOf(verb) };
  if (/^(?:npm|pnpm|yarn|bun|pip3?|uv|cargo|go)$/.test(cmd)) {
    const op = verb === "run" || verb === "pip" ? next : verb;
    if (op && ["install", "i", "ci", "add"].includes(op)) return { action: "install" };
    if (op === "test" || op === "build") return { action: op };
    if (op === "dev" || op === "start") return { action: "start", hint: [cmd, verb, ...(verb === "run" ? [op] : [])].join(" ") };
  }
  if (cmd === "git" && (verb === "status" || verb === "diff")) return { action: "changes" };
  if (cmd === "git" && verb === "log") return { action: "history" };
  if (cmd === "curl" && verb && args.length === 1) {
    const host = /^(?:https?:\/\/)?((?:localhost|127\.0\.0\.1)(?::\d{1,5})?)(?:\/[^\s]*)?$/.exec(verb)?.[1];
    if (host) return { action: "request", text: host };
  }
  if (/^(?:grep|rg|fgrep|egrep)$/.test(cmd)) {
    while (args.length && /^-[inrshIFw]+$/.test(args[0]!)) args.shift();
    const pattern = args.shift();
    if (!pattern || pattern.startsWith("-") || !/^(?:[\w.-]+|"[\w.-]+"|'[\w.-]+')$/.test(pattern)) return fallback;
    if (!args.length) return { action: "search" };
    if (!args.every(path => pathWord.test(path) && fileWord.test(path) && !path.startsWith("-"))) return fallback;
    if (args.length > 1) return { action: "searchFiles", n: args.length };
    const result = detail.result;
    return { action: "searchFile", text: baseOf(args[0]!), ...(result?.text && !result.left ? { lines: result.text.split("\n").length } : {}) };
  }
  if (/^(?:cat|head|tail|less|type)$/.test(cmd) && verb && args.length === 1 && pathWord.test(verb) && fileWord.test(verb) && !verb.startsWith("-")) {
    return { action: "read", text: baseOf(verb), folder: folderOf(verb) || undefined };
  }
  if (/^(?:rm|del|unlink)$/.test(cmd) && args.length && args.every(path => pathWord.test(path) && !path.startsWith("-"))) {
    const folder = folderOf(verb!);
    return { action: args.length === 1 ? "delete" : "deleteFiles", n: args.length, folder: folder && args.every(path => folderOf(path) === folder) ? folder : undefined };
  }
  const action = simple.get(cmd);
  return action ? { action } : fallback;
}

export function stepLabel(detail: StepDetail): StepLabel | undefined {
  if (detail.purpose) return { action: "purpose", text: detail.purpose };
  const { kind } = detail;
  const field = detail.request.find(one => one.label === (kind === "command" ? "command" : "file"))?.value;
  if (!field) return;
  let label: StepLabel | undefined;
  if (kind === "command") label = commandLabel(field.text.trim(), detail);
  else if (kind === "read" || kind === "write" || kind === "edit") {
    const path = field.text.replaceAll("\\", "/");
    if (field.left || /[\p{Cc}\p{Cf}\u2028\u2029?]|:\/\//u.test(path) || !baseOf(path)) return;
    label = { action: kind, text: baseOf(path), folder: folderOf(path) || undefined };
  }
  return label && [label.text, label.folder].every(part => !part || untouched(part)) ? label : undefined;
}
