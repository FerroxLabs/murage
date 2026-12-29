// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What an approval asks for, in plain words.
//
// The card's text (`subtitle`) is what the engine sent: a tool's whole input
// as JSON, a shell line, or a list of paths. That stays on the card, exactly
// as sent, behind "Show details". This file reads it and says the action the
// way a person would ("use Gmail to send email", "change notes.md", "hand a
// task to another bot") with the few facts an owner decides on (who it goes
// to, which file, which site) as short lines underneath.
//
// It reads only what is already on the card, so the approval digest that
// binds an Allow to the card on screen is unchanged. It never makes an action
// sound safer than it is: a shell line is called "read …" only when the strict
// read-only parser (shared/readonly-shell.ts) accepts all of it, and anything
// it does not recognise is "run a command on your computer" or "use a tool".
// Copy rules: plain words, no dashes as punctuation, never the name of the
// connection service behind connected apps.
import { approvalSummaryIsCut } from "./approval-summary.ts";
import { connectedAppActions, connectedAppRows } from "./connected-app-calls.ts";
import { plainConnectedAppText } from "./connected-app-tools.ts";
import { PHONE_COPY } from "./phone-copy.ts";
import { parseReadOnlyCommand } from "./readonly-shell.ts";

export interface PlainApproval {
  /** Completes "<Bot> wants to …": lower-case, no full stop. */
  action: string;
  /** Short facts under the headline ("To: ana@example.com"). */
  lines: string[];
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The label the server puts before the model's own reason (server/approval-text.ts). */
const REASON_MARK = "\n\nModel's reason: ";
const CUT_MARK = /\n\[truncated, \d+ bytes more\]$/;
/** The mark server/approval-text.ts leaves in one value it shortened. */
const CUT_VALUE = /…\[\d+ bytes more\]/;

const SHELL_TOOLS = new Set(["bash", "shell", "execute", "powershell", "run_terminal_cmd", "run_terminal_command", "exec_command", "run_command", "terminal"]);
const WRITE_TOOLS = new Set(["write", "write_file", "create_file", "write_text_file"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "edit_file", "notebookedit", "str_replace", "str_replace_editor", "apply_patch"]);
const READ_TOOLS = new Set(["read", "read_file", "read_text_file", "view", "view_file"]);
const DELETE_TOOLS = new Set(["delete", "delete_file", "remove_file"]);

/** Murage's own tools, said as a person would say them. */
const MURAGE_TOOLS: Record<string, string> = {
  generate_image: "make an image",
  send_voice_note: "send you a voice note",
  register_artifact: "save a file to Files",
  publish_site: "publish a website",
  take_down_site: "take a website down",
  create_bot: "create a new bot",
  update_bot: "change a bot's settings",
  propose_routine: "schedule a routine",
  propose_routine_action: "change a routine",
  skill_manage: "change a skill",
  request_credential: "ask you for a sign-in detail",
  add_mcp_server: "add a connected tool server, switched off",
  request_browser_connection: "connect to your browser",
  request_bot_access: "ask for access to another bot",
  web_search: "search the web",
  // Murage's own reads, named when an engine asks for them (an ACP engine
  // files every MCP call through its dispatcher)
  list_bots: "see your bots",
  get_bot: "look at one of your bots",
  list_routines: "see your routines",
  skills_list: "see its skills",
  murage_help: "look up how Murage works",
  memory_search: "search its memory",
  memory_get: "read from its memory",
  memory_save: "save a note to its memory",
  memory_propose_correction: "suggest a fix to its memory",
  memory_forget: "forget one of its memories",
  thread_search: "search past conversations",
  thread_list: "list past conversations",
  thread_read: "read a past conversation",
};

/** A dispatcher's call (Fuigo's and Grok Build's `use_tool`: `{variant,
 * tool_name, tool_input}`): the tool it runs and that tool's arguments, so
 * the card names the real tool, never "Variant: UseTool". Anything with
 * another field, or without exactly one name and one object input, is not
 * opened. */
function dispatched(input: Json): { name: string; input: Json } | undefined {
  const names = ["tool_name", "toolName"].filter((key) => input[key] !== undefined);
  const inputs = ["tool_input", "toolInput"].filter((key) => input[key] !== undefined);
  if (names.length !== 1 || inputs.length !== 1) return undefined;
  if (Object.keys(input).some((key) => key !== names[0] && key !== inputs[0] && key !== "variant")) return undefined;
  const name = input[names[0]!];
  const inner = object(input[inputs[0]!]);
  return typeof name === "string" && name.trim() && inner ? { name: name.trim(), input: inner } : undefined;
}

/** Cards Murage raises itself (a peer bot's message, a browser step, an
 * image, a routine, a skill, a hand-off limit): their text is written for the
 * card, or by another bot, and is shown exactly as written. */
const MURAGE_CARD_TOOLS = new Set([
  "ask_bot", "delegate", "send_bot_message", "browser_extension_action", "local_computer_consent",
  "more_handoffs", "more_new_bots", "generate_image", "publish_site", "folder_trust",
  "stage_skill", "update_skill", "schedule_routine", "manage_routine",
]);

/** A tool's bare name: no `mcp__server__`, `server/` or `server__` prefix. */
function bareName(tool: string | undefined): string {
  if (!tool) return "";
  return tool.trim().replace(/^mcp__.+?__/, "").replace(/^[\w.-]+\//, "").replace(/^[a-z0-9-]+__/i, "");
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

function shorten(value: string, max = 160): string {
  const one = value.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** "notes.md", "notes.md and plan.md", "3 files". */
function fileNames(paths: readonly string[]): string {
  const names = [...new Set(paths.map(baseName))];
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.length} files`;
}

/** The whole host of an address. Hosts are compared by this. */
function fullHost(url: string): string | undefined {
  try { return new URL(url).host || undefined; } catch { return undefined; }
}
/** A host as a card says it. Only for showing: `www.` can be another place. */
const shownHost = (host: string): string => host.replace(/^www\./, "");
function hostOf(url: string): string | undefined {
  const host = fullHost(url);
  return host && shownHost(host);
}

const ID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[a-z]+-[0-9a-f-]{8,}$/i;

const GENERIC_COMMAND = "run a command on your computer";

/** Flags known to leave a program's plain title true. A flag that takes a
 * value carries what that value must look like. Any flag that is not listed
 * makes the title generic: a list of dangerous flags always misses one. */
type KnownFlags = ReadonlyMap<string, RegExp | undefined>;
/** A value never starts with a dash (a number may: `-mtime -7`), so a flag is never read as a value. */
const VALUE = /^(?!-\D)/;
/** The value of a flag that names what the command works on (`--url`): it counts as a target. */
const TARGET = /^(?!-)/;
function known(flags: string, valued = "", checked: Record<string, RegExp> = {}): KnownFlags {
  return new Map<string, RegExp | undefined>([
    ...flags.split(" ").filter(Boolean).map((flag) => [flag, undefined] as const),
    ...valued.split(" ").filter(Boolean).map((flag) => [flag, VALUE] as const),
    ...Object.entries(checked),
  ]);
}
const DIGITS = "-0 -1 -2 -3 -4 -5 -6 -7 -8 -9";
// PowerShell's names are lower-case here: it reads them in any case, and `ls`,
// `cat`, `cp` and `mv` are its own names for the same commands. A flag whose
// value is a file or an address (`-Path`) is listed without one, so that the
// value still counts as what the command works on.
const LIST_FLAGS = known(
  "-a -A -b -B -c -C -d -f -F -g -G -h -H -i -k -l -L -m -n -o -p -q -r -R -s -S -t -T -u -U -v -x -X -1 --all --almost-all --human-readable --color --recursive --reverse --size --directory --classify --group-directories-first --full-time --sort --time --time-style"
  + " -path -literalpath -recurse -force -file -directory -name -hidden", "-filter -include -exclude -depth -erroraction");
const FIND_FLAGS = known(
  "-L -P -H -a -o -and -or -not -print -print0 -ls -prune -empty -depth -mount -xdev -readable -writable -executable",
  "-name -iname -path -ipath -wholename -regex -iregex -type -maxdepth -mindepth -size -mtime -mmin -ctime -cmin -atime -amin -newer -newermt -printf -user -group -perm");
const TREE_FLAGS = known("-a -d -f -h -s -p -C -n --dirsfirst --du --gitignore", "-L -I -P --filelimit");
const READ_FLAGS = known(
  `${DIGITS} -A -b -e -E -f -F -i -n -N -q -r -R -s -S -t -T -u -v -X --follow --number --quiet -path -literalpath -raw -wait`,
  "-tail -totalcount -encoding");
const HEAD_TAIL_FLAGS: KnownFlags = new Map([...READ_FLAGS, ...known("", "-n -c --lines --bytes")]);
const SEARCH_FLAGS = known(
  `${DIGITS} -a -b -c -E -F -G -h -H -i -I -l -L -n -N -o -p -P -q -r -R -s -S -u -U -v -w -x --files --hidden --no-ignore --json --color --recursive --ignore-case --smart-case --line-number --no-heading --files-with-matches --count --fixed-strings --word-regexp --only-matching --invert-match --multiline --column --stats --files-without-match`
  + " -path -literalpath -simplematch -casesensitive -list",
  "-A -B -C -e -f -g -m -t -T --glob --iglob --type --type-not --include --exclude --exclude-dir --context --after-context --before-context --max-count --max-depth --sort --regexp -pattern -context");
const COPY_FLAGS = known(
  "-a -c -d -f -H -i -L -n -p -P -r -R -u -v -X --archive --recursive --verbose --no-clobber --update --preserve --force --interactive -path -literalpath -destination -recurse -force -verbose",
  "-t --target-directory -filter -include -exclude");
const RSYNC_FLAGS = known(
  "-a -A -c -g -h -H -i -l -n -o -p -P -q -r -t -u -v -W -x -X -z --archive --checksum --compress --dry-run --human-readable --itemize-changes --partial --progress --quiet --recursive --stats --update --verbose",
  "--exclude --include");
const MOVE_FLAGS = known("-f -i -n -u -v --force --interactive --no-clobber --update --verbose -path -literalpath -destination -force -verbose", "-t --target-directory -newname");
const FOLDER_FLAGS = known("-p -v --parents --verbose -path -force", "-m --mode");
const TOUCH_FLAGS = known("-a -c -m --no-create", "-d -r -t --date --reference");
const OPEN_FLAGS = known("-e -g -n -R -t", "-b", { "-a": /^(?!-)(?!.*(term|shell|script|automator))/i });
/** Opening one of these runs it. */
const RUNS_WHEN_OPENED = /\.(command|tool|terminal|scpt|workflow|sh|bat|cmd|com|ps1|vbs|js|wsf|hta|msi|exe|scr|lnk|jar|pkg|desktop)$/i;
const CURL_FLAGS = known(
  "-4 -6 -f -i -I -L -N -O -s -S -v -# --compressed --fail --head --include --location --no-buffer --progress-bar --remote-name --show-error --silent --verbose",
  "-m -o --connect-timeout --max-time --output --retry --retry-delay",
  // Accept headers only, and a report format that is not read from or written to a file.
  { "--url": TARGET, "-H": /^accept(-[a-z]+)?:/i, "--header": /^accept(-[a-z]+)?:/i, "-w": /^(?![@-])(?!.*%output)/i, "--write-out": /^(?![@-])(?!.*%output)/i });
/** The spelled-out ways to send, said as "send data to". Any other spelling is generic. */
const CURL_SEND_FLAGS: KnownFlags = new Map([...CURL_FLAGS, ...known("-G --get",
  "-d -F -H -T --data --data-ascii --data-binary --data-raw --data-urlencode --form --header --upload-file",
  { "-X": /^(get|head|post)$/i, "--request": /^(get|head|post)$/i })]);
const WGET_FLAGS = known("-4 -6 -c -N -nc -nv -q -S -v --continue --no-clobber --no-verbose --quiet --show-progress --timestamping", "-O -P -t -T --directory-prefix --output-document --timeout --tries");
const WEB_REQUEST_FLAGS = known("-uri -usebasicparsing", "-outfile -timeoutsec", { "-method": /^(get|head)$/i });

/** The words of one simple command, quotes removed; undefined when the quoting
 * or a grouping could hide a flag from this reading. */
function commandWords(line: string): string[] | undefined {
  // An escaped quote or dash, PowerShell's curly quotes and long dashes.
  if (/\\["'-]|[\u2010-\u2015\u2018-\u201f]/.test(line)) return undefined;
  const bare = line.replace(/"[^"]*"|'[^']*'/g, "");
  // A stray quote, PowerShell's (…) or the shell's {a,b}.
  if (/["'(){}]/.test(bare)) return undefined;
  return (line.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []).map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_all, double?: string, single?: string) => double ?? single ?? ""));
}

/** What a command works on (its arguments without the flags), or undefined
 * when it has a flag that is not in the list. */
function understoodTargets(args: readonly string[], flags: KnownFlags): string[] | undefined {
  const targets: string[] = [];
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    // After `--` every word is a target. One that looks like a flag must still be a known one, and never takes the next word.
    if (ended) {
      if (word.startsWith("-") && !understoodTargets([word, "x"], flags)) return undefined;
      targets.push(word);
      continue;
    }
    if (!word.startsWith("-") || word === "-") { if (word) targets.push(word); continue; }
    if (word === "--") { ended = true; continue; }
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    const name = equals < 0 ? word : word.slice(0, equals);
    const flag = flags.has(name) ? name : name.length > 2 ? name.toLowerCase() : name;
    if (flags.has(flag)) {
      const shape = flags.get(flag);
      if (!shape) continue;
      const value = (equals < 0 ? args[++i] : word.slice(equals + 1)) ?? "-?";
      if (!shape.test(value)) return undefined;
      if (shape === TARGET) targets.push(value);
      continue;
    }
    if (word.startsWith("--")) return undefined;
    // `-la`, `-sSLo page.html`, `-n5`
    for (let at = 1; at < word.length; at++) {
      const letter = `-${word[at]}`;
      if (!flags.has(letter)) return undefined;
      const value = flags.get(letter);
      if (!value) continue;
      if (!value.test(word.slice(at + 1) || (args[++i] ?? "-?"))) return undefined;
      break;
    }
  }
  return targets;
}

/** "download from host", "download from the internet"; generic when the
 * addresses are not all one plain web host. */
function webAction(verb: string, addresses: readonly string[], unnamed: string): string {
  const hosts = new Set<string>();
  for (const address of addresses) {
    if (/\\/.test(address)) return GENERIC_COMMAND;
    if (/^[\w.-]+(:\d+)?([/?#].*)?$/.test(address)) {
      if (addresses.length > 1) return GENERIC_COMMAND;
      continue;
    }
    const host = fullHost(address);
    if (!host || !/^https?:\/\/[^/?#@]+([/?#]|$)/i.test(address) || !/^[a-z0-9.-]+(:\d+)?$/i.test(host)) return GENERIC_COMMAND;
    hosts.add(host);
  }
  return hosts.size > 1 ? GENERIC_COMMAND : hosts.size ? `${verb} ${shownHost([...hosts][0]!)}` : unnamed;
}

/** The title of a program whose first word says something mild. It is used
 * only when every flag is known to leave it true; undefined = not such a program. */
function mildAction(program: string, args: readonly string[]): string | undefined {
  const said = (flags: KnownFlags, title: string | ((targets: string[]) => string)): string => {
    const targets = understoodTargets(args, flags);
    return !targets ? GENERIC_COMMAND : typeof title === "string" ? title : title(targets);
  };
  // Copying or moving to a network share or a device is more than that.
  const files = (title: string) => (targets: string[]) => targets.some((target) => /^(\\\\|\/\/|\/dev\/)/.test(target)) ? GENERIC_COMMAND : title;
  switch (program) {
    case "mkdir": return said(FOLDER_FLAGS, "create a folder");
    case "touch": return said(TOUCH_FLAGS, "create a file");
    case "cp": case "copy": case "copy-item": return said(COPY_FLAGS, files("copy files"));
    // `host:path` sends the files to, or takes them from, another computer.
    case "rsync": return said(RSYNC_FLAGS, (targets) => targets.some((target) => target.includes(":")) ? GENERIC_COMMAND : files("copy files")(targets));
    // not `rename`: on Linux its first word can be a program it runs
    case "mv": case "move": case "move-item": return said(MOVE_FLAGS, files("move or rename files"));
    case "ls": case "dir": case "get-childitem": return said(LIST_FLAGS, "list files");
    case "find": return said(FIND_FLAGS, "list files");
    case "tree": return said(TREE_FLAGS, "list files");
    case "cat": case "head": case "tail": case "less": case "more": case "type": case "get-content":
      // `less +!command` runs one.
      return said(program === "head" || program === "tail" ? HEAD_TAIL_FLAGS : READ_FLAGS, (targets) => targets.some((target) => target.startsWith("+")) ? GENERIC_COMMAND : targets.length ? `read ${fileNames(targets)}` : "read a file");
    case "grep": case "rg": case "ag": case "select-string": return said(SEARCH_FLAGS, "search through files");
    case "curl": {
      const sends = !understoodTargets(args, CURL_FLAGS);
      // `-XPOST`, `-sd@file`: a sending flag joined to something else stays generic.
      if (args.some((arg) => /^-[^-]./.test(arg) && !understoodTargets([arg, "x"], CURL_FLAGS))) return GENERIC_COMMAND;
      return said(sends ? CURL_SEND_FLAGS : CURL_FLAGS, (targets) => webAction(sends ? "send data to" : "download from", targets, sends ? "send data over the internet" : "download from the internet"));
    }
    case "wget": return said(WGET_FLAGS, (targets) => webAction("download from", targets, "download from the internet"));
    case "invoke-webrequest": case "invoke-restmethod": return said(WEB_REQUEST_FLAGS, (targets) => webAction("download from", targets, "download from the internet"));
    // `start cmd /c …` runs a command: only one thing to open is named.
    case "open": case "start": case "xdg-open": return said(OPEN_FLAGS, (targets) => targets.length > 1 || targets.some((target) => RUNS_WHEN_OPENED.test(target)) ? GENERIC_COMMAND : "open a file or app");
    default: return undefined;
  }
}

/** The line a shell tool's input runs: its command, or a program with its
 * arguments as a list (each one kept a single word). */
function commandLine(input: Json): string | undefined {
  if (typeof input.args === "string") return text([input.command, input.args].filter((part) => typeof part === "string").join(" "));
  if (input.args !== undefined && !Array.isArray(input.args)) return undefined;
  if (!Array.isArray(input.command) && !input.args) return text(input.command);
  const words: string[] = [];
  for (const part of [input.command, input.args].flat()) {
    if (part === undefined) continue;
    if (typeof part !== "string" || (part.includes("'") && part.includes('"'))) return undefined;
    words.push(/^[\w@%+=:,./-]+$/.test(part) ? part : part.includes("'") ? `"${part}"` : `'${part}'`);
  }
  return text(words.join(" "));
}

/** A shell line, in words. Only a fully understood read is called a read, and
 * a mild title is used only when every flag is known to leave it true. */
export function plainCommand(command: string): string {
  const line = command.trim();
  const read = parseReadOnlyCommand(line);
  if (read) {
    const looks = read.programs.some((program) => /^(python|jq|grep)/.test(program));
    return `${looks ? "look through" : "read"} ${fileNames(read.paths)}`;
  }
  if (/&&|\|\||;|[\r\n]/.test(line)) return "run several commands on your computer";
  // A pipe, a redirect, a substitution or a variable: what it does depends on
  // more than its first word, so it is not named by that word.
  if (/[|<>&`$]/.test(line)) return GENERIC_COMMAND;
  const parts = line.split(/\s+/);
  const program = (parts[0] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
  const args = parts.slice(1);
  if (program === "sudo") return "run a command as an administrator on your computer";
  if (program === "env" || /^[A-Z_][A-Z0-9_]*=/.test(parts[0] ?? "")) return GENERIC_COMMAND;
  const words = commandWords(line);
  const targets = (words?.slice(1) ?? args).filter((arg) => !arg.startsWith("-")).map((arg) => arg.replace(/^["']|["']$/g, ""));
  if (/^(rm|rmdir|unlink|del|remove-item|trash)$/.test(program)) return targets.length ? `delete ${fileNames(targets)}` : "delete files";
  const mild = mildAction(program, words?.slice(1) ?? []);
  if (mild) {
    // A program at a path of its own (`./ls`) is not the one its name says.
    const usual = !/[\\/]/.test(parts[0]!) || /^\/(usr\/(local\/)?|opt\/homebrew\/)?bin\/[^/\\]+$/.test(parts[0]!);
    return words && usual ? mild : GENERIC_COMMAND;
  }
  if (program === "git") return "use git";
  if (/^(npm|pnpm|yarn|pip|pip3|brew|apt|apt-get|gem|cargo|uv)$/.test(program)) {
    return args.some((arg) => /^(install|add|i)$/.test(arg)) ? "install software on your computer" : "run a developer tool";
  }
  if (/^(python|python3|node|ruby|perl|php|deno|bun|sh|bash|zsh|pwsh|powershell)$/.test(program)) {
    return args.some((arg) => /^-[ce]$/.test(arg)) ? "run a small script on your computer" : "run a script on your computer";
  }
  if (/^(kill|pkill|killall|taskkill|stop-process)$/.test(program)) return "stop a running program";
  if (/^(chmod|chown|icacls)$/.test(program)) return "change who can open files";
  return GENERIC_COMMAND;
}

/** The facts about a message an owner decides on, from an app call's arguments. */
function messageLines(args: Json | undefined): string[] {
  if (!args) return [];
  const out: string[] = [];
  for (const key of ["to", "recipient_email", "recipient", "recipients", "to_email", "email", "channel", "channel_id"]) {
    const value = args[key];
    const said = Array.isArray(value) && value.every((v) => typeof v === "string") ? value.join(", ") : text(value);
    if (said) { out.push(`${/channel/.test(key) ? "Channel" : "To"}: ${shorten(said, 120)}`); break; }
  }
  for (const key of ["cc", "bcc"]) {
    const value = args[key];
    const said = Array.isArray(value) && value.every((v) => typeof v === "string") ? value.join(", ") : text(value);
    if (said) out.push(`${key === "cc" ? "Copy to" : "Hidden copy to"}: ${shorten(said, 120)}`);
  }
  const subject = text(args.subject) ?? text(args.title) ?? text(args.summary);
  if (subject) out.push(`${text(args.subject) ? "Subject" : "Title"}: ${shorten(subject, 120)}`);
  const body = text(args.body) ?? text(args.message) ?? text(args.text) ?? text(args.content);
  if (body) out.push(`Says: ${shorten(body, 160)}`);
  const when = text(args.start_datetime) ?? text(args.start) ?? text(args.start_time);
  if (when) out.push(`When: ${shorten(when, 60)}`);
  return out;
}

function connectedAppPlain(input: Json, tool: string): PlainApproval | undefined {
  const name = tool.toUpperCase();
  if (/SEARCH_TOOLS|TOOL_SEARCH/.test(name) || (Array.isArray(input.queries) && !input.tools)) {
    const uses = (Array.isArray(input.queries) ? input.queries : []).map((q) => text(object(q)?.use_case) ?? text(q)).filter((q): q is string => Boolean(q));
    return { action: "look up which app tools to use", lines: uses.slice(0, 3).map((use) => `For: ${shorten(use, 120)}`) };
  }
  if (/MANAGE_CONNECTIONS|INITIATE_CONNECTION/.test(name) || (Array.isArray(input.toolkits) && !input.tools)) {
    return { action: "manage a connected app's sign-in", lines: [] };
  }
  const actions = connectedAppActions(input);
  if (!actions.length) return undefined;
  // With an entry that was not recognised, the facts of one could be shown for
  // another, so only the generic wording is left.
  const rows = connectedAppRows(input).map(object);
  if (actions.length !== rows.length) return { action: "use your connected apps", lines: [] };
  const first = rows[0];
  const firstArgs = object(first?.arguments) ?? object(first?.input) ?? object(first?.params);
  if (actions.length === 1) {
    const { app, action } = actions[0]!;
    const lines = messageLines(firstArgs);
    const account = text(first?.account);
    if (account) lines.unshift(`Account: ${account}`);
    return { action: `use ${app} to ${action}`, lines };
  }
  const apps = [...new Set(actions.map((a) => a.app))];
  const appText = apps.length === 1 ? apps[0]! : `${apps.slice(0, -1).join(", ")} and ${apps.at(-1)}`;
  return {
    action: `use ${appText} (${actions.length} actions)`,
    lines: actions.slice(0, 5).map((a) => `${a.app}: ${a.action}`).concat(actions.length > 5 ? [`and ${actions.length - 5} more`] : []),
  };
}

function fileAction(tool: string, paths: readonly string[]): string | undefined {
  if (!paths.length) return undefined;
  const names = fileNames(paths);
  if (WRITE_TOOLS.has(tool)) return `create or replace ${names}`;
  if (EDIT_TOOLS.has(tool)) return `change ${names}`;
  if (READ_TOOLS.has(tool)) return `read ${names}`;
  if (DELETE_TOOLS.has(tool)) return `delete ${names}`;
  if (tool === "move") return `move ${names}`;
  return undefined;
}

/** Top-level arguments as `Key: value` lines, for a tool nothing above knows. */
function argumentLines(input: Json): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (out.length >= 4) { out.push("More in the details below"); break; }
    const label = key.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
    if (typeof value === "string" && value.trim()) out.push(`${label}: ${shorten(value, 120)}`);
    else if (typeof value === "number" || typeof value === "boolean") out.push(`${label}: ${String(value)}`);
    else if (Array.isArray(value) && value.every((v) => typeof v === "string")) out.push(`${label}: ${shorten(value.join(", "), 120)}`);
  }
  return out;
}

function words(name: string): string | undefined {
  const said = name.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  return said && said.length <= 40 && /^[a-z0-9 .]+$/.test(said) ? said : undefined;
}

/** A card's action in plain words, from its tool and its text. */
export function plainApproval(tool: string | undefined, detail: string | undefined): PlainApproval | undefined {
  if (!tool || typeof detail !== "string" || MURAGE_CARD_TOOLS.has(tool)) return undefined;
  const reasonAt = detail.indexOf(REASON_MARK);
  const whole = reasonAt < 0 ? detail : detail.slice(0, reasonAt);
  const body = whole.replace(CUT_MARK, "");
  const reason = reasonAt < 0 ? undefined : text(detail.slice(reasonAt + REASON_MARK.length));
  const withReason = (plain: PlainApproval): PlainApproval => ({
    action: plainConnectedAppText(plain.action),
    lines: [...plain.lines, ...(reason ? [`Its reason: ${shorten(reason, 200)}`] : [])].map(plainConnectedAppText),
  });
  // A phone tool's own card (server/phones/jobs.ts): its text is the phone's name, never a tool's input.
  if (Object.hasOwn(PHONE_COPY.say, tool) && !body.trim().startsWith("{")) {
    return withReason({ action: PHONE_COPY.say[tool as keyof typeof PHONE_COPY.say], lines: text(body) ? [`On: ${shorten(body)}`] : [] });
  }
  let input: Json | undefined;
  if (body.trim().startsWith("{")) {
    try { input = object(JSON.parse(body)); } catch { input = undefined; }
  }
  // A dispatcher's call reads as the tool it runs (bounded by the JSON's own depth).
  const inner = input ? dispatched(input) : undefined;
  if (inner) {
    return plainApproval(inner.name, `${JSON.stringify(inner.input)}${reasonAt < 0 ? "" : detail.slice(reasonAt)}`);
  }
  const bare = bareName(tool);
  const key = bare.toLowerCase();

  // A shell line.
  if (SHELL_TOOLS.has(key)) {
    const command = input ? commandLine(input) : text(body);
    const description = input ? text(input.description) : undefined;
    // What was cut off could be anything, so a cut command is not named by its start.
    const cut = body !== whole || approvalSummaryIsCut(body) || CUT_VALUE.test(command ?? "");
    return withReason({ action: !command || cut ? GENERIC_COMMAND : plainCommand(command), lines: description ? [`What it is for: ${shorten(description, 160)}`] : [] });
  }

  if (input) {
    // Connected apps, by the call's own arguments (an ACP engine sends no tool name).
    const app = connectedAppPlain(input, bare);
    if (app) return withReason(app);
    // Another bot.
    const botId = text(input.bot_id);
    const message = text(input.message);
    if (botId && message && Object.keys(input).every((k) => ["bot_id", "message", "reason"].includes(k))) {
      const who = ID_LIKE.test(botId) ? "another bot" : botId;
      return withReason({ action: key === "ask_bot" ? `ask ${who} a question` : `hand a task to ${who}`, lines: [`Message: ${shorten(message, 200)}`] });
    }
    if (MURAGE_TOOLS[key]) return withReason({ action: MURAGE_TOOLS[key]!, lines: argumentLines(input).slice(0, 3) });
    // A file.
    const path = text(input.file_path) ?? text(input.notebook_path) ?? text(input.filePath) ?? text(input.path);
    const fileVerb = path ? fileAction(key, [path]) : undefined;
    if (fileVerb) return withReason({ action: fileVerb, lines: [`File: ${path}`] });
    // A web page or a search.
    const url = text(input.url);
    if (url) {
      const method = text(input.method)?.toUpperCase();
      const host = hostOf(url);
      return withReason({
        action: method && method !== "GET" ? `send a request to ${host ?? "a website"}` : `open a page on ${host ?? "the web"}`,
        lines: [`Address: ${shorten(url, 160)}`, ...(method && method !== "GET" ? [`Method: ${method}`] : [])],
      });
    }
    const query = text(input.query);
    if (query && /search/.test(key)) return withReason({ action: "search the web", lines: [`Search: ${shorten(query, 160)}`] });
    // A message sent by some other tool.
    const sendLines = messageLines(input);
    if (/send|mail|reply|message|post/.test(key) && sendLines.some((line) => /^(To|Channel):/.test(line))) {
      return withReason({ action: "send a message", lines: sendLines });
    }
    const named = key && !["other", "tool", "fetch", "read", "edit"].includes(key) ? words(plainConnectedAppText(bare)) : undefined;
    return withReason({ action: named ?? "use a tool", lines: argumentLines(input) });
  }

  // Text: the paths an edit names, a page, or a tool's own title.
  const pathList = body.split(/,\s*/).map((part) => part.trim()).filter(Boolean);
  if (pathList.length && pathList.every((part) => /^([A-Za-z]:)?[\\/]/.test(part))) {
    const verb = fileAction(key === "edit" ? "edit" : key, pathList);
    if (verb) return withReason({ action: verb, lines: pathList.slice(0, 5).map((path) => `File: ${path}`) });
  }
  if (key === "fetch") {
    const host = hostOf(body.trim());
    if (host) return withReason({ action: `open a page on ${host}`, lines: [`Address: ${shorten(body, 160)}`] });
  }
  return undefined;
}
