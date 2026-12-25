import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { initialize, openAgent, providers, run, script, type Agent } from "./agent.ts";
import { Book, Version, boundary, timeline, type FaultHook, type Point } from "./journal.ts";
import { check, close, Project, type Action } from "./project.ts";

export class Machine {
  readonly project: Project;
  readonly agent: Agent;
  readonly fault?: FaultHook;

  constructor(project: Project, agent: Agent, fault?: FaultHook) {
    this.project = project;
    this.agent = agent;
    this.fault = fault;
  }

  async current(writable = false) {
    const h = this.agent.harness;
    const book = await h.snapshot(Book, ctx);
    check(book, "缺少已确认的项目记录。请保留目录并检查初始化过程。");
    check(!writable || !book.pending, "有待核对的操作，已暂停写入。请用 status 查看。");
    const line = book.lines.find(b => b.name === book.current);
    check(line, "找不到当前路线。");
    const conv = await h.conversation(line.conversation, ctx);
    const at = (await h.snapshot(Version, line.conversation, ctx))?.at;
    check(conv && at && at.branch === line.name, "对话和分支不匹配。");
    return { book, conv, at };
  }

  async chat(input: string, plan?: Action[][]) {
    const { conv, book } = await this.current(true);
    check(input.trim(), "请提供请求内容。");
    if (book.model) {
      check(!plan && process.env.OPENAI_API_KEY, "真实模型模式需要 OPENAI_API_KEY 和文本请求。");
    } else {
      check(plan?.length && plan.every(group => group.length), "离线模式请输入 read、write、edit 或一个数值。");
      this.agent.fake.setResponses(script(plan));
    }
    return run(this.project, this.agent.harness, conv, input);
  }

  async points() {
    const { conv, book, at } = await this.current();
    const { points, valid } = await timeline(conv);
    const head = await this.project.inspect(at.branch);
    const ready = valid && !book.pending && head.id === at.id && head.commit === at.commit && head.root === at.root;
    return points.map((p, step) => ({ ...p, step, canFork: p.complete && ready }));
  }

  async select(step: number) {
    const point = (await this.points())[step];
    check(point, "没有这个位置，请先查看 timeline。");
    await this.project.verify(point.at, false);
    return point;
  }

  async fork(step: number, name: string) {
    const { book, conv } = await this.current(true);
    check(/^[a-z][a-z0-9-]*$/.test(name) && name !== "main", "请用小写字母开头的英文分支名，可包含数字和短横线。");
    check(!book.lines.some(b => b.name === name), "这个分支名已使用。");
    const point = await this.select(step);
    check(point.complete, "同一批工具尚未全部返回。此位置只能预览，请选择整批结束的位置。");
    check(point.canFork, "文件或会话状态待核对，请查看 status。");
    const entry = point.entry;
    const source = point.at;
    const h = this.agent.harness;
    const saved = (await h.snapshotAsOf(Version, conv.id, entry, ctx))?.at;
    check(saved && saved.commit === source.commit && saved.root === source.root && saved.id === source.id &&
      saved.branch === source.branch, "Pi 历史版本与文件记录不匹配。");

    // Reserve before the one external call. A crash leaves an inspectable
    // reservation, never an invitation to issue branch.fork a second time.
    await conv.commit(async tx => {
      const state = await tx.doc(Book);
      check(!state.pending && state.current === book.current, "已切换分支或另有操作。");
      state.pending = { kind: "fork", source, name, entry };
    }, ctx);
    const child = await this.project.fork(source, name);
    this.fault?.("forked");
    await conv.commit(async tx => {
      const pending = (await tx.doc(Book)).pending;
      check(pending?.kind === "fork" && pending.name === name, "分叉请求已变化。");
      pending.created = child;
    }, ctx);
    await conv.fork(entry, {
      ownership: { kind: "ownerless" },
      init: async (tx, id) => {
        const state = await tx.doc(Book);
        const op = state.pending;
        check(op?.kind === "fork" && op.entry === entry && op.created?.id === child.id, "分叉回执不匹配。");
        await boundary(tx, id, child, "分叉");
        state.lines.push({ name, conversation: id, from: `${book.current} #${step} @${entry}` });
        state.current = name;
        delete state.pending;
      },
    }, ctx);
    return child;
  }

  async switchTo(name: string) {
    const { conv, book } = await this.current(true);
    const line = book.lines.find(b => b.name === name);
    check(line, "未知分支。");
    const at = (await this.agent.harness.snapshot(Version, line.conversation, ctx))?.at;
    check(at?.branch === name, "没有对应的文件版本。");
    await this.project.verify(at, true);
    await conv.commit(async tx => {
      const state = await tx.doc(Book);
      check(!state.pending && state.current === book.current, "另有操作。");
      state.current = name;
    }, ctx);
    return at;
  }

  async history(point?: Point) {
    const { conv } = await this.current();
    return (await conv.context(ctx, point && { at: point.entry })).messages;
  }

  async branches() {
    const { book } = await this.current();
    const result = [];
    for (const line of book.lines) {
      const at = (await this.agent.harness.snapshot(Version, line.conversation, ctx))?.at;
      check(at?.branch === line.name, "对话分支记录缺失。");
      const actual = await this.project.inspect(line.name);
      result.push({ ...line, ...actual, current: line.name === book.current,
        drift: actual.id !== at.id || actual.commit !== at.commit || actual.root !== at.root });
    }
    return result;
  }

  async status() {
    const { book, at } = await this.current();
    const pending = book.pending;
    const actual = await this.project.inspect(at.branch);
    const drift = actual.id !== at.id || actual.commit !== at.commit || actual.root !== at.root;
    const lines = [
      book.model ? `OpenAI · ${book.model}` : "离线脚本模型",
      `${book.current} · Pi 已记录 ${at.value} MiB · ${at.commit}`,
      `LayerFS 当前值 ${actual.value} MiB · ${actual.commit}`,
    ];
    if (pending?.kind === "fork") {
      lines.push(`分叉未完成 · @${pending.entry} → ${pending.name} · ${pending.created ? "有回执" : "无回执"}`);
      try {
        lines.push(`目标分支已存在 · ${(await this.project.inspect(pending.name)).commit} · 尚未绑定`);
      } catch (error) {
        lines.push(`无法确认目标分支 · ${String(error)}`);
      }
    } else if (pending) {
      lines.push(`请求 ${pending.submission} 未结算`);
      if (pending.intent) lines.push(`工具 ${pending.intent.action.tool} · 任务 ${pending.intent.task} · 缺少文件回执`);
      else if (pending.receipt) lines.push(`已有文件回执 @${pending.receipt} · 仍须核对工具结果`);
    }
    if (drift) lines.push("文件头与 Pi 记录不同。");
    if (pending || drift) lines.push("待核对 · 不重发操作。请保留此目录，用新的 --home 继续独立实验。");
    return lines.join("\n");
  }
}

export type Options = { home: string; create?: boolean; model?: string; fault?: FaultHook };

// SQLite holds only an OS-released process lock here. No second source of session data.
export async function withMachine<T>(options: Options, work: (machine: Machine) => Promise<T>) {
  const { home, create, fault, model } = options;
  const catalog = providers(model);
  if (create) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    check(!readdirSync(home).length, "目录非空，未覆盖。请用新的 --home，或查看已有 timeline。");
  } else {
    check(existsSync(join(home, "pi.sqlite")) && existsSync(join(home, "layerfs")),
      "找不到完整实验目录。请先运行 init 或 demo。");
  }
  const lock = new DatabaseSync(join(home, "owner.lock"));
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      throw new Error(`未取得实验目录独占锁 · ${String(error)}`);
    }
    check(!create || !existsSync(join(home, "pi.sqlite")), "已有实验，未覆盖。");
    const project = new Project(home);
    const agent = await openAgent(project, catalog, fault);
    try {
      if (create) await initialize(project, agent, model);
      return await work(new Machine(project, agent, fault));
    } finally {
      await agent.harness.close(ctx);
    }
  } finally {
    lock.close();
    close();
  }
}
