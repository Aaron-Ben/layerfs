import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Result } from "../../../api/node/src/index.js";

// Use only the addon built by this experiment, even if the shell targets another install.
process.env.LAYERFS_NATIVE = fileURLToPath(new URL("../.build/layerfs.node", import.meta.url));
const { client, close } = await import("../../../api/node/src/index.js");
export { close };

const project = "lab/window";
const path = "/config.ts";
const opts = { caller: "pi-durable-experiment", detail: true };
export type Position = { branch: string; id: string; commit: string; root: string; value: number };
export type Action = { tool: "read" } | { tool: "edit" | "write"; value: number };

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function size(value: number) {
  check(Number.isSafeInteger(value) && value > 0, "预读窗口必须为正整数 MiB。");
  return value;
}

const source = (n: number) => `export const config = { readAhead: ${size(n)} };\n`;

function field(row: Result, key: string) {
  const value = row[key];
  check(typeof value === "string" && value.length > 0, `LayerFS 未返回 ${key}`);
  return value;
}

export class Project {
  readonly fs: ReturnType<typeof client>;
  readonly home: string;

  constructor(home: string) {
    this.home = home;
    this.fs = client({ root: join(home, "layerfs") });
  }

  async create() {
    const seed = join(this.home, "seed");
    mkdirSync(seed, { mode: 0o700 });
    writeFileSync(join(seed, "config.ts"), source(1), { flag: "wx" });
    await this.fs.store.create("lab", opts);
    await this.fs.project.init(project, seed, opts);
    const initial = await this.fs.branch.fork(project, "original", "main", opts);
    const head = await this.inspect("original");
    check(initial.commit === head.commit && initial.root === head.root && head.value === 1, "初始版本不匹配。");
    return head;
  }

  async inspect(branch: string): Promise<Position> {
    const head = await this.fs.branch.get(project, branch, opts);
    const commit = field(head, "commit");
    const root = field(head, "root");
    const text = await this.read({ branch, commit, root });
    const value = size(Number(/^export const config = \{ readAhead: (\d+) \};\n$/.exec(text)?.[1]));
    return { branch, id: field(head, "id"), commit, root, value };
  }

  async read(at: Pick<Position, "branch" | "commit" | "root">) {
    const row = await this.fs.file.read(project, at.branch, path, { ...opts, at: at.commit });
    check(row.commit === at.commit && row.root === at.root && !row.line_truncated && !row.next_line,
      "历史文件版本不匹配或不完整。");
    return field(row, "text");
  }

  async verify(pos: Position, latest: boolean) {
    const head = await this.fs.branch.get(project, pos.branch, opts);
    check(head.id === pos.id && (!latest || (pos.commit === head.commit && pos.root === head.root)),
      `分支 ${pos.branch} 已在外部变化，停止操作。`);
    check((await this.read(pos)) === source(pos.value), "文件内容与检查点不一致。");
  }

  async fork(at: Position, name: string) {
    const receipt = await this.fs.branch.fork(project, name, at.branch, { ...opts, at: at.commit });
    const child = await this.inspect(name);
    check(receipt.commit === at.commit && receipt.root === at.root && receipt.branch === name &&
      child.commit === at.commit && child.root === at.root && child.value === at.value && child.id !== at.id,
      "新分支与选中版本不一致。");
    return child;
  }

  async apply(at: Position, action: Action, task: number): Promise<Position> {
    await this.verify(at, true);
    if (action.tool === "read" || action.value === at.value) return at;
    const options = {
      ...opts, expected: at.commit, unchanged_since: at.commit,
      message: `Pi task ${task} · ${action.tool} config.ts`,
    };
    const result = action.tool === "write"
      ? await this.fs.file.write(project, at.branch, path, source(action.value), options)
      : await this.fs.file.edit(project, at.branch, path, {
          ...options, old_string: source(at.value).trim(), new_string: source(action.value).trim(),
        });
    check(result.outcome === "committed" && result.parent === at.commit && !result.merged &&
      result.branch === at.branch, "写入回执异常，请核对文件。");
    const next = { ...at, value: action.value, commit: field(result, "commit"), root: field(result, "root") };
    await this.verify(next, true);
    return next;
  }

  async diff(from: Position, to: Position) {
    if (from.commit === to.commit) return "无文件变更";
    const row = await this.fs.commit.diff(project, to.commit, { ...opts, path, from: from.commit, with: ["patch"] });
    check(row.from === from.commit && row.to === to.commit && row.from_root === from.root && row.to_root === to.root &&
      Array.isArray(row.items) && row.items.length === 1 && !row.next_cursor, "差异与检查点不一致。");
    const item = row.items[0];
    check(item && typeof item === "object" && "hunks" in item && Array.isArray(item.hunks) && !item.hunks_omitted,
      "没有完整的文本差异。");
    const lines = [path];
    for (const hunk of item.hunks) {
      check(hunk && typeof hunk === "object" && "op" in hunk && "text" in hunk, "无效差异。");
      if (hunk.op !== " ") lines.push(`${hunk.op} ${hunk.text}`);
    }
    return lines.join("\n");
  }
}
