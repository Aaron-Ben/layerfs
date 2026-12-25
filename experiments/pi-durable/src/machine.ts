import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { initialize, openAgent, providers, run, script, type Agent } from "./agent.ts";
import { Book, Notice, Version, boundary, handoffNotice, timeline, type Catalog, type FaultHook, type Point } from "./journal.ts";
import { check, close, Project, samePosition, type Action } from "./project.ts";
import { cancelledCut, review, stopInterrupted, type Plan } from "./recovery.ts";

function checkName(book: Catalog, name: string) {
  check(/^[a-z][a-z0-9-]*$/.test(name) && name !== "main", "请用小写字母开头的英文分支名，可包含数字和短横线。");
  check(!book.lines.some(b => b.name === name), "这个分支名已使用。");
  const reserved = [book.pending, ...book.lines.map(b => b.frozen?.interrupted)];
  check(!reserved.some(op => op?.kind === "fork" && op.name === name), "这个名字属于未完成的分叉，请用新名称。");
}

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
    check(!writable || !line.frozen, "中断现场只读，请用 switch 切回恢复分支。");
    const conv = await h.conversation(line.conversation, ctx);
    const at = (await h.snapshot(Version, line.conversation, ctx))?.at;
    check(conv && at && at.branch === line.name, "对话和分支不匹配。");
    return { book, conv, at, frozen: line.frozen, needsRead: line.needsRead };
  }

  async chat(input: string, plan?: Action[][]) {
    const { conv, book, needsRead } = await this.current(true);
    check(input.trim(), "请提供请求内容。");
    check(!needsRead || (plan?.length === 1 && plan[0].length === 1 && plan[0][0].tool === "read"),
      "交接后请先用 chat read 核实文件。");
    if (book.model) {
      check(!plan && process.env.OPENAI_API_KEY, "真实模型模式需要 OPENAI_API_KEY 和文本请求。");
    } else {
      check(plan?.length && plan.every(group => group.length), "离线模式请输入 read、write、edit 或一个数值。");
      this.agent.fake.setResponses(script(plan));
    }
    return run(this.project, this.agent.harness, conv, input);
  }

  async points() {
    const { conv, book, at, frozen, needsRead } = await this.current();
    const { points, valid } = await timeline(conv);
    const head = await this.project.inspect(at.branch);
    const ready = valid && !book.pending && !frozen && !needsRead && samePosition(at, head);
    return points.map((p, step) => ({ ...p, step, canFork: p.complete && p.handoff !== "start" && ready }));
  }

  async select(step: number) {
    const point = (await this.points())[step];
    check(point, "没有这个位置，请先查看 timeline。");
    await this.project.verify(point.at, false);
    return point;
  }

  async fork(step: number, name: string) {
    const { book, conv, needsRead } = await this.current(true);
    check(!needsRead, "交接后请先用 chat read 核实文件，再分叉。");
    checkName(book, name);
    const point = await this.select(step);
    check(point.handoff !== "start", "交接点只读，请从后面的 read 或其他已核实的位置分叉。");
    check(point.complete, "同一批工具尚未全部返回。此位置只能预览，请选择整批结束的位置。");
    check(point.canFork, "文件或会话状态待核对，请查看 status。");
    const h = this.agent.harness;
    const saved = (await h.snapshotAsOf(Version, conv.id, point.entry, ctx))?.at;
    check(saved && samePosition(point.at, saved), "Pi 历史版本与文件记录不匹配。");
    return this.createFork(book, conv, name, { point, step });
  }

  async recover(name: string, mode: "previous" | "handoff" = "previous") {
    const { book, conv, at } = await this.current();
    checkName(book, name);
    if (mode === "handoff") {
      check(book.pending?.kind === "run" && book.pending.receipt !== undefined, "缺少文件回执，不能从中断文件继续。");
    }
    const observed = await this.project.inspect(at.branch);
    const plan = await review(this.project, this.agent.harness, book, conv, at, observed);
    await this.project.checkUnused(name);
    return this.createFork(book, conv, name, plan, mode);
  }

  private async createFork(book: Catalog, conv: Conversation, name: string,
    selection: Plan | { point: Point; step: number }, mode: "previous" | "handoff" = "previous") {
    const { point, step } = selection;
    const plan = "observed" in selection ? selection : undefined;
    const keep = mode === "handoff";
    let entry = point.entry;
    let source = point.at;
    if (keep) {
      check(plan?.stop && book.pending?.kind === "run" && book.pending.receipt !== undefined,
        "仅支持交接有文件回执的独立写入。");
      entry = book.pending.receipt;
      source = plan.observed;
    }

    // Reserve before the one external call. A crash leaves an inspectable
    // reservation, never an invitation to issue branch.fork a second time.
    await conv.commit(async tx => {
      const state = await tx.doc(Book);
      check(state.current === book.current, "已切换分支。");
      if (plan) {
        const line = state.lines.find(b => b.conversation === conv.id);
        const op = state.pending;
        const prior = book.pending;
        check(line && !line.frozen && prior && (
          (op?.kind === "run" && prior.kind === "run" && op.submission === prior.submission && op.receipt === prior.receipt) ||
          (op?.kind === "fork" && prior.kind === "fork" && op.entry === prior.entry && op.name === prior.name)
        ), "中断记录已变化。");
        line.frozen = { interrupted: prior, observed: plan.observed, destination: name, entry, time: Date.now() };
      } else {
        check(!state.pending, "另有操作。");
      }
      state.pending = { kind: "fork", source, name, entry };
    }, ctx);
    if (plan) {
      if (plan.stop) await stopInterrupted(this.agent.harness, plan.stop);
      await this.project.verify(plan.observed, true);
    }
    const cut = keep ? await cancelledCut(this.agent.harness, conv, entry, source) : entry;
    const child = await this.project.fork(source, name);
    this.fault?.("forked");
    await conv.commit(async tx => {
      const pending = (await tx.doc(Book)).pending;
      check(pending?.kind === "fork" && pending.name === name, "分叉请求已变化。");
      pending.created = child;
    }, ctx);
    await conv.fork(cut, {
      ownership: { kind: "ownerless" },
      // At the read result itself, the parent still offered only read. Its
      // answer unlocked writes later, so that change is outside this fork.
      agent: keep ? { tools: this.agent.readOnly } : point.handoff === "read" ? { tools: null } : undefined,
      init: async (tx, id) => {
        const state = await tx.doc(Book);
        const op = state.pending;
        check(op?.kind === "fork" && op.entry === entry && op.name === name &&
          op.created && samePosition(op.created, child) && samePosition(op.source, source), "分叉回执不匹配。");
        if (keep) {
          const original = state.lines.find(b => b.conversation === conv.id);
          check(original?.frozen && original.frozen.destination === name, "交接来源已变化。");
          original.frozen.entry = cut;
          await tx.appendEntry(Notice, id, {
            data: { source: conv.id, receipt: entry, cancelled: cut, copy: child },
            model: [{ role: "system", content: handoffNotice(child.value), timestamp: Date.now() }],
          });
          await boundary(tx, id, child, "中断后交接");
          state.lines.push({ name, conversation: id, needsRead: child,
            from: `${book.current} · 回执 @${entry} · 取消 @${cut}` });
        } else {
          await boundary(tx, id, child, plan ? "恢复分叉" : "分叉");
          state.lines.push({ name, conversation: id, from: `${book.current} #${step} @${entry}` });
        }
        state.current = name;
        delete state.pending;
      },
    }, ctx);
    return child;
  }

  async switchTo(name: string) {
    const { conv, book } = await this.current();
    check(!book.pending, "有待核对的操作，已暂停切换。");
    const line = book.lines.find(b => b.name === name);
    check(line, "未知分支。");
    const at = (await this.agent.harness.snapshot(Version, line.conversation, ctx))?.at;
    check(at?.branch === name, "没有对应的文件版本。");
    await this.project.verify(line.frozen?.observed ?? at, true);
    await conv.commit(async tx => {
      const state = await tx.doc(Book);
      check(!state.pending && state.current === book.current, "另有操作。");
      state.current = name;
    }, ctx);
    return line.frozen?.observed ?? at;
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
        drift: !samePosition(line.frozen?.observed ?? at, actual) });
    }
    return result;
  }

  async status() {
    const { book, at, conv, frozen, needsRead } = await this.current();
    const pending = frozen?.interrupted ?? book.pending;
    const actual = await this.project.inspect(at.branch);
    const drift = !samePosition(actual, frozen?.observed ?? at);
    const lines = [
      book.model ? `OpenAI · ${book.model}` : "离线脚本模型",
      `${book.current} · Pi 已记录 ${at.value} MiB · ${at.commit}`,
      `LayerFS 当前值 ${actual.value} MiB · ${actual.commit}`,
    ];
    if (pending?.kind === "fork") {
      lines.push(`分叉未完成 · @${pending.entry} → ${pending.name} · ${pending.created ? "有回执" : "无回执"}`);
      try {
        lines.push(`目标分支已存在 · ${(await this.project.inspect(pending.name)).commit} · 尚未绑定，不接管`);
      } catch (error) {
        lines.push(`无法确认目标分支 · ${String(error)}`);
      }
    } else if (pending) {
      const record = await (await this.agent.harness.submission(pending.submission, ctx))?.status(ctx);
      const status = record?.status === "placed" ? "已接收，尚未完成" :
        record?.status === "unanswered" && record.reason === "aborted" ? "已停止，没有最终回答" : record?.status;
      lines.push(`请求 ${pending.submission} · ${status ?? "状态未知"}`);
      if (pending.intent) lines.push(`工具 ${pending.intent.action.tool} · 任务 ${pending.intent.task} · 缺少文件回执`);
      else if (pending.receipt) lines.push(`已有文件回执 @${pending.receipt} · 回执不能代替工具结果`);
    }
    if (drift) lines.push(frozen ? "文件头与封存记录不同。" : "文件头与 Pi 记录不同。");
    if (needsRead && !pending && !drift) lines.push("交接后请先用 chat read 核实文件，再编辑或分叉。");
    if (frozen) {
      lines.push(`中断现场只读 · 封存时 ${frozen.observed.value} MiB · ${frozen.observed.commit}`);
      lines.push(book.pending ? `恢复到 ${frozen.destination} 时再次中断，待核对，禁止重发。` :
        `已从 @${frozen.entry} 另开，输入 switch ${frozen.destination} 返回。`);
    } else if (book.pending) {
      lines.push("待核对 · 已暂停写入，不重发操作。");
      try {
        const plan = await review(this.project, this.agent.harness, book, conv, at, actual);
        const base = plan.point.at;
        lines.push(`可恢复起点 #${plan.step} @${plan.point.entry} · ${base.value} MiB · ${base.commit}`);
        if (plan.stop) lines.push("起点与当前文件的差异", await this.project.diff(base, actual));
        lines.push(`输入 recover rescued 将${plan.stop ? "停止旧任务，" : ""}保留原分支为只读，从 ${base.value} MiB 另开。可换新名称。`);
        if (plan.stop && book.pending.kind === "run" && book.pending.receipt !== undefined) {
          lines.push(`也可输入 handoff continued，保留取消记录和 ${actual.value} MiB 的文件，再用 chat read 核实。`);
        }
      } catch (error) {
        lines.push(`暂不能恢复 · ${String(error)}`);
      }
    }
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
