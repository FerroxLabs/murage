// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A small PowerShell and cmd reader for the always-ask rules. Reached from
// `powershell -Command <text>`, `cmd /c <text>`, and from command text that
// starts with a cmdlet or `rd`/`rmdir`/`del`/`format`. Statements split on
// `;`, `|`, `&&`, `||` and newlines; `'…'` is literal, `"…"` expands,
// backticks escape, `#` and `<# … #>` are comments, `@'…'@` and `@"…"@` are
// here-strings (`@"…"@` expands as `"…"` does). It asks on anything that
// hides a command: an encoded command, Invoke-Expression, a call operator on
// a value, a subexpression in command position, a .NET call, an unterminated
// quote, an assignment whose right side is not quoted text, variables or a
// number (`$x = Get-Item` runs a command the reader will not follow through a
// value). A single `&` after a statement backgrounds it, so what follows is
// read as a statement of its own. cmd text has its own tokenizer, `lexCmd`. `rm`, `rmdir`,
// `rd`, `del`, `erase` and `ri` with PowerShell-style `-Parameters` are
// Remove-Item, as its aliases; with `/s` they are cmd's. Everything else
// that is not a recognized delete or disk command is ordinary. Two small
// allow lists read what would otherwise ask or card, each failing closed:
// `PWSH_READ_ONLY` (cmdlets that read, only when the engine's whole text is one
// pipeline of reads) and `pureMemberCall` (string methods, in that same shape).

import { isPlain, literalText, MAX_TEXT_CHARS, Unreadable, type Part, type Quote, type Word } from "./lex.ts";
import { loadsCodeFirst, markLoaderRunner, markLoaderVariable, mentionsLoaderVariable, pythonModuleLoads, rReadsProfile } from "./loaders.ts";
import { attachedInlineCode, candidatesOf, expandWord, fork, newContext, fromFileWord, INLINE_CODE, interpreterKey, MAX_DEPTH, PHYSICAL_DRIVE, resolveName, resolveWritten, runnerOption, runsRemote, simpleCommand, takesValue, walkForeignExecutor, type Provenance, type Visitor, type WalkContext } from "./walk.ts";

export const POWERSHELLS = new Set(["powershell", "powershell.exe", "pwsh", "pwsh.exe"]);
const CMDS = new Set(["cmd", "cmd.exe"]);
const EVALS = new Set(["invoke-expression", "iex"]);
/** Every alias of Remove-Item, and what the same name is under cmd. */
const DELETE_ALIASES: Record<string, "remove-item" | "rd" | "del"> = {
  "remove-item": "remove-item", ri: "remove-item", rm: "remove-item", rmdir: "rd", rd: "rd", del: "del", erase: "del",
};
const BLANK = " \t\r";
/** READER-PS-VARIANTS, 1.0.14: PowerShell's own blanks. A carriage return is
 * a line end, as a line feed is, and vertical tab and form feed separate
 * words. `LEGACY_BLANK` is how the reader split words before 1.0.14. */
const PWSH_BLANK = " \t\v\f";
const LEGACY_BLANK = BLANK;
/** Text the reader reads two ways (a carriage return, a vertical tab, a form
 * feed, a backtick before a line end): as PowerShell does and as the reader
 * did before 1.0.14. Either reading that finds a hit cards, so these readings
 * only add cards. */
const READ_TWO_WAYS = /[\r\v\f]|`\n/;
const VAR_CHAR = /[A-Za-z0-9_:]/;
/** PowerShell reads the typographic quotes as quotes, and the typographic
 * dashes as `-` (its tokenizer's own tables): `Remove-Item “$HOME” –Recurse`
 * is `Remove-Item "$HOME" -Recurse`. */
const SINGLE_QUOTES = "'\u2018\u2019\u201A\u201B";
const DOUBLE_QUOTES = '"\u201C\u201D\u201E';
const DASHES = "\u2013\u2014\u2015";

/** A statement, and whether a pipe joined it to the one before. */
interface Statement {
  words: Word[];
  piped: boolean;
}

interface Lexed {
  statements: Statement[];
  /** subexpressions and script blocks, each a script of its own */
  nested: string[];
}

/** Raw owner-only discovery, before `unmodelled` or legacy value rejection.
 * This is opt-in and never runs from the legacy command visitor. */
export function collectWindowsSyntax(text: string, dialect: 'cmd' | 'pwsh', sink: {
  command(name: string, args: Word[], syntaxId: string, stdin?: Provenance): void;
  redirect(word: Word, syntaxId: string): void;
  nested(text: string, syntaxId: string, dialect: 'cmd' | 'pwsh' | 'posix'): void;
}): void {
  const aliases: Record<string,string> = {
    ni:'new-item', mi:'move-item', mv:'move-item', move:'move-item',
    cpi:'copy-item', cp:'copy-item', copy:'copy-item', rni:'rename-item', ren:'rename-item',
    sc:'set-content', ac:'add-content', ri:'remove-item', sl:'set-location', cd:'set-location',
  };
  const emit = (words: Word[], id: string, stdin?: Provenance) => {
    const assignment = dialect === 'pwsh' ? assignmentOf(words) : undefined;
    const call = assignment ? assignment.rhs : words;
    const offset = ['&','.'].includes(literalText(call[0] ?? {parts:[]}) ?? '') ? 1 : 0;
    const head = literalText(call[offset] ?? {parts:[]});if(head === undefined)return;
    const name = head.replaceAll('\\','/').split('/').at(-1)!.toLowerCase().replace(/\.exe$/,'');
    const args = call.slice(offset+1);
    sink.command(dialect==='pwsh' ? aliases[name] ?? name : name,args,id,stdin);
    // Owner discovery follows a literal pipeline into Invoke-Expression. An
    // opaque value, a printed string, or another pipeline sink stays data.
    if(dialect==='pwsh' && EVALS.has(name) && args.length===0 && stdin?.kind==='literal')
      sink.nested(stdin.text,id+'/literal-eval','pwsh');
    if(/^(?:cmd|powershell|pwsh|sh|bash)$/.test(name)){
      const at=args.findIndex(w=>/^(?:\/c|\/k|-c|-command)$/i.test(literalText(w)??''));
      const body=at<0?undefined:literalText(args[at+1]??{parts:[]});
      if(body!==undefined)sink.nested(body,id+'/executor',name==='cmd'?'cmd':/^(sh|bash)$/.test(name)?'posix':'pwsh');
    }
  };
  if(dialect==='pwsh'){
    const parsed=lexPwsh(text);
    for(const [i,body]of parsed.nested.entries())sink.nested(body,`block${i}`,'pwsh');
    let carried: Provenance|undefined;
    const context=newContext();
    for(const [i,statement]of parsed.statements.entries()){
      const input=statement.piped?carried:undefined;
      for(const [j,target]of redirectTargets(statement.words).entries())sink.redirect(target,`${i}/redirect${j}`);
      // Preserve actual pipeline provenance; unknown pipeline values remain unknown.
      emit(statement.words,String(i),input);
      try{carried=pwshOutputOf(statement.words,input,context);}catch{carried={kind:'value',why:'unavailable pipeline output'};}
    }
    return;
  }
  let words:Word[]=[],index=0;
  for(const token of lexCmd(text)){
    if(token.kind==='word')words.push(token.word);
    else if(token.kind==='redirect'){if(token.target&&token.op!=='<')sink.redirect(token.target,`${index}/redirect`);}
    else{emit(words,String(index++));words=[];}
  }
  emit(words,String(index));
}

/** `"~"`, `'~\x'`: a provider path PowerShell resolves to the home folder,
 * quoted or not (Remove-Item, Get-ChildItem and every path parameter). The
 * word is read with a home part, as the bare `~` is. */
function quotedHome(word: Word): Word {
  const first = word.parts[0];
  // quoted, or unquoted after a comma (`C:\x,~`)
  if (!first || first.kind !== "lit" || !/^~(?:$|[\\/])/.test(first.text)) return word;
  const rest = first.text.slice(1);
  return { parts: [{ kind: "tilde", user: "" }, ...(rest ? [{ ...first, text: rest }] : []), ...word.parts.slice(1)] };
}

/** The elements a word stands for when it is a PowerShell array written with
 * unquoted commas (`~,C:\x`, `'a','b'`): each element a word of its own. A
 * word with no comma is itself. */
function commaElements(word: Word): Word[] {
  const out: Word[] = [];
  let parts: Part[] = [];
  for (const part of word.parts) {
    if (part.kind !== "lit" || part.quote !== "none" || !part.text.includes(",")) { parts.push(part); continue; }
    const pieces = part.text.split(",");
    pieces.forEach((piece, k) => {
      if (piece) parts.push({ ...part, text: piece });
      if (k < pieces.length - 1) { if (parts.length) out.push(quotedHome({ parts })); parts = []; }
    });
  }
  if (parts.length) out.push(quotedHome({ parts }));
  return out;
}

/** A command's arguments with every array written out (`ri ~, C:\x` names
 * two paths). */
export function splitCommas(words: Word[]): Word[] {
  return words.flatMap(commaElements);
}

/** The elements of words that form one comma list (`'a', 'b'`, `'a','b'`),
 * or undefined when they are not one (no comma, or two words with no comma
 * between them). */
function commaList(words: Word[]): Word[] | undefined {
  const out: Word[] = [];
  let comma = false;
  let open = false;
  for (const word of words) {
    const head = word.parts[0];
    const leads = head?.kind === "lit" && head.quote === "none" && head.text.startsWith(",");
    // two words in a row with no comma between them are a command and its argument
    if (open && !leads) return undefined;
    const elements = commaElements(word);
    out.push(...elements);
    const last = word.parts[word.parts.length - 1];
    open = !(last?.kind === "lit" && last.quote === "none" && last.text.endsWith(","));
    if (word.parts.some((part) => part.kind === "lit" && part.quote === "none" && part.text.includes(","))) comma = true;
  }
  return comma ? out : undefined;
}

/** The elements of `@(…)` when its body is a literal list (`@('~')`,
 * `@("a", $HOME)`): literal text, home parts, globs and plain variables
 * only. Undefined for anything that runs (`@(Get-ChildItem)`). */
function literalArray(inner: string, legacy: boolean): Word[] | undefined {
  let lexed: Lexed;
  try { lexed = lexPwsh(inner, legacy); } catch (error) { if (error instanceof Unreadable) return undefined; throw error; }
  if (lexed.nested.length || lexed.statements.length > 1) return undefined;
  const words = lexed.statements[0]?.words ?? [];
  const elements = words.length === 1 ? commaElements(words[0]!) : commaList(words);
  if (!elements) return undefined;
  const plain = (word: Word) => word.parts.every((part) => part.kind === "lit" || part.kind === "tilde" || part.kind === "glob" || (part.kind === "var" && part.op === undefined));
  return elements.every(plain) ? elements : undefined;
}

function lexPwsh(s: string, legacy = false): Lexed {
  const blank = legacy ? LEGACY_BLANK : PWSH_BLANK;
  const statements: Statement[] = [];
  const nested: string[] = [];
  let words: Word[] = [];
  let parts: Part[] = [];
  let i = 0;
  // The last character of the lit part `lit` last wrote to. `lit` grows a
  // part one character at a time, and reading the end of that text
  // (`endsWith`) makes the engine copy all of it each time: a 20k-character
  // word took ~25 ms. `endsWithChar` answers from here for that part.
  let tailPart: Part | undefined;
  let tailChar = "";
  const lit = (text: string, quote: Quote) => {
    const last = parts[parts.length - 1];
    if (last && last.kind === "lit" && last.quote === quote) {
      if (last !== tailPart) tailChar = last.text.slice(-1);
      last.text += text;
      tailPart = last;
    } else {
      tailPart = { kind: "lit", text, quote };
      parts.push(tailPart);
      tailChar = "";
    }
    if (text) tailChar = text.slice(-1);
  };
  /** Does this lit part's text end with `ch` (one character)? */
  const endsWithChar = (part: Extract<Part, { kind: "lit" }>, ch: string): boolean =>
    part === tailPart ? tailChar === ch : part.text.endsWith(ch);
  const endWord = () => {
    if (parts.length) words.push(quotedHome({ parts }));
    parts = [];
  };
  // the next statement reads what the one before it writes
  let piped = false;
  const endStatement = (pipe = false) => {
    endWord();
    // a pipe at the end of a line goes on to the next one
    if (!words.length && !pipe) return;
    if (words.length) statements.push({ words, piped });
    words = [];
    piped = pipe;
  };
  /** The index of the quote that closes one opened at `from - 1`. */
  const closing = (quotes: string, from: number): number => {
    for (let j = from; j < s.length; j++) if (quotes.includes(s[j]!)) return j;
    return -1;
  };
  const matching = (open: string, close: string, from: number): number => {
    let depth = 1;
    let j = from;
    while (j < s.length) {
      const c = s[j]!;
      if (c === "`") { j += 2; continue; }
      if (SINGLE_QUOTES.includes(c) || DOUBLE_QUOTES.includes(c)) {
        const end = closing(SINGLE_QUOTES.includes(c) ? SINGLE_QUOTES : DOUBLE_QUOTES, j + 1);
        if (end < 0) throw new Unreadable("quote", c);
        j = end + 1;
        continue;
      }
      if (c === open) depth++;
      else if (c === close) { depth--; if (depth === 0) return j; }
      j++;
    }
    throw new Unreadable("substitution", open);
  };
  const dollar = (quote: "none" | "double"): void => {
    const next = s[i + 1];
    if (next === "(") {
      const end = matching("(", ")", i + 2);
      nested.push(s.slice(i + 2, end));
      parts.push({ kind: "subst", text: s.slice(i + 2, end), quote });
      i = end + 1;
      return;
    }
    if (next === "{") {
      const end = s.indexOf("}", i + 2);
      if (end < 0) throw new Unreadable("expansion", "${");
      parts.push({ kind: "var", name: s.slice(i + 2, end).toLowerCase(), quote });
      i = end + 1;
      return;
    }
    let j = i + 1;
    while (j < s.length && VAR_CHAR.test(s[j]!)) j++;
    if (j === i + 1) { lit("$", quote); i++; return; }
    parts.push({ kind: "var", name: s.slice(i + 1, j).replace(/:$/, "").toLowerCase(), quote });
    i = j;
  };
  /** Inside `"…"` (to its closing quote) or a `@"…"@` body (to `end`):
   * backticks escape, `$` expands, two quotes are one. */
  const doubleQuoted = (end?: number): void => {
    for (;;) {
      if (end !== undefined && i >= end) return;
      const d = s[i];
      if (d === undefined) throw new Unreadable("quote", '"');
      if (DOUBLE_QUOTES.includes(d) && end === undefined) { if (DOUBLE_QUOTES.includes(s[i + 1] ?? "\0")) { lit(s[i + 1]!, "double"); i += 2; continue; } i++; return; }
      if (d === "`") {
        // a backtick before a line end continues the string's line: the line end is not in the text
        if (!legacy && s[i + 1] === "\n") { i += 2; continue; }
        if (!legacy && s[i + 1] === "\r") { i += s[i + 2] === "\n" ? 3 : 2; continue; }
        lit(s[i + 1] ?? "", "double");
        i += 2;
        continue;
      }
      if (d === "$") { dollar("double"); continue; }
      lit(d, "double");
      i++;
    }
  };
  while (i < s.length) {
    const c = s[i]!;
    if (blank.includes(c)) { endWord(); i++; continue; }
    if (c === "\n" || c === ";") { endStatement(); i++; continue; }
    // a carriage return ends the statement, CRLF as one line end
    if (c === "\r") { endStatement(); i += s[i + 1] === "\n" ? 2 : 1; continue; }
    if (c === "|") {
      // `a || b` runs b on a's failure: a branch the reader does not follow
      if (s[i + 1] === "|") throw new Unreadable("operator", "||");
      endStatement(true);
      i++;
      let j = i;
      while (j < s.length && (LEGACY_BLANK.includes(s[j]!) || blank.includes(s[j]!))) j++;
      if (s[j] === "|") throw new Unreadable("operator", "||" + s[j]);
      continue;
    }
    if (c === "&") {
      // `2>&1`: a redirect's duplicate, part of its word
      const last = parts[parts.length - 1];
      if (last?.kind === "lit" && last.quote === "none" && endsWithChar(last, ">") && /\d/.test(s[i + 1] ?? "")) { lit("&", "none"); i++; continue; }
      if (s[i + 1] === "&") { endStatement(); i += 2; continue; }
      // at the start of a statement `&` calls what follows; anywhere else it
      // ends the statement (cmd's separator, PowerShell's background job)
      if (words.length === 0 && parts.length === 0) {
        words.push({ parts: [{ kind: "lit", text: "&", quote: "none" }] });
      } else {
        endStatement();
      }
      i++;
      continue;
    }
    if (c === "#" && parts.length === 0) {
      while (i < s.length && s[i] !== "\n" && (legacy || s[i] !== "\r")) i++;
      continue;
    }
    if (s.startsWith("<#", i)) {
      const end = s.indexOf("#>", i + 2);
      if (end < 0) throw new Unreadable("quote", "<#");
      i = end + 2;
      continue;
    }
    const afterEquals = parts.length > 0 && (() => { const last = parts[parts.length - 1]!; return last.kind === "lit" && last.quote === "none" && endsWithChar(last, "="); })();
    // a here-string opened with a typographic quote: not modelled
    if (c === "@" && (parts.length === 0 || afterEquals) && /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E]/.test(s[i + 1] ?? "")) throw new Unreadable("quote", "@ with a typographic quote");
    if ((s.startsWith("@'", i) || s.startsWith('@"', i)) && (parts.length === 0 || afterEquals)) {
      // `$p=@"…"@`: the here-string is the value, a word of its own
      if (afterEquals) endWord();
      // PowerShell opens and closes a here-string on any line end: LF, CRLF or a
      // lone CR (READER-PS-VARIANTS). The reading as before 1.0.14 keeps LF only.
      const quote = s[i + 1]!;
      const closer = legacy ? new RegExp(`\\n${quote}@`, "g") : new RegExp(`(?:\\r\\n|\\r|\\n)${quote}@`, "g");
      closer.lastIndex = i + 2;
      const found = closer.exec(s);
      if (!found) throw new Unreadable("quote", "@'");
      const end = found.index;
      const close = found[0];
      const start = i + 2 + ((legacy ? /^\r?\n/ : /^(?:\r\n|\r|\n)/).exec(s.slice(i + 2))?.[0].length ?? 0);
      if (s[i + 1] === "'") {
        // `@'…'@` is one literal
        lit(s.slice(start, end), "single");
      } else {
        // `@"…"@` expands exactly as `"…"` does: the same routine, to its closer
        i = start;
        doubleQuoted(end);
        if (parts.length === 0) lit("", "double");
      }
      i = end + close.length;
      continue;
    }
    // `@(…)`: an array. A literal list (`@('~')`) is its elements, each a
    // word as written; anything else is a value, its body walked as a script
    if (c === "@" && s[i + 1] === "(" && parts.length === 0) {
      const end = matching("(", ")", i + 2);
      const inner = s.slice(i + 2, end);
      nested.push(inner);
      const elements = literalArray(inner, legacy);
      const glued = end + 1 < s.length && !/[\s;|&,)}]/.test(s[end + 1]!);
      if (elements && !glued) {
        endWord();
        elements.forEach((element, k) => words.push(k < elements.length - 1 ? { parts: [...element.parts, { kind: "lit", text: ",", quote: "none" }] } : element));
      } else {
        parts.push({ kind: "subst", text: inner, quote: "none" });
      }
      i = end + 1;
      continue;
    }
    if (SINGLE_QUOTES.includes(c)) {
      let j = i + 1;
      let text = "";
      for (;;) {
        const end = closing(SINGLE_QUOTES, j);
        if (end < 0) throw new Unreadable("quote", "'");
        text += s.slice(j, end);
        if (SINGLE_QUOTES.includes(s[end + 1] ?? "\0")) { text += s[end + 1]; j = end + 2; continue; }
        i = end + 1;
        break;
      }
      lit(text, "single");
      continue;
    }
    if (DOUBLE_QUOTES.includes(c)) {
      i++;
      doubleQuoted();
      continue;
    }
    if (c === "`") {
      if (s[i + 1] === "\n") { i += 2; continue; }
      // a backtick before CRLF continues the line as one before LF does (`Remove-Item -Force `CRLF$env:X)
      if (s[i + 1] === "\r" && s[i + 2] === "\n") { i += 3; continue; }
      // a backtick before a lone carriage return continues the line too
      if (!legacy && s[i + 1] === "\r") { i += 2; continue; }
      lit(s[i + 1] ?? "", "none");
      i += 2;
      continue;
    }
    if (c === "$") { dollar("none"); continue; }
    if (c === "(" || c === "{") {
      const close = c === "(" ? ")" : "}";
      const end = matching(c, close, i + 1);
      const body = s.slice(i + 1, end);
      const last = parts[parts.length - 1];
      // `@{a = Remove-Item …}`: a hashtable's values are statements; its
      // keys are walked away so each value is read as the statement it is
      const hashtable = c === "{" && last?.kind === "lit" && last.quote === "none" && endsWithChar(last, "@");
      nested.push(hashtable ? body.replace(/(^|[;\n])\s*('[^']*'|"[^"]*"|[\w.-]+)\s*=(?!=)/g, "$1") : body);
      if (parts.length === 0) {
        parts.push(c === "{" ? { kind: "subst", text: body, quote: "none", block: true } : { kind: "subst", text: body, quote: "none" });
      } else {
        // inside a word (`[void](…)`, `.Delete(…)`, `@{a=…}`): its body is
        // walked as a script, and the word keeps the text as written so a
        // .NET call stays visible
        lit(s.slice(i, end + 1), "none");
      }
      i = end + 1;
      continue;
    }
    if (c === "~" && parts.length === 0) {
      parts.push({ kind: "tilde", user: "" });
      i++;
      continue;
    }
    // `??=` and `??` open a word as operators; a lone `?` is Where-Object
    if (c === "?" && parts.length === 0 && (s[i + 1] === "?" || i + 1 >= s.length || BLANK.includes(s[i + 1]!) || blank.includes(s[i + 1]!) || s[i + 1] === "{")) {
      const op = s[i + 1] === "?" ? "??" : "?";
      lit(op, "none");
      i += op.length;
      continue;
    }
    if (c === "*" || c === "?") {
      parts.push({ kind: "glob", text: c });
      i++;
      continue;
    }
    lit(DASHES.includes(c) ? "-" : c, "none");
    i++;
  }
  endStatement();
  return { statements, nested };
}

/** The word written back as PowerShell text, for a nested `-Command`. */
export function renderPwshWord(word: Word): string {
  return word.parts.map((part) => {
    switch (part.kind) {
      case "lit": return part.text;
      case "var": return `$${part.name}`;
      case "subst": return `$(${part.text})`;
      case "tilde": return "~";
      case "glob": return part.text;
      default: return "";
    }
  }).join("");
}

/** Walk PowerShell or cmd text, visiting every statement. */
const ASSIGNMENT_OP = /^(\+=|-=|\*=|\/=|%=|\?\?=|=)(?!=)/;
// `$_.$m()` and `$_.('Delete')()` call a member by a computed name
const STATIC_CALL = /::|\.[A-Za-z_]\w*\s*\(/;
const DOTNET_CALL = /::|\.[A-Za-z_]\w*\s*\(|\.\$[\w:{}()]*\s*\(|\.\(/;
const NUMBER = /^-?\d+(\.\d+)?(kb|mb|gb|tb|pb|l|d)?$/i;

/** An assignment: what is left of its operator, the operator, and the
 * words on its right. The operator sits inside the first word (`$x=…`,
 * `$x.Name=…`, `$x+=1`) or opens a later word (`$x = …`, `$x =Remove-Item`);
 * `at` is that word's index (0 inside the first word). */
interface Assignment { lhs: Part[]; op: string; rhs: Word[]; at: number }

function assignmentRhs(input: Word[]): Assignment | undefined {
  // the lexer reads `*` as a wildcard; `*` right before `=` is the operator
  // `*=` (`$x *= …`, `$x*=…`, 1.0.3 G-b3-1)
  const words = input.map(starEquals);
  const tail = (text: string, rest: Part[]): Word[] => {
    const parts: Part[] = [...(text ? [{ kind: "lit", text, quote: "none" } as Part] : []), ...rest];
    return parts.length ? [{ parts }] : [];
  };
  const first = words[0]!;
  for (let p = 1; p < first.parts.length; p++) {
    const part = first.parts[p]!;
    if (part.kind !== "lit" || part.quote !== "none") continue;
    const m = /(\?\?|[+\-*/%])?=(?!=)/.exec(part.text);
    if (!m) continue;
    const lhs = [...first.parts.slice(0, p), ...(m.index ? [{ ...part, text: part.text.slice(0, m.index) }] : [])];
    return { lhs, op: m[0], rhs: [...tail(part.text.slice(m.index + m[0].length), first.parts.slice(p + 1)), ...words.slice(1)], at: 0 };
  }
  for (let i = 1; i < words.length; i++) {
    const lead = words[i]!.parts[0];
    if (!lead || lead.kind !== "lit" || lead.quote !== "none") continue;
    const op = ASSIGNMENT_OP.exec(lead.text);
    if (op) return { lhs: words.slice(0, i).flatMap((word) => word.parts), op: op[1]!, rhs: [...tail(lead.text.slice(op[0].length), words[i]!.parts.slice(1)), ...words.slice(i + 1)], at: i };
  }
  return undefined;
}

/** The word with a wildcard `*` that opens an `=` (not `==`) as the text `*=`. */
function starEquals(word: Word): Word {
  const at = word.parts.findIndex((part, i) => {
    const next = word.parts[i + 1];
    return part.kind === "glob" && part.text === "*" && next?.kind === "lit" && next.quote === "none" && /^=(?!=)/.test(next.text);
  });
  if (at < 0) return word;
  const next = word.parts[at + 1] as Extract<Part, { kind: "lit" }>;
  return { parts: [...word.parts.slice(0, at), { kind: "lit", text: `*${next.text}`, quote: "none" }, ...word.parts.slice(at + 2)] };
}

/** The statement's assignment, when it is one PowerShell makes: a variable
 * or a cast on the left (`$x`, `$x.Name`, `$x[0]`, `[int]$x`) and the
 * operator right after it. An `=` later in a command (`npm config set a =
 * b`) is an argument, so a command is no assignment. An expression with an
 * operator the reader cannot place (`$a, $b = …`) asks. */
function assignmentOf(words: Word[]): Assignment | undefined {
  const found = assignmentRhs(words);
  if (!found) return undefined;
  const lead = words[0]!.parts[0];
  const leftSide = lead?.kind === "var" || (lead?.kind === "lit" && lead.quote === "none" && lead.text.startsWith("["));
  if (leftSide && found.at <= 1) return found;
  if (lead?.kind === "var" || lead?.kind === "subst") throw new Unreadable("pwsh", "an assignment the reader does not model");
  return undefined;
}

/** A right side that runs nothing: one number, or one word of quoted text
 * and variables only (`'a'`, `"$y"`, `"${y}0"`, `"$($y)"`, `$y`), with a
 * subexpression that is one variable read as that variable. Undefined for
 * anything else (`Get-Item x`, `(…)`, `$y.Name`). */
function bindable(rhs: Word[]): Word | undefined {
  if (rhs.length !== 1) return undefined;
  const word = rhs[0]!;
  if (word.parts.every((part) => part.kind === "lit") && NUMBER.test(literalText(word) ?? "")) return word;
  const parts: Part[] = [];
  for (const part of word.parts) {
    if (part.kind === "lit" && part.quote !== "none") { parts.push(part); continue; }
    // `"~"`: the home folder, as a provider path reads it (`quotedHome`)
    if (part.kind === "tilde") { parts.push(part); continue; }
    if (part.kind === "var" && part.op === undefined) { parts.push(part); continue; }
    if (part.kind === "subst") {
      const one = /^\s*\$(?:\{([^}]+)\}|([A-Za-z0-9_:]+))\s*$/.exec(part.text);
      if (one) { parts.push({ kind: "var", name: (one[1] ?? one[2])!.replace(/:$/, "").toLowerCase(), quote: part.quote }); continue; }
    }
    return undefined;
  }
  return { parts };
}

/** The target of every output redirect in a statement (`> f`, `>>f`, `2> f`,
 * `*>f`, `echo hi>f`), as written. `>&1`-style duplicates are not files. */
function redirectTargets(words: Word[]): Word[] {
  const targets: Word[] = [];
  for (let w = 0; w < words.length; w++) {
    const parts = words[w]!.parts;
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p]!;
      if (part.kind !== "lit" || part.quote !== "none") continue;
      let at = part.text.indexOf(">");
      if (at < 0) continue;
      let end = at + 1;
      if (part.text[end] === ">") end++;
      // `2>&1>f`: a duplicate, then the file
      while (/^&\d?/.test(part.text.slice(end)) && part.text.indexOf(">", end) >= 0) {
        at = part.text.indexOf(">", end);
        end = at + 1;
        if (part.text[end] === ">") end++;
      }
      if (/^&\d?$/.test(part.text.slice(end))) break;
      const rest = part.text.slice(end).replace(/^&\d?/, "");
      const tail: Part[] = [...(rest ? [{ kind: "lit", text: rest, quote: "none" } as Part] : []), ...parts.slice(p + 1)];
      if (tail.length) targets.push({ parts: tail });
      else if (words[w + 1]) targets.push(words[w + 1]!);
      break;
    }
  }
  return targets;
}

/** The name an assignment binds: `$x = …` and `$x=…`, not `$x.Name = …`. */
function assignedName(lhs: Part[]): string | undefined {
  const only = lhs.length === 1 ? lhs[0]! : undefined;
  return only?.kind === "var" && only.op === undefined ? only.name : undefined;
}

/** `Set-Variable d value`, `sv -Name d -Value value`: the name and value, when
 * both are literal or variables. */
function setVariable(args: Word[]): { name: string; value: Word } | undefined {
  let name: string | undefined;
  let value: Word | undefined;
  const positional: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const text = literalText(args[i]!);
    if (text?.startsWith("-")) {
      const option = text.toLowerCase();
      if ("-name".startsWith(option) && option.length >= 2) { name = literalText(args[++i] ?? { parts: [] }); continue; }
      if ("-value".startsWith(option) && option.length >= 2) { value = args[++i]; continue; }
      return undefined;
    }
    positional.push(args[i]!);
  }
  name ??= positional[0] ? literalText(positional.shift()!) : undefined;
  value ??= positional.shift();
  if (name === undefined || !value || positional.length) return undefined;
  const bound = bindable([value]);
  return bound ? { name: name.toLowerCase(), value: bound } : undefined;
}

/** What a Windows statement writes down a pipe (UPSEC 10.3 Windows output
 * rows), computed and never assumed: an emitter's literal words, a file
 * reader's file, a lister's roots, a filter's own input. Anything else is a value. */
const PWSH_EMITTERS = new Set(["write-output", "echo", "write"]);
const PWSH_FILE_READERS = new Set(["get-content", "gc", "cat", "type"]);
const PWSH_LISTERS = new Set(["get-childitem", "gci", "ls", "dir"]);
const PWSH_LISTER_FLAGS = new Set(["-recurse", "-force", "-file", "-directory", "-hidden", "-name"]);
const PWSH_LISTER_VALUES = new Set(["-filter", "-include", "-exclude", "-depth"]);
const PWSH_ITEMS = new Set(["get-item", "gi", "resolve-path", "rvpa"]);
const PWSH_FILTERS = new Set(["where-object", "?", "select-object", "select", "sort-object", "sort"]);
const CMD_EMITTERS = new Set(["echo"]);
const CMD_FILE_READERS = new Set(["type"]);
const CMD_LISTERS = new Set(["dir"]);

const valueOutput = (why: string): Provenance => ({ kind: "value", why });

/** A word that is one quoted string or here-string, and nothing else. */
function stringExpression(word: Word): boolean {
  return word.parts.length > 0 && word.parts.every((part) => part.kind === "lit" && part.quote !== "none");
}

/** Emitted words as the next program reads them: literal text, or a value. */
function emitted(words: Word[], render: (word: Word) => string): Provenance {
  if (!words.every(isPlain)) return valueOutput("emitted text with a value");
  return { kind: "literal", text: words.map(render).join(" "), words };
}

/** A reader of one literal file: that file, read through `resolveWritten`. */
function readFile(args: Word[], ctx: WalkContext, pwsh: boolean): Provenance {
  const only = args.length === 1 ? literalText(args[0]!) : undefined;
  // PowerShell's options start with `-`, so `/tmp/x.sh` is a path; to cmd `/x` is a switch
  if (only === undefined || only.startsWith("-") || (!pwsh && only.startsWith("/"))) return valueOutput("a file reader with options or a value");
  return { kind: "file", path: resolveWritten(ctx, only.replace(/\\/g, "/")) };
}

function pwshOutputOf(words: Word[], input: Provenance | undefined, ctx: WalkContext): Provenance {
  if (words.length === 1 && stringExpression(words[0]!)) return emitted(words, renderPwshWord);
  const first = literalText(words[0]!);
  const call = first === "&" || first === "." ? words.slice(1) : words;
  if (!call.length) return valueOutput("a call");
  const name = resolveName(call[0]!);
  const args = call.slice(1);
  if (name === undefined) return valueOutput("a value");
  if (PWSH_EMITTERS.has(name)) return emitted(args, renderPwshWord);
  if (PWSH_FILE_READERS.has(name)) return readFile(args, ctx, true);
  if (PWSH_FILTERS.has(name)) return input ?? valueOutput("a filter of nothing");
  const roots: Word[] = [];
  if (PWSH_LISTERS.has(name) || PWSH_ITEMS.has(name)) {
    // a pattern value (`-Filter *.log`) is fixed text with wildcards in it
    const fixed = (word: Word | undefined) => !!word && word.parts.every((part) => part.kind === "lit" || part.kind === "tilde" || part.kind === "glob");
    for (let i = 0; i < args.length; i++) {
      const text = literalText(args[i]!);
      if (text === undefined) {
        if (!isPlain(args[i]!)) return valueOutput("a lister given a value");
        roots.push(args[i]!);
        continue;
      }
      const option = text.toLowerCase();
      if (option.startsWith("-")) {
        if (!PWSH_LISTERS.has(name)) return valueOutput("an item lookup with options");
        if (PWSH_LISTER_FLAGS.has(option)) continue;
        if (PWSH_LISTER_VALUES.has(option) && fixed(args[i + 1])) { i++; continue; }
        return valueOutput(`${name} ${text}`);
      }
      roots.push(args[i]!);
    }
    if (!roots.length && PWSH_ITEMS.has(name)) return valueOutput("an item lookup of nothing");
    return { kind: "roots", roots: roots.length ? roots : [{ parts: [{ kind: "lit", text: ".", quote: "none" }] }] };
  }
  return valueOutput(`the output of ${name}`);
}

/** cmd's output rows: `echo`, `type` of one file, `dir` with only `/b`, `/s`, `/a…`. */
function cmdOutputOf(words: Word[] | undefined, ctx: WalkContext): Provenance {
  if (!words?.length) return valueOutput("the output of a block");
  const name = resolveName(words[0]!)?.replace(/\.(exe|com)$/, "");
  const args = words.slice(1);
  if (name !== undefined && CMD_EMITTERS.has(name)) return emitted(args, renderCmdWord);
  if (name !== undefined && CMD_FILE_READERS.has(name)) return readFile(args, ctx, false);
  if (name !== undefined && CMD_LISTERS.has(name)) {
    const roots: Word[] = [];
    for (const arg of args) {
      const text = literalText(arg);
      if (text === undefined) return valueOutput("dir given a value");
      if (/^\/(b|s|a[-a-z]*)$/i.test(text)) continue;
      if (text.startsWith("/")) return valueOutput(`dir ${text}`);
      roots.push(arg);
    }
    return { kind: "roots", roots: roots.length ? roots : [{ parts: [{ kind: "lit", text: ".", quote: "none" }] }] };
  }
  return valueOutput(`the output of ${name ?? "a value"}`);
}

/** A nested PowerShell or cmd given no text to run reads its commands from
 * its input: literal input is walked, a file this text wrote as written, a
 * download as `runsRemote` says; any other input asks. */
export function walkShellInput<H>(pwsh: boolean, stdin: Provenance, ctx: WalkContext, visitor: Visitor<H>, hops = 0): H | null {
  if (hops > MAX_DEPTH) throw new Unreadable("depth");
  switch (stdin.kind) {
    case "literal": {
      // the input is the program: its commands have nothing left to read
      const inner = fork(ctx, true);
      delete inner.stdin;
      const hit = pwsh ? walkPwsh(stdin.text, inner, visitor) : walkCmd(stdin.text, inner, visitor);
      if (!hit) keepBranchWrites(ctx, inner);
      return hit;
    }
    case "file": { const written = ctx.written.get(resolveWritten(ctx, stdin.path)); return written ? walkShellInput(pwsh, written, ctx, visitor, hops + 1) : null; }
    case "remote": runsRemote(!!ctx.elevated); return null;
    case "roots": case "value": throw new Unreadable("expansion", "a shell reads a value on its input");
  }
}

/** What a nested `powershell`/`pwsh` or `cmd` runs, read from its own
 * arguments (UPSEC 10.6). `text`: `-Command <text>`, `-CommandWithArgs`,
 * `cmd /c <text>`, or Windows PowerShell's first positional word, which is
 * its command. `stdin`: `-Command -`, `-File -` and the `-c -` forms read
 * their code from standard input (`explicit`), as a shell given nothing to
 * run does. `file`: `-File <path>`, or `pwsh`'s first positional word,
 * which is its script. `-EncodedCommand` and `-EncodedArguments` ask. */
export type NestedProgram = { kind: "text"; words: Word[] } | { kind: "stdin"; explicit: boolean } | { kind: "file"; word: Word };

/** PowerShell's own parameters that take a value, by full name and alias. */
const PWSH_VALUE_PARAMETERS = ["-executionpolicy", "-windowstyle", "-workingdirectory", "-configurationname", "-configurationfile", "-custompipename", "-inputformat", "-outputformat", "-psconsolefile", "-version", "-settingsfile"];
const PWSH_VALUE_ALIASES = new Set(["-ex", "-ep", "-w", "-wd", "-config", "-inp", "-if", "-o", "-of", "-v", "-settings"]);
/** `-name` or an abbreviation of it at least `min` long (PowerShell takes any unique prefix). */
const abbreviates = (text: string, name: string, min = 2) => text.length >= min && name.startsWith(text);

export function nestedProgram(program: string, args: Word[]): NestedProgram {
  const name = program.toLowerCase().replace(/\.exe$/, "");
  if (name === "cmd") {
    for (let i = 0; i < args.length; i++) {
      const text = (literalText(args[i]!) ?? "").toLowerCase();
      if (text === "/c" || text === "/k" || text === "/r") return { kind: "text", words: args.slice(i + 1) };
      // `cmd /cdel x`: the text may follow the switch with no space
      if (/^\/[ckr]./.test(text)) return { kind: "text", words: [{ parts: [{ kind: "lit", text: literalText(args[i]!)!.slice(2), quote: "single" }] }, ...args.slice(i + 1)] };
    }
    return { kind: "stdin", explicit: false };
  }
  for (let i = 0; i < args.length; i++) {
    const raw = literalText(args[i]!);
    // a word the text does not fix may be any parameter
    if (raw === undefined) throw new Unreadable("expansion", `a value in the arguments of ${program}`);
    const text = raw.toLowerCase();
    if (text === "-") return { kind: "stdin", explicit: true };
    const option = text.replace(/^\//, "-").replace(/:.*$/, "");
    if (option === "-ec" || abbreviates(option, "-encodedcommand") || abbreviates(option, "-encodedarguments", 9) || option === "-ea") throw new Unreadable("pwsh", "-EncodedCommand");
    if (!text.startsWith("-")) return name === "powershell" ? { kind: "text", words: args.slice(i) } : { kind: "file", word: args[i]! };
    // `-Command:<text>`, `-File:<path>`: the value after the colon is the
    // option's own value (1.0.3 A-b1-1), as the colon form of any parameter
    const glued: Word[] = /:./.test(text) ? [{ parts: [{ kind: "lit", text: raw.slice(raw.indexOf(":") + 1), quote: "single" }] }] : [];
    if (option === "-cwa" || abbreviates(option, "-commandwithargs", 9) || abbreviates(option, "-command")) {
      const rest = [...glued, ...args.slice(i + 1)];
      if (rest.length === 0 || literalText(rest[0]!) === "-") return { kind: "stdin", explicit: true };
      return { kind: "text", words: rest };
    }
    if (abbreviates(option, "-file")) {
      const script = glued[0] ?? args[i + 1];
      if (!script || literalText(script) === "-") return { kind: "stdin", explicit: true };
      return { kind: "file", word: script };
    }
    if (!text.includes(":") && (PWSH_VALUE_ALIASES.has(option) || PWSH_VALUE_PARAMETERS.some((full) => abbreviates(option, full, 3)))) i++;
  }
  return { kind: "stdin", explicit: false };
}

/** Run what a nested PowerShell or cmd is given, other than text: its input,
 * or a script file. Input it reads as code that the text does not fix asks
 * when the shell was told to read it (`-Command -`); a shell left to read
 * an interactive terminal runs nothing this text says. A script this text
 * wrote is walked as written; any other script file is one the reader does
 * not see, and asks (1.0.4 F1: fail closed). */
export function walkNestedInput<H>(pwsh: boolean, program: NestedProgram & { kind: "stdin" | "file" }, stdin: Provenance | undefined, ctx: WalkContext, visitor: Visitor<H>): H | null {
  if (program.kind === "file") {
    const path = literalText(program.word);
    if (path === undefined) throw new Unreadable("expansion", "a shell runs a script a value names");
    if (!ctx.written.has(resolveWritten(ctx, path))) throw new Unreadable("pwsh", "a shell runs a script file the reader does not see");
    return walkShellInput(pwsh, { kind: "file", path }, ctx, visitor);
  }
  if (stdin) return walkShellInput(pwsh, stdin, ctx, visitor);
  if (program.explicit) throw new Unreadable("expansion", "a shell reads its commands from input the text does not fix");
  return null;
}

/** Cmdlets that act on the items piped into them when no path is given: the
 * delete, move, rename and ACL families. */
const PIPELINE_TARGETS = new Set(["remove-item", "ri", "move-item", "mi", "rename-item", "rni", "set-acl"]);
const PATH_PARAMETERS = new Set(["-path", "-literalpath", "-lp", "-pspath"]);
const VALUE_PARAMETERS = new Set([
  "-filter", "-include", "-exclude", "-credential", "-stream", "-erroraction", "-ea", "-warningaction", "-wa", "-informationaction", "-infa",
  "-errorvariable", "-ev", "-warningvariable", "-wv", "-informationvariable", "-iv", "-outvariable", "-ov", "-outbuffer", "-ob", "-pipelinevariable", "-pv",
  "-destination", "-newname", "-aclobject",
]);

/** Does a cmdlet name its own path: a positional word, or `-Path`/`-LiteralPath`? */
function namesPath(args: Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const text = literalText(args[i]!);
    if (text === undefined || !text.startsWith("-")) return true;
    const option = text.toLowerCase().replace(/:.*$/, "");
    if (PATH_PARAMETERS.has(option)) return true;
    if (VALUE_PARAMETERS.has(option) && !text.includes(":")) i++;
  }
  return false;
}

/** The operands the piped items become (UPSEC 10.6): a lister's roots, one
 * literal per line, the items of a list file, or one value. */
function pipelineOperands(stdin: Provenance, ctx: WalkContext, hops = 0): Word[] {
  if (hops > MAX_DEPTH) throw new Unreadable("depth");
  switch (stdin.kind) {
    case "roots": return stdin.roots;
    case "literal": return stdin.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => ({ parts: [{ kind: "lit", text: line, quote: "single" }] }));
    case "file": { const written = ctx.written.get(resolveWritten(ctx, stdin.path)); return written ? pipelineOperands(written, ctx, hops + 1) : [fromFileWord(stdin.path)]; }
    case "remote": case "value": return [{ parts: [{ kind: "var", name: "-pipeline-input", quote: "none" }] }];
  }
}

// ── What the PowerShell reader models, and what it does not (1.0.4 F1) ──
//
// FAIL CLOSED: the reader approves only what it models in full. A program
// that hands what it is given to something the reader cannot see (another
// process, a scheduler, a service, WMI, a Linux distribution, an
// interpreter's code, a script file) is not modelled: the command asks, at
// every level, No limits included. This is ONE list: the "Always allow" keys
// (server/auto-approve.ts) and the verdict both read it, so they cannot drift.

/** How the reader takes a runner:
 *  - `launcher`: runs something the reader cannot see. Asks, always.
 *  - `interpreter`: a language runtime. Its inline code, a script file or
 *    code on its input asks; on its own (`python -m pytest`,
 *    `node --version`) it is an ordinary program.
 *  - `read`: a keyword or cmdlet whose operands the reader walks itself
 *    (`foreach`, `ForEach-Object { … }`, `return <pipeline>`).
 * Every runner, whatever its kind, has no "Always allow" key: a grant to one
 * would be a grant to whatever it is handed. */
export type PowerShellRunner = "launcher" | "interpreter" | "read";

const LAUNCHERS = new Set([
  // text or a script block run as code
  "invoke-expression", "iex", "invoke-command", "icm", "invoke-history", "ihy", "r", "add-type",
  // another process, a job, an item's own program
  "start-process", "saps", "start", "start-job", "sajb", "start-threadjob", "invoke-item", "ii", "invoke-pester",
  // WMI and CIM, the scheduler, services, remoting, events
  "invoke-wmimethod", "iwmi", "invoke-cimmethod", "set-wmiinstance", "swmi", "register-wmievent", "register-cimindicationevent",
  "register-objectevent", "register-engineevent", "register-scheduledtask", "register-scheduledjob", "new-scheduledtaskaction",
  "set-scheduledtask", "start-scheduledtask", "new-service", "new-pssession", "enter-pssession",
  // names that change what a later name runs
  "set-alias", "sal", "new-alias", "nal", "import-alias", "ipal", "import-module", "ipmo",
  // native launchers
  "wmic", "schtasks", "at", "sc", "forfiles", "runas", "sudo", "gsudo", "conhost", "wt", "wsl", "wslhost", "bash", "sh", "zsh", "fish", "dash",
  "ksh", "csh", "tcsh", "ash", "mksh", "cscript", "wscript", "mshta", "rundll32", "regsvr32", "msiexec", "installutil", "msbuild",
  "regasm", "regsvcs", "cmstp", "pcalua", "bitsadmin", "explorer", "powershell_ise", "pwsh-preview",
]);
/** A WSL distribution's own launcher (`ubuntu2204.exe run …`). */
const DISTRO_LAUNCHER = /^(ubuntu[\d.]*|debian|kali(-linux)?|opensuse.*|sles.*|suse.*|alpine|fedora.*|oraclelinux.*|almalinux.*|rockylinux.*|centos.*|archlinux|arch|pengwin|wlinux|clear-linux.*)$/;
const PIPELINE_KEYWORDS = new Set(["return", "throw", "exit"]);
const READ_RUNNERS = new Set([
  "foreach-object", "%", "where-object", "?", "new-object", "receive-job", "measure-command", "trace-command",
  ...PIPELINE_KEYWORDS, "break", "continue", "trap", "try", "catch", "finally", "using", "param", "filter", "workflow", "parallel", "sequence",
  "inlinescript", "data", "dynamicparam", "begin", "process", "end", "class", "enum", "configuration", "foreach", "switch", "if", "elseif",
  "else", "while", "do", "until", "for", "function",
]);

/** A name with its folder and its `.exe`/`.com`/`.cmd`/`.bat` taken off, lower case. */
function programBase(name: string): string {
  return name.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.(exe|com|cmd|bat)$/, "");
}

/** The interpreter a name is, by its language key, or undefined. */
function interpreterOf(base: string): string | undefined {
  if (/^(py|pyw|pythonw[0-9.]*)$/.test(base)) return "python";
  return interpreterKey(base);
}

/** What the reader does with a program name, or undefined for an ordinary one. */
export function powershellRunner(name: string): PowerShellRunner | undefined {
  const base = programBase(name);
  if (LAUNCHERS.has(base) || DISTRO_LAUNCHER.test(base)) return "launcher";
  if (interpreterOf(base) !== undefined) return "interpreter";
  if (READ_RUNNERS.has(base)) return "read";
  return undefined;
}

/** Why an interpreter runs code the reader cannot see, or undefined when it
 * runs none: inline code, code from its input, or a script file. */
function interpreterRuns(base: string, args: Word[], stdin: Provenance | undefined): string | undefined {
  const key = interpreterOf(base)!;
  const inline = INLINE_CODE[key];
  if (key === "rscript" && rReadsProfile(args.map(literalText))) return "a profile R reads first";
  for (let i = 0; i < args.length; i++) {
    const text = literalText(args[i]!);
    if (text === undefined) return "an interpreter given a value";
    if (key === "python" && /^-[A-Za-z]*c/.test(text)) return "inline code";
    if (inline && text !== "" && inline.test(text)) return "inline code";
    // `node --eval=<code>`, `perl -e<code>` (1.0.3 A-b1-1)
    if (attachedInlineCode(key, args[i]!)) return "inline code";
    if (text === "-") return "code from its input";
    if (key === "python" && pythonModuleLoads(text, args[i + 1] ? literalText(args[i + 1]!) : undefined)) return "a module the reader does not see";
    if (key === "python" && /^-[bBdEhiIOqsSuvV]*m/.test(text)) return undefined;
    if (text === "--") return args[i + 1] ? "a script file" : undefined;
    // code a deno/bun option loads first is a file the reader is not shown (1.0.5 r4, reader-gaps r3)
    if ((key === "deno" || key === "bun") && runnerOption(key, text) === "preload") return "code loaded first";
    // `node -r x`, `ruby -I dir`, `perl -MX`, `php -d auto_prepend_file=x`:
    // the same list the POSIX reader reads (1.0.5 r8, server/shell/loaders.ts)
    if (loadsCodeFirst(key, text, args[i + 1] ? literalText(args[i + 1]!) : undefined)) return "code loaded first";
    if (text.startsWith("-")) { if (takesValue(key, text)) i++; continue; }
    // deno and bun take a subcommand (`bun install`, `deno test`); `run`
    // names a package script, or a file when it has a folder or an extension
    if (key === "deno" || key === "bun") {
      if (text !== "run") return /[\\/.]/.test(text) ? "a script file" : undefined;
      // the run's options come before its script, as the POSIX reader reads
      // them (walk.ts): one that loads code first, or one the reader does not
      // know (it may take the next word), asks
      let at = i + 1;
      for (; at < args.length; at++) {
        const option = literalText(args[at]!);
        if (option === undefined) return "an interpreter given a value";
        if (!option.startsWith("-")) break;
        if (option === "--") { at++; break; }
        const kind = runnerOption(key, option);
        if (kind === "preload") return "code loaded first";
        if (kind === "unknown") return "an option the reader does not know";
        if (kind === "valued") at++;
      }
      const target = args[at] ? literalText(args[at]!) : undefined;
      if (args[at] && target === undefined) return "an interpreter given a value";
      return target === undefined || /[\\/.]/.test(target) ? "a script file" : undefined;
    }
    return "a script file";
  }
  return stdin ? "code from its input" : undefined;
}

/** `ForEach-Object Delete`, `% -MemberName Kill`: a member called on every
 * piped item (a .NET call by name). Script blocks are walked as scripts. */
function callsMember(args: Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    const text = literalText(word);
    if (text === undefined) {
      if (word.parts.length === 1 && word.parts[0]!.kind === "subst") continue;
      return true;
    }
    const option = text.toLowerCase().replace(/:.*$/, "");
    if (!option.startsWith("-")) return true;
    if (abbreviates(option, "-membername")) return true;
    if (["-throttlelimit", "-timeoutseconds", "-inputobject"].some((full) => abbreviates(option, full, 3)) && !text.includes(":")) i++;
  }
  return false;
}

/** Program names that are a file the reader cannot read: a name with a
 * folder (`.\w.ps1`, `.\w`, `C:\x\run.bat`) unless it is a native `.exe`
 * or `.com`; under cmd also a bare name with a script extension, since cmd
 * looks in the current folder first. A bare name under PowerShell is looked
 * up on PATH only, as `npm` and `git` are. */
const SCRIPT_EXTENSION = /\.(ps1|psm1|psd1|bat|cmd|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|py|pyw|pyz|sh|bash|rb|pl|php|lua|hta|msc|lnk|scr|pif|cpl|jar|reg|inf|url)$/i;
function scriptFile(spelled: string, name: string, dialect: "pwsh" | "cmd"): boolean {
  if (/[\\/]/.test(spelled) || spelled.startsWith("~")) return !/\.(exe|com)$/i.test(name);
  return dialect === "cmd" && SCRIPT_EXTENSION.test(name);
}

/** Throws when a program, as the reader resolved it, is one it does not
 * model: a launcher, an interpreter running code, a script file. */
function unmodelled(name: string, spelled: string, args: Word[], stdin: Provenance | undefined, dialect: "pwsh" | "cmd", ctx: WalkContext, literalProgram: string | undefined): void {
  // Drive-relative Bash still launches code.
  const runner = powershellRunner(name) ?? (/^[a-z]:bash(?:\.exe)?$/i.test(name) ? "launcher" : undefined);
  // WIN-PWSH-1018 H1: only the exact bare word has its handed PATH identity
  // checked in always-ask.ts. Other spellings keep the launcher hold.
  const literalBash = literalProgram !== undefined && /^bash$/i.test(literalProgram);
  if (runner === "launcher" && dialect === "pwsh" && ctx.windowsBash && literalBash && /^bash$/i.test(name)
      && !stdin && args.length === 2 && literalText(args[0]!) === "-c"
      && args[1]!.parts.every(part => part.kind === "lit" && part.quote === "single")) {
    const payload = literalText(args[1]!);
    if (payload !== undefined) { ctx.windowsBash.push(payload); return; }
  }
  if (runner === "launcher") throw new Unreadable(dialect, `${name} runs something the reader does not see`);
  if (runner === "interpreter") {
    // a loader variable this read set or named reaches it (1.0.5 r8)
    markLoaderRunner(ctx.loaders, name);
    const why = interpreterRuns(programBase(name), args, stdin);
    // `bun run build` after `… > build`: deno and bun run a file by a bare name
    if (/^(deno|bun)$/.test(interpreterOf(programBase(name)) ?? "") && args.some((arg) => { const text = literalText(arg); return text !== undefined && ctx.written.has(resolveWritten(ctx, text)); })) throw new Unreadable(dialect, `${name} runs a file this text wrote`);
    // 1.0.8 (fallback, as 1.0.7): inline code PowerShell or cmd hands an
    // interpreter is not read; it asks
    if (why) throw new Unreadable(dialect, `${name}: ${why}`);
  }
  if (scriptFile(spelled, name, dialect)) throw new Unreadable(dialect, `${spelled} is a script file the reader does not see`);
}

/** `env …`, `sudo`-style wrappers and POSIX shells PowerShell or cmd hands a command to, walked as the POSIX reader walks them,
 *  except that an interpreter reached from there asks (walk.ts windowsForeign), as bare `python -c` does here. */
function foreignFromWindows<H>(program: string, args: Word[], ctx: WalkContext, visitor: Visitor<H>, stdin: Provenance | undefined): H | null | undefined {
  const outer = ctx.windowsForeign;
  ctx.windowsForeign = true;
  try { return walkForeignExecutor(program, args, ctx, visitor, stdin); } finally { ctx.windowsForeign = outer; }
}

/** The dialect a driver's pinned shell form runs command text in: `pwsh`
 * for `powershell.exe -Command` (Codex and every ACP engine on Windows), or
 * undefined for a POSIX shell. The driver stamps it on its ask, so the text
 * is read as PowerShell whatever it starts with. */
export function shellDialectOf(form: readonly string[] | undefined): "pwsh" | undefined {
  const program = form?.[0];
  return program !== undefined && (programBase(program) === "powershell" || programBase(program) === "pwsh") ? "pwsh" : undefined;
}

/** One closed form of a read command. Every word must fit it: a word it does
 * not name, a shortened switch, a value that is not written out, and the stage
 * is not a read. `words` are the positional words in order, `flags` the
 * switches that stand alone, `values` the switches that take the next word. */
type ReadWord = "path" | "name" | "number" | "text";
interface ReadForm { words: ReadWord[]; flags: Set<string>; values: Map<string, ReadWord> }
const readForm = (words: ReadWord[], flags = "", values: Record<string, ReadWord> = {}): ReadForm =>
  ({ words, flags: new Set(flags.split(" ").filter(Boolean)), values: new Map(Object.entries({ erroraction: "name", ...values })) });
const formsOf = (forms: [string, ReadForm][]): Map<string, ReadForm> =>
  new Map(forms.flatMap(([names, form]) => names.split(" ").map((name): [string, ReadForm] => [name, form])));
const WHERE_TO: Record<string, ReadWord> = { path: "path", literalpath: "path" };
/** A statement no pipe feeds: the only forms that name a path. Left off on
 * purpose: every `Format-*` (Format-Volume erases a disk), and no provider or
 * network path fits a `path` word. */
const READ_SOURCES = formsOf([
  ["get-childitem gci dir ls", readForm(["path"], "recurse force file directory name hidden", { ...WHERE_TO, depth: "number", filter: "text", include: "text", exclude: "text" })],
  ["get-item gi", readForm(["path"], "force", WHERE_TO)],
  ["get-content gc type cat", readForm(["path"], "raw", { ...WHERE_TO, totalcount: "number", tail: "number", first: "number", head: "number" })],
  ["get-itemproperty gp", readForm(["path", "name"], "", { ...WHERE_TO, name: "name" })],
  ["get-itempropertyvalue gpv", readForm(["path", "name"], "", { ...WHERE_TO, name: "name" })],
  ["test-path", readForm(["path"], "", { ...WHERE_TO, pathtype: "name" })],
  ["resolve-path rvpa", readForm(["path"], "relative", WHERE_TO)],
  ["split-path", readForm(["path"], "parent leaf leafbase extension qualifier noqualifier isabsolute", WHERE_TO)],
  ["join-path", readForm(["path", "path"], "", { path: "path", childpath: "path" })],
  ["get-location gl", readForm([])],
  ["get-filehash", readForm(["path"], "", { ...WHERE_TO, algorithm: "name" })],
  ["get-acl", readForm(["path"], "", WHERE_TO)],
  ["select-string sls", readForm(["text", "path"], "simplematch casesensitive notmatch quiet list", { ...WHERE_TO, pattern: "text", context: "number" })],
]);
/** A stage a pipe feeds: it reads the item and names no path. `ForEach-Object`
 * and `Where-Object` have their own forms in `pipedStageFits`. Left off on
 * purpose: the `sort` alias (native `sort` has an output file option). */
const READ_STAGES = formsOf([
  ["select-string sls", readForm(["text"], "simplematch casesensitive notmatch quiet list", { pattern: "text", context: "number" })],
  ["select-object select", readForm(["name"], "unique", { first: "number", last: "number", skip: "number", property: "name", expandproperty: "name" })],
  ["sort-object", readForm(["name"], "descending unique", { property: "name" })],
  ["group-object group", readForm(["name"], "noelement", { property: "name" })],
  ["measure-object measure", readForm(["name"], "line word character sum average maximum minimum", { property: "name" })],
  ["get-unique gu more get-member gm out-null out-host oh convertfrom-json convertfrom-csv", readForm([])],
  ["out-string", readForm([], "stream", { width: "number" })],
  ["convertto-json", readForm([], "compress", { depth: "number" })],
  ["convertto-csv", readForm([], "notypeinformation")],
  ["findstr", readForm(["text"])],
]);
/** Stages that run a script block on each item. */
const BLOCK_STAGES = new Set(["foreach-object", "%", "where-object", "where", "?"]);
const WHERE_STAGES = new Set(["where-object", "where", "?"]);
/** Every name a read counts under: the protected-path rule lets one name any
 * path when the engine's whole text fits these forms (`wholeRead` in `walkPwsh`). */
export const PWSH_READ_ONLY = new Set([...READ_SOURCES.keys(), ...READ_STAGES.keys(), ...BLOCK_STAGES]);
/** The only text a read counts in: one line of printable ASCII, no comment,
 * no backtick. PowerShell ends a line at a carriage return, this lexer at a
 * line feed, and it reads characters this lexer does not as blanks, quotes and
 * dashes: such text is not proved to be the one pipeline it looks like. */
const ONE_PLAIN_LINE = /^[\x20-\x22\x24-\x5f\x61-\x7e\t]*$/;

const nullTarget = (word: Word): boolean => {
  const only = word.parts.length === 1 ? word.parts[0]! : undefined;
  return (only?.kind === "var" && only.name === "null" && only.op === undefined) || /^nul$/i.test(literalText(word) ?? "");
};

/** Does a statement send output to a file (`> f`), not to `$null` or `NUL`? */
const writesOutput = (words: Word[]): boolean => redirectTargets(words).some((target) => !nullTarget(target));

/** `$_`, `$_.Name`, `$_.Name.Trim()`: the piped item, its properties, allowed methods. */
function itemValue(word: Word): boolean {
  const [item, tail, ...rest] = word.parts;
  if (item?.kind !== "var" || item.op !== undefined || (item.name !== "_" && item.name !== "psitem") || rest.length) return false;
  return !tail || (tail.kind === "lit" && tail.quote === "none" && (PROPERTIES.test(tail.text) || PURE_CALLS.test(tail.text)));
}

/** A block that only reads the piped item: one word (`$_.ToUpper()`). Nothing
 * else is a read: a block may keep the item, assign to it, call a member by a
 * computed name, or convert it (`-as 'System.IO.StreamWriter'` opens a file). */
function blockReadsItem(body: string): boolean {
  // a read in both readings of the text (READ_TWO_WAYS), never in one only
  return [false, true].every((legacy) => {
    const { statements } = lexPwsh(body, legacy);
    const words = statements[0]?.words ?? [];
    return statements.length === 1 && words.length === 1 && itemValue(words[0]!);
  });
}

/** A drive path or a relative one, in plain characters. No provider
 * (`Function:`), no network or device path (`\\.\`), no switch. */
const PLAIN_PATH = /^(?![-\\/]{2}|-)(?:[A-Za-z]:)?[\w .\-\\/*?~]*$/;
const PLAIN_NAME = /^[A-Za-z_]\w*(?:,[A-Za-z_]\w*)*$/;
const PLAIN_TEXT = /^[\w.*?\-\\/:]+$/;
const WHERE_COMPARE = /^-[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch)$/i;

/** The word when it is written out: plain characters and `*` or `?`, nothing
 * this text computes. */
function plainText(word: Word): string | undefined {
  let out = "";
  for (const part of word.parts) {
    if (part.kind !== "lit" && part.kind !== "glob") return undefined;
    out += part.text;
  }
  return out;
}

/** Is this word written out, and of this kind? */
function plainWord(word: Word | undefined, kind: ReadWord): boolean {
  const text = word && plainText(word);
  if (!word || !text) return false;
  if (kind === "path") return PLAIN_PATH.test(text);
  if (kind === "name") return PLAIN_NAME.test(text);
  if (kind === "number") return /^\d+$/.test(text);
  return !text.includes("$") && word.parts.every((part) => part.kind === "glob" || (part.kind === "lit" && (part.quote !== "none" || PLAIN_TEXT.test(part.text))));
}

/** The words of a stage without its redirects. `writesOutput` has already held
 * any that reaches a file. */
function stageWords(words: Word[]): Word[] {
  const kept: Word[] = [];
  for (let at = 0; at < words.length; at++) {
    const lead = words[at]!.parts.slice(0, 2).map((part) => (part.kind === "glob" || (part.kind === "lit" && part.quote === "none") ? part.text : "")).join("");
    if (!/^[\d*]?>/.test(lead)) kept.push(words[at]!);
    else if (plainText(words[at]!)?.endsWith(">")) at++;
  }
  return kept;
}

function fitsForm(words: Word[], form: ReadForm): boolean {
  let positional = 0;
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!;
    const text = plainText(word);
    if (!text) return false;
    const head = word.parts[0];
    if (text.startsWith("-") && head?.kind === "lit" && head.quote === "none") {
      const name = text.slice(1).toLowerCase();
      if (form.flags.has(name)) continue;
      const kind = form.values.get(name);
      at++;
      if (!kind || !plainWord(words[at], kind)) return false;
      continue;
    }
    const kind = form.words[positional++];
    if (!kind || !plainWord(word, kind)) return false;
  }
  return true;
}

function pipedStageFits(name: string, words: Word[]): boolean {
  if (BLOCK_STAGES.has(name)) {
    const part = words.length === 1 && words[0]!.parts.length === 1 ? words[0]!.parts[0] : undefined;
    if (part?.kind === "subst" && part.block === true && blockReadsItem(part.text)) return true;
    return WHERE_STAGES.has(name) && words.length === 3 && plainWord(words[0], "name") && WHERE_COMPARE.test(literalText(words[1]!) ?? "") && plainWord(words[2], "text");
  }
  const form = READ_STAGES.get(name);
  return form !== undefined && fitsForm(words, form);
}

function readStageWords<H>(words: Word[], piped: boolean, visitor: Visitor<H>): boolean {
  const head = words[0]!.parts[0];
  const program = literalText(words[0]!);
  if (program === undefined || head?.kind !== "lit" || head.quote !== "none" || !visitor.readOnly || writesOutput(words)) return false;
  const args = words.slice(1);
  const kept = stageWords(args);
  const name = program.toLowerCase();
  const source = READ_SOURCES.get(name);
  if (!(piped ? pipedStageFits(name, kept) : source !== undefined && fitsForm(kept, source))) return false;
  return visitor.readOnly({ program: { text: program, dialect: "windows" }, args, wholeRead: true });
}

/** Is this one pipeline stage a read that fits its closed form? A word the
 * reader cannot place is not. */
function pwshReadStage<H>(words: Word[], piped: boolean, visitor: Visitor<H>): boolean {
  try {
    return readStageWords(words, piped, visitor);
  } catch (error) {
    if (error instanceof Unreadable) return false;
    throw error;
  }
}

/** A pipeline's first word that writes a value and runs nothing: a quoted
 * string, or a value or string with allowed methods. */
const leadValue = (words: Word[]): boolean => words.length === 1 && (stringExpression(words[0]!) || pureMemberCall(words[0]!));

/** Methods with no effect on any object a read pipeline hands on (a string, a
 * file, a process, a service, a table). `Replace`, `Insert` and `Remove` are
 * off: FileInfo.Replace swaps files. A name proves nothing about an object the
 * text built (`Add-Member` can install a `Trim`), so these count only in the
 * one-pipeline shape, where nothing before them can have built one. */
const PURE_METHODS = "ToUpper|ToLower|ToUpperInvariant|ToLowerInvariant|Trim|TrimStart|TrimEnd|Substring|StartsWith|EndsWith|PadLeft|PadRight|IndexOf|LastIndexOf|Contains|ToString|Split";
const PURE_ARGUMENT = String.raw`(?:'[^'"$\x60\u2018-\u201E]*'|"[^'"$\x60\u2018-\u201E]*"|\d+)`;
const PROPERTIES = /^(?:\.[A-Za-z_]\w*)+$/;
const PURE_CALLS = new RegExp(String.raw`^(?:\.[A-Za-z_]\w*)*(?:\.(?:${PURE_METHODS})\(\s*(?:${PURE_ARGUMENT}\s*(?:,\s*${PURE_ARGUMENT}\s*)*)?\)(?:\.[A-Za-z_]\w*)*)+$`, "i");

/** `$_.ToUpper()`, `$_.Name.Trim()`, `'a,b'.Split(',')`: a value or a quoted
 * string, then only allowed methods with literal arguments. */
function pureMemberCall(word: Word): boolean {
  const tail = word.parts[word.parts.length - 1];
  if (word.parts.length < 2 || tail?.kind !== "lit" || tail.quote !== "none" || !PURE_CALLS.test(tail.text)) return false;
  return word.parts.slice(0, -1).every((part) => (part.kind === "var" && part.op === undefined) || (part.kind === "lit" && part.quote !== "none"));
}

/** The word as a .NET call test reads it: a subexpression's or a block's text
 * is walked as a script of its own, so it is left out here. */
function memberText(word: Word): string {
  return renderPwshWord({ parts: word.parts.map((part) => (part.kind === "subst" ? { ...part, text: "" } : part)) });
}

/** PowerShell's expression operators: `"a" -f $x`, `'x' + $y`. */
const EXPRESSION_OPERATOR = /^(-[ci]?(eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|replace|contains|notcontains|in|notin|split)|-(is|isnot|as|and|or|xor|not|band|bor|bxor|bnot|shl|shr|join|f)|[+*/%]|-|\.\.)$/i;

const FOLDER_LIST = /^foreach[ \t]+\(\$d[ \t]+in[ \t]+'(?:Desktop|Documents|Downloads)'(?:[ \t]*,[ \t]*'(?:Desktop|Documents|Downloads)')*\)[ \t]*\{(.*)\}$/i;
const DESKTOP_LIST = /^\$d[ \t]*=[ \t]*\[Environment\]::GetFolderPath\('Desktop'\);[ \t]*\$d;[ \t]*(.+)$/i;
const LIST_STAGES = [
  /^Select-Object (?:Mode|Length|LastWriteTime|Name|FullName)(?:, *(?:Mode|Length|LastWriteTime|Name|FullName))*$/i,
  /^Format-(?:Table(?: -AutoSize)?|List)$/i,
  /^Out-String(?: -Width [1-9]\d{0,3})?$/i,
];

/** Only whole, single-line commands. A string result needs a separate workspace check before reading file contents. */
export function pwshFolderRead(text: string): boolean | string {
  if (/[\r\n]/.test(text)) return false;
  const line = text.trim();
  const loop = FOLDER_LIST.exec(line);
  const desktop = DESKTOP_LIST.exec(line);
  const [source, ...stages] = (loop?.[1] ?? desktop?.[1] ?? line).split("|").map(stage => stage.trim());
  if (!loop && !desktop) {
    if (stages.length !== 1 || !/^ForEach-Object +\{ *(?:\$_\.FullName; *)?Get-Content +\$_\.FullName *\}$/i.test(stages[0]!)) return false;
    const match = /^Get-ChildItem -Path (?:'([^']+)'|"([^"]+)"|(\S+)) -Recurse -Filter [\w-]+\.txt(?: -ErrorAction SilentlyContinue)?$/i.exec(source!);
    const path = match?.[1] ?? match?.[2] ?? match?.[3];
    return path && /^[\p{L}\p{M}\p{N}_.: /\\-]+$/u.test(path) ? path : false;
  }
  const list = source!.replace(/[ \t]+/g, " ");
  if (loop ? !/^Get-ChildItem -Path \(Join-Path \$env:USERPROFILE \$d\) -Filter [\w-]+\.txt -Recurse(?: -ErrorAction SilentlyContinue)?$/i.test(list)
    : !/^Get-ChildItem(?: -Force)? \(Join-Path \$d '[\w-]+'\)$/i.test(list)) return false;
  return stages.every(stage => LIST_STAGES.some(form => form.test(stage.replace(/[ \t]+/g, " "))));
}

export function walkPwsh<H>(text: string, ctx: WalkContext, visitor: Visitor<H>, legacyOnly = false): H | null {
  if (ctx.depth > MAX_DEPTH) throw new Unreadable("depth");
  if (text.length > MAX_TEXT_CHARS) throw new Unreadable("length");
  if (ctx.pwshStamped && visitor.readOnly && pwshFolderRead(text) === true) return null;
  const loader = mentionsLoaderVariable(text, "pwsh");
  if (loader) markLoaderVariable(ctx.loaders, loader);
  // inside the reading as before 1.0.14, every nested script is read that way too
  if (legacyOnly) return walkPwshLexed(text, ctx, visitor, true);
  // READER-PS-VARIANTS: text PowerShell reads differently from the reader
  // before 1.0.14 is read both ways, from the same start; a hit in either cards
  const before = READ_TWO_WAYS.test(text) ? fork(ctx) : undefined;
  // the same text at the same level: it keeps this level's stamp, which `fork`
  // never copies so a nested shell stays unstamped
  if (before) {
    if (ctx.pwshStamped) before.pwshStamped = true;
    if (ctx.pureMembers) before.pureMembers = true;
  }
  const hit = walkPwshLexed(text, ctx, visitor, false);
  if (hit || !before) return hit;
  const legacyHit = walkPwshLexed(text, before, visitor, true);
  keepBranchWrites(ctx, before);
  return legacyHit;
}

function walkPwshLexed<H>(text: string, ctx: WalkContext, visitor: Visitor<H>, legacy: boolean): H | null {
  const { statements, nested } = lexPwsh(text, legacy);
  // a read-only command counts only when the engine's whole text is one
  // pipeline of reads: no earlier statement can have kept a value, built an
  // object or changed what a name runs, and no block or subexpression hides
  // one. Any other text reads as it did (Sean's rule: a wrong read never lets a wipe through).
  const reads = statements.map((statement) => pwshReadStage(statement.words, statement.piped === true, visitor));
  const wholeRead = ctx.pwshStamped === true && ONE_PLAIN_LINE.test(text) && statements.every((statement, at) => (at === 0 ? reads[0]! || leadValue(statement.words) : statement.piped && reads[at]!));
  for (const inner of nested) {
    const branch = fork(ctx, true);
    if (wholeRead) branch.pureMembers = true;
    const hit = walkPwsh(inner, branch, visitor, legacy);
    if (hit) return hit;
    keepBranchWrites(ctx, branch);
  }
  // an output that goes on to a stage that does not read takes any read-only
  // name off the list, those of the first list too (`ls C:\Windows | Clear-Content`)
  const readsOn = statements.map(() => true);
  for (let at = statements.length - 2; at >= 0; at--) if (statements[at + 1]!.piped) readsOn[at] = reads[at + 1]! && readsOn[at + 1]!;
  // what the statement before writes down the pipe, when one joins them
  let carried: Provenance | undefined;
  for (const [at, statement] of statements.entries()) {
    // a statement no pipe feeds reads what this shell was given (a nested
    // `pwsh -Command` or `cmd /c` reached by a pipe, UPSEC 10.6)
    const stdin = statement.piped ? carried : ctx.stdin;
    const words = statement.words;
    // an assignment writes what its right side writes
    const rhs = assignmentOf(words)?.rhs;
    const output = rhs ? rhs : words;
    carried = output.length ? pwshOutputOf(output, stdin, ctx) : valueOutput("an empty right side");
    // a redirect: its target read through the names this text bound
    if (visitor.pwshRedirect) {
      for (const target of redirectTargets(words)) {
        // `2>$null` throws the output away, in text PowerShell itself runs. To
        // a POSIX shell `$null` is a variable that can name any file.
        if (ctx.pwshStamped && nullTarget(target)) continue;
        const hit = visitor.pwshRedirect(target, candidatesOf(target, ctx), ctx);
        if (hit) return hit;
      }
    }
    // a .NET call (`[IO.Directory]::Delete(…)`, `$x.Delete()`) runs code the
    // reader does not model. An allowed method (`$_.ToUpper()`) passes as an
    // expression or for a read stage, in the one-pipeline shape
    const head = (rhs ?? words)[0];
    const member = (word: Word) => (printedString(word) ? STATIC_CALL : DOTNET_CALL).test(memberText(word))
      && !(pureMemberCall(word) && (ctx.pureMembers || (wholeRead && (word === head || reads[at]))));
    if (words.some(member)) {
      // a .NET call that names a physical drive (`[IO.File]::WriteAllBytes('\\.\PhysicalDrive0', …)`) is a disk write
      if (words.some((word) => PHYSICAL_DRIVE.test(renderPwshWord(word)))) {
        const hit = visitor.command(simpleCommand(".net-call", words, ctx), ctx);
        if (hit) return hit;
      }
      throw new Unreadable("pwsh", "a .NET call");
    }
    // 1.0.9 D2: `& { … }` that is the whole text runs only its block, which
    // was walked above (`nested`) from this same place. Beside other
    // statements its folder changes would reach them, so there it still asks.
    if (statements.length === 1 && !statement.piped && blockCall(words)) continue;
    const hit = pwshStatement(words, stdin, ctx, visitor, 0, !readsOn[at]! || writesOutput(words), wholeRead);
    if (hit) return hit;
    recordPwshWrites(words, ctx);
    // `$null = Set-Content c.txt …`: the right side's command writes too
    if (rhs) recordPwshWrites(rhs, ctx);
  }
  return null;
}

/** cmd commands that write a file a later command can name. */
const CMD_WRITES = new Set(["copy", "xcopy", "robocopy", "move", "ren", "rename", "curl", "certutil", "expand", "tar"]);

/** As recordPwshWrites, for cmd: a `>`/`>>` redirect's literal target and
 * every literal word a write command is given (switches aside). */
function recordCmdWrites(program: string, args: Word[], redirects: Array<{ op: string; target: Word }>, ctx: WalkContext): void {
  const record = (text: string | undefined) => { if (text) ctx.written.set(resolveWritten(ctx, text), UNREAD_WRITE); };
  for (const { op, target } of redirects) if (op !== "<") record(literalText(target));
  if (!CMD_WRITES.has(program)) return;
  for (const arg of args) { const text = literalText(arg); if (text !== undefined && !text.startsWith("/") && !text.startsWith("-")) record(text); }
}

/** Cmdlets (and their aliases) that write a file a later statement can name. */
const WRITE_CMDLETS = new Set(["set-content", "sc", "add-content", "ac", "out-file", "tee-object", "tee", "new-item", "ni", "copy-item", "copy", "cp", "cpi",
  "move-item", "move", "mv", "mi", "rename-item", "ren", "rni", "invoke-webrequest", "iwr", "curl", "wget", "invoke-restmethod", "irm", "expand-archive",
  "export-csv", "epcsv", "export-clixml", "start-bitstransfer"]);
const UNREAD_WRITE: Provenance = { kind: "value", why: "a file a PowerShell statement wrote" };

/** 1.0.8: a file written inside a block, a group, a nested shell or a cmd
 * `if`/`for` body (each walked on a fork) stays written for what follows, so
 * inline code that later runs or deletes it asks. Only adds asks: a name the
 * branch wrote differently is held as a value. */
function keepBranchWrites(ctx: WalkContext, branch: WalkContext): void {
  for (const [path, provenance] of branch.written) {
    const known = ctx.written.get(path);
    if (!known) ctx.written.set(path, provenance);
    else if (known !== provenance && JSON.stringify(known) !== JSON.stringify(provenance)) ctx.written.set(path, UNREAD_WRITE);
  }
}

/** 1.0.8 (inline code read as the POSIX reader reads it): the files a
 * statement may have written are recorded, so inline code that later runs or
 * deletes with one of their names asks, as on the POSIX reader. A redirect's
 * literal target, and every literal word a write cmdlet is given (its value
 * words too: an extra name only adds an ask). Their content is never read:
 * a script run from one stays one the reader does not see. */
function recordPwshWrites(words: Word[], ctx: WalkContext): void {
  const record = (text: string | undefined) => { if (text) ctx.written.set(resolveWritten(ctx, text), UNREAD_WRITE); };
  for (const target of redirectTargets(words)) record(literalText(target));
  let call = literalText(words[0] ?? { parts: [] }) === "&" ? words.slice(1) : words;
  // `return Set-Content x …`: the keyword's operand is the command
  while (call.length > 1 && PIPELINE_KEYWORDS.has(literalText(call[0]!)?.toLowerCase() ?? "")) call = call.slice(1);
  const program = call[0] ? literalText(call[0])?.toLowerCase().replace(/\.exe$/, "") : undefined;
  if (program === undefined || !WRITE_CMDLETS.has(program)) return;
  for (const word of call.slice(1)) {
    const text = literalText(word);
    if (text === undefined) continue;
    record(text.startsWith("-") ? (text.includes(":") ? text.slice(text.indexOf(":") + 1) : undefined) : text);
  }
}

/** `& { … }`: the call operator and one literal script block, nothing else. */
function blockCall(words: Word[]): boolean {
  const block = words[1]?.parts;
  return words.length === 2 && literalText(words[0]!) === "&" && block?.length === 1 && block[0]!.kind === "subst" && block[0]!.block === true;
}

/** The statement's words without its output redirects (`> f`, `>> f`,
 * `2> f`, `*>f`, `2>&1`), whose targets `walkPwsh` checks on its own.
 * Undefined when a `>` sits inside a word the reader does not split. */
function withoutRedirects(words: Word[]): Word[] | undefined {
  const kept: Word[] = [];
  for (let w = 0; w < words.length; w++) {
    const word = words[w]!;
    const text = literalText(word);
    const unquoted = word.parts.every((part) => part.kind !== "lit" || part.quote === "none");
    const op = text !== undefined && unquoted ? /^([1-6*]?>>?)(&[1-6])?(.*)$/s.exec(text) : null;
    if (op) {
      // `> f` takes the next word as its target; `>f` and `2>&1` carry their own
      if (!op[2] && !op[3]) { if (!words[w + 1]) return undefined; w++; }
      else if (op[2] && op[3]) return undefined;
      continue;
    }
    if (word.parts.some((part) => part.kind === "lit" && part.quote === "none" && part.text.includes(">"))) return undefined;
    kept.push(word);
  }
  return kept;
}

/** Text PowerShell only prints: quoted literals and plain variables
 * (`'a'`, `"label: $env:X"`, a here-string). No subexpression, no member. */
function printedString(word: Word): boolean {
  return word.parts.length > 0 && word.parts.some((part) => part.kind === "lit")
    && word.parts.every((part) => (part.kind === "lit" && part.quote !== "none") || (part.kind === "var" && part.op === undefined && part.quote === "double"));
}

/** One statement: an assignment, an expression, or a call. */
function pwshStatement<H>(words: Word[], stdin: Provenance | undefined, ctx: WalkContext, visitor: Visitor<H>, hops: number, flows: boolean, wholeRead: boolean): H | null {
  if (hops > MAX_DEPTH) throw new Unreadable("depth");
  if (!words.length) return null;
  // `$x = 'a'`, `$x = "$y"`, `$x = 'a', 'b'` bind a value that runs nothing;
  // any other right side (`$x = Get-ChildItem`, `$x ??= Remove-Item …`) is
  // read as the statement it is, and the name holds a value the reader does
  // not follow
  const assignment = assignmentOf(words);
  if (assignment) {
    const name = assignedName(assignment.lhs);
    // `$x.Name = …`, `$x[0] = …`, `[int]$x = …`: a name the reader does
    // not rebind holds a value it does not follow from here on
    if (name === undefined) for (const part of assignment.lhs) if (part.kind === "var") { ctx.bound.set(part.name, null); ctx.arrays.delete(part.name); }
    const value = bindable(assignment.rhs);
    const list = value ? undefined : commaList(assignment.rhs);
    const elements = list?.map((element) => bindable([element]));
    if (value || (elements && elements.every((element) => element !== undefined))) {
      if (name !== undefined) {
        if (assignment.op !== "=") ctx.bound.set(name, null);
        else if (value) { ctx.bound.set(name, expandWord(value, ctx)); ctx.arrays.delete(name); }
        else { ctx.bound.set(name, elements!.flatMap((element) => expandWord(element!, ctx))); ctx.arrays.add(name); }
      }
      return null;
    }
    if (name !== undefined) { ctx.bound.set(name, null); ctx.arrays.delete(name); }
    return pwshStatement(assignment.rhs, stdin, ctx, visitor, hops + 1, true, false);
  }
  const first = literalText(words[0]!);
  const called = first === "&" || first === ".";
  const call = called ? words.slice(1) : words;
  if (call.length === 0) return null;
  if (!called) {
    const lead = call[0]!.parts[0];
    // `$_.Length -gt 1mb`, `(Get-Item x).Name`: an expression, not a call
    // (calling a value takes `&`, which is read below and asks)
    if (lead && (lead.kind === "var" || lead.kind === "subst")) {
      if (call.length === 1 || EXPRESSION_OPERATOR.test(literalText(call[1]!) ?? "")) return null;
      throw new Unreadable("dynamic-name", renderPwshWord(call[0]!));
    }
    // `[int]$x`, `[void](…)`: a cast or a type, its subexpressions walked.
    // Additional command arguments cannot turn an expression into a literal executable.
    if (lead?.kind === "lit" && lead.quote === "none" && lead.text.startsWith("[")) {
      if (call.length === 1 || EXPRESSION_OPERATOR.test(literalText(call[1]!) ?? "")) return null;
      throw new Unreadable("dynamic-name", renderPwshWord(call[0]!));
    }
    // `1 + 2`, `-1`
    const text = literalText(call[0]!);
    if (text !== undefined && NUMBER.test(text)) return null;
    // 1.0.9 D2: a printed string, alone or redirected to a file (`'hi' > f`,
    // `@"…$env:X…"@ | Out-File f`): it runs nothing; the redirect target was
    // checked in walkPwsh
    const printed = withoutRedirects(call);
    if (printed?.length === 1 && printedString(printed[0]!)) return null;
    if (stringExpression(call[0]!)) {
      // `'text'`, `"a" -f $x`: a string expression, written down the pipe
      if (call.length === 1 || EXPRESSION_OPERATOR.test(literalText(call[1]!) ?? "")) return null;
      // `"cmd" /c …`: a quoted name with words after it. PowerShell refuses
      // it as an expression; the reader does not guess, it reads the shell
      // the name spells, and asks for any other name
      const quoted = resolveName(call[0]!);
      if (quoted === undefined || !(POWERSHELLS.has(programBase(quoted)) || CMDS.has(programBase(quoted)))) {
        throw new Unreadable("dynamic-name", `a quoted program name ${renderPwshWord(call[0]!)}`);
      }
    }
  }
  const name = resolveName(call[0]!);
  if (name === undefined) throw new Unreadable("dynamic-name", renderPwshWord(call[0]!));
  let program = name.replace(/\.(exe|com|cmd|bat)$/, "");
  if (EVALS.has(program)) {
    // A literal here-string piped into iex is executable text, not an
    // unknown value. Preserve any known wipe before the unreadable hold.
    if (stdin?.kind === "literal" && call.length === 1) {
      const hit = walkPwsh(stdin.text, fork(ctx, true), visitor);
      if (hit) return hit;
    }
    throw new Unreadable("dynamic-eval", program);
  }
  // `return Remove-Item x`: the keyword's operand is a pipeline of its own
  if (!called && PIPELINE_KEYWORDS.has(program)) return pwshStatement(call.slice(1), stdin, ctx, visitor, hops + 1, flows, false);
  const args = splitCommas(call.slice(1));
  if (program === "set-variable" || program === "sv") {
    const set = setVariable(args);
    if (!set) throw new Unreadable("pwsh", "Set-Variable with a value the reader does not follow");
    ctx.bound.set(set.name, expandWord(set.value, ctx));
    ctx.arrays.delete(set.name);
    return null;
  }
  const alias = DELETE_ALIASES[program];
  if (alias) {
    // `rmdir -Recurse -Force ~` is Remove-Item under its alias; `rd /s` is cmd's
    const texts = args.map(literalText);
    const dashed = texts.some((text) => text !== undefined && /^-[A-Za-z]/.test(text));
    const slashed = texts.some((text) => text !== undefined && /^\/[a-z]+$/i.test(text));
    if (dashed && slashed) throw new Unreadable("pwsh", `${program} with both -Parameters and /switches`);
    // given piped items, the alias is PowerShell's: cmd's delete takes no pipe
    program = dashed || (stdin && !slashed) ? "remove-item" : alias;
  }
  if (POWERSHELLS.has(program) || CMDS.has(program)) {
    const pwsh = POWERSHELLS.has(program);
    const run = nestedProgram(program, args);
    if (run.kind === "text") {
      // the text the inner shell runs has to be fixed by this text
      if (run.words.some((word) => !word.parts.every((part) => part.kind === "lit" || part.kind === "tilde"))) throw new Unreadable("expansion", `a value in text ${program} runs`);
      const inner = run.words.map(renderPwshWord).join(" ");
      const nestedCtx = fork(ctx, true);
      if (stdin) nestedCtx.stdin = stdin;
      const hit = pwsh ? walkPwsh(inner, nestedCtx, visitor) : walkCmd(inner, nestedCtx, visitor);
      if (!hit) keepBranchWrites(ctx, nestedCtx);
      return hit;
    }
    // `-Command -`, `-File`, or nothing to run: its input or its script
    return walkNestedInput(pwsh, run, stdin, ctx, visitor);
  }
  // a launcher, an interpreter's code, a script file: not modelled, so it asks
  const literalProgram = call[0]!.parts.some(part => part.kind === "lit" && part.quote === "none" && /[(){}]/.test(part.text))
    ? undefined : literalText(call[0]!);
  unmodelled(name, renderPwshWord(call[0]!), args, stdin, "pwsh", ctx, literalProgram);
  if ((program === "foreach-object" || program === "%") && callsMember(args)) throw new Unreadable("pwsh", "ForEach-Object calls a member on every item");
  // `env …`, `sudo`-style wrappers: walked as the POSIX reader walks them,
  // reading what the pipe before them writes
  if (powershellRunner(name) !== "interpreter") {
    const foreign = foreignFromWindows(program, args, ctx, visitor, stdin);
    if (foreign !== undefined) return foreign;
  }
  // piped items are the operands of a delete, move, rename or ACL cmdlet that names no path
  const operands = stdin && PIPELINE_TARGETS.has(program) && !namesPath(args) ? [...args, ...pipelineOperands(stdin, ctx)] : args;
  const spelled = literalText(call[0]!);
  return visitor.command(simpleCommand(program, operands, ctx, { ...(spelled !== undefined ? { program: { text: spelled, dialect: "windows" as const } } : {}), outputFlows: flows, wholeRead }), ctx);
}

// cmd: its own language, with its own tokenizer (UPSEC 3.5).

type CmdToken =
  | { kind: "word"; word: Word }
  | { kind: "op"; op: "&" | "&&" | "||" | "|" | "\n" | "(" | ")" }
  | { kind: "redirect"; op: string; target?: Word };

const CMD_BLANK = " \t\r";
/** cmd keywords the reader does not model: they ask. */
const CMD_UNMODELED = new Set(["goto", "setlocal", "endlocal", "shift", "set"]);
/** cmd's folder changes; `cd /d` takes the drive along. */
const CD_NAMES = new Set(["cd", "chdir", "pushd"]);
const START_FLAGS = new Set(["/b", "/wait", "/min", "/max", "/low", "/normal", "/high", "/realtime", "/abovenormal", "/belownormal", "/i", "/separate", "/shared"]);

/** cmd text as cmd reads it: `rem` and `::` at a statement start comment to
 * the physical newline (`&` included); `#` is a character; `^` escapes the
 * next character and `^⏎` continues the line; `"` toggles quoting, inside
 * which only `"` is special; `&`, `&&`, `||`, `|` and newlines separate;
 * `(` and `)` make blocks; `%NAME%`, `!NAME!`, `%%i`, `%~dpi` and `%i` are
 * values; `@` at a statement start is dropped. */
export function lexCmd(s: string): CmdToken[] {
  if (s.length > MAX_TEXT_CHARS) throw new Unreadable("length");
  const tokens: CmdToken[] = [];
  let parts: Part[] = [];
  let i = 0;
  let depth = 0;
  let atStart = true;
  let quoted = false;
  let redirect: string | undefined;
  const lit = (text: string, quote: Quote) => {
    const last = parts[parts.length - 1];
    if (last && last.kind === "lit" && last.quote === quote) last.text += text;
    else parts.push({ kind: "lit", text, quote });
  };
  const endWord = () => {
    if (parts.length) {
      const word = { parts };
      if (redirect !== undefined) { tokens.push({ kind: "redirect", op: redirect, target: word }); redirect = undefined; } else tokens.push({ kind: "word", word });
      atStart = false;
    }
    parts = [];
  };
  const op = (o: "&" | "&&" | "||" | "|" | "\n" | "(" | ")") => {
    endWord();
    if (redirect !== undefined) throw new Unreadable("cmd", `${redirect} without a target`);
    tokens.push({ kind: "op", op: o });
    atStart = true;
  };
  const variable = (quote: Quote): boolean => {
    const rest = s.slice(i, i + 256);
    const forVar = /^%%?~([A-Za-z]*(?:\$[^:%\s]*:)?)([A-Za-z0-9])|^%%([A-Za-z])/.exec(rest);
    if (forVar) {
      // `%~i` and `%~fi` are the item itself (unquoted, made full); any other
      // modifier (`%~dpi`, the item's parent) is a value of its own, never
      // the item's binding
      const modifiers = forVar[1] ?? "";
      const letter = forVar[2] ?? forVar[3]!;
      const name = modifiers === "" || /^f+$/i.test(modifiers) ? `%${letter}` : `%~${modifiers}${letter}`;
      parts.push({ kind: "var", name, quote });
      i += forVar[0].length;
      return true;
    }
    const env = /^%([^%\s]+)%/.exec(rest);
    if (env) { parts.push({ kind: "var", name: env[1]!.toUpperCase(), quote }); i += env[0].length; return true; }
    const single = /^%([A-Za-z0-9*])/.exec(rest);
    if (single) { parts.push({ kind: "var", name: `%${single[1]}`, quote }); i += single[0].length; return true; }
    const delayed = /^!([^!\s]+)!/.exec(rest);
    if (delayed) { parts.push({ kind: "var", name: `!${delayed[1]!.toUpperCase()}`, quote }); i += delayed[0].length; return true; }
    return false;
  };
  while (i < s.length) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') { quoted = false; i++; continue; }
      if (c === "\n") throw new Unreadable("quote", '" in cmd text');
      if ((c === "%" || c === "!") && variable("double")) continue;
      lit(c, "double");
      i++;
      continue;
    }
    if (atStart && parts.length === 0) {
      if (CMD_BLANK.includes(c)) { i++; continue; }
      if (c === "@") { i++; continue; }
      if (s.startsWith("::", i) || /^rem(\s|$)/i.test(s.slice(i, i + 4))) {
        while (i < s.length && s[i] !== "\n") i++;
        continue;
      }
    }
    if (c === "^") {
      const next = s[i + 1];
      if (next === undefined) { i++; continue; }
      if (next === "\n") { i += 2; continue; }
      lit(next, "none");
      i += 2;
      continue;
    }
    if (c === '"') { quoted = true; if (!parts.length) lit("", "double"); i++; continue; }
    if (CMD_BLANK.includes(c)) { endWord(); i++; continue; }
    if (c === "\n") { op("\n"); i++; continue; }
    if (c === "&") { if (s[i + 1] === "&") { op("&&"); i += 2; } else { op("&"); i++; } continue; }
    if (c === "|") { if (s[i + 1] === "|") { op("||"); i += 2; } else { op("|"); i++; } continue; }
    if (c === "(" && parts.length === 0) { op("("); depth++; i++; continue; }
    if (c === ")" && depth > 0) { op(")"); depth--; i++; continue; }
    const fd = parts.length === 0 && /^[0-9]>/.test(s.slice(i, i + 2));
    if (c === ">" || c === "<" || fd) {
      endWord();
      const m = /^[0-9]?(>>|>|<)(&[0-9])?/.exec(s.slice(i))!;
      i += m[0].length;
      // `2>&1` duplicates a descriptor; `< f` reads
      if (!m[2]) redirect = m[1]!;
      continue;
    }
    if ((c === "%" || c === "!") && variable("none")) continue;
    lit(c, "none");
    i++;
  }
  if (quoted) throw new Unreadable("quote", '" in cmd text');
  endWord();
  if (redirect !== undefined) throw new Unreadable("cmd", `${redirect} without a target`);
  if (depth > 0) throw new Unreadable("cmd", "( without )");
  return tokens;
}

/** The items one word of a cmd `for` list stands for, as words: split at
 * unquoted `,`, `;` and `=`; a `*` or `?` (quoted or not) is a wildcard cmd
 * matches against files, so it is a glob part; values stay values. */
function cmdForItems(word: Word): Word[] {
  const items: Word[] = [];
  let parts: Part[] = [];
  const push = () => { if (parts.length) items.push({ parts }); parts = []; };
  for (const part of word.parts) {
    if (part.kind !== "lit") { parts.push(part); continue; }
    let text = "";
    const flush = () => { if (text) parts.push({ kind: "lit", text, quote: part.quote }); text = ""; };
    for (const c of part.text) {
      if (part.quote === "none" && (c === "," || c === ";" || c === "=")) { flush(); push(); continue; }
      if (c === "*" || c === "?") { flush(); parts.push({ kind: "glob", text: c }); continue; }
      text += c;
    }
    flush();
  }
  push();
  return items;
}

/** A `for` variable is put in once, as cmd matched or listed it: a wildcard
 * item is the files it matched, not a pattern the shell globs again. Only
 * an item with a blank in it is split again by the command, so only then is
 * it a value that may stand for several words. */
function forItemWord(word: Word, state: WalkContext): Word {
  return {
    parts: word.parts.map((part) => {
      if (part.kind !== "var" || part.quote !== "none" || !part.name.startsWith("%")) return part;
      const values = state.bound.get(part.name);
      const unsplit = !!values && values.every((value) => value.parts.every((p) => p.kind !== "lit" || !/\s/.test(p.text)));
      return unsplit ? { ...part, quote: "double" as const } : part;
    }),
  };
}

/** A cmd word written back as cmd text, for a nested `cmd /c`. */
function renderCmdWord(word: Word): string {
  return word.parts.map((part) => (part.kind === "lit" ? part.text : part.kind === "var" ? (part.name.startsWith("%") ? part.name : part.name.startsWith("!") ? `${part.name}!` : `%${part.name}%`) : "")).join("");
}

/** The variables a cmd `set` may name and still be read past: names that
 * only change how a program reports, never which program or code runs
 * (Grok r1: a denylist missed `GIT_EXTERNAL_DIFF`, `npm_config_*` and
 * caret spellings of pinned names). The name is the lexed one. */
const CMD_SET_INERT = new Set(["NODE_ENV", "CI", "FORCE_COLOR", "NO_COLOR", "TZ", "LANG", "LANGUAGE", "LC_ALL"]);

/** `NAME=value` with a literal name and value and an inert name. */
function plainCmdSet(word: Word): boolean {
  const text = literalText(word);
  const set = text === undefined ? null : /^([A-Za-z_][A-Za-z0-9_]*)=([^\r\n]*)$/.exec(text);
  return set !== null && CMD_SET_INERT.has(set[1]!.toUpperCase());
}

const bareCmd = (token: CmdToken | undefined): string | undefined => (token?.kind === "word" ? literalText(token.word)?.toLowerCase() : undefined);

/** Walk cmd text: every statement, `for` bodies with the loop variable bound
 * to a literal list, both blocks of an `if`, `call`, `start` and `cmd /c`
 * looked through. */
export function walkCmd<H>(text: string, ctx: WalkContext, visitor: Visitor<H>): H | null {
  if (ctx.depth > MAX_DEPTH) throw new Unreadable("depth");
  const loader = mentionsLoaderVariable(text, "pwsh");
  if (loader) markLoaderVariable(ctx.loaders, loader);
  const tokens = lexCmd(text);
  let pos = 0;
  const separator = (token: CmdToken | undefined) => token?.kind === "op" && token.op !== "(" && token.op !== ")";
  // the words of the last simple statement, for what it writes down a pipe
  let lastWords: Word[] | undefined;

  const list = (state: WalkContext, inBlock: boolean): H | null => {
    for (;;) {
      // whether the separator before this statement was the pipe (UPSEC 10.6)
      let piped = false;
      while (separator(tokens[pos])) { piped = (tokens[pos] as { op: string }).op === "|"; pos++; }
      const token = tokens[pos];
      if (!token) { if (inBlock) throw new Unreadable("cmd", "( without )"); return null; }
      if (token.kind === "op" && token.op === ")") {
        if (!inBlock) throw new Unreadable("cmd", ") without (");
        pos++;
        return null;
      }
      const hit = statement(state, piped);
      if (hit) return hit;
    }
  };

  const statement = (state: WalkContext, piped = false): H | null => {
    const token = tokens[pos];
    if (token?.kind === "op" && token.op === "(") { pos++; const hit = list(state, true); lastWords = undefined; return hit; }
    const keyword = bareCmd(token);
    if (keyword === "for") { const hit = forStatement(state); lastWords = undefined; return hit; }
    if (keyword === "if") { const hit = ifStatement(state); lastWords = undefined; return hit; }
    const words: Word[] = [];
    const redirects: Array<{ op: string; target: Word }> = [];
    for (;;) {
      const next = tokens[pos];
      if (!next || next.kind === "op") break;
      pos++;
      if (next.kind === "redirect") { if (next.target) redirects.push({ op: next.op, target: next.target }); continue; }
      words.push(next.word);
    }
    if (tokens[pos]?.kind === "op" && (tokens[pos] as { op: string }).op === "(") throw new Unreadable("cmd", "( inside a statement");
    const stdin = piped ? cmdOutputOf(lastWords, state) : state.stdin;
    lastWords = words;
    return simple(words, redirects, state, stdin);
  };

  const forStatement = (state: WalkContext): H | null => {
    pos++;
    let unknown = false;
    let lines = false;
    while (tokens[pos]?.kind === "word" && (bareCmd(tokens[pos]) ?? "").startsWith("/")) {
      const option = bareCmd(tokens[pos])!;
      pos++;
      if (/^\/[fdrl]$/.test(option)) unknown = true;
      if (option === "/f") lines = true;
      // `/f "options"`, `/r folder`: a value before the variable
      if ((option === "/f" || option === "/r") && tokens[pos]?.kind === "word" && !((tokens[pos] as { word: Word }).word.parts[0]?.kind === "var")) pos++;
    }
    const variableToken = tokens[pos];
    const variable = variableToken?.kind === "word" && variableToken.word.parts.length === 1 && variableToken.word.parts[0]!.kind === "var" ? variableToken.word.parts[0]!.name : undefined;
    if (!variable || !variable.startsWith("%")) throw new Unreadable("cmd", "for without a variable");
    pos++;
    if (bareCmd(tokens[pos]) !== "in") throw new Unreadable("cmd", "for without in");
    pos++;
    const open = tokens[pos];
    if (open?.kind !== "op" || open.op !== "(") throw new Unreadable("cmd", "for without a list");
    pos++;
    const items: Word[] = [];
    for (;;) {
      const next = tokens[pos];
      if (!next) throw new Unreadable("cmd", "for list without )");
      pos++;
      if (next.kind === "op" && next.op === ")") break;
      if (next.kind !== "word") throw new Unreadable("cmd", "for list");
      // `for /f %i in ('command')`: the list is a command's output, a command the reader does not run
      if (lines && /^['`]/.test(renderCmdWord(next.word))) throw new Unreadable("cmd", "for /f runs a command");
      // items are separated by blanks, commas and semicolons (outside quotes)
      for (const item of cmdForItems(next.word)) items.push(item);
    }
    if (bareCmd(tokens[pos]) !== "do") throw new Unreadable("cmd", "for without do");
    pos++;
    const body = fork(state);
    const values = items.flatMap((item) => expandWord(item, state));
    const literal = !unknown && values.every((value) => value.parts.every((part) => part.kind !== "var" && part.kind !== "subst"));
    body.bound.set(variable, literal ? values : null);
    const hit = statement(body);
    if (!hit) keepBranchWrites(state, body);
    return hit;
  };

  const ifStatement = (state: WalkContext): H | null => {
    pos++;
    const word = () => { const t = tokens[pos]; if (t?.kind !== "word") throw new Unreadable("cmd", "if without a condition"); pos++; return t.word; };
    while (bareCmd(tokens[pos]) === "/i" || bareCmd(tokens[pos]) === "not") pos++;
    const lead = bareCmd(tokens[pos]);
    if (lead === "exist" || lead === "defined" || lead === "errorlevel" || lead === "cmdextversion") { pos++; word(); }
    else {
      const left = word();
      const next = bareCmd(tokens[pos]);
      if (next !== undefined && /^(==|equ|neq|lss|leq|gtr|geq)$/.test(next)) { pos++; word(); }
      else if (!renderCmdWord(left).includes("==")) throw new Unreadable("cmd", "if condition");
    }
    const then = fork(state);
    const hit = statement(then);
    if (hit) return hit;
    keepBranchWrites(state, then);
    if (bareCmd(tokens[pos]) === "else") {
      pos++;
      const otherwise = fork(state);
      const other = statement(otherwise);
      if (!other) keepBranchWrites(state, otherwise);
      return other;
    }
    return null;
  };

  const simple = (words: Word[], redirects: Array<{ op: string; target: Word }>, state: WalkContext, stdin?: Provenance): H | null => {
    for (const { op: redirectOp, target } of redirects) {
      if (redirectOp === "<" || !visitor.pwshRedirect) continue;
      const hit = visitor.pwshRedirect(target, candidatesOf(target, state), state);
      if (hit) return hit;
    }
    let rest = words;
    for (;;) {
      if (rest.length === 0) return null;
      const resolved = resolveName(rest[0]!);
      if (resolved === undefined) throw new Unreadable("dynamic-name", renderCmdWord(rest[0]!));
      const name = resolved.replace(/\.(exe|com|bat|cmd)$/, "");
      // 1.0.9 D2: `set NAME=value` (`set "NAME=value"`), all literal, sets a
      // plain variable and runs nothing. `%NAME%` later on the same line is
      // still the value cmd read before it ran, a value the reader does not
      // follow. Switches (`/a`, `/p`), listing, and any name outside
      // CMD_SET_INERT still ask.
      if (name === "set" && rest.length === 2 && plainCmdSet(rest[1]!)) return null;
      if (CMD_UNMODELED.has(name)) throw new Unreadable("cmd", name);
      if (name === "call") { rest = rest.slice(1); continue; }
      if (name === "start") {
        let i = 1;
        // a quoted first argument is the window title
        if (rest[i] && rest[i]!.parts[0]?.kind === "lit" && (rest[i]!.parts[0] as { quote: Quote }).quote === "double") i++;
        for (; i < rest.length; i++) {
          const option = (literalText(rest[i]!) ?? "").toLowerCase();
          if (START_FLAGS.has(option) || /^\/(node|affinity)$/.test(option)) { if (/^\/(node|affinity)$/.test(option)) i++; continue; }
          if (option === "/d") { i++; continue; }
          break;
        }
        rest = rest.slice(i);
        continue;
      }
      const args = rest.slice(1);
      if (CMDS.has(name) || POWERSHELLS.has(name)) {
        const pwsh = POWERSHELLS.has(name);
        const run = nestedProgram(name, args);
        // `-Command -`, `-File`, or nothing to run: its input or its script
        if (run.kind !== "text") return walkNestedInput(pwsh, run, stdin, state, visitor);
        const inner = run.words;
        // a `%i` reaches the inner cmd as written (an interactive line does
        // not expand it); `%NAME%` and `!NAME!` are values the outer one fills in
        if (inner.some((word) => !word.parts.every((part) => part.kind === "lit" || (part.kind === "var" && part.name.startsWith("%"))))) throw new Unreadable("expansion", `a value in text ${name} runs`);
        const innerText = inner.map(renderCmdWord).join(" ");
        const nested = fork(state, true);
        if (stdin) nested.stdin = stdin;
        const hit = pwsh ? walkPwsh(innerText, nested, visitor) : walkCmd(innerText, nested, visitor);
        if (!hit) keepBranchWrites(state, nested);
        return hit;
      }
      const program = name === "rmdir" ? "rd" : name === "erase" ? "del" : name;
      // a launcher, an interpreter's code, a script file: not modelled, so it asks
      unmodelled(resolved, renderCmdWord(rest[0]!), args, stdin, "cmd", state, literalText(rest[0]!));
      // `cd /d C:\x`: `/d` also changes the drive; the folder is the operand after it
      const operands = CD_NAMES.has(program) ? args.filter((arg) => !/^\/d$/i.test(literalText(arg) ?? "")) : args;
      // `env …`, `sudo`-style wrappers: walked as the POSIX reader walks them
      // cmd's own delete commands take no piped paths, so nothing is appended
      if (powershellRunner(resolved) !== "interpreter") {
        const foreign = foreignFromWindows(program, operands, state, visitor, stdin);
        if (foreign !== undefined) return foreign;
      }
      const spelled = literalText(rest[0]!);
      const hit = visitor.command(simpleCommand(program, operands.map((arg) => forItemWord(arg, state)), state, spelled !== undefined ? { program: { text: spelled, dialect: "windows" } } : {}), state);
      if (!hit) recordCmdWrites(program, args, redirects, state);
      return hit;
    }
  };

  return list(ctx, false);
}

/** Which Windows reader this text is for: a cmdlet, a .NET call or
 * `powershell` is PowerShell; `cmd` is cmd; a name both shells have (`rd`,
 * `rmdir`, `del`, `erase`, `format`) is read under both. Null for text that
 * starts the way a POSIX shell's does. */
export function looksLikePowerShell(text: string): "pwsh" | "cmd" | "both" | null {
  // a static .NET call: `[IO.File]::WriteAllBytes(…)`
  if (/^\s*\[[A-Za-z][\w.]*\]::[A-Za-z]/.test(text)) return "pwsh";
  // `$x = …` opens PowerShell text; in a POSIX shell it would run `=…`
  if (/^\s*\$[A-Za-z_][\w:]*\s*=/.test(text)) return "pwsh";
  const match = /^\s*(?:&\s*)?([A-Za-z][\w.-]*)(?=[\s;|&]|$)/.exec(text);
  if (!match) return null;
  const first = match[1]!;
  if (/^[A-Z][a-z]+-[A-Z]/.test(first)) return "pwsh";
  const lower = first.toLowerCase();
  if (POWERSHELLS.has(lower)) return "pwsh";
  if (CMDS.has(lower)) return "cmd";
  if (["rd", "rmdir", "del", "erase", "format", "format.com"].includes(lower)) return "both";
  return ["format-volume", "clear-disk", "initialize-disk", "remove-item", "ri", "set-location"].includes(lower) ? "pwsh" : null;
}
