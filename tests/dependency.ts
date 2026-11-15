import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import {
  allowed,
  blocked,
  call,
  configPath,
  copyProductionSources,
  extensionDir,
  extensionPath,
  handlerFor,
  packagePath,
  readConfig,
} from "./support.ts";

export function registerDependencyTests(): void {
  test("Piフィルターの解析依存は拡張自身から解決される", () => {
    const managedPackage = JSON.parse(readFileSync(packagePath, "utf8"));
    assert.equal(managedPackage.dependencies["tree-sitter-bash"], "0.25.1", "tree-sitter-bashを拡張自身が宣言する");
    assert.equal(managedPackage.dependencies["tree-sitter-python"], "0.25.0", "tree-sitter-pythonを拡張自身が宣言する");
    assert.equal(managedPackage.dependencies["tree-sitter-javascript"], "0.25.0", "tree-sitter-javascriptを拡張自身が宣言する");
    assert.equal(managedPackage.dependencies["web-tree-sitter"], "0.26.12", "web-tree-sitterを拡張自身が宣言する");
    assert.ok(existsSync(join(extensionDir, "node_modules", "web-tree-sitter")), "拡張自身のweb-tree-sitter依存が存在する");
    assert.ok(existsSync(join(extensionDir, "node_modules", "tree-sitter-bash")), "拡張自身のtree-sitter-bash依存が存在する");
    assert.ok(existsSync(join(extensionDir, "node_modules", "tree-sitter-python")), "拡張自身のtree-sitter-python依存が存在する");
    assert.ok(existsSync(join(extensionDir, "node_modules", "tree-sitter-javascript")), "拡張自身のtree-sitter-javascript依存が存在する");
    assert.equal(readFileSync(extensionPath, "utf8").includes("@gotgenes/pi-permission-system"), false, "別拡張を依存解決の起点にしない");
  });

  test("Piフィルターの解析依存なしでは bash を拒否する", async (t) => {
    const originalConfig = readFileSync(configPath, "utf8");
    const temporaryDirectory = mkdtempSync(join(tmpdir(), "pi-tool-filter-degraded-"));
    const temporaryExtensionPath = join(temporaryDirectory, "index.ts");
    const outside = join(homedir(), "pi-tool-filter-degraded-never-created.txt");
    const outsideShell = outside.replaceAll("\\", "/");
    copyProductionSources(temporaryDirectory);

    try {
      // Node.js は親のフォルダの node_modules も探すので、一時フォルダの親に解析依存があると、この試験の前提（依存なし）が成り立たない。
      try {
        createRequire(temporaryExtensionPath).resolve("web-tree-sitter");
        t.skip("一時フォルダの親から解析依存を読み込めるので、依存なしの状態を作れない");
        return;
      } catch {
        // 読み込めない（依存なし）ので続ける。
      }
      const handler = await handlerFor(readConfig(), temporaryExtensionPath);
      assert.equal(
        existsSync(join(temporaryDirectory, "node_modules")),
        false,
        "依存なしの一時拡張へnode_modulesを作成しない",
      );
      // 構文解析器を読み込めない状態は起きてはいけないので、簡易な検査で代えずに、bash のコマンドをすべて拒否する。
      for (const command of ["git push", "printf safe", `printf safe > ${outsideShell}`, `cp README.md ${outsideShell}`]) {
        const result = await call(handler, "bash", { command });
        blocked(result, "解析依存なしの bash: " + command);
        assert.match(String(result?.reason), /構文解析器を読み込めない/, "解析依存なしの bash は構文解析器の理由で拒否される: " + command);
      }
      // bash 以外のツールの判定は構文解析器を使わない。
      allowed(await call(handler, "read", { path: "README.md" }), "解析依存なしでも bash 以外のツールは判定する");
      assert.equal(existsSync(outside), false, "縮退判定中に外部試験対象を作成しない");
    } finally {
      writeFileSync(configPath, originalConfig);
      rmSync(temporaryDirectory, { recursive: true, force: true });
      assert.equal(readFileSync(configPath, "utf8"), originalConfig, "縮退試験の設定を復元できる");
    }
  });

}
