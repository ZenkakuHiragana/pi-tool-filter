import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

// 拡張のディレクトリはこのリポジトリのルート。作業ディレクトリもここにして、テストを起動した場所に結果を左右させない。
export const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
export const cwd = extensionDir;
export const extensionPath = join(extensionDir, "index.ts");
export const packagePath = join(extensionDir, "package.json");

// Pi のエージェントのフォルダを一時フォルダにして、拡張が getAgentDir() から読む設定を試験用のものにする。
// 本物の ~/.pi/agent には触れない。基準の設定は tests/config.jsonc。
const agentDir = mkdtempSync(join(tmpdir(), "pi-tool-filter-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
export const configPath = join(agentDir, "pi-tool-filter.jsonc");

// テストが値の分からない変数として使う名前を環境から消す。拡張は環境変数の値を使ってパスを解決するため、
// 実行する人の環境にこれらの名前があると判定が変わる。
// OLDPWD は cd - の移動先、GIT_* は git が実行するコマンド、BASH_ENV は bash が起動時に読むファイルになるので、実行する人の環境から引き継がないようにする。
for (const name of [
  "O", "D", "X", "H", "N", "S", "P", "F", "A", "B", "C", "V", "Y", "i", "a", "f", "arr", "c", "SECRET_FILE", "UNSET_VAR", "UNSET_NAME", "OLDPWD",
  "GIT_SSH_COMMAND", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_EXTERNAL_DIFF", "GIT_PAGER", "BASH_ENV",
]) delete process.env[name];
// テストの設定の ~ はこのプロセスのホームディレクトリ（os.homedir()）なので、bash の ~ と $HOME も同じ場所にする。
process.env.HOME = homedir();
writeFileSync(configPath, readFileSync(join(extensionDir, "tests", "config.jsonc"), "utf8"));

export function gitBashPath(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  const match = normalized.match(/^([A-Za-z]):(\/.*)?$/);
  assert.ok(match, `Windows絶対パスが必要: ${value}`);
  return `/${match[1].toLowerCase()}${match[2] ?? "/"}`;
}

export function stripJsonComments(source: string): string {
  let result = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (char === "\n") lineComment = false;
      result += char === "\n" ? "\n" : " ";
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        result += "  ";
        index += 1;
      } else {
        result += char === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (inString) {
      result += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      result += char;
    } else if (char === "/" && next === "/") {
      lineComment = true;
      result += "  ";
      index += 1;
    } else if (char === "/" && next === "*") {
      blockComment = true;
      result += "  ";
      index += 1;
    } else {
      result += char;
    }
  }
  return result.replace(/,\s*([}\]])/g, "$1");
}

export function readConfig(): any {
  return JSON.parse(stripJsonComments(readFileSync(configPath, "utf8")));
}

export async function handlerFor(config: any, extensionEntryPath = extensionPath): Promise<any> {
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  // Pi の公開 API で、実際の起動と同じ読み込みを通す。探索の起点（cwd/.pi/extensions と agentDir/extensions）をどちらも空の一時フォルダにして、
  // このリポジトリの .pi/extensions などにある別の拡張を読み込んで実行しない。判定に使う作業ディレクトリは call() が渡す。
  const loaded = await discoverAndLoadExtensions([extensionEntryPath], agentDir, agentDir);
  assert.deepEqual(loaded.errors, [], "Pi拡張の読み込みに失敗");
  assert.equal(loaded.extensions.length, 1, "Pi拡張が1件読み込まれる");
  const handlers = loaded.extensions[0].handlers.get("tool_call") ?? [];
  assert.equal(handlers.length, 1, "tool_callハンドラが1件登録される");
  return handlers[0];
}

export type FilterResult = { block?: boolean; ask?: boolean; reason?: string };
export async function call(handler: any, toolName: string, input: any): Promise<FilterResult | undefined> {
  return handler(
    { type: "tool_call", toolCallId: `${toolName}-v24`, toolName, input },
    { cwd },
  ) as Promise<FilterResult | undefined>;
}

export function allowed(result: FilterResult | undefined, label: string): void {
  assert.equal(result, undefined, `${label} は許可される`);
}

export function blocked(result: FilterResult | undefined, label: string): void {
  assert.equal(result?.block, true, `${label} は拒否される`);
  assert.equal(result?.ask, undefined, `${label} は ask を返さない`);
  assert.equal(typeof result?.reason, "string", `${label} は拒否理由を返す`);
}


export function productionSourceNames(): string[] {
  return readdirSync(extensionDir)
    .filter((name) => name.endsWith(".ts") && name !== "index.test.ts")
    .sort();
}

export function copyProductionSources(destination: string): void {
  for (const name of productionSourceNames()) {
    copyFileSync(join(extensionDir, name), join(destination, name));
  }
}
