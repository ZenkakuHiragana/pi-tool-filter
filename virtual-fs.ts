// 一回の検査（最上位の bash コマンド一つ）の中で書かれたかもしれないファイルの中身とリンクを記録する。
// スクリプトの実行、< の入力、cat の中身、リンクの解決、glob のときに、ディスクより先にこの記録を見る。
// 分岐の中の書き込みは「起きたかもしれない」ので、元の姿を残したまま姿を足す（読み出しはありうる姿すべての和）。
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { UNKNOWN } from "./shell-value.ts";

export const MAX_SCRIPT_BYTES = 512 * 1024;
const MAX_CONTENT_LENGTH = 1024 * 1024;
// 一回の検査で同時に持つ中身の総量（上書きや削除で要らなくなった中身は数えない）。超える書き込みは中身不明にする。
const MAX_TOTAL_CONTENT_LENGTH = 16 * 1024 * 1024;
const MAX_SHAPES = 16;
// シンボリックリンクをたどる段数。OS がたどる上限（Linux の 40）以上にしておき、それより長い連鎖は OS も開けない。
const MAX_LINK_HOPS = 40;

function contentLength(shapes: readonly FileShape[] | undefined): number {
  return (shapes ?? []).reduce((sum, shape) => sum + (shape.kind === "content" ? shape.text.length : 0), 0);
}

export type FileShape =
  | { readonly kind: "content"; readonly text: string }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "directory" }
  | { readonly kind: "absent" }
  | { readonly kind: "disk" }
  // ディレクトリをコピーした先。記録の無い配下は、コピー元のディスクの中身と同じ。
  | { readonly kind: "copyOf"; readonly source: string };

// texts はありうる中身（値の分からない部分は UNKNOWN を含む）。unknown は、中身がまるごと分からない姿があることを表す。
export type FileContents = { readonly texts: readonly string[]; readonly unknown: boolean };

const NO_CONTENTS: FileContents = { texts: [], unknown: false };
const UNKNOWN_CONTENTS: FileContents = { texts: [], unknown: true };

function keyOf(path: string): string {
  const normalized = resolve(path).replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function ancestorsOf(path: string): string[] {
  const result: string[] = [];
  let current = resolve(path);
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return result;
    result.push(parent);
    current = parent;
  }
}

function mergeContents(parts: readonly FileContents[]): FileContents {
  const texts = new Set<string>();
  let unknown = false;
  for (const part of parts) {
    for (const text of part.texts) texts.add(text);
    unknown ||= part.unknown;
  }
  return { texts: [...texts], unknown };
}

export function readDiskText(path: string, allowNul = false): FileContents {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return NO_CONTENTS;
    if (stat.size > MAX_SCRIPT_BYTES) return UNKNOWN_CONTENTS;
    const text = readFileSync(path, "utf8");
    return text.includes("\u0000") && !allowNul ? UNKNOWN_CONTENTS : { texts: [text], unknown: false };
  } catch {
    return NO_CONTENTS;
  }
}

function diskStat(path: string): "file" | "directory" | undefined {
  try {
    const stat = statSync(path);
    return stat.isDirectory() ? "directory" : "file";
  } catch {
    return undefined;
  }
}

export class VirtualFs {
  private shapes = new Map<string, { path: string; shapes: FileShape[] }>();
  // 親ディレクトリの鍵ごとの、記録のある子の鍵（一覧のたびに全記録を見ないように）。
  private children = new Map<string, Set<string>>();
  private totalContentLength = 0;
  // ハードリンク（同じファイルの別の名前）。両向きに記録する。どの名前への書き込みも同じ組の名前すべての中身にし、パスの判定では組の名前も判定する。
  private hardLinks = new Map<string, string[]>();
  // 記録が変わるたびに進む版と、版ごとに触ったパス（ループの不動点の判定と拡大に使う）。
  private versionCounter = 0;
  private readonly touchLog: Array<{ version: number; path: string }> = [];

  get version(): number {
    return this.versionCounter;
  }

  // version より後に記録を変えたパス。touchLog は版の順に並んでいるので、二分探索で始まりを探す。
  touchedSince(version: number): string[] {
    let low = 0;
    let high = this.touchLog.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.touchLog[middle].version > version) high = middle;
      else low = middle + 1;
    }
    return [...new Set(this.touchLog.slice(low).map((entry) => entry.path))];
  }

  private record(path: string, added: readonly FileShape[], conditional: boolean): void {
    const key = keyOf(path);
    const previous = this.shapes.get(key)?.shapes;
    const current = previous ?? [{ kind: "disk" } as FileShape];
    const next = conditional ? [...current, ...added] : [...added];
    const unique = new Map<string, FileShape>();
    for (const shape of next) unique.set(JSON.stringify(shape), shape);
    const shapes = unique.size > MAX_SHAPES ? [{ kind: "content", text: UNKNOWN } as FileShape] : [...unique.values()];
    if (previous && JSON.stringify(previous) === JSON.stringify(shapes)) return;
    this.totalContentLength += contentLength(shapes) - contentLength(previous);
    if (!previous) {
      const parentKey = keyOf(dirname(resolve(path)));
      const names = this.children.get(parentKey) ?? new Set<string>();
      names.add(key);
      this.children.set(parentKey, names);
    }
    this.shapes.set(key, { path: resolve(path), shapes });
    this.versionCounter += 1;
    this.touchLog.push({ version: this.versionCounter, path: resolve(path) });
  }

  // path が指しうる実際のパス（この検査の中で作ったリンクを、path 自身と親についてたどる）。
  // リンクの記録に、ほかの姿（元のディスク、消した、書いた中身など）も混ざっていれば、path 自身も含める。
  // 元のディスクの姿（disk）は、さらに上の親のリンクで解く。
  private throughLinks(path: string, hops = 0, seen = new Set<string>()): string[] {
    const absolute = resolve(path);
    if (hops > MAX_LINK_HOPS || seen.has(keyOf(absolute))) return [absolute];
    seen.add(keyOf(absolute));
    const results = new Set<string>();
    for (const candidate of [absolute, ...ancestorsOf(absolute)]) {
      const entry = this.shapes.get(keyOf(candidate));
      if (!entry) continue;
      const rest = relative(candidate, absolute);
      for (const shape of entry.shapes) {
        if (shape.kind === "link") for (const target of this.throughLinks(join(shape.target, rest), hops + 1, seen)) results.add(target);
      }
      if (entry.shapes.some((shape) => shape.kind !== "link" && shape.kind !== "disk")) results.add(absolute);
      if (!entry.shapes.some((shape) => shape.kind === "disk")) return [...results];
    }
    results.add(absolute);
    return [...results];
  }

  // ディレクトリの中の名前としての path（rm、ln、mkdir が作る・消す名前）。親だけをリンクでたどり、path 自身がリンクでもたどらない。
  private entryPaths(path: string): string[] {
    const absolute = resolve(path);
    return this.throughLinks(dirname(absolute)).map((directory) => join(directory, basename(absolute)));
  }

  // path とハードリンクでつながった名前すべて（path 自身を含む）。
  private hardLinkGroup(path: string): string[] {
    const group = new Map<string, string>([[keyOf(path), resolve(path)]]);
    const queue = [resolve(path)];
    while (queue.length > 0) {
      const current = queue.pop()!;
      for (const other of this.hardLinks.get(keyOf(current)) ?? []) {
        if (group.has(keyOf(other))) continue;
        group.set(keyOf(other), other);
        queue.push(other);
      }
    }
    return [...group.values()];
  }

  // 書き込みの記録を、ハードリンクの組の名前すべてに付ける。
  private recordFile(path: string, shapes: readonly FileShape[], conditional: boolean): void {
    for (const name of this.hardLinkGroup(path)) this.record(name, shapes, conditional);
  }

  // texts が undefined なら中身の分からない書き込み。リンクを通した書き込みは、リンクの先へ書く（先が複数なら、どれに書くかは決まらない）。
  write(path: string, texts: readonly string[] | undefined, conditional: boolean, append = false): void {
    const targets = this.throughLinks(path);
    const branchConditional = conditional || targets.length > 1;
    for (const target of targets) {
      if (texts === undefined) {
        this.recordFile(target, [{ kind: "content", text: UNKNOWN }], branchConditional);
        continue;
      }
      let values = [...texts];
      if (append) {
        // 分からない姿があっても、分かる中身への追記は分かる中身として残す。
        const previous = this.read(target);
        const bases = [...(previous.texts.length > 0 ? previous.texts : previous.unknown ? [] : [""]), ...(previous.unknown ? [UNKNOWN] : [])];
        values = bases.flatMap((base) => values.map((text) => base + text)).slice(0, MAX_SHAPES);
      }
      // 置き換える書き込みなら、今の中身は要らなくなるので総量から除いて見積もる。
      let projected = this.totalContentLength - (branchConditional ? 0 : contentLength(this.shapes.get(keyOf(target))?.shapes));
      this.recordFile(target, values.map((text): FileShape => {
        if (text.length > MAX_CONTENT_LENGTH || projected + text.length > MAX_TOTAL_CONTENT_LENGTH) return { kind: "content", text: UNKNOWN };
        projected += text.length;
        return { kind: "content", text };
      }), branchConditional);
    }
  }

  remove(path: string, conditional: boolean, recursive = false): void {
    const entries = this.entryPaths(path);
    const branchConditional = conditional || entries.length > 1;
    for (const entry of entries) {
      // 確実に消した名前は、ハードリンクの組から外れる（ほかの名前の中身は残る）。
      if (!branchConditional) this.unlinkName(entry);
      this.record(entry, [{ kind: "absent" }], branchConditional);
      if (!recursive) continue;
      const prefix = keyOf(entry) + "/";
      for (const [key, recorded] of [...this.shapes]) if (key.startsWith(prefix)) this.record(recorded.path, [{ kind: "absent" }], branchConditional);
    }
  }

  makeDirectory(path: string, conditional: boolean): void {
    const entries = this.entryPaths(path);
    for (const entry of entries) {
      if (this.isDirectory(entry)) continue;
      this.record(entry, [{ kind: "directory" }], conditional || entries.length > 1);
    }
  }

  // target は絶対パス。
  link(path: string, target: string, conditional: boolean): void {
    const entries = this.entryPaths(path);
    for (const entry of entries) this.record(entry, [{ kind: "link", target: resolve(target) }], conditional || entries.length > 1);
  }

  // ハードリンク。中身はリンク先の写しで、それ以後はどちらの名前への書き込みも両方の中身になる。パスの判定ではリンク先も判定する。
  hardLink(path: string, target: string, conditional: boolean): void {
    if (!conditional) this.unlinkName(path);
    this.copy(target, path, conditional);
    const add = (from: string, to: string) => this.hardLinks.set(keyOf(from), [...new Set([...(this.hardLinks.get(keyOf(from)) ?? []), resolve(to)])]);
    add(path, target);
    add(target, path);
  }

  // 名前をハードリンクの組から外す。
  private unlinkName(path: string): void {
    const key = keyOf(path);
    for (const other of this.hardLinks.get(key) ?? []) {
      const rest = (this.hardLinks.get(keyOf(other)) ?? []).filter((name) => keyOf(name) !== key);
      if (rest.length > 0) this.hardLinks.set(keyOf(other), rest);
      else this.hardLinks.delete(keyOf(other));
    }
    this.hardLinks.delete(key);
  }

  // ディレクトリをコピーした先の配下なら、対応するコピー元のパス（ディスクで調べる先）。
  diskAlias(path: string): string | undefined {
    const absolute = resolve(path);
    for (const candidate of [absolute, ...ancestorsOf(absolute)]) {
      const entry = this.shapes.get(keyOf(candidate));
      const copy = entry?.shapes.find((shape): shape is { kind: "copyOf"; source: string } => shape.kind === "copyOf");
      if (copy) {
        const rest = relative(candidate, absolute);
        return rest === "" ? copy.source : join(copy.source, rest);
      }
      if (entry) return undefined;
    }
    return undefined;
  }

  // ディレクトリでありうるか（リンクを通した先のどれかがディレクトリ）。
  isDirectory(path: string): boolean {
    return this.throughLinks(path).some((target) => {
      const entry = this.shapes.get(keyOf(target));
      if (entry?.shapes.some((shape) => shape.kind === "directory" || shape.kind === "copyOf")) return true;
      if (entry && !entry.shapes.some((shape) => shape.kind === "disk")) return false;
      return diskStat(this.diskAlias(target) ?? target) === "directory";
    });
  }

  // あるかもしれないか。
  exists(path: string): boolean {
    const entry = this.shapes.get(keyOf(path));
    if (entry?.shapes.some((shape) => shape.kind !== "absent" && shape.kind !== "disk")) return true;
    if (entry && !entry.shapes.some((shape) => shape.kind === "disk")) return false;
    return diskStat(this.diskAlias(path) ?? path) !== undefined;
  }

  // ディレクトリの中の名前（ディスクの名前から確実に消した名前を除き、この検査の中で作ったかもしれない名前を加える）。
  list(directory: string, diskNames: readonly string[]): string[] {
    const parentKey = keyOf(directory);
    const names = new Set(diskNames);
    for (const childKey of this.children.get(parentKey) ?? []) {
      const entry = this.shapes.get(childKey);
      if (!entry) continue;
      const name = basename(entry.path);
      if (entry.shapes.every((shape) => shape.kind === "absent")) names.delete(name);
      else if (entry.shapes.some((shape) => shape.kind !== "absent")) names.add(name);
    }
    return [...names];
  }


  copy(source: string, destination: string, conditional: boolean): void {
    // リンクを通したコピー元（vlink/sub）は、リンクの先（vdir/sub）の記録を写す。先が複数なら、どれを写したかは決まらない。
    const sources = this.throughLinks(source);
    for (const from of sources) this.copyFrom(from, destination, conditional || sources.length > 1);
  }

  private copyFrom(source: string, destination: string, conditional: boolean): void {
    if (this.isDirectory(source)) {
      // ディレクトリのコピー: 記録の無い配下はコピー元のディスクと同じ。この検査の中で書いた配下の記録は写す。宛先の名前は親のリンクでたどる。
      const sourceKey = keyOf(source) + "/";
      const written = [...this.shapes.values()].filter((entry) => keyOf(entry.path).startsWith(sourceKey));
      const entries = this.entryPaths(destination);
      for (const entry of entries) {
        const entryConditional = conditional || entries.length > 1;
        this.record(entry, [{ kind: "copyOf", source: this.diskAlias(source) ?? resolve(source) }], entryConditional);
        for (const recorded of written) this.record(join(entry, relative(source, recorded.path)), recorded.shapes, entryConditional);
      }
      return;
    }
    // 写しは中身をそのまま持つ（NUL を含む一覧も写す）。
    const contents = this.read(source, 0, new Map(), true);
    // 分からない姿があっても、分かる中身は写す（分からない姿も一緒に残す）。
    if (contents.texts.length > 0) this.write(destination, contents.texts, conditional);
    else if (!contents.unknown) this.write(destination, [""], conditional);
    if (contents.unknown) this.write(destination, undefined, conditional || contents.texts.length > 0);
  }

  // NUL を含むファイル（--files0-from の一覧）も中身として読む（リンクの先も）。
  readAllowingNul(path: string): FileContents {
    return this.read(path, 0, new Map(), true);
  }

  // ありうる中身すべて。記録が無ければディスク。リンクの先は一度だけ読む（memo。循環は読めないものとして扱う）。
  // allowNul はディスクの NUL を含むファイルも中身として読むこと（スクリプトとしてはふつう読まない）。
  read(path: string, hops = 0, memo = new Map<string, FileContents>(), allowNul = false): FileContents {
    if (hops > MAX_LINK_HOPS) return NO_CONTENTS;
    const absolute = resolve(path);
    const memoKey = keyOf(absolute);
    const known = memo.get(memoKey);
    if (known) return known;
    memo.set(memoKey, NO_CONTENTS);
    const contents = this.readUncached(absolute, hops, memo, allowNul);
    memo.set(memoKey, contents);
    return contents;
  }

  private readUncached(absolute: string, hops: number, memo: Map<string, FileContents>, allowNul: boolean): FileContents {
    const exact = this.shapes.get(keyOf(absolute));
    if (exact) return mergeContents(exact.shapes.map((shape) => this.readShape(shape, absolute, "", hops, memo, allowNul)));
    for (const ancestor of ancestorsOf(absolute)) {
      const entry = this.shapes.get(keyOf(ancestor));
      if (!entry) continue;
      const rest = relative(ancestor, absolute);
      return mergeContents(entry.shapes.map((shape) => this.readShape(shape, absolute, rest, hops, memo, allowNul)));
    }
    return readDiskText(absolute, allowNul);
  }

  private readShape(shape: FileShape, absolute: string, rest: string, hops: number, memo: Map<string, FileContents>, allowNul: boolean): FileContents {
    switch (shape.kind) {
      case "content":
        if (rest !== "") return NO_CONTENTS;
        // 中身がまるごと分からない書き込みだけを不明にする。一部が分からない中身は、目印を含んだまま渡す（検査する側が値の分からない部分として扱う）。
        return shape.text === UNKNOWN ? UNKNOWN_CONTENTS : { texts: [shape.text], unknown: false };
      case "link":
        return this.read(rest === "" ? shape.target : join(shape.target, rest), hops + 1, memo, allowNul);
      case "directory":
        return rest === "" ? NO_CONTENTS : readDiskText(absolute, allowNul);
      case "absent":
        return NO_CONTENTS;
      case "copyOf":
        return rest === "" ? NO_CONTENTS : readDiskText(join(shape.source, rest), allowNul);
      case "disk":
        return readDiskText(absolute, allowNul);
    }
  }

  // リンクをたどった先のパス（パス自身か親がこの検査の中で作ったリンクのとき）。includeHard なら、ハードリンクの組の名前も含める。
  // 幅優先で、同じパスは一度だけ広げる（循環や枝分かれの多いリンクで時間が爆発しないように）。
  linkTargets(path: string, includeHard = true): string[] {
    const results = new Map<string, string>();
    const seen = new Set<string>();
    let frontier = [resolve(path)];
    for (let hop = 0; hop <= MAX_LINK_HOPS && frontier.length > 0; hop += 1) {
      const next: string[] = [];
      for (const absolute of frontier) {
        if (seen.has(keyOf(absolute))) continue;
        seen.add(keyOf(absolute));
        if (includeHard) {
          for (const name of this.hardLinkGroup(absolute)) if (keyOf(name) !== keyOf(absolute)) results.set(keyOf(name), name);
        }
        for (const candidate of [absolute, ...ancestorsOf(absolute)]) {
          const entry = this.shapes.get(keyOf(candidate));
          if (!entry) continue;
          const rest = relative(candidate, absolute);
          for (const shape of entry.shapes) {
            if (shape.kind !== "link") continue;
            const target = rest === "" ? shape.target : join(shape.target, rest);
            results.set(keyOf(target), target);
            next.push(target);
          }
        }
      }
      frontier = next;
    }
    return [...results.values()];
  }

}
