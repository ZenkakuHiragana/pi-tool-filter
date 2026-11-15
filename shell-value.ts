// bash の語の値を、コマンドの文面と実行前の環境（process.env、ファイルシステム）から求める。
// 値の分からない部分は UNKNOWN という目印の文字列で表し、文字列の中に埋め込む。
// 目印は英数字と _ だけでできているので、bash の語、Python や JavaScript の識別子、PowerShell の語のどこに入っても構文を壊さない。
// 起動ごとの乱数を含むので、利用者の書いた文面に現れることはない。NUL は tree-sitter の解析を壊すので使わない。
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { BashNode } from "./types.ts";
import { resolveShellPath } from "./path-policy.ts";

export const UNKNOWN = "__pi_tool_filter_unknown_" + randomBytes(8).toString("hex") + "__";

export function containsUnknown(value: string): boolean {
  return value.includes(UNKNOWN);
}

// 上限を超えた値は、値の分からないものとして扱う（拒否はしない）。
export const VALUE_LIMITS = {
  candidates: 64,
  // 一つの語のブレース展開の結果。超えたら、文面にあるものを最後まで検査できないので拒否する（ExpandedWord の overflow）。
  braceResults: 10000,
  globMatches: 10000,
  // glob で調べるディレクトリの項目（一致しない項目も数える）。
  globVisits: 10000,
  alternatives: 4096,
  cwds: 64,
  // パターンを使う演算子（# % / など）にかける値の長さと、パターンの長さ。
  patternValueLength: 256,
  patternLength: 256,
  // 配列の添字。
  arrayIndex: 10000,
  // 一つの値（変数の値、展開した語）の長さ。超えた部分は値の分からないものにする（"$x$x" の繰り返しでメモリを使い切らないように）。
  valueLength: 1024 * 1024,
} as const;

// 変数の値の候補。要素の配列（スカラーは要素 1 個）か、null（未設定）。
export type VarCandidate = readonly string[] | null;
export type Binding = { readonly candidates: readonly VarCandidate[]; readonly exported: boolean };
// シェルの起動時に見える export 済みの変数。
export type ShellEnvironment = ReadonlyMap<string, Binding>;
export type GlobOptions = {
  readonly noglob: boolean;
  readonly dotglob: boolean;
  readonly nullglob: boolean;
  readonly globstar: boolean;
  readonly nocaseglob: boolean;
};
// 作業ディレクトリの候補。frozen は、値の分からない cd の後で、相対パスの cd を追跡しないことを表す（候補は移動前のまま）。
export type CwdState = { readonly cwds: readonly string[]; readonly frozen: boolean };
export type ShellState = {
  readonly vars: ReadonlyMap<string, Binding>;
  readonly cwd: CwdState;
  readonly glob: GlobOptions;
  // 位置引数（$1 以降）の並びの候補。
  readonly positional: readonly (readonly string[])[];
  // 関数の本体のテキストの候補（分岐の両側で定義した関数は両方）。
  readonly functions: ReadonlyMap<string, readonly string[]>;
  // pushd で積んだ作業ディレクトリ。null は分からないこと（分岐で食い違ったときなど）。
  readonly directoryStack: readonly CwdState[] | null;
  // $0 の候補。
  readonly arg0: readonly string[];
  // shopt -s localvar_inherit（値を書かない local が外側の値を引き継ぐ）。
  readonly localvarInherit: boolean;
  // 今の関数呼び出しの中で local にした名前（呼び出しの終わりに呼び出し前の束縛へ戻す）。
  readonly localNames: ReadonlySet<string>;
};

// glob が使うファイルシステム。歩き方は、ディスクと、このコマンドの中で作った・消したファイルを合わせたものを渡す。
export type GlobFileSystem = {
  readonly list: (directory: string) => string[];
  readonly isDirectory: (path: string, followLinks: boolean) => boolean;
  readonly exists: (path: string) => boolean;
};

export const DEFAULT_GLOB: GlobOptions = { noglob: false, dotglob: false, nullglob: false, globstar: false, nocaseglob: false };
const UNKNOWN_CANDIDATES: readonly VarCandidate[] = [[UNKNOWN]];

export function unknownBinding(exported = false): Binding {
  return { candidates: UNKNOWN_CANDIDATES, exported };
}

// Pi が bash ツールを起動するときに消して設定し直す変数（dist/core/tools/bash.js の resolveSpawnContext）。値はこの拡張からは分からない。
const PI_SPAWN_VARIABLES = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

// Pi の bash ツールは Pi の process.env（と上の変数）で bash -c を起動する。bash は IFS と PWD を環境から引き継がない。
// Git Bash は HOME が無いと利用者のホームを補うので、os.homedir() で補う。Windows の環境変数の Path は bash では PATH になる。
// pathPrefix は Pi が PATH の先頭に足すディレクトリ（Pi のエージェントのフォルダの bin。dist/utils/shell.js の getShellEnv）。
export function processEnvironment(pathPrefix?: string): ShellEnvironment {
  const environment = new Map<string, Binding>();
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    if (name === "IFS" || name === "PWD") continue;
    environment.set(name, { candidates: [[value]], exported: true });
  }
  if (!environment.has("PATH")) {
    const pathName = [...environment.keys()].find((name) => name.toUpperCase() === "PATH");
    if (pathName) environment.set("PATH", environment.get(pathName)!);
  }
  if (pathPrefix !== undefined) {
    const current = environment.get("PATH")?.candidates[0]?.[0] ?? "";
    const separator = process.platform === "win32" ? ";" : ":";
    if (!current.split(separator).includes(pathPrefix)) environment.set("PATH", { candidates: [[current === "" ? pathPrefix : pathPrefix + separator + current]], exported: true });
  }
  // Git Bash は Windows の PATH（C:\a;C:\b）を /c/a:/c/b の形にして見せる。
  const path = environment.get("PATH")?.candidates[0]?.[0];
  if (process.platform === "win32" && path !== undefined && (path.includes(";") || /^[A-Za-z]:[\\/]/.test(path))) {
    const converted = path.split(";").filter(Boolean).map((part) => part.replace(/^([A-Za-z]):[\\/]?/, (_, drive: string) => "/" + drive.toLowerCase() + "/").replaceAll("\\", "/").replace(/\/$/, "")).join(":");
    environment.set("PATH", { candidates: [[converted]], exported: true });
  }
  if (!environment.has("HOME")) environment.set("HOME", { candidates: [[homedir()]], exported: true });
  // Git Bash（Cygwin）は起動するときに HOME・TMPDIR・TMP・TEMP を POSIX の形にする（C:\Users\a は /c/Users/a、一時フォルダの下は /tmp の下）。
  if (process.platform === "win32") {
    for (const name of ["HOME", "TMPDIR", "TMP", "TEMP"]) {
      const value = environment.get(name)?.candidates[0]?.[0];
      if (value !== undefined && value !== null) environment.set(name, { candidates: [[gitBashPath(value)]], exported: true });
    }
  }
  for (const name of PI_SPAWN_VARIABLES) environment.set(name, unknownBinding(true));
  return environment;
}

// Windows のパス（C:\a\b、C:/a/b）を Git Bash の見せ方にする。一時フォルダ（Git for Windows が /tmp にマウントする）の下は /tmp の下。
function gitBashPath(value: string): string {
  if (!/^[A-Za-z]:[\\/]/.test(value) && !/^[A-Za-z]:$/.test(value)) return value;
  const normalized = value.replaceAll("\\", "/").replace(/\/+$/, "");
  const temp = tmpdir().replaceAll("\\", "/").replace(/\/+$/, "");
  const lower = normalized.toLowerCase();
  if (lower === temp.toLowerCase() || lower.startsWith(temp.toLowerCase() + "/")) return "/tmp" + normalized.slice(temp.length);
  return "/" + normalized[0].toLowerCase() + normalized.slice(2);
}

export function initialState(environment: ShellEnvironment, cwd: string, positional: readonly string[] = [], arg0: readonly string[] = [UNKNOWN]): ShellState {
  return {
    vars: environment,
    cwd: { cwds: [cwd], frozen: false },
    glob: DEFAULT_GLOB,
    positional: [positional],
    functions: new Map(),
    directoryStack: [],
    arg0,
    localvarInherit: false,
    localNames: new Set(),
  };
}

// 子のシェル（bash -c、スクリプト）に渡る環境。export した変数と、前置きの代入。
export function childEnvironment(state: ShellState, prefix: ReadonlyMap<string, Binding> = new Map()): ShellEnvironment {
  const environment = new Map<string, Binding>();
  for (const [name, binding] of state.vars) if (binding.exported) environment.set(name, binding);
  for (const [name, binding] of prefix) environment.set(name, { candidates: binding.candidates, exported: true });
  return environment;
}

export function lookup(state: ShellState, name: string): Binding {
  const bound = state.vars.get(name);
  if (bound) return bound;
  if (name === "PWD") return state.cwd.frozen ? unknownBinding(true) : { candidates: state.cwd.cwds.map((cwd) => [cwd]), exported: true };
  if (name === "IFS") return { candidates: [[" \t\n"]], exported: false };
  return unknownBinding();
}

function candidateKey(candidate: VarCandidate): string {
  return candidate === null ? "\u0000unset" : JSON.stringify(candidate);
}

export function uniqueCandidates(candidates: readonly VarCandidate[]): readonly VarCandidate[] {
  const seen = new Map<string, VarCandidate>();
  for (const candidate of candidates) {
    const normalized = candidate !== null && candidate.some(containsUnknown) ? [UNKNOWN] : candidate;
    seen.set(candidateKey(normalized), normalized);
  }
  const values = [...seen.values()];
  return values.length > VALUE_LIMITS.candidates ? UNKNOWN_CANDIDATES : values;
}

// 長すぎる値は、上限までと値の分からない部分にする。
function capValue(text: string): string {
  return text.length > VALUE_LIMITS.valueLength ? text.slice(0, VALUE_LIMITS.valueLength) + UNKNOWN : text;
}

export function assign(state: ShellState, name: string, candidates: readonly VarCandidate[], exported?: boolean): ShellState {
  candidates = candidates.map((candidate) => candidate === null ? null : candidate.map(capValue));
  const previous = state.vars.get(name);
  const vars = new Map(state.vars);
  vars.set(name, { candidates: uniqueCandidates(candidates), exported: exported ?? previous?.exported ?? false });
  return { ...state, vars };
}

// 変数を、呼び出し前の束縛（無かったなら消して環境か不明）へ戻す。
export function restoreVariable(state: ShellState, name: string, binding: Binding | undefined): ShellState {
  const vars = new Map(state.vars);
  if (binding) vars.set(name, binding);
  else vars.delete(name);
  return { ...state, vars };
}

export function setExported(state: ShellState, name: string, exported: boolean): ShellState {
  const binding = lookup(state, name);
  const vars = new Map(state.vars);
  vars.set(name, { candidates: binding.candidates, exported });
  return { ...state, vars };
}

export function withCwd(state: ShellState, cwd: CwdState): ShellState {
  const cwds = [...new Set(cwd.cwds)];
  if (cwds.length > VALUE_LIMITS.cwds) return { ...state, cwd: { cwds: cwds.slice(0, VALUE_LIMITS.cwds), frozen: true } };
  return { ...state, cwd: { cwds, frozen: cwd.frozen } };
}

function sameCandidates(left: readonly VarCandidate[], right: readonly VarCandidate[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  const keys = new Set(left.map(candidateKey));
  return right.every((candidate) => keys.has(candidateKey(candidate)));
}

// 分岐の後で、通った可能性のある二つの状態をまとめる。
// 片方にしか無い変数は、もう片方では参照の既定値（環境か不明）と合わせる。グロブの設定は展開が起きる側に寄せる。
export function joinStates(left: ShellState, right: ShellState): ShellState {
  if (left === right) return left;
  const vars = new Map<string, Binding>();
  const names = new Set([...left.vars.keys(), ...right.vars.keys()]);
  for (const name of names) {
    const a = left.vars.get(name) ?? lookup(left, name);
    const b = right.vars.get(name) ?? lookup(right, name);
    vars.set(name, a === b ? a : { candidates: uniqueCandidates([...a.candidates, ...b.candidates]), exported: a.exported || b.exported });
  }
  const positional = new Map<string, readonly string[]>();
  for (const list of [...left.positional, ...right.positional]) positional.set(JSON.stringify(list), list);
  const glob: GlobOptions = {
    noglob: left.glob.noglob && right.glob.noglob,
    dotglob: left.glob.dotglob || right.glob.dotglob,
    // nullglob は一致しない語を消すので、両方で有効なときだけ有効にする（片方だけなら語を残して判定する）。
    nullglob: left.glob.nullglob && right.glob.nullglob,
    globstar: left.glob.globstar || right.glob.globstar,
    nocaseglob: left.glob.nocaseglob || right.glob.nocaseglob,
  };
  const joined: ShellState = {
    vars,
    cwd: left.cwd,
    glob,
    positional: [...positional.values()].slice(0, VALUE_LIMITS.candidates),
    functions: joinFunctions(left.functions, right.functions),
    directoryStack: JSON.stringify(left.directoryStack) === JSON.stringify(right.directoryStack) ? left.directoryStack : null,
    arg0: [...new Set([...left.arg0, ...right.arg0])],
    localvarInherit: left.localvarInherit || right.localvarInherit,
    localNames: new Set([...left.localNames, ...right.localNames]),
  };
  return withCwd(joined, { cwds: [...left.cwd.cwds, ...right.cwd.cwds], frozen: left.cwd.frozen || right.cwd.frozen });
}

function joinFunctions(left: ReadonlyMap<string, readonly string[]>, right: ReadonlyMap<string, readonly string[]>): ReadonlyMap<string, readonly string[]> {
  const functions = new Map(left);
  for (const [name, bodies] of right) functions.set(name, [...new Set([...(left.get(name) ?? []), ...bodies])]);
  return functions;
}

// 二つの状態が同じか（ShellState のすべての項目を比べる）。
export function sameState(left: ShellState, right: ShellState): boolean {
  if (left === right) return true;
  if (left.cwd.frozen !== right.cwd.frozen || left.cwd.cwds.join("\n") !== right.cwd.cwds.join("\n")) return false;
  if (JSON.stringify(left.glob) !== JSON.stringify(right.glob)) return false;
  if (JSON.stringify(left.positional) !== JSON.stringify(right.positional) || JSON.stringify(left.arg0) !== JSON.stringify(right.arg0)) return false;
  if (left.localvarInherit !== right.localvarInherit) return false;
  if (left.localNames.size !== right.localNames.size || [...left.localNames].some((name) => !right.localNames.has(name))) return false;
  if (left.functions.size !== right.functions.size || [...left.functions].some(([name, bodies]) => JSON.stringify(right.functions.get(name)) !== JSON.stringify(bodies))) return false;
  if (JSON.stringify(left.directoryStack) !== JSON.stringify(right.directoryStack)) return false;
  if (left.vars.size !== right.vars.size) return false;
  for (const [name, binding] of left.vars) {
    const other = right.vars.get(name);
    if (!other || other.exported !== binding.exported || !sameCandidates(binding.candidates, other.candidates)) return false;
  }
  return true;
}

// 候補の組み合わせ。直積が上限を超えたら、どちらの候補も一度は現れる対角の並びにする。
export function combine<A, B, R>(left: readonly A[], right: readonly B[], merge: (a: A, b: B) => R): R[] {
  if (left.length === 0 || right.length === 0) return [];
  if (left.length * right.length <= VALUE_LIMITS.alternatives) {
    const result: R[] = [];
    for (const a of left) for (const b of right) result.push(merge(a, b));
    return result;
  }
  const result: R[] = [];
  const count = Math.max(left.length, right.length);
  for (let index = 0; index < count; index += 1) result.push(merge(left[Math.min(index, left.length - 1)], right[Math.min(index, right.length - 1)]));
  return result;
}

// ---- 語の展開 ----

// 語を作る部品。文字（引用されたかどうか）か、展開の節点。
// marker は空の引用の印（"..." の始まり）を置いた文字列の番号、stringId は展開を含む文字列の番号。
// "$@" と "${arr[@]}" が要素を持たないときは、同じ文字列の空の引用の印を取り除く（bash では欄が一つも残らない）。
// home は語の先頭（代入の値では : の後も）の引用されていない ~ で、そのときの HOME に展開する。
type Atom =
  | { readonly kind: "char"; readonly text: string; readonly quoted: boolean; readonly marker?: number }
  | { readonly kind: "exp"; readonly node: BashNode; readonly quoted: boolean; readonly stringId?: number }
  | { readonly kind: "home" };
type Chunk = { readonly text: string; readonly quoted: boolean; readonly marker?: number };
// length は chunks の文字数の合計。上限を超えたら、それ以上は足さず、値の分からない部分で終える。
type FieldBuild = { chunks: Chunk[]; hadQuoted: boolean; length: number };

// argument: ブレース展開・語分割・グロブを行う（コマンドの引数、for の並び、配列の要素）。
// assignment / string: 一つの文字列にまとめる（代入の値、ヒアドキュメントの本文、演算子の後ろの語）。
// redirect: 一つの文字列にまとめ、グロブはちょうど一つに一致したときだけ置き換える。
export type ExpandMode = "argument" | "assignment" | "redirect" | "string";
export type ExpandContext = {
  readonly state: ShellState;
  readonly cwd: string;
  // ssh のリモートのように、このマシンのファイルシステムでグロブを展開してはいけないとき false。
  readonly readFileSystem: boolean;
  // glob が使うファイルシステム。無ければディスク。
  readonly fileSystem?: GlobFileSystem;
};
// 語の展開の結果。alternatives は欄（field）の並びの候補。
// pureUnknown は、引用のない展開だけでできた語で、値が分からないこと（CommandParts の args から除く語）を表す。
// overflow は、ブレース展開の結果が上限を超えたこと（呼び出し側は上限の理由で拒否する）。
export type ExpandedWord = { readonly alternatives: readonly (readonly string[])[]; readonly pureUnknown: boolean; readonly overflow?: boolean };

function pushText(text: string, quoted: boolean, out: Atom[]): void {
  for (const char of text) out.push({ kind: "char", text: char, quoted });
}

// 空の引用（'' や ""）。値は空でも一つの欄として残る。
function pushEmptyQuote(out: Atom[], marker?: number): void {
  out.push({ kind: "char", text: "", quoted: true, marker });
}

// 引用されていない語の字句。バックスラッシュは次の文字を引用し、行継続は消える。
function pushWordText(text: string, out: Atom[]): void {
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\" && index + 1 < text.length) {
      const next = text[index + 1];
      index += 1;
      if (next === "\n") continue;
      if (next === "\r" && text[index + 1] === "\n") { index += 1; continue; }
      out.push({ kind: "char", text: next, quoted: true });
      continue;
    }
    out.push({ kind: "char", text: char, quoted: false });
  }
}

// 二重引用符の中の字句。\$ \` \" \\ と行継続だけがエスケープ。
export function unescapeDoubleQuoted(text: string): string {
  let result = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (char === "\\" && next !== undefined && "$`\"\\\n".includes(next)) {
      if (next !== "\n") result += next;
      index += 1;
      continue;
    }
    result += char;
  }
  return result;
}

function decodeAnsiC(content: string): string {
  let result = "";
  const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (char !== "\\" || index + 1 >= content.length) { result += char; continue; }
    const next = content[index + 1];
    index += 1;
    if (simple[next] !== undefined) { result += simple[next]; continue; }
    if (next === "x") {
      const hex = /^[0-9a-fA-F]{1,2}/.exec(content.slice(index + 1))?.[0];
      if (hex) { result += String.fromCharCode(parseInt(hex, 16)); index += hex.length; continue; }
    }
    if (next === "u" || next === "U") {
      const hex = new RegExp("^[0-9a-fA-F]{1," + (next === "u" ? 4 : 8) + "}").exec(content.slice(index + 1))?.[0];
      if (hex) {
        const codePoint = parseInt(hex, 16);
        if (codePoint <= 0x10ffff) { result += String.fromCodePoint(codePoint); index += hex.length; continue; }
      }
    }
    if (/[0-7]/.test(next)) {
      const octal = /^[0-7]{1,3}/.exec(content.slice(index))?.[0] ?? next;
      result += String.fromCharCode(parseInt(octal, 8));
      index += octal.length - 1;
      continue;
    }
    if (next === "c") { index += 1; continue; }
    result += "\\" + next;
  }
  return result;
}

export function isExpansionNode(node: BashNode): boolean {
  return node.type === "simple_expansion" || node.type === "expansion" || node.type === "command_substitution" ||
    node.type === "process_substitution" || node.type === "arithmetic_expansion";
}

function atomsOf(node: BashNode, quoted: boolean, out: Atom[]): void {
  switch (node.type) {
    case "raw_string":
      pushEmptyQuote(out);
      pushText(node.text.slice(1, -1), true, out);
      return;
    case "ansi_c_string":
      pushEmptyQuote(out);
      pushText(decodeAnsiC(node.text.slice(2, -1)), true, out);
      return;
    case "string":
    case "translated_string": {
      // tree-sitter は文字列の中の改行などを string_content に含めないことがあるので、子の間の字句も元のテキストから取る。
      // 位置は同じ木の中の UTF-16 の位置なので、文字列の節点のテキストを相対位置で切り出せる。
      const stringId = node.startIndex + 1;
      pushEmptyQuote(out, stringId);
      let buffer = "";
      let previousEnd = -1;
      const flush = () => {
        if (buffer !== "") pushText(unescapeDoubleQuoted(buffer), true, out);
        buffer = "";
      };
      for (let index = 0; index < node.childCount; index += 1) {
        const child = node.child(index);
        if (!child) continue;
        if (previousEnd >= 0 && child.startIndex > previousEnd) buffer += node.text.slice(previousEnd - node.startIndex, child.startIndex - node.startIndex);
        previousEnd = child.endIndex;
        if (child.type === '"' || (child.type === "$" && index === 0)) continue;
        if (isExpansionNode(child)) {
          // tree-sitter は "$A $B" の間の空白を、後ろの展開の節点（$ の字句）に含めることがある。
          buffer += /^\s*/.exec(child.text)?.[0] ?? "";
          flush();
          out.push({ kind: "exp", node: child, quoted: true, stringId });
        } else {
          buffer += child.text;
        }
      }
      flush();
      return;
    }
    case "concatenation":
      for (let index = 0; index < node.childCount; index += 1) {
        const child = node.child(index);
        if (!child) continue;
        if (child.type === "$" && node.child(index + 1)?.type === "string") continue; // $"..." は "..." と同じ
        atomsOf(child, quoted, out);
      }
      return;
    default:
      if (isExpansionNode(node)) {
        out.push({ kind: "exp", node, quoted });
        return;
      }
      if (quoted) pushText(node.text, true, out);
      else pushWordText(node.text, out);
  }
}

// 引用されていない ~ を、続く文字が / か（代入の値では :）か語の終わりのとき、HOME の展開にする（~user、~+、~- は文字のまま）。
// 語の先頭のほか、代入の値では引用されていない : の後も展開する。
function markTilde(atoms: readonly Atom[], mode: ExpandMode): Atom[] {
  if (mode === "string") return [...atoms];
  const result: Atom[] = [];
  for (let index = 0; index < atoms.length; index += 1) {
    const atom = atoms[index];
    const atStart = index === 0 || (mode === "assignment" && isUnquotedChar(atoms[index - 1], ":"));
    const next = atoms[index + 1];
    const ends = next === undefined || isUnquotedChar(next, "/") || (mode === "assignment" && isUnquotedChar(next, ":"));
    result.push(atStart && ends && isUnquotedChar(atom, "~") ? { kind: "home" } : atom);
  }
  return result;
}

function atomsOfWord(nodes: readonly BashNode[]): Atom[] {
  const atoms: Atom[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node.type === "$" && nodes[index + 1]?.type === "string") continue;
    atomsOf(node, false, atoms);
  }
  return atoms;
}

// ---- ブレース展開 ----

function braceSequence(content: string): string[] | undefined {
  const numeric = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(content);
  if (numeric) {
    const start = Number(numeric[1]);
    const end = Number(numeric[2]);
    const step = Math.abs(Number(numeric[3] ?? "1")) || 1;
    const width = /^-?0\d/.test(numeric[1]) || /^-?0\d/.test(numeric[2]) ? Math.max(numeric[1].length, numeric[2].length) : 0;
    const values: string[] = [];
    for (let value = start; start <= end ? value <= end : value >= end; value += start <= end ? step : -step) {
      values.push(width > 0 ? (value < 0 ? "-" + String(-value).padStart(width - 1, "0") : String(value).padStart(width, "0")) : String(value));
      // 上限を一つ超えたところで止める。braceExpand が上限までの結果を残し、残りを値の分からない欄にする。
      if (values.length > VALUE_LIMITS.braceResults) return values;
    }
    return values;
  }
  const letters = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(content);
  if (letters) {
    const start = letters[1].charCodeAt(0);
    const end = letters[2].charCodeAt(0);
    const step = Math.abs(Number(letters[3] ?? "1")) || 1;
    const values: string[] = [];
    for (let value = start; start <= end ? value <= end : value >= end; value += start <= end ? step : -step) values.push(String.fromCharCode(value));
    return values;
  }
  return undefined;
}

const isUnquotedChar = (atom: Atom | undefined, char: string) => atom?.kind === "char" && !atom.quoted && atom.text === char;

// 引用されていない { , } だけがブレースを作る。結果が上限を超えたら undefined（呼び出し側は上限までの結果と、値の分からない欄にする）。
// 引用されていない { ごとに、対応する } の位置（無ければ -1）と、その間で入れ子の外にある , の位置を、一度の走査で求める。
function braceMatches(atoms: readonly Atom[]): Map<number, { close: number; commas: number[] }> {
  const matches = new Map<number, { close: number; commas: number[] }>();
  const stack: number[] = [];
  for (let index = 0; index < atoms.length; index += 1) {
    if (isUnquotedChar(atoms[index], "{")) {
      stack.push(index);
      matches.set(index, { close: -1, commas: [] });
    } else if (isUnquotedChar(atoms[index], "}")) {
      const open = stack.pop();
      if (open !== undefined) matches.get(open)!.close = index;
    } else if (isUnquotedChar(atoms[index], ",") && stack.length > 0) {
      matches.get(stack[stack.length - 1])!.commas.push(index);
    }
  }
  return matches;
}

function braceExpand(atoms: readonly Atom[], budget = { count: 0, partial: [] as Atom[][] }): Atom[][] | undefined {
  const matches = braceMatches(atoms);
  for (let open = 0; open < atoms.length; open += 1) {
    if (!isUnquotedChar(atoms[open], "{")) continue;
    const { close, commas } = matches.get(open)!;
    if (close < 0) continue;
    const inner = atoms.slice(open + 1, close);
    let parts: Atom[][];
    if (commas.length > 0) {
      parts = [];
      let start = open + 1;
      for (const comma of [...commas, close]) {
        parts.push(atoms.slice(start, comma));
        start = comma + 1;
      }
    } else {
      if (!inner.every((atom) => atom.kind === "char" && !atom.quoted)) continue;
      const sequence = braceSequence(inner.map((atom) => (atom as { text: string }).text).join(""));
      if (!sequence) continue;
      parts = sequence.map((value) => [...value].map((char): Atom => ({ kind: "char", text: char, quoted: true })));
    }
    const prefix = atoms.slice(0, open);
    const suffix = atoms.slice(close + 1);
    const results: Atom[][] = [];
    for (const part of parts) {
      const expanded = braceExpand([...prefix, ...part, ...suffix], budget);
      if (!expanded) {
        // 内側が上限を超えたら、この段で作り終えた結果を、内側の結果より前に残す。
        budget.partial.unshift(...results);
        return undefined;
      }
      results.push(...expanded);
      budget.count += expanded.length;
      if (budget.count > VALUE_LIMITS.braceResults) {
        budget.partial.push(...results.slice(0, VALUE_LIMITS.braceResults));
        return undefined;
      }
    }
    return results;
  }
  return [atoms as Atom[]];
}

// ---- パラメータ展開 ----

type ExpValue =
  | { readonly kind: "unset" }
  | { readonly kind: "scalar"; readonly text: string }
  | { readonly kind: "list"; readonly items: readonly string[]; readonly star: boolean };

const UNKNOWN_VALUE: ExpValue = { kind: "scalar", text: UNKNOWN };

function scalarOf(value: ExpValue): string | undefined {
  if (value.kind === "unset") return undefined;
  if (value.kind === "scalar") return value.text;
  return value.items.join(" ");
}

// 空か未設定か。値が分からなければ undefined。
function isNullOrUnset(value: ExpValue, colon: boolean): boolean | undefined {
  const text = scalarOf(value);
  if (text === undefined) return true;
  if (containsUnknown(text)) return undefined;
  return colon && text === "";
}

// bash の算術式の整数（10 進、0 で始まる 8 進、0x の 16 進）。読めなければ undefined。
export function parseArithmeticInteger(text: string): number | undefined {
  const trimmed = text.trim();
  const match = /^([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)$/.exec(trimmed);
  if (!match) return undefined;
  const digits = match[2];
  const magnitude = /^0[xX]/.test(digits) ? parseInt(digits.slice(2), 16) : digits.length > 1 && digits.startsWith("0") ? parseInt(digits, 8) : Number(digits);
  return match[1] === "-" ? -magnitude : magnitude;
}

// 算術式として読む添字や位置のうち、整数そのものと、整数の値を持つ変数（$i、${i}、i）だけを解決する。
// 未設定や空の変数は 0。それ以外の式や、値の分からない変数は undefined。
export function integerCandidates(text: string, context: ExpandContext): number[] | undefined {
  let trimmed = text.trim();
  while (/^\(.*\)$/.test(trimmed)) trimmed = trimmed.slice(1, -1).trim();
  const literal = parseArithmeticInteger(trimmed);
  if (literal !== undefined) return [literal];
  const name = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$|^([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  const variable = name?.[1] ?? name?.[2] ?? name?.[3];
  if (!variable) return undefined;
  const values: number[] = [];
  for (const candidate of lookup(context.state, variable).candidates) {
    const value = candidate === null || candidate.length === 0 ? "" : candidate[0];
    if (containsUnknown(value)) return undefined;
    if (value.trim() === "") { values.push(0); continue; }
    const number = parseArithmeticInteger(value);
    if (number === undefined) return undefined;
    values.push(number);
  }
  return [...new Set(values)];
}

function nameValues(name: string, subscript: string | undefined, context: ExpandContext): ExpValue[] {
  const state = context.state;
  if (/^\d+$/.test(name)) {
    const index = Number(name);
    if (index === 0) return state.arg0.map((text): ExpValue => ({ kind: "scalar", text }));
    return state.positional.map((list): ExpValue => index - 1 < list.length ? { kind: "scalar", text: list[index - 1] } : { kind: "unset" });
  }
  if (name === "@" || name === "*") return state.positional.map((list): ExpValue => ({ kind: "list", items: list, star: name === "*" }));
  if (name === "#") return state.positional.map((list): ExpValue => ({ kind: "scalar", text: String(list.length) }));
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return [UNKNOWN_VALUE];
  const binding = lookup(state, name);
  // 添字は算術式。整数と、整数の値を持つ変数を解決する。負の添字は後ろから数える。
  const indexes = subscript === undefined || subscript === "@" || subscript === "*" ? undefined : integerCandidates(subscript, context);
  return binding.candidates.flatMap((candidate): ExpValue[] => {
    if (candidate === null) return [{ kind: "unset" }];
    if (candidate.some(containsUnknown)) return [subscript === "@" || subscript === "*" ? { kind: "list", items: [UNKNOWN], star: subscript === "*" } : UNKNOWN_VALUE];
    if (subscript === undefined) return [candidate.length === 0 ? { kind: "unset" } : { kind: "scalar", text: candidate[0] }];
    if (subscript === "@" || subscript === "*") return [{ kind: "list", items: candidate, star: subscript === "*" }];
    if (!indexes) return [UNKNOWN_VALUE];
    return indexes.map((index): ExpValue => {
      const position = index < 0 ? candidate.length + index : index;
      return position >= 0 && position < candidate.length ? { kind: "scalar", text: candidate[position] } : { kind: "unset" };
    });
  });
}

// bash のパターン（* ? [...]）。照合は正規表現を使わず、パターンの位置の集合を進める（後戻りが無いので、* の多いパターンでも時間が爆発しない）。
type PatternToken =
  | { readonly kind: "star" }
  | { readonly kind: "any" }
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "class"; readonly matches: (char: string) => boolean };

// 括弧の文字クラスの名前（[:alpha:] など）。bash の UTF-8 ロケールの分類（isw*）に近いものとして、ASCII の外は Unicode の分類で読む。
const POSIX_CLASSES: Readonly<Record<string, (char: string) => boolean>> = {
  alpha: (char) => /\p{L}/u.test(char),
  digit: (char) => /^[0-9]$/.test(char),
  alnum: (char) => /\p{L}|\p{Nd}/u.test(char),
  upper: (char) => /\p{Lu}/u.test(char),
  lower: (char) => /\p{Ll}/u.test(char),
  space: (char) => /\s/u.test(char),
  blank: (char) => char === "\t" || /\p{Zs}/u.test(char),
  punct: (char) => /[!-\/:-@\[-`{-~]/.test(char) || (char > "\u007f" && /\p{P}|\p{S}/u.test(char)),
  print: (char) => !/\p{C}/u.test(char),
  graph: (char) => !/\p{C}|\p{Z}/u.test(char),
  cntrl: (char) => /\p{Cc}/u.test(char),
  xdigit: (char) => /^[0-9A-Fa-f]$/.test(char),
  word: (char) => char === "_" || /\p{L}|\p{Nd}/u.test(char),
  ascii: (char) => char <= "\u007f",
};

// 括弧の中身（[ と ] と先頭の ! / ^ を除いたもの）を、一文字の述語にする。文字、範囲（a-z、コードポイントの順。bash 5 の globasciiranges）、
// 文字クラス（[:alpha:]）、等価クラスと照合要素（[=a=]、[.a.]、その文字として読む）、バックスラッシュで引用した文字。
function bracketMatcher(body: string): (char: string) => boolean {
  const singles = new Set<string>();
  const ranges: Array<readonly [number, number]> = [];
  const classes: Array<(char: string) => boolean> = [];
  const characters = [...body];
  let index = 0;
  const readChar = (): string | undefined => {
    const char = characters[index];
    if (char === undefined) return undefined;
    if (char === "[" && (characters[index + 1] === "=" || characters[index + 1] === ".")) {
      const kind = characters[index + 1];
      const close = characters.findIndex((value, position) => position > index + 1 && value === kind && characters[position + 1] === "]");
      if (close > index + 2) {
        const value = characters.slice(index + 2, close).join("");
        index = close + 2;
        return value;
      }
    }
    if (char === "\\" && index + 1 < characters.length) {
      index += 2;
      return characters[index - 1];
    }
    index += 1;
    return char;
  };
  while (index < characters.length) {
    if (characters[index] === "[" && characters[index + 1] === ":") {
      const close = characters.findIndex((value, position) => position > index + 1 && value === ":" && characters[position + 1] === "]");
      if (close > index + 1) {
        const name = characters.slice(index + 2, close).join("");
        // 知らない名前のクラスは、何にも一致しないものとして読む（bash も一致しない）。
        classes.push(POSIX_CLASSES[name] ?? (() => false));
        index = close + 2;
        continue;
      }
    }
    const start = readChar();
    if (start === undefined) break;
    if (characters[index] === "-" && index + 1 < characters.length) {
      index += 1;
      const end = readChar();
      if (end !== undefined && [...start].length === 1 && [...end].length === 1) {
        ranges.push([start.codePointAt(0)!, end.codePointAt(0)!]);
        continue;
      }
      singles.add(start);
      singles.add("-");
      if (end !== undefined) singles.add(end);
      continue;
    }
    singles.add(start);
  }
  return (char: string) => {
    if (singles.has(char)) return true;
    const code = char.codePointAt(0)!;
    if (ranges.some(([low, high]) => code >= low && code <= high)) return true;
    return classes.some((matches) => matches(char));
  };
}

// quotedMask の文字は字義どおり。nocase は大文字小文字を区別しない（nocaseglob）。
function compilePattern(pattern: string, quotedMask?: readonly boolean[], nocase = false): PatternToken[] {
  const tokens: PatternToken[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    const quoted = quotedMask?.[index] ?? false;
    if (!quoted && char === "*") {
      if (tokens[tokens.length - 1]?.kind !== "star") tokens.push({ kind: "star" });
      continue;
    }
    if (!quoted && char === "?") { tokens.push({ kind: "any" }); continue; }
    if (!quoted && char === "[") {
      let end = index + 1;
      if (pattern[end] === "!" || pattern[end] === "^") end += 1;
      if (pattern[end] === "]") end += 1;
      while (end < pattern.length && pattern[end] !== "]") {
        // [:alpha:] のような文字クラスの中の ] では終わらない。
        if (pattern[end] === "[" && pattern[end + 1] === ":") {
          const close = pattern.indexOf(":]", end + 2);
          if (close > 0) { end = close + 2; continue; }
        }
        end += 1;
      }
      if (end < pattern.length) {
        let body = pattern.slice(index + 1, end);
        const negate = body.startsWith("!") || body.startsWith("^");
        if (negate) body = body.slice(1);
        const inner = bracketMatcher(body);
        const matches = nocase
          ? (char: string) => inner(char) || inner(char.toLowerCase()) || inner(char.toUpperCase())
          : inner;
        tokens.push({ kind: "class", matches: negate ? (char: string) => !matches(char) : matches });
        index = end;
        continue;
      }
    }
    tokens.push({ kind: "char", char: nocase ? char.toLowerCase() : char });
  }
  return tokens;
}

// text の start から始まる長さ L の部分にパターンが一致するかを、L = 0..残りの長さについて返す。slashAware のとき * と ? と括弧は / に一致しない。
function matchLengths(tokens: readonly PatternToken[], text: string, start: number, slashAware = false, nocase = false): boolean[] {
  const count = tokens.length;
  let active = new Array<boolean>(count + 1).fill(false);
  const close = (states: boolean[]) => {
    for (let index = 0; index < count; index += 1) if (states[index] && tokens[index].kind === "star") states[index + 1] = true;
    return states;
  };
  active[0] = true;
  close(active);
  const lengths: boolean[] = [active[count]];
  for (let position = start; position < text.length; position += 1) {
    const char = text[position];
    const compared = nocase ? char.toLowerCase() : char;
    const next = new Array<boolean>(count + 1).fill(false);
    let any = false;
    for (let index = 0; index < count; index += 1) {
      if (!active[index]) continue;
      const token = tokens[index];
      if (slashAware && char === "/" && token.kind !== "char") continue;
      if (token.kind === "star") { next[index] = true; any = true; }
      else if (token.kind === "any" || (token.kind === "char" && token.char === compared) || (token.kind === "class" && token.matches(char))) { next[index + 1] = true; any = true; }
    }
    active = close(next);
    lengths.push(active[count]);
    if (!any) {
      for (let rest = position + 1; rest < text.length; rest += 1) lengths.push(false);
      break;
    }
  }
  return lengths;
}

function patternMatches(tokens: readonly PatternToken[], text: string, slashAware = false, nocase = false): boolean {
  return matchLengths(tokens, text, 0, slashAware, nocase)[text.length] === true;
}

function removePattern(value: string, pattern: string, operator: string): string {
  const tokens = compilePattern(pattern);
  if (operator === "#" || operator === "##") {
    const lengths = matchLengths(tokens, value, 0);
    const found = operator === "#" ? lengths.indexOf(true) : lengths.lastIndexOf(true);
    return found < 0 ? value : value.slice(found);
  }
  const suffixStarts = matchingSuffixStarts(tokens, value);
  if (suffixStarts.length === 0) return value;
  return value.slice(0, operator === "%" ? suffixStarts[suffixStarts.length - 1] : suffixStarts[0]);
}

// value の接尾辞のうちパターンに一致するものの開始位置（小さい順）。パターンと文字列を逆にした一回の照合で求める
// （* ? [...] と文字は向きによらないので、逆にしたパターンが逆にした文字列の接頭辞に一致することと同じ）。
// 前向きの照合と同じく UTF-16 の単位で数え、パターンの文字も同じ単位なので、逆にしても対応は崩れない。
function matchingSuffixStarts(tokens: readonly PatternToken[], value: string): number[] {
  const lengths = matchLengths([...tokens].reverse(), value.split("").reverse().join(""), 0);
  const starts: number[] = [];
  for (let length = value.length; length >= 0; length -= 1) if (lengths[length]) starts.push(value.length - length);
  return starts;
}

function replacePattern(value: string, pattern: string, replacement: string, operator: string): string {
  const tokens = compilePattern(pattern);
  const longestMatchEnd = (start: number): number => {
    const lengths = matchLengths(tokens, value, start);
    const length = lengths.lastIndexOf(true);
    return length > 0 ? start + length : -1;
  };
  if (operator === "/#") {
    const end = longestMatchEnd(0);
    return end < 0 ? value : replacement + value.slice(end);
  }
  if (operator === "/%") {
    const start = matchingSuffixStarts(tokens, value).find((candidate) => candidate < value.length);
    return start === undefined ? value : value.slice(0, start) + replacement;
  }
  let result = "";
  let index = 0;
  let replaced = false;
  while (index < value.length) {
    const end = !replaced || operator === "//" ? longestMatchEnd(index) : -1;
    if (end > index) {
      result += replacement;
      index = end;
      replaced = true;
      continue;
    }
    result += value[index];
    index += 1;
  }
  return result;
}

// パターンの照合は値の長さの二乗とパターンの長さに比例するので、上限を超えたら値の分からないものにする。
function patternWithinLimits(value: ExpValue, pattern: string): boolean {
  const texts = value.kind === "list" ? value.items : value.kind === "scalar" ? [value.text] : [];
  if (texts.some((text) => text.length > VALUE_LIMITS.patternValueLength)) return false;
  return pattern.length <= VALUE_LIMITS.patternLength;
}

function caseModify(value: string, operator: string): string {
  if (operator === "^^" || operator === "U") return value.toUpperCase();
  if (operator === ",," || operator === "L") return value.toLowerCase();
  if (operator === "^" || operator === "u") return value.slice(0, 1).toUpperCase() + value.slice(1);
  if (operator === ",") return value.slice(0, 1).toLowerCase() + value.slice(1);
  return value;
}

function mapScalar(value: ExpValue, transform: (text: string) => string): ExpValue {
  if (value.kind === "unset") return { kind: "scalar", text: transform("") };
  if (value.kind === "list") return { kind: "list", items: value.items.map((item) => containsUnknown(item) ? UNKNOWN : transform(item)), star: value.star };
  return containsUnknown(value.text) ? UNKNOWN_VALUE : { kind: "scalar", text: transform(value.text) };
}

// パラメータ展開の中の、演算子の後ろの語（:- の既定値など）を、一つの文字列の候補として求める。
function operandStrings(nodes: readonly BashNode[], context: ExpandContext): string[] {
  if (nodes.length === 0) return [""];
  return expandToStrings(nodes, context, "string");
}

// パターンの位置の語。値が一つに決まらなければ undefined。
function patternText(node: BashNode | undefined, context: ExpandContext): string | undefined {
  if (!node) return "";
  if (node.type === "regex" || node.type === "word") {
    const text = node.text;
    return /[$`]/.test(text) ? undefined : text;
  }
  const values = operandStrings([node], context);
  return values.length === 1 && !containsUnknown(values[0]) ? values[0] : undefined;
}

function childrenOf(node: BashNode): BashNode[] {
  const children: BashNode[] = [];
  for (let index = 0; index < node.childCount; index += 1) {
    const child = node.child(index);
    if (child) children.push(child);
  }
  return children;
}

function expansionValues(node: BashNode, context: ExpandContext): ExpValue[] {
  if (node.type === "command_substitution" || node.type === "process_substitution" || node.type === "arithmetic_expansion") return [UNKNOWN_VALUE];
  const children = childrenOf(node);
  if (node.type === "simple_expansion") {
    const nameNode = children.find((child) => child.type === "variable_name" || child.type === "special_variable_name");
    return nameNode ? nameValues(nameNode.text, undefined, context) : [UNKNOWN_VALUE];
  }
  // expansion の子は、開き括弧、（# か !）、名前、（演算子、語...）、閉じ括弧の順。
  let index = 1;
  let prefix: string | undefined;
  if ((children[index]?.type === "#" || children[index]?.type === "!") && children[index + 1] && ["variable_name", "special_variable_name", "subscript"].includes(children[index + 1].type)) {
    prefix = children[index].type;
    index += 1;
  }
  const nameNode = children[index];
  if (!nameNode) return [UNKNOWN_VALUE];
  let name: string;
  let subscript: string | undefined;
  if (nameNode.type === "variable_name" || nameNode.type === "special_variable_name") {
    name = nameNode.text;
  } else if (nameNode.type === "subscript") {
    const parts = childrenOf(nameNode);
    const base = parts[0];
    const indexNode = parts.find((part, position) => position > 0 && part.type !== "[" && part.type !== "]");
    if (!base) return [UNKNOWN_VALUE];
    name = base.text;
    const indexText = indexNode?.text ?? "";
    // 添字は算術式。整数と、整数の値を持つ変数（i、$i）は nameValues が解決する。それ以外は展開した値が整数なら使う。
    if (indexText === "@" || indexText === "*" || integerCandidates(indexText, context) !== undefined) subscript = indexText;
    else {
      const values = indexNode ? operandStrings([indexNode], context) : [];
      subscript = values.length === 1 && parseArithmeticInteger(values[0]) !== undefined ? values[0] : UNKNOWN;
    }
  } else {
    return [UNKNOWN_VALUE];
  }
  index += 1;
  let values = nameValues(name, subscript, context);
  if (prefix === "!") {
    const resolved: ExpValue[] = [];
    for (const value of values) {
      const target = scalarOf(value);
      if (target === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(target)) resolved.push(UNKNOWN_VALUE);
      else resolved.push(...nameValues(target, undefined, context));
    }
    values = resolved;
  }
  if (prefix === "#") {
    return values.map((value): ExpValue => {
      if (value.kind === "list") return { kind: "scalar", text: String(value.items.length) };
      const text = scalarOf(value) ?? "";
      return containsUnknown(text) ? UNKNOWN_VALUE : { kind: "scalar", text: String([...text].length) };
    });
  }
  const operatorNode = children[index];
  if (!operatorNode || operatorNode.type === "}") return values;
  const operator = operatorNode.type;
  const operands = children.slice(index + 1).filter((child) => child.type !== "}");
  // 演算子の後ろの語は、値の候補ごとに評価し直さず一度だけ評価する（入れ子の ${X:-${X:-...}} で時間が指数的に伸びないように）。
  let operandCache: string[] | undefined;
  const operandStringsOnce = () => (operandCache ??= operandStrings(operands, context));
  let patternCache: { readonly pattern: string | undefined } | undefined;
  const patternOnce = () => (patternCache ??= { pattern: patternText(operands[0], context) }).pattern;
  let replacementCache: string[] | undefined;
  const replacementsOnce = () => (replacementCache ??= operandStrings(operands.slice(1).filter((child) => child.type !== "/"), context));
  const result: ExpValue[] = [];
  for (const value of values) {
    switch (operator) {
      case ":-": case "-": case ":=": case "=": {
        const useDefault = isNullOrUnset(value, operator.startsWith(":"));
        const defaults = () => operandStringsOnce().map((text): ExpValue => ({ kind: "scalar", text }));
        if (useDefault === true) result.push(...defaults());
        else if (useDefault === false) result.push(value);
        else result.push(UNKNOWN_VALUE, ...defaults());
        break;
      }
      case ":+": case "+": {
        const empty = isNullOrUnset(value, operator.startsWith(":"));
        const alternates = () => operandStringsOnce().map((text): ExpValue => ({ kind: "scalar", text }));
        if (empty === true) result.push({ kind: "scalar", text: "" });
        else if (empty === false) result.push(...alternates());
        else result.push({ kind: "scalar", text: "" }, ...alternates());
        break;
      }
      case ":?": case "?":
        result.push(value.kind === "unset" ? UNKNOWN_VALUE : value);
        break;
      case "#": case "##": case "%": case "%%": {
        const pattern = patternOnce();
        result.push(pattern === undefined || !patternWithinLimits(value, pattern) ? UNKNOWN_VALUE : mapScalar(value, (text) => removePattern(text, pattern, operator)));
        break;
      }
      case "/": case "//": case "/#": case "/%": {
        const pattern = patternOnce();
        const replacements = replacementsOnce();
        if (pattern === undefined || !patternWithinLimits(value, pattern) || replacements.length !== 1 || containsUnknown(replacements[0])) result.push(UNKNOWN_VALUE);
        else result.push(mapScalar(value, (text) => replacePattern(text, pattern, replacements[0], operator)));
        break;
      }
      case "^": case "^^": case ",": case ",,":
        result.push(operands.length === 0 ? mapScalar(value, (text) => caseModify(text, operator)) : UNKNOWN_VALUE);
        break;
      case ":": {
        // 位置と長さは算術式。整数と、整数の値を持つ変数を解決する。
        const numbers = operands.filter((child) => child.type !== ":").map((child) => child.text);
        const offsets = numbers.length > 0 ? integerCandidates(numbers[0], context) : undefined;
        const lengths: (number | undefined)[] | undefined = numbers.length > 1 ? integerCandidates(numbers[1], context) : [undefined];
        if (!offsets || !lengths) { result.push(UNKNOWN_VALUE); break; }
        for (const offset of offsets) {
          for (const length of lengths) {
            const slice = <T>(items: readonly T[], from: number) => {
              const start = from < 0 ? Math.max(items.length + from, 0) : from;
              const end = length === undefined ? items.length : length < 0 ? items.length + length : start + length;
              return items.slice(start, Math.max(start, end));
            };
            // ${arr[@]:1} と ${@:2} は要素（位置引数）の並びを取り出す。$@ の位置は 1 から数える。
            if (value.kind === "list") result.push({ kind: "list", items: slice(value.items, name === "@" || name === "*" ? offset - 1 : offset), star: value.star });
            else result.push(mapScalar(value, (text) => slice([...text], offset).join("")));
          }
        }
        break;
      }
      case "@": {
        const transform = operands[0]?.text ?? "";
        result.push(["U", "L", "u"].includes(transform) ? mapScalar(value, (text) => caseModify(text, transform)) : UNKNOWN_VALUE);
        break;
      }
      default:
        result.push(UNKNOWN_VALUE);
    }
  }
  return result;
}

// ---- 欄の組み立て ----

// IFS の候補（分岐で複数の値がありうれば、それぞれで分けた結果を候補にする）。値が分からなければ undefined を含む。
function ifsValues(state: ShellState): (string | undefined)[] {
  return lookup(state, "IFS").candidates.map((candidate) => {
    if (candidate === null) return " \t\n";
    const text = candidate[0] ?? "";
    return containsUnknown(text) ? undefined : text;
  });
}

// 引用のない展開の結果を IFS で分ける。分け方が決まらないとき（値か IFS が分からない）は分けない。
export function splitFields(text: string, ifs: string | undefined): { pieces: string[]; leading: boolean; trailing: boolean } {
  if (ifs === undefined || ifs === "" || containsUnknown(text)) return { pieces: text === "" ? [] : [text], leading: false, trailing: false };
  const isWhite = (char: string) => (char === " " || char === "\t" || char === "\n") && ifs.includes(char);
  const isOther = (char: string) => !isWhite(char) && ifs.includes(char);
  const pieces: string[] = [];
  let current = "";
  let index = 0;
  const leading = text.length > 0 && isWhite(text[0]);
  while (index < text.length && isWhite(text[index])) index += 1;
  let pending = false;
  for (; index < text.length; index += 1) {
    const char = text[index];
    if (isOther(char)) {
      pieces.push(current);
      current = "";
      pending = true;
      while (index + 1 < text.length && isWhite(text[index + 1])) index += 1;
      continue;
    }
    if (isWhite(char)) {
      let end = index;
      while (end + 1 < text.length && isWhite(text[end + 1])) end += 1;
      if (end + 1 < text.length && isOther(text[end + 1])) { index = end; continue; }
      pieces.push(current);
      current = "";
      pending = false;
      index = end;
      continue;
    }
    current += char;
    pending = false;
  }
  const trailing = text.length > 0 && isWhite(text[text.length - 1]);
  if (current !== "" || pending) pieces.push(current);
  return { pieces, leading, trailing };
}

function cloneFields(fields: readonly FieldBuild[]): FieldBuild[] {
  return fields.map((field) => ({ chunks: [...field.chunks], hadQuoted: field.hadQuoted, length: field.length }));
}

function appendChunk(fields: FieldBuild[], text: string, quoted: boolean, marker?: number): void {
  if (fields.length === 0) fields.push({ chunks: [], hadQuoted: false, length: 0 });
  const last = fields[fields.length - 1];
  if (last.length > VALUE_LIMITS.valueLength) return;
  let piece = text;
  if (last.length + text.length > VALUE_LIMITS.valueLength) piece = text.slice(0, VALUE_LIMITS.valueLength - last.length);
  last.chunks.push(marker === undefined ? { text: piece, quoted } : { text: piece, quoted, marker });
  last.length += piece.length;
  if (quoted) last.hadQuoted = true;
  if (piece !== text) {
    last.chunks.push({ text: UNKNOWN, quoted: true });
    last.length = VALUE_LIMITS.valueLength + 1;
  }
}

function startField(fields: FieldBuild[]): void {
  fields.push({ chunks: [], hadQuoted: false, length: 0 });
}

function applyValue(fields: readonly FieldBuild[], value: ExpValue, quoted: boolean, split: boolean, ifs: string | undefined, stringId?: number): FieldBuild[] {
  const copy = cloneFields(fields);
  if (quoted) {
    if (value.kind === "list" && !value.star && value.items.length === 0 && stringId !== undefined && copy.length > 0) {
      // 要素の無い "$@" は、同じ文字列の空の引用の印を残さない（ほかの引用や文字があれば欄は残る）。
      const last = copy[copy.length - 1];
      last.chunks = last.chunks.filter((chunk) => chunk.marker !== stringId);
      last.hadQuoted = last.chunks.some((chunk) => chunk.quoted);
    } else if (value.kind === "list" && !value.star) {
      value.items.forEach((item, position) => {
        if (position > 0) startField(copy);
        appendChunk(copy, item, true);
      });
    } else if (value.kind === "list") {
      appendChunk(copy, value.items.join(ifs === undefined ? " " : ifs.slice(0, 1)), true);
    } else {
      appendChunk(copy, value.kind === "unset" ? "" : value.text, true);
    }
    return copy;
  }
  const text = value.kind === "unset" ? "" : value.kind === "scalar" ? value.text : value.items.join(" ");
  if (!split) {
    appendChunk(copy, text, false);
    return copy;
  }
  const { pieces, leading, trailing } = splitFields(text, ifs);
  if (leading && copy[copy.length - 1].chunks.length > 0) startField(copy);
  pieces.forEach((piece, position) => {
    if (position > 0) startField(copy);
    appendChunk(copy, piece, false);
  });
  if (trailing && pieces.length > 0) startField(copy);
  return copy;
}

function buildFields(atoms: readonly Atom[], context: ExpandContext, mode: ExpandMode): FieldBuild[][] {
  const split = mode === "argument";
  const results: FieldBuild[][] = [];
  for (const ifs of [...new Set(ifsValues(context.state))]) {
    let alternatives: FieldBuild[][] = [[{ chunks: [], hadQuoted: false, length: 0 }]];
    for (const atom of atoms) {
      if (atom.kind === "char") {
        for (const fields of alternatives) appendChunk(fields, atom.text, atom.quoted, atom.marker);
        continue;
      }
      if (atom.kind === "home") {
        // HOME の値（分割も glob もしない）。値が分からなければ ~ のまま残し、パスの判定でホームディレクトリとして読む。
        const homes = lookup(context.state, "HOME").candidates.map((candidate) => candidate === null || candidate.length === 0 || containsUnknown(candidate[0]) ? undefined : candidate[0]);
        alternatives = combine(alternatives, [...new Set(homes)], (fields, home) => {
          const copy = cloneFields(fields);
          appendChunk(copy, home ?? "~", home !== undefined);
          return copy;
        });
        continue;
      }
      const values = expansionValues(atom.node, context);
      alternatives = combine(alternatives, values, (fields, value) => applyValue(fields, value, atom.quoted, split, ifs, atom.stringId));
    }
    results.push(...alternatives);
  }
  return results;
}

function fieldText(field: FieldBuild): string {
  return field.chunks.map((chunk) => chunk.text).join("");
}

function hasUnquotedGlob(field: FieldBuild): boolean {
  return field.chunks.some((chunk) => !chunk.quoted && /[*?[]/.test(chunk.text));
}

// ---- パス名展開（グロブ） ----

export type GlobChar = { readonly char: string; readonly quoted: boolean };

function segmentHasGlob(segment: readonly GlobChar[]): boolean {
  return segment.some((part) => !part.quoted && (part.char === "*" || part.char === "?" || part.char === "["));
}

function segmentMatcher(segment: readonly GlobChar[], options: GlobOptions): (name: string) => boolean {
  const pattern = segment.map((part) => part.char).join("");
  const tokens = compilePattern(pattern, segment.map((part) => part.quoted), options.nocaseglob);
  const explicitDot = segment[0]?.char === ".";
  return (name: string) => {
    if (name === "." || name === "..") return false;
    if (name.startsWith(".") && !explicitDot && !options.dotglob) return false;
    return patternMatches(tokens, name, true, options.nocaseglob);
  };
}

export const DISK_FILE_SYSTEM: GlobFileSystem = {
  list: (path) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  isDirectory: (path, followLinks) => {
    try {
      return (followLinks ? statSync(path) : lstatSync(path)).isDirectory();
    } catch {
      return false;
    }
  },
  exists: (path) => {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  },
};

// 一致したパスを、書かれたとおりの接頭辞（~、/c/... など）のまま返す。一致が上限を超えたら undefined。
export function globExpand(chars: readonly GlobChar[], cwd: string, options: GlobOptions, fileSystem: GlobFileSystem = DISK_FILE_SYSTEM): string[] | undefined {
  const segments: GlobChar[][] = [[]];
  for (const part of chars) {
    if (part.char === "/") segments.push([]);
    else segments[segments.length - 1].push(part);
  }
  const first = segments.findIndex(segmentHasGlob);
  if (first < 0) return [];
  const text = (segment: readonly GlobChar[]) => segment.map((part) => part.char).join("");
  const prefixText = segments.slice(0, first).map(text).join("/");
  const baseDirectory = first === 0 ? cwd : resolveShellPath(prefixText === "" ? "/" : prefixText, cwd);
  const results: string[] = [];
  let overflow = false;
  let visits = 0;
  const add = (path: string) => {
    results.push(path);
    if (results.length > VALUE_LIMITS.globMatches) overflow = true;
  };
  const listDirectory = (path: string): string[] => {
    const names = fileSystem.list(path).sort();
    visits += names.length;
    if (visits > VALUE_LIMITS.globVisits) overflow = true;
    return overflow ? [] : names;
  };
  const isDirectory = (path: string, followLinks = true) => fileSystem.isDirectory(path, followLinks);
  const pathExists = (path: string) => fileSystem.exists(path);
  // written が null のときは相対パスの先頭（区切りを付けない）。
  const joinWritten = (written: string | null, name: string) => written === null ? name : written + "/" + name;
  const visit = (directory: string, written: string | null, index: number): void => {
    if (overflow) return;
    if (index >= segments.length) {
      add(written ?? "");
      return;
    }
    const segment = segments[index];
    const last = index === segments.length - 1;
    if (segment.length === 0) {
      if (last) add((written ?? "") + "/");
      else visit(directory, written, index + 1);
      return;
    }
    if (!segmentHasGlob(segment)) {
      const name = text(segment);
      const path = join(directory, name);
      if (last ? pathExists(path) : isDirectory(path)) visit(path, joinWritten(written, name), index + 1);
      return;
    }
    if (options.globstar && segment.length === 2 && segment.every((part) => part.char === "*" && !part.quoted)) {
      // ** は 0 個以上のディレクトリに一致する。ディレクトリへのリンクはたどらない。
      if (!last) visit(directory, written, index + 1);
      const descend = (current: string, currentWritten: string | null): void => {
        for (const name of listDirectory(current)) {
          if (overflow) return;
          if (name.startsWith(".") && !options.dotglob) continue;
          const path = join(current, name);
          const nextWritten = joinWritten(currentWritten, name);
          if (last) add(nextWritten);
          if (isDirectory(path, false)) {
            if (!last) visit(path, nextWritten, index + 1);
            descend(path, nextWritten);
          }
        }
      };
      descend(directory, written);
      return;
    }
    const matches = segmentMatcher(segment, options);
    for (const name of listDirectory(directory)) {
      if (overflow) return;
      if (!matches(name)) continue;
      const path = join(directory, name);
      if (!last && !isDirectory(path)) continue;
      visit(path, joinWritten(written, name), index + 1);
    }
  };
  visit(baseDirectory, first === 0 ? null : prefixText, first);
  if (overflow) return undefined;
  return [...new Set(results)].sort();
}

function globChars(field: FieldBuild): GlobChar[] {
  const chars: GlobChar[] = [];
  for (const chunk of field.chunks) for (const char of chunk.text) chars.push({ char, quoted: chunk.quoted });
  return chars;
}

function finishFields(fields: readonly FieldBuild[], context: ExpandContext, mode: ExpandMode): string[] {
  const kept = fields.filter((field) => field.hadQuoted || field.chunks.some((chunk) => chunk.text !== ""));
  const canGlob = context.readFileSystem && !context.state.glob.noglob;
  if (mode !== "argument") {
    const joined = fields.map(fieldText).join(" ");
    if (mode === "redirect" && canGlob && kept.length === 1 && hasUnquotedGlob(kept[0]) && !containsUnknown(joined)) {
      const matches = globExpand(globChars(kept[0]), context.cwd, context.state.glob, context.fileSystem);
      if (matches && matches.length === 1) return [matches[0]];
    }
    return [joined];
  }
  const result: string[] = [];
  for (const field of kept) {
    const value = fieldText(field);
    if (!canGlob || !hasUnquotedGlob(field) || containsUnknown(value)) {
      result.push(value);
      continue;
    }
    const matches = globExpand(globChars(field), context.cwd, context.state.glob, context.fileSystem);
    if (matches === undefined) result.push(value + UNKNOWN);
    else if (matches.length > 0) result.push(...matches);
    else if (!context.state.glob.nullglob) result.push(value);
  }
  return result;
}

function dedupeAlternatives(alternatives: readonly (readonly string[])[]): (readonly string[])[] {
  const seen = new Map<string, readonly string[]>();
  for (const fields of alternatives) seen.set(JSON.stringify(fields), fields);
  return [...seen.values()];
}

// 欄の並びの候補を、語の順に連結する。どの語も候補の数が同じなら同じ番号どうしを（同じ変数の値から作られたものとして）つなぐ。
export function concatAlternatives(groups: readonly (readonly (readonly string[])[])[]): (readonly string[])[] {
  if (groups.length === 0) return [[]];
  if (groups.every((group) => group.length === groups[0].length)) {
    return dedupeAlternatives(groups[0].map((_, index) => groups.flatMap((group) => [...group[index]])));
  }
  let result: (readonly string[])[] = [[]];
  for (const group of groups) result = combine(result, group, (prefix, fields) => [...prefix, ...fields]);
  return dedupeAlternatives(result);
}

// 隣り合う節点（間に空白のない節点）でできた一つの語を展開する。
// leadingText は語の前にある引用した空白（\ と空白）。tree-sitter は語の先頭のこれを節点に含めない。
export function expandWordNodes(nodes: readonly BashNode[], context: ExpandContext, mode: ExpandMode, leadingText = ""): ExpandedWord {
  const leading: Atom[] = [];
  pushWordText(leadingText, leading);
  const atoms = markTilde([...leading, ...atomsOfWord(nodes)], mode);
  const pureExpansion = atoms.length === 1 && atoms[0].kind === "exp" && !atoms[0].quoted;
  const budget = { count: 0, partial: [] as Atom[][] };
  const expanded = mode === "argument" ? braceExpand(atoms, budget) : [atoms];
  // ブレース展開の結果が上限を超えたら、上限までの結果を判定し、残りは値の分からない欄にする。
  const overflow = expanded === undefined;
  const braced = expanded ?? budget.partial.slice(0, VALUE_LIMITS.braceResults);
  const groups = braced.map((variant) => dedupeAlternatives(buildFields(variant, context, mode).map((fields) => finishFields(fields, context, mode))));
  if (overflow) groups.push([[UNKNOWN]]);
  const alternatives = concatAlternatives(groups);
  const pureUnknown = pureExpansion && alternatives.every((fields) => fields.length > 0 && fields.every(containsUnknown));
  return { alternatives, pureUnknown, overflow };
}

// 一つの文字列の候補として展開する（代入の値、ヒアドキュメントの本文、演算子の後ろの語）。
export function expandToStrings(nodes: readonly BashNode[], context: ExpandContext, mode: Exclude<ExpandMode, "argument"> = "string", leadingText = ""): string[] {
  return [...new Set(expandWordNodes(nodes, context, mode, leadingText).alternatives.map((fields) => fields.join(" ")))];
}

// := と = の展開（値が空か未設定なら右辺を代入する）を、語を評価する前に状態へ反映する。
// evaluation はその語を評価するときの状態（同じ語の中で代入の前後どちらの値も現れうるので、元の候補と右辺の候補の和）、
// after は後続のコマンドへ渡す状態（代入後の候補）。置換の中は見ない（置換はサブシェルで、代入は外に残らない）。
// 別の展開の演算子の後ろの語（${A:-${B:=x}} の ${B:=x}）の中の := は、外側の展開がその語を使うときだけ評価されるので、
// 代入した値と元の値の両方を後続の候補にする。
export function applyAssignDefaults(nodes: readonly BashNode[], context: ExpandContext): { evaluation: ShellState; after: ShellState } {
  let evaluation = context.state;
  let after = context.state;
  const stack: Array<{ node: BashNode; nested: boolean }> = [...nodes].reverse().map((node) => ({ node, nested: false }));
  while (stack.length > 0) {
    const { node, nested } = stack.pop()!;
    if (node.type === "command_substitution" || node.type === "process_substitution") continue;
    if (node.type === "expansion") {
      const children = childrenOf(node);
      const nameNode = children[1];
      const operator = children[2]?.type;
      if (nameNode?.type === "variable_name" && (operator === ":=" || operator === "=")) {
        const operands = children.slice(3).filter((child) => child.type !== "}");
        const values = operandStrings(operands, { ...context, state: after });
        const current = lookup(after, nameNode.text);
        const replaced: VarCandidate[] = [];
        for (const candidate of current.candidates) {
          const text = candidate === null ? undefined : candidate[0] ?? "";
          if (text !== undefined && containsUnknown(text)) replaced.push(candidate, ...values.map((value) => [value]));
          else if (text === undefined || (operator === ":=" && text === "")) replaced.push(...values.map((value) => [value]));
          else replaced.push(candidate);
        }
        after = assign(after, nameNode.text, nested ? [...current.candidates, ...replaced] : replaced, current.exported);
        evaluation = assign(evaluation, nameNode.text, [...lookup(evaluation, nameNode.text).candidates, ...replaced], current.exported);
      }
    }
    // 展開の演算子より後ろの子（演算子の語）は、入れ子として歩く。
    const operatorAt = node.type === "expansion" ? 2 : node.childCount;
    for (let index = node.childCount - 1; index >= 0; index -= 1) {
      const child = node.child(index);
      if (child) stack.push({ node: child, nested: nested || index > operatorAt });
    }
  }
  return { evaluation, after };
}

// ヒアドキュメントの本文（区切りを引用していないもの）を、二重引用符の中と同じ規則で展開するために、
// 二重引用符の文字列として解析できるテキストへ置き換える。
// ヒアドキュメントでは " は特別でなく、\ は $ ` \ と改行の前でだけエスケープになる。
export function heredocAsDoubleQuoted(body: string): string {
  let result = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    const next = body[index + 1];
    if (char === "\\" && next !== undefined && "$`\\\n".includes(next)) {
      result += char + next;
      index += 1;
      continue;
    }
    if (char === "\\" && next === '"') {
      result += "\\\\\\\"";
      index += 1;
      continue;
    }
    if (char === '"') {
      result += "\\\"";
      continue;
    }
    result += char;
  }
  return result;
}
