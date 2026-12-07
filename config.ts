import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { DenyRules, FilterConfig, RuleConfig } from "./types.ts";

// プロジェクトの .pi/settings.json で上書きできないよう、Pi の settings.json ではなく専用のファイルに置く。
const CONFIG_FILE_NAME = "pi-tool-filter.jsonc";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function stripJsonComments(source: string): string {
  let result = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (char === "\n") {
        lineComment = false;
        result += char;
      } else result += " ";
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        result += "  ";
        index += 1;
      } else result += char === "\n" ? "\n" : " ";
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
    } else result += char;
  }
  return result.replace(/,\s*([}\]])/g, "$1");
}

function denyRecord(value: unknown): DenyRules {
  if (!isRecord(value)) return {};
  const result: DenyRules = {};
  for (const [pattern, reason] of Object.entries(value)) {
    if (typeof reason === "string") result[pattern] = reason;
  }
  return result;
}

function readRule(value: unknown): RuleConfig {
  if (!isRecord(value)) return { allow: [], deny: {} };
  return { allow: stringArray(value.allow), deny: denyRecord(value.deny) };
}

export function loadConfig(): FilterConfig | null {
  try {
    const parsed: unknown = JSON.parse(
      stripJsonComments(readFileSync(join(getAgentDir(), CONFIG_FILE_NAME), "utf8")),
    );
    if (!isRecord(parsed) || !isRecord(parsed.write)) return null;
    const write = parsed.write;
    const outsideDefault = write.outsideDefault;
    if (outsideDefault !== "allow" && outsideDefault !== "deny") return null;
    return {
      read: readRule(parsed.read),
      write: readRule(write),
      outsideDefault,
      bash: readRule(parsed.bash),
    };
  } catch {
    return null;
  }
}
