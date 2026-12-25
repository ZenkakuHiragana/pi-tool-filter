import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { allowed, blocked, call, configPath, handlerFor, readConfig } from "./support.ts";

export function registerReasonTests(): void {
  test("bash 拒否 reason は一致 Glob と作用禁止の意味論を含み、空文字時は既定文言を返す", async () => {
    const originalConfig = readFileSync(configPath, "utf8");
    try {
      const handler = await handlerFor(readConfig());
      const result = await call(handler, "bash", { command: "git push" });
      blocked(result, "bash git push");
      assert.equal(
        result?.reason,
        "bash 拒否「git push *」に一致。認可判断のため、ユーザーの指示なしでは代替経路も禁止。",
      );
      assert.equal(result?.reason?.includes("理由:"), false, "空理由では「理由:」を含まない");
    } finally {
      writeFileSync(configPath, originalConfig);
    }
  });

  test("規則ごとの拒否理由・trim・複数一致・read/write/再帰・不正設定の扱い", async () => {
    const originalConfig = readFileSync(configPath, "utf8");
    const tempRoot = mkdtempSync(join(tmpdir(), "pi-tool-filter-reason-"));
    try {
      const tempRootSlash = tempRoot.replaceAll("\\", "/");
      const secretDir = join(tempRoot, "secret");
      const secretFile = join(secretDir, "id_rsa");
      const emptyDir = join(tempRoot, "empty");
      mkdirSync(emptyDir, { recursive: true });
      writeFileSync(join(emptyDir, "x"), "dummy");
      mkdirSync(secretDir, { recursive: true });
      writeFileSync(secretFile, "dummy");

      const config = {
        read: {
          allow: [tempRootSlash + "/secret/allowed.txt"],
          deny: {
            [tempRootSlash + "/empty/**"]: "   \t ",
            [tempRootSlash + "/secret/**"]: "",
            [tempRootSlash + "/secret/id_rsa"]: "  秘密鍵の読み取りを防ぐため  ",
          },
        },
        write: {
          allow: [".git/allowed-test"],
          deny: {
            "**/NUL": "  ",
            ".git/**": "",
            ".git/config": "Git の管理設定を壊さないため",
          },
          outsideDefault: "deny",
        },
        bash: {
          allow: ["git push --dry-run*"],
          deny: {
            "git * -A *": "",
            "git add -A *": "  関係ない変更を巻き込んでコミットする事故を防ぐため。ファイルを個別に指定してステージすること。  ",
            "git push *": "本番への直接プッシュ禁止",
            "git status *": 123,
            "git log *": null,
          },
        },
      };
      const handler = await handlerFor(config);

      // bash: 複数一致（空理由の後にある理由あり規則のパターンと理由を採用 + trim）
      const addRes = await call(handler, "bash", { command: "git add -A" });
      blocked(addRes, "bash 複数一致の理由あり規則");
      assert.equal(
        addRes?.reason,
        "bash 拒否「git add -A *」に一致。理由: 関係ない変更を巻き込んでコミットする事故を防ぐため。ファイルを個別に指定してステージすること。（認可判断のため、ユーザーの指示なしでは代替経路も禁止）",
      );

      // bash: 非空理由同士の複数一致は記述順で先勝ち
      const twoReasonConfig = {
        ...structuredClone(config),
        bash: {
          allow: [],
          deny: {
            "git * -A *": "一括ステージ禁止",
            "git add -A *": "巻き込み防止",
          },
        },
      };
      const hTwo = await handlerFor(twoReasonConfig);
      const twoRes = await call(hTwo, "bash", { command: "git add -A" });
      blocked(twoRes, "bash 非空理由同士の先勝ち");
      assert.equal(
        twoRes?.reason,
        "bash 拒否「git * -A *」に一致。理由: 一括ステージ禁止（認可判断のため、ユーザーの指示なしでは代替経路も禁止）",
      );

      // bash: 空白のみの理由は空理由同等
      const wsBashConfig = {
        ...structuredClone(config),
        bash: { allow: [], deny: { "git push *": " \n\t " } },
      };
      const hWs = await handlerFor(wsBashConfig);
      const wsRes = await call(hWs, "bash", { command: "git push" });
      blocked(wsRes, "bash 空白のみ理由");
      assert.equal(wsRes?.reason, "bash 拒否「git push *」に一致。認可判断のため、ユーザーの指示なしでは代替経路も禁止。");

      // 非文字列値エントリは無視され、同じオブジェクトの有効エントリは残る
      const hMain = await handlerFor(config);
      allowed(await call(hMain, "bash", { command: "git status" }), "数値理由エントリは無視される");
      allowed(await call(hMain, "bash", { command: "git log" }), "null理由エントリは無視される");
      allowed(await call(hMain, "bash", { command: "git push --dry-run" }), "bash allow 優先");

      // read: 理由あり（複数一致・trim）・空白のみ・allow 優先・同系統ツール・bash 直接読み取り・再帰読み取り
      const secretFileSlash = secretFile.replaceAll("\\", "/");
      for (const toolName of ["read", "find", "grep", "ls"] as const) {
        const res = await call(hMain, toolName, { path: secretFileSlash });
        blocked(res, `${toolName} 理由あり拒否`);
        assert.equal(
          res?.reason,
          `読み取り拒否「${tempRootSlash}/secret/id_rsa」に一致。理由: 秘密鍵の読み取りを防ぐため（認可判断のため、ユーザーの指示なしでは代替経路も禁止）`,
        );
      }
      const catRes = await call(hMain, "bash", { command: `cat '${secretFileSlash}'` });
      blocked(catRes, "bash 直接読み取りの理由あり拒否");
      assert.equal(
        catRes?.reason,
        `読み取り拒否「${tempRootSlash}/secret/id_rsa」に一致。理由: 秘密鍵の読み取りを防ぐため（認可判断のため、ユーザーの指示なしでは代替経路も禁止）`,
      );

      const emptyReadRes = await call(hMain, "read", { path: `${tempRootSlash}/empty/x` });
      blocked(emptyReadRes, "read 空白のみ理由");
      assert.equal(
        emptyReadRes?.reason,
        `読み取り拒否「${tempRootSlash}/empty/**」に一致。認可判断のため、ユーザーの指示なしでは代替経路も禁止。`,
      );
      allowed(await call(hMain, "read", { path: `${tempRootSlash}/secret/allowed.txt` }), "read allow 優先");

      const grepTreeRes = await call(hMain, "bash", { command: `grep -r x '${tempRootSlash}'` });
      blocked(grepTreeRes, "再帰読み取りの理由あり拒否");
      assert.equal(
        grepTreeRes?.reason,
        `再帰読み取り対象内に読み取り拒否「${tempRootSlash}/secret/id_rsa」の保護対象あり。理由: 秘密鍵の読み取りを防ぐため（認可判断のため、ユーザーの指示なしでは代替経路も禁止）`,
      );

      const emptyTreeRes = await call(hMain, "bash", { command: `grep -r x '${emptyDir.replaceAll("\\", "/")}'` });
      blocked(emptyTreeRes, "再帰読み取りの空白のみ理由");
      assert.equal(
        emptyTreeRes?.reason,
        `再帰読み取り対象内に読み取り拒否「${tempRootSlash}/empty/**」の保護対象あり。認可判断のため、ユーザーの指示なしでは代替経路も禁止。`,
      );

      // write: 理由あり（複数一致）・空白のみ・deny 優先・edit・bash 直接書き込み・outsideDefault 非干渉
      for (const res of [
        await call(hMain, "write", { path: ".git/config", content: "x" }),
        await call(hMain, "edit", { path: ".git/config" }),
        await call(hMain, "bash", { command: "touch .git/config" }),
      ]) {
        blocked(res, "write 理由あり拒否");
        assert.equal(
          res?.reason,
          "書き込み拒否「.git/config」に一致。理由: Git の管理設定を壊さないため（認可判断のため、ユーザーの指示なしでは代替経路も禁止）",
        );
      }
      const emptyWriteRes = await call(hMain, "write", { path: "NUL", content: "x" });
      blocked(emptyWriteRes, "write 空白のみ理由");
      assert.equal(
        emptyWriteRes?.reason,
        "書き込み拒否「**/NUL」に一致。認可判断のため、ユーザーの指示なしでは代替経路も禁止。",
      );
      const writeDenyPriority = await call(hMain, "write", { path: ".git/allowed-test", content: "x" });
      blocked(writeDenyPriority, "write は deny 優先を維持");
      assert.equal(
        writeDenyPriority?.reason,
        "書き込み拒否「.git/**」に一致。認可判断のため、ユーザーの指示なしでは代替経路も禁止。",
      );
      const outsideRes = await call(hMain, "write", {
        path: join(homedir(), "pi-tool-filter-reason-outside-never-created.txt"),
        content: "x",
      });
      blocked(outsideRes, "outsideDefault 拒否");
      assert.match(String(outsideRes?.reason), /外部書き込みの未一致時既定値/);
      assert.equal(outsideRes?.reason?.includes("理由:"), false);

      // 旧配列などの非オブジェクト deny だけは空として無視し、他の有効規則と outsideDefault は生きたままにする
      const legacyArrayHandler = await handlerFor({
        read: { allow: [], deny: [secretFileSlash] },
        write: { allow: [], deny: [".git/**"], outsideDefault: "deny" },
        bash: { allow: [], deny: { "git reset --hard *": "変更破棄の保護" } },
      });
      allowed(await call(legacyArrayHandler, "read", { path: secretFileSlash }), "配列 read.deny は無視");
      allowed(await call(legacyArrayHandler, "write", { path: ".git/config", content: "x" }), "配列 write.deny は無視");
      blocked(
        await call(legacyArrayHandler, "write", {
          path: join(homedir(), "pi-tool-filter-legacy-outside-never-created.txt"),
          content: "x",
        }),
        "配列 deny があっても outsideDefault は有効なまま",
      );
      const validBashStillWorks = await call(legacyArrayHandler, "bash", { command: "git reset --hard HEAD" });
      blocked(validBashStillWorks, "配列 deny が他にあっても有効な bash.deny は機能する");
      assert.equal(
        validBashStillWorks?.reason,
        "bash 拒否「git reset --hard *」に一致。理由: 変更破棄の保護（認可判断のため、ユーザーの指示なしでは代替経路も禁止）",
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
      writeFileSync(configPath, originalConfig);
    }
  });
}
