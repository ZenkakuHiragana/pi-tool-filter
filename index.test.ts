// このテストは、リポジトリ上のソースを直接呼ぶ単体テストではない。
// このリポジトリの`index.ts`を、Piの公開API`discoverAndLoadExtensions()`（devDependencyのPi）で読み込む。
// 拡張の発見・読み込み・`tool_call`ハンドラ登録までを実経路で検証する。
// 設定は`PI_CODING_AGENT_DIR`で指した一時フォルダの`pi-tool-filter.jsonc`に置き、基準の内容は`tests/config.jsonc`から取る。
//
// 検証では、ハンドラへ偽の`tool_call`イベントを直接渡す。これにより、実際のエージェント推論、
// Piセッションからのツール配送、判定対象のBash / PowerShell操作は開始しない。
// PowerShellの標準ASTを取得するための`pwsh` / `powershell`プロセスは起動するが、
// 検査対象のPowerShell本文は実行しない。Bashも`web-tree-sitter`で解析するだけで実行しない。
//
// 主に次を確認する。
// - 解析依存を拡張自身の`node_modules`から解決すること
// - `read`パスとBashの直接判定のallow優先、`write`パスのdeny優先、外部書き込みの既定拒否、`ask`を返さない二値判定
// - BashのAST、既知ラッパー、`find -exec` / `-execdir`、`find -delete`、`xargs`、shell `-c`の再帰検査
// - Python / Node.jsのインライン本文（`-c` / `-e`）とheredoc本文の再帰検査、`python -m`、`-EncodedCommand`復号
// - Bashの固定リダイレクトのread / write / read-write分類と、heredoc本文の言語別検査（データ消費コマンドは対象外）
// - `cd` / `Set-Location`後の相対パス、存在しないパス、Windowsパス、動的置換値の扱い
// - PowerShellの固定cmdlet集合、前置きオプション付き`-c` / `-Command`、標準AST縮退経路
// - 判定中に試験対象のファイルやディレクトリを作らないこと、試験用設定を最後に復元すること
// - 誤って拒否していた形（`cp`の変数の宛先、許可ルート自身、Git Bashの`/tmp`、移動先が静的でない`cd`の後の相対の`cd`、
//   引用符内の空白とコマンドGlob）と、sshのリモートコマンド、`--`・`env -u`・`>&`の読み方
// - 文面と実行前の環境で決まる値（環境変数、代入、for、glob、ブレース、cdの移動先、引用なしのheredoc、eval、関数、gitの-c、
//   ディスクのスクリプトと同じコマンドで書いたファイル、パイプで渡すスクリプト、入れ子と上限）と、よく知られた読み取りコマンド
//
// このため、実行前に`npm install`で開発用の依存（Pi本体と解析依存）を入れ、PowerShellを利用できる必要がある。
// リポジトリ内だけで完結する単体テストではなく、Pi拡張の実行時接続を含む安全な統合テストである。
import { registerDependencyTests } from "./tests/dependency.ts";
import { registerFalseDenyTests } from "./tests/false-deny.ts";
import { registerGlobTests } from "./tests/glob.ts";
import { registerPathTests } from "./tests/path.ts";
import { registerReasonTests } from "./tests/reason.ts";
import { registerScriptTests } from "./tests/script.ts";
import { registerSpecTests } from "./tests/specs.ts";
import { registerStaticValueTests } from "./tests/static-values.ts";
import { registerWriteTests } from "./tests/write.ts";

registerDependencyTests();
registerPathTests();
registerScriptTests();
registerSpecTests();
registerReasonTests();
registerWriteTests();
registerGlobTests();
registerFalseDenyTests();
registerStaticValueTests();
