// 解釈層：bash コマンドの「代表的な使い方」がどこに読み書きするかを宣言する仕様テーブル。
//
// このファイルは解釈（どこに書き込む/読むか）だけを扱う。解釈結果への方針
// （allow / deny / outsideDefault）は config が所有し、ここには持たない。
//
// 各仕様は「構文」と「意味論」を分離して宣言する。
// - valueOptions: 構文。このオプションは値を1個取るので、位置引数の番地を保つ。
// - writes / reads: 意味論。値がどこへ書き込み / 読み込むかを明示する。
//
// 意味論のカテゴリ（TargetSelector）:
// - positional: 位置引数（サブコマンド・オプションを除いた残り）の index 番目。
// - option: 値付きオプションの値（--separate-git-dir、7z -o、dotnet -o など）。
// - cwd: 現在の実行 cwd を既定の出力先とする（clone の dir 省略）。
// - option-by-mode: 値付きオプションの値が、モードで read / write が変わる（tar -f）。
//
// whenFlags / whenAlsoFlags / whenNotFlags（各セレクタ）:
// - whenFlags: このフラグのどれか一つが存在するときだけ適用。
// - whenAlsoFlags: whenFlags に加えて、このフラグのどれか一つも存在するときだけ適用（sed -i と -e の両方など）。
// - whenNotFlags: このフラグが1つでも存在すれば適用しない。
//   フラグ判定はクラスタ短縮（-xf 中の -x）も認識する。
//
// forward（仕様単位）:
// - "--" 以降を別コマンド（target）で再解釈する。例: gh repo clone ... -- <gitflags>。
//
// このテーブルは「代表的な使い方」を対象にする。破壊的・in-place（sed -i / 7z -sdel /
// git clean -f）と既知の危険モード（tar -P / 7z -spf / unzip -: ）は仕様へ含めた。
// sed のスクリプトの位置は -e / -f の有無で決める。よく知られた読み取りコマンド（READ_SPECS）は読むファイルと、
// 出力先を持つもの（sort -o、uniq の 2 番目、iconv -o）はその書き込み先も宣言する。
// それでも複雑で代表的な形に収まらないもの（gzip / bzip2 の既定元ファイル削除、perl / ruby -i、複雑な転送先）はこの表で解釈しない。
// その場合、この表から書き込み先の判定結果は生成されない。

export type TargetSelector =
  | { kind: "positional"; index: number; whenFlags?: readonly string[]; whenNotFlags?: readonly string[] }
  // alsoRelativeTo: このオプション（tar -C）より後のオペランドは、その値を基準に解決する。
  | { kind: "positional-range"; start: number; whenFlags?: readonly string[]; whenAlsoFlags?: readonly string[]; whenNotFlags?: readonly string[]; alsoRelativeTo?: readonly string[] }
  | { kind: "option"; option: string; attached?: boolean; whenFlags?: readonly string[]; whenNotFlags?: readonly string[] }
  | { kind: "cwd"; whenFlags?: readonly string[]; whenNotFlags?: readonly string[] }
  | { kind: "option-by-mode"; option: string; readWhen: readonly string[]; writeWhen: readonly string[] };

export type ToolSpec = {
  // コマンドトークン列。["git","clone"] / ["gh","repo","fork"] / ["cargo","new"]。
  command: readonly string[];
  // このフラグがすべて args に存在するときだけ一致。
  flags?: readonly string[];
  // 構文：値付きオプション（位置引数の番地を保つ）。意味論は writes / reads へ明示する。
  valueOptions?: readonly string[];
  // 構文：短いオプションの塊として読まず、- で始まる語全体を一つのスイッチとして読む（7z の -spf、-tzip、-oDIR）。
  switchStyle?: boolean;
  // 書き込み先（destination）。cwd は既定出力先で、明示 destination があればフォールバックとしてのみ使う。
  writes?: readonly TargetSelector[];
  // 読み込み先の取り出し。既定はなし。
  reads?: readonly TargetSelector[];
  // 追加の書き込み先（destination とは独立して常に検査する）。
  // 例: git clone --separate-git-dir は working tree 出力とは別に metadata を書く。
  extraWrites?: readonly TargetSelector[];
  // "--" 以降を target（別コマンド）で再解釈する（gh repo clone の git flags 転送）。
  forward?: { via: string; target: readonly string[] };
  // 既知の危険モード：指定フラグが有ると、書き込み先を静的に閉じられない（外へ出られる）。
  // 例: tar -P/--absolute-names、7z -spf、unzip -:。
  unbounded?: { flags: readonly string[]; reason: string };
};

// git の代表的な値付きオプション（グローバル + clone / worktree 系）。
// 注意: `--[no-]recurse-submodules[=<pathspec>]` は値が省略可能（`=` 形のみ取引）なので
// ここに含めない（値を消費すると位置引数が崩れる）。意味論を持つものは writes / reads で明示する。
const GIT_VALUE_OPTIONS = [
  "-C",
  "--git-dir",
  "--work-tree",
  "-c",
  "--config",
  "-b",
  "-B",
  "--branch",
  "-o",
  "--origin",
  "-j",
  "--jobs",
  "--depth",
  "--shallow-since",
  "--shallow-exclude",
  "--reference",
  "--reference-if-able",
  "--template",
  "--separate-git-dir",
  "--filter",
] as const;

// tar のモード。-f の書庫を読むか書くかを決め、作成・追記ではオペランドを読む。
const TAR_READ_MODES = ["-x", "--extract", "--get", "-t", "--list"] as const;
const TAR_WRITE_MODES = ["-c", "--create", "-r", "--append", "-A", "--catenate", "-u", "--update"] as const;

// gh の代表的な値付きオプション（--repo / -R はグローバル）。
const GH_VALUE_OPTIONS = ["-R", "--repo", "--config", "-b", "--branch", "--depth", "--upstream-remote-name"] as const;

const SED_SCRIPT_FLAGS = ["-e", "--expression", "-f", "--file"] as const;

// オペランドをすべて読むコマンド。値付きオプションは、よく使うものだけを宣言する（宣言しないオプションの値はオペランドとして読み取りの判定にかかる）。
function readsOperands(name: string, valueOptions: readonly string[] = [], extraReads: readonly TargetSelector[] = []): ToolSpec {
  return { command: [name], valueOptions, reads: [{ kind: "positional-range", start: 0 }, ...extraReads] };
}

// 最初のオペランドがパターンやプログラムで、残りを読むコマンド。scriptFlags のどれかがあれば、パターンはオプションで渡っていて、オペランドはすべて読む。
// scriptFileOptions の値（パターンやプログラムのファイル）も読む。
function readsAfterPattern(name: string, valueOptions: readonly string[], scriptFlags: readonly string[], scriptFileOptions: readonly string[]): ToolSpec {
  return {
    command: [name],
    valueOptions,
    reads: [
      { kind: "positional-range", start: 1, whenNotFlags: scriptFlags },
      { kind: "positional-range", start: 0, whenFlags: scriptFlags },
      ...scriptFileOptions.map((option): TargetSelector => ({ kind: "option", option })),
    ],
  };
}

const GREP_VALUE_OPTIONS = ["-e", "--regexp", "-f", "--file", "-m", "--max-count", "-A", "--after-context", "-B", "--before-context", "-C", "--context", "-d", "--directories", "-D", "--devices", "--include", "--exclude", "--exclude-dir", "--exclude-from", "--label"];
const RG_VALUE_OPTIONS = [...GREP_VALUE_OPTIONS, "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "--type-add", "-j", "--threads", "-M", "--max-columns", "--max-depth", "-E", "--encoding", "-r", "--replace", "--sort", "--sortr", "--pre", "--ignore-file", "--max-filesize"];
const AWK_VALUE_OPTIONS = ["-f", "--file", "-v", "--assign", "-F", "--field-separator"];
const COMPRESS_VALUE_OPTIONS = ["-S", "--suffix", "-T", "--threads", "-F", "--format", "-C", "--check", "-M", "--memlimit", "-o"];

// よく知られた読み取りコマンド。
const READ_SPECS: readonly ToolSpec[] = [
  readsOperands("head", ["-n", "-c", "--lines", "--bytes"]),
  readsOperands("tail", ["-n", "-c", "--lines", "--bytes", "-s", "--sleep-interval", "--pid"]),
  readsOperands("less", ["-p", "-P", "-o", "-O", "-t", "-T", "-x", "-y", "-z", "-b", "-h", "-j", "-k"]),
  readsOperands("more", ["-n"]),
  readsOperands("wc", ["--files0-from"], [{ kind: "option", option: "--files0-from" }]),
  {
    ...readsOperands("sort", ["-o", "--output", "-k", "--key", "-t", "--field-separator", "-S", "--buffer-size", "-T", "--temporary-directory", "--parallel", "--batch-size", "--files0-from"], [{ kind: "option", option: "--files0-from" }]),
    writes: [{ kind: "option", option: "-o" }, { kind: "option", option: "--output" }],
  },
  // uniq [入力 [出力]]。
  { command: ["uniq"], valueOptions: ["-f", "--skip-fields", "-s", "--skip-chars", "-w", "--check-chars"], reads: [{ kind: "positional", index: 0 }], writes: [{ kind: "positional", index: 1 }] },
  readsOperands("nl", ["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"]),
  readsOperands("tac", ["-s", "--separator"]),
  readsOperands("rev"),
  // od の -w / --width は値を省略できる（値は -w16 / --width=16 のように結合して書く）ので、値付きとして宣言しない。
  readsOperands("od", ["-A", "-j", "-N", "-S", "-t", "--address-radix", "--skip-bytes", "--read-bytes", "--format"]),
  // xxd [入力 [出力]]。
  { command: ["xxd"], valueOptions: ["-c", "-g", "-l", "-o", "-s", "-n", "-cols", "-len", "-seek"], reads: [{ kind: "positional", index: 0 }], writes: [{ kind: "positional", index: 1 }] },
  readsOperands("hexdump", ["-n", "-s", "-e", "-f", "-L"], [{ kind: "option", option: "-f" }]),
  readsOperands("hd", ["-n", "-s", "-e", "-f", "-L"], [{ kind: "option", option: "-f" }]),
  readsOperands("strings", ["-n", "-t", "-e", "-T", "--bytes", "--radix", "--encoding", "--target"]),
  readsOperands("base64", ["-w", "--wrap"]),
  readsOperands("base32", ["-w", "--wrap"]),
  readsOperands("basenc", ["-w", "--wrap"]),
  ...["md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "b2sum", "cksum", "sum"].map((name) => readsOperands(name, ["-l", "--length", "-a", "--algorithm"])),
  readsOperands("fold", ["-w", "--width"]),
  readsOperands("fmt", ["-w", "--width", "-p", "--prefix", "-g", "--goal"]),
  readsOperands("expand", ["-t", "--tabs"]),
  readsOperands("unexpand", ["-t", "--tabs"]),
  readsOperands("column", ["-s", "--separator", "-c", "--output-width", "-o", "--output-separator", "-N", "--table-columns"]),
  readsOperands("cut", ["-d", "--delimiter", "-f", "--fields", "-b", "--bytes", "-c", "--characters", "--output-delimiter"]),
  readsOperands("paste", ["-d", "--delimiters"]),
  readsOperands("join", ["-t", "-1", "-2", "-j", "-o", "-a", "-v", "-e"]),
  readsOperands("comm", ["--output-delimiter"]),
  readsOperands("diff", ["-U", "-C", "-L", "--label", "-I", "--ignore-matching-lines", "-x", "--exclude", "-X", "--exclude-from", "-S", "--starting-file", "--from-file", "--to-file", "-F", "--show-function-line", "--line-format", "--horizon-lines", "-W", "--width"], [
    { kind: "option", option: "--from-file" },
    { kind: "option", option: "--to-file" },
    { kind: "option", option: "-X" },
    { kind: "option", option: "--exclude-from" },
  ]),
  readsOperands("cmp", ["-n", "--bytes", "-i", "--ignore-initial"]),
  readsOperands("file", ["-m", "--magic-file", "-f", "--files-from", "-F", "--separator", "-P", "-e"], [{ kind: "option", option: "-f" }, { kind: "option", option: "--files-from" }]),
  readsOperands("stat", ["-c", "--format", "--printf"]),
  readsOperands("ls", ["-I", "--ignore", "-w", "--width", "-T", "--tabsize", "--hide", "--format", "--sort", "--time", "--block-size", "--quoting-style", "--indicator-style", "--time-style"]),
  readsOperands("dir", ["-I", "--ignore", "-w", "--width", "-T", "--tabsize", "--hide", "--format", "--sort", "--time", "--block-size", "--quoting-style", "--indicator-style", "--time-style"]),
  readsOperands("tree", ["-L", "-I", "-P", "-o", "-H", "-T", "--filelimit", "--timefmt", "--charset"]),
  readsOperands("du", ["-d", "--max-depth", "-B", "--block-size", "-t", "--threshold", "--exclude", "-X", "--exclude-from", "--time-style", "--files0-from"], [
    { kind: "option", option: "--files0-from" },
    { kind: "option", option: "-X" },
    { kind: "option", option: "--exclude-from" },
  ]),
  readsOperands("bat", ["-l", "--language", "-r", "--line-range", "-H", "--highlight-line", "--theme", "--style", "-m", "--map-syntax", "--tabs", "--wrap", "--terminal-width", "--decorations", "--paging", "--pager", "--file-name", "--diff-context"]),
  {
    ...readsOperands("iconv", ["-f", "--from-code", "-t", "--to-code", "-o", "--output"]),
    writes: [{ kind: "option", option: "-o" }, { kind: "option", option: "--output" }],
  },
  ...["gzip", "gunzip", "zcat", "bzip2", "bunzip2", "bzcat", "xz", "unxz", "xzcat", "zstd", "unzstd", "zstdcat", "lz4"].map((name) => readsOperands(name, COMPRESS_VALUE_OPTIONS)),
  ...["grep", "egrep", "fgrep"].map((name) => readsAfterPattern(name, GREP_VALUE_OPTIONS, ["-e", "--regexp", "-f", "--file"], ["-f", "--file", "--exclude-from"])),
  readsAfterPattern("rg", RG_VALUE_OPTIONS, ["-e", "--regexp", "-f", "--file", "--files"], ["-f", "--file", "--exclude-from", "--ignore-file"]),
  ...["awk", "gawk", "mawk"].map((name) => readsAfterPattern(name, AWK_VALUE_OPTIONS, ["-f", "--file"], ["-f", "--file"])),
  readsAfterPattern("jq", ["-f", "--from-file", "--indent", "-L"], ["-f", "--from-file"], ["-f", "--from-file"]),
];

export const TOOL_SPECS: readonly ToolSpec[] = [
  // VCS 生成：書き込み先は明示 dir（positional 1）または cwd。--separate-git-dir は metadata を別地点へ書く。
  {
    command: ["git", "clone"],
    valueOptions: GIT_VALUE_OPTIONS,
    writes: [{ kind: "positional", index: 1 }, { kind: "cwd" }],
    extraWrites: [{ kind: "option", option: "--separate-git-dir" }],
    reads: [{ kind: "option", option: "--reference" }, { kind: "option", option: "--template" }],
  },
  { command: ["git", "init"], valueOptions: GIT_VALUE_OPTIONS, writes: [{ kind: "positional", index: 0 }, { kind: "cwd" }] },
  { command: ["git", "worktree", "add"], valueOptions: GIT_VALUE_OPTIONS, writes: [{ kind: "positional", index: 0 }] },
  {
    command: ["gh", "repo", "clone"],
    valueOptions: GH_VALUE_OPTIONS,
    writes: [{ kind: "positional", index: 1 }, { kind: "cwd" }],
    // "--" 以降は git clone へ転送される。git clone 仕様で再解釈して追加の write / read を拾う。
    forward: { via: "--", target: ["git", "clone"] },
  },
  { command: ["gh", "repo", "fork"], flags: ["--clone"], valueOptions: GH_VALUE_OPTIONS, writes: [{ kind: "cwd" }] },

  // 言語/テンプレート生成：出力先は位置引数（cargo new/init <path>）または cwd（既定）。
  { command: ["cargo", "new"], valueOptions: ["--name", "--vcs", "--edition"], writes: [{ kind: "positional", index: 0 }, { kind: "cwd" }] },
  { command: ["cargo", "init"], valueOptions: ["--name", "--vcs", "--edition"], writes: [{ kind: "positional", index: 0 }, { kind: "cwd" }] },
  { command: ["dotnet", "new"], valueOptions: ["-o", "--output", "--name", "-n"], writes: [{ kind: "option", option: "-o" }, { kind: "option", option: "--output" }, { kind: "cwd" }] },

  // パッケージ/スキャフォルド生成：既定で cwd に生成する。--prefix は出力先を変える。
  { command: ["npm", "init"], valueOptions: ["-y", "--yes", "-w", "--workspace", "--scope", "--prefix"], writes: [{ kind: "option", option: "--prefix" }, { kind: "cwd" }] },
  { command: ["npm", "create"], valueOptions: ["-y", "--yes", "-w", "--workspace", "--prefix"], writes: [{ kind: "option", option: "--prefix" }, { kind: "cwd" }] },
  { command: ["yarn", "create"], valueOptions: ["-y", "--yes"], writes: [{ kind: "cwd" }] },
  { command: ["pnpm", "create"], valueOptions: ["-y", "--yes"], writes: [{ kind: "cwd" }] },
  { command: ["bun", "init"], valueOptions: ["-y", "--yes"], writes: [{ kind: "cwd" }] },
  { command: ["bun", "create"], valueOptions: ["-y", "--yes"], writes: [{ kind: "cwd" }] },

  // モジュール初期化：既定で cwd に書き込む。
  { command: ["go", "mod", "init"], valueOptions: ["-go", "-v"], writes: [{ kind: "cwd" }] },

  // 環境構築：python -m venv は pythonModuleArgs の再検査で "venv <path>" として到達する。
  { command: ["venv"], valueOptions: ["--clear", "--upgrade", "--prompt"], writes: [{ kind: "positional", index: 0 }, { kind: "cwd" }] },
  { command: ["uv", "init"], valueOptions: ["--name", "--python"], writes: [{ kind: "positional", index: 0 }, { kind: "cwd" }] },
  { command: ["uv", "venv"], valueOptions: ["--no-seed", "--python"], writes: [{ kind: "positional", index: 0 }, { kind: "cwd" }] },

  // アーカイブ解凍：モード（解凍 / 一覧 / 作成）で書き込み先が分かれる。
  // tar -f はモードで read（一覧・解凍）と write（作成・追記）が変わる（option-by-mode）。
  {
    command: ["tar"],
    valueOptions: ["-C", "--directory", "-f", "--file", "-T", "--files-from", "--transform", "--exclude", "-X", "-b", "--blocking-factor"],
    writes: [
      { kind: "option", option: "-C", whenFlags: ["-x", "--extract", "--get"] },
      { kind: "option", option: "--directory", whenFlags: ["-x", "--extract", "--get"] },
      { kind: "cwd", whenFlags: ["-x", "--extract", "--get"] },
      { kind: "option-by-mode", option: "-f", readWhen: TAR_READ_MODES, writeWhen: TAR_WRITE_MODES },
      { kind: "option-by-mode", option: "--file", readWhen: TAR_READ_MODES, writeWhen: TAR_WRITE_MODES },
    ],
    reads: [
      { kind: "option-by-mode", option: "-f", readWhen: TAR_READ_MODES, writeWhen: TAR_WRITE_MODES },
      { kind: "option-by-mode", option: "--file", readWhen: TAR_READ_MODES, writeWhen: TAR_WRITE_MODES },
      // 作成・追記では、オペランド（書庫に入れるファイル）を読む。-C の後のオペランドは -C の先から読む。
      { kind: "positional-range", start: 0, whenFlags: TAR_WRITE_MODES, alsoRelativeTo: ["-C", "--directory"] },
      { kind: "option", option: "-T", whenFlags: TAR_WRITE_MODES },
      { kind: "option", option: "--files-from", whenFlags: TAR_WRITE_MODES },
    ],
    // -P / --absolute-names は archive 内の絶対パスや .. を尊重し、出力先の外へ書ける。
    unbounded: { flags: ["-P", "--absolute-names"], reason: "tar -P(absolute-names) は出力先ディレクトリの外へ書ける" },
  },
  {
    command: ["unzip"],
    valueOptions: ["-d", "--dir", "-P", "--password", "-x", "--exclude"],
    writes: [
      { kind: "option", option: "-d", whenNotFlags: ["-l", "-t", "-v", "-Z", "-p", "-c"] },
      { kind: "option", option: "--dir", whenNotFlags: ["-l", "-t", "-v", "-Z", "-p", "-c"] },
      { kind: "cwd", whenNotFlags: ["-l", "-t", "-v", "-Z", "-p", "-c"] },
    ],
    // -: は .. で extraction root の外へ出ることを再許可する。
    unbounded: { flags: ["-:"], reason: "unzip -: は extraction root の外へ書ける" },
  },
  { command: ["7z", "x"], valueOptions: ["-o"], switchStyle: true, writes: [{ kind: "option", option: "-o", attached: true }, { kind: "cwd" }], unbounded: { flags: ["-spf"], reason: "7z -spf は archive に記録された完全パスへ書き戻す" } },
  { command: ["7za", "x"], valueOptions: ["-o"], switchStyle: true, writes: [{ kind: "option", option: "-o", attached: true }, { kind: "cwd" }], unbounded: { flags: ["-spf"], reason: "7z -spf は archive に記録された完全パスへ書き戻す" } },
  { command: ["7z", "e"], valueOptions: ["-o"], switchStyle: true, writes: [{ kind: "option", option: "-o", attached: true }, { kind: "cwd" }], unbounded: { flags: ["-spf"], reason: "7z -spf は archive に記録された完全パスへ書き戻す" } },
  { command: ["7za", "e"], valueOptions: ["-o"], switchStyle: true, writes: [{ kind: "option", option: "-o", attached: true }, { kind: "cwd" }], unbounded: { flags: ["-spf"], reason: "7z -spf は archive に記録された完全パスへ書き戻す" } },
  { command: ["7z", "a"], valueOptions: ["-o"], switchStyle: true, writes: [{ kind: "positional", index: 0 }, { kind: "positional-range", start: 1, whenFlags: ["-sdel"] }], reads: [{ kind: "positional-range", start: 1 }] },
  { command: ["7za", "a"], valueOptions: ["-o"], switchStyle: true, writes: [{ kind: "positional", index: 0 }, { kind: "positional-range", start: 1, whenFlags: ["-sdel"] }], reads: [{ kind: "positional-range", start: 1 }] },
  // zip 書庫 入力...。書庫へ書く。-O / --output-file があれば、書庫は読むだけで、更新した書庫をその値へ書く。
  {
    command: ["zip"],
    valueOptions: ["-x", "-i", "-P", "--password", "-b", "-t", "-tt", "-n", "-O", "--output-file", "-Z"],
    writes: [{ kind: "option", option: "-O" }, { kind: "option", option: "--output-file" }, { kind: "positional", index: 0, whenNotFlags: ["-O", "--output-file"] }],
    reads: [{ kind: "positional-range", start: 1 }, { kind: "positional", index: 0, whenFlags: ["-O", "--output-file"] }],
  },

  // 破壊的・in-place：フラグでオペランドが書込み／削除対象になる。
  // sed のスクリプトは、-e / -f があればそちら、無ければ最初の位置引数。残りの位置引数が読む（-i なら書き込む）ファイル。
  {
    command: ["sed"],
    valueOptions: ["-e", "--expression", "-f", "--file", "-l", "--line-length"],
    writes: [
      { kind: "positional-range", start: 1, whenFlags: ["-i", "--in-place"], whenNotFlags: SED_SCRIPT_FLAGS },
      { kind: "positional-range", start: 0, whenFlags: ["-i", "--in-place"], whenAlsoFlags: SED_SCRIPT_FLAGS },
    ],
    reads: [
      { kind: "positional-range", start: 1, whenNotFlags: SED_SCRIPT_FLAGS },
      { kind: "positional-range", start: 0, whenFlags: SED_SCRIPT_FLAGS },
      { kind: "option", option: "-f" },
      { kind: "option", option: "--file" },
    ],
  },
  // git clean -f はリポジトリ（cwd）の未追跡ファイルを削除する。-n は dry-run で削除しない。
  { command: ["git", "clean"], valueOptions: GIT_VALUE_OPTIONS, writes: [{ kind: "cwd", whenFlags: ["-f", "-fd", "-ff", "--force"], whenNotFlags: ["-n", "--dry-run"] }] },

  ...READ_SPECS,
];
