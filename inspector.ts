import { join } from "node:path";
import { getAgentDir, type ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { BashNode, BashTree, CommandParts, FilterConfig, PathRole, ScriptCallTarget } from "./types.ts";
import {
  BASH_SHELL_NAMES,
  SSH_NAMES,
  argvCommandValues,
  checkBashValues,
  commandBasename,
  commandPathRoles,
  bashInvocation,
  fileListOptions,
  listEntriesRecurse,
  recursiveReadRoots,
  withPlaceholderUnknown,
  extractShellBody,
  findNestedCommands,
  nestedCommandParts,
  parseXargsOptions,
  shellNoexec,
  sshRemoteCommand,
  unwrapWrapper,
  xargsCommandArgs,
} from "./command.ts";
import {
  POWER_SHELL_NAMES,
  checkPowerShellBody,
  extractPowerShellBody,
  inspectPowerShellCommandText,
  powershellWorkingDirectoryOption,
  type PowerShellHooks,
  type RemoteCommandInspector,
} from "./power-shell.ts";
import {
  NODE_FORK_NAME,
  NODE_NAMES,
  NODE_SHELL_STRING_NAMES,
  PYTHON_NAMES,
  argvToken,
  concatenatedValue,
  extractNodeBody,
  extractPythonBody,
  NODE_VALUE_OPTIONS,
  PYTHON_VALUE_OPTIONS,
  interpreterMode,
  interpreterOptionStop,
  jsArrayTokens,
  jsObjectCwd,
  jsStringValue,
  jsStringValueOf,
  nodeCallTarget,
  nodeFileCallTarget,
  nodeFilePathRoles,
  pythonCallKeywords,
  pythonCallTarget,
  pythonFileCallTarget,
  pythonFilePathRoles,
  pythonModuleArgs,
  pythonPositionalArgs,
  pythonSequenceFirstLiteral,
  pythonSequenceTokens,
  pythonStringValue,
} from "./script-helpers.ts";
import { PARSER_UNAVAILABLE_REASON, getParser, treeHasSyntaxError } from "./parser.ts";
import { block, gitBashTmpPath, gitBashTmpPathRoles, isStaticPathValue, pathRoleDecisions, resolveExistingPath, resolveShellPath, treeReadDecision } from "./path-policy.ts";
import { UNKNOWN, containsUnknown, processEnvironment, type ShellEnvironment } from "./shell-value.ts";
import { VirtualFs } from "./virtual-fs.ts";
import { bashEnvFiles, inspectBashText } from "./bash-walker.ts";

// 入れ子の深さ（最上位のコマンドを 0 とし、入れ子の検査に入るたびに 1 足す）と、一回の検査で歩くコマンドの数の上限。
// 文面にあるのに上限のせいで読めない部分を許可に流さないため、超えたら拒否する。
export const MAX_NESTING_DEPTH = 16;
export const WORK_BUDGET = 20000;
export const LIMIT_REASON = "入れ子の深さまたは検査量が上限を超え、コマンドを最後まで検査できないため拒否";
// 歩く途中の想定外の例外。検査を飛ばして許可に流さない。
export const WALK_ERROR_REASON = "コマンドの検査中に想定外のエラーが起き、最後まで検査できないため拒否";

// 入れ子を通して共有する検査の文脈。vfs と budget は一回の最上位の検査で一つで、入れ子の中から書き換える。
export type InspectContext = {
  readonly config: FilterConfig;
  // 作業ディレクトリの内外を決める基準（最上位の作業ディレクトリ）。
  readonly boundaryCwd: string;
  readonly depth: number;
  readonly vfs: VirtualFs;
  readonly budget: { remaining: number };
  // 始めた並びの中の wait で閉じなかったバックグラウンドの仕事の数（入れ子の検査と共有し、増えるだけ）。
  // bash-walker.ts の walkSequence が、文の前後で増えたかを見て、その文から並行して動く範囲を始める。
  readonly openJobs: { count: number };
  // ssh のリモートコマンドの検査。このマシンの環境変数・ファイルシステム・仮想ファイルを使わない。
  readonly remote: boolean;
  // 展開中の関数とスクリプトファイルと、その位置引数（同じ引数で自分自身を呼ぶものを繰り返し展開しない）。
  readonly inlineStack: readonly string[];
  // 実行されたかどうか分からない位置（分岐の片側、ループの本体、バックグラウンド、並行するパイプライン）の検査か。
  // 入れ子の検査（bash -c、スクリプト、eval など）は呼び出した位置のものを引き継ぎ、仮想ファイルの書き込みを置き換えでなく追加にする。
  readonly conditional: boolean;
};

// 一つのコマンド実行に付く、標準入力の中身（分からなければ undefined）と、子プロセスに渡る環境。
export type Invocation = { readonly stdin: readonly string[] | undefined; readonly childEnv: ShellEnvironment };

export function isDecision(value: InspectContext | ToolCallEventResult): value is ToolCallEventResult {
  return "block" in value;
}

// 入れ子の検査に入る。1 足すと上限を超えるなら、入らずに拒否を返す。
export function enterNested(ctx: InspectContext, inlineKey?: string): InspectContext | ToolCallEventResult {
  if (ctx.depth + 1 > MAX_NESTING_DEPTH) return block(LIMIT_REASON);
  return { ...ctx, depth: ctx.depth + 1, inlineStack: inlineKey === undefined ? ctx.inlineStack : [...ctx.inlineStack, inlineKey] };
}

export function spendBudget(ctx: InspectContext): ToolCallEventResult | undefined {
  ctx.budget.remaining -= 1;
  return ctx.budget.remaining < 0 ? block(LIMIT_REASON) : undefined;
}

// パスの判定。値の分からないパスは判定しない。この検査の中で作ったリンクは、たどった先も判定する。
// 受け取るパスは、呼び出し側で言語ごとの変換（Bash 由来は gitBashTmpPathRoles）を済ませたもの。
export function checkPaths(paths: ReadonlyArray<readonly [string, PathRole]>, cwd: string, ctx: InspectContext): ToolCallEventResult | undefined {
  if (ctx.config.skipPathDecisions) return undefined;
  const expanded: Array<readonly [string, PathRole]> = [];
  for (const [value, role] of paths) {
    expanded.push([value, role]);
    if (!isStaticPathValue(value)) continue;
    for (const target of ctx.vfs.linkTargets(resolveExistingPath(value, cwd))) expanded.push([target, role]);
  }
  return pathRoleDecisions(expanded, cwd, ctx.config, ctx.boundaryCwd);
}

export function powerShellHooks(ctx: InspectContext, cwd: string): PowerShellHooks {
  return {
    config: ctx.config,
    checkPaths: (paths, pathCwd) => checkPaths(paths, pathCwd, ctx),
    inspectRemote: remoteCommandInspector(ctx, cwd),
  };
}

async function inspectPythonBody(body: string, ctx: InspectContext, cwd: string, environment: ShellEnvironment) {
  // コメント行は任意のインデントで書けるため、最初の非空・非コメント行を見る。
  // トップレベルのインデントは IndentationError で実行されない。
  const firstStatement = body.split("\n").map((line) => line.trimEnd()).find((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith("#");
  }) ?? "";
  if (/^[ \t]/.test(firstStatement)) return undefined;
  const parser = await getParser("python");
  if (!parser) return block(PARSER_UNAVAILABLE_REASON);
  let tree: BashTree | null = null;
  try {
    tree = parser.parse(body);
    // 構文の誤りがあれば、その言語は本文を実行しない。木を作れなかったときは検査できないので拒否する。
    if (!tree) return block(WALK_ERROR_REASON);
    if (treeHasSyntaxError(tree.rootNode)) return undefined;
    // トップレベル文をソース順に処理し、os.chdir を実行 cwd の置換として追跡する。
    // 関数定義・条件分岐内の chdir は追跡しない（cd 追跡と同じ静的リテラルの扱い）。
    let currentCwd = cwd;
    const root = tree.rootNode;
    for (let index = 0; index < root.childCount; index += 1) {
      const statement = root.child(index);
      if (!statement) continue;
      const decision = await inspectPythonStatementCalls(statement, ctx, currentCwd, environment);
      if (decision) return decision;
      const chdir = pythonChdirTarget(statement);
      if (chdir) currentCwd = resolveExistingPath(chdir, currentCwd);
    }
    return undefined;
  } catch {
    // 本文を歩く途中の想定外の例外は、検査を飛ばして許可に流さず拒否する。
    return block(WALK_ERROR_REASON);
  } finally {
    tree?.delete();
  }
}

async function inspectPythonStatementCalls(statement: BashNode, ctx: InspectContext, cwd: string, environment: ShellEnvironment): Promise<ToolCallEventResult | undefined> {
  const stack = [statement];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === "call") {
      const fileTarget = pythonFileCallTarget(node);
      if (fileTarget) {
        const decision = checkPaths(pythonFilePathRoles(node, fileTarget), cwd, ctx);
        if (decision) return decision;
      }
      const commandTarget = pythonCallTarget(node);
      if (commandTarget) {
        const decision = await inspectPythonCall(node, commandTarget, ctx, cwd, environment);
        if (decision) return decision;
      }
    }
    for (let index = node.childCount - 1; index >= 0; index -= 1) {
      const child = node.child(index);
      if (child) stack.push(child);
    }
  }
  return undefined;
}

// トップレベルの os.chdir(<静的パス>) 呼び出し文から、実行 cwd の置換値を取り出す。
// 式の直接の呼び出しだけを追跡し、代入・条件・関数内に埋め込まれた呼び出しは追跡しない。
function pythonChdirTarget(statement: BashNode): string | undefined {
  if (statement.type !== "expression_statement") return undefined;
  let callNode: BashNode | undefined;
  for (let index = 0; index < statement.childCount; index += 1) {
    const child = statement.child(index);
    if (child?.type === "call") { callNode = child; break; }
  }
  if (!callNode) return undefined;
  const fnNode = callNode.childForFieldName?.("function");
  if (!fnNode || fnNode.type !== "attribute") return undefined;
  const objectNode = fnNode.childForFieldName?.("object");
  const attrNode = fnNode.childForFieldName?.("attribute");
  if (!objectNode || !attrNode || objectNode.type !== "identifier" || objectNode.text.trim() !== "os") return undefined;
  if (attrNode.text.trim() !== "chdir") return undefined;
  const argsNode = callNode.childForFieldName?.("arguments");
  if (!argsNode) return undefined;
  for (let index = 0; index < argsNode.childCount; index += 1) {
    const child = argsNode.child(index);
    if (!child || child.type === "(" || child.type === ")" || child.type === ",") continue;
    let value: string | undefined;
    if (child.type === "string") value = pythonStringValue(child);
    else if (child.type === "concatenated_string") value = concatenatedValue(child);
    return value !== undefined && isStaticPathValue(value) ? value : undefined;
  }
  return undefined;
}

async function inspectPythonCall(node: BashNode, target: ScriptCallTarget, ctx: InspectContext, cwd: string, environment: ShellEnvironment) {
  const argsNode = node.childForFieldName?.("arguments");
  if (!argsNode) return undefined;
  const keywords = pythonCallKeywords(argsNode);
  const items = pythonPositionalArgs(argsNode);
  const first = items[0] ?? keywords.get("args") ?? (target.module === "os" ? keywords.get("command") ?? keywords.get("cmd") : undefined);
  if (!first) return undefined;
  const shell = keywords.get("shell")?.type === "true";
  let execCwd = cwd;
  const cwdNode = keywords.get("cwd");
  if (cwdNode?.type === "string" || cwdNode?.type === "concatenated_string") {
    const value = cwdNode.type === "string" ? pythonStringValue(cwdNode) : concatenatedValue(cwdNode);
    if (value) execCwd = resolveExistingPath(value, cwd);
  }
  let text: string | undefined;
  if (target.module === "os") {
    if (first.type === "string") text = pythonStringValue(first);
    else if (first.type === "concatenated_string") text = concatenatedValue(first);
    else text = UNKNOWN; // 非リテラルは値の分からないものとして再構成（値によらず一致が証明できる場合のみ拒否）
  } else if (first.type === "list" || first.type === "tuple") {
    if (shell) text = pythonSequenceFirstLiteral(first);
    else {
      const tokens = pythonSequenceTokens(first);
      if (tokens.length > 0) text = tokens.join(" ");
    }
  } else if (first.type === "string") {
    const value = pythonStringValue(first);
    if (value !== undefined) text = shell ? value : argvToken(value);
  } else if (first.type === "concatenated_string") {
    const value = concatenatedValue(first);
    if (value !== undefined) text = shell ? value : argvToken(value);
  } else {
    text = UNKNOWN; // 非リテラルは値の分からないものとして再構成
  }
  if (text) {
    const nested = enterNested(ctx);
    if (isDecision(nested)) return nested;
    const decision = await inspectBashText(text, nested, execCwd, environment, []);
    if (decision) return decision;
  }
  return undefined;
}

async function inspectNodeJsBody(body: string, ctx: InspectContext, cwd: string, environment: ShellEnvironment) {
  const parser = await getParser("javascript");
  if (!parser) return block(PARSER_UNAVAILABLE_REASON);
  let tree: BashTree | null = null;
  try {
    tree = parser.parse(body);
    // 構文の誤りがあれば、その言語は本文を実行しない。木を作れなかったときは検査できないので拒否する。
    if (!tree) return block(WALK_ERROR_REASON);
    if (treeHasSyntaxError(tree.rootNode)) return undefined;
    // トップレベル文をソース順に処理し、process.chdir を実行 cwd の置換として追跡する。
    let currentCwd = cwd;
    const root = tree.rootNode;
    for (let index = 0; index < root.childCount; index += 1) {
      const statement = root.child(index);
      if (!statement) continue;
      const decision = await inspectNodeJsStatementCalls(statement, ctx, currentCwd, environment);
      if (decision) return decision;
      const chdir = nodeChdirTarget(statement);
      if (chdir) currentCwd = resolveExistingPath(chdir, currentCwd);
    }
    return undefined;
  } catch {
    // 本文を歩く途中の想定外の例外は、検査を飛ばして許可に流さず拒否する。
    return block(WALK_ERROR_REASON);
  } finally {
    tree?.delete();
  }
}

async function inspectNodeJsStatementCalls(statement: BashNode, ctx: InspectContext, cwd: string, environment: ShellEnvironment): Promise<ToolCallEventResult | undefined> {
  const stack = [statement];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.type === "call_expression") {
      const fileTarget = nodeFileCallTarget(node);
      if (fileTarget) {
        const decision = checkPaths(nodeFilePathRoles(node, fileTarget), cwd, ctx);
        if (decision) return decision;
      }
      const commandTarget = nodeCallTarget(node);
      if (commandTarget) {
        const decision = await inspectNodeJsCall(node, commandTarget, ctx, cwd, environment);
        if (decision) return decision;
      }
    }
    for (let index = node.childCount - 1; index >= 0; index -= 1) {
      const child = node.child(index);
      if (child) stack.push(child);
    }
  }
  return undefined;
}

// トップレベルの process.chdir(<静的パス>) 呼び出し文から、実行 cwd の置換値を取り出す。
function nodeChdirTarget(statement: BashNode): string | undefined {
  if (statement.type !== "expression_statement") return undefined;
  let callNode: BashNode | undefined;
  for (let index = 0; index < statement.childCount; index += 1) {
    const child = statement.child(index);
    if (child?.type === "call_expression") { callNode = child; break; }
  }
  if (!callNode) return undefined;
  const fnNode = callNode.childForFieldName?.("function");
  if (!fnNode || fnNode.type !== "member_expression") return undefined;
  const objectNode = fnNode.childForFieldName?.("object");
  const propertyNode = fnNode.childForFieldName?.("property");
  if (!objectNode || !propertyNode || objectNode.type !== "identifier" || objectNode.text.trim() !== "process") return undefined;
  if (propertyNode.type !== "property_identifier" || propertyNode.text.trim() !== "chdir") return undefined;
  const argsNode = callNode.childForFieldName?.("arguments");
  if (!argsNode) return undefined;
  for (let index = 0; index < argsNode.childCount; index += 1) {
    const child = argsNode.child(index);
    if (!child || child.type === "(" || child.type === ")" || child.type === ",") continue;
    const value = child.type === "string" || child.type === "template_string" ? jsStringValue(child) : undefined;
    return value !== undefined && isStaticPathValue(value) ? value : undefined;
  }
  return undefined;
}

async function inspectNodeJsCall(node: BashNode, target: ScriptCallTarget, ctx: InspectContext, cwd: string, environment: ShellEnvironment) {
  const argsNode = node.childForFieldName?.("arguments");
  if (!argsNode) return undefined;
  const items: BashNode[] = [];
  for (let index = 0; index < argsNode.childCount; index += 1) {
    const child = argsNode.child(index);
    if (!child || child.type === "(" || child.type === ")" || child.type === ",") continue;
    items.push(child);
  }
  const options = [...items].reverse().find((item) => item.type === "object");
  const execCwd = jsObjectCwd(options, cwd);
  let text: string | undefined;
  if (NODE_SHELL_STRING_NAMES.has(target.name)) {
    text = items[0] ? jsStringValueOf(items[0]) ?? UNKNOWN : UNKNOWN; // exec 系は常にシェル経由。非リテラルは値の分からないものとして再構成
  } else if (target.name === NODE_FORK_NAME) {
    const moduleToken = argvToken(items[0] ? jsStringValueOf(items[0]) ?? UNKNOWN : UNKNOWN);
    const argTokens = items[1]?.type === "array" ? jsArrayTokens(items[1]) : [];
    text = ["node", moduleToken, ...argTokens].join(" ");
  } else {
    const cmdToken = items[0] ? argvToken(jsStringValueOf(items[0]) ?? UNKNOWN) : UNKNOWN;
    const argTokens = items[1]?.type === "array" ? jsArrayTokens(items[1]) : [];
    text = [cmdToken, ...argTokens].join(" ");
  }
  if (text) {
    const nested = enterNested(ctx);
    if (isDecision(nested)) return nested;
    const decision = await inspectBashText(text, nested, execCwd, environment, []);
    if (decision) return decision;
  }
  return undefined;
}

// 標準入力（heredoc、here-string、< ファイル、パイプの前段の出力）を本文として読むコマンドを、既知ラッパーを剥いたうえで決め、本文を検査する。
// 明示的な本文源（-c / -e / -Command / スクリプトファイル）がある場合は、
// そのコマンドへ渡る標準入力の再解釈までは追跡しない。
export async function inspectStdinScript(texts: readonly string[], parts: CommandParts, ctx: InspectContext, cwd: string, environment: ShellEnvironment): Promise<ToolCallEventResult | undefined> {
  let effective = parts;
  let effectiveCwd = cwd;
  let effectiveEnvironment = environment;
  let hops = 0;
  for (let index = 0; index < MAX_NESTING_DEPTH; index += 1) {
    const inner = unwrapWrapper(effective, effectiveCwd, effectiveEnvironment);
    if (!inner) break;
    effective = inner.parts;
    effectiveCwd = inner.cwd;
    effectiveEnvironment = inner.childEnv;
    hops += 1;
  }
  cwd = effectiveCwd;
  environment = effectiveEnvironment;
  const base = commandBasename(effective.name);
  if (!BASH_SHELL_NAMES.has(base) && !PYTHON_NAMES.has(base) && !NODE_NAMES.has(base) && !POWER_SHELL_NAMES.has(base)) return undefined;
  // ラッパーの段も入れ子の深さに数える。
  let nested = ctx;
  for (let hop = 0; hop <= hops; hop += 1) {
    const next = enterNested(nested);
    if (isDecision(next)) return next;
    nested = next;
  }
  for (const body of texts) {
    if (!body.trim()) continue;
    const decision = await inspectStdinBody(body, effective, base, nested, cwd, environment);
    if (decision) return decision;
  }
  return undefined;
}

async function inspectStdinBody(body: string, effective: CommandParts, base: string, ctx: InspectContext, cwd: string, environment: ShellEnvironment): Promise<ToolCallEventResult | undefined> {
  if (BASH_SHELL_NAMES.has(base)) {
    // -c があれば -c の本文、スクリプトファイルがあればそのファイルを実行し、標準入力は本文にならない。
    const shell = bashInvocation(effective.args);
    if (!shell.stdin) return undefined;
    // -n / -o noexec は標準入力を読むだけで実行しない。
    if (shellNoexec(effective)) return undefined;
    // bash -s a b の a b は本文の位置引数。
    return inspectBashText(body, ctx, cwd, environment, effective.args.slice(shell.operandIndex), [commandBasename(effective.name)]);
  }
  if (PYTHON_NAMES.has(base)) {
    if (extractPythonBody(effective) !== undefined) return undefined;
    if (pythonModuleArgs(effective.args)) return undefined;
    // - （stdin 本文）がモードのときは、後続の位置引数があっても検査する
    const readsStdin = interpreterMode(effective.args, ["-c"], [], PYTHON_VALUE_OPTIONS) === "stdin";
    const stop = interpreterOptionStop(effective.args, PYTHON_VALUE_OPTIONS);
    if (!readsStdin && stop < effective.args.length) return undefined;
    return inspectPythonBody(body, ctx, cwd, environment);
  }
  if (NODE_NAMES.has(base)) {
    if (extractNodeBody(effective) !== undefined) return undefined;
    // - （stdin 本文）がモードのときは、後続の位置引数があっても検査する
    const readsStdin = interpreterMode(effective.args, ["-e", "--eval", "-p", "--print"], [], NODE_VALUE_OPTIONS) === "stdin";
    const stop = interpreterOptionStop(effective.args, NODE_VALUE_OPTIONS);
    if (!readsStdin && stop < effective.args.length) return undefined;
    return inspectNodeJsBody(body, ctx, cwd, environment);
  }
  // PowerShell。-File の値が - の場合は stdin 本文を実行するため、後続の位置引数は
  // スクリプトの引数であり、PowerShell 本体のオプションとして扱わない
  const hooks = powerShellHooks(ctx, cwd);
  const fileIsStdin = effective.args.some((value, index) => /^-+file$/i.test(value) && index + 1 < effective.args.length && effective.args[index + 1] === "-");
  if (fileIsStdin) return checkPowerShellBody(body, cwd, hooks);
  const argsText = [effective.name, ...effective.args].join(" ");
  const inlineBody = extractPowerShellBody(argsText);
  // -Command - は標準入力を本文として実行する。
  // 値が空文字列の -Command / -c は本文を明示しているため、標準入力の再解釈は追跡しない。
  // （値の無い -Command は標準入力本文の実行形であり、空文字列の値を持つ場合のみ別本文）
  const hasEmptyCommandValue = effective.args.some((value, index) => /^-+(?:command|c)$/i.test(value) && index + 1 < effective.args.length && effective.args[index + 1] === "");
  // -EncodedCommand の本文は別途検査するが、そこから標準入力へ渡る本文の再解釈は追跡しない（復号不能は検査不能）
  const hasEncodedOption = effective.args.some((value) => /^-+(?:encodedcommand|enc)$/i.test(value));
  if ((inlineBody !== undefined && inlineBody.trim() !== "-") || hasEncodedOption || hasEmptyCommandValue) return undefined;
  const hasFileOption = effective.args.some((value, index) => /^-+file$/i.test(value) && index + 1 < effective.args.length && effective.args[index + 1] !== "-");
  if (hasFileOption) return undefined;
  // -WorkingDirectory は値付きオプションとして追跡する。本文はそのディレクトリ
  // を実行 cwd として検査され、値が非静的なら追跡しない（cd 追跡と同じ扱い）
  const psWorkingDirectory = powershellWorkingDirectoryOption(effective);
  if (psWorkingDirectory) return checkPowerShellBody(body, resolveExistingPath(psWorkingDirectory, cwd), hooks);
  const stop = powerShellOptionStop(effective.args);
  if (stop < effective.args.length) return undefined;
  return checkPowerShellBody(body, cwd, hooks);
}

// PowerShell のよく使う値付きオプション（大文字小文字を区別しない）。その値をスクリプトファイルと取り違えない。
const POWER_SHELL_VALUE_OPTIONS = new Set(["-configurationname", "-windowstyle", "-executionpolicy", "-ex", "-ep", "-version", "-v", "-inputformat", "-if", "-outputformat", "-of", "-o", "-settingsfile", "-custompipename", "-workingdirectory", "-wd"]);
function powerShellOptionStop(args: readonly string[]): number {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--") return index;
    if (POWER_SHELL_VALUE_OPTIONS.has(value.toLowerCase())) { index += 1; continue; }
    if (value.startsWith("-")) continue;
    return index;
  }
  return args.length;
}

// ---- 実行するスクリプトファイル ----

type ScriptLanguage = "bash" | "python" | "node" | "pwsh";
// language が undefined のときは、パスで直接実行するファイル（シバンで決める）。
// parseOnly は、シェルが -n / -o noexec でスクリプトを読むだけで実行しないことを表す（読み取りの判定は残す）。
type ScriptRun = { readonly path: string; readonly args: readonly string[]; readonly language: ScriptLanguage | undefined; readonly parseOnly?: boolean };

function scriptOperand(args: readonly string[], valueOptions: readonly string[]): { path: string; rest: readonly string[] } | undefined {
  const stop = interpreterOptionStop(args, valueOptions);
  const index = args[stop] === "--" ? stop + 1 : stop;
  const path = args[index];
  return path === undefined ? undefined : { path, rest: args.slice(index + 1) };
}

function scriptRun(parts: CommandParts): ScriptRun | undefined {
  const name = commandBasename(parts.name);
  if (BASH_SHELL_NAMES.has(name)) {
    const shell = bashInvocation(parts.args);
    if (shell.command || shell.stdin) return undefined;
    return { path: parts.args[shell.operandIndex], args: parts.args.slice(shell.operandIndex + 1), language: "bash", parseOnly: shellNoexec(parts) };
  }
  if (PYTHON_NAMES.has(name)) {
    if (interpreterMode(parts.args, ["-c"], [], PYTHON_VALUE_OPTIONS) !== "file") return undefined;
    const operand = scriptOperand(parts.args, PYTHON_VALUE_OPTIONS);
    return operand && { path: operand.path, args: operand.rest, language: "python" };
  }
  if (NODE_NAMES.has(name)) {
    if (interpreterMode(parts.args, ["-e", "--eval", "-p", "--print"], [], NODE_VALUE_OPTIONS) !== "file") return undefined;
    const operand = scriptOperand(parts.args, NODE_VALUE_OPTIONS);
    return operand && { path: operand.path, args: operand.rest, language: "node" };
  }
  if (POWER_SHELL_NAMES.has(name)) {
    const index = parts.args.findIndex((value) => /^-+file$/i.test(value));
    const path = index >= 0 ? parts.args[index + 1] : undefined;
    return path !== undefined && path !== "-" ? { path, args: parts.args.slice(index + 2), language: "pwsh" } : undefined;
  }
  if (/[\\/]/.test(parts.name)) return { path: parts.name, args: parts.args, language: undefined };
  return undefined;
}

// Pi が bash を起動するときの PATH のディレクトリ（比べるための小文字の形）。
let initialPathDirectories: Set<string> | undefined;
function pathEntries(value: string): string[] {
  return value.split(process.platform === "win32" && value.includes(";") ? ";" : ":").filter(Boolean).map((entry) => entry.replaceAll("\\", "/").replace(/\/+$/, ""));
}

// 名前（/ を含まない）で起動するコマンドが、このコマンドの中で PATH に足したディレクトリ（Pi が bash を起動するときの PATH に無いもの）にあれば、
// そのファイルをスクリプトとして検査する。もとからある PATH のディレクトリは、どのコマンドでも探すと遅いので探さない。
function addedPathScript(parts: CommandParts, ctx: InspectContext, cwd: string, invocation: Invocation): ScriptRun | undefined {
  if (ctx.remote || /[\\/]/.test(parts.name) || !isStaticPathValue(parts.name)) return undefined;
  const candidates = invocation.childEnv.get("PATH")?.candidates;
  const value = candidates?.length === 1 ? candidates[0]?.[0] : undefined;
  if (value === undefined || containsUnknown(value)) return undefined;
  initialPathDirectories ??= new Set(pathEntries(processEnvironment(join(getAgentDir(), "bin")).get("PATH")?.candidates[0]?.[0] ?? "").map((entry) => entry.toLowerCase()));
  for (const directory of pathEntries(value)) {
    if (initialPathDirectories.has(directory.toLowerCase())) continue;
    const path = resolveShellPath(directory + "/" + parts.name, cwd);
    if (ctx.vfs.exists(path) && !ctx.vfs.isDirectory(path)) return { path, args: parts.args, language: undefined };
  }
  return undefined;
}

// シバンの行から言語を決める。シバンが無ければ bash が自分で実行する。知らない言語なら undefined。
function shebangLanguage(text: string): ScriptLanguage | undefined {
  const firstLine = text.split("\n", 1)[0].replace(/\r$/, "");
  const match = /^#!\s*(\S+)(.*)$/.exec(firstLine);
  if (!match) return "bash";
  let program = commandBasename(match[1]);
  if (program === "env") {
    const words = match[2].trim().split(/\s+/).filter((word) => word !== "-S" && !word.startsWith("-") && !word.includes("="));
    program = commandBasename(words[0] ?? "");
  }
  program = program.replace(/\.exe$/i, "").replace(/[\d.]+$/, "");
  if (BASH_SHELL_NAMES.has(program)) return "bash";
  if (program === "python" || program === "py") return "python";
  if (NODE_NAMES.has(program)) return "node";
  if (program === "pwsh" || program === "powershell") return "pwsh";
  return undefined;
}

// 展開中の印（関数とスクリプトファイル）。同じ引数で自分自身を呼ぶものだけを展開し直さない。
export function inlineKey(kind: "function" | "file", name: string, args: readonly string[]): string {
  return kind + ":" + name + "\u0000" + JSON.stringify(args);
}

// 言語ごとの本文の検査。言語を足したときに振り分けを忘れたら、型検査と実行時の例外（検査は拒否になる）で分かるようにする。
async function inspectScriptText(language: ScriptLanguage, text: string, ctx: InspectContext, cwd: string, invocation: Invocation, run: ScriptRun): Promise<ToolCallEventResult | undefined> {
  switch (language) {
    case "bash": return inspectBashText(text, ctx, cwd, invocation.childEnv, run.args, [run.path]);
    case "python": return inspectPythonBody(text, ctx, cwd, invocation.childEnv);
    case "node": return inspectNodeJsBody(text, ctx, cwd, invocation.childEnv);
    case "pwsh": return checkPowerShellBody(text, cwd, powerShellHooks(ctx, cwd));
    default: {
      const unhandled: never = language;
      throw new Error("検査しないスクリプトの言語: " + String(unhandled));
    }
  }
}

async function inspectScriptFile(run: ScriptRun, ctx: InspectContext, cwd: string, invocation: Invocation): Promise<ToolCallEventResult | undefined> {
  const readDecision = checkPaths(gitBashTmpPathRoles([[run.path, "read"]]), cwd, ctx);
  if (readDecision) return readDecision;
  // -n / -o noexec のシェルは、スクリプトを読むだけで実行しない。中身のコマンドは無いものとして扱う（読み取りは上で判定した）。
  if (run.parseOnly) return undefined;
  if (ctx.remote || !isStaticPathValue(run.path)) return undefined;
  const absolute = resolveShellPath(run.path, cwd);
  // 同じファイルでも、渡す環境が違えば計算は同じではないので、印に環境を含める。
  const key = inlineKey("file", absolute.replaceAll("\\", "/").toLowerCase(), run.args) + JSON.stringify([...invocation.childEnv].map(([name, binding]) => [name, binding.candidates]));
  if (ctx.inlineStack.includes(key)) return undefined;
  for (const text of ctx.vfs.read(absolute).texts) {
    const language = run.language ?? shebangLanguage(text);
    if (!language) continue;
    const nested = enterNested(ctx, key);
    if (isDecision(nested)) return nested;
    const decision = await inspectScriptText(language, text, nested, cwd, invocation, run);
    if (decision) return decision;
  }
  return undefined;
}

// ---- git が sh で実行する設定と別名 ----

// git -c で渡すと、git がその値をコマンドとして sh で実行する設定（小文字）と、同じ働きの環境変数と、それが動く条件（サブコマンドとその引数）。
// ページャ（core.pager、pager.*、GIT_PAGER）は、Pi の bash の出力が端末ではないので git が起動せず、検査しない。
type GitCommandSetting = { readonly key: string; readonly env: string | undefined; readonly applies: (subcommand: string | undefined, args: readonly string[]) => boolean };
const GIT_REMOTE_SUBCOMMANDS = new Set(["fetch", "pull", "push", "clone", "ls-remote", "submodule", "remote", "archive"]);
const hasGitOption = (args: readonly string[], options: readonly string[]) => args.some((arg) => options.some((option) => arg === option || arg.startsWith(option + "=") || (/^-[A-Za-z]$/.test(option) && /^-[A-Za-z]+/.test(arg) && !arg.startsWith("--") && arg.includes(option[1]))));
// エディタを開くか。commit は -m / -F / -C / --no-edit が無いとき、revert は --no-edit が無いとき、merge・cherry-pick・config は -e / --edit のとき、
// tag は注釈付き（-a / -s / -u）で -m / -F が無いとき、notes の add / edit / append は -m / -F が無いとき、rebase は -i のとき。
function gitOpensEditor(subcommand: string | undefined, args: readonly string[]): boolean {
  const message = ["-m", "--message", "-F", "--file", "-C", "--reuse-message", "--no-edit"];
  switch (subcommand) {
    case "commit": return hasGitOption(args, ["-e", "--edit"]) || !hasGitOption(args, message);
    case "revert": return !hasGitOption(args, ["--no-edit"]);
    case "merge": case "cherry-pick": case "config": return hasGitOption(args, ["-e", "--edit"]);
    case "tag": return hasGitOption(args, ["-a", "--annotate", "-s", "--sign", "-u", "--local-user"]) && !hasGitOption(args, ["-m", "--message", "-F", "--file"]);
    case "notes": return ["add", "edit", "append"].includes(args[0] ?? "") && !hasGitOption(args, ["-m", "--message", "-F", "--file", "-C", "--reuse-message"]);
    case "rebase": return hasGitOption(args, ["-i", "--interactive"]);
    default: return false;
  }
}
// リモートと通信するか。remote と submodule は、通信するサブコマンド（remote update など）のときだけ。
function gitContactsRemote(subcommand: string | undefined, args: readonly string[]): boolean {
  if (subcommand === "remote") return ["update", "show", "prune", "set-head"].includes(args[0] ?? "");
  if (subcommand === "submodule") return ["update", "add", "sync"].includes(args[0] ?? "");
  return subcommand !== undefined && GIT_REMOTE_SUBCOMMANDS.has(subcommand);
}
const GIT_COMMAND_SETTINGS: readonly GitCommandSetting[] = [
  { key: "core.sshcommand", env: "GIT_SSH_COMMAND", applies: gitContactsRemote },
  { key: "core.editor", env: "GIT_EDITOR", applies: gitOpensEditor },
  { key: "sequence.editor", env: "GIT_SEQUENCE_EDITOR", applies: (subcommand, args) => subcommand === "rebase" && hasGitOption(args, ["-i", "--interactive"]) },
  // --no-ext-diff のときは外部の diff を使わない。
  { key: "diff.external", env: "GIT_EXTERNAL_DIFF", applies: (subcommand, args) => (subcommand === "diff" || subcommand === "log" || subcommand === "show" || subcommand === "whatchanged") && !args.includes("--no-ext-diff") },
  // fsmonitor は作業ツリーを調べる多くのサブコマンドで動くので、サブコマンドで絞らない。
  { key: "core.fsmonitor", env: undefined, applies: () => true },
];
const GIT_GLOBAL_VALUE_OPTIONS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path", "--list-cmds"]);

// git のグローバルオプションの -c KEY=VALUE と --config-env KEY=ENVVAR（値は子の環境の ENVVAR）。index と width は引数列の中の位置と語の数。
function gitGlobalOptions(args: readonly string[], childEnv: ShellEnvironment): { configs: Array<{ key: string; value: string; index: number; width: number }>; subcommandIndex: number } {
  const configs: Array<{ key: string; value: string; index: number; width: number }> = [];
  const split = (pair: string) => {
    const at = pair.indexOf("=");
    return { key: (at < 0 ? pair : pair.slice(0, at)).toLowerCase(), value: at < 0 ? "true" : pair.slice(at + 1) };
  };
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "-c" && index + 1 < args.length) {
      configs.push({ ...split(args[index + 1]), index, width: 2 });
      index += 2;
      continue;
    }
    const configEnv = arg === "--config-env" ? args[index + 1] : arg.startsWith("--config-env=") ? arg.slice("--config-env=".length) : undefined;
    if (configEnv !== undefined) {
      const { key, value: variable } = split(configEnv);
      for (const candidate of childEnv.get(variable)?.candidates ?? []) {
        const value = candidate?.[0];
        if (value !== undefined) configs.push({ key, value, index, width: arg === "--config-env" ? 2 : 1 });
      }
      index += arg === "--config-env" ? 2 : 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(arg)) { index += 2; continue; }
    if (arg.startsWith("-")) { index += 1; continue; }
    break;
  }
  return { configs, subcommandIndex: index };
}

async function inspectGitCommands(parts: CommandParts, ctx: InspectContext, cwd: string, invocation: Invocation): Promise<ToolCallEventResult | undefined> {
  const { configs, subcommandIndex } = gitGlobalOptions(parts.args, invocation.childEnv);
  const subcommand = parts.args[subcommandIndex];
  const rest = parts.args.slice(subcommandIndex + 1);
  // [本文, 位置引数] の組。シェルの別名には、別名の後ろの引数が "$@" として渡る。
  const commandTexts: Array<readonly [string, readonly string[]]> = [];
  for (const config of configs) {
    if (containsUnknown(config.value)) continue;
    if (subcommand !== undefined && config.key === "alias." + subcommand.toLowerCase()) {
      if (config.value.startsWith("!")) {
        commandTexts.push([config.value.slice(1) + ' "$@"', rest]);
        continue;
      }
      // 別名をサブコマンドに置き換えた git を検査する（この別名の設定は外す）。
      const replaced: CommandParts = {
        name: parts.name,
        args: [
          ...parts.args.slice(0, config.index),
          ...parts.args.slice(config.index + config.width, subcommandIndex),
          ...gitAliasWords(config.value),
          ...rest,
        ],
      };
      const nested = enterNested(ctx);
      if (isDecision(nested)) return nested;
      const decision = await inspectCommandParts(replaced, nested, cwd, invocation);
      if (decision) return decision;
      continue;
    }
    if (config.key === "core.fsmonitor" && /^(?:true|false|yes|no|on|off|0|1)$/i.test(config.value)) continue;
    const setting = GIT_COMMAND_SETTINGS.find((candidate) => candidate.key === config.key);
    // credential.helper の ! は、リモートと通信するサブコマンドの認証で動く。
    if (setting?.applies(subcommand, rest)) commandTexts.push([config.value, []]);
    else if (config.key === "credential.helper" && config.value.startsWith("!") && gitContactsRemote(subcommand, rest)) commandTexts.push([config.value.slice(1), []]);
  }
  for (const setting of GIT_COMMAND_SETTINGS) {
    if (!setting.env || !setting.applies(subcommand, rest)) continue;
    for (const candidate of invocation.childEnv.get(setting.env)?.candidates ?? []) {
      const value = candidate?.[0];
      if (value !== undefined && value !== "" && !containsUnknown(value)) commandTexts.push([value, []]);
    }
  }
  for (const [text, positional] of commandTexts) {
    const nested = enterNested(ctx);
    if (isDecision(nested)) return nested;
    const decision = await inspectBashText(text, nested, cwd, invocation.childEnv, positional);
    if (decision) return decision;
  }
  return undefined;
}

// ---- xargs の標準入力 ----

// xargs が標準入力を引数に分ける規則（区切りを指定しないとき）。空白で区切り、' と " は空白を含めて一つの引数にし、\ は次の文字を文字どおりにする。
function xargsTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: string | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; inToken = true; continue; }
    if (char === "\\" && index + 1 < text.length) { current += text[index + 1]; index += 1; inToken = true; continue; }
    if (/\s/.test(char)) {
      if (inToken) tokens.push(current);
      current = "";
      inToken = false;
      continue;
    }
    current += char;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

// 標準入力が分かっているとき、xargs が実行する内側のコマンドの引数の並び。
// -I は行ごとに置き換え、-L は指定した行数ごと、-n は指定した引数の数ごとに、別々のコマンドとして実行する。
// limit を超える数の内側のコマンドになるときは undefined（呼び出し側が検査量の上限として扱う）。
export function xargsWithInput(args: readonly string[], stdin: readonly string[], limit = Number.POSITIVE_INFINITY): string[][] | undefined {
  const options = parseXargsOptions(args);
  const nestedArgs = args.slice(options.commandIndex);
  const delimiter = options.nul ? "\u0000" : options.delimiter;
  const variants: string[][] = [];
  // 上限を超えたら、残りの候補を作らずに止める。
  const add = (variant: string[]) => {
    variants.push(variant);
    return variants.length <= limit;
  };
  for (const text of stdin) {
    if (options.replace !== undefined) {
      for (const line of text.split("\n").map((value) => value.replace(/^\s+/, "")).filter((value) => value !== "")) {
        if (!add(nestedArgs.map((arg) => arg.replaceAll(options.replace!, line)))) return undefined;
      }
      continue;
    }
    if (options.maxLines !== undefined && delimiter === undefined) {
      const lines = text.split("\n").map(xargsTokens).filter((tokens) => tokens.length > 0);
      for (let index = 0; index < lines.length; index += options.maxLines) {
        if (!add([...nestedArgs, ...lines.slice(index, index + options.maxLines).flat()])) return undefined;
      }
      continue;
    }
    const tokens = delimiter === undefined ? xargsTokens(text) : text.split(delimiter).filter((token, index, all) => !(token === "" && index === all.length - 1));
    if (options.maxArgs !== undefined) {
      for (let index = 0; index < tokens.length; index += options.maxArgs) {
        if (!add([...nestedArgs, ...tokens.slice(index, index + options.maxArgs)])) return undefined;
      }
      if (tokens.length === 0 && !add([...nestedArgs])) return undefined;
      continue;
    }
    if (!add([...nestedArgs, ...tokens])) return undefined;
  }
  return variants;
}

// git が別名を語に分ける規則（alias.c の split_cmdline）。空白で分け、'...' と "..." を引用、引用符の外と "..." の中の \ は次の文字を引用する。
// 閉じていない引用は git が別名を使えないので、語を返さない。
function gitAliasWords(value: string): string[] {
  const words: string[] = [];
  let current = "";
  let started = false;
  let quote: string | undefined;
  for (let index = 0; index < value.length; index += 1) {
    let char = value[index];
    if (quote === undefined && /\s/.test(char)) {
      if (started) words.push(current);
      current = "";
      started = false;
      continue;
    }
    started = true;
    if (quote === undefined && (char === "'" || char === '"')) { quote = char; continue; }
    if (char === quote) { quote = undefined; continue; }
    if (char === "\\" && quote !== "'") {
      index += 1;
      if (index >= value.length) return [];
      char = value[index];
    }
    current += char;
  }
  if (quote !== undefined) return [];
  if (started) words.push(current);
  return words;
}

// bash -c '本文' a0 a1 の $0（a0。無ければシェルの名前）と位置引数（$1 以降）。本文の位置は extractShellBody と同じ bashInvocation で読む。
function shellBodyArguments(parts: CommandParts): { arg0: string; positional: string[] } {
  const shellName = commandBasename(parts.name).replace(/\.exe$/i, "");
  const { operandIndex } = bashInvocation(parts.args);
  return { arg0: parts.args[operandIndex + 1] ?? shellName, positional: parts.args.slice(operandIndex + 2) };
}

// 引用のない値の分からない展開（grep $(cmd) FILE の $(cmd)）は、0 個の語にも 1 個の語にもなりうる。args は前者、argsWithExpansions は後者の並び。
// 位置で読み書きを決めるコマンドは、両方の読み方で判定する（片方だけだと、後ろの既知のパスの役割を取り違える）。
// ディレクトリかどうかは、このコマンドの中で作ったディレクトリも含めて調べる（cp・mv・ln の宛先の中の名前）。
function commandPathRolesBothWays(parts: CommandParts, cwd: string, ctx: InspectContext): Array<[string, PathRole]> {
  const isDirectory = (path: string) => ctx.vfs.isDirectory(path);
  const roles = commandPathRoles(parts, cwd, isDirectory);
  if (!parts.argsWithExpansions || parts.argsWithExpansions.length === parts.args.length) return roles;
  return [...roles, ...commandPathRoles({ name: parts.name, args: parts.argsWithExpansions }, cwd, isDirectory)];
}

export async function inspectCommandParts(parts: CommandParts, ctx: InspectContext, cwd: string, invocation: Invocation): Promise<ToolCallEventResult | undefined> {
  const commandText = [parts.name, ...parts.args].join(" ");
  // 引数の内部の空白（引用符で囲んだ文字列の中の空白）は、コマンド Glob の区切りとして扱わない。
  const directDecision = checkBashValues(argvCommandValues(parts), ctx.config, true);
  if (directDecision) return directDecision;
  const pathDecision = checkPaths(gitBashTmpPathRoles(commandPathRolesBothWays(parts, cwd, ctx)), cwd, ctx);
  if (pathDecision) return pathDecision;
  if (!ctx.remote) {
    // 再帰的に読むディレクトリの下にある、読み取りを拒否したパス（このコマンドの中で作ったファイルも見る）。
    const treeFileSystem = { exists: (path: string) => ctx.vfs.exists(path), isDirectory: (path: string) => ctx.vfs.isDirectory(path) };
    const recursive = recursiveReadRoots(parts, cwd);
    for (const root of recursive.roots) {
      // この検査の中で作ったシンボリックリンクを通したディレクトリは、リンクの先も再帰的に読む。
      const rootPath = gitBashTmpPath(root);
      for (const target of [rootPath, ...(isStaticPathValue(rootPath) ? ctx.vfs.linkTargets(resolveShellPath(rootPath, cwd), false) : [])]) {
        const treeDecision = treeReadDecision(target, cwd, ctx.config, ctx.boundaryCwd, recursive.skipHidden, treeFileSystem);
        if (treeDecision) return treeDecision;
      }
    }
    // ファイル名の一覧（--files0-from、tar -T。- は標準入力）に書いたファイル。tar では一覧のディレクトリの中も再帰的に読み、名前は前の -C の先から読む。
    for (const list of fileListOptions(parts)) {
      let base = cwd;
      if (!list.directories.every((directory) => isStaticPathValue(directory))) continue;
      for (const directory of list.directories) base = resolveShellPath(directory, base);
      const texts = list.file === "-" ? invocation.stdin ?? [] : isStaticPathValue(list.file) ? ctx.vfs.readAllowingNul(resolveShellPath(list.file, cwd)).texts : [];
      for (const text of texts) {
        const listed = text.split(list.separator).map((value) => value.replace(/\r$/, "")).filter((value) => value !== "" && isStaticPathValue(value));
        const listDecision = checkPaths(gitBashTmpPathRoles(listed.map((value) => [value, "read"] as const)), base, ctx);
        if (listDecision) return listDecision;
        if (!listEntriesRecurse(parts)) continue;
        for (const value of listed) {
          // 一覧の名前も、この検査の中で作ったシンボリックリンクの先を再帰的に読む。
          const path = gitBashTmpPath(value);
          for (const target of [path, ...ctx.vfs.linkTargets(resolveShellPath(path, base), false)]) {
            const treeDecision = treeReadDecision(target, base, ctx.config, ctx.boundaryCwd, false, treeFileSystem);
            if (treeDecision) return treeDecision;
          }
        }
      }
    }
  }
  const psDecision = await inspectPowerShellCommandText(commandText, parts, cwd, powerShellHooks(ctx, cwd));
  if (psDecision) return psDecision;
  // 空白を含むコマンド名はそのままでは実行できず、watch や parallel のように文字列をシェルで実行するコマンドの内側に現れる。
  // 引数の内部の空白を区切りとして扱わない代わりに、コマンドの並びとして検査する。
  if (/\s/.test(parts.name)) {
    const nested = enterNested(ctx);
    if (isDecision(nested)) return nested;
    const nestedDecision = await inspectBashText(commandText, nested, cwd, invocation.childEnv, []);
    if (nestedDecision) return nestedDecision;
  }
  const shellBody = extractShellBody(parts);
  // -n / -o noexec のシェルは本文を読むだけで実行しないので、本文のコマンドは無いものとして扱う。
  if (shellBody && !shellNoexec(parts)) {
    const nested = enterNested(ctx);
    if (isDecision(nested)) return nested;
    const { arg0, positional } = shellBodyArguments(parts);
    const nestedDecision = await inspectBashText(shellBody, nested, cwd, invocation.childEnv, positional, [arg0]);
    if (nestedDecision) return nestedDecision;
  }
  const name = commandBasename(parts.name);
  // -n / -o noexec のシェルは本文を実行しないが、非対話の bash は本文の前に BASH_ENV のファイルを読む。
  // 中身は実行しないので、そのファイルの読み取りだけを判定する。
  if (BASH_SHELL_NAMES.has(name) && shellNoexec(parts)) {
    for (const file of bashEnvFiles(invocation.childEnv, cwd, ctx)) {
      if (file === undefined) continue;
      const envDecision = checkPaths(gitBashTmpPathRoles([[file, "read"]]), cwd, ctx);
      if (envDecision) return envDecision;
    }
  }
  if (PYTHON_NAMES.has(name)) {
    const pythonBody = extractPythonBody(parts);
    if (pythonBody) {
      const nested = enterNested(ctx);
      if (isDecision(nested)) return nested;
      const nestedDecision = await inspectPythonBody(pythonBody, nested, cwd, invocation.childEnv);
      if (nestedDecision) return nestedDecision;
    }
    const moduleArgs = pythonModuleArgs(parts.args);
    if (moduleArgs) {
      const nested = enterNested(ctx);
      if (isDecision(nested)) return nested;
      const nestedDecision = await inspectCommandParts({ name: moduleArgs.module, args: moduleArgs.rest }, nested, cwd, invocation);
      if (nestedDecision) return nestedDecision;
    }
  }
  if (NODE_NAMES.has(name)) {
    const nodeBody = extractNodeBody(parts);
    if (nodeBody) {
      const nested = enterNested(ctx);
      if (isDecision(nested)) return nested;
      const nestedDecision = await inspectNodeJsBody(nodeBody, nested, cwd, invocation.childEnv);
      if (nestedDecision) return nestedDecision;
    }
  }
  const script = scriptRun(parts) ?? addedPathScript(parts, ctx, cwd, invocation);
  if (script) {
    const scriptDecision = await inspectScriptFile(script, ctx, cwd, invocation);
    if (scriptDecision) return scriptDecision;
  }
  if (name === "git" || name === "git.exe") {
    const gitDecision = await inspectGitCommands(parts, ctx, cwd, invocation);
    if (gitDecision) return gitDecision;
  }
  if (name === "find") {
    const nestedCommands = findNestedCommands(parts);
    const nestedWords = parts.argsWithExpansions ? findNestedCommands({ name: parts.name, args: parts.argsWithExpansions }) : [];
    for (const [index, nestedCommand] of nestedCommands.entries()) {
      // -exec の数が同じときだけ、同じ位置の -exec の語の並びを対応させる。
      const words = nestedWords.length === nestedCommands.length ? nestedWords[index] : undefined;
      const literalParts = nestedCommandParts([nestedCommand.name, ...nestedCommand.args], words && [words.name, ...words.args]);
      // 置き換え先を書いたコマンドの規則（rm -rf {} など）は、文字どおりの {} で照合する。パスとしては見つかったパスに置き換わるので、値の分からないもの。
      const literalDecision = checkBashValues(argvCommandValues(literalParts), ctx.config, true);
      if (literalDecision) return literalDecision;
      const nestedParts = withPlaceholderUnknown(literalParts, "{}");
      const nested = enterNested(ctx);
      if (isDecision(nested)) return nested;
      const nestedDecision = await inspectCommandParts(nestedParts, nested, cwd, { stdin: undefined, childEnv: invocation.childEnv });
      if (nestedDecision) return nestedDecision;
    }
  }
  // ssh のリモートコマンドは、ローカルと同じ規則で入れ子のコマンドとして検査する（パスは判定しない）。
  if (SSH_NAMES.has(name)) {
    const remote = sshRemoteCommand(parts.argsWithExpansions ?? parts.args);
    if (remote) {
      const remoteDecision = await remoteCommandInspector(ctx, cwd)(remote);
      if (remoteDecision) return remoteDecision;
    }
  }
  if (name === "xargs") {
    const nestedArgs = xargsCommandArgs(parts.args);
    const options = parseXargsOptions(parts.args);
    // -a FILE はファイルの中身を入力にする（そのファイルの読み取りも判定する）。
    let input = invocation.stdin;
    if (options.argFile !== undefined) {
      input = undefined;
      if (isStaticPathValue(options.argFile)) {
        const readDecision = checkPaths(gitBashTmpPathRoles([[options.argFile, "read"]]), cwd, ctx);
        if (readDecision) return readDecision;
        if (!ctx.remote) {
          const contents = ctx.vfs.read(resolveShellPath(options.argFile, cwd));
          input = contents.texts.length > 0 ? contents.texts : contents.unknown ? undefined : [""];
        }
      }
    }
    if (nestedArgs.length > 0) {
      const nestedWords = parts.argsWithExpansions && xargsCommandArgs(parts.argsWithExpansions);
      const inputs = input ? xargsWithInput(parts.args, input, ctx.budget.remaining) : undefined;
      if (input && !inputs) return block(LIMIT_REASON);
      // 入力が分からないときの -I の置き換え先は、値の分からない部分にする（置き換え先を書いたコマンドの規則は、文字どおりのもので照合する）。
      let variants: CommandParts[];
      if (inputs) {
        variants = inputs.map((args) => ({ name: args[0], args: args.slice(1) }));
      } else {
        const literalParts = nestedCommandParts(nestedArgs, nestedWords);
        if (options.replace !== undefined) {
          const literalDecision = checkBashValues(argvCommandValues(literalParts), ctx.config, true);
          if (literalDecision) return literalDecision;
        }
        variants = [options.replace === undefined ? literalParts : withPlaceholderUnknown(literalParts, options.replace)];
      }
      for (const variant of variants) {
        // 入力の行ごとの内側のコマンドも検査量に数える（上限を超えたら拒否）。
        const spent = spendBudget(ctx);
        if (spent) return spent;
        const nested = enterNested(ctx);
        if (isDecision(nested)) return nested;
        const nestedDecision = await inspectCommandParts(variant, nested, cwd, { stdin: undefined, childEnv: invocation.childEnv });
        if (nestedDecision) return nestedDecision;
      }
    }
  }
  // ラッパーの内側のコマンド。env の -C / --chdir は実行 cwd を、NAME=値・-u・-i は子の環境を変える。
  const inner = unwrapWrapper(parts, cwd, invocation.childEnv);
  if (inner) {
    const nested = enterNested(ctx);
    if (isDecision(nested)) return nested;
    const nestedDecision = await inspectCommandParts(inner.parts, nested, inner.cwd, { stdin: invocation.stdin, childEnv: inner.childEnv });
    if (nestedDecision) return nestedDecision;
  }
  return undefined;
}

// パスを判定しない設定（ssh のリモートコマンドの検査に使う）。リモートのパスはこのマシンのファイルではないため、
// パスの判定（pathRoleDecisions）を行わない。コマンドの拒否 Glob は残す。
function pathlessConfig(config: FilterConfig): FilterConfig {
  return { ...config, skipPathDecisions: true };
}

// ssh のリモートコマンドを、パスを判定しない設定で、一段深い Bash のコマンドとして検査する関数を作る。
// PowerShell の本文の ssh にも使う（power-shell.ts へ渡す）。リモートの環境は分からないので、変数はすべて値の分からないものとして扱う。
function remoteCommandInspector(ctx: InspectContext, cwd: string): RemoteCommandInspector {
  return async (remote) => {
    const nested = enterNested(ctx);
    if (isDecision(nested)) return nested;
    return inspectBashText(remote, { ...nested, config: pathlessConfig(ctx.config), remote: true }, cwd, new Map(), []);
  };
}

export async function inspectBash(command: string, config: FilterConfig, cwd = process.cwd()): Promise<ToolCallEventResult | undefined> {
  const ctx: InspectContext = {
    config,
    boundaryCwd: cwd,
    depth: 0,
    vfs: new VirtualFs(),
    budget: { remaining: WORK_BUDGET },
    openJobs: { count: 0 },
    remote: false,
    inlineStack: [],
    conditional: false,
  };
  // Pi は bash ツールを起動するとき、Pi のエージェントのフォルダの bin を PATH の先頭に足す（dist/utils/shell.js の getShellEnv）。
  return inspectBashText(command, ctx, cwd, processEnvironment(join(getAgentDir(), "bin")), []);
}
