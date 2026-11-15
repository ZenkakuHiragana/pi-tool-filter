import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { BashNode, CommandParts, FilterConfig, PathRole } from "./types.ts";
import { findCommandNodes } from "./parser.ts";
import { TOOL_SPECS } from "./tool-specs.ts";
import type { ToolSpec, TargetSelector } from "./tool-specs.ts";
import type { Binding, ShellEnvironment } from "./shell-value.ts";
import { UNKNOWN, containsUnknown } from "./shell-value.ts";
import {
  block,
  globToRegExp,
  isStaticPathValue,
  matchesCommandGlob,
  resolveShellPath,
  UNBOUNDED_WRITE,
} from "./path-policy.ts";

function normalizeCommand(command: string): string {
  return command.replace(/\\\r?\n/g, "").replace(/\s+/g, " ").trim();
}

export function commandValues(command: string): string[] {
  const trimmed = command.trim();
  const normalized = normalizeCommand(command);
  return normalized === trimmed ? [normalized] : [trimmed, normalized];
}

// コマンド Glob のリテラル空白は引数の区切りを表す。
// 引用符やエスケープで一つの引数に含まれる空白は、照合の前に制御文字 U+0001 へ置き換え、区切りとして一致させない。
const QUOTED_WHITESPACE = "\u0001";

// 引用符内の空白とエスケープされた空白を QUOTED_WHITESPACE へ置き換える。照合値と Glob の両方へ同じ規則で適用する。
// 引用符の外のエスケープ改行は行継続なので置き換えない。
export function maskQuotedWhitespace(text: string): string {
  let result = "";
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (quote !== "'" && char === "\\" && next !== undefined) {
      const escapedWhitespace = quote === '"' ? /\s/.test(next) : next === " " || next === "\t";
      result += char + (escapedWhitespace ? QUOTED_WHITESPACE : next);
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      result += /\s/.test(char) ? QUOTED_WHITESPACE : char;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    result += char;
  }
  return result;
}

// コマンド節点の原文から、引用符内の空白を置き換えた照合値を作る。
export function maskedCommandValues(command: string): string[] {
  return commandValues(command).map(maskQuotedWhitespace);
}

// 解析済みの引数列から照合値を作る。各引数の内部の空白は区切りとして扱わない。
export function argvCommandValues(parts: CommandParts): string[] {
  return [[parts.name, ...parts.args].map((value) => value.replace(/\s/g, QUOTED_WHITESPACE)).join(" ")];
}

// コマンドの名前（ディレクトリと、Windows の実行ファイルの .exe を除き、小文字にしたもの）。bash.exe や python.exe も bash や python として読む。
export function commandBasename(command: string): string {
  const normalized = command.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase().replace(/\.exe$/, "");
}

// パスのオペランド。- で始まる語はオプションとして除く。-- の後の語は、- で始まってもオペランドとして扱う。
// chmod の - や + で始まる語はモード（-w、+x）なので、-- の後でも除く。
export function shellPathArguments(args: readonly string[], commandName: string): string[] {
  const operands: string[] = [];
  let options = true;
  for (const value of args) {
    if (options && value === "--") {
      options = false;
      continue;
    }
    if (!isStaticPathValue(value)) continue;
    const mode = commandName === "chmod" && (value.startsWith("-") || value.startsWith("+"));
    if (mode || (options && value.startsWith("-"))) continue;
    operands.push(value);
  }
  return operands;
}

export function redirectOperator(text: string): string | undefined {
  return text.match(/^\d*(?:<<<|<<|<&|>&|&>>|&>|<>|>>|>\||>|<)/)?.[0]?.replace(/^\d+/, "");
}

// >& の後の語が数字（ファイル記述子。後ろに - が付く移動の形を含む）や - でなく、>& の前にファイル記述子がないとき、
// bash は標準出力と標準エラーをその名前のファイルへ書き込む（&> と同じ）。
export function duplicationWritesFile(descriptorGiven: boolean, destination: string): boolean {
  return !descriptorGiven && !/^(?:\d+-?|-)$/.test(destination);
}

export function redirectRoles(operator: string | undefined): PathRole[] {
  if (operator === "<") return ["read"];
  if (operator === "<>") return ["read", "write"];
  if ([">", ">>", ">|", "&>", "&>>"].includes(operator ?? "")) return ["write"];
  return [];
}

// リダイレクトが付くコマンド（その開始位置）。コマンドの中ならそのコマンド、redirected_statement なら本体の最後のコマンド。
export function redirectOwnerStart(node: BashNode): number | undefined {
  let ancestor = node.parent;
  while (ancestor) {
    if (ancestor.type === "command") return ancestor.startIndex;
    if (ancestor.type === "redirected_statement") {
      const body = ancestor.childForFieldName?.("body");
      const commands = body ? findCommandNodes(body).sort((left, right) => right.startIndex - left.startIndex) : [];
      return commands[0]?.startIndex;
    }
    ancestor = ancestor.parent;
  }
  return undefined;
}

const FIND_GLOBAL_OPTIONS = new Set([
  "-h",
  "-l",
  "-p",
  "-xdev",
  "-mount",
  "-depth",
  "-d",
  "-ignore_readdir_race",
  "-noignore_readdir_race",
]);
function findStartPaths(args: readonly string[]): string[] {
  const paths: string[] = [];
  for (const value of args) {
    const lower = value.toLowerCase();
    if (FIND_GLOBAL_OPTIONS.has(lower)) continue;
    if (value === "--") continue;
    if (value.startsWith("-") || value === "!" || value === "(") break;
    if (isStaticPathValue(value)) paths.push(value);
  }
  return paths.length > 0 ? paths : ["."];
}

// オプションを getopt の規則で一度だけ読んだ結果。位置引数、旗（現れたオプション）、値付きオプションの値（現れた順）。
export type ParsedOptions = {
  readonly positionals: string[];
  readonly forwarded: string[] | undefined;
  readonly flags: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, string[]>;
  // 値付きオプションと値の組を、現れた順に（オプションの名前をまたいだ順序が要るとき。tar -C と --directory）。
  readonly ordered: ReadonlyArray<readonly [string, string]>;
  // 位置引数ごとの、それより前に現れた ordered の数（tar の -C がどのオペランドより前かを決める）。
  readonly positionalOrder: readonly number[];
};

// -- の後は、forward なら転送の引数、そうでなければ位置引数。- 単独と - で始まらない語は位置引数。
// --name=値 は値と旗、宣言した --name は次の語を値に取る。単一の - で始まる語は、宣言した値付きオプションと完全に一致すればそれ、
// そうでなければ短いオプションの塊として左から 1 文字ずつ旗にし、値付きの文字が来たら残り（無ければ次の語）をその値にする。
// switchStyle（7z のスイッチ）では塊に分けず語全体を旗にする。
export function parseOptions(args: readonly string[], valueOptions: readonly string[], options: { forward?: boolean; switchStyle?: boolean } = {}): ParsedOptions {
  const valueSet = new Set(valueOptions);
  const positionals: string[] = [];
  let forwarded: string[] | undefined;
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  const ordered: Array<readonly [string, string]> = [];
  const positionalOrder: number[] = [];
  const addPositional = (...values: string[]) => {
    for (const value of values) {
      positionals.push(value);
      positionalOrder.push(ordered.length);
    }
  };
  const addValue = (name: string, value: string | undefined) => {
    if (value === undefined) return;
    values.set(name, [...(values.get(name) ?? []), value]);
    ordered.push([name, value]);
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      const rest = args.slice(index + 1);
      if (options.forward) forwarded = rest;
      else addPositional(...rest);
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      addPositional(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const at = arg.indexOf("=");
      if (at > 0) {
        flags.add(arg.slice(0, at));
        addValue(arg.slice(0, at), arg.slice(at + 1));
        continue;
      }
      flags.add(arg);
      if (valueSet.has(arg)) {
        addValue(arg, args[index + 1]);
        index += 1;
      }
      continue;
    }
    if (valueSet.has(arg)) {
      flags.add(arg);
      addValue(arg, args[index + 1]);
      index += 1;
      continue;
    }
    if (options.switchStyle) {
      flags.add(arg);
      continue;
    }
    for (let at = 1; at < arg.length; at += 1) {
      const option = "-" + arg[at];
      flags.add(option);
      if (!valueSet.has(option)) continue;
      const rest = arg.slice(at + 1);
      if (rest !== "") addValue(option, rest);
      else {
        addValue(option, args[index + 1]);
        index += 1;
      }
      break;
    }
  }
  return { positionals, forwarded, flags, values, ordered, positionalOrder };
}

type MatchedSpec = { spec: ToolSpec; parsed: ParsedOptions; positionals: string[]; positionalOrder: readonly number[] };

// 仕様テーブル（tool-specs.ts）に従って、コマンドの代表的な使い方の読み書き先を決める。
// 仕様に一致しなければ既存の bashPathRoles（cp / mv / find / cd / cat / rm / mkdir / touch /
// chmod / chown）へフォールバックする。仕様は「どこに書くか」の解釈だけを提供し、
// 方針（allow / deny / outsideDefault）は path-policy が所有する。
function matchToolSpec(parts: CommandParts): MatchedSpec | undefined {
  const name = commandBasename(parts.name).replace(/\.exe$/i, "");
  for (const spec of TOOL_SPECS) {
    if (spec.command[0] !== name) continue;
    const tokens = spec.command.slice(1);
    const parsed = parseSpecOptions(parts, spec);
    if (!tokens.every((token, index) => parsed.positionals[index] === token)) continue;
    if (!(spec.flags ?? []).every((flag) => parsed.flags.has(flag))) continue;
    return { spec, parsed, positionals: parsed.positionals.slice(tokens.length), positionalOrder: parsed.positionalOrder.slice(tokens.length) };
  }
  return undefined;
}

// 仕様の項目の宣言でオプションを読む。tar の伝統形（tar cf out.tar dir）は、最初の引数の塊の文字を旗に、
// 塊の文字が取る値（f の値の書庫など）をその文字のオプションの値に加え、塊と値を位置引数から除く。
function parseSpecOptions(parts: CommandParts, spec: ToolSpec): ParsedOptions {
  const valueOptions = spec.valueOptions ?? [];
  if (spec.command[0] !== "tar") return parseOptions(parts.args, valueOptions, { forward: spec.forward !== undefined, switchStyle: spec.switchStyle === true });
  const cluster = tarTraditionalCluster(parts.args);
  const traditional = tarTraditionalValues(parts.args);
  const parsed = parseOptions(cluster ? parts.args.slice(1 + traditional.length) : parts.args, valueOptions);
  if (!cluster) return parsed;
  const flags = new Set(parsed.flags);
  const values = new Map(parsed.values);
  for (const letter of cluster) flags.add("-" + letter);
  for (const [letter, value] of traditional) values.set("-" + letter, [value, ...(values.get("-" + letter) ?? [])]);
  // 塊の値（tar cCf DIR ... の DIR）は、どのオペランドより前に現れたものとして並べる。
  const leading = traditional.map(([letter, value]) => ["-" + letter, value] as const);
  return { ...parsed, flags, values, ordered: [...leading, ...parsed.ordered], positionalOrder: parsed.positionalOrder.map((count) => count + leading.length) };
}

// tar の伝統形の、最初の引数の塊（c x t r u A のどれかを含む英字だけの語）。GNU tar の古い書き方は最初の引数に限る。
const TAR_TRADITIONAL_VALUE_LETTERS = "fbCTXKLNVg";
function tarTraditionalCluster(args: readonly string[]): string | undefined {
  const first = args[0];
  return first !== undefined && /^[A-Za-z]+$/.test(first) && /[ctxruA]/.test(first) ? first : undefined;
}

// 伝統形の塊の、値を取る文字と、その値（塊の後ろの語を順に消費する）。
function tarTraditionalValues(args: readonly string[]): Array<readonly [string, string]> {
  const cluster = tarTraditionalCluster(args);
  if (!cluster) return [];
  const values: Array<readonly [string, string]> = [];
  let next = 1;
  for (const letter of cluster) {
    if (!TAR_TRADITIONAL_VALUE_LETTERS.includes(letter)) continue;
    if (next >= args.length) break;
    values.push([letter, args[next]]);
    next += 1;
  }
  return values;
}

// 7z の -oDIR のように、スイッチの名前に値をつなげて書く形の値。
function attachedSwitchValue(args: readonly string[], option: string): string | undefined {
  for (const arg of args) if (arg.startsWith(option) && arg.length > option.length) return arg.slice(option.length).replace(/^=/, "");
  return undefined;
}

// git -C <dir> は実行ディレクトリを変える。positional / option の相対パスは
// このディレクトリを基準に解決する必要がある（境界外 -C のバイパスを防ぐ）。
function gitWorkingDirectory(parts: CommandParts, cwd: string): string {
  let dir = cwd;
  for (let index = 0; index < parts.args.length; index += 1) {
    const arg = parts.args[index];
    let value: string | undefined;
    if (arg === "-C") value = parts.args[index + 1];
    else if (arg.startsWith("-C=")) value = arg.slice(3);
    else if (arg.startsWith("-C") && arg.length > 2) value = arg.slice(2); // -C<path>（添付形）
    if (value !== undefined && isStaticPathValue(value)) dir = resolveShellPath(value, dir);
  }
  return dir;
}

function commandWorkingDirectory(parts: CommandParts, cwd: string): string {
  return commandBasename(parts.name).replace(/\.exe$/i, "") === "git" ? gitWorkingDirectory(parts, cwd) : cwd;
}

// tar の伝統形モード（第一の非オプション位置引数が英字クラスタ: xf / xvf / cf / tf）。
// 値付きオプション（-C <dir> 等）はその値も位置引数として数えないようスキップする。
// モードの判定は、伝統形を最初の引数に限らず広く読む（tar -C dir xf のような形もモードとして読み、書き込み先を判定する）。
// 位置引数から塊と書庫を除くのは、最初の引数の塊だけ（parseSpecOptions）。
function tarTraditionalMode(parts: CommandParts, valueOptions: readonly string[] | undefined): string {
  const valueSet = new Set(valueOptions ?? []);
  for (let index = 0; index < parts.args.length; index += 1) {
    const arg = parts.args[index];
    if (arg === "--") continue;
    if (arg.startsWith("-")) {
      if (valueSet.has(arg) && !arg.includes("=")) index += 1;
      continue;
    }
    if (/^[a-zA-Z]+$/.test(arg)) return arg.toLowerCase();
    return "";
  }
  return "";
}

// モードフラグ判定。読んだ旗のどれかがあるか。tar は伝統形（tar xf 等）の英字クラスタもモードとして認識する。
function hasModeFlag(matched: MatchedSpec, parts: CommandParts, flags: readonly string[]): boolean {
  if (flags.some((flag) => matched.parsed.flags.has(flag))) return true;
  if (matched.spec.command[0] === "tar") {
    const mode = tarTraditionalMode(parts, matched.spec.valueOptions);
    for (const flag of flags) {
      if (/^-[a-zA-Z]$/.test(flag) && mode.includes(flag[1])) return true;
    }
  }
  return false;
}

// 値付きオプションの値。同じオプションを繰り返したときは、すべての値（git clone --reference A --reference B、tar -C A x -C B y）。
function selectorOptionValues(matched: MatchedSpec, parts: CommandParts, option: string, attached: boolean): string[] {
  if (attached) {
    const value = attachedSwitchValue(parts.args, option);
    return value === undefined ? [] : [value];
  }
  return matched.parsed.values.get(option) ?? [];
}

// セレクタを解決して絶対パスを返す。positional-range は複数パスを返す。
// option-by-mode は role（write / read）でモード条件を判定する。
// Bash のコマンドの引数なので、/tmp は Git Bash の TEMP として解決する。
function resolveSelectorPaths(selector: TargetSelector, parts: CommandParts, matched: MatchedSpec, execCwd: string, role: "write" | "read"): string[] {
  if (selector.kind === "option-by-mode") {
    const modeFlags = role === "write" ? selector.writeWhen : selector.readWhen;
    if (!hasModeFlag(matched, parts, modeFlags)) return [];
    return selectorOptionValues(matched, parts, selector.option, false).filter(isStaticPathValue).map((value) => resolveShellPath(value, execCwd));
  }
  if (!selectorApplies(selector, parts, matched)) return [];
  if (selector.kind === "cwd") return [execCwd];
  if (selector.kind === "positional") {
    const value = matched.positionals[selector.index];
    return value !== undefined && isStaticPathValue(value) ? [resolveShellPath(value, execCwd)] : [];
  }
  if (selector.kind === "positional-range") {
    // alsoRelativeTo のオプション（tar -C）は、それより後のオペランドの基準を変える。オペランドごとに、前に現れた -C を順に解決した基準から解決する。
    // 前の -C の値が分からなければ、そのオペランドの場所も分からないので判定しない。
    const relativeTo = selector.alsoRelativeTo ?? [];
    const baseBefore = (count: number): string | undefined => {
      let base = execCwd;
      for (const [option, value] of matched.parsed.ordered.slice(0, count)) {
        if (!relativeTo.includes(option)) continue;
        if (!isStaticPathValue(value)) return undefined;
        base = resolveShellPath(value, base);
      }
      return base;
    };
    const paths: string[] = [];
    for (let index = selector.start; index < matched.positionals.length; index += 1) {
      const value = matched.positionals[index];
      const base = baseBefore(matched.positionalOrder[index] ?? 0);
      if (base !== undefined && isStaticPathValue(value)) paths.push(resolveShellPath(value, base));
    }
    return paths;
  }
  if (selector.kind === "option") {
    return selectorOptionValues(matched, parts, selector.option, selector.attached === true).filter(isStaticPathValue).map((value) => resolveShellPath(value, execCwd));
  }
  // 型検査をしない実行（npm test）でも、宣言に新しい種類を足して分岐を忘れたことが分かるよう、例外にする（検査は拒否になる）。
  const unhandled: never = selector;
  throw new Error("解決しないセレクタの種類: " + JSON.stringify(unhandled));
}

function selectorApplies(selector: TargetSelector, parts: CommandParts, matched: MatchedSpec): boolean {
  if (selector.whenFlags && !hasModeFlag(matched, parts, selector.whenFlags)) return false;
  if ("whenAlsoFlags" in selector && selector.whenAlsoFlags && !hasModeFlag(matched, parts, selector.whenAlsoFlags)) return false;
  if (selector.whenNotFlags && hasModeFlag(matched, parts, selector.whenNotFlags)) return false;
  return true;
}

// 書き込み先を解決する。明示（positional / option / option-by-mode(write) / positional-range）が1件でもあればそれだけを使い、
// 無ければ cwd を既定の出力先とする（明示 dir と cwd を二重に判定しない）。
function resolveWriteTargets(matched: MatchedSpec, parts: CommandParts, execCwd: string): string[] {
  const explicit: string[] = [];
  let cwdFallback = false;
  for (const selector of matched.spec.writes ?? []) {
    const paths = resolveSelectorPaths(selector, parts, matched, execCwd, "write");
    if (selector.kind === "cwd") {
      if (paths.length > 0) cwdFallback = true;
    } else if (paths.length > 0) {
      explicit.push(...paths);
    }
  }
  return explicit.length > 0 ? explicit : cwdFallback ? [execCwd] : [];
}

function resolveReadTargets(matched: MatchedSpec, parts: CommandParts, execCwd: string): string[] {
  const results: string[] = [];
  for (const selector of matched.spec.reads ?? []) {
    results.push(...resolveSelectorPaths(selector, parts, matched, execCwd, "read"));
  }
  return results;
}

function buildForwardTarget(forward: NonNullable<ToolSpec["forward"]>, forwarded: readonly string[], positionals: readonly string[]): CommandParts {
  return { name: forward.target[0], args: [...forward.target.slice(1), ...forwarded, ...positionals] };
}

// gzip などの圧縮・展開コマンドが書くファイル。出力は入力に接尾辞を足したもの（展開では除いたもの）で、
// gzip・bzip2・xz は入力を消す（-k / --keep で残す）。-c / --stdout、-t / --test、-l / --list では書かない。-o の値（zstd、lz4）にも書く。
const COMPRESSORS = new Map<string, { suffix: string; removesInput: boolean; decompress: boolean; stdout: boolean }>([
  ["gzip", { suffix: ".gz", removesInput: true, decompress: false, stdout: false }],
  ["gunzip", { suffix: ".gz", removesInput: true, decompress: true, stdout: false }],
  ["bzip2", { suffix: ".bz2", removesInput: true, decompress: false, stdout: false }],
  ["bunzip2", { suffix: ".bz2", removesInput: true, decompress: true, stdout: false }],
  ["xz", { suffix: ".xz", removesInput: true, decompress: false, stdout: false }],
  ["unxz", { suffix: ".xz", removesInput: true, decompress: true, stdout: false }],
  ["zstd", { suffix: ".zst", removesInput: false, decompress: false, stdout: false }],
  ["unzstd", { suffix: ".zst", removesInput: false, decompress: true, stdout: false }],
  ["lz4", { suffix: ".lz4", removesInput: false, decompress: false, stdout: false }],
  ...["zcat", "bzcat", "xzcat", "zstdcat"].map((name) => [name, { suffix: "", removesInput: false, decompress: true, stdout: true }] as const),
]);
// gzip などの圧縮・展開コマンドが書くファイル。出力は入力に接尾辞を足したもの（展開では除いたもの）で、
// gzip・bzip2・xz は入力を消す（-k / --keep で残す）。-c / --stdout、-t / --test、-l / --list では書かない。-o の値（zstd、lz4）にも書く。
// オプションは仕様表の宣言（COMPRESS_VALUE_OPTIONS）で読んだもの（parsed）を使う。
function compressionWrites(parts: CommandParts, parsed: ParsedOptions, operands: readonly string[], cwd: string): Array<[string, PathRole]> {
  const tool = COMPRESSORS.get(commandBasename(parts.name));
  if (!tool || tool.stdout) return [];
  const flag = (...names: string[]) => names.some((name) => parsed.flags.has(name));
  const writes: string[] = [...(parsed.values.get("-o") ?? [])];
  if (!flag("-c", "--stdout", "--to-stdout", "-t", "--test", "-l", "--list")) {
    const decompress = tool.decompress || flag("-d", "--decompress", "--uncompress");
    const suffix = parsed.ordered.filter(([option]) => option === "-S" || option === "--suffix").at(-1)?.[1] ?? tool.suffix;
    const removes = (tool.removesInput && !flag("-k", "--keep")) || flag("--rm");
    for (const operand of operands) {
      if (operand === "-" || !isStaticPathValue(operand)) continue;
      if (removes) writes.push(operand);
      if (!decompress) writes.push(operand + suffix);
      else if (operand.toLowerCase().endsWith(suffix.toLowerCase())) writes.push(operand.slice(0, operand.length - suffix.length));
      else writes.push(operand);
    }
  }
  return writes.filter(isStaticPathValue).map((value) => [resolveShellPath(value, cwd), "write"]);
}


// cp・mv・ln の値を取るオプション（-t DIR、-S 接尾辞。-rt DIR や -tDIR のような結合形も parseOptions が読む）。
const COPY_VALUE_OPTIONS = ["-t", "--target-directory", "-S", "--suffix"] as const;

// 仕様表に無いコマンドの、値を取るオプション（再帰とファイル名の一覧の判定で、オプションを読むために使う）。
const EXTRA_VALUE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  cp: COPY_VALUE_OPTIONS,
};

// コマンドのオプションを一度読んだ結果。仕様表に一致すればその宣言で、無ければ EXTRA_VALUE_OPTIONS や転送コマンドの宣言で読む。
function commandOptions(parts: CommandParts): ParsedOptions {
  const matched = matchToolSpec(parts);
  if (matched) return matched.parsed;
  const name = commandBasename(parts.name);
  const valueOptions = name === "scp" ? [...SCP_VALUE_OPTIONS] : name === "rsync" ? [...RSYNC_VALUE_OPTIONS] : EXTRA_VALUE_OPTIONS[name] ?? [];
  return parseOptions(parts.args, valueOptions);
}

// tar がディレクトリの中も読むか。--no-recursion と --recursion は位置で効くが、--recursion があれば読むものとして扱う（多めに判定する）。
function tarRecurses(options: ParsedOptions): boolean {
  return !options.flags.has("--no-recursion") || options.flags.has("--recursion");
}

// tar -T の一覧の名前を再帰的に読むか。
export function listEntriesRecurse(parts: CommandParts): boolean {
  return commandBasename(parts.name) === "tar" && tarRecurses(commandOptions(parts));
}

// 再帰的に読むディレクトリ（中のファイルをすべて読む）。commandPathRoles の読み取り先のうち、再帰の指定があるコマンドのもの。
// grep -r と rg はオペランドが無ければ作業ディレクトリ。rg は . で始まる名前を読まない（--hidden や -uu のときは読む）。
export function recursiveReadRoots(parts: CommandParts, cwd: string): { roots: string[]; skipHidden: boolean } {
  const name = commandBasename(parts.name);
  const options = commandOptions(parts);
  const flag = (...names: string[]) => names.some((option) => options.flags.has(option));
  const reads = () => commandPathRoles(parts, cwd).filter(([, role]) => role === "read").map(([value]) => value);
  const none = { roots: [], skipHidden: false };
  if (name === "grep" || name === "egrep" || name === "fgrep") {
    const directories = [...(options.values.get("-d") ?? []), ...(options.values.get("--directories") ?? [])];
    if (!flag("-r", "-R", "--recursive", "--dereference-recursive") && !directories.includes("recurse")) return none;
    const roots = reads();
    return { roots: roots.length > 0 ? roots : [cwd], skipHidden: false };
  }
  if (name === "rg") {
    const roots = reads();
    // -uu（-u を二つ）を付けると . で始まる名前も読む。-u の数は数えず、-u があれば読むものとして扱う（多めに判定する）。
    return { roots: roots.length > 0 ? roots : [cwd], skipHidden: !flag("--hidden", "--no-ignore-hidden", "--unrestricted", "-u") };
  }
  const recursive =
    name === "cp" ? flag("-r", "-R", "-a", "--recursive", "--archive")
    : name === "tar" ? tarRecurses(options)
    : name === "zip" ? flag("-r", "--recurse-paths")
    : name === "7z" || name === "7za" ? true
    : name === "scp" ? flag("-r")
    : name === "rsync" ? flag("-r", "-a", "--recursive", "--archive")
    : name === "diff" ? flag("-r", "--recursive")
    : false;
  return recursive ? { roots: reads(), skipHidden: false } : none;
}

// ファイル名の一覧を読むオプション（wc・du・sort の --files0-from は NUL 区切り、tar の -T / --files-from（--null なら NUL 区切り）と rsync の --files-from は改行区切り）。
// 一覧のファイル（- は標準入力）と区切りと、一覧の名前を読む基準のディレクトリ（tar では、それより前の -C / --directory を順にたどったもの）。
// オプションは commandOptions で一度読んだ結果（値の結合形や tar の伝統形を含む）の現れた順を使う。
export function fileListOptions(parts: CommandParts): Array<{ file: string; separator: string; directories: readonly string[] }> {
  const name = commandBasename(parts.name);
  const options = commandOptions(parts);
  const listOptions = name === "wc" || name === "du" || name === "sort" ? ["--files0-from"] : name === "tar" ? ["-T", "--files-from"] : name === "rsync" ? ["--files-from"] : [];
  const separator = name === "tar" && !options.flags.has("--null") ? "\n" : name === "rsync" ? "\n" : "\u0000";
  const lists: Array<{ file: string; separator: string; directories: readonly string[] }> = [];
  const directories: string[] = [];
  // rsync の一覧の名前は、コピー元（最初の位置引数）から読む。
  if (name === "rsync" && options.positionals.length > 1) directories.push(options.positionals[0]);
  for (const [option, value] of options.ordered) {
    if (name === "tar" && (option === "-C" || option === "--directory")) directories.push(value);
    if (listOptions.includes(option)) lists.push({ file: value, separator, directories: [...directories] });
  }
  return lists;
}

// パスがディレクトリかを調べる関数（絶対パスを受け取る）。検査ではこのコマンドの中で作ったディレクトリも含めて調べるものを渡す。
export type DirectoryCheck = (path: string) => boolean;
const isDiskDirectory: DirectoryCheck = (path) => existsSync(path) && statSync(path).isDirectory();

export function commandPathRoles(parts: CommandParts, cwd: string, isDirectory: DirectoryCheck = isDiskDirectory, depth = 0): Array<[string, PathRole]> {
  const matched = matchToolSpec(parts);
  if (matched) {
    const spec = matched.spec;
    // 既知の危険モード（tar -P / 7z -spf / unzip -:）は書き込み先を静的に閉じられない。
    if (spec.unbounded && spec.unbounded.flags.some((flag) => matched.parsed.flags.has(flag))) {
      return [[UNBOUNDED_WRITE, "write"]];
    }
    const execCwd = commandWorkingDirectory(parts, cwd);
    const reads = resolveReadTargets(matched, parts, execCwd);
    const writes = resolveWriteTargets(matched, parts, execCwd);
    let roles: Array<[string, PathRole]> = [
      ...reads.map((value) => [value, "read"] as [string, PathRole]),
      ...writes.map((value) => [value, "write"] as [string, PathRole]),
      ...compressionWrites(parts, matched.parsed, matched.positionals, execCwd),
    ];
    // 追加の書き込み先（destination とは独立）。--separate-git-dir は working tree 出力とは別に metadata を書く。
    for (const selector of spec.extraWrites ?? []) {
      for (const value of resolveSelectorPaths(selector, parts, matched, execCwd, "write")) {
        roles.push([value, "write"] as [string, PathRole]);
      }
    }
    // "--" を別コマンドへ転送する仕様（gh repo clone）は、転送先（git clone）で再解釈して
    // 追加の write / read（--separate-git-dir 等）を拾う。深さを制限して循環を防ぐ。
    if (spec.forward && matched.parsed.forwarded && depth < 3) {
      const target = buildForwardTarget(spec.forward, matched.parsed.forwarded, matched.positionals);
      roles = [...roles, ...commandPathRoles(target, cwd, isDirectory, depth + 1)];
    }
    return roles;
  }
  // 既存の generic（cp / mv / find / cd / cat / rm / mkdir / touch / chmod / chown）へフォールバック。
  return bashPathRoles(parts, cwd, isDirectory) as Array<[string, PathRole]>;
}

const BASH_PATH_COMMANDS = new Map<string, PathRole>([["cd", "read"], ["cat", "read"], ["rm", "write"], ["mkdir", "write"], ["touch", "write"], ["chmod", "write"], ["chown", "write"]]);
export function bashPathRoles(parts: CommandParts, cwd?: string, isDirectory: DirectoryCheck = isDiskDirectory): Array<readonly [string, PathRole]> {
  const name = commandBasename(parts.name);
  if (name === "find") {
    const starts = findStartPaths(parts.args);
    const paths: Array<readonly [string, PathRole]> = starts.map((value) => [value, "read"] as const);
    if (parts.args.some((value) => value.toLowerCase() === "-delete")) {
      paths.push(...starts.map((value) => [value, "write"] as const));
    }
    return paths;
  }
  if (name === "cp") return copyPathRoles(parts.argsWithExpansions ?? parts.args, "read", cwd, isDirectory);
  if (TRANSFER_NAMES.has(name)) return transferReadRoles(name, parts.args);
  if (name === "tee") return shellPathArguments(parts.args, name).map((value) => [value, "write"] as const);
  if (name === "ln") {
    // 最後のオペランドがディレクトリなら、リンクはその中に作る。
    const linkDirectory = (path: string) => cwd !== undefined && isStaticPathValue(path) && isDirectory(resolveShellPath(path, cwd));
    return linkPairs(parts.argsWithExpansions ?? parts.args, linkDirectory).filter(([, link]) => isStaticPathValue(link)).map(([, link]) => [link, "write"] as const);
  }
  // mv は移動元を消し、宛先へ書く。
  if (name === "mv") return copyPathRoles(parts.argsWithExpansions ?? parts.args, "write", cwd, isDirectory);
  const values = shellPathArguments(parts.args, name);
  const role = BASH_PATH_COMMANDS.get(name);
  return role ? values.map((value) => [value, role] as const) : [];
}

// cp の宛先は -t / --target-directory の値、なければ最後のオペランドである。
// 宛先の位置は、引用符のない変数展開も含めた引数列で決める（変数の語を除いてから数えると、最後のコピー元を宛先と取り違える）。
// ラッパーなどの内側の cp で、その引数列が渡されないとき（nestedCommandParts を参照）は args で決める。
// 値の分からない宛先とコピー元は、ほかのパスと同じく判定しない。
// cp と mv の読み書き先。移動元・コピー元は sourceRole（cp は読み取り、mv は消すので書き込み）、宛先は書き込み。
// 宛先がディレクトリ（-t で指定したか、ディレクトリがある）なら、その中のコピー元と同じ名前にも書く。
function copyPathRoles(words: readonly string[], sourceRole: PathRole, cwd: string | undefined, isDirectory: DirectoryCheck): Array<readonly [string, PathRole]> {
  const { sources, destination, targetDirectory } = copyOperands(words);
  const staticSources = sources.filter(isStaticPathValue);
  const roles: Array<readonly [string, PathRole]> = staticSources.map((value) => [value, sourceRole] as const);
  if (destination === undefined || !isStaticPathValue(destination)) return roles;
  roles.push([destination, "write"]);
  if (targetDirectory || (cwd !== undefined && isDirectory(resolveShellPath(destination, cwd)))) {
    for (const source of staticSources) roles.push([destination.replace(/\/+$/, "") + "/" + basename(source.replace(/\/+$/, "")), "write"]);
  }
  return roles;
}

// ln が作るのがシンボリックリンクか（-s / --symbolic）。
export function linkIsSymbolic(words: readonly string[]): boolean {
  const parsed = parseOptions(words, COPY_VALUE_OPTIONS);
  return parsed.flags.has("-s") || parsed.flags.has("--symbolic");
}

// ln の [リンク先, 作るリンク] の組。-t DIR か、最後のオペランドがディレクトリなら、その中にリンク先と同じ名前で作る。
export function linkPairs(words: readonly string[], isDirectory: (path: string) => boolean = () => false): Array<readonly [string, string]> {
  const parsed = parseOptions(words, COPY_VALUE_OPTIONS);
  const targetDirectory = [...(parsed.values.get("-t") ?? []), ...(parsed.values.get("--target-directory") ?? [])].at(-1);
  const operands = parsed.positionals;
  const base = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
  const join2 = (directory: string, name: string) => directory.replace(/[\\/]+$/, "") + "/" + name;
  if (targetDirectory !== undefined) return operands.map((target) => [target, join2(targetDirectory, base(target))] as const);
  if (operands.length === 1) return [[operands[0], base(operands[0])]];
  if (operands.length >= 2) {
    const last = operands[operands.length - 1];
    if (operands.length > 2 || isDirectory(last)) return operands.slice(0, -1).map((target) => [target, join2(last, base(target))] as const);
    return [[operands[0], last]];
  }
  return [];
}

// cp・mv のコピー元と宛先。-t DIR があれば宛先はそのディレクトリで、オペランドはすべてコピー元。
export function copyOperands(words: readonly string[]): { sources: string[]; destination: string | undefined; targetDirectory: boolean } {
  const parsed = parseOptions(words, COPY_VALUE_OPTIONS);
  const target = [...(parsed.values.get("-t") ?? []), ...(parsed.values.get("--target-directory") ?? [])].at(-1);
  const operands = parsed.positionals;
  return {
    sources: target === undefined ? operands.slice(0, -1) : operands,
    destination: target ?? operands.at(-1),
    targetDirectory: target !== undefined,
  };
}

// 送り出すコマンドが読むローカルのファイル（scp・rsync のコピー元、curl・wget の送信するファイル）。
const SCP_VALUE_OPTIONS = new Set(["-P", "-i", "-F", "-o", "-l", "-c", "-S", "-J", "-D", "-X"]);
const RSYNC_VALUE_OPTIONS = new Set(["-e", "--rsh", "--exclude", "--include", "--filter", "-f", "--exclude-from", "--include-from", "--files-from", "--password-file", "--log-file", "--partial-dir", "--backup-dir", "--compare-dest", "--copy-dest", "--link-dest", "-T", "--temp-dir", "--chmod", "--chown", "-M", "--remote-option", "--port", "--timeout", "--contimeout", "--max-size", "--min-size", "--bwlimit", "--suffix", "--out-format", "--info", "--debug", "--usermap", "--groupmap", "-B", "--block-size"]);
const RSYNC_FILE_OPTIONS = new Set(["--exclude-from", "--include-from", "--files-from", "--password-file"]);
const CURL_FILE_OPTIONS = new Set(["-T", "--upload-file", "-K", "--config"]);
const CURL_DATA_OPTIONS = new Set(["-d", "--data", "--data-binary", "--data-ascii", "--data-urlencode", "--json"]);
const CURL_FORM_OPTIONS = new Set(["-F", "--form"]);
const WGET_FILE_OPTIONS = new Set(["--post-file", "--body-file", "-i", "--input-file"]);
const TRANSFER_NAMES = new Set(["scp", "rsync", "curl", "wget"]);

function isRemoteTransferOperand(value: string): boolean {
  if (/^rsync:\/\//i.test(value)) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return false;
  return /^(?:[^/\\:@]+@)?[^/\\:]+:/.test(value);
}

function optionPairs(parsed: ParsedOptions): Array<readonly [string, string]> {
  return [...parsed.values].flatMap(([option, values]) => values.map((value) => [option, value] as const));
}

function transferReadRoles(name: string, args: readonly string[]): Array<readonly [string, PathRole]> {
  const reads: string[] = [];
  if (name === "scp" || name === "rsync") {
    const parsed = parseOptions(args, [...(name === "scp" ? SCP_VALUE_OPTIONS : RSYNC_VALUE_OPTIONS)]);
    reads.push(...parsed.positionals.slice(0, -1).filter((value) => !isRemoteTransferOperand(value)));
    if (name === "rsync") reads.push(...optionPairs(parsed).filter(([option]) => RSYNC_FILE_OPTIONS.has(option)).map(([, value]) => value));
  } else if (name === "curl") {
    const valueOptions = new Set([...CURL_FILE_OPTIONS, ...CURL_DATA_OPTIONS, ...CURL_FORM_OPTIONS, "-H", "--header", "-o", "--output", "-u", "--user", "-X", "--request", "-A", "--user-agent", "-e", "--referer", "-b", "--cookie", "-c", "--cookie-jar", "--url", "-x", "--proxy", "-w", "--write-out", "-m", "--max-time", "--connect-timeout", "-r", "--range", "-E", "--cert", "--key", "--cacert"]);
    for (const [option, value] of optionPairs(parseOptions(args, [...valueOptions]))) {
      if (CURL_FILE_OPTIONS.has(option)) reads.push(value);
      else if (CURL_DATA_OPTIONS.has(option)) {
        if (value.startsWith("@")) reads.push(value.slice(1));
        else if (option === "--data-urlencode" && /^[^=@]*@/.test(value)) reads.push(value.slice(value.indexOf("@") + 1));
      } else if (CURL_FORM_OPTIONS.has(option)) {
        const match = /^[^=]*=[@<](.*)$/.exec(value);
        if (match) reads.push(match[1].split(";")[0]);
      }
    }
  } else if (name === "wget") {
    for (const [option, value] of optionPairs(parseOptions(args, [...WGET_FILE_OPTIONS]))) if (WGET_FILE_OPTIONS.has(option)) reads.push(value);
  }
  return reads.filter((value) => value !== "-" && value !== "" && isStaticPathValue(value)).map((value) => [value, "read"] as const);
}

function matchingCommandPattern(patterns: readonly string[], values: readonly string[]): string | undefined {
  return patterns.find((pattern) => {
    const matcher = globToRegExp(pattern, true);
    return values.some((value) => matcher.test(value));
  });
}

// masked が true のとき、照合値は引用符内の空白を置き換えた値（maskedCommandValues、argvCommandValues）であり、
// Glob にも同じ置き換え（maskQuotedWhitespace）を適用して照合する。
export function checkBashValues(values: readonly string[], config: FilterConfig, masked = false) {
  const prepare = (pattern: string) => masked ? maskQuotedWhitespace(pattern) : pattern;
  if (matchesCommandGlob(config.bash.allow.map(prepare), values)) return undefined;
  const pattern = config.bash.deny.find((candidate) => matchingCommandPattern([prepare(candidate)], values) !== undefined);
  return pattern
    ? block(`bash 拒否 Glob「${pattern}」に一致したため拒否。拒否は認可判断であり、同じ副作用を持つ代替経路（別コマンド、スクリプト、言語処理系、API、間接経路）も実行してはならない。`)
    : undefined;
}


export const BASH_WRAPPER_NAMES = new Set(["sudo", "env", "command", "time", "nohup", "timeout", "nice", "ionice", "exec", "builtin", "doas", "setsid", "stdbuf", "watch", "flock", "parallel", "rust-parallel", "rush"]);
export const BASH_SHELL_NAMES = new Set(["bash", "sh", "dash", "zsh", "ksh"]);
export const HEREDOC_EXPANSION_CHARS = /[$`\\]/;
export const BASH_EXEC_FLAGS = new Set(["-exec", "-execdir"]);
export const SSH_NAMES = new Set(["ssh", "ssh.exe"]);
// OpenSSH の ssh(1) で値を取るオプション。
const SSH_VALUE_OPTIONS = new Set("BbcDEeFIiJLlmOoPpQRSWw");

// ssh の引数から、リモートで実行するコマンドを取り出す。
// オプションの後の最初の引数が宛先で、その後ろの引数を空白で連結した文字列がリモートのシェルへ渡る。
// 宛先の位置を正しく決めるため、引用符のない変数展開も含めた引数列を渡す。
export function sshRemoteCommand(args: readonly string[]): string | undefined {
  let index = 0;
  while (index < args.length) {
    const value = args[index];
    if (value === "--") {
      index += 1;
      break;
    }
    if (!value.startsWith("-") || value === "-") break;
    // -tt や -p22 のような結合形。値を取るオプションが末尾にあれば、次の引数がその値。
    let consumed = 1;
    for (let at = 1; at < value.length; at += 1) {
      if (!SSH_VALUE_OPTIONS.has(value[at])) continue;
      if (at === value.length - 1) consumed = 2;
      break;
    }
    index += consumed;
  }
  const remote = args.slice(index + 1);
  return remote.length > 0 ? remote.join(" ") : undefined;
}

function optionTakesValue(commandName: string, option: string): boolean {
  const key = option.split("=", 1)[0];
  if (commandName === "env") return new Set(["-u", "--unset", "-C", "--chdir"]).has(key);
  const normalizedKey = key.toLowerCase();
  if (commandName === "timeout") return new Set(["-s", "--signal", "-k", "--kill-after"]).has(normalizedKey);
  return new Set(["-u", "--user", "-g", "--group", "-c", "--chdir", "-d", "--directory", "-n", "--adjustment", "-s", "--signal"]).has(normalizedKey);
}
export function wrappedCommandArgs(name: string, args: readonly string[]): string[] {
  let index = 0;
  let positionalToSkip = name === "timeout" || name === "flock" ? 1 : 0;
  while (index < args.length) {
    const value = args[index];
    if (value === "--") return args.slice(index + 1);
    if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) { index += 1; continue; }
    if (value.startsWith("-")) { index += optionTakesValue(name, value) && !value.includes("=") ? 2 : 1; continue; }
    if (positionalToSkip > 0) { positionalToSkip -= 1; index += 1; continue; }
    return args.slice(index);
  }
  return [];
}
// xargs のオプション。短いオプションは大文字小文字を区別し、値の結合（-I{}、-n1）と任意の結合値（-i[R]、-e[E]、-l[N]）、長いオプションの = 形を読む。
const XARGS_VALUE_SHORT = new Set(["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s"]);
const XARGS_OPTIONAL_SHORT = new Set(["-i", "-e", "-l"]);
const XARGS_VALUE_LONG = new Set(["--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"]);

// maxArgs は -n（1 回のコマンドに渡す引数の数）、maxLines は -L / -l（1 回のコマンドに渡す行の数）、argFile は -a / --arg-file（入力を読むファイル）。
export type XargsOptions = { commandIndex: number; nul: boolean; delimiter: string | undefined; replace: string | undefined; maxArgs: number | undefined; maxLines: number | undefined; argFile: string | undefined };

export function parseXargsOptions(args: readonly string[]): XargsOptions {
  let nul = false;
  let delimiter: string | undefined;
  let replace: string | undefined;
  let maxArgs: number | undefined;
  let maxLines: number | undefined;
  let argFile: string | undefined;
  const count = (value: string | undefined) => value !== undefined && /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : undefined;
  let index = 0;
  for (; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--") { index += 1; break; }
    if (value === "-" || !value.startsWith("-")) break;
    if (value.startsWith("--")) {
      const at = value.indexOf("=");
      const name = at < 0 ? value : value.slice(0, at);
      let optionValue = at < 0 ? undefined : value.slice(at + 1);
      if (optionValue === undefined && XARGS_VALUE_LONG.has(name)) { optionValue = args[index + 1]; index += 1; }
      if (name === "--null") nul = true;
      else if (name === "--delimiter") delimiter = optionValue;
      else if (name === "--replace") replace = optionValue ?? "{}";
      else if (name === "--max-args") maxArgs = count(optionValue);
      else if (name === "--max-lines") maxLines = count(optionValue) ?? 1;
      else if (name === "--arg-file") argFile = optionValue;
      continue;
    }
    for (let at = 1; at < value.length; at += 1) {
      const option = "-" + value[at];
      if (option === "-0") { nul = true; continue; }
      const rest = value.slice(at + 1);
      if (XARGS_VALUE_SHORT.has(option)) {
        const optionValue = rest !== "" ? rest : args[++index];
        if (option === "-d") delimiter = optionValue;
        if (option === "-I") replace = optionValue;
        if (option === "-n") maxArgs = count(optionValue);
        if (option === "-L") maxLines = count(optionValue);
        if (option === "-a") argFile = optionValue;
        break;
      }
      if (XARGS_OPTIONAL_SHORT.has(option)) {
        if (option === "-i") replace = rest !== "" ? rest : "{}";
        if (option === "-l") maxLines = count(rest) ?? 1;
        break;
      }
    }
  }
  return { commandIndex: index, nul, delimiter: delimiter === "\\n" ? "\n" : delimiter, replace, maxArgs, maxLines, argFile };
}

export function xargsCommandArgs(args: readonly string[]): string[] {
  return args.slice(parseXargsOptions(args).commandIndex);
}

// ラッパー（sudo、env、timeout など）を一段剥いた内側のコマンドと、その実行 cwd（env -C）と子の環境（env の NAME=値、-u、-i）。
// ラッパーでなければ undefined。command -v / -V は対象を実行しない照会なので剥かない。
export type UnwrappedCommand = { readonly parts: CommandParts; readonly cwd: string; readonly childEnv: ShellEnvironment };

export function unwrapWrapper(parts: CommandParts, cwd: string, childEnv: ShellEnvironment): UnwrappedCommand | undefined {
  const name = commandBasename(parts.name);
  if (!BASH_WRAPPER_NAMES.has(name)) return undefined;
  if (name === "command" && (parts.args[0] === "-v" || parts.args[0] === "-V")) return undefined;
  const nestedArgs = wrappedCommandArgs(name, parts.args);
  if (nestedArgs.length === 0) return undefined;
  const nestedWords = parts.argsWithExpansions && wrappedCommandArgs(name, parts.argsWithExpansions);
  if (name !== "env") return { parts: nestedCommandParts(nestedArgs, nestedWords), cwd, childEnv };
  return { parts: nestedCommandParts(nestedArgs, nestedWords), cwd: envWorkingDirectory(parts, cwd), childEnv: envChildEnvironment(parts.args.slice(0, parts.args.length - nestedArgs.length), childEnv) };
}

// env のオプションと代入による、内側のコマンドの環境。
function envChildEnvironment(options: readonly string[], childEnv: ShellEnvironment): ShellEnvironment {
  let environment = new Map(childEnv);
  const unset: Binding = { candidates: [null], exported: true };
  for (let index = 0; index < options.length; index += 1) {
    const value = options[index];
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(value);
    if (assignment) {
      environment.set(assignment[1], { candidates: [[assignment[2]]], exported: true });
      continue;
    }
    if (value === "-" || value === "-i" || value === "--ignore-environment") { environment = new Map(); continue; }
    if (value === "-u" || value === "--unset") { if (options[index + 1] !== undefined) environment.set(options[index + 1], unset); index += 1; continue; }
    if (value.startsWith("--unset=")) { environment.set(value.slice("--unset=".length), unset); continue; }
    if (value.startsWith("-") && optionTakesValue("env", value) && !value.includes("=")) index += 1;
  }
  return environment;
}

// bash の起動オプションのうち、次の語を値に取る長いオプション。
const BASH_LONG_VALUE_OPTIONS = new Set(["--rcfile", "--init-file"]);

// bash の起動オプションを読む。短いオプションは一文字ずつのフラグの塊（-cx は -c と -x）で、o と O は次の語を値に取る。
// オプションは -- か - か、オプションでない最初の語で終わる。operandIndex はその最初の語の位置。
// -c があれば operandIndex の語が本文、その次が $0、残りが位置引数。-s か operand が無ければ標準入力が本文で、operand から後は位置引数。
// それ以外は operand がスクリプトファイルで、残りが位置引数。
// noexec は、シェルがコマンドを読むだけで実行しないこと（-n、-o noexec）を表す。+n と +o noexec は元に戻す。
export function bashInvocation(args: readonly string[]): { command: boolean; stdin: boolean; noexec: boolean; operandIndex: number } {
  let command = false;
  let stdin = false;
  let noexec = false;
  let index = 0;
  for (; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--" || value === "-") { index += 1; break; }
    if (BASH_LONG_VALUE_OPTIONS.has(value)) { index += 1; continue; }
    if (value.startsWith("--")) continue;
    if (value.length > 1 && (value.startsWith("-") || value.startsWith("+"))) {
      const enabling = value.startsWith("-");
      for (const flag of value.slice(1)) {
        if (enabling && flag === "c") command = true;
        if (enabling && flag === "s") stdin = true;
        if (flag === "n") noexec = enabling;
        if (flag === "o" || flag === "O") {
          // o の値はシェルオプションの名前で、noexec だけが実行の有無を変える。O は shopt で noexec を持たない。
          if (flag === "o" && /^noexec$/i.test(args[index + 1] ?? "")) noexec = enabling;
          index += 1;
        }
      }
      continue;
    }
    break;
  }
  return { command, stdin: !command && (stdin || index >= args.length), noexec, operandIndex: index };
}

export function extractShellBody(parts: CommandParts): string | undefined {
  if (!BASH_SHELL_NAMES.has(commandBasename(parts.name))) return undefined;
  const invocation = bashInvocation(parts.args);
  return invocation.command ? parts.args[invocation.operandIndex] : undefined;
}

// シェルが本文を実行しないこと（noexec）を、起動オプションから決める。
// -n は後ろの +n や +o noexec で解除される。値の分からない語がオプションの位置にあると、その語が +n などになって
// -n が解除されうるので、その場合は実行しないと読まない（本文の見落としを避ける）。
export function shellNoexec(parts: CommandParts): boolean {
  if (!BASH_SHELL_NAMES.has(commandBasename(parts.name))) return false;
  if (!bashInvocation(parts.args).noexec) return false;
  const words = parts.argsWithExpansions ?? parts.args;
  const invocation = bashInvocation(words);
  // オプションの並びに値の分からない語があれば、それが +n などになって -n が解除されうる。
  if (words.slice(0, Math.min(invocation.operandIndex, words.length)).some((value) => containsUnknown(value))) return false;
  // オプションの並びの直後の語も、値の分からない語ならばオプションとして読まれうる
  // （bash は -c の値も起動オプションの並びから読む。bash -n -c +n 'cmd' は cmd を実行する）。
  const operand = words[invocation.operandIndex];
  return operand === undefined || !operand.startsWith(UNKNOWN);
}

// 入れ子のコマンド（ラッパー、xargs、find -exec の内側）の CommandParts。
// nestedArgs は外側の args から、nestedWords は外側の argsWithExpansions から、同じ規則で取り出した内側の語の並びである。
// 引用符のない変数展開があると、オプションの値として読み飛ばす語がずれうるため（sudo $X rm ... など）、
// 内側のコマンド名が一致するときだけ argsWithExpansions を渡す。一致しないときは変更前と同じく args だけを使う。
export function nestedCommandParts(nestedArgs: readonly string[], nestedWords: readonly string[] | undefined): CommandParts {
  const parts: CommandParts = { name: nestedArgs[0], args: nestedArgs.slice(1) };
  if (nestedWords !== undefined && nestedWords.length > 0 && nestedWords[0] === nestedArgs[0]) parts.argsWithExpansions = nestedWords.slice(1);
  return parts;
}

const FIND_EXEC_TERMINATORS = new Set([";", "\\;", "+", "\\+"]);
export function findNestedCommands(parts: CommandParts): CommandParts[] {
  const nested: CommandParts[] = [];
  for (let index = 0; index < parts.args.length; index += 1) {
    if (!BASH_EXEC_FLAGS.has(parts.args[index])) continue;
    const tokens: string[] = [];
    for (index += 1; index < parts.args.length; index += 1) {
      const value = parts.args[index];
      if (FIND_EXEC_TERMINATORS.has(value)) break;
      tokens.push(value);
    }
    if (tokens.length > 0) nested.push({ name: tokens[0], args: tokens.slice(1) });
  }
  return nested;
}

// 実行するときに置き換わる語（find -exec と xargs -I の {}）を、値の分からない部分にした内側のコマンド。
export function withPlaceholderUnknown(parts: CommandParts, placeholder: string): CommandParts {
  const replace = (values: readonly string[]) => values.map((value) => value.replaceAll(placeholder, UNKNOWN));
  return { name: parts.name.replaceAll(placeholder, UNKNOWN), args: replace(parts.args), ...(parts.argsWithExpansions ? { argsWithExpansions: replace(parts.argsWithExpansions) } : {}) };
}

export type BashCwdState = { readonly cwd: string; readonly frozen: boolean };

// cd の後の実行 cwd。
// 移動先が静的でない cd（cd $D、cd "$D/x"、cd -、引数のない cd）は追跡せず、cwd を据え置く（frozen）。
// 据え置いた後の相対パスの cd は、据え置いた位置から解決すると実際の位置と食い違うため、同じく追跡しない。
// 静的な絶対パス（~ で始まるパスを含む）への cd は移動先が決まるため、追跡を再開する。
export function bashWorkingDirectory(parts: CommandParts, state: BashCwdState): BashCwdState {
  if (commandBasename(parts.name) !== "cd") return state;
  const words = parts.argsWithExpansions ?? parts.args;
  let operand: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const value = words[index];
    if (value === "--") {
      // -- の後の語は、- で始まっても移動先として扱う。
      operand = words[index + 1];
      break;
    }
    if (value === "-" || !value.startsWith("-")) {
      operand = value;
      break;
    }
  }
  if (operand === undefined || operand === "-" || !isStaticPathValue(operand)) return { cwd: state.cwd, frozen: true };
  const absolute = /^(?:[/\\~]|[A-Za-z]:)/.test(operand);
  if (state.frozen && !absolute) return state;
  return { cwd: resolveShellPath(operand, state.cwd), frozen: false };
}

// env の -C / --chdir は子プロセスの実行 cwd を置き換える（シェルの cwd は変えない）。
// ラッパー展開で内側コマンドを検査するときに、この値を実行 cwd として渡す。
// 値が非静的なら追跡しない。値を取るオプション（-u NAME など）は、その値も読み飛ばす。
export function envWorkingDirectory(parts: CommandParts, cwd: string): string {
  if (commandBasename(parts.name) !== "env") return cwd;
  const args = parts.args;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    let dir: string | undefined;
    if (value === "-C" || value === "--chdir") {
      dir = args[index + 1];
    } else if (value.startsWith("--chdir=")) {
      dir = value.slice("--chdir=".length);
    }
    if (dir !== undefined) return isStaticPathValue(dir) ? resolveShellPath(dir, cwd) : cwd;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) continue; // 環境変数代入はスキップ
    if (value.startsWith("-")) {
      if (optionTakesValue("env", value) && !value.includes("=")) index += 1;
      continue;
    }
    break; // 最初の非オプション（コマンド本体）で停止
  }
  return cwd;
}
