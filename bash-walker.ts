// bash のコマンドを実行順にたどり、変数・作業ディレクトリ・関数・グロブの設定（ShellState）と、
// このコマンドの中で書かれたファイル（VirtualFs）を追いながら、各コマンドを inspector.ts の検査へ渡す。
// 分岐（&& || if case ループ）は両方の枝を歩いて合流し、パイプラインとサブシェルは状態を持ち帰らない。
import { basename, dirname, join } from "node:path";
import type { ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { BashHeredoc, BashNode, BashTree, CommandParts, PathRole } from "./types.ts";
import { PARSER_UNAVAILABLE_REASON, findCommandNodes, getBashParser, treeHasSyntaxError } from "./parser.ts";
import {
  bashWorkingDirectory,
  checkBashValues,
  commandBasename,
  commandPathRoles,
  copyOperands,
  duplicationWritesFile,
  linkIsSymbolic,
  linkPairs,
  maskedCommandValues,
  nestedCommandParts,
  parseXargsOptions,
  redirectOperator,
  redirectOwnerStart,
  redirectRoles,
  shellPathArguments,
  unwrapWrapper,
} from "./command.ts";
import { UNBOUNDED_WRITE, block, gitBashTmpPathRoles, isStaticPathValue, resolveShellPath } from "./path-policy.ts";
import { VirtualFs } from "./virtual-fs.ts";
import {
  DISK_FILE_SYSTEM,
  UNKNOWN,
  VALUE_LIMITS,
  applyAssignDefaults,
  assign,
  childEnvironment,
  combine,
  containsUnknown,
  expandToStrings,
  expandWordNodes,
  heredocAsDoubleQuoted,
  initialState,
  joinStates,
  integerCandidates,
  lookup,
  parseArithmeticInteger,
  restoreVariable,
  sameState,
  setExported,
  uniqueCandidates,
  withCwd,
  type Binding,
  type ExpandContext,
  type ShellEnvironment,
  type ShellState,
  type VarCandidate,
} from "./shell-value.ts";
import {
  checkPaths,
  enterNested,
  inlineKey,
  LIMIT_REASON,
  WALK_ERROR_REASON,
  inspectCommandParts,
  inspectStdinScript,
  isDecision,
  spendBudget,
  xargsWithInput,
  type InspectContext,
} from "./inspector.ts";

type Decision = ToolCallEventResult;
// 標準入力の中身の候補。分からないか、渡されていなければ undefined。
type Stdin = readonly string[] | undefined;
// conditional は、実行されたかどうか分からない位置（分岐の片側、ループの本体）であることを表す（仮想ファイルの書き込みを置き換えでなく追加にする）。
// captureStdout は、この文の標準出力を後で使う（パイプの次の要素、ファイルへの書き込み）ことを表す。使わないときは cat の中身を読まない。
// pipelineChain は、外側のパイプラインの要素として歩くリダイレクト付きのパイプライン（下の pipelineChainLength）であることを示す。
type WalkFlow = { readonly conditional: boolean; readonly stdin?: Stdin; readonly captureStdout?: boolean; readonly pipelineChain?: boolean };
type WalkResult = { readonly decision?: Decision; readonly state: ShellState; readonly stdout?: readonly string[] };
type RedirectWrite = { readonly path: string; readonly append: boolean; readonly fromStdout: boolean };

const NON_STATEMENT_TYPES = new Set([
  ";", ";;", ";&", ";;&", "&", "|", "|&", "&&", "||", "\n", "{", "}", "(", ")", "((", "))", "[[", "]]",
  "do", "done", "then", "fi", "else", "elif", "if", "while", "until", "for", "select", "in", "case", "esac", "function",
  "comment", "!", "$(", "`", "<(", ">(",
]);
const WORD_NODE_TYPES = new Set([
  "word", "string", "raw_string", "ansi_c_string", "translated_string", "concatenation", "simple_expansion", "expansion",
  "command_substitution", "process_substitution", "arithmetic_expansion", "number", "$",
  // {1..2} の数列のブレース展開（tree-sitter はこれだけ別の型にする。{a,b} は word の並び）。
  "brace_expression",
]);
const REDIRECT_NODE_TYPES = new Set(["file_redirect", "heredoc_redirect", "herestring_redirect"]);
// 後ろに付いたリダイレクトが、本体全体ではなく最後のコマンドに付く本体。
const DEFERRED_BODY_TYPES = new Set(["list", "pipeline", "negated_command"]);

// 文の並びの一つの文と、その後ろに & があるか。
type SequenceStatement = { readonly node: BashNode; readonly background: boolean };

// 並行して動く範囲を閉じる wait の文。名前が wait でほかの語が無く、後ろに & が無く、その時点で wait という関数が無い（関数なら待たない）。
// wait -n や wait PID は一部の仕事だけを待つので閉じない。
function isWaitingWait(statement: SequenceStatement, state: ShellState): boolean {
  if (statement.background || statement.node.type !== "command" || state.functions.has("wait")) return false;
  const words = childrenOf(statement.node).filter((child) => child.type !== "command_name");
  const name = childrenOf(statement.node).find((child) => child.type === "command_name")?.text;
  return name === "wait" && words.length === 0;
}

// 要素の中のコマンドの節点の数（パイプラインの歩き直しの上限に使う。一回の歩き直しで、ファイルを通した依存は一段進む）。
// ---- 標準出力の候補 ----
// 文の並びや分岐の標準出力は、中の文の出力の候補から作る。分からない出力は、値の分からない一行として扱う
// （続く出力が前の分からない出力の後ろにつながると、続く行のコマンドを読めなくなるので、行を区切る）。
type Output = readonly string[] | undefined;
const UNKNOWN_OUTPUT: readonly string[] = [UNKNOWN + "\n"];

function outputCandidates(output: Output): readonly string[] {
  return output && output.length > 0 ? output : UNKNOWN_OUTPUT;
}

function capOutput(text: string): string {
  return text.length > VALUE_LIMITS.valueLength ? text.slice(0, VALUE_LIMITS.valueLength) + UNKNOWN : text;
}

// 続けて出る出力の連結。候補の組み合わせが上限を超えるときは、一つの文の候補ごとに、ほかの文の最初の候補とつないだものにする。
function concatOutputs(outputs: readonly Output[]): string[] {
  const parts = outputs.map(outputCandidates);
  if (parts.length === 0) return [""];
  const product = parts.reduce((total, candidates) => total * candidates.length, 1);
  if (product <= MAX_STDOUT_CANDIDATES) {
    let result = [""];
    for (const candidates of parts) result = result.flatMap((prefix) => candidates.map((candidate) => capOutput(prefix + candidate)));
    return [...new Set(result)];
  }
  const firsts = parts.map((candidates) => candidates[0]);
  const result = new Set<string>();
  parts.forEach((candidates, position) => {
    for (const candidate of candidates) {
      if (result.size >= MAX_STDOUT_CANDIDATES) return;
      result.add(capOutput(firsts.map((first, index) => index === position ? candidate : first).join("")));
    }
  });
  return [...result];
}

// どれか一つが出る出力（分岐の両側など）。
function unionOutputs(outputs: readonly Output[]): string[] {
  return [...new Set(outputs.flatMap(outputCandidates))].slice(0, MAX_STDOUT_CANDIDATES);
}

// 歩いた節点の数（イベントループへ戻る間隔に使う）。
let walkedNodes = 0;

function nonEmpty(texts: readonly string[]): readonly string[] | undefined {
  return texts.length > 0 ? texts : undefined;
}

function countCommands(nodes: readonly BashNode[]): number {
  let count = 0;
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "command") count += 1;
    for (let index = 0; index < node.childCount; index += 1) {
      const child = node.child(index);
      if (child) stack.push(child);
    }
  }
  return count;
}

// tree-sitter は a > f | b > g | c を、リダイレクト付きの文の本体にパイプラインを入れる形で左へ入れ子にする
// （pipeline(redirected_statement(pipeline(redirected_statement(a), b)), c) のように）。その本体のパイプラインは外側の要素の続き。
function isPipelineChainElement(element: BashNode): boolean {
  if (element.type !== "redirected_statement") return false;
  const body = element.childForFieldName?.("body") ?? childrenOf(element).find((child) => !REDIRECT_NODE_TYPES.has(child.type) && isStatement(child));
  return body?.type === "pipeline";
}

// 入れ子を開いたときの要素の数。
function pipelineChainLength(elements: readonly BashNode[]): number {
  let count = 0;
  for (const element of elements) {
    if (!isPipelineChainElement(element)) { count += 1; continue; }
    const body = element.childForFieldName?.("body") ?? childrenOf(element).find((child) => !REDIRECT_NODE_TYPES.has(child.type) && isStatement(child));
    count += pipelineChainLength(childrenOf(body!).filter(isStatement));
  }
  return count;
}
// ループを状態が変わらなくなるまで歩く周回の上限。超えたら変化した値を不明にしてもう一周歩く。
const MAX_LOOP_PASSES = 8;
// 一つずつ順に歩く for の並びの長さの上限（超えたら、値が変わらなくなるまで歩く方法に戻る）。
const MAX_UNROLLED_ITEMS = 32;
const MAX_STDOUT_CANDIDATES = 256;
// cat の出力として持つ中身の総量。
const MAX_STDOUT_LENGTH = 512 * 1024;

function childrenOf(node: BashNode): BashNode[] {
  const children: BashNode[] = [];
  for (let index = 0; index < node.childCount; index += 1) {
    const child = node.child(index);
    if (child) children.push(child);
  }
  return children;
}

function isStatement(node: BashNode): boolean {
  return !NON_STATEMENT_TYPES.has(node.type);
}

function isWordNode(node: BashNode): boolean {
  return WORD_NODE_TYPES.has(node.type);
}

// 間に空白のない隣り合う節点を、一つの語にまとめる。
function groupWords(nodes: readonly BashNode[]): BashNode[][] {
  const words: BashNode[][] = [];
  let previousEnd = -1;
  for (const node of nodes) {
    const last = words[words.length - 1];
    if (last && node.startIndex === previousEnd) last.push(node);
    else words.push([node]);
    previousEnd = node.endIndex;
  }
  return words;
}

// heredoc の本文と、本文を標準入力として読むコマンド（その開始位置）。
function findStatementCommands(statement: BashNode): BashNode[] {
  const found: BashNode[] = [];
  const stack = [statement];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === "command") { found.push(node); continue; }
    // ネストした redirected_statement のコマンドは、別の heredoc が処理する
    if (node.type === "redirected_statement" && node !== statement) continue;
    for (let index = node.childCount - 1; index >= 0; index -= 1) {
      const child = node.child(index);
      if (child) stack.push(child);
    }
  }
  return found;
}

function findBashHeredocs(root: BashNode): BashHeredoc[] {
  const heredocs: BashHeredoc[] = [];
  const stack = [root];
  const statementCommands = new Map<number, BashNode[]>();
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === "heredoc_redirect") {
      const statement = node.parent;
      if (statement?.type === "redirected_statement") {
        // 同一 statement のコマンド探索は heredoc ごとに繰り返さない
        let commands = statementCommands.get(statement.startIndex);
        if (!commands) {
          commands = findStatementCommands(statement);
          statementCommands.set(statement.startIndex, commands);
        }
        // 本文を消費するコマンドは、構文上この heredoc に最も近いコマンド。
        // 通常は直前（A && B <<'PY' は B、python <<'PY' | cat は python）だが、
        // リダイレクト前置形（<<'PY' python）では直後になる。
        let ownerStart = -1;
        let bestEnd = -1;
        let bestStart = -1;
        for (const command of commands) {
          if (command.endIndex <= node.startIndex && command.endIndex > bestEnd) {
            bestEnd = command.endIndex;
            ownerStart = command.startIndex;
          }
          if (command.startIndex >= node.endIndex && (bestStart < 0 || command.startIndex < bestStart)) {
            bestStart = command.startIndex;
          }
        }
        if (ownerStart < 0) ownerStart = bestStart;
        let quoted = false;
        let tabStrip = false;
        let startText: string | undefined;
        let endText: string | undefined;
        let descriptor: string | undefined;
        for (let index = 0; index < node.childCount; index += 1) {
          const child = node.child(index);
          if (child?.type === "file_descriptor") descriptor = child.text;
          if (child?.type === "heredoc_start") {
            quoted = child.text.startsWith("'") || child.text.startsWith('"') || child.text.startsWith("\\");
            startText = child.text;
          } else if (child?.type === "heredoc_end") {
            endText = child.text;
          } else if (child?.text === "<<-") {
            tabStrip = true;
          }
        }
        // 本文は、この heredoc_redirect の text のうち、開始の区切りがある行の次の行から終わりの区切りの直前まで。
        // パイプライン等で開始行に後続トークン（| cat 等）が続いても、改行位置から切り出す。
        // ノード位置（startIndex / endIndex）は、型定義ではバイト位置とされているが、文字列を解析させると UTF-16 の位置を返すため、
        // 位置で元の文字列を切り出さない（単位を取り違えると、非 ASCII 文字の後ろの本文がずれて検査を逃す）。
        // heredoc_body の text は本文の先頭の字下げを含まないため使わない。
        const text = node.text;
        const startAt = startText === undefined ? -1 : text.indexOf(startText);
        const lineBreak = startAt < 0 || startText === undefined ? -1 : text.indexOf("\n", startAt + startText.length);
        const bodyEnd = endText !== undefined && text.endsWith(endText) ? text.length - endText.length : -1;
        if (ownerStart >= 0 && lineBreak >= 0 && bodyEnd > lineBreak) {
          let body = text.slice(lineBreak + 1, bodyEnd).replace(/^\r/, "");
          if (tabStrip) body = body.split("\n").map((line) => line.replace(/^\t+/, "")).join("\n");
          if (body.trim()) heredocs.push({ body, quoted, ownerStart, descriptor, position: node.startIndex });
        }
      }
    }
    for (let index = node.childCount - 1; index >= 0; index -= 1) {
      const child = node.child(index);
      if (child) stack.push(child);
    }
  }
  return heredocs;
}

function isInputRedirect(node: BashNode): boolean {
  const operator = redirectOperator(node.text);
  return operator === "<" || operator === "<>";
}

function destinationOf(node: BashNode): BashNode | undefined {
  const destination = node.childForFieldName?.("destination");
  if (destination) return destination;
  return childrenOf(node).find(isWordNode);
}

function markUnknown(state: ShellState, names: readonly string[]): ShellState {
  let next = state;
  for (const name of names) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) next = assign(next, name, [[UNKNOWN]]);
  return next;
}

// ---- 組み込みコマンドの状態の更新 ----

function applySet(state: ShellState, words: readonly string[]): ShellState {
  let glob = state.glob;
  let positional: readonly string[] | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--") { positional = words.slice(index + 1); break; }
    if (word === "-o" || word === "+o") {
      if (words[index + 1] === "noglob") glob = { ...glob, noglob: word === "-o" };
      index += 1;
      continue;
    }
    if (/^[-+][A-Za-z]+$/.test(word)) {
      if (word.includes("f")) glob = { ...glob, noglob: word.startsWith("-") };
      continue;
    }
    positional = words.slice(index);
    break;
  }
  return { ...state, glob, positional: positional === undefined ? state.positional : [positional] };
}

function applyShopt(state: ShellState, words: readonly string[]): ShellState {
  const enable = words.includes("-s") ? true : words.includes("-u") ? false : undefined;
  if (enable === undefined) return state;
  let glob = state.glob;
  let localvarInherit = state.localvarInherit;
  for (const word of words) {
    if (word === "dotglob" || word === "nullglob" || word === "globstar" || word === "nocaseglob") glob = { ...glob, [word]: enable };
    if (word === "localvar_inherit") localvarInherit = enable;
  }
  return { ...state, glob, localvarInherit };
}

// read / mapfile / readarray / getopts / let が値を入れる変数（実行するまで値は分からない）。
function assignedNames(command: string, words: readonly string[]): string[] {
  if (command === "let") return words.map((word) => /^[A-Za-z_][A-Za-z0-9_]*/.exec(word)?.[0] ?? "").filter(Boolean);
  if (command === "getopts") return [words[1] ?? "", "OPTARG", "OPTIND"];
  const valueOptions = command === "read" ? new Set(["-d", "-i", "-n", "-N", "-p", "-t", "-u"]) : new Set(["-d", "-n", "-O", "-s", "-u", "-C", "-c"]);
  const names: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "-a" && command === "read") { names.push(words[index + 1] ?? ""); index += 1; continue; }
    if (valueOptions.has(word)) { index += 1; continue; }
    if (word.startsWith("-")) continue;
    names.push(word);
  }
  if (names.length === 0) names.push(command === "read" ? "REPLY" : "MAPFILE");
  return command === "read" ? names : [names[names.length - 1]];
}

function decodeEscape(text: string, index: number): { text: string; end: number; stop?: boolean } {
  const next = text[index + 1];
  const simple: Record<string, string> = { n: "\n", t: "\t", "\\": "\\", a: "\x07", b: "\b", e: "\x1b", f: "\f", r: "\r", v: "\v", '"': '"', "'": "'" };
  if (next === undefined) return { text: "\\", end: index };
  if (simple[next] !== undefined) return { text: simple[next], end: index + 1 };
  if (next === "c") return { text: "", end: index + 1, stop: true };
  if (next === "0" || /[1-7]/.test(next)) {
    const octal = /^0?[0-7]{0,3}/.exec(text.slice(index + 1))?.[0] ?? "";
    return { text: String.fromCharCode(parseInt(octal || "0", 8)), end: index + octal.length };
  }
  if (next === "x") {
    const hex = /^[0-9a-fA-F]{1,2}/.exec(text.slice(index + 2))?.[0];
    if (hex) return { text: String.fromCharCode(parseInt(hex, 16)), end: index + 1 + hex.length };
  }
  return { text: "\\" + next, end: index + 1 };
}

// echo -e と printf %b のエスケープ。\c があれば、そこで出力全体が終わる（stop）。
function decodeEchoEscapes(text: string): { text: string; stop: boolean } {
  let result = "";
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "\\") { result += text[index]; continue; }
    const decoded = decodeEscape(text, index);
    result += decoded.text;
    index = decoded.end;
    if (decoded.stop) return { text: result, stop: true };
  }
  return { text: result, stop: false };
}

// printf %q の引用（bash と同じく、特別な文字の前に \ を置く。空なら ''）。制御文字や ASCII の外の文字は、bash が $'...' にするので値の分からないもの。
function shellQuote(text: string): string {
  if (text === "") return "''";
  if (containsUnknown(text) || /[^\x20-\x7e]/.test(text)) return UNKNOWN;
  return text.replace(/[^A-Za-z0-9_\/.,:=+@%^-]/g, "\\$&");
}

// printf の出力の長さの上限。超えたら、そこまでの出力に値の分からない部分を続ける（途中までの出力を全体として扱わない）。
const MAX_PRINTF_OUTPUT = 1024 * 1024;

// printf の書式（%s %b %c %d %i %q %% とエスケープ）。ほかの指定があれば undefined。
// bash と同じく、引数が残っている間は書式を繰り返す（引数を一つも使わない書式は一回だけ）。
function formatPrintf(format: string, args: readonly string[]): string | undefined {
  let output = "";
  let argIndex = 0;
  for (;;) {
    if (output.length > MAX_PRINTF_OUTPUT) return output.slice(0, MAX_PRINTF_OUTPUT) + UNKNOWN;
    let consumed = false;
    for (let index = 0; index < format.length; index += 1) {
      const char = format[index];
      if (char === "\\") {
        const decoded = decodeEscape(format, index);
        output += decoded.text;
        index = decoded.end;
        if (decoded.stop) return output;
        continue;
      }
      if (char !== "%") { output += char; continue; }
      const directive = format[index + 1];
      index += 1;
      if (directive === "%") { output += "%"; continue; }
      if (directive === "s" || directive === "b" || directive === "c" || directive === "d" || directive === "i" || directive === "q") {
        const numeric = directive === "d" || directive === "i";
        const arg = argIndex < args.length ? args[argIndex] : numeric ? "0" : "";
        if (argIndex < args.length) consumed = true;
        argIndex += 1;
        if (numeric) {
          // %d / %i は整数として読む（0x は 16 進、0 で始まれば 8 進、'c は文字の番号）。読めなければ値の分からないもの。
          if (containsUnknown(arg)) { output += UNKNOWN; continue; }
          const quoted = /^['"](.)/u.exec(arg);
          const number = parseArithmeticInteger(arg);
          if (quoted) output += String(quoted[1].codePointAt(0));
          else if (number !== undefined) output += String(number);
          else output += UNKNOWN;
          continue;
        }
        if (directive === "b") {
          const decoded = decodeEchoEscapes(arg);
          output += decoded.text;
          if (decoded.stop) return output;
          continue;
        }
        output += directive === "q" ? shellQuote(arg) : directive === "c" ? arg.slice(0, 1) : arg;
        continue;
      }
      return undefined;
    }
    if (!consumed || argIndex >= args.length) break;
  }
  return output;
}

function printfTarget(words: readonly string[]): { name: string; format: string; args: readonly string[] } | undefined {
  if (words[0] !== "-v" || words.length < 3) return undefined;
  return { name: words[1], format: words[2], args: words.slice(3) };
}

function trapText(words: readonly string[]): string | undefined {
  if (words.length < 2 || words[0].startsWith("-")) return undefined;
  return words[0];
}

// echo / printf / cat / tee の標準出力。ほかのコマンドは分からない（undefined）。
function commandStdout(parts: CommandParts, stdin: Stdin, ctx: InspectContext, cwd: string): readonly string[] | undefined {
  const base = commandBasename(parts.name);
  const words = parts.argsWithExpansions ?? parts.args;
  if (base === "echo") {
    let index = 0;
    let newline = true;
    let escapes = false;
    while (index < words.length && /^-[neE]+$/.test(words[index])) {
      if (words[index].includes("n")) newline = false;
      if (words[index].includes("e")) escapes = true;
      if (words[index].includes("E")) escapes = false;
      index += 1;
    }
    const text = words.slice(index).join(" ");
    if (!escapes) return [text + (newline ? "\n" : "")];
    const decoded = decodeEchoEscapes(text);
    return [decoded.text + (newline && !decoded.stop ? "\n" : "")];
  }
  if (base === "printf") {
    if (words[0] === "-v") return [""];
    const start = words[0] === "--" ? 1 : 0;
    if (words.length <= start) return undefined;
    const output = formatPrintf(words[start], words.slice(start + 1));
    return output === undefined ? undefined : [output];
  }
  if (base === "cat") {
    if (words.some((word) => word.startsWith("-") && word !== "-")) return undefined;
    if (words.length === 0) return stdin;
    let outputs: string[] = [""];
    for (const word of words) {
      let texts: readonly string[] | undefined;
      if (word === "-") texts = stdin;
      else if (!isStaticPathValue(word) || ctx.remote) texts = undefined;
      else {
        const contents = ctx.vfs.read(resolveShellPath(word, cwd));
        texts = contents.texts.length > 0 ? contents.texts : contents.unknown ? undefined : [];
      }
      if (texts === undefined) return undefined;
      outputs = combine(outputs, texts.length > 0 ? texts : [""], (left, right) => left + right).slice(0, MAX_STDOUT_CANDIDATES);
      if (outputs.some((output) => output.length > MAX_STDOUT_LENGTH)) return undefined;
    }
    return outputs;
  }
  if (base === "tee") return stdin;
  return undefined;
}

// 同じ引数の再帰呼び出しでも、変数や作業ディレクトリが変わっていれば計算は同じではないので、展開中の印に状態の指紋を含める。
function stateFingerprint(state: ShellState, vfs: VirtualFs): string {
  return JSON.stringify([
    state.cwd, state.glob, state.positional, state.arg0, state.directoryStack, state.localvarInherit,
    [...state.functions], [...state.vars].map(([name, binding]) => [name, binding.candidates, binding.exported]), vfs.version,
  ]);
}

// ループの拡大: 二つの状態で候補の違う変数を不明にし、cwd が違えば据え置きにする。
function widenState(previous: ShellState, next: ShellState): ShellState {
  let widened = next;
  for (const [name, binding] of next.vars) {
    const before = previous.vars.get(name) ?? lookup(previous, name);
    if (JSON.stringify(before.candidates) !== JSON.stringify(binding.candidates)) widened = assign(widened, name, [[UNKNOWN]], binding.exported);
  }
  if (previous.cwd.cwds.join("\n") !== next.cwd.cwds.join("\n")) widened = withCwd(widened, { cwds: previous.cwd.cwds, frozen: true });
  return widened;
}

// 引数なしの cd は HOME、cd - は OLDPWD、それ以外は最初のオペランド（-- の後の語は - で始まってもオペランド）。
function cdOperand(words: readonly string[]): { kind: "home" } | { kind: "previous" } | { kind: "path"; value: string } {
  for (let index = 0; index < words.length; index += 1) {
    const value = words[index];
    if (value === "--") return words[index + 1] === undefined ? { kind: "home" } : { kind: "path", value: words[index + 1] };
    if (value === "-") return { kind: "previous" };
    if (!value.startsWith("-")) return { kind: "path", value };
  }
  return { kind: "home" };
}

// PATH の各ディレクトリ。; を含めば ; で区切り、そうでなければ : で区切る（C:/x のようなドライブ文字の : では区切らない）。空の要素は作業ディレクトリ。
function pathDirectories(value: string, cwd: string): string[] {
  const parts = value.includes(";") ? value.split(";") : value.split(":");
  const merged: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (/^[A-Za-z]$/.test(part) && /^[\\/]/.test(parts[index + 1] ?? "")) {
      merged.push(part + ":" + parts[index + 1]);
      index += 1;
    } else merged.push(part);
  }
  return merged.map((part) => part === "" ? cwd : part);
}

// ---- 歩き方 ----

class TreeWalker {
  private readonly visited = new Set<number>();
  private readonly heredocs = new Map<number, BashHeredoc[]>();
  // redirected_statement に付いた < / <> と here-string を、持ち主のコマンドの開始位置ごとに。
  private readonly stdinRedirects = new Map<number, BashNode[]>();
  // リストやパイプラインの後ろに付いた file_redirect（tree-sitter はリスト全体に付けるが、bash では最後のコマンドに付く）を、持ち主のコマンドの開始位置ごとに。
  private readonly deferredRedirects = new Map<number, BashNode[]>();

  constructor(private ctx: InspectContext, private readonly root: BashNode, private readonly initial: ShellState) {
    for (const heredoc of findBashHeredocs(root)) {
      const owned = this.heredocs.get(heredoc.ownerStart) ?? [];
      owned.push(heredoc);
      this.heredocs.set(heredoc.ownerStart, owned);
    }
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if ((node.type === "herestring_redirect" || (node.type === "file_redirect" && isInputRedirect(node))) && node.parent?.type === "redirected_statement") {
        const owner = redirectOwnerStart(node);
        if (owner !== undefined) this.stdinRedirects.set(owner, [...(this.stdinRedirects.get(owner) ?? []), node]);
      }
      for (let index = node.childCount - 1; index >= 0; index -= 1) {
        const child = node.child(index);
        if (child) stack.push(child);
      }
    }
  }

  // 節点の直前にある引用した空白（\ と空白、\ とタブ）。tree-sitter は語の先頭のこれを節点に含めず、捨ててしまう。
  private leadingEscapes(node: BashNode | undefined): string {
    if (!node) return "";
    const before = this.root.text.slice(Math.max(0, node.startIndex - this.root.startIndex - 256), node.startIndex - this.root.startIndex);
    const match = /(?:\\[ \t])+$/.exec(before);
    if (!match) return "";
    // 直前のバックスラッシュが奇数個なら、最初の \ はそれ自体が引用されている。
    const slashes = /\\*$/.exec(before.slice(0, match.index))?.[0].length ?? 0;
    return slashes % 2 === 0 ? match[0] : "";
  }

  private expandContext(state: ShellState, cwd: string): ExpandContext {
    return { state, cwd, readFileSystem: !this.ctx.remote, fileSystem: this.fileSystem };
  }

  // glob が見るファイルシステム（ディスクと、このコマンドの中で作った・消したファイル）。
  private readonly fileSystem = {
    list: (directory: string) => {
      // この検査の中で作ったリンクを通したディレクトリは、リンク先の中を一覧する。
      const target = this.ctx.vfs.linkTargets(directory, false).filter((path) => this.ctx.vfs.linkTargets(path, false).length === 0)[0] ?? directory;
      return this.ctx.vfs.list(target, DISK_FILE_SYSTEM.list(this.ctx.vfs.diskAlias(target) ?? target));
    },
    isDirectory: (path: string, followLinks: boolean) => followLinks ? this.ctx.vfs.isDirectory(path) : DISK_FILE_SYSTEM.isDirectory(path, false) || this.ctx.vfs.isDirectory(path) && !DISK_FILE_SYSTEM.exists(path),
    exists: (path: string) => this.ctx.vfs.exists(path),
  };

  // 実行されたかどうか分からない位置の検査では、入れ子の検査にも conditional を引き継ぐ。
  private ctxFor(flow: WalkFlow): InspectContext {
    return flow.conditional && !this.ctx.conditional ? { ...this.ctx, conditional: true } : this.ctx;
  }

  async walk(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    // 長い検査の間も Pi のほかの処理（タイマーなど）が進むよう、ときどきイベントループへ戻る。
    walkedNodes += 1;
    if (walkedNodes % 512 === 0) await new Promise((resolve) => setImmediate(resolve));
    switch (node.type) {
      case "program":
      case "do_group":
      case "negated_command":
        return this.walkSequence(childrenOf(node), state, flow);
      case "compound_statement":
        if (node.child(0)?.type === "((") return this.walkArithmetic(node, state);
        return this.walkSequence(childrenOf(node), state, flow);
      case "list":
        return this.walkList(node, state, flow);
      case "pipeline":
        return this.walkPipeline(node, state, flow);
      case "subshell": {
        const result = await this.walkSequence(childrenOf(node), state, flow);
        return result.decision ? result : { state, stdout: result.stdout };
      }
      case "redirected_statement":
        return this.walkRedirected(node, state, flow);
      case "if_statement":
        return this.walkIf(node, state, flow);
      case "while_statement":
        return this.walkWhile(node, state, flow);
      case "for_statement":
        return this.walkFor(node, state, flow);
      case "c_style_for_statement":
        return this.walkCStyleFor(node, state, flow);
      case "case_statement":
        return this.walkCase(node, state, flow);
      case "function_definition":
        return this.walkFunction(node, state);
      case "test_command": {
        const decision = await this.walkSubstitutions(node, state);
        return decision ? { decision, state } : { state };
      }
      case "variable_assignment":
        return this.walkAssignment(node, state);
      case "variable_assignments": {
        let current = state;
        for (const child of childrenOf(node)) {
          if (child.type !== "variable_assignment") continue;
          const result = await this.walk(child, current, flow);
          if (result.decision) return result;
          current = result.state;
        }
        return { state: current };
      }
      case "declaration_command":
        return this.walkDeclaration(node, state);
      case "unset_command":
        return this.walkUnset(node, state);
      case "command":
        return this.walkCommand(node, state, flow);
      case "comment":
        return { state };
      default:
        return this.walkSequence(childrenOf(node), state, flow);
    }
  }

  private async walkSequence(nodes: readonly BashNode[], state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const statements: SequenceStatement[] = [];
    for (let index = 0; index < nodes.length; index += 1) {
      if (isStatement(nodes[index])) statements.push({ node: nodes[index], background: nodes[index + 1]?.type === "&" });
    }
    const openJobs = this.ctx.openJobs;
    const countAtStart = openJobs.count;
    let current = state;
    let open = false;
    // 文の並びの標準出力は、それぞれの文の出力をつないだもの（標準出力を使うときだけ作る）。
    const outputs: Output[] = [];
    for (let index = 0; index < statements.length;) {
      let start = index;
      let closable = statements[index].background;
      if (!statements[index].background) {
        const before = openJobs.count;
        const result = await this.walk(statements[index].node, current, flow);
        if (result.decision) return result;
        // 歩いた文の中で、閉じない仕事を始めた（eval・関数・サブシェル・bash -c などの中の cmd &）。その文から、wait で閉じない範囲にする。
        if (openJobs.count === before) {
          current = result.state;
          outputs.push(result.stdout);
          index += 1;
          continue;
        }
        start = index;
        closable = false;
      }
      // cmd & から（または閉じない仕事を始めた文から）、待つ wait の文の手前までは、並行して動く範囲。
      // 範囲の中の書き込みは置き換えでなく追加にし、仮想ファイルが変わらなくなるまで歩き直す（どの順序で読んでも見える中身を含める）。
      const region = statements.slice(start);
      const limit = Math.max(2, countCommands(region.map((statement) => statement.node)) + 1);
      const result = await this.untilFilesSettle(limit, () => this.walkRegion(statements, start, closable, current, flow));
      if (result.decision) return result;
      current = result.state;
      outputs.push(result.stdout);
      index = result.end ?? statements.length;
      open = result.end === undefined;
    }
    // 閉じない範囲が残り、並びの中で外へ伝えていなければ、並びの外へ「閉じない仕事がある」と伝える。
    // ssh のリモートの仕事は、このマシンのファイルを読み書きしないので伝えない。
    if (open && !this.ctx.remote && openJobs.count === countAtStart) openJobs.count += 1;
    if (!flow.captureStdout) return { state: current };
    return { state: current, stdout: outputs.length === 1 ? outputs[0] : concatOutputs(outputs) };
  }

  // 並行して動く範囲を一回歩く。start の文から、待つ wait の文の手前まで（closable のときだけ閉じる）。
  // & の文はサブシェルで動くので状態を持ち帰らず、ほかの文は状態を次の文へ渡す。end は閉じた wait の文の位置（閉じなければ undefined）。
  private async walkRegion(statements: readonly SequenceStatement[], start: number, closable: boolean, state: ShellState, flow: WalkFlow): Promise<WalkResult & { end?: number }> {
    let current = state;
    const outputs: Output[] = [];
    for (let index = start; index < statements.length; index += 1) {
      const statement = statements[index];
      if (closable && index > start && isWaitingWait(statement, current)) {
        return { state: current, stdout: flow.captureStdout ? concatOutputs(outputs) : undefined, end: index };
      }
      const before = this.ctx.openJobs.count;
      const result = await this.walk(statement.node, current, { ...flow, conditional: true });
      if (result.decision) return result;
      if (!statement.background) current = result.state;
      // 範囲の中で外へ出る仕事を始めたら、親の wait が待たないこともあるので、この範囲は閉じない。
      if (this.ctx.openJobs.count !== before) closable = false;
      outputs.push(result.stdout);
    }
    return { state: current, stdout: flow.captureStdout ? concatOutputs(outputs) : undefined };
  }

  // tree-sitter は a && b && c を list(list(a, b), c) と左へ入れ子にする。長い連鎖でスタックを使い切らないよう、反復で歩く。
  private async walkList(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const rights: BashNode[] = [];
    let leftmost = node;
    for (;;) {
      const operands = childrenOf(leftmost).filter(isStatement);
      if (leftmost.type !== "list" || operands.length < 2) break;
      rights.unshift(operands[1]);
      leftmost = operands[0];
    }
    const first = leftmost.type === "list" ? await this.walkSequence(childrenOf(leftmost).filter(isStatement), state, flow) : await this.walk(leftmost, state, flow);
    if (first.decision) return first;
    let current = first.state;
    // 標準出力は、左の出力に、右が動いたときはその出力をつないだもの（右が動かないこともある）。
    let output: Output = first.stdout;
    for (const right of rights) {
      const result = await this.walk(right, current, { ...flow, conditional: true });
      if (result.decision) return result;
      current = joinStates(current, result.state);
      if (flow.captureStdout) output = unionOutputs([concatOutputs([output, result.stdout]), output]);
    }
    return { state: current, stdout: flow.captureStdout ? output : undefined };
  }

  private async walkPipeline(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    return this.walkPipelineElements(childrenOf(node).filter(isStatement), state, flow, flow.stdin);
  }

  // パイプラインの要素は並行して動くので、ファイルへの作用は起きたかもしれないものとして扱う。状態は持ち帰らない。
  private async walkPipelineElements(elements: readonly BashNode[], state: ShellState, flow: WalkFlow, firstStdin: Stdin): Promise<WalkResult> {
    // 外側のパイプラインの一部なら、歩き直しは外側に任せる（入れ子ごとに歩き直すと、要素の数の 3 乗に近い回数になる）。
    if (flow.pipelineChain) return this.walkPipelineOnce(elements, state, flow, firstStdin);
    if (elements.length < 2) return this.walkPipelineOnce(elements, state, flow, firstStdin);
    const limit = Math.max(2, pipelineChainLength(elements), countCommands(elements) + 1);
    return this.untilFilesSettle(limit, () => this.walkPipelineOnce(elements, state, flow, firstStdin));
  }

  // 並行して動く要素は、後ろの要素が書いたファイルを前の要素が読むこともある。書き込みが変わらなくなるまで walkOnce を繰り返す。
  // 一回で依存は一段進むので limit 回まで繰り返し、それでも変わり続けるなら、最後の回に変わったファイルへ分からない中身を足してもう一回歩く。
  private async untilFilesSettle<T extends WalkResult>(limit: number, walkOnce: () => Promise<T>): Promise<T> {
    for (let pass = 0; ; pass += 1) {
      const version = this.ctx.vfs.version;
      const result = await walkOnce();
      if (result.decision || this.ctx.vfs.version === version) return result;
      if (pass + 1 >= limit) {
        for (const path of this.ctx.vfs.touchedSince(version)) this.ctx.vfs.write(path, undefined, true);
        return walkOnce();
      }
    }
  }

  private async walkPipelineOnce(elements: readonly BashNode[], state: ShellState, flow: WalkFlow, firstStdin: Stdin): Promise<WalkResult> {
    let stdin = firstStdin;
    let stdout: readonly string[] | undefined;
    for (const [position, element] of elements.entries()) {
      const captureStdout = position < elements.length - 1 || flow.captureStdout === true;
      const pipelineChain = isPipelineChainElement(element);
      const result = await this.walk(element, state, { conditional: flow.conditional || elements.length > 1, stdin, captureStdout, pipelineChain });
      if (result.decision) return result;
      stdin = result.stdout;
      stdout = result.stdout;
    }
    return { state, stdout };
  }

  private async walkIf(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const children = childrenOf(node);
    const thenIndex = children.findIndex((child) => child.type === "then");
    const clauseIndex = children.findIndex((child) => child.type === "elif_clause" || child.type === "else_clause" || child.type === "fi");
    const condition = await this.walkSequence(children.slice(1, thenIndex < 0 ? 1 : thenIndex), state, flow);
    if (condition.decision) return condition;
    const branchFlow = { ...flow, conditional: true };
    const thenResult = await this.walkSequence(children.slice(thenIndex + 1, clauseIndex < 0 ? children.length : clauseIndex), condition.state, branchFlow);
    if (thenResult.decision) return thenResult;
    const branches = [thenResult.state];
    // 標準出力は、通った分岐までの条件の出力と、その分岐の出力をつないだもの。
    const outputs: string[][] = [concatOutputs([condition.stdout, thenResult.stdout])];
    const conditionOutputs: Output[] = [condition.stdout];
    let current = condition.state;
    let hasElse = false;
    for (const clause of children.filter((child) => child.type === "elif_clause" || child.type === "else_clause")) {
      const parts = childrenOf(clause);
      if (clause.type === "elif_clause") {
        const clauseThen = parts.findIndex((child) => child.type === "then");
        const elifCondition = await this.walkSequence(parts.slice(1, clauseThen < 0 ? 1 : clauseThen), current, branchFlow);
        if (elifCondition.decision) return elifCondition;
        const body = await this.walkSequence(parts.slice(clauseThen + 1), elifCondition.state, branchFlow);
        if (body.decision) return body;
        branches.push(body.state);
        outputs.push(concatOutputs([...conditionOutputs, elifCondition.stdout, body.stdout]));
        conditionOutputs.push(elifCondition.stdout);
        current = elifCondition.state;
      } else {
        hasElse = true;
        const body = await this.walkSequence(parts.slice(1), current, branchFlow);
        if (body.decision) return body;
        branches.push(body.state);
        outputs.push(concatOutputs([...conditionOutputs, body.stdout]));
      }
    }
    if (!hasElse) {
      branches.push(current);
      outputs.push(concatOutputs(conditionOutputs));
    }
    return { state: branches.reduce(joinStates), stdout: flow.captureStdout ? unionOutputs(outputs) : undefined };
  }

  // ループは、状態と仮想ファイルが変わらなくなるまで本体を歩く（前の周回で入った値を次の周回で見るため）。
  // 上限の周回を超えたら、変化した変数を不明、cwd を据え置き、その周回で触ったファイルの中身を不明にして、もう一周だけ歩く。
  private async walkLoop(prepare: (state: ShellState) => ShellState, condition: readonly BashNode[], body: BashNode | undefined, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const loopFlow = { ...flow, conditional: true };
    // 標準出力は、一周の出力（条件と本体）の候補と、一度も回らないときの空（周回の繰り返しの連結は省く）。
    const outputs: Output[] = [[""]];
    const pass = async (current: ShellState): Promise<WalkResult> => {
      const conditionResult = await this.walkSequence(condition, prepare(current), loopFlow);
      if (conditionResult.decision) return conditionResult;
      const bodyResult = body ? await this.walk(body, conditionResult.state, loopFlow) : conditionResult;
      if (bodyResult.decision) return bodyResult;
      if (flow.captureStdout) outputs.push(body ? concatOutputs([conditionResult.stdout, bodyResult.stdout]) : conditionResult.stdout);
      return { state: joinStates(conditionResult.state, bodyResult.state) };
    };
    let joined = state;
    for (let count = 0; ; count += 1) {
      const version = this.ctx.vfs.version;
      const result = await pass(joined);
      if (result.decision) return result;
      const next = joinStates(joined, result.state);
      const filesChanged = this.ctx.vfs.version !== version;
      if (sameState(next, joined) && !filesChanged) break;
      if (count + 1 >= MAX_LOOP_PASSES) {
        const widened = widenState(joined, next);
        for (const path of this.ctx.vfs.touchedSince(version)) this.ctx.vfs.write(path, undefined, true);
        const last = await pass(widened);
        if (last.decision) return last;
        joined = joinStates(widened, last.state);
        break;
      }
      joined = next;
    }
    return { state: joined, stdout: flow.captureStdout ? unionOutputs(outputs) : undefined };
  }

  private async walkWhile(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const children = childrenOf(node);
    const body = children.find((child) => child.type === "do_group");
    return this.walkLoop((current) => current, children.slice(1).filter((child) => child !== body && child.type !== "do_group"), body, state, flow);
  }

  private async walkFor(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const children = childrenOf(node);
    const nameNode = children.find((child) => child.type === "variable_name");
    const body = children.find((child) => child.type === "do_group" || child.type === "compound_statement");
    const inIndex = children.findIndex((child) => child.type === "in");
    const wordNodes = inIndex < 0 ? [] : children.slice(inIndex + 1).filter((child) => child !== body && isWordNode(child));
    for (const word of wordNodes) {
      const decision = await this.walkSubstitutions(word, state);
      if (decision) return { decision, state };
    }
    const values: VarCandidate[] = [];
    const defaults = applyAssignDefaults(wordNodes, this.expandContext(state, state.cwd.cwds[0]));
    const evaluation = defaults.evaluation;
    state = defaults.after;
    const name = nameNode?.text;
    // 並びが一通りに決まっていて短ければ、要素ごとに順に本体を歩く（前の周の作用と出力を、次の周が見る）。
    const items = this.forItems(wordNodes, inIndex < 0, evaluation, state);
    if (items) return this.walkUnrolledFor(items, name, body, state, flow);
    if (inIndex < 0) {
      for (const list of state.positional) for (const item of list) values.push([item]);
    } else {
      for (const cwd of state.cwd.cwds) {
        const context = this.expandContext(evaluation, cwd);
        for (const word of groupWords(wordNodes)) {
          for (const fields of expandWordNodes(word, context, "argument").alternatives) for (const field of fields) values.push([field]);
        }
      }
    }
    const candidates = uniqueCandidates(values.length > 0 ? values : [[""]]);
    return this.walkLoop((current) => name ? assign(current, name, candidates) : current, [], body, state, flow);
  }

  // for の並びが一通りに決まるとき、その要素（MAX_UNROLLED_ITEMS 個まで）。決まらなければ undefined。
  private forItems(wordNodes: readonly BashNode[], positional: boolean, evaluation: ShellState, state: ShellState): string[] | undefined {
    if (state.cwd.cwds.length !== 1) return undefined;
    let items: string[];
    if (positional) {
      if (state.positional.length !== 1) return undefined;
      items = [...state.positional[0]];
    } else {
      items = [];
      const context = this.expandContext(evaluation, state.cwd.cwds[0]);
      for (const word of groupWords(wordNodes)) {
        const expanded = expandWordNodes(word, context, "argument");
        if (expanded.alternatives.length !== 1 || expanded.overflow) return undefined;
        items.push(...expanded.alternatives[0]);
      }
    }
    return items.length <= MAX_UNROLLED_ITEMS && !items.some(containsUnknown) ? items : undefined;
  }

  // 決まった並びの for を、要素ごとに順に歩く。break で途中で終わることもあるので、状態と出力は 0 周から全周までのどこで終わったものも含める。
  private async walkUnrolledFor(items: readonly string[], name: string | undefined, body: BashNode | undefined, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const loopFlow = { ...flow, conditional: true };
    let current = state;
    const states = [state];
    let output: Output = [""];
    const outputs: Output[] = [output];
    for (const item of items) {
      const entry = name ? assign(current, name, [[item]]) : current;
      const result = body ? await this.walk(body, entry, loopFlow) : { state: entry };
      if (result.decision) return result;
      current = result.state;
      states.push(current);
      if (flow.captureStdout) {
        output = concatOutputs([output, result.stdout]);
        outputs.push(output);
      }
    }
    return { state: states.reduce(joinStates), stdout: flow.captureStdout ? unionOutputs(outputs) : undefined };
  }

  private async walkCStyleFor(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const children = childrenOf(node);
    const body = children[children.length - 1];
    const decision = await this.walkSubstitutions(node, state);
    if (decision) return { decision, state };
    const names = new Set<string>();
    const stack = children.filter((child) => child !== body);
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current.type === "variable_name" || (current.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(current.text))) names.add(current.text);
      stack.push(...childrenOf(current));
    }
    return this.walkLoop((current) => markUnknown(current, [...names]), [], body, state, flow);
  }

  private async walkCase(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const children = childrenOf(node);
    const branchFlow = { ...flow, conditional: true };
    const states = [state];
    // 標準出力は、どれか一つの節の出力（;& と ;;& で続いた節は、前の節の出力につなぐ）か、どの節も通らなければ空。
    const outputs: Output[] = [[""]];
    let carriedOutput: Output | null = null;
    // ;& と ;;& で次の節へ続くときは、前の節の後の状態で次の節を歩く。続いた状態は、一致しない節を飛ばした先にも届きうるので持ち越す。
    let carried: ShellState | undefined;
    for (const child of children) {
      if (child.type !== "case_item") {
        if (isWordNode(child)) {
          const decision = await this.walkSubstitutions(child, state);
          if (decision) return { decision, state };
        }
        continue;
      }
      const entry = carried ? joinStates(state, carried) : state;
      const parts = childrenOf(child);
      const close = parts.findIndex((part) => part.type === ")");
      for (const pattern of parts.slice(0, Math.max(close, 0))) {
        const decision = await this.walkSubstitutions(pattern, entry);
        if (decision) return { decision, state };
      }
      const terminator = parts.find((part) => part.type === ";;" || part.type === ";&" || part.type === ";;&")?.type;
      const body = parts.slice(close + 1).filter((part) => part.type !== ";;" && part.type !== ";&" && part.type !== ";;&");
      const result = await this.walkSequence(body, entry, branchFlow);
      if (result.decision) return result;
      states.push(result.state);
      const itemOutput: Output = flow.captureStdout && carriedOutput !== null ? unionOutputs([result.stdout, concatOutputs([carriedOutput, result.stdout])]) : result.stdout;
      outputs.push(itemOutput);
      if (terminator === ";&" || terminator === ";;&") {
        carried = carried ? joinStates(carried, result.state) : result.state;
        carriedOutput = carriedOutput === null ? itemOutput : unionOutputs([carriedOutput, itemOutput]);
      }
    }
    return { state: states.reduce(joinStates), stdout: flow.captureStdout ? unionOutputs(outputs) : undefined };
  }

  private async walkFunction(node: BashNode, state: ShellState): Promise<WalkResult> {
    const children = childrenOf(node);
    const name = children.find((child) => child.type === "word")?.text;
    const body = children[children.length - 1];
    if (!name || !body) return { state };
    // 本体は呼ばれたときに歩く。呼ばれない本体のコマンドは、検査の最後に sweep が歩く。
    const functions = new Map(state.functions);
    functions.set(name, [body.text]);
    return { state: { ...state, functions } };
  }

  private async walkArithmetic(node: BashNode, state: ShellState): Promise<WalkResult> {
    const decision = await this.walkSubstitutions(node, state);
    if (decision) return { decision, state };
    const names: string[] = [];
    const stack = childrenOf(node);
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current.type === "variable_name") names.push(current.text);
      stack.push(...childrenOf(current));
    }
    return { state: markUnknown(state, names) };
  }

  // 代入の値。配列（a=(...)）、追記（+=）、要素（a[0]=...）を扱う。
  private assignmentValue(node: BashNode, state: ShellState): { name: string; candidates: readonly VarCandidate[] } | undefined {
    const children = childrenOf(node);
    const nameNode = children[0];
    if (!nameNode) return undefined;
    const operatorIndex = children.findIndex((child) => child.type === "=" || child.type === "+=");
    const append = children[operatorIndex]?.type === "+=";
    const valueNodes = operatorIndex < 0 ? [] : children.slice(operatorIndex + 1);
    const context = this.expandContext(state, state.cwd.cwds[0]);
    const isArray = valueNodes.length === 1 && valueNodes[0].type === "array";
    let candidates: VarCandidate[];
    if (isArray) {
      const words = groupWords(childrenOf(valueNodes[0]).filter(isWordNode));
      let lists: (readonly string[])[] = [[]];
      for (const word of words) lists = combine(lists, expandWordNodes(word, context, "argument").alternatives, (list, fields) => [...list, ...fields]);
      candidates = lists.map((list) => [...list]);
    } else if (valueNodes.length === 0) {
      candidates = [[""]];
    } else {
      candidates = expandToStrings(valueNodes, context, "assignment", this.leadingEscapes(valueNodes[0])).map((text) => [text]);
    }
    let name = nameNode.text;
    // 要素の代入と追記の元の値。代入も環境の値も無い名前は未設定なので、空から始める（lookup は値の分からないものを返す）。
    const previousCandidates = (variable: string): VarCandidate[] => state.vars.has(variable) ? [...lookup(state, variable).candidates] : [[]];
    if (nameNode.type === "subscript") {
      const parts = childrenOf(nameNode);
      name = parts[0]?.text ?? "";
      const indexText = parts.find((part, position) => position > 0 && part.type !== "[" && part.type !== "]")?.text ?? "";
      // 添字は算術式。整数と、整数の値を持つ変数を解決する。負の添字は後ろから数える。
      const indexes = integerCandidates(indexText, context);
      if (!indexes || isArray || indexes.some((index) => index > VALUE_LIMITS.arrayIndex)) return { name, candidates: [[UNKNOWN]] };
      const updated: VarCandidate[] = [];
      for (const index of indexes) {
        updated.push(...combine(previousCandidates(name), candidates, (previous, value): VarCandidate => {
          const elements = previous === null ? [] : [...previous];
          const position = index < 0 ? elements.length + index : index;
          if (position < 0) return [UNKNOWN];
          while (elements.length < position) elements.push("");
          elements[position] = append ? (elements[position] ?? "") + (value?.[0] ?? "") : value?.[0] ?? "";
          return elements;
        }));
      }
      return { name, candidates: updated };
    }
    if (append) {
      candidates = combine(previousCandidates(name), candidates, (previous, value) => {
        const elements = previous === null ? [] : [...previous];
        if (isArray) return [...elements, ...(value ?? [])];
        return [(elements[0] ?? "") + (value?.[0] ?? ""), ...elements.slice(1)];
      });
    }
    return { name, candidates };
  }

  private async walkAssignment(node: BashNode, state: ShellState): Promise<WalkResult> {
    const decision = await this.walkSubstitutions(node, state);
    if (decision) return { decision, state };
    const defaults = applyAssignDefaults(childrenOf(node).slice(1), this.expandContext(state, state.cwd.cwds[0]));
    const value = this.assignmentValue(node, defaults.evaluation);
    return { state: value ? assign(defaults.after, value.name, value.candidates) : defaults.after };
  }

  private async walkDeclaration(node: BashNode, state: ShellState): Promise<WalkResult> {
    const decision = await this.walkSubstitutions(node, state);
    if (decision) return { decision, state };
    const children = childrenOf(node);
    const keyword = children[0]?.type;
    let flags = "";
    let removeExport = false;
    for (const child of children.slice(1)) {
      if (child.type !== "word" || !/^[-+]/.test(child.text)) continue;
      if (child.text.startsWith("+")) removeExport ||= child.text.includes("x");
      else flags += child.text.slice(1);
    }
    if (/[fF]/.test(flags)) return { state };
    const exported = keyword === "export" ? !flags.includes("n") : flags.includes("x") ? true : removeExport ? false : undefined;
    const unknownValues = keyword !== "export" && /[nAi]/.test(flags);
    let next = state;
    for (const child of children.slice(1)) {
      if (child.type === "variable_assignment") {
        const value = this.assignmentValue(child, next);
        if (!value) continue;
        let candidates = unknownValues ? [[UNKNOWN]] as VarCandidate[] : value.candidates;
        if (flags.includes("l") || flags.includes("u")) {
          candidates = candidates.map((candidate) => candidate && candidate.map((text) => containsUnknown(text) ? text : flags.includes("u") ? text.toUpperCase() : text.toLowerCase()));
        }
        next = assign(next, value.name, candidates, exported);
      } else if (child.type === "variable_name" || (child.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(child.text))) {
        // 値を書かない local は未設定になる（shopt -s localvar_inherit なら外側の値を引き継ぐ）。
        if (keyword === "local") next = next.localvarInherit ? next : assign(next, child.text, [null], exported);
        else if (exported !== undefined) next = setExported(next, child.text, exported);
      }
    }
    if (keyword === "local") {
      const names = children.slice(1).map((child) => child.type === "variable_assignment" ? child.child(0)?.text : child.type === "variable_name" || child.type === "word" ? child.text : undefined);
      const localNames = new Set(next.localNames);
      for (const name of names) if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) localNames.add(name);
      next = { ...next, localNames };
    }
    return { state: next };
  }

  private async walkUnset(node: BashNode, state: ShellState): Promise<WalkResult> {
    const words = childrenOf(node).slice(1).map((child) => child.text);
    const functionsOnly = words.includes("-f");
    let next = state;
    for (const word of words) {
      if (word.startsWith("-")) continue;
      if (functionsOnly) {
        const functions = new Map(next.functions);
        functions.delete(word);
        next = { ...next, functions };
      } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
        // 未設定にする。子のシェルにも渡らないよう export の印を付けたまま未設定を記録する。
        next = assign(next, word, [null], true);
      }
    }
    return { state: next };
  }

  // 中のコマンド置換・プロセス置換を、状態の写しの上で歩く（置換の値は分からない）。
  private async walkSubstitutions(node: BashNode, state: ShellState): Promise<Decision | undefined> {
    const stack = [node];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current.type === "command_substitution" || current.type === "process_substitution") {
        const result = await this.walkSequence(childrenOf(current), state, { conditional: true });
        if (result.decision) return result.decision;
        continue;
      }
      for (let index = current.childCount - 1; index >= 0; index -= 1) {
        const child = current.child(index);
        if (child) stack.push(child);
      }
    }
    return undefined;
  }

  // file_redirect の読み書き先を判定し、書き込み先（仮想ファイルへ記録するもの）と、
  // tree-sitter がリダイレクトの中に取り込んだ後ろの語（コマンドの引数）を返す。
  private processFileRedirect(node: BashNode, state: ShellState): { decision?: Decision; writes: RedirectWrite[]; extraWords: BashNode[][] } {
    this.visited.add(node.id);
    const operator = redirectOperator(node.text);
    const children = childrenOf(node);
    const descriptor = children.find((child) => child.type === "file_descriptor")?.text;
    const destination = destinationOf(node);
    const writes: RedirectWrite[] = [];
    if (!destination) return { writes, extraWords: [] };
    const destinationPosition = children.findIndex((child) => child.id === destination.id);
    const extraWords = groupWords(children.slice(destinationPosition + 1).filter(isWordNode));
    for (const cwd of state.cwd.cwds) {
      for (const value of expandToStrings([destination], this.expandContext(state, cwd), "redirect")) {
        const roles: PathRole[] = operator === ">&" ? (duplicationWritesFile(descriptor !== undefined, value) ? ["write"] : []) : redirectRoles(operator);
        const decision = checkPaths(gitBashTmpPathRoles(roles.map((role) => [value, role] as const)), cwd, this.ctx);
        if (decision) return { decision, writes, extraWords };
        if (roles.includes("write") && isStaticPathValue(value)) {
          writes.push({ path: resolveShellPath(value, cwd), append: operator === ">>" || operator === "&>>", fromStdout: descriptor === undefined || descriptor === "1" });
        }
      }
    }
    return { writes, extraWords };
  }

  // bash はコマンドを動かす前に > の書き込み先を開いて空にする（コマンドが読む同じファイルは空になっている）。
  private truncateTargets(writes: readonly RedirectWrite[], conditional: boolean): void {
    if (this.ctx.remote) return;
    for (const write of writes) if (!write.append) this.ctx.vfs.write(write.path, [""], conditional);
  }

  private recordWrites(writes: readonly RedirectWrite[], stdout: readonly string[] | undefined, conditional: boolean): void {
    if (this.ctx.remote) return;
    for (const write of writes) this.ctx.vfs.write(write.path, write.fromStdout ? stdout : undefined, conditional, write.append);
  }

  private async walkRedirected(node: BashNode, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
    const children = childrenOf(node);
    // tree-sitter は cmd <<EOF > f、cmd <<EOF | next、cmd <<EOF && next の後ろの部分を heredoc_redirect の中に入れる。
    // リダイレクトは文のリダイレクト、パイプラインは本体の後ろに続くパイプライン、&& / || の後の文はリストの続きとして歩く。
    const continuationPipelines: BashNode[] = [];
    const continuationLists: BashNode[] = [];
    const heredocRedirects: BashNode[] = [];
    for (const heredoc of children.filter((child) => child.type === "heredoc_redirect")) {
      const parts = childrenOf(heredoc);
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        if (part.type === "file_redirect") heredocRedirects.push(part);
        else if (part.type === "pipeline") continuationPipelines.push(part);
        else if ((part.type === "&&" || part.type === "||") && parts[index + 1] && isStatement(parts[index + 1])) {
          continuationLists.push(parts[index + 1]);
          index += 1;
        }
      }
    }
    const redirects = [...children.filter((child) => REDIRECT_NODE_TYPES.has(child.type)), ...heredocRedirects];
    for (const redirect of redirects) this.visited.add(redirect.id);
    const body = node.childForFieldName?.("body") ?? children.find((child) => !REDIRECT_NODE_TYPES.has(child.type) && isStatement(child));
    for (const redirect of redirects) {
      const decision = await this.walkSubstitutions(redirect, state);
      if (decision) return { decision, state };
    }
    // bash は本体を実行する前にリダイレクト先を開く。
    const writes: RedirectWrite[] = [];
    const extraWords: BashNode[][] = [];
    for (const redirect of redirects) {
      if (redirect.type !== "file_redirect" || (body && DEFERRED_BODY_TYPES.has(body.type))) continue;
      const result = this.processFileRedirect(redirect, state);
      if (result.decision) return { decision: result.decision, state };
      writes.push(...result.writes);
      extraWords.push(...result.extraWords);
    }
    if (!body) return { state };
    if (DEFERRED_BODY_TYPES.has(body.type)) {
      // a && b > f の > f は b に付く。b を歩くときに、そのときの状態で判定する。
      for (const redirect of redirects) {
        if (redirect.type !== "file_redirect") continue;
        const owner = redirectOwnerStart(redirect);
        if (owner !== undefined) this.deferredRedirects.set(owner, [...(this.deferredRedirects.get(owner) ?? []), redirect]);
      }
      return this.walk(body, state, flow);
    }
    const captureStdout = flow.captureStdout === true || continuationPipelines.length > 0 || writes.some((write) => write.fromStdout);
    const bodyFlow = { ...flow, conditional: flow.conditional || continuationPipelines.length > 0, captureStdout };
    const piped = continuationPipelines.length > 0;
    // 本体と後ろのパイプラインは一つのパイプラインとして並行して動く（それぞれサブシェルなので、状態は持ち帰らない）。
    const walkBodyAndPipelines = async (): Promise<WalkResult> => {
      this.truncateTargets(writes, bodyFlow.conditional);
      const result = body.type === "command" ? await this.walkCommand(body, state, bodyFlow, extraWords) : await this.walk(body, state, bodyFlow);
      if (result.decision) return result;
      this.recordWrites(writes, result.stdout, bodyFlow.conditional);
      let walked: WalkResult = { state: piped ? state : result.state, stdout: writes.some((write) => write.fromStdout) ? undefined : result.stdout };
      for (const pipeline of continuationPipelines) {
        // 歩き直しは下の untilFilesSettle がまとめて行う。
        const next = await this.walkPipelineElements(childrenOf(pipeline).filter(isStatement), state, { ...flow, pipelineChain: true }, walked.stdout);
        if (next.decision) return next;
        walked = { state, stdout: next.stdout };
      }
      return walked;
    };
    let current: WalkResult;
    if (!piped) {
      current = await walkBodyAndPipelines();
    } else {
      const elements = 1 + continuationPipelines.reduce((sum, pipeline) => sum + pipelineChainLength(childrenOf(pipeline).filter(isStatement)), 0);
      current = await this.untilFilesSettle(Math.max(2, elements, countCommands([body, ...continuationPipelines]) + 1), walkBodyAndPipelines);
    }
    if (current.decision) return current;
    for (const continuation of continuationLists) {
      const next = await this.walk(continuation, current.state, { ...flow, conditional: true });
      if (next.decision) return next;
      current = { state: joinStates(current.state, next.state) };
    }
    return current;
  }

  private async expandHeredoc(body: string, state: ShellState, cwd: string): Promise<Stdin> {
    const parser = await getBashParser();
    if (!parser) return undefined;
    let tree: BashTree | null = null;
    try {
      tree = parser.parse(': "' + heredocAsDoubleQuoted(body) + '"');
      if (!tree || treeHasSyntaxError(tree.rootNode)) return undefined;
      const command = findCommandNodes(tree.rootNode)[0];
      const stringNode = command ? childrenOf(command).find((child) => child.type === "string") : undefined;
      if (!stringNode) return undefined;
      return expandToStrings([stringNode], this.expandContext(state, cwd), "string");
    } catch {
      return undefined;
    } finally {
      tree?.delete();
    }
  }

  // コマンドの標準入力。heredoc、here-string、< ファイルがあればそれ、無ければパイプの前段の出力。
  // 標準入力（記述子 0）へ渡すリダイレクトのうち最後のものが、コマンドの標準入力になる。
  private async stdinFor(node: BashNode, state: ShellState, cwd: string, flow: WalkFlow): Promise<Stdin> {
    const sources: Array<{ position: number; texts: Stdin }> = [];
    const context = this.expandContext(state, cwd);
    for (const heredoc of this.heredocs.get(node.startIndex) ?? []) {
      if (heredoc.descriptor !== undefined && heredoc.descriptor !== "0") continue;
      sources.push({ position: heredoc.position, texts: heredoc.quoted ? [heredoc.body] : await this.expandHeredoc(heredoc.body, state, cwd) });
    }
    const redirects = [
      ...childrenOf(node).filter((child) => child.type === "herestring_redirect" || (child.type === "file_redirect" && isInputRedirect(child))),
      ...(this.stdinRedirects.get(node.startIndex) ?? []),
    ].filter((redirect) => {
      const descriptor = childrenOf(redirect).find((child) => child.type === "file_descriptor")?.text;
      return descriptor === undefined || descriptor === "0";
    });
    for (const redirect of redirects) {
      const position = redirect.startIndex;
      if (redirect.type === "herestring_redirect") {
        const words = childrenOf(redirect).filter(isWordNode);
        sources.push({ position, texts: words.length === 0 ? undefined : expandToStrings(words, context, "string").map((text) => text + "\n") });
        continue;
      }
      const destination = destinationOf(redirect);
      if (!destination || this.ctx.remote) { sources.push({ position, texts: undefined }); continue; }
      const texts: string[] = [];
      let unknown = false;
      for (const value of expandToStrings([destination], context, "redirect")) {
        if (!isStaticPathValue(value)) { unknown = true; continue; }
        const contents = this.ctx.vfs.read(resolveShellPath(value, cwd));
        unknown ||= contents.unknown;
        texts.push(...contents.texts);
      }
      // 分からない姿があっても、分かる中身は検査する。
      sources.push({ position, texts: texts.length > 0 ? texts : unknown ? undefined : [""] });
    }
    if (sources.length === 0) return flow.stdin;
    sources.sort((left, right) => left.position - right.position);
    const last = sources[sources.length - 1].texts;
    return last && last.length > 0 ? [...new Set(last)] : undefined;
  }

  async walkCommand(node: BashNode, state: ShellState, flow: WalkFlow, extraWords: readonly BashNode[][] = []): Promise<WalkResult> {
    this.visited.add(node.id);
    const ctx = this.ctxFor(flow);
    // 引用符内の空白はコマンド Glob の区切りとして扱わない（照合値と Glob の両方へ同じ置き換えを適用する）。
    const direct = checkBashValues(maskedCommandValues(node.text), this.ctx.config, true);
    if (direct) return { decision: direct, state };
    const children = childrenOf(node);
    const assignments = children.filter((child) => child.type === "variable_assignment");
    const wordNodes: BashNode[] = [];
    for (const child of children) {
      if (child.type === "command_name") {
        const inner = childrenOf(child);
        wordNodes.push(...(inner.length > 0 ? inner : [child]));
      } else if (isWordNode(child)) {
        wordNodes.push(child);
      }
    }
    const words = [...groupWords(wordNodes), ...extraWords];
    const substitutionDecision = await this.walkSubstitutions(node, state);
    if (substitutionDecision) return { decision: substitutionDecision, state };
    // := と = の展開の代入を、語を評価する前に反映する。evaluation は語の評価に、state は後続へ渡す。
    const defaults = applyAssignDefaults([...assignments, ...words.flat()], this.expandContext(state, state.cwd.cwds[0]));
    const evaluation = defaults.evaluation;
    state = defaults.after;
    // 前置きの代入（X=1 cmd）は、そのコマンドの子プロセスの環境にだけ入る。
    // 左から順に代入するので、後ろの代入の値は前の代入を見る（A=1 B=$A cmd の B は 1）。
    const prefix = new Map<string, Binding>();
    let prefixState = evaluation;
    for (const assignment of assignments) {
      const value = this.assignmentValue(assignment, prefixState);
      if (!value) continue;
      prefix.set(value.name, { candidates: uniqueCandidates(value.candidates), exported: true });
      prefixState = assign(prefixState, value.name, value.candidates, true);
    }
    const writes: RedirectWrite[] = [];
    for (const redirect of [...children, ...(this.deferredRedirects.get(node.startIndex) ?? [])]) {
      if (redirect.type === "herestring_redirect") { this.visited.add(redirect.id); continue; }
      if (redirect.type !== "file_redirect") continue;
      const result = this.processFileRedirect(redirect, state);
      if (result.decision) return { decision: result.decision, state };
      writes.push(...result.writes);
      words.push(...result.extraWords);
    }
    if (writes.some((write) => write.fromStdout)) flow = { ...flow, captureStdout: true };
    this.truncateTargets(writes, flow.conditional);
    const childEnv: ShellEnvironment = childEnvironment(state, prefix);
    const states: ShellState[] = [];
    let stdout: string[] | undefined = [];
    let ran = false;
    for (const cwd of state.cwd.cwds) {
      const context = this.expandContext(evaluation, cwd);
      let argvs: Array<Array<{ text: string; pure: boolean }>> = [[]];
      // ブレース展開の結果が上限を超えた語があれば、上限までの結果と値の分からない欄で判定し、読み書き先を持つコマンドなら上限の理由で拒否する
      // （printf 'a%.0s' {1..20000} のように、ファイルを読み書きしないコマンドの引数なら拒否しない）。
      let overflow = false;
      for (const word of words.map((nodes) => expandWordNodes(nodes, context, "argument", this.leadingEscapes(nodes[0])))) {
        if (word.overflow) overflow = true;
        argvs = combine(argvs, word.alternatives, (argv, fields) => [...argv, ...fields.map((text) => ({ text, pure: word.pureUnknown }))]);
      }
      const stdin = await this.stdinFor(node, state, cwd, flow);
      for (const argv of argvs) {
        if (argv.length === 0) continue;
        ran = true;
        const spent = spendBudget(ctx);
        if (spent) return { decision: spent, state };
        const parts: CommandParts = {
          name: argv[0].text,
          args: argv.slice(1).filter((field) => !field.pure).map((field) => field.text),
          argsWithExpansions: argv.slice(1).map((field) => field.text),
        };
        if (overflow && commandPathRoles(parts, cwd).length > 0) return { decision: block(LIMIT_REASON), state };
        const decision = await inspectCommandParts(parts, ctx, cwd, { stdin, childEnv });
        if (decision) return { decision, state };
        if (stdin) {
          const stdinDecision = await inspectStdinScript(stdin, parts, ctx, cwd, childEnv);
          if (stdinDecision) return { decision: stdinDecision, state };
        }
        const effect = await this.applyEffects(parts, state, cwd, flow, stdin, ctx, prefix);
        if (effect.decision) return { decision: effect.decision, state };
        states.push(effect.state);
        if (stdout) {
          if (effect.stdout) stdout.push(...effect.stdout);
          else stdout = undefined;
        }
      }
    }
    if (!ran) {
      // 語が空に展開された（$EMPTY だけなど）ときは、代入だけが残る。
      let next = state;
      for (const [name, binding] of prefix) next = assign(next, name, binding.candidates);
      states.push(next);
    }
    this.recordWrites(writes, stdout, flow.conditional);
    const output = writes.some((write) => write.fromStdout) || !stdout ? undefined : [...new Set(stdout)].slice(0, MAX_STDOUT_CANDIDATES);
    return { state: states.reduce(joinStates), stdout: output };
  }

  // コマンドの実行による状態の変化（cd、set、source、eval、関数呼び出しなど）と、ファイルへの作用と、標準出力。
  private async applyEffects(parts: CommandParts, state: ShellState, cwd: string, flow: WalkFlow, stdin: Stdin, ctx: InspectContext, prefix: ReadonlyMap<string, Binding> = new Map()): Promise<WalkResult> {
    // シェルの状態を変えるのは、builtin と command の内側だけ（ほかのラッパーの内側は子プロセスで動く）。
    let effective = parts;
    // command と builtin の内側の名前は、シェルの関数を探さない（組み込みか外部のコマンドを動かす）。
    let skipsFunctions = false;
    while ((effective.name === "builtin" || effective.name === "command") && effective.args.length > 0 && !effective.args[0].startsWith("-")) {
      // args と argsWithExpansions は、値の分からない語の有無で位置がずれうるので、内側のコマンド名が一致するときだけ後者を使う。
      effective = nestedCommandParts(effective.args, effective.argsWithExpansions);
      skipsFunctions = true;
    }
    // ファイルへの作用と標準出力は、どのラッパーの内側のコマンドでも同じ。
    let fileParts = parts;
    let fileCwd = cwd;
    for (let hops = 0; hops < 16; hops += 1) {
      const inner = unwrapWrapper(fileParts, fileCwd, new Map());
      if (!inner) break;
      fileParts = inner.parts;
      fileCwd = inner.cwd;
    }
    const words = effective.argsWithExpansions ?? effective.args;
    if (!skipsFunctions && state.functions.has(effective.name)) return this.callFunction(effective, state, flow, ctx, prefix);
    const base = commandBasename(effective.name);
    let next = state;
    // source と eval の本文の標準出力（このコマンドの出力になる）。
    let bodyStdout: Output | null = null;
    switch (base) {
      case "cd":
      case "pushd": {
        const operand = cdOperand(words);
        let withOldPwd = assign(state, "OLDPWD", state.cwd.frozen ? [[UNKNOWN]] : [[cwd]], true);
        // pushd DIR は今のディレクトリを積む。引数なしの pushd（入れ替え）は移動先を追わない。
        if (base === "pushd") {
          if (words.length === 0) { next = withCwd({ ...state, directoryStack: null }, { cwds: [cwd], frozen: true }); break; }
          withOldPwd = { ...withOldPwd, directoryStack: state.directoryStack && [...state.directoryStack, { cwds: [cwd], frozen: state.cwd.frozen }] };
        }
        if (operand.kind === "path") {
          const result = bashWorkingDirectory({ ...effective, name: "cd", argsWithExpansions: ["--", operand.value] }, { cwd, frozen: state.cwd.frozen });
          next = withCwd(withOldPwd, { cwds: [result.cwd], frozen: result.frozen });
        } else {
          // 引数なしは HOME、- は OLDPWD へ移る。値が分からなければ据え置く。
          const targets = lookup(state, operand.kind === "home" ? "HOME" : "OLDPWD").candidates.map((candidate) => candidate?.[0]);
          next = targets.some((target) => target === undefined || target === "" || containsUnknown(target))
            ? withCwd(withOldPwd, { cwds: [cwd], frozen: true })
            : withCwd(withOldPwd, { cwds: targets.map((target) => resolveShellPath(target!, cwd)), frozen: false });
        }
        // 移動すると bash は PWD を新しいディレクトリにする。代入した PWD は消し、作業ディレクトリから求める。
        next = restoreVariable(next, "PWD", undefined);
        break;
      }
      case "popd": {
        // pushd で積んだディレクトリへ戻る。スタックが分からなければ据え置く。
        const stack = state.directoryStack;
        next = stack && stack.length > 0
          ? { ...withCwd(state, stack[stack.length - 1]), directoryStack: stack.slice(0, -1) }
          : withCwd(state, { cwds: [cwd], frozen: true });
        // 移動すると bash は PWD を新しいディレクトリにする。代入した PWD は消し、作業ディレクトリから求める。
        next = restoreVariable(next, "PWD", undefined);
        break;
      }
      case "shift": {
        const count = words.length === 0 ? 1 : /^\d+$/.test(words[0]) ? Number(words[0]) : undefined;
        next = { ...state, positional: count === undefined ? [[UNKNOWN]] : state.positional.map((list) => list.slice(count)) };
        break;
      }
      case "set":
        next = applySet(state, words);
        break;
      case "shopt":
        next = applyShopt(state, words);
        break;
      case "read":
      case "mapfile":
      case "readarray":
      case "getopts":
      case "let":
        next = markUnknown(state, assignedNames(base, words));
        break;
      case "printf": {
        const target = printfTarget(words);
        if (target && /^[A-Za-z_][A-Za-z0-9_]*$/.test(target.name)) next = assign(state, target.name, [[formatPrintf(target.format, target.args) ?? UNKNOWN]]);
        break;
      }
      case "source":
      case ".": {
        const result = await this.sourceFile(words, state, cwd, flow, ctx);
        if (result.decision) return result;
        next = result.state;
        bodyStdout = result.stdout;
        break;
      }
      case "eval": {
        const nested = enterNested(ctx);
        if (isDecision(nested)) return { decision: nested, state };
        const result = await walkText(words.join(" "), nested, state, flow);
        if (result.decision) return result;
        next = result.state;
        bodyStdout = result.stdout;
        break;
      }
      case "trap": {
        const text = trapText(words);
        if (text !== undefined) {
          const nested = enterNested(ctx);
          if (isDecision(nested)) return { decision: nested, state };
          const result = await walkText(text, { ...nested, conditional: true }, state, { conditional: true });
          if (result.decision) return result;
        }
        break;
      }
    }
    if (!this.ctx.remote) {
      this.applyFileEffects(fileParts, fileCwd, flow.conditional, stdin);
      // xargs の標準入力が分かっていれば、内側のコマンドのファイルへの作用も記録する（入力の行ごとに起きたかもしれないもの）。
      // -a FILE があれば、そのファイルの中身が入力になる。
      const argFile = commandBasename(fileParts.name) === "xargs" ? parseXargsOptions(fileParts.args).argFile : undefined;
      const xargsInput = argFile === undefined ? stdin : isStaticPathValue(argFile) ? nonEmpty(this.ctx.vfs.read(resolveShellPath(argFile, fileCwd)).texts) : undefined;
      if (commandBasename(fileParts.name) === "xargs" && xargsInput) {
        for (const args of xargsWithInput(fileParts.args, xargsInput) ?? []) {
          if (args.length === 0) continue;
          let inner: CommandParts = { name: args[0], args: args.slice(1) };
          let innerCwd = fileCwd;
          for (let hops = 0; hops < 16; hops += 1) {
            const unwrapped = unwrapWrapper(inner, innerCwd, new Map());
            if (!unwrapped) break;
            inner = unwrapped.parts;
            innerCwd = unwrapped.cwd;
          }
          this.applyFileEffects(inner, innerCwd, true, undefined);
        }
      }
    }
    if (bodyStdout !== null) return { state: next, stdout: bodyStdout };
    // cat の中身は、標準出力を後で使うときだけ読む。
    const stdout = commandBasename(fileParts.name) === "cat" && flow.captureStdout !== true ? undefined : commandStdout(fileParts, stdin, this.ctx, fileCwd);
    return { state: next, stdout };
  }

  // prefix は前置きの代入（F=x f）。関数の中ではその値が見え、呼び出しの後は元に戻る。
  private async callFunction(parts: CommandParts, state: ShellState, flow: WalkFlow, ctx: InspectContext, prefix: ReadonlyMap<string, Binding> = new Map()): Promise<WalkResult> {
    const args = parts.argsWithExpansions ?? parts.args;
    const key = inlineKey("function", parts.name, args) + stateFingerprint(state, this.ctx.vfs);
    // 同じ引数・同じ状態で自分自身を呼ぶ関数は展開し直さない（同じ計算の繰り返し）。引数や状態の変わる再帰は深さの上限まで追う。
    if (ctx.inlineStack.includes(key)) return { state };
    const nested = enterNested(ctx, key);
    if (isDecision(nested)) return { decision: nested, state };
    // 分岐の両側で定義した関数は、どちらの本体も呼ばれうる。
    let entry: ShellState = { ...state, positional: [args], localNames: new Set() };
    for (const [name, binding] of prefix) entry = assign(entry, name, binding.candidates, true);
    const states: ShellState[] = [];
    const outputs: Output[] = [];
    for (const body of state.functions.get(parts.name) ?? []) {
      const result = await walkText(body, nested, entry, flow);
      if (result.decision) return result;
      outputs.push(result.stdout);
      // local にした名前と前置きの代入を、呼び出し前の束縛へ戻す。
      let next: ShellState = result.state;
      for (const name of new Set([...result.state.localNames, ...prefix.keys()])) next = restoreVariable(next, name, state.vars.get(name));
      states.push({ ...next, positional: state.positional, localNames: state.localNames });
    }
    return { state: states.length > 0 ? states.reduce(joinStates) : state, stdout: flow.captureStdout && outputs.length > 0 ? unionOutputs(outputs) : undefined };
  }

  // source するファイル。/ を含まない名前は PATH の各ディレクトリ、次に作業ディレクトリの順で探す。
  private sourcePath(file: string, state: ShellState, cwd: string): string | undefined {
    if (/[\\/]/.test(file)) return file;
    const candidates = lookup(state, "PATH").candidates;
    const pathValue = candidates.length === 1 ? candidates[0]?.[0] : undefined;
    const directories = pathValue !== undefined && !containsUnknown(pathValue) ? pathDirectories(pathValue, cwd) : [];
    for (const directory of [...directories, cwd]) {
      const path = join(resolveShellPath(directory, cwd), file);
      if (this.ctx.vfs.exists(path) && !this.ctx.vfs.isDirectory(path)) return path;
    }
    return file;
  }

  private async sourceFile(words: readonly string[], state: ShellState, cwd: string, flow: WalkFlow, ctx: InspectContext): Promise<WalkResult> {
    const named = words[0];
    if (named === undefined) return { state };
    const file = isStaticPathValue(named) && !this.ctx.remote ? this.sourcePath(named, state, cwd) ?? named : named;
    const readDecision = checkPaths(gitBashTmpPathRoles([[file, "read"]]), cwd, ctx);
    if (readDecision) return { decision: readDecision, state };
    if (!isStaticPathValue(file) || this.ctx.remote) return { state };
    const absolute = resolveShellPath(file, cwd);
    // 同じファイルでも、状態（変数や仮想ファイル）が違えば結果が違うので、印に状態を含める（関数の呼び出しと同じ）。
    const key = inlineKey("file", absolute.replaceAll("\\", "/").toLowerCase(), words.slice(1)) + stateFingerprint(state, this.ctx.vfs);
    if (ctx.inlineStack.includes(key)) return { state };
    const texts = this.ctx.vfs.read(absolute).texts;
    if (texts.length === 0) return { state };
    const callState = words.length > 1 ? { ...state, positional: [words.slice(1)] } : state;
    const states: ShellState[] = [];
    const outputs: Output[] = [];
    for (const text of texts) {
      const nested = enterNested(ctx, key);
      if (isDecision(nested)) return { decision: nested, state };
      const result = await walkText(text, nested, callState, flow);
      if (result.decision) return result;
      states.push(words.length > 1 ? { ...result.state, positional: state.positional } : result.state);
      outputs.push(result.stdout);
    }
    return { state: states.reduce(joinStates), stdout: flow.captureStdout ? unionOutputs(outputs) : undefined };
  }

  // このコマンドの中で書かれるファイルを仮想ファイルへ記録する（cp、mv、ln、rm、tee。ほかの書き込みは中身不明）。
  private applyFileEffects(parts: CommandParts, cwd: string, conditional: boolean, stdin: Stdin): void {
    const vfs = this.ctx.vfs;
    const base = commandBasename(parts.name);
    const words = parts.argsWithExpansions ?? parts.args;
    const absolute = (value: string) => resolveShellPath(value, cwd);
    switch (base) {
      case "cp":
      case "mv": {
        const { sources, destination, targetDirectory } = copyOperands(words);
        if (destination === undefined || !isStaticPathValue(destination)) return;
        const destinationPath = absolute(destination);
        const intoDirectory = targetDirectory || sources.length > 1 || vfs.isDirectory(destinationPath);
        for (const source of sources) {
          const target = intoDirectory ? join(destinationPath, basename(source.replace(/[\\/]+$/, ""))) : destinationPath;
          if (!isStaticPathValue(source)) { vfs.write(target, undefined, conditional); continue; }
          vfs.copy(absolute(source), target, conditional);
          if (base === "mv") vfs.remove(absolute(source), conditional, true);
        }
        return;
      }
      case "ln": {
        // -s / --symbolic は、オペランドと同じ読み方（parseOptions）で読む（-S の値などを旗と取り違えない）。
        const symbolic = linkIsSymbolic(words);
        const pairs = linkPairs(words, (path) => isStaticPathValue(path) && vfs.isDirectory(absolute(path)));
        for (const [target, link] of pairs) {
          if (!isStaticPathValue(link)) continue;
          const linkPath = absolute(link);
          if (!isStaticPathValue(target)) { vfs.write(linkPath, undefined, conditional); continue; }
          if (symbolic) vfs.link(linkPath, resolveShellPath(target, dirname(linkPath)), conditional);
          else vfs.hardLink(linkPath, absolute(target), conditional);
        }
        return;
      }
      case "rm": {
        // オペランドの読み方は、パスの判定（command.ts の bashPathRoles）と同じ shellPathArguments。
        const recursive = words.some((word) => word === "--recursive" || /^-[A-Za-z]*[rR]/.test(word));
        for (const value of shellPathArguments(parts.args, base)) vfs.remove(absolute(value), conditional, recursive);
        return;
      }
      case "tee": {
        const append = words.some((word) => word === "--append" || /^-[A-Za-z]*a/.test(word));
        for (const value of shellPathArguments(parts.args, base)) vfs.write(absolute(value), stdin, conditional, append);
        return;
      }
      case "mkdir":
        for (const value of shellPathArguments(parts.args, base)) vfs.makeDirectory(absolute(value), conditional);
        return;
      case "chmod":
      case "chown":
      case "chgrp":
      case "touch":
        // 中身を変えない。
        return;
    }
    for (const [value, role] of commandPathRoles(parts, cwd, (path) => this.ctx.vfs.isDirectory(path))) {
      if (role === "write" && value !== UNBOUNDED_WRITE && isStaticPathValue(value)) vfs.write(absolute(value), undefined, conditional);
    }
  }

  // 歩き方が知らない構文の中にあって歩かなかったコマンドとリダイレクトを、最初の状態で検査する（今より検査が減らないように）。
  async sweep(): Promise<Decision | undefined> {
    // 呼ばれない関数の本体などは、コマンドごとに判定する。一つのコマンドの書き込みや始めた仕事を後へつながないよう、それぞれ新しい仮想ファイルと仕事の数で歩く。
    const outer = this.ctx;
    try {
      for (const node of findCommandNodes(this.root)) {
        if (this.visited.has(node.id)) continue;
        this.ctx = { ...outer, vfs: new VirtualFs(), openJobs: { count: 0 } };
        const result = await this.walkCommand(node, this.initial, { conditional: true });
        if (result.decision) return result.decision;
      }
    } finally {
      this.ctx = outer;
    }
    const stack = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.type === "file_redirect" && !this.visited.has(node.id)) {
        const result = this.processFileRedirect(node, this.initial);
        if (result.decision) return result.decision;
      }
      for (let index = node.childCount - 1; index >= 0; index -= 1) {
        const child = node.child(index);
        if (child) stack.push(child);
      }
    }
    return undefined;
  }
}

// bash のテキストを、与えた状態から歩く。結果の状態は eval や source、関数呼び出しで呼び出し側へ戻す。
export async function walkText(text: string, ctx: InspectContext, state: ShellState, flow: WalkFlow): Promise<WalkResult> {
  // 構文解析器が無い状態は起きてはいけないので、検査を飛ばさずに拒否する。
  const parser = await getBashParser();
  if (!parser) return { decision: block(PARSER_UNAVAILABLE_REASON), state };
  let tree: BashTree | null = null;
  try {
    // 構文の誤り（ERROR の節点）があっても、tree-sitter が作った木をそのまま歩く。歩かなかったコマンドは sweep が歩く。
    tree = parser.parse(text);
    if (!tree) return { decision: block(WALK_ERROR_REASON), state };
    const walker = new TreeWalker(ctx, tree.rootNode, state);
    const result = await walker.walk(tree.rootNode, state, flow);
    if (result.decision) return result;
    const swept = await walker.sweep();
    return swept ? { decision: swept, state: result.state } : result;
  } catch (error) {
    // 歩く途中の例外は、検査を飛ばして許可に流さず拒否する。深すぎる入れ子でスタックを使い切ったときは上限として扱う。
    return { decision: block(error instanceof RangeError ? LIMIT_REASON : WALK_ERROR_REASON), state };
  } finally {
    tree?.delete();
  }
}

// bash のテキストを、継承した環境と位置引数（と $0）で起動したシェルとして検査する。
// 非対話の bash は、本文の前に BASH_ENV のファイルを読む。このコマンドの中で BASH_ENV を設定したとき（Pi が bash を起動するときの値と違うとき）は、
// そのファイルを source してから本文を検査する（Pi の環境の BASH_ENV は、Pi が起動する bash も読むもので、このフィルターは検査しない）。
// 非対話の bash が本文の前に読む BASH_ENV のファイル。候補ごとに、読まない（値が無い・空・値が分からない・Pi の環境の BASH_ENV と同じ）ときは undefined。
// BASH_ENV のファイル名は PATH から探さないので、/ を含まない名前は ./ を付けて source する（source は PATH から探すため）。
export function bashEnvFiles(environment: ShellEnvironment, cwd: string, ctx: InspectContext): Array<string | undefined> {
  if (ctx.remote) return [];
  // Pi の環境の BASH_ENV と同じファイル（Pi が起動する bash も読むもの）は検査しない。同じ文字でも、cd した後の相対名は別のファイル。
  const piBashEnv = process.env.BASH_ENV ? resolveShellPath(process.env.BASH_ENV, ctx.boundaryCwd) : undefined;
  return [...new Set((environment.get("BASH_ENV")?.candidates ?? []).map((candidate) => candidate?.[0]))]
    .map((value) => value === undefined || value === "" || containsUnknown(value) || resolveShellPath(value, cwd) === piBashEnv ? undefined : value);
}

export async function inspectBashText(text: string, ctx: InspectContext, cwd: string, environment: ShellEnvironment, positional: readonly string[], arg0: readonly string[] = [UNKNOWN]): Promise<Decision | undefined> {
  // 候補が複数なら、どれかを読む（分岐の両側として歩く）。読まない候補は、何も読まない分岐にする。
  const sources = bashEnvFiles(environment, cwd, ctx).map((value) => value === undefined
    ? ":"
    : ". '" + (/[\\/]/.test(value) ? value : "./" + value).replaceAll("'", "'\\''") + "'");
  const distinct = [...new Set(sources)];
  const body = distinct.length === 0 || (distinct.length === 1 && distinct[0] === ":") ? text
    : distinct.length === 1 ? distinct[0] + "\n" + text
    : "if :; then " + distinct.join("; elif :; then ") + "; fi\n" + text;
  return (await walkText(body, ctx, initialState(environment, cwd, positional, arg0), { conditional: ctx.conditional })).decision;
}
