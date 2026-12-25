import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as say, fauxProvider, fauxToolCall as call } from "@earendil-works/pi-ai/providers/faux";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { configure, createRegistry, defineExtension, Harness, InboxDoc, LiveDoc, type Conversation } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Book, Version, boundary, checkLast, timeline, tools, type FaultHook } from "./journal.ts";
import { check, samePosition, size, type Action, type Project } from "./project.ts";

export function providers(remote?: string) {
  const fake = fauxProvider();
  const models = createModels();
  models.setProvider(fake.provider);
  models.setProvider(openaiProvider());
  if (remote) check(models.getModel("openai", remote), "Pi 无法识别指定模型。");
  return { fake, models };
}

export async function openAgent(project: Project, catalog: ReturnType<typeof providers>, fault?: FaultHook) {
  const { models, fake } = catalog;
  const registry = createRegistry();
  const registered = tools(project, fault);
  registry.install(defineExtension({ name: "config", tools: registered }));
  const storage = await openNodeSqliteStorage(join(project.home, "pi.sqlite"));
  const harness = await Harness.open(storage, {
    models, registry,
    settings: { toolExecution: "sequential", retry: { enabled: false }, stream: { maxRetries: 0 },
      compaction: { enabled: false } },
  }, ctx);
  return { fake, harness, readOnly: registered.filter(t => t.name === "read") };
}

export type Agent = Awaited<ReturnType<typeof openAgent>>;

export async function initialize(project: Project, agent: Agent, remote?: string) {
  const model = remote ? { provider: "openai", modelId: remote } : { provider: "faux", modelId: "faux-1" };
  const start = await project.create();
  await agent.harness.root(ctx, {
    agent: { model, instructions: "Use the config.ts tools to tune readAhead in MiB. Use one tool per response. Report the actual final value." },
    init: async (tx, id) => {
      const book = await tx.doc(Book);
      check(!book.lines.length, "已经初始化。");
      book.current = start.branch;
      book.model = remote ?? "";
      book.lines.push({ name: start.branch, conversation: id, from: "main" });
      await boundary(tx, id, start, "初始");
    },
  });
}

// Only model responses are scripted. Pi schedules the actual tools.
export function script(plan: Action[][]) {
  const turns = plan.map(group => say(group.map(action => action.tool === "read"
    ? call("read", {})
    : call(action.tool, { value: String(size(action.value)) })), { stopReason: "toolUse" }));
  return [...turns, say("已完成。")];
}

export async function run(project: Project, harness: Harness, conv: Conversation, input: string) {
  const id = conv.id;
  const start = (await harness.snapshot(Version, id, ctx))?.at;
  check(start, "当前对话没有文件版本。");
  await project.verify(start, true);
  const { submission, verifyHandoff } = await conv.commit(async tx => {
    const book = await tx.doc(Book);
    const line = book.lines.find(b => b.conversation === id && b.name === book.current);
    check(!book.pending && book.current === start.branch && line && !line.frozen, "待核对，禁止启动任务。");
    const token = await conv.admit(tx, { type: "input", content: input, whenBusy: "reject" });
    book.pending = { kind: "run", submission: token };
    return { submission: token, verifyHandoff: !!line.needsRead };
  }, ctx);

  const admitted = await harness.submission(submission, ctx);
  check(admitted, "Pi 未找到已接收的请求。");
  const result = await admitted.wait(ctx);
  await conv.waitForIdle(ctx);
  check(result.type === "input" && result.status === "done",
    `Pi 请求未完成 (${result.status})，运行 status 查看现场。`);
  const history = await timeline(conv, result.entry);
  check(history.valid, "本次工具记录不完整，已暂停写入。");
  if (verifyHandoff) {
    const [read] = history.points;
    const full = await timeline(conv);
    const last = full.points.at(-1);
    check(history.points.length === 1 && read.task && read.complete && read.label === "read" &&
      full.valid && last?.handoff === "read" && last.entry === read.entry,
      "交接后尚未核实文件，保持只读。");
  }
  const end = (await harness.snapshot(Version, id, ctx))?.at;
  check(end && end.branch === start.branch, "文件绑定丢失。");
  await project.verify(end, true);
  return conv.commit(async tx => {
    const book = await tx.doc(Book);
    const work = book.pending;
    check(work?.kind === "run" && work.submission === submission, "当前请求不匹配。");
    await checkLast(tx, id, work);
    const answer = (await tx.entry(result.answer))?.model?.[0];
    check(answer?.role === "assistant" && answer.stopReason === "stop" &&
      await tx.latestEntryId(id) === result.answer && !(await tx.doc(LiveDoc, id)).run &&
      !(await tx.doc(InboxDoc, id)).items.length, "回答未正常结束或尚有待执行任务。");
    const line = book.lines.find(b => b.conversation === id && b.name === book.current);
    check(line && !line.frozen && !!line.needsRead === verifyHandoff, "当前对话绑定或交接状态已变化。");
    if (line.needsRead) {
      check(samePosition(start, line.needsRead) && samePosition(history.points[0].at, start) &&
        samePosition(end, start), "交接文件版本已变化，保持只读。");
      // Opening the tools, completing the read and clearing pending are one Pi commit.
      await configure(tx, id, { tools: null });
      delete line.needsRead;
    }
    await boundary(tx, id, end, "回答");
    delete book.pending;
    return answer.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  }, ctx);
}
