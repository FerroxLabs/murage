import "../testing/port-integrity.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Lint live learning writes and their path from admission to the transport. Runtime refusal,
// lock ownership and delivery are exercised in learning-send-fence, -race and -transports.
// Scope (MurageMain ruling, 1.0.18): this lint's threat model is ACCIDENTAL misuse by our own in-repo code: a new send path that forgets
// the gate, a direct call, a copy-pasted helper, a write moved into a timer or a promise reaction. It is NOT a defence against adversarial
// code inside the repo (a Proxy over the gate, a look-alike class built to dodge it): a static lint cannot be complete against that, and
// the runtime StopGate (server/drivers/stop-gate.ts) stays the real guard. A stopGate.launch(entry, fn) callback counts as same-tick only
// for the proven call shape (a non-async function expression, argument 2, on a value whose type is declared in stop-gate.ts), because
// launch calls fn synchronously (stop-gate.ts launch); chain hops may name same-file write helpers in `via`.
//
// Reasons: `learning-path` is a pin that carries the learning payload on an admitted path, and the scan proves the admission:
// `admittedBy: "chain:<name>"` (the call is a hop of that linted chain) or `"fence:<prop>"` (the call hands the engine a `<prop>` hook
// that runs its argument inside a learning gate's send, and a linted chain's write runs inside that hook through fencedSubmit). `learning-local` is learning bytes handed to a
// process this file owns and nothing else: `admittedBy: "child:<spawn anchor>"` (the receiver is the const child that pinned spawn made).
// Every other caller of a pinned caller (the ACP send/writeTo/request/writeAcpResponse) must not be reached by a gate payload: a turn's
// `.text`, or a chain hook's payload, through same-file initializers and assignments, so a payload swapped in above an unchanged anchor fails.
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = process.cwd();
/** Pins are keyed with forward slashes; path.relative and path.join give backslashes on Windows. */
const fwd = (p: string): string => p.replace(/\\/g, "/");
const relFwd = (p: string): string => fwd(relative(ROOT, p));
const PINS_FILE = join(ROOT, "ci", "learning-sinks.json");
type Reason = "fixed-text" | "not-learning" | "adapter-write" | "log-excluded" | "learning-path" | "learning-local";
interface Pin { file: string; fn: string; anchor: string; kind: string; n?: number; reason: Reason; admittedBy?: string; review?: string }
interface CallerPin { file: string; fn: string; anchor: string; callee: string; n?: number; reason: Reason; admittedBy?: string; review?: string }
/** `via` (optional, only on a hook hop): the names of the same-file helper functions that hold the write(s) `to` names. The lint proves each
 *  is called synchronously after the hook, inside the hook's function, and that its own path to the write is synchronous. */
interface Hop { callback?: number; file: string; fn: string; from: string; to: string; payload: string[]; via?: string[]; fromIndex?: number; fromCount?: number; emit?: { file: string; fn: string; name: string } }
interface Chain { name: string; admittedBy: string; hops: Hop[] }
interface TimerPin { file: string; fn: string; anchor: string }
interface Pins { validators?: Array<{ file: string; fn: string; validated: true }>; logicalOwners?: Array<{ file: string; helper: string; owner: string }>; sinks: Pin[]; callers: CallerPin[]; chains: Chain[]; timers: TimerPin[]; pinnedCallers: Array<{ file: string; name: string }> }

const squash = (text: string) => text.replace(/\s+/g, "");
const anchorOf = (node: ts.Node) => squash(node.getText()).slice(0, 160);
const isTest = (file: string) => /\.test\.ts$|\/testing\/|\.d\.ts$/.test(file);

const functionBinding = (node: ts.Node): ts.Node => {
  let cur = node;
  while (ts.isParenthesizedExpression(cur.parent) || ts.isConditionalExpression(cur.parent)) cur = cur.parent;
  return cur.parent;
};

function fnName(node: ts.Node): string {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) return cur.name?.getText() ?? "<anonymous>";
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent) {
      const p = functionBinding(cur);
      if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText();
      if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return squash(p.left.getText()).slice(0, 60);
    }
  }
  return "<module>";
}

/** What other files can see of a server file: its text without the bodies of functions whose result type is written down. Such a body
 *  cannot change what an importer is told. A body without a result type, a constructor and a static block stay, because types are
 *  inferred from them, and so does every import, so a program holds the same files either way. All files as a whole need 1.7 GB of
 *  parsed trees and up to 1.3 GB of checker, more than a 2 GB worker holds, so a program holds outlines and reads as a whole only the
 *  files it is asked to check. */
const outlined = new WeakSet<ts.SourceFile>();
function outlineOf(sf: ts.SourceFile): string {
  let out = "", at = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isClassStaticBlockDeclaration(node)) return;
    if (ts.isFunctionLike(node) && "body" in node && node.body) {
      const body = node.body as ts.Node;
      if (ts.isBlock(body) && !ts.isConstructorDeclaration(node) && (node.type || ts.isSetAccessor(node))) { out += sf.text.slice(at, body.getStart(sf)) + "{}"; at = body.end; }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!at) return sf.text;
  return out + sf.text.slice(at) + [...new Set(importsOf(sf))].map(specifier => `\nvoid import(${JSON.stringify(specifier)});`).join("");
}
function importsOf(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const add = (node: ts.Node | undefined): void => { if (node && ts.isStringLiteralLike(node)) out.push(node.text); };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}
/** The files whose syntax the chain, writer and fence checks read in every program. */
const WRITER_CONTRACT_FILES = ["server/drivers/stop-gate.ts", "server/drivers/acp/core.ts", "server/drivers/acp/approval-delivery.ts", "server/drivers/codex.ts", "server/drivers/claude.ts", "server/drivers/pi.ts", "server/drivers/antigravity.ts", "server/drivers/cli-memory-learning.ts", "server/drivers/engine-input.ts"];
const alwaysWhole = new Set([...WRITER_CONTRACT_FILES, "server/consuming-turn-response.ts"]);
{
  const listed = JSON.parse(readFileSync(PINS_FILE, "utf8")) as Pins;
  for (const hop of listed.chains.flatMap(chain => chain.hops)) { alwaysWhole.add(hop.file); if (hop.emit) alwaysWhole.add(hop.emit.file); }
  for (const pin of [...listed.pinnedCallers, ...listed.validators ?? [], ...listed.logicalOwners ?? []]) alwaysWhole.add(pin.file);
}
/** One parse of each outline (and of each file above) for the whole run; every program reuses those trees and has its own checker.
 *  The trees of `whole`, read for one batch of a scan, go with their program. */
const parsedFiles = new Map<string, ts.SourceFile>();
const parsed = ts.getParsedCommandLineOfConfigFile(join(ROOT, "tsconfig.server.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined })!;
const serverRoots = parsed.fileNames.filter(f => !isTest(f) && f.includes("/server/"));
function program(whole: ReadonlySet<string> = new Set(), overlay?: { file: string; text: string }): ts.Program {
  const host = ts.createCompilerHost(parsed.options, true);
  host.jsDocParsingMode = ts.JSDocParsingMode.ParseNone;
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, onError, fresh) => {
    const rel = relFwd(name);
    if (overlay?.file === rel) return ts.createSourceFile(name, overlay.text, lang, true);
    if (whole.has(rel)) return getSourceFile(name, lang, onError, fresh);
    const cached = parsedFiles.get(name);
    if (cached) return cached;
    let sf = getSourceFile(name, lang, onError, fresh);
    if (!sf) return;
    if (rel.startsWith("server/") && rel.endsWith(".ts") && !rel.endsWith(".d.ts") && !alwaysWhole.has(rel)) {
      sf = ts.createSourceFile(name, outlineOf(sf), lang, true);
      outlined.add(sf);
    }
    parsedFiles.set(name, sf);
    return sf;
  };
  return ts.createProgram({ rootNames: serverRoots, options: { ...parsed.options, noEmit: true }, host });
}

const FS_WRITES = new Set(["writeFile", "writeFileSync", "appendFile", "appendFileSync", "write", "writeSync", "writev", "writevSync", "createWriteStream", "copyFile", "copyFileSync", "cp", "cpSync"]);
const CHILD = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
const TIMERS = new Set(["setTimeout", "setImmediate", "queueMicrotask", "nextTick", "setInterval"]);
/** Calls whose function argument runs later: a timer, a promise reaction, a listener. */
const DEFERRERS = new Set([...TIMERS, "then", "catch", "finally", "on", "once", "addListener", "prependListener", "addEventListener"]);
/** Array methods whose callback runs before they return. */
const SYNC_CALLBACKS = new Set(["map", "forEach", "filter", "flatMap", "some", "every", "find", "findIndex", "findLast", "findLastIndex", "reduce", "reduceRight", "sort", "toSorted"]);
const fnLike = (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);
const isAsyncFn = (n: ts.Node): boolean => fnLike(n) && !!ts.getModifiers(n)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
/** A function nested in an emit that runs before the emit returns: a synchronous `new Promise` executor or array callback. Anything
 *  else (a timer, a then/catch/finally, a listener, an async function, a callback of any other call, a declared function) may run after. */
const runsInline = (fn: ts.Node): boolean => {
  if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || isAsyncFn(fn)) return false;
  const p = fn.parent;
  if (ts.isNewExpression(p)) return p.expression.getText() === "Promise" && p.arguments?.[0] === fn;
  return ts.isCallExpression(p) && p.arguments.some(a => a === fn) && ts.isPropertyAccessExpression(p.expression) && SYNC_CALLBACKS.has(p.expression.name.text);
};
/** A stop gate: a value whose type's `launch`, `step`, `cleanupStep`, `handoff` and `bindLive` are all declared in server/drivers/stop-gate.ts
 *  (createStopGate's own object). The shape alone is not enough: a look-alike declared anywhere else, with the same five names, is not it. */
const STOP_GATE_FILE = "/server/drivers/stop-gate.ts";
const isStopGate = (t: ts.Type): boolean => t.isUnion() ? t.types.every(isStopGate) : ["launch", "step", "cleanupStep", "handoff", "bindLive"].every(name => !!t.getProperty(name)?.declarations?.some(d => fwd(d.getSourceFile().fileName).endsWith(STOP_GATE_FILE)));
/** Every possible receiver must be the stop gate (a union with a look-alike member fails; `null`/`undefined` members are dropped by the caller). */
const receiverIsStopGate = (checker: ts.TypeChecker, e: ts.Expression): boolean => isStopGate(checker.getNonNullableType(checker.getTypeAtLocation(e)));
/** A function boundary: anything that may run its body later than the code around it (arrow, function expression, declaration, method,
 *  accessor, constructor, static block; a generator's body runs on `.next()`, an async function's after its first await). */
const execBoundary = (n: ts.Node): boolean => ts.isFunctionLike(n) || ts.isClassStaticBlockDeclaration(n) || ts.isClassLike(n);
/** The members a stop gate is made of: no one outside stop-gate.ts may write, delete, define or proxy them. */
const GATE_MEMBERS = new Set(["launch", "step", "cleanupStep", "handoff", "bindLive"]);
/** An expression without the wrappers that change only its type: parentheses, `!`, `as`, `<T>` and `satisfies`. */
const peel = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) ? peel(e.expression) : e;
const isGenerator = (n: ts.Node): boolean => !!(n as ts.FunctionLikeDeclaration).asteriskToken;
/** The one call shape of a stop gate's launch the chain lint accepts as same-tick: a non-async function expression passed as the second
 *  argument of `<stop gate>.launch(entry, fn, ...)`. StopGate.launch reads the gate and then calls fn synchronously, in the same tick
 *  (server/drivers/stop-gate.ts launch; designs/STOP-NONACP-DISPOSE-r3.1.md, the gate sits on the write). Anything else (an async callback,
 *  a launch-like call on a value that is not a stop gate, a callback of another call) is a deferral as before. */
const isGateLaunchCallback = (checker: ts.TypeChecker, fn: ts.Node): boolean => {
  if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || isAsyncFn(fn) || isGenerator(fn)) return false;
  const p = fn.parent;
  return ts.isCallExpression(p) && p.arguments[1] === fn && ts.isPropertyAccessExpression(p.expression) && p.expression.name.text === "launch" && receiverIsStopGate(checker, p.expression.expression);
};
const deferralName = (fn: ts.Node): string => {
  if (isAsyncFn(fn)) return "async function";
  const p = fn.parent;
  if (!ts.isCallExpression(p)) return "nested function";
  const name = ts.isIdentifier(p.expression) ? p.expression.text : ts.isPropertyAccessExpression(p.expression) ? p.expression.name.text : "call";
  return DEFERRERS.has(name) ? name : `callback of ${name}`;
};
/** A learning gate's shape (learning-send.ts LearningGate), and the admission methods H1-SENDLOCK removed: send is the only release. */
const GATE_KEYS = ["send", "check", "released", "refused", "purpose"];
const REMOVED_GATE_METHODS = ["admit", "wrote", "notWritten"];
/** Fence helpers are resolved to their real declarations; authority paths and callback placement are proved below. */
const FENCE_RUNNERS: Record<string, string> = { fencedWrite: "fencedSubmit(turn,", consuming: "emitConsumingTurnResponse|releaseNativeWire" };
/** Check the actual parameter symbols and both authority paths. Unknown conditions are explored both ways;
 * no source spelling or parameter count is pinned, and an unwrapped write is mandatory. */
function checkFenceRunner(decl: ts.FunctionDeclaration, checker: ts.TypeChecker): boolean {
  const turn = decl.parameters[0], write = decl.parameters[1];
  if (!turn || !write || !ts.isIdentifier(turn.name) || !ts.isIdentifier(write.name) || !decl.body || isAsyncFn(decl) || isGenerator(decl)) return false;
  const turnSymbol = checker.getSymbolAtLocation(turn.name), writeSymbol = checker.getSymbolAtLocation(write.name);
  const own = (node: ts.Expression, symbol: ts.Symbol | undefined): boolean => ts.isIdentifier(peel(node)) && !!symbol && checker.getSymbolAtLocation(peel(node)) === symbol;
  const member = (node: ts.Expression, name: string): boolean => { const e = peel(node); return ts.isPropertyAccessExpression(e) && e.name.text === name && own(e.expression, turnSymbol); };
  const serialized = decl.parameters[2], validate = decl.parameters[3];
  if (!serialized || !validate || !ts.isIdentifier(serialized.name) || !ts.isIdentifier(validate.name)) return false;
  const serializedSymbol = checker.getSymbolAtLocation(serialized.name), validateSymbol = checker.getSymbolAtLocation(validate.name);
  const undefinedSymbol = checker.resolveName("undefined", undefined, ts.SymbolFlags.Value, false);
  const isUndefined = (node: ts.Expression): boolean => ts.isIdentifier(peel(node)) && peel(node).getText() === "undefined" && checker.getSymbolAtLocation(peel(node)) === undefinedSymbol;
  const bytes = (node: ts.Expression): boolean => {
    const e = peel(node);
    if (!ts.isConditionalExpression(e) || !ts.isBinaryExpression(e.condition) || e.condition.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken || !own(e.condition.left, serializedSymbol) || !isUndefined(e.condition.right) || !isUndefined(e.whenTrue)) return false;
    const no = peel(e.whenFalse);
    return ts.isCallExpression(no) && ts.isPropertyAccessExpression(no.expression) && no.expression.name.text === "byteLength"
      && own(no.expression.expression, checker.resolveName("Buffer", undefined, ts.SymbolFlags.Value, false))
      && no.arguments.length === 1 && own(no.arguments[0], serializedSymbol);
  };
  // The only permitted fallback is an uncaught synchronous validator call,
  // immediately followed by write. Extra statements could rebind validation,
  // schedule it, swallow its error or skip it. The path proof below retains
  // both binding branches and rejects all assignments to captured authority.
  const statements = decl.body.statements;
  if (statements.length !== 4) return false;
  const fallback = statements[2];
  if (!ts.isExpressionStatement(fallback) || !ts.isCallExpression(fallback.expression)
    || !own(fallback.expression.expression, validateSymbol) || !fallback.expression.questionDotToken || fallback.expression.arguments.length) return false;
  type Exit = "next" | "fence" | "write" | "throw" | "bad";
  const check = (hasFence: boolean, hasBinding: boolean): boolean => {
    const truth = (e: ts.Expression): boolean | undefined => {
      e = peel(e);
      if (member(e, "fencedWrite")) return hasFence;
      if (member(e, "releaseBinding")) return hasBinding;
      if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) { const value = truth(e.operand); return value === undefined ? undefined : !value; }
      return e.kind === ts.SyntaxKind.TrueKeyword ? true : e.kind === ts.SyntaxKind.FalseKeyword ? false : undefined;
    };
    const unsafe = (root: ts.Node): boolean => {
      // A captured write may be invoked by a same-file helper or constructor.
      // Captured callbacks and state mutation cannot hide an early write.
      if (ts.isIdentifier(root) && checker.getSymbolAtLocation(root) === writeSymbol) return true;
      if (ts.isIdentifier(root) && checker.getSymbolAtLocation(root) === turnSymbol
        && !(ts.isPropertyAccessExpression(root.parent) && root.parent.expression === root)) return true;
      if (ts.isCallExpression(root) && member(root.expression, "fencedWrite") || ts.isDeleteExpression(root)
        || ts.isPostfixUnaryExpression(root)
        || ts.isPrefixUnaryExpression(root) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(root.operator)
        || ts.isBinaryExpression(root) && root.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && root.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
      return !!ts.forEachChild(root, n => unsafe(n) || undefined);
    };
    const returned = (e: ts.Expression): Exit[] => {
      e = peel(e);
      if (ts.isConditionalExpression(e)) {
        const yes = truth(e.condition);
        if (unsafe(e.condition)) return ["bad"];
        return [...(yes !== false ? returned(e.whenTrue) : []), ...(yes !== true ? returned(e.whenFalse) : [])];
      }
      if (ts.isCallExpression(e) && member(e.expression, "fencedWrite")) return hasFence && e.arguments.length === 3 && own(e.arguments[0], writeSymbol) && own(e.arguments[1], validateSymbol) && bytes(e.arguments[2]) && !e.arguments.slice(1).some(unsafe) ? ["fence"] : ["bad"];
      if (ts.isCallExpression(e) && own(e.expression, writeSymbol)) return !hasFence && !hasBinding && !e.arguments.length ? ["write"] : ["bad"];
      return ["bad"];
    };
    const statement = (node: ts.Statement): Exit[] => {
      if (ts.isBlock(node)) return sequence([...node.statements]);
      if (ts.isIfStatement(node)) {
        if (unsafe(node.expression)) return ["bad"];
        const yes = truth(node.expression);
        return [...(yes !== false ? statement(node.thenStatement) : []), ...(yes !== true ? node.elseStatement ? statement(node.elseStatement) : ["next" as const] : [])];
      }
      if (ts.isReturnStatement(node)) return node.expression ? returned(node.expression) : ["bad"];
      if (ts.isThrowStatement(node)) return unsafe(node.expression) ? ["bad"] : ["throw"];
      // Loops, try/finally and dispatching callbacks require an explicit extension to this proof.
      if (!(ts.isExpressionStatement(node) || ts.isVariableStatement(node) || ts.isEmptyStatement(node))) return ["bad"];
      return unsafe(node) ? ["bad"] : ["next"];
    };
    const sequence = (nodes: ts.Statement[]): Exit[] => {
      let paths: Exit[] = ["next"];
      for (const node of nodes) paths = paths.flatMap(exit => exit === "next" ? statement(node) : [exit]);
      return paths;
    };
    const expected: Exit = hasFence ? "fence" : hasBinding ? "throw" : "write";
    return sequence([...decl.body!.statements]).every(exit => exit === expected);
  };
  return [false, true].every(fence => [false, true].every(binding => check(fence, binding)));
}
/** Validator provenance belongs to the actual argument, not a matching but
 * unused function elsewhere in the adapter. These small guards are reviewed
 * synchronous, uncaught paths; the larger ACP/Codex contracts remain below. */
function validatedFenceCall(call: ts.CallExpression, file: string, checker: ts.TypeChecker): boolean {
  const argument = call.arguments[3];
  if (!argument) return false;
  const expected: Record<string, string> = {
    "server/drivers/acp/core.ts": '() => { if (turnHalted()) throw new Error("ACP_TURN_STOPPED"); checkTrustEpoch(); fenceBeforeWrite(fence, state, obj, settleHalted); }',
    "server/drivers/codex.ts": '() => { const why = gate.why(entry); if (why || entry.done || stopRequested) throw new GateStopped(why); }',
    "server/drivers/pi.ts": '() => { if (stopGate.why(e) || e.done) throw new Error("PI_TURN_STOPPED"); }',
    "server/drivers/antigravity.ts": '() => { if (gate.why(entry) || entry.done || stopRequested) throw new GateStopped(gate.why(entry)); }',
  };
  if (expected[file]) return ts.isArrowFunction(argument) && !isAsyncFn(argument) && !isGenerator(argument)
    && squash(argument.getText()) === squash(expected[file]);
  if (file !== "server/drivers/claude.ts" || !ts.isIdentifier(argument)) return false;
  // The release callback's own validate parameter, never reassigned in its body.
  const releaseValidate = (id: ts.Identifier): boolean => {
    const declaration = checker.getSymbolAtLocation(id)?.valueDeclaration;
    if (!declaration || !ts.isParameter(declaration) || !ts.isArrowFunction(declaration.parent)
      || declaration.parent.parameters[1] !== declaration || !ts.isBlock(declaration.parent.body)) return false;
    const symbol = checker.getSymbolAtLocation(id);
    let mutated = false;
    const inspect = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        && ts.isIdentifier(node.left) && checker.getSymbolAtLocation(node.left) === symbol) mutated = true;
      ts.forEachChild(node, inspect);
    };
    inspect(declaration.parent.body);
    return !mutated;
  };
  if (releaseValidate(argument)) return true;
  // Or a const wrapper that runs that validate parameter first, synchronously:
  // `const check = () => { validate(); if (!input) beforeWrite?.(); }`.
  const wrapper = checker.getSymbolAtLocation(argument)?.valueDeclaration;
  if (!wrapper || !ts.isVariableDeclaration(wrapper) || !ts.isVariableDeclarationList(wrapper.parent)
    || !(wrapper.parent.flags & ts.NodeFlags.Const) || !wrapper.initializer || !ts.isArrowFunction(wrapper.initializer)) return false;
  const arrow = wrapper.initializer;
  if (isAsyncFn(arrow) || isGenerator(arrow) || arrow.parameters.length || !ts.isBlock(arrow.body)
    || squash(arrow.getText()) !== squash("() => { validate(); if (!input) beforeWrite?.(); }")) return false;
  const first = arrow.body.statements[0];
  return !!first && ts.isExpressionStatement(first) && ts.isCallExpression(first.expression)
    && ts.isIdentifier(first.expression.expression) && releaseValidate(first.expression.expression);
}
const FAIL_CLOSED = 'if(adapter.capabilities?.fencedLearningWrite!==true)returnPromise.reject(newError("CLI_LEARNING_WRITE_NOT_FENCED"));';
const SINK_NAMES = new Set([...FS_WRITES, ...CHILD, "fetch", "request", "spawnCli", "appendNative"]);
const PROPERTY_SINKS = new Set([...SINK_NAMES, "end", "sendTurn"]);
const inType = (node: ts.Node): boolean => { for (let cur: ts.Node | undefined = node.parent; cur && !ts.isStatement(cur); cur = cur.parent) if (ts.isTypeNode(cur)) return true; return false; };
/** The plain names an initializer may stand for: `a`, `o.a`, `x ?? a`, `x || a`. */
const aliasOperands = (e: ts.Expression): string[] => {
  if (ts.isParenthesizedExpression(e)) return aliasOperands(e.expression);
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) return [...aliasOperands(e.left), ...aliasOperands(e.right)];
  return /^[\w.]+$/.test(e.getText()) ? [e.getText()] : [];
};
/** A sink reference that only defines a local alias (`const f = o.f ?? fetch`): the alias's calls are the sinks, not this reference. */
const aliasDefinition = (node: ts.Node): boolean => {
  let cur = node;
  while (ts.isBinaryExpression(cur.parent) || ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
  return ts.isVariableDeclaration(cur.parent) && cur.parent.initializer === cur && ts.isIdentifier(cur.parent.name);
};
/** The local names that may be a sink in this file: the sink names, renamed imports of them, and `const f = <sink>` aliases. */
function localSinkNames(sf: ts.SourceFile): Set<string> {
  const names = new Set(SINK_NAMES);
  let grew = true;
  while (grew) {
    grew = false;
    const v = (node: ts.Node) => {
      if (ts.isImportSpecifier(node) && names.has((node.propertyName ?? node.name).text) && !names.has(node.name.text)) { names.add(node.name.text); grew = true; }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && aliasOperands(node.initializer).some(t => names.has(t.split(".").pop()!)) && !names.has(node.name.text)) { names.add(node.name.text); grew = true; }
      ts.forEachChild(node, v);
    };
    v(sf);
  }
  return names;
}

interface Scan { sinks: Pin[]; callers: CallerPin[]; problems: string[]; admitted?: Pin[] }
interface FileObservation {
  sinks: Pin[]; callers: CallerPin[]; problems: string[]; admitted: Pin[];
  learner: boolean; declared: boolean; sendsDirect: boolean; runner?: boolean; failClosed?: boolean;
}
const observations = new Map<string, FileObservation>();

/** How much source one batch reads as a whole, in characters: with the outlines it stays inside a 2 GB worker. */
const BATCH = 4_000_000;
/** The scan of every file. Files with no current observation are read as a whole in batches, each with a program and a checker of its
 *  own that are free again before the next; the last pass takes every file's findings together. */
function scan(prog: ts.Program, pins: Pins): Scan {
  let batch = new Set<string>(), size = 0;
  const readBatch = (): void => {
    if (batch.size) scanProgram(program(batch), pins, true);
    batch = new Set();
    size = 0;
  };
  for (const sf of prog.getSourceFiles()) {
    if (!outlined.has(sf) || isTest(sf.fileName)) continue;
    const rel = relFwd(sf.fileName);
    const length = readFileSync(join(ROOT, rel), "utf8").length;
    if (size + length > BATCH) readBatch();
    batch.add(rel); size += length;
  }
  readBatch();
  return scanProgram(prog, pins, false);
}

function scanProgram(prog: ts.Program, pins: Pins, batch: boolean): Scan {
  const checker = prog.getTypeChecker();
  const sinks: Pin[] = [], callers: CallerPin[] = [], problems: string[] = [], admitted: Pin[] = [];
  const resolve = (node: ts.Node): ts.Symbol | undefined => {
    let s = checker.getSymbolAtLocation(node);
    if (s && s.flags & ts.SymbolFlags.Alias) { try { s = checker.getAliasedSymbol(s); } catch { /* unresolved alias */ } }
    return s;
  };
  const logicalOwners = new Map<ts.SourceFile, Map<string, string>>();
  for (const contract of pins.logicalOwners ?? []) {
    const sf = prog.getSourceFile(join(ROOT, contract.file));
    const helpers = sf ? declsNamed(sf, contract.helper) : [], owners = sf ? declsNamed(sf, contract.owner) : [];
    const helper = helpers.length === 1 ? helpers[0] : undefined, owner = owners.length === 1 ? owners[0] : undefined;
    const declaration = helper && (ts.isFunctionDeclaration(helper) ? helper : ts.isVariableDeclaration(helper.parent) ? helper.parent : undefined);
    const symbol = declaration?.name && resolve(declaration.name);
    const references: ts.Identifier[] = [];
    if (sf && symbol) {
      const collect = (node: ts.Node): void => { if (ts.isIdentifier(node) && node !== declaration?.name && (ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : resolve(node)) === symbol) references.push(node); ts.forEachChild(node, collect); };
      collect(sf);
    }
    const call = references.length === 1 && ts.isCallExpression(references[0].parent) && references[0].parent.expression === references[0] ? references[0].parent : undefined;
    if (!sf || !helper || !owner?.body || !call || call.getStart() < owner.body.getStart() || call.getEnd() > owner.body.getEnd()) {
      problems.push(`logical owner ${contract.owner} does not uniquely call ${contract.helper} without escaping (${contract.file})`);
      continue;
    }
    const map = logicalOwners.get(sf) ?? new Map<string, string>(); map.set(contract.helper, contract.owner); logicalOwners.set(sf, map);
  }
  const logicalFn = (node: ts.Node): string => { const physical = fnName(node); return logicalOwners.get(node.getSourceFile())?.get(physical) ?? physical; };
  const declFile = (s: ts.Symbol | undefined) => s?.declarations?.[0]?.getSourceFile().fileName ?? "";
  /** The sink a referenced symbol is, or "" (an identifier use counts too, so `const f = fetch` is caught). */
  const sinkOfSymbol = (s: ts.Symbol | undefined): string => {
    if (!s) return "";
    const name = s.getName(), file = declFile(s);
    if (name === "fetch" && file.includes("node_modules")) return "fetch";
    if (name === "request" && /undici/.test(file)) return "fetch";
    if (CHILD.has(name) && /@types\/node\/child_process/.test(file)) return "spawn";
    if (name === "spawnCli" && file.endsWith("/server/procs.ts")) return "spawn";
    // The metered adapters retain Node's filesystem signatures but declare
    // their own exported wrappers. Follow the resolved declaration to these
    // actual modules, including named, namespace and default-object imports.
    if (FS_WRITES.has(name) && (/@types\/node\/(fs|fs\/promises)\.d\.ts$/.test(file)
      || fwd(file) === fwd(join(ROOT, "server/counted-fs.ts"))
      || fwd(file) === fwd(join(ROOT, "server/counted-fs-promises.ts"))
      || fwd(file) === fwd(join(ROOT, "server/sentinel/io-meter.ts")))) return "fs-write";
    if (name === "appendNative" && file.includes("/server/")) return "native-log";
    return "";
  };
  const writableType = (t: ts.Type): boolean => t.isUnion() ? t.types.some(writableType) : !!(t.getProperty("write") && t.getProperty("writable") && t.getProperty("end"));
  const isGate = (t: ts.Type): boolean => t.isUnion() ? t.types.some(isGate) : GATE_KEYS.every(k => !!t.getProperty(k));
  const gateSendCall = (call: ts.CallExpression) => ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "send" && isGate(checker.getTypeAtLocation(call.expression.expression));
  /** True when `node` runs inside the emit of a gate.send: lexically inside it and not below a function that may run after the emit
   *  returns (the emit may not be async, and a deferral inside it is outside it: a timer, then/catch/finally, a listener, an async
   *  function, any callback but a Promise executor or a synchronous array method's). */
  const insideEmit = (node: ts.Node): boolean => {
    let deferred: ts.Node | undefined;
    for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
      if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && ts.isCallExpression(cur.parent) && cur.parent.arguments[0] === cur && gateSendCall(cur.parent)) {
        if (isAsyncFn(cur)) problems.push(`async emit at ${where(cur)}`);
        if (deferred) { problems.push(`deferred write inside an emit (${deferralName(deferred)}) at ${where(node)}`); return false; }
        return true;
      }
      if (!deferred && fnLike(cur) && !runsInline(cur)) deferred = cur;
    }
    return false;
  };
  const consumingDeclarations = [
    ["server/consuming-turn-response.ts", "emitConsumingTurnResponse"],
    ["server/drivers/engine-input.ts", "releaseNativeWire"],
    ["server/drivers/engine-input.ts", "releaseNativeAnswer"],
  ].map(([file, name]) => {
    const source = prog.getSourceFile(join(ROOT, file));
    const matches = source?.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name
      && ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) ?? [];
    return matches.length === 1 ? matches[0] : undefined;
  });
  const fenceDeclaration = (expression: ts.Expression, seen = new Set<ts.Node>()): ts.Node | undefined => {
    const declaration = resolve(expression)?.valueDeclaration;
    if (!declaration || seen.has(declaration)) return undefined;
    seen.add(declaration);
    if (ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isVariableDeclarationList(declaration.parent)
      && (declaration.parent.flags & ts.NodeFlags.Const) && (ts.isIdentifier(declaration.initializer) || ts.isPropertyAccessExpression(declaration.initializer))) return fenceDeclaration(declaration.initializer, seen);
    return declaration;
  };
  /** Consuming authority is attached only to the synchronous write argument, never the surrounding function. */
  const insideConsuming = (node: ts.Node): boolean => {
    let deferred: ts.Node | undefined;
    for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
      if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
        const p = cur.parent;
        const call = ts.isCallExpression(p) ? p : ts.isPropertyAssignment(p) && p.name.getText() === "write" && ts.isObjectLiteralExpression(p.parent) && ts.isCallExpression(p.parent.parent) ? p.parent.parent : undefined;
        if (call) {
          const declaration = fenceDeclaration(call.expression);
          const consuming = !!declaration && declaration === consumingDeclarations[0] && call.arguments[2] === p.parent;
          const native = !!declaration && (declaration === consumingDeclarations[1] || declaration === consumingDeclarations[2]) && call.arguments[3] === cur;
          if (!consuming && !native && /^(emitConsumingTurnResponse|releaseNativeWire|releaseNativeAnswer)$/.test(call.expression.getText())) problems.push(`fence name shadowed at ${where(call)}`);
          if (consuming || native) {
            if (isAsyncFn(cur) || isGenerator(cur) || deferred) { problems.push(`deferred write inside a consuming fence at ${where(node)}`); return false; }
            return true;
          }
        }
      }
      if (!deferred && execBoundary(cur) && !runsInline(cur) && !isGateLaunchCallback(checker, cur)) deferred = cur;
    }
    return false;
  };
  const where = (node: ts.Node) => { const sf = node.getSourceFile(); return `${relFwd(sf.fileName)}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`; };
  const pinnedCallerDecls = new Set<ts.Node>();
  const counts = new Map<string, number>();
  const push = <T extends { file: string; fn: string; anchor: string; n?: number }>(list: T[], entry: T, key: string): T => {
    const k = `${key}|${entry.file}|${entry.fn}|${entry.anchor}`;
    const n = counts.get(k) ?? 0; counts.set(k, n + 1);
    const pushed = n ? { ...entry, n } : entry;
    list.push(pushed);
    return pushed;
  };
  /** The sink an identifier reference is (`fetch(`, an imported or aliased sink), or "". */
  const identSink = (node: ts.Node, local: Set<string>): string => {
    if (!(ts.isIdentifier(node) && local.has(node.text) && !inType(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) && !ts.isImportSpecifier(node.parent) && !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node) && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) && !aliasDefinition(node))) return "";
    return sinkOfSymbol(resolve(node)) || (ts.isCallExpression(node.parent) && node.parent.expression === node && !SINK_NAMES.has(node.text) ? "alias-call" : "");
  };
  /** The sink a called property is (`x.write(`, `child.stdin.end(`, `adapter.sendTurn(`), or "". */
  const propSink = (node: ts.Node): string => {
    if (!(ts.isPropertyAccessExpression(node) && ts.isCallExpression(node.parent) && node.parent.expression === node && PROPERTY_SINKS.has(node.name.text))) return "";
    const name = node.name.text, recv = node.expression;
    let kind = sinkOfSymbol(resolve(node.name));
    // A property typed as the global fetch keeps that call signature's declaration,
    // even when its property symbol belongs to an injected client object.
    if (!kind && name === "fetch" && checker.getTypeAtLocation(node).getCallSignatures().some(signature => {
      const declaration = signature.getDeclaration();
      return !!declaration && ts.isFunctionDeclaration(declaration) && declaration.name?.text === "fetch"
        && fwd(declaration.getSourceFile().fileName).includes("/node_modules/");
    })) kind = "fetch";
    if (!kind && (name === "write" || name === "end") && /stdin$/.test(squash(recv.getText()))) kind = "stdin";
    if (!kind && name === "write" && writableType(checker.getTypeAtLocation(recv))) kind = "stream-write";
    if (!kind && name === "sendTurn") kind = "sendTurn";
    return kind;
  };
  /** The function a call runs when its callee is a function declared in the same file (`const f = () => ...` or `function f`). */
  const sameFileHelper = (call: ts.CallExpression, sf: ts.SourceFile): ts.FunctionLikeDeclaration | undefined => {
    if (!ts.isIdentifier(call.expression)) return undefined;
    const decl = resolve(call.expression)?.valueDeclaration;
    if (!decl || decl.getSourceFile() !== sf) return undefined;
    if (ts.isFunctionDeclaration(decl)) return decl;
    return ts.isVariableDeclaration(decl) && decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) ? decl.initializer : undefined;
  };
  /** Whether `root` holds a sink, directly or through the same-file helpers it calls. */
  const reachesSink = (root: ts.Node, sf: ts.SourceFile, local: Set<string>, seen = new Set<ts.Node>()): boolean => {
    const v = (n: ts.Node): boolean => {
      if (identSink(n, local) || propSink(n)) return true;
      if (ts.isCallExpression(n)) { const helper = sameFileHelper(n, sf); if (helper?.body && !seen.has(helper)) { seen.add(helper); if (v(helper.body)) return true; } }
      return !!ts.forEachChild(n, c => v(c) || undefined);
    };
    return v(root);
  };
  /** The emit's same-file helpers run inside it only as far as they run synchronously: an async helper, or a deferral in a helper,
   *  that reaches a sink fails (the emit's own deferrals are caught by insideEmit). `tail` is what an empty commit
   *  (gate.send(() => undefined)) releases: it is walked like an emit body, and an await or a deferral in it that reaches a sink fails. */
  const followHelpers = (emit: ts.ArrowFunction | ts.FunctionExpression, sf: ts.SourceFile, local: Set<string>, tail: readonly ts.Statement[] = []) => {
    const seen = new Set<ts.Node>();
    const walk = (body: ts.Node, label: string, absent = new Set<ts.Symbol>()) => {
      const absentCondition = (expression: ts.Expression): boolean | undefined => {
        const e = peel(expression);
        if (ts.isIdentifier(e) && absent.has(resolve(e)!)) return false;
        if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) { const inner = absentCondition(e.operand); return inner === undefined ? undefined : !inner; }
        return undefined;
      };
      const reachable = (node: ts.Node): boolean => {
        for (let current: ts.Node = node; current !== body && current.parent; current = current.parent) {
          const parent = current.parent;
          if (ts.isIfStatement(parent)) {
            const condition = absentCondition(parent.expression);
            if ((condition === false && current === parent.thenStatement) || (condition === true && current === parent.elseStatement)) return false;
          }
        }
        return true;
      };
      // A declaration is not a scheduled callback. Its body is visited at each real call,
      // provided that every reachable reference is a plain call. Escapes still fail closed.
      const calledLocally = (fn: ts.Node): boolean => {
        const declaration = ts.isFunctionDeclaration(fn) ? fn : (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent) && (fn.parent.parent.flags & ts.NodeFlags.Const) !== 0 ? fn.parent : undefined;
        const name = declaration?.name;
        if (!name || !ts.isIdentifier(name)) return false;
        const symbol = resolve(name);
        if (!symbol) return false;
        let valid = true, invoked = false;
        const refs = (node: ts.Node): void => {
          if (ts.isIdentifier(node) && node !== name && resolve(node) === symbol && reachable(node)) {
            if (ts.isCallExpression(node.parent) && node.parent.expression === node) invoked = true;
            else valid = false;
          }
          ts.forEachChild(node, refs);
        };
        refs(body);
        return valid && invoked;
      };
      const v = (n: ts.Node): void => {
        if (ts.isIfStatement(n)) {
          const condition = absentCondition(n.expression);
          if (condition !== undefined) { if (condition) v(n.thenStatement); else if (n.elseStatement) v(n.elseStatement); return; }
        }
        if (n !== body && fnLike(n) && !runsInline(n)) {
          if (calledLocally(n)) return;
          // a deferral: in a helper, any write it reaches fails; in the emit, its own writes fail in insideEmit and its helpers' here
          if (label === "the commit") { if (reachesSink(n, sf, local)) problems.push(`deferred write after the commit (${deferralName(n)}) at ${where(n)}`); }
          else if (label !== "the emit") { if (reachesSink(n, sf, local)) problems.push(`deferred write in helper ${label} (${deferralName(n)}) at ${where(n)}`); }
          else for (const c of callsIn(n)) { const helper = sameFileHelper(c, sf); if (helper && reachesSink(helper, sf, local)) problems.push(`deferred write inside an emit (${deferralName(n)}) through helper ${c.expression.getText()} at ${where(c)}`); }
          return;
        }
        if (label === "the commit" && (ts.isAwaitExpression(n) || ts.isYieldExpression(n) || (ts.isForOfStatement(n) && n.awaitModifier))) problems.push(`await between the commit and the launch at ${where(n)}`);
        if (ts.isCallExpression(n)) {
          const helper = sameFileHelper(n, sf);
          if (helper?.body && !seen.has(helper)) {
            seen.add(helper);
            const name = n.expression.getText();
            if (isAsyncFn(helper) || isGenerator(helper)) { if (reachesSink(helper.body, sf, local)) problems.push(`async helper ${name} with a write, called from the emit at ${where(n)}`); }
            else {
              const omitted = new Set(helper.parameters.filter((p, index) => index >= n.arguments.length && !p.initializer && ts.isIdentifier(p.name)).map(p => resolve(p.name)).filter((symbol): symbol is ts.Symbol => !!symbol));
              walk(helper.body, name, omitted);
            }
          }
        }
        ts.forEachChild(n, v);
      };
      v(body);
    };
    walk(emit.body, "the emit");
    for (const statement of tail) walk(statement, "the commit");
  };
  /** After an empty commit, the statements that follow it in its block, up to and including the first that reaches a sink (the
   *  launch), must run in the same synchronous turn as the COMMIT (MAIN-RULING 1.0.22 :56). Fail closed: an empty commit that is not a
   *  plain statement in a block, or with no launch after it in its block, is a problem, since its tail cannot be walked. */
  const commitTail = (send: ts.CallExpression, emit: ts.ArrowFunction | ts.FunctionExpression, sf: ts.SourceFile, local: Set<string>): ts.Statement[] => {
    const body = ts.isBlock(emit.body) ? undefined : peel(emit.body);
    const empty = ts.isBlock(emit.body) ? emit.body.statements.length === 0 : !!body && ((ts.isIdentifier(body) && body.text === "undefined") || ts.isVoidExpression(body));
    if (!empty) return [];
    const statement = send.parent, block = statement?.parent;
    if (!ts.isExpressionStatement(statement) || !block || !(ts.isBlock(block) || ts.isSourceFile(block))) { problems.push(`an empty commit that is not a plain statement in a block at ${where(send)}`); return []; }
    const rest = block.statements.slice(block.statements.indexOf(statement) + 1);
    const launch = rest.findIndex(s => reachesSink(s, sf, local));
    if (launch < 0) problems.push(`an empty commit with no launch after it in its block at ${where(send)}`);
    return launch < 0 ? rest : rest.slice(0, launch + 1);
  };
  const callsIn = (root: ts.Node): ts.CallExpression[] => { const out: ts.CallExpression[] = []; const v = (n: ts.Node) => { if (ts.isCallExpression(n)) out.push(n); ts.forEachChild(n, v); }; v(root); return out; };

  // the pins by key, and the chain hops' resolved function names (a hook hop names its function by its hook)
  const pinSinks = new Map(pins.sinks.map(e => [keyOf(e), e])), pinCallers = new Map(pins.callers.map(e => [keyOf(e), e]));
  const hopFn = (hop: Hop): string => {
    if (hop.fn || !hop.from) return hop.fn;
    const sf = prog.getSourceFile(join(ROOT, hop.file));
    const hit = sf ? callsIn(sf).filter(c => anchorOf(c).startsWith(squash(hop.from)))[hop.fromIndex ?? 0] : undefined;
    return hit ? logicalFn(hit) : "";
  };
  const onChain = (pin: { file: string; fn: string; anchor: string }, name: string): boolean => {
    const chain = pins.chains.find(c => c.name === name);
    return !!chain && chain.hops.some(h => h.file === pin.file && pin.anchor.startsWith(squash(h.to)) && (hopFn(h) === pin.fn || !!h.via?.includes(pin.fn)));
  };
  /** The call hands the engine a `prop` hook (`{ fencedWrite }`) bound to a function that runs its write inside a learning gate's send,
   *  and a linted chain's first hop writes inside that hook (its `from` is the hook's runner, FENCE_RUNNERS). */
  const fenced = (call: ts.CallExpression, prop: string): boolean => {
    let ok = false;
    const admits = (m: ts.Node): void => { if (ts.isCallExpression(m) && ts.isPropertyAccessExpression(m.expression) && m.expression.name.text === "send" && isGate(checker.getTypeAtLocation(m.expression.expression))) ok = true; if (!ok) ts.forEachChild(m, admits); };
    const v = (n: ts.Node): void => {
      if ((ts.isShorthandPropertyAssignment(n) || ts.isPropertyAssignment(n)) && n.name.getText() === prop) {
        const bound = ts.isShorthandPropertyAssignment(n) ? checker.getShorthandAssignmentValueSymbol(n) : ts.isIdentifier(n.initializer) ? resolve(n.initializer) : undefined;
        const decl = bound?.valueDeclaration;
        const init = decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const) !== 0 ? decl.initializer : ts.isPropertyAssignment(n) && fnLike(n.initializer) ? n.initializer : undefined;
        if (init) admits(init);
      }
      if (!ok) ts.forEachChild(n, v);
    };
    call.arguments.forEach(v);
    const runner = FENCE_RUNNERS[prop];
    return ok && !!runner && pins.chains.some(c => c.hops.some(h => h.from.startsWith(runner)));
  };
  /** The write's receiver is `<child>.stdin` where `<child>` is a const made by the pinned spawn `anchor` in this file. */
  const ownedChild = (call: ts.CallExpression, file: string, anchor: string): boolean => {
    const callee = call.expression;
    if (!anchor || !ts.isPropertyAccessExpression(callee) || !ts.isPropertyAccessExpression(callee.expression) || callee.expression.name.text !== "stdin" || !ts.isIdentifier(callee.expression.expression)) return false;
    const decl = resolve(callee.expression.expression)?.valueDeclaration;
    return !!decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const) !== 0 && !!decl.initializer && ts.isCallExpression(decl.initializer)
      && anchorOf(decl.initializer).startsWith(squash(anchor)) && pins.sinks.some(p => p.file === file && p.kind === "spawn" && p.anchor.startsWith(squash(anchor)));
  };
  const verifyPin = (label: "sink" | "caller", entry: { file: string; fn: string; anchor: string; n?: number; kind?: string; callee?: string }, call: ts.Node) => {
    const pin: Pin | CallerPin | undefined = label === "sink" ? pinSinks.get(keyOf(entry)) : pinCallers.get(keyOf(entry));
    if (!pin) {
      if (label === "sink" && ts.isCallExpression(call) && call.arguments.some(reachesPayload))
        problems.push(`a gate payload reaches an unguarded write at ${where(call)}`);
      return;
    }
    const by = pin.admittedBy ?? "", at = where(call);
    if (pin.reason === "learning-path") {
      const ok = by.startsWith("chain:") ? onChain(pin, by.slice("chain:".length)) : by.startsWith("fence:") && ts.isCallExpression(call) ? fenced(call, by.slice("fence:".length)) : false;
      if (!ok) problems.push(`learning-path ${label} pin not proven (${by || "no admittedBy"}) at ${at}`);
    } else if (pin.reason === "learning-local") {
      if (!(by.startsWith("child:") && ts.isCallExpression(call) && ownedChild(call, entry.file, by.slice("child:".length)))) problems.push(`learning-local ${label} pin not proven (${by || "no admittedBy"}) at ${at}`);
    } else if (label === "caller" && pin.reason === "adapter-write") problems.push(`adapter-write is a sink reason; a caller on a chain is learning-path, at ${at}`);
  };

  // the gate payloads a not-learning caller must never carry: each chain hook's admitted payload (the symbols its first write names) and,
  // by type, any turn's `.text` (a SendTurnInput carries the hidden learning prompt)
  const origins = new Set<ts.Symbol>();
  const valueSymbol = (id: ts.Identifier) => ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id ? checker.getShorthandAssignmentValueSymbol(id.parent) : resolve(id);
  for (const chain of pins.chains) for (const hop of chain.hops) if (hop.from) {
    const sf = prog.getSourceFile(join(ROOT, hop.file));
    if (!sf) continue;
    const payload = new Set(hop.payload.map(squash));
    for (const call of callsIn(sf)) if (anchorOf(call).startsWith(squash(hop.to))) {
      const ids = (m: ts.Node): void => { if (ts.isIdentifier(m) && payload.has(m.text)) { const s = valueSymbol(m); if (s) origins.add(s); } ts.forEachChild(m, ids); };
      call.arguments.forEach(ids);
    }
  }
  const turnShaped = (t: ts.Type): boolean => t.isUnion() ? t.types.some(turnShaped) : !!(t.getProperty("beforeSubmit") && t.getProperty("notWritten") && t.getProperty("text"));
  const assignIndex = new Map<ts.SourceFile, Map<ts.Symbol, ts.Expression[]>>();
  /** Every right-hand side assigned to `s` or to a property of it (`s = x`, `s.p = x`, `s += x`) in its file. */
  const assignmentsOf = (sf: ts.SourceFile, s: ts.Symbol): ts.Expression[] => {
    let index = assignIndex.get(sf);
    if (!index) {
      const built = new Map<ts.Symbol, ts.Expression[]>();
      const v = (n: ts.Node): void => {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
          let left: ts.Expression = n.left;
          while (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left) || ts.isParenthesizedExpression(left) || ts.isNonNullExpression(left)) left = left.expression;
          const target = ts.isIdentifier(left) ? resolve(left) : undefined;
          if (target) built.set(target, [...(built.get(target) ?? []), n.right]);
        }
        ts.forEachChild(n, v);
      };
      v(sf);
      index = built;
      assignIndex.set(sf, built);
    }
    return index.get(s) ?? [];
  };
  const bindingInit = (d: ts.BindingElement): ts.Expression | undefined => {
    let cur: ts.Node = d;
    while (ts.isBindingElement(cur) || ts.isObjectBindingPattern(cur) || ts.isArrayBindingPattern(cur)) cur = cur.parent;
    return ts.isVariableDeclaration(cur) ? cur.initializer : undefined;
  };
  /** Whether a gate payload can reach `root`, through same-file initializers and assignments. A parameter is a boundary (the calls of a
   *  pinned caller are each pinned and checked here), a whole turn object stops the walk (only its `.text` is the payload), and a
   *  function's body is not its value. */
  const reachesPayload = (root: ts.Node): boolean => {
    const seen = new Set<ts.Symbol>();
    const walk = (n: ts.Node): boolean => {
      if (fnLike(n)) return false;
      const textOf = ts.isPropertyAccessExpression(n) && n.name.text === "text" ? n.expression
        : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "text" ? n.expression : undefined;
      if (textOf && turnShaped(checker.getTypeAtLocation(textOf))) return true;
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isCallExpression(n.parent) && n.parent.expression === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
        const s = valueSymbol(n);
        if (!s) return false;
        if (origins.has(s)) return true;
        if (seen.has(s) || turnShaped(checker.getTypeAtLocation(n))) return false;
        seen.add(s);
        const sf = n.getSourceFile();
        for (const d of s.declarations ?? []) {
          if (d.getSourceFile() !== sf) continue;
          const init = ts.isVariableDeclaration(d) ? d.initializer : ts.isBindingElement(d) ? bindingInit(d) : undefined;
          if (init && walk(init)) return true;
        }
        return assignmentsOf(sf, s).some(walk);
      }
      return !!ts.forEachChild(n, c => walk(c) || undefined);
    };
    return walk(root);
  };

  for (const sf of prog.getSourceFiles()) {
    const rel = relFwd(sf.fileName);
    if (!rel.startsWith("server/") || isTest(rel)) continue;
    for (const pc of pins.pinnedCallers) if (pc.file === rel) {
      const visitDecl = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && node.name.getText() === pc.name && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) pinnedCallerDecls.add(node);
        if (ts.isFunctionDeclaration(node) && node.name?.text === pc.name) pinnedCallerDecls.add(node);
        ts.forEachChild(node, visitDecl);
      };
      visitDecl(sf);
    }
  }
  // H1-SENDLOCK (design section 2): the adapters that learn, the ones that declare the fenced write, the ones that write inside a
  // gate.send directly, the fencedSubmit body and the fail-closed construction check
  const learners = new Set<string>(), declared = new Set<string>(), sendsDirect = new Set<string>();
  let fenceRunner = false, failClosed = false;
  for (const sf of prog.getSourceFiles()) {
    const rel = relFwd(sf.fileName);
    if (!rel.startsWith("server/") || isTest(rel)) continue;
    const cached = observations.get(rel);
    if (cached) {
      sinks.push(...cached.sinks); callers.push(...cached.callers); problems.push(...cached.problems); admitted.push(...cached.admitted);
      if (cached.learner) learners.add(rel);
      if (cached.declared) declared.add(rel);
      if (cached.sendsDirect) sendsDirect.add(rel);
      if (cached.runner !== undefined) fenceRunner = cached.runner;
      if (cached.failClosed !== undefined) failClosed = cached.failClosed;
      continue;
    }
    if (outlined.has(sf)) { if (batch) continue; throw new Error(`the scan never read ${rel} as a whole`); }
    const initial = { sinks: sinks.length, callers: callers.length, problems: problems.length, admitted: admitted.length };
    const freshGate: string[] = [];
    let handlesLearning = /(?:^|\/)(?:pip|gepa)[-./]/.test(rel);
    const local = localSinkNames(sf);
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && (node.text === "SendTurnInput" || node.text === "LearningGate" || node.text === "learningGate" || node.text === "fencedWrite")) handlesLearning = true;
      if (ts.isCallExpression(node)) {
        const target = resolve(node.expression)?.valueDeclaration;
        if (target && ts.isFunctionDeclaration(target) && target.name?.text === "fencedSubmit" && relFwd(target.getSourceFile().fileName) === "server/drivers/engine-input.ts") {
          const pin = pins.validators?.find(pin => pin.file === rel && pin.fn === fnName(node) && pin.validated === true);
          const validator = node.arguments[3];
          if (!pin || !validator || !validatedFenceCall(node, rel, checker)) problems.push(`fencedSubmit validator dropped at ${where(node)}`);
        }
      }
      const identKind = identSink(node, local);
      if (identKind && !insideEmit(node) && !insideConsuming(node)) {
        const at = ts.isCallExpression(node.parent) ? node.parent : node;
        verifyPin("sink", push(sinks, { file: rel, fn: logicalFn(node), anchor: anchorOf(at), kind: identKind, reason: "not-learning" }, "s"), at);
      }
      const propKind = propSink(node);
      if (propKind && !insideEmit(node) && !insideConsuming(node)) verifyPin("sink", push(sinks, { file: rel, fn: logicalFn(node), anchor: anchorOf(node.parent), kind: propKind, reason: "not-learning" }, "s"), node.parent);
      if ((identKind || propKind) && insideConsuming(node)) admitted.push({ file: rel, fn: logicalFn(node), anchor: anchorOf(ts.isCallExpression(node.parent) ? node.parent : node), kind: identKind || propKind, reason: "learning-path", admittedBy: "fence:consuming" });
      if (ts.isCallExpression(node) && gateSendCall(node)) {
        const emit = node.arguments[0];
        if (emit && (ts.isArrowFunction(emit) || ts.isFunctionExpression(emit))) followHelpers(emit, sf, local, commitTail(node, emit, sf, local));
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const decl = resolve(node.expression)?.valueDeclaration;
        if (decl && pinnedCallerDecls.has(decl)) {
          const entry = push(callers, { file: rel, fn: logicalFn(node), anchor: anchorOf(node), callee: node.expression.text, reason: "not-learning" }, "c");
          verifyPin("caller", entry, node);
          // only a chain's own hop may carry the payload; every other caller of the shared send/writeTo/request must be clean of it
          const pin = pinCallers.get(keyOf(entry));
          if (pin?.reason !== "learning-path" && node.arguments.some(a => reachesPayload(a))) problems.push(`a gate payload reaches the ${pin?.reason ?? "unpinned"} ${entry.callee}( caller at ${where(node)}`);
        }
      }
      // H1-SENDLOCK: send is the gate's only release; a removed admission method called on any gate fails
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && REMOVED_GATE_METHODS.includes(node.expression.name.text) && isGate(checker.getTypeAtLocation(node.expression.expression))) problems.push(`removed gate method ${node.expression.name.text}( called on a learning gate at ${where(node)}`);
      if (rel === "server/memory/learning-send.ts" && ts.isInterfaceDeclaration(node) && node.name.text === "LearningGate") {
        for (const m of node.members) if (m.name && REMOVED_GATE_METHODS.includes(m.name.getText())) problems.push(`LearningGate declares the removed ${m.name.getText()} at ${where(m)}`);
        for (const k of GATE_KEYS) if (!node.members.some(m => m.name?.getText() === k)) problems.push(`LearningGate lost ${k}: the gate shape the scan keys on changed`);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "withCliMemoryLearning") learners.add(rel);
      if (ts.isPropertyAssignment(node) && node.name.getText() === "fencedLearningWrite" && node.initializer.kind === ts.SyntaxKind.TrueKeyword) declared.add(rel);
      if (ts.isCallExpression(node) && gateSendCall(node) && node.arguments[0] && fnLike(node.arguments[0]) && reachesSink(node.arguments[0], sf, local)) sendsDirect.add(rel);
      if (rel === "server/drivers/engine-input.ts" && ts.isFunctionDeclaration(node) && node.name?.text === "fencedSubmit") fenceRunner = checkFenceRunner(node, checker);
      if (rel === "server/drivers/cli-memory-learning.ts" && ts.isFunctionDeclaration(node) && node.name?.text === "withCliMemoryLearning") failClosed = squash(node.body?.getText() ?? "").includes(FAIL_CLOSED);
      // a nested send: a gate.send whose emit reaches another gate.send or admit, or any send/admit inside pinnedCall (r8 change 4)
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ["send", ...REMOVED_GATE_METHODS].includes(node.expression.name.text) && isGate(checker.getTypeAtLocation(node.expression.expression))) {
        if (insideEmit(node)) problems.push(`nested gate send at ${where(node)}`);
        if (fnName(node) === "pinnedCall" && rel === "server/memory/extractor-connections.ts") problems.push(`send inside pinnedCall at ${where(node)}`);
      }
      // the stop gate is recognised by type (isGateLaunchCallback), so only createStopGate may make one: outside stop-gate.ts no object
      // literal, type assertion or class may stand in for it (a value annotated StopGate whose launch defers would launder a deferred write)
      if (rel !== "server/drivers/stop-gate.ts") {
        const problems = freshGate; // this file's findings are kept for the later programs that reuse its parsed tree (see gateCache)
        if (ts.isObjectLiteralExpression(node)) { const ctx = checker.getContextualType(node); if (ctx && isStopGate(checker.getNonNullableType(ctx))) problems.push(`a hand-built stop gate at ${where(node)}`); }
        if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && isStopGate(checker.getTypeFromTypeNode(node.type)) && !isStopGate(checker.getTypeAtLocation(node.expression))) problems.push(`a stop gate made by a type assertion at ${where(node)}`);
        if (ts.isClassLike(node) && (node.heritageClauses ?? []).some(h => h.types.some(t => isStopGate(checker.getTypeAtLocation(t.expression))))) problems.push(`a class standing in for the stop gate at ${where(node)}`);
        // ...and no one may change a real one: no write to, delete of, define on or proxy over a stop gate member or value
        const isStopGateValue = (e: ts.Expression): boolean => isStopGate(checker.getNonNullableType(checker.getTypeAtLocation(peel(e))));
        const gateOrAny = (e: ts.Expression): boolean => { const t = checker.getTypeAtLocation(peel(e)); return !!(t.flags & ts.TypeFlags.Any) || isStopGate(checker.getNonNullableType(t)); };
        // a member named like a gate's, on a receiver that is a stop gate or untyped (`step` and `handoff` are ordinary names elsewhere)
        const memberOf = (e: ts.Expression): boolean => {
          const x = peel(e);
          if (ts.isPropertyAccessExpression(x)) return GATE_MEMBERS.has(x.name.text) && gateOrAny(x.expression);
          return ts.isElementAccessExpression(x) && ts.isStringLiteralLike(x.argumentExpression) && GATE_MEMBERS.has(x.argumentExpression.text) && gateOrAny(x.expression);
        };
        if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && memberOf(node.left)) problems.push(`a write to a stop gate member at ${where(node)}`);
        if (ts.isDeleteExpression(node) && memberOf(node.expression)) problems.push(`a delete of a stop gate member at ${where(node)}`);
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && (node.expression.expression.text === "Object" || node.expression.expression.text === "Reflect")) {
          const callee = `${node.expression.expression.text}.${node.expression.name.text}`, [first, second] = node.arguments;
          if (/^Object\.(assign|defineProperties|setPrototypeOf)$/.test(callee) && first && (isStopGateValue(first) || (gateOrAny(first) && node.arguments.some(a => ts.isObjectLiteralExpression(peel(a)) && (peel(a) as ts.ObjectLiteralExpression).properties.some(p => !!p.name && p.name.getText() === "launch"))))) problems.push(`${callee} on a stop gate at ${where(node)}`);
          if (/^(Object\.defineProperty|Reflect\.(set|defineProperty|deleteProperty|setPrototypeOf))$/.test(callee) && first && (isStopGateValue(first) || (gateOrAny(first) && second && ts.isStringLiteralLike(second) && GATE_MEMBERS.has(second.text)))) problems.push(`${callee} on a stop gate at ${where(node)}`);
        }
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Proxy" && node.arguments?.[0] && gateOrAny(node.arguments[0])) problems.push(`a Proxy over the stop gate at ${where(node)}`);
        // an untyped value must not flow into a place that expects the stop gate (argument, initializer, return, assignment)
        if (ts.isExpression(node) && (ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent) || ts.isVariableDeclaration(node.parent) || ts.isReturnStatement(node.parent) || ts.isBinaryExpression(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isArrowFunction(node.parent))) {
          // the cheap test first: only an `any`-typed expression can be this, and most are not
          const ctx = checker.getTypeAtLocation(node).flags & ts.TypeFlags.Any ? checker.getContextualType(node) : undefined;
          if (ctx && isStopGate(checker.getNonNullableType(ctx))) problems.push(`an untyped value flows into a stop gate at ${where(node)}`);
        }
      }
      // other checks (section 4): adapterText only at its sites; fixedPrompt only on module-level constants; the r3 builders are gone
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "fixedPrompt") {
        const arg = node.arguments[0];
        const decl = arg && ts.isIdentifier(arg) ? resolve(arg)?.valueDeclaration : undefined;
        const moduleConst = !!decl && ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const) !== 0 && ts.isVariableStatement(decl.parent.parent) && ts.isSourceFile(decl.parent.parent.parent) && !!decl.initializer && (ts.isStringLiteralLike(decl.initializer) || ts.isCallExpression(decl.initializer) || ts.isTemplateExpression(decl.initializer));
        if (!moduleConst) problems.push(`fixedPrompt on a value that is not a module constant at ${where(node)}`);
      }
      if (ts.isIdentifier(node) && ["memorySendFence", "fenceFromCheck", "adapterText"].includes(node.text)) problems.push(`${node.text} at ${where(node)}`);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (rel !== "server/drivers/stop-gate.ts") problems.push(...freshGate);
    // Keep write permissions local to learning transports. All other calls still undergo the payload and owner checks above.
    if (!handlesLearning && !learners.has(rel) && !sendsDirect.has(rel)) sinks.length = initial.sinks;
    observations.set(rel, {
      sinks: sinks.slice(initial.sinks), callers: callers.slice(initial.callers), problems: problems.slice(initial.problems), admitted: admitted.slice(initial.admitted),
      learner: learners.has(rel), declared: declared.has(rel), sendsDirect: sendsDirect.has(rel),
      ...(rel === "server/drivers/engine-input.ts" ? { runner: fenceRunner } : {}),
      ...(rel === "server/drivers/cli-memory-learning.ts" ? { failClosed } : {}),
    });
  }
  for (const pin of pins.validators ?? []) {
    const source = prog.getSourceFile(join(ROOT, pin.file));
    const matches = source ? callsInNode(source).filter(call => fnName(call) === pin.fn && fwd(resolve(call.expression)?.valueDeclaration?.getSourceFile().fileName ?? "") === fwd(join(ROOT, "server/drivers/engine-input.ts"))
      && resolve(call.expression)?.name === "fencedSubmit") : [];
    if (matches.length !== 1) problems.push(`fencedSubmit validator dropped: pinned site ${pin.file}:${pin.fn} matches ${matches.length}`);
  }
  if (!fenceRunner) problems.push(`fencedSubmit changed: its write must run inside turn.fencedWrite when the turn has one (engine-input.ts)`);
  if (!failClosed) problems.push(`withCliMemoryLearning lost its fail-closed fencedLearningWrite check (cli-memory-learning.ts)`);
  const chained = new Set(pins.chains.flatMap(c => c.hops).filter(h => h.from.startsWith(FENCE_RUNNERS.fencedWrite) || squash(h.to).startsWith(FENCE_RUNNERS.fencedWrite)).map(h => h.file));
  for (const file of learners) {
    if (file === "server/drivers/cli-memory-learning.ts") continue;
    if (!declared.has(file)) problems.push(`a withCliMemoryLearning adapter does not declare fencedLearningWrite: ${file}`);
    if (!chained.has(file) && !sendsDirect.has(file)) problems.push(`a withCliMemoryLearning adapter has no prompt write inside a gate's send (no fencedSubmit chain, no gate.send stdin write): ${file}`);
  }
  for (const file of declared) if (!learners.has(file)) problems.push(`fencedLearningWrite declared outside a withCliMemoryLearning adapter: ${file}`);
  return { sinks, callers, problems, admitted };
}

/** The whole-chain synchronous lint for one hop: from the hook (or the function's start) to the next call on the path, nothing awaits,
 *  defers or stores the payload, every timer is pinned and none captures the payload, and the next call is not inside a deferred function. */
function lintHop(prog: ts.Program, hop: Hop, timers: TimerPin[], chain: Hop[] = [hop]): string[] {
  const sf = prog.getSourceFile(join(ROOT, hop.file));
  if (!sf) return [`${hop.file}: missing`];
  const calls: ts.CallExpression[] = [];
  const all = (node: ts.Node) => { if (ts.isCallExpression(node)) calls.push(node); ts.forEachChild(node, all); };
  all(sf);
  const froms = hop.from ? calls.filter(c => anchorOf(c).startsWith(squash(hop.from))) : [];
  if (hop.from && froms.length !== (hop.fromCount ?? 1)) return [`${hop.file}: the hook anchor ${hop.from} matches ${froms.length} calls (expected ${hop.fromCount ?? 1})`];
  const from = froms[hop.fromIndex ?? 0];
  const fn = from ? fnName(from) : hop.fn;
  if (hop.via?.length) return from ? lintViaHop(prog, sf, hop, froms, fn, timers, chain) : [`${hop.file}: a via hop needs its hook anchor`];
  // a fence hop (H1-SENDLOCK): the hook is fencedSubmit(turn, emit), the engine-input.ts helper, and the write must sit inside its emit
  const fence = !!from && squash(hop.from).startsWith(FENCE_RUNNERS.fencedWrite);
  const gateEmit = !!from && squash(hop.from).startsWith("gate.send(");
  let emit: ts.FunctionLikeDeclaration | undefined;
  let emitFile = sf;
  let portAdapter: ts.FunctionLikeDeclaration | undefined;
  // Transport-owner hops resolve their same-scope callback just like a
  // fencedSubmit emit. Only these two actual release parameters are admitted.
  if (hop.callback !== undefined && !gateEmit) {
    const expected = hop.file === "server/drivers/claude.ts" ? { owner: "cliStdinWrite", index: 0 }
      : hop.file === "server/drivers/acp/approval-delivery.ts" ? { owner: "writeAcpResponse", index: 1 } : undefined;
    const checker = prog.getTypeChecker();
    const parameter = from && ts.isIdentifier(from.expression) ? checker.getSymbolAtLocation(from.expression)?.valueDeclaration : undefined;
    if (!expected || !from || hop.callback !== expected.index || from.arguments.length !== 2
      || !parameter || !ts.isParameter(parameter) || parameter.name.getText() !== "release"
      || !ts.isFunctionDeclaration(parameter.parent) || parameter.parent.name?.text !== expected.owner
      || fn !== expected.owner || squash(from.getText()) !== squash(hop.from))
      return [`${hop.file} ${fn}: unreviewed writer callback hop`];
    const bounded = boundedCallback(prog, from, hop.callback);
    if (!bounded.fn) return [`${hop.file} ${fn}: ${bounded.problem}`];
    emit = bounded.fn;
  }
  if (fence) {
    const checker = prog.getTypeChecker();
    const callee = from.expression, decl = ts.isIdentifier(callee) ? (() => { let s = checker.getSymbolAtLocation(callee); if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s); return s?.valueDeclaration; })() : undefined;
    if (!decl || !relFwd(decl.getSourceFile().fileName).endsWith("server/drivers/engine-input.ts") || !(ts.isFunctionDeclaration(decl) && decl.name?.text === "fencedSubmit")) return [`${hop.file} ${fn}: the fence hook is not engine-input.ts fencedSubmit`];
    const arg = from.arguments[1];
    if (arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) emit = arg;
    else if (arg && ts.isIdentifier(arg)) {
      const binding = checker.getSymbolAtLocation(arg)?.valueDeclaration;
      if (binding?.getSourceFile() === sf) {
        if (!ts.isParameter(binding)) {
          const bounded = boundedCallback(prog, from, 1);
          if (!bounded.fn) return [`${hop.file} ${fn}: ${bounded.problem}`];
          emit = bounded.fn;
        }
        // ACP's release adapter forwards its unwrapped parameter through a typed transport port.
        // Prove both callers carry that very release symbol, and that the writer invokes the
        // transport's release parameter with the exact local write symbol.
        if (ts.isParameter(binding) && hop.emit) {
          const adapter = binding.parent;
          if (!(ts.isArrowFunction(adapter) || ts.isFunctionExpression(adapter))) return [`${hop.file} ${fn}: release port is not a function expression`];
          const declaration = adapter.parent && ts.isConditionalExpression(adapter.parent) ? adapter.parent.parent : undefined;
          const releaseSymbol = declaration && ts.isVariableDeclaration(declaration) ? checker.getSymbolAtLocation(declaration.name) : undefined;
          const target = prog.getSourceFile(join(ROOT, hop.emit.file));
          const writer = target && declsNamed(target, hop.emit.fn).find(d => ts.isFunctionDeclaration(d));
          const candidate = target && declsNamed(target, hop.emit.name).filter(d => fnName(d) === hop.emit!.fn);
          const releaseParameter = writer?.parameters.find(p => p.name.getText() === "release");
          const portSymbol = releaseParameter && checker.getSymbolAtLocation(releaseParameter.name);
          const writeSymbol = candidate?.length === 1 && ts.isVariableDeclaration(candidate[0].parent) ? checker.getSymbolAtLocation(candidate[0].parent.name) : undefined;
          const releases = writer?.body && callsInNode(writer.body).filter(c => ts.isIdentifier(c.expression) && checker.getSymbolAtLocation(c.expression) === portSymbol);
          const callerSites = releaseSymbol && calls.filter(c => c.arguments.some(a => ts.isIdentifier(a) && checker.getSymbolAtLocation(a) === releaseSymbol));
          const validPort = writer && releaseParameter && callerSites && callerSites.length >= 2 && releases && releases.length === 1 && releases[0].arguments[1] && checker.getSymbolAtLocation(releases[0].arguments[1]) === writeSymbol;
          const forwarder = declsNamed(sf, "writeTo");
          const forwarding = forwarder.length === 1 && forwarder[0].parameters.find(p => p.name.getText() === "release");
          const forwardedSymbol = forwarding && checker.getSymbolAtLocation(forwarding.name);
          const forwarded = forwarder.length === 1 && forwarder[0].body && callsInNode(forwarder[0].body).some(c => ts.isIdentifier(c.expression) && (() => { let symbol = checker.getSymbolAtLocation(c.expression); if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol); return symbol?.declarations?.some(d => d.getSourceFile() === target && ts.isFunctionDeclaration(d) && d.name?.text === hop.emit!.fn); })() && c.arguments.some(a => ts.isIdentifier(a) && checker.getSymbolAtLocation(a) === forwardedSymbol));
          // MAIN RULING INT-CONFLICT-DEFAULT de1ff54d75 446b419576: the newer direct return lives in a synchronous try that records refusal and rethrows.
          const directReturn = adapter.body === from || ts.isBlock(adapter.body) && (() => {
            const statements = adapter.body.statements;
            const attempt = statements.length === 1 && ts.isTryStatement(statements[0]) ? statements[0] : undefined;
            const returned = attempt?.tryBlock.statements;
            return !!attempt && !attempt.finallyBlock && returned?.length === 1 && ts.isReturnStatement(returned[0]) && returned[0].expression === from
              && !!attempt.catchClause && squash(attempt.catchClause.getText()) === squash("catch (error) { submissionRefused = true; throw error; }");
          })();
          if (validPort && forwarded && candidate?.length === 1 && !isAsyncFn(adapter) && directReturn) {
            const bounded = boundedCallback(prog, releases[0], 1);
            if (!bounded.fn) return [`${hop.file} ${fn}: ${bounded.problem}`];
            emit = bounded.fn; emitFile = target!; portAdapter = adapter;
          }
        }
      }
    }
    if (!emit?.body) return [`${hop.file} ${fn}: the fencedSubmit write is not a resolved same-file function or proven transport port`];
    if (isAsyncFn(emit) || isGenerator(emit)) return [`${hop.file} ${fn}: async emit in fencedSubmit`];
  }
  if (gateEmit) {
    const checker = prog.getTypeChecker(), expression = from.expression;
    const arg = from.arguments[0];
    if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== "send" || !GATE_KEYS.every(k => !!checker.getNonNullableType(checker.getTypeAtLocation(expression.expression)).getProperty(k)) || !arg || !(ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) || isAsyncFn(arg)) return [`${hop.file} ${fn}: gate.send is not a synchronous learning emit`];
    emit = arg;
  }
  const to = callsInNode(emitFile).find(c => (emit ? c.getStart() >= emit.body!.getStart() && c.getEnd() <= emit.getEnd() : fnName(c) === fn) && anchorOf(c).startsWith(squash(hop.to)) && (!from || emit || c.getStart() > from.getEnd()));
  if (!to && squash(hop.to).startsWith("fencedSubmit(turn,"))
    return [`${hop.file}: the hook anchor fencedSubmit(turn, matches 0 calls`];
  if (!to) return [`${hop.file} ${fn}: write anchor moved (${hop.from || "start"} -> ${hop.to})${emit ? ": the write is not inside fencedSubmit's emit" : ""}`];
  let fnNode: ts.Node | undefined = to.parent;
  while (fnNode && !((ts.isArrowFunction(fnNode) || ts.isFunctionExpression(fnNode) || ts.isFunctionDeclaration(fnNode) || ts.isMethodDeclaration(fnNode)) && (emit ? fnNode === emit : nameOfFn(fnNode) === fn))) fnNode = fnNode.parent;
  if (!fnNode || !(fnNode as ts.FunctionLikeDeclaration).body) return [`${hop.file} ${fn}: enclosing function not found`];
  const out: string[] = [];
  if (!from && hop.file === "server/drivers/claude.ts" && hop.fn === "write") {
    const releases = calls.filter(c => ts.isIdentifier(c.expression) && c.expression.text === "release" && c.arguments[0] && ts.isIdentifier(c.arguments[0]) && c.arguments[0].text === "write" && fnName(c) === "cliStdinWrite");
    if (releases.length !== 1) out.push(`${hop.file} ${fn}: writer callback escapes its bounded dispatcher`);
    else { const bounded = boundedCallback(prog, releases[0], 0); if (!bounded.fn) out.push(`${hop.file} ${fn}: ${bounded.problem}`); }
  }
  if (!from && (isAsyncFn(fnNode) || isGenerator(fnNode))) out.push(`${hop.file} ${fn}: chain function is async or a generator`);
  // the write may sit only in a synchronous Promise executor below the innermost function that holds the hook (or below the function)
  const fnLike = (n: ts.Node) => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);
  let hookFn: ts.Node = fnNode;
  if (emit) hookFn = emit;
  else if (from) for (let cur: ts.Node = from.parent; cur && cur !== fnNode; cur = cur.parent) if (fnLike(cur)) { hookFn = cur; break; }
  if (!(to.getStart() >= hookFn.getStart() && to.getEnd() <= hookFn.getEnd())) out.push(`${hop.file} ${fn}: the write is outside the hook's function`);
  if (emit && from) {
    let originalFn: ts.Node | undefined = from.parent;
    while (originalFn && !(fnLike(originalFn) && nameOfFn(originalFn) === fn)) originalFn = originalFn.parent;
    if (originalFn) deferredBetween(prog, from, portAdapter ?? originalFn, hop.file, fn, out);
  }
  deferredBetween(prog, to, to.getStart() >= hookFn.getStart() && to.getEnd() <= hookFn.getEnd() ? hookFn : fnNode, hop.file, fn, out);
  lintRange(prog, hop, fn, fnNode, emit ? emit.body!.getStart() : from ? from.getEnd() : (fnNode as ts.FunctionLikeDeclaration).body!.getStart(), to, timers, out);
  return out;
}

/** A dispatcher exception belongs to the exact fallback branch of the owner
 * being checked. Matching a callee and argument position alone would let the
 * same callback escape after COMMIT or run again for a learning input frame.
 * lintWriterContracts separately pins these complete routing statements. */
function reviewedWriterFallback(ownerCall: ts.CallExpression, dispatcher: ts.CallExpression): boolean {
  const statement = dispatcher.parent;
  if (!ts.isExpressionStatement(statement) || statement.expression !== dispatcher) return false;
  const ownerStatement = ownerCall.parent;
  if (!ts.isExpressionStatement(ownerStatement)) return false;
  const file = relFwd(ownerCall.getSourceFile().fileName);
  if (file === "server/drivers/codex.ts" && fnName(ownerCall) === "send") {
    const block = ownerStatement.parent, attempt = block.parent, branch = attempt.parent;
    return ts.isBlock(block) && ts.isTryStatement(attempt) && attempt.tryBlock === block
      && ts.isIfStatement(branch) && branch.thenStatement === attempt && branch.expression.getText() === "input"
      && branch.elseStatement === statement;
  }
  if (file === "server/drivers/acp/approval-delivery.ts" && fnName(ownerCall) === "writeAcpResponse") {
    const branch = ownerStatement.parent;
    if (!ts.isIfStatement(branch) || branch.thenStatement !== ownerStatement || branch.expression.getText() !== "release") return false;
    const fallback = branch.elseStatement;
    return !!fallback && ts.isIfStatement(fallback) && fallback.expression.getText() === "beforeWrite"
      && (fallback.thenStatement === statement || fallback.elseStatement === statement);
  }
  return false;
}

/** Resolve only a same-scope const callback. Every reference must be a direct
 * call or one of the reviewed synchronous dispatcher arguments. No alias,
 * reassignment, escaping shorthand, mutable callback or imported function is
 * accepted. The dispatchers themselves are checked by lintWriterContracts. */
function boundedCallback(prog: ts.Program, call: ts.CallExpression, index: number): { fn?: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration; problem?: string } {
  const arg = call.arguments[index];
  if (!arg) return { problem: "missing writer callback" };
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return { fn: arg };
  if (!ts.isIdentifier(arg)) return { problem: "writer callback is not an inline function or a bounded const" };
  const checker = prog.getTypeChecker(), symbol = checker.getSymbolAtLocation(arg), decl = symbol?.valueDeclaration;
  const declaredFunction = decl && ts.isFunctionDeclaration(decl) && decl.body && decl.getSourceFile() === call.getSourceFile() ? decl : undefined;
  const initializer = decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const) && decl.initializer
    && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) && decl.getSourceFile() === call.getSourceFile() ? decl.initializer : undefined;
  if (!decl || (!declaredFunction && !initializer)) return { problem: "writer callback is not a same-file const function" };
  const scope = (n: ts.Node): ts.Node | undefined => { for (let p = n.parent; p; p = p.parent) if (fnLike(p)) return p; return undefined; };
  if (initializer && scope(decl) !== scope(call)) return { problem: "writer callback crosses a function boundary" };
  const declarationName = declaredFunction?.name ?? (ts.isVariableDeclaration(decl) ? decl.name : undefined);
  let problem: string | undefined;
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && n !== declarationName
      && (ts.isShorthandPropertyAssignment(n.parent) ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n)) === symbol) {
      const parent = n.parent;
      if (ts.isCallExpression(parent)) {
        if (parent.expression === n && scope(parent) === scope(call)
          && relFwd(call.getSourceFile().fileName) === "server/drivers/claude.ts" && fnName(parent) === "cliStdinWrite"
          && ts.isIfStatement(parent.parent.parent) && parent.parent.parent.elseStatement === parent.parent) { /* checked release fallback only */ }
        else if (parent === call && parent.arguments[index] === n) { /* this checked owner */ }
        else if (ts.isIdentifier(parent.expression)) {
          let target = checker.getSymbolAtLocation(parent.expression);
          if (target && target.flags & ts.SymbolFlags.Alias) target = checker.getAliasedSymbol(target);
          const file = target?.valueDeclaration?.getSourceFile().fileName ?? "";
          const name = parent.expression.text;
          const position = name === "releaseNativeAnswer" ? 3 : name === "emitEngineWire" ? 2 : -1;
          const module = name === "releaseNativeAnswer" ? "engine-input" : "engine-wire";
          if (!(position >= 0 && parent.arguments[position] === n && fwd(file).endsWith(`/server/drivers/${module}.ts`)
            && scope(parent) === scope(call) && reviewedWriterFallback(call, parent))) problem = "writer callback escapes its bounded dispatcher";
        } else problem = "writer callback escapes its bounded dispatcher";
      } else problem = "writer callback is referenced other than by a bounded call";
    }
    ts.forEachChild(n, visit);
  };
  visit(call.getSourceFile());
  return problem ? { problem } : { fn: declaredFunction ?? initializer };
}
/** Whether a function between a write and its chain function may run after the write's caller returns. The only functions that run
 *  inline are a synchronous Promise executor and a non-async stop-gate launch callback (isGateLaunchCallback). */
function deferredBetween(prog: ts.Program, from: ts.Node, stop: ts.Node, hopFile: string, fn: string, out: string[]): void {
  const checker = prog.getTypeChecker();
  for (let cur: ts.Node = from.parent; cur && cur !== stop; cur = cur.parent) {
    // any function between them, a declaration or a method too: a declared function may be handed to a timer or a then
    if (execBoundary(cur)) {
      const executor = (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && ts.isNewExpression(cur.parent) && cur.parent.expression.getText() === "Promise" && cur.parent.arguments?.[0] === cur && !isAsyncFn(cur) && !isGenerator(cur);
      if (!executor && !isGateLaunchCallback(checker, cur)) out.push(`${hopFile} ${fn}: the write sits in a deferred function`);
    }
  }
}
/** Every function in the file declared under `name`: `function name`, or `const name = () => ...` / `= function ...`. */
function declsNamed(sf: ts.SourceFile, name: string): ts.FunctionLikeDeclaration[] {
  const out: ts.FunctionLikeDeclaration[] = [];
  const v = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) out.push(n);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) out.push(n.initializer);
    ts.forEachChild(n, v);
  };
  v(sf);
  return out;
}
/** A hook hop whose write sits in same-file helpers (`via`). Each named helper must be a non-async function that a call inside the hook's
 *  function reaches after the hook, outside any deferred function; the path to the write inside the helper is then linted as a hop of its own. */
function lintViaHop(prog: ts.Program, sf: ts.SourceFile, hop: Hop, froms: ts.CallExpression[], fn: string, timers: TimerPin[], chain: Hop[]): string[] {
  const out: string[] = [];
  const own = hop.fromIndex ?? 0, from = froms[own];
  // A hook that occurs more than once (the ACP prompt and its one connection retry, 89d9d68873c): each call of a helper belongs to the last
  // hook before it, so a repeated write needs a hook of its own. A call that no hop of this chain owns is reported here.
  const hookOf = (site: ts.CallExpression): number => froms.reduce((last, hook, i) => hook.getEnd() < site.getStart() ? i : last, -1);
  const ownedElsewhere = (site: ts.CallExpression, name: string): boolean => { const i = hookOf(site); return i !== own && chain.some(h => h !== hop && h.file === hop.file && squash(h.from) === squash(hop.from) && (h.fromIndex ?? 0) === i && !!h.via?.includes(name)); };
  const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration => execBoundary(n);
  let fnNode: ts.Node | undefined = from.parent;
  while (fnNode && !(isFn(fnNode) && nameOfFn(fnNode) === fn)) fnNode = fnNode.parent;
  if (!fnNode) return [`${hop.file} ${fn}: enclosing function not found`];
  let hookFn: ts.Node = fnNode;
  for (let cur: ts.Node = from.parent; cur && cur !== fnNode; cur = cur.parent) if (isFn(cur)) { hookFn = cur; break; }
  for (const name of hop.via ?? []) {
    // the helper's declaration, and EVERY reference to it in the file: each must be a plain call, after the hook and inside the hook's
    // function. A reference that is not a call (`.then(helper)`, `helper.bind(...)`, `const f = helper`) could run it later, and a call
    // outside the hook's function or before the hook writes without the admission.
    const decls = declsNamed(sf, name);
    const helper = decls.length === 1 ? decls[0] : undefined;
    if (!helper || !helper.body) { out.push(`${hop.file} ${fn}: helper ${name} is not exactly one same-file function`); continue; }
    if (isAsyncFn(helper)) out.push(`${hop.file} ${fn}: helper ${name} is async`);
    if (isGenerator(helper)) out.push(`${hop.file} ${fn}: helper ${name} is a generator`);
    // by NAME, not by symbol: any identifier spelled like the helper (a shorthand property, a property access, a rebinding) is a reference
    const refs: ts.Identifier[] = [];
    const collect = (n: ts.Node) => { if (ts.isIdentifier(n) && n.text === name && n !== helper.name && n !== (helper.parent as ts.VariableDeclaration).name) refs.push(n); ts.forEachChild(n, collect); };
    collect(sf);
    const sites: ts.CallExpression[] = [];
    for (const ref of refs) {
      if (ts.isCallExpression(ref.parent) && ref.parent.expression === ref) sites.push(ref.parent);
      else out.push(`${hop.file} ${fn}: helper ${name} is referenced other than by a plain call at ${relFwd(sf.fileName)}:${sf.getLineAndCharacterOfPosition(ref.getStart()).line + 1}`);
    }
    for (const site of sites) if (!ownedElsewhere(site, name) && !(hookOf(site) === own && site.getStart() >= hookFn.getStart() && site.getEnd() <= hookFn.getEnd() && site.getStart() > from.getEnd())) out.push(`${hop.file} ${fn}: the write is outside the hook's function (helper ${name} is called outside it or before the hook)`);
    const inside = sites.filter(c => hookOf(c) === own && c.getStart() >= hookFn.getStart() && c.getEnd() <= hookFn.getEnd() && c.getStart() > from.getEnd());
    if (!inside.length) { if (!sites.some(site => hookOf(site) === own)) out.push(`${hop.file} ${fn}: helper ${name} is never called after the hook`); continue; }
    for (const site of inside) {
      deferredBetween(prog, site, hookFn, hop.file, fn, out);
      lintRange(prog, hop, fn, fnNode, from.getEnd(), site, timers, out);
    }
    const writes = callsInNode(helper.body).filter(c => anchorOf(c).startsWith(squash(hop.to)));
    if (!writes.length) { out.push(`${hop.file} ${name}: write anchor moved (${hop.to})`); continue; }
    for (const write of writes) {
      deferredBetween(prog, write, helper, hop.file, name, out);
      lintRange(prog, hop, name, helper, helper.body.getStart(), write, timers, out);
    }
  }
  return out;
}
function callsInNode(root: ts.Node): ts.CallExpression[] { const out: ts.CallExpression[] = []; const v = (n: ts.Node) => { if (ts.isCallExpression(n)) out.push(n); ts.forEachChild(n, v); }; v(root); return out; }
/** The synchronous lint of the code between `start` and `to` inside `fnNode`: nothing awaits (but the write call itself), every timer is
 *  pinned and none captures the payload, no callback is handed the payload, and the payload is not stored outside the function. */
function lintRange(prog: ts.Program, hop: Hop, fn: string, fnNode: ts.Node, start: number, to: ts.CallExpression, timers: TimerPin[], out: string[]): void {
  const end = to.getStart();
  const payload = new Set(hop.payload.map(squash));
  const captures = (node: ts.Node): boolean => { let hit = false; const v = (n: ts.Node) => { if ((ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) && payload.has(squash(n.getText()))) hit = true; if (!hit) ts.forEachChild(n, v); }; v(node); return hit; };
  const fnStart = fnNode.getStart(), fnEnd = fnNode.getEnd();
  const walk = (node: ts.Node) => {
    const at = node.getStart();
    if (at >= start && at < end) {
      // an await is allowed only around the write call itself (the call runs before the suspension)
      if (ts.isAwaitExpression(node) && !(to.getStart() >= node.expression.getStart() && to.getEnd() <= node.getEnd())) out.push(`${hop.file} ${fn}: await on the hook chain (${anchorOf(node).slice(0, 60)})`);
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
        if (TIMERS.has(name)) {
          if (!timers.some(t => t.file === hop.file && anchorOf(node).startsWith(squash(t.anchor)))) out.push(`${hop.file} ${fn}: unpinned timer on the hook chain (${anchorOf(node).slice(0, 60)})`);
          if (captures(node)) out.push(`${hop.file} ${fn}: a timer captures the payload`);
        }
        if (["then", "catch", "finally", "on", "once", "addListener", "addEventListener"].includes(name) && node.arguments.some(captures)) out.push(`${hop.file} ${fn}: the payload is handed to a callback (${name})`);
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) && captures(node.right)) {
        const decl = prog.getTypeChecker().getSymbolAtLocation(node.left)?.valueDeclaration;
        if (decl && !(decl.getStart() >= fnStart && decl.getEnd() <= fnEnd)) out.push(`${hop.file} ${fn}: the payload is stored outside the chain`);
      }
    }
    if (node.getEnd() > start && at < end) ts.forEachChild(node, walk);
  };
  ts.forEachChild(fnNode, walk);
}
function nameOfFn(node: ts.Node): string {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) return node.name.getText();
  const p = functionBinding(node);
  if (p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))) return p.name.getText();
  if (p && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return squash(p.left.getText()).slice(0, 60);
  return "";
}

const keyOf = (e: { file: string; fn: string; anchor: string; n?: number; kind?: string; callee?: string }) => `${e.file}|${e.fn}|${e.kind ?? e.callee}|${e.anchor}|${e.n ?? 0}`;
function diff(found: Scan, pins: Pins): string[] {
  const out: string[] = [...found.problems];
  for (const [label, have, want] of [["sink", found.sinks, pins.sinks], ["caller", found.callers, pins.callers]] as const) {
    const pinned = new Set(want.map(keyOf)), seen = new Set(have.map(keyOf));
    for (const e of have) if (label === "sink" && !pinned.has(keyOf(e))) out.push(`unpinned ${label}: ${keyOf(e)}`);
    for (const e of want) if (!seen.has(keyOf(e))) out.push(`vanished or moved ${label} pin: ${keyOf(e)}`);
  }
  for (const e of pins.sinks) if (e.reason === "adapter-write" && !e.admittedBy) out.push(`adapter-write without admittedBy: ${keyOf(e)}`);
  for (const e of [...pins.sinks, ...pins.callers]) if ((e.reason === "learning-path" || e.reason === "learning-local") && !e.admittedBy) out.push(`${e.reason} without admittedBy: ${keyOf(e)}`);
  // the hidden learning turn carries the flattened extraction/grounding/inference messages: every sendTurn there must hand the engine
  // the gate's send as its fencedWrite hook (GrokBuild r1, H1-SENDLOCK), so it can never be pinned under another reason
  for (const e of [...found.sinks, ...pins.sinks]) if (e.file === "server/drivers/cli-memory-learning.ts" && e.kind === "sendTurn" && pins.sinks.find(p => keyOf(p) === keyOf(e))?.admittedBy !== "fence:fencedWrite") out.push(`a learning sendTurn without the fencedWrite fence: ${keyOf(e)}`);
  const writes = pins.sinks.filter(e => e.reason === "adapter-write").length;
  // one write per chain, or one per helper a chain's last hop names in `via`
  const sites = pins.chains.reduce((n, c) => n + (c.hops[c.hops.length - 1]?.via?.length || 1), 0);
  if (writes !== sites) out.push(`adapter-write pins (${writes}) and linted chain writes (${sites}) differ`);
  // and each helper a chain names in `via` has its own adapter-write pin (one pin per verified write, not just the same total)
  for (const c of pins.chains) {
    const last = c.hops[c.hops.length - 1];
    for (const name of last?.via ?? []) if (!pins.sinks.some(e => e.reason === "adapter-write" && e.file === last.file && e.fn === name && e.anchor.startsWith(squash(last.to)))) out.push(`chain ${c.name}: no adapter-write pin for its helper ${name}`);
  }
  return out;
}
function lintChains(prog: ts.Program, pins: Pins): string[] {
  return [...lintWriterContracts(prog), ...pins.chains.flatMap(chain => {
    // Repeated hooks need an exact count and one hop for every occurrence. A new,
    // deleted or duplicated hook cannot silently select another submission path.
    const groups = new Map<string, Hop[]>();
    for (const hop of chain.hops) if (hop.from) {
      const key = `${hop.file}|${squash(hop.from)}`;
      groups.set(key, [...(groups.get(key) ?? []), hop]);
    }
    const coverage: string[] = [];
    for (const [key, hops] of groups) {
      const count = hops[0].fromCount ?? 1;
      const indices = hops.map(h => h.fromIndex ?? 0).sort((a, b) => a - b);
      if (!Number.isInteger(count) || count < 1 || hops.length !== count
        || hops.some(h => (h.fromCount ?? 1) !== count)
        || indices.some((index, i) => index !== i)) coverage.push(`${chain.name}: incomplete hook coverage for ${key}`);
    }
    return [...coverage, ...chain.hops.flatMap(hop => lintHop(prog, hop, pins.timers, chain.hops).map(p => `${chain.name}: ${p}`))];
  })];
}

/** Small, reviewed callback plumbing contracts, independent of the inventory.
 * These are syntax nodes, not substrings: moving a check out of its owner or
 * keeping its spelling in a comment cannot satisfy a contract. The payload
 * path below each dispatcher is still walked by lintHop. */
function lintWriterContracts(prog: ts.Program): string[] {
  const out: string[] = [];
  const tokens = (text: string): string => {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
    const parts: string[] = [];
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) parts.push(`${kind}:${scanner.getTokenText()}`);
    return JSON.stringify(parts);
  };
  const requireNode = (file: string, label: string, syntax: string, owner?: string) => {
    const sf = prog.getSourceFile(join(ROOT, file));
    const compact = squash(syntax), exactTokens = tokens(syntax);
    let count = 0;
    const visit = (n: ts.Node) => { if ((!owner || fnName(n) === owner) && squash(n.getText()) === compact && tokens(n.getText()) === exactTokens) count = (count ?? 0) + 1; ts.forEachChild(n, visit); };
    if (sf) visit(sf);
    if (count !== 1) out.push(`${file}: ${label} contract changed (expected one syntax node, got ${count})`);
  };
  // Type provenance alone cannot establish same-tick execution: prove the
  // shipped StopGate.launch still calls its callback directly on both paths.
  const stopFile = prog.getSourceFile(join(ROOT, "server/drivers/stop-gate.ts"));
  const launches = stopFile ? declsNamed(stopFile, "launch") : [];
  const launch = launches[0];
  const checker = prog.getTypeChecker();
  let direct = 0, escaped = false;
  if (launch?.body) {
    const callback = checker.getSymbolAtLocation(launch.parameters[1].name);
    const visit = (n: ts.Node) => {
      if (ts.isAwaitExpression(n)) escaped = true;
      if (ts.isIdentifier(n) && n !== launch.parameters[1].name && checker.getSymbolAtLocation(n) === callback) {
        if (!ts.isCallExpression(n.parent) || n.parent.expression !== n) escaped = true;
        else { direct++; const deferred: string[] = []; deferredBetween(prog, n.parent, launch, "server/drivers/stop-gate.ts", "launch", deferred); if (deferred.length) escaped = true; }
      }
      ts.forEachChild(n, visit);
    };
    visit(launch.body);
  }
  if (launches.length !== 1 || !launch || isAsyncFn(launch) || isGenerator(launch) || direct !== 2 || escaped) out.push("server/drivers/stop-gate.ts: actual StopGate.launch is not a synchronous bounded callback");
  requireNode("server/drivers/stop-gate.ts", "StopGate stops before launch", `if (w || e.done) throw new GateStopped(w);`, "launch");
  requireNode("server/drivers/acp/core.ts", "ACP prompt frame classification", `promptFrame = (obj as { method?: string }).method === "session/prompt"`, "send");
  // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d 446b419576e: exact synchronous Stop/fence owner plus refusal bookkeeping; every bypass mutant stays.
  // The steer arm (c0549f1a5a) releases through emitEngineWire and refuses without its caller's beforeWrite.
  requireNode("server/drivers/acp/core.ts", "ACP fenced release and inside-owner Stop", `release = promptFrame ? <T>(wire: string, write: () => T): T => {
    try {
      if (steerWrite) return emitEngineWire(beforeWrite, wire, write, () => {
        if (turnHalted()) throw new Error("ACP_TURN_STOPPED");
        checkTrustEpoch();
        if (!beforeWrite) throw new Error("MEMORY_CONTEXT_REVOKED");
        beforeWrite();
      });
      return fencedSubmit(turn, write, wire, () => {
        if (turnHalted()) throw new Error("ACP_TURN_STOPPED");
        checkTrustEpoch();
        fenceBeforeWrite(fence, state, obj, settleHalted);
      });
    } catch (error) { if (!steerWrite) submissionRefused = true; throw error; }
  } : beforeWrite && nativeAnswer ? <T>(wire: string, write: () => T): T =>
    releaseNativeAnswer(turn.releaseBinding ?? null, "acp:approval", wire, () => {
      beforeWrite();
      return write();
    }) : undefined`, "send");
  requireNode("server/drivers/acp/core.ts", "ACP native response classification", `nativeAnswer = message.id !== undefined && (message.result !== undefined || message.error !== undefined)`, "send");
  // Both the pooled and unpooled transport must receive the same release.
  requireNode("server/drivers/acp/core.ts", "ACP pooled release forwarding", `writeTo(threadId, proc, obj, done, requestUrl, turn.releaseBinding, beforeWrite, release)`, "send");
  const requireTail = (file: string, fn: string, callee: string, tail: string) => {
    const sf = prog.getSourceFile(join(ROOT, file));
    const calls = sf ? callsInNode(sf).filter(c => fnName(c) === fn && c.expression.getText() === callee) : [];
    const valid = calls.length === 1 && squash(calls[0].getText()).endsWith(squash(tail));
    if (!valid) out.push(`${file}: ${fn} ${callee} release forwarding contract changed`);
  };
  requireTail("server/drivers/acp/core.ts", "send", "writeAcpResponse", ", requestUrl, turn.releaseBinding ?? null, beforeWrite, release)");
  requireTail("server/drivers/acp/core.ts", "writeTo", "writeAcpResponse", ", requestUrl, binding ?? null, beforeWrite, release)");
  requireNode("server/drivers/acp/approval-delivery.ts", "ACP synchronous release", `if (release) release(wire, write); else if (beforeWrite) emitEngineWire(beforeWrite, wire, write); else releaseNativeAnswer(binding, "acp:approval", wire, write);`, "writeAcpResponse");
  requireNode("server/drivers/codex.ts", "Codex input frame classification", `input = method === "turn/start" || method === "review/start" || method === "thread/compact/start"`, "send");
  requireNode("server/drivers/codex.ts", "Codex inside-owner Stop", `if (input) try { fencedSubmit(turn, write, wire, () => {
    const why = gate.why(entry);
    if (why || entry.done || stopRequested) throw new GateStopped(why);
  }); } catch (error) { completed(false); promptSubmissionRefused = !promptWriteEntered; throw error; }
  else releaseNativeAnswer(nativeBinding, "codex:protocol", wire, write);`, "send");
  requireNode("server/drivers/antigravity.ts", "Antigravity inside-owner Stop validator", `() => {
    if (gate.why(entry) || entry.done || stopRequested) throw new GateStopped(gate.why(entry));
  }`, "writePrompt");
  requireNode("server/drivers/pi.ts", "Pi inside-owner Stop validator", `() => {
    if (stopGate.why(e) || e.done) throw new Error("PI_TURN_STOPPED");
  }`, "send");
  requireNode("server/drivers/claude.ts", "Claude validator provenance", `release: StdinFrame["release"] = (write, validate) => {
            if(promptReleased)throw new Error('Claude prompt already released');
            validate();
            promptTurn=s.turn;
            // Commit the send-store release before opening the final byte-fence
            // transaction. A nested savepoint would roll back on a crash after IO.
            if(input){
              try { releaseAttempt=input.beforeSubmit?.();promptReleased=true; }
              catch(error){
                if(boundary)promptSubmissionRefusals.set(boundary,{error});
                if(typeof error==='object'&&error!==null)submissionRefusals.add(error);
                throw error;
              }
            }
            const emit = () => {
              promptReleased=true;
              boundary?.markInFlight(); if (boundary) partialWrites.add(boundary); return write();
            };
            const check=()=>{validate();if(!input)beforeWrite?.();};
            return input ? fencedSubmit(input, emit, wire, check) : emitEngineWire(beforeWrite, wire, emit, check);
          }`, "writeUser");
  requireNode("server/drivers/claude.ts", "Claude live Stop and writable validator", `validate = () => {
    if (release && "turn" in s && (s.closing || !s.turn || s.turn.stopRequested || s.turn.settled)) throw new GateStopped("asked");
    if (!s.child.stdin.writable || s.child.stdin.destroyed) throw new Error("Claude stdin is not writable");
  }`, "cliStdinWrite");
  requireNode("server/drivers/claude.ts", "held S2 frames route before release", `if (route === "held") return;`, "cliStdinWrite");
  requireNode("server/drivers/claude.ts", "held S2 frames reacquire release", `if (release) release(write, validate); else write();`, "cliStdinWrite");
  requireNode("server/drivers/claude.ts", "stdin revalidates inside the owner", `write = () => { validate(); return registerBusyloopRequestSite(fluxRouteFor(s.requestUrl), s.child.stdin.write(wire, done)); }`, "cliStdinWrite");
  requireNode("server/drivers/claude.ts", "S2 flush retains captured release", `gate.forward(frame, () => cliStdinWrite(kept, frame.wire, frame.done, frame.release))`);
  const claudeSource = prog.getSourceFile(join(ROOT, "server/drivers/claude.ts"));
  if (claudeSource) {
    const symbols = new Set<ts.Symbol>();
    const inspect = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.name.getText() === "validate" && fnName(node) === "cliStdinWrite") {
        const symbol = checker.getSymbolAtLocation(node.name);
        if (symbol) symbols.add(symbol);
        if (!ts.isVariableDeclarationList(node.parent) || !(node.parent.flags & ts.NodeFlags.Const)) out.push("server/drivers/claude.ts: mutable forwarded validator");
      }
      ts.forEachChild(node, inspect);
    };
    inspect(claudeSource);
    const assignments = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        && ts.isIdentifier(node.left) && symbols.has(checker.getSymbolAtLocation(node.left)!)) out.push("server/drivers/claude.ts: forwarded validator reassigned");
      ts.forEachChild(node, assignments);
    };
    assignments(claudeSource);
  }
  const claude = prog.getSourceFile(join(ROOT, "server/drivers/claude.ts"));
  const routed = claude ? callsInNode(claude).filter(c => fnName(c) === "cliStdinWrite" && c.expression.getText() === "gate.route") : [];
  const released = claude ? callsInNode(claude).filter(c => fnName(c) === "cliStdinWrite" && c.expression.getText() === "release") : [];
  if (routed.length !== 1 || released.length !== 1 || routed[0].getStart() >= released[0].getStart()) out.push("server/drivers/claude.ts: S2 routing precedes every authorization contract changed");
  requireNode("server/drivers/cli-memory-learning.ts", "learning callback hands writer and validator to the owner", `fencedWrite = gate ? <R>(write: () => R, validate?: (context: ReleaseContext) => void): R => {
    try { return gate.send(write, validate); }
    catch (error) { state.fenced = error instanceof Error ? error : new MemorySendFenced(); finish(); throw error; }
  } : undefined`, "hiddenTurnRunner");
  requireNode("server/drivers/engine-input.ts", "owner validation, binding and generation", `validate = (context: ReleaseContext) => {
    assertReleaseContext(context, db);
    activeContext = context;
    let result: unknown;
    try { result = extra?.(context); }
    catch (error) { ownerFailure = true; throw error; }
    if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("ASYNC_RELEASE_TRANSACTION");
    if (binding) assertConsumingBinding(binding);
    fence.atWrite?.();
    checkEngineInput(fence, prompt, bytes);
  }`, "engineWriter");
  requireNode("server/drivers/engine-input.ts", "final write binding and generation", `emit = () => {
    if (!activeContext) throw new EngineInputRevoked({ state: "checking", reason: "not-built" });
    assertReleaseContext(activeContext, db);
    if (binding) assertConsumingBinding(binding);
    checkEngineInput(fence, prompt, bytes);
    reserveRelease(budgets, { attempts: 1, bytes: bytes!, work: 1 });
    entered = true;
    return write();
  }`, "engineWriter");
  // 1.0.21 cause4: emit's write() is this wrapper; the caller's write runs first and only an accepted release is counted after it.
  requireNode("server/drivers/engine-input.ts", "final write runs the caller's write first", `write = (): R => {
      const taken = release();
      for (const budget of budgets) budget.accepted();
      fence.checkRecall = undefined;
      return taken;
    }`, "engineWriter");
  return out;
}

it("learning payloads reach only synchronous, admitted writers", () => {
  const pins: Pins = JSON.parse(readFileSync(PINS_FILE, "utf8"));
  const base = program();
  const found = scan(base, pins);
  expect([...diff(found, pins), ...lintChains(base, pins)]).toEqual([]);
  // Neither HTTP extraction nor the PIP HTTP transport may exempt its fetch.
  expect(pins.sinks.filter(e => (e.kind === "fetch" || e.kind === "alias-call") && (e.file === "server/drivers/http-text-only.ts" || e.file === "server/memory/extract.ts"))).toEqual([]);
}, 600_000);

it("the ACP connection retry writes the prompt again only right after a submission fence of its own (89d9d68873c)", () => {
  const pins: Pins = JSON.parse(readFileSync(PINS_FILE, "utf8"));
  const file = "server/drivers/acp/core.ts", text = readFileSync(join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
  const mutate = (source: string, anchor: string, replacement: string) => {
    expect(source.split(anchor)).toHaveLength(2);
    const changed = source.replace(anchor, replacement);
    expect(changed).not.toBe(source);
    return changed;
  };
  const acp = (changed: string) => lintChains(program(undefined, { file, text: changed }), pins).filter(problem => problem.startsWith("acp:")).join("\n");
  expect(acp(text)).toBe("");
  const retry = "promptAttempt = turn.beforeSubmit?.();\n              result = await sendPrompt();";
  expect(acp(mutate(text, retry, "result = await sendPrompt();"))).toMatch(/matches 2 calls \(expected 3\)/);
  expect(acp(mutate(text, retry, retry.replace("result =", "await Promise.resolve(); result =")))).toMatch(/await on the hook chain/);
  expect(acp(mutate(text, retry, retry.replace("result = await sendPrompt();", "setTimeout(() => void sendPrompt(), 1);")))).toMatch(/deferred function/);
  expect(acp(mutate(text, retry, retry + " await sendPrompt();"))).toMatch(/await on the hook chain/);
  const posture = "turn.beforeSubmit?.();\n              result = await registerBusyloopRequestSite(";
  expect(acp(mutate(text, posture, posture.replace("result =", "await sendPrompt(); result =")))).toMatch(/helper sendPrompt is called outside it or before the hook/);
}, 600_000);

useOutsideStoreFixture();
