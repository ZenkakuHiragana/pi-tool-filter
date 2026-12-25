import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { DenyRules, FilterConfig, PathRole } from "./types.ts";
import { containsUnknown } from "./shell-value.ts";

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+/g, "/");
}

function expandHome(pattern: string): string {
  const home = normalizePath(homedir());
  if (pattern === "~") return home;
  if (pattern.startsWith("~/")) return `${home}${pattern.slice(1)}`;
  return normalizePath(pattern);
}

function expandInputHome(value: string): string {
  const home = homedir();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return `${home}${value.slice(1)}`;
  }
  return value;
}

function normalizeInputPath(value: string): string {
  const expanded = expandInputHome(value);
  if (process.platform !== "win32") return expanded;
  const match = expanded.match(/^\/([A-Za-z])(?=\/|$)/);
  return match ? `${match[1].toUpperCase()}:${expanded.slice(2) || "/"}` : expanded;
}

// Bash のパスを、このプロセスのパスへ変換する。
// Git Bash は `/tmp` を利用者の一時フォルダへマウントするため、Node.js の resolve が返す `C:\tmp` とは違う場所を指す。
// Bash の `/tmp` は TEMP（os.tmpdir()）として判定する。TEMP を既定以外にして起動した環境では、
// Git Bash の `/tmp` の実際の行き先と食い違うことがある。
// Python、Node.js、PowerShell の本文が開く `/tmp` は `C:\tmp` を指すため、Bash のパス（引数、リダイレクト、cd の移動先）にだけ使う。
export function gitBashTmpPath(pathValue: string): string {
  if (process.platform === "win32" && (pathValue === "/tmp" || pathValue.startsWith("/tmp/"))) {
    return `${normalizePath(tmpdir())}${pathValue.slice("/tmp".length)}`;
  }
  return pathValue;
}

export function gitBashTmpPathRoles(paths: readonly (readonly [string, PathRole])[]): Array<readonly [string, PathRole]> {
  return paths.map(([value, role]) => [gitBashTmpPath(value), role] as const);
}

// Bash のパスを cwd 基準で解決する（`/tmp` は Git Bash の TEMP として扱う）。
export function resolveShellPath(pathValue: string, cwd: string): string {
  return resolveExistingPath(gitBashTmpPath(pathValue), cwd);
}

export function resolveExistingPath(pathValue: string, cwd: string): string {
  const lexicalAbsolute = resolve(cwd, normalizeInputPath(pathValue));
  let existing = lexicalAbsolute;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return lexicalAbsolute;
    existing = parent;
  }
  try {
    const resolvedExisting = realpathSync(existing);
    const remainder = relative(existing, lexicalAbsolute);
    return remainder ? resolve(resolvedExisting, remainder) : resolvedExisting;
  } catch {
    return lexicalAbsolute;
  }
}

// 規則と照合する候補。絶対パス、~ からのパス、cwd からの相対パスに加えて、boundaryCwd（最上位の作業ディレクトリ）からの相対パス。
// cd .git; touch config のように移動した後でも、作業ディレクトリからの相対の規則（.git/**）を当てるため。
function pathCandidates(pathValue: string, cwd: string, boundaryCwd = cwd): string[] {
  const lexicalAbsolute = resolve(cwd, normalizeInputPath(pathValue));
  const absolute = resolveExistingPath(pathValue, cwd);
  const normalizedAbsolute = normalizePath(absolute);
  const candidates = new Set([
    normalizedAbsolute,
    normalizePath(lexicalAbsolute),
    normalizePath(pathValue),
  ]);

  const home = normalizePath(homedir());
  if (normalizedAbsolute === home || normalizedAbsolute.startsWith(`${home}/`)) {
    candidates.add(`~${normalizedAbsolute.slice(home.length)}`);
  }
  for (const base of new Set([cwd, boundaryCwd])) {
    const canonicalBase = resolveExistingPath(".", base);
    const baseRelative = normalizePath(relative(canonicalBase, absolute));
    if (baseRelative && baseRelative !== "." && !baseRelative.startsWith("../") && !isAbsolute(baseRelative)) {
      candidates.add(baseRelative);
    }
  }
  return [...candidates];
}

export function globToRegExp(pattern: string, commandMode = false): RegExp {
  const normalized = commandMode ? pattern : expandHome(pattern);
  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const doubleStar = "\u0000";
  let source = normalized
    .replaceAll("**", doubleStar)
    .split("*")
    .map((part) => escapeRegExp(part).replaceAll("\\?", "."))
    .join(".*")
    .replaceAll(doubleStar, ".*");
  if (source.endsWith(" .*")) source = `${source.slice(0, -3)}(?: .*)?`;
  return new RegExp(`^${source}$`, "i");
}

export type MatchedDenyRule = { pattern: string; reason: string };

// 複数の一致があり得るため、理由（trim 後）が空でない最初の規則を優先して選び、すべて空なら最初の一致を返す。
export function selectDenyMatch(
  deny: Readonly<DenyRules>,
  matches: (pattern: string) => boolean,
): MatchedDenyRule | undefined {
  let fallback: MatchedDenyRule | undefined;
  for (const [pattern, rawReason] of Object.entries(deny)) {
    if (!matches(pattern)) continue;
    const reason = rawReason.trim();
    if (reason !== "") return { pattern, reason };
    if (!fallback) fallback = { pattern, reason: "" };
  }
  return fallback;
}

export function formatDenyReason(head: string, reason: string): string {
  return reason
    ? `${head}。理由: ${reason}（認可判断のため、ユーザーの指示なしでは代替経路も禁止）`
    : `${head}。認可判断のため、ユーザーの指示なしでは代替経路も禁止。`;
}

function matchingPathDeny(deny: Readonly<DenyRules>, candidates: readonly string[]): MatchedDenyRule | undefined {
  return selectDenyMatch(deny, (pattern) => {
    const matcher = globToRegExp(pattern);
    return candidates.some((candidate) => matcher.test(candidate));
  });
}

function matchesPathGlob(patterns: readonly string[], candidates: readonly string[]): boolean {
  return patterns.some((pattern) => {
    const matcher = globToRegExp(pattern);
    return candidates.some((candidate) => matcher.test(candidate));
  });
}

// 書き込みの allow 判定では、各候補 X を X/ としても照合する。
// これにより X/** の形の許可ルートは、配下だけでなく X 自身の作成と削除も許可する。
// 読み取りの allow と、すべての deny には適用しない。
function matchesWriteAllowGlob(patterns: readonly string[], candidates: readonly string[]): boolean {
  return matchesPathGlob(patterns, candidates.flatMap((candidate) => candidate.endsWith("/") ? [candidate] : [candidate, `${candidate}/`]));
}

export function matchesCommandGlob(patterns: readonly string[], values: readonly string[]): boolean {
  return patterns.some((pattern) => {
    const matcher = globToRegExp(pattern, true);
    return values.some((value) => matcher.test(value));
  });
}

export function block(reason: string): ToolCallEventResult {
  return { block: true, reason };
}

// 既知の危険モード（tar -P / 7z -spf / unzip -:）で、書き込み先を静的に閉じられないことを表す値。
// pathRoleDecisions はこの値を write として見ると、危険モードとして拒否する。
export const UNBOUNDED_WRITE = "<unbounded-write>";

function isUnboundedWrite(pathValue: string): boolean {
  return pathValue === UNBOUNDED_WRITE;
}

function isInsideDirectory(pathValue: string, cwd: string, boundaryCwd = cwd): boolean {
  const absolute = resolveExistingPath(pathValue, cwd);
  const canonicalCwd = resolveExistingPath(".", boundaryCwd);
  const cwdRelative = relative(canonicalCwd, absolute);
  return cwdRelative === "" ||
    (cwdRelative !== ".." &&
      !cwdRelative.startsWith("../") &&
      !cwdRelative.startsWith("..\\") &&
      !isAbsolute(cwdRelative));
}

// 読み取りを拒否する Glob の、最初の * ? [ { より前の文字どおりのディレクトリ（~ と、作業ディレクトリからの相対を解決した絶対パス）。
// Glob が * などで始まる（どこにでも一致しうる）ときは undefined。
function literalBase(pattern: string, boundaryCwd: string): string | undefined {
  const expanded = normalizePath(expandHome(pattern));
  const absolute = isAbsolute(expanded) || /^[A-Za-z]:\//.test(expanded) ? expanded : normalizePath(resolve(boundaryCwd, expanded));
  const globAt = absolute.search(/[*?[{]/);
  if (globAt < 0) return absolute.replace(/\/+$/, "");
  const prefix = absolute.slice(0, globAt);
  const slash = prefix.lastIndexOf("/");
  return slash > 0 ? prefix.slice(0, slash) : undefined;
}

const comparablePath = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;

// 再帰的に読むときに調べるファイルシステム（ディスクと、このコマンドの中で作ったファイル）。
export type TreeFileSystem = { readonly exists: (path: string) => boolean; readonly isDirectory: (path: string) => boolean };
const DISK_TREE: TreeFileSystem = {
  exists: (path) => existsSync(path),
  isDirectory: (path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
};

// その下のパス全体を許可する Glob（DIR/** で、DIR が base かその上のディレクトリ）があるか。
function allowsWholeTree(base: string, config: FilterConfig, boundaryCwd: string): boolean {
  return config.read.allow.some((pattern) => {
    const expanded = normalizePath(expandHome(pattern));
    const absolute = isAbsolute(expanded) || /^[A-Za-z]:\//.test(expanded) ? expanded : normalizePath(resolve(boundaryCwd, expanded));
    if (!absolute.endsWith("/**")) return false;
    const directory = absolute.slice(0, -3);
    if (/[*?[{]/.test(directory)) return false;
    return comparablePath(base) === comparablePath(directory) || comparablePath(base).startsWith(comparablePath(directory) + "/");
  });
}

// ディレクトリを再帰的に読む（grep -r、tar の作成など）とき、その中に読み取りを拒否したパスがありうるか。
// 拒否の Glob の文字どおりのディレクトリ（DIR/** の DIR）がディレクトリそのものかその下にあり、実在し、
// その下のパス全体を許可する Glob（DIR/** の許可）が無ければ拒否する。
// ** などで始まる Glob（どこにでも一致しうるもの）は、ファイルシステムを探さないと決まらないので判定しない。
// skipHidden は、. で始まる名前を読まないコマンド（rg）のとき。
export function treeReadDecision(directory: string, cwd: string, config: FilterConfig, boundaryCwd = cwd, skipHidden = false, fileSystem: TreeFileSystem = DISK_TREE): ToolCallEventResult | undefined {
  if (!isStaticPathValue(directory)) return undefined;
  const root = normalizePath(resolveExistingPath(directory, cwd)).replace(/\/+$/, "");
  if (!fileSystem.isDirectory(root)) return undefined;
  const matched = selectDenyMatch(config.read.deny, (pattern) => {
    const base = literalBase(pattern, boundaryCwd);
    if (!base || (comparablePath(base) !== comparablePath(root) && !comparablePath(base).startsWith(comparablePath(root) + "/"))) return false;
    if (skipHidden && relative(root, base).replaceAll("\\", "/").split("/").some((segment) => segment.startsWith("."))) return false;
    if (!fileSystem.exists(base)) return false;
    // 文字どおりのパス（Glob の無い規則）はそのパスへの許可で、Glob のある規則はその下のパス全体への許可（DIR/**）で外れる。
    return !(/[*?[{]/.test(pattern) ? allowsWholeTree(base, config, boundaryCwd) : matchesPathGlob(config.read.allow, pathCandidates(base, cwd)));
  });
  return matched
    ? block(formatDenyReason(`再帰読み取り対象内に読み取り拒否「${matched.pattern}」の保護対象あり`, matched.reason))
    : undefined;
}

export function readPathDecision(pathValue: string, cwd: string, config: FilterConfig, boundaryCwd = cwd) {
  // 作業ディレクトリ（境界）からの相対パスは、拒否の規則にだけ足す。許可の規則にも足すと、cd した後に、以前は拒否していた読み取りを許可に変えうる。
  if (matchesPathGlob(config.read.allow, pathCandidates(pathValue, cwd))) return undefined;
  const matched = matchingPathDeny(config.read.deny, pathCandidates(pathValue, cwd, boundaryCwd));
  return matched
    ? block(formatDenyReason(`読み取り拒否「${matched.pattern}」に一致`, matched.reason))
    : undefined;
}

export function writePathDecision(pathValue: string, cwd: string, config: FilterConfig, boundaryCwd = cwd) {
  const candidates = pathCandidates(pathValue, cwd, boundaryCwd);
  const matched = matchingPathDeny(config.write.deny, candidates);
  if (matched) {
    return block(formatDenyReason(`書き込み拒否「${matched.pattern}」に一致`, matched.reason));
  }
  if (matchesWriteAllowGlob(config.write.allow, pathCandidates(pathValue, cwd))) return undefined;
  if (isInsideDirectory(pathValue, cwd, boundaryCwd)) return undefined;
  return config.outsideDefault === "allow"
    ? undefined
    : block("外部書き込みの未一致時既定値が deny のため拒否");
}

// 値が決まっていて、パスとして判定できるか。値の分からない部分（UNKNOWN）を含まないこと。
// find -exec と xargs -I の置き換え先 {} は、内側のコマンドを作るときに UNKNOWN にする（文字どおりの {} を含むファイル名は判定する）。
// bash の語は評価してから渡るので、$ や ` は文字そのものとして扱う。評価していないテキストは hasExpansionCharacter でも除く。
export function isStaticPathValue(value: string): boolean {
  return value.length > 0 && !containsUnknown(value);
}

// 評価していない PowerShell のトークンで、展開になりうる文字（$ と `）を含むか。
export function hasExpansionCharacter(value: string): boolean {
  return /[$`]/.test(value);
}

export function pathRoleDecisions(
  paths: readonly (readonly [string, PathRole])[],
  cwd: string,
  config: FilterConfig,
  boundaryCwd = cwd,
): ToolCallEventResult | undefined {
  // ssh のリモートコマンドの検査では、パスはこのマシンのファイルではないため判定しない。
  if (config.skipPathDecisions) return undefined;
  for (const [value, role] of paths) {
    if (role === "write" && isUnboundedWrite(value)) {
      return block("書き込み先を静的に閉じられないモード（tar -P / 7z -spf / unzip -: 等）のため拒否");
    }
    if (!isStaticPathValue(value)) continue;
    const decision = role === "read"
      ? readPathDecision(value, cwd, config, boundaryCwd)
      : writePathDecision(value, cwd, config, boundaryCwd);
    if (decision) return decision;
  }
  return undefined;
}
