import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type Conversation, type EntryId, type Harness, type SubmissionId, type TaskId } from "@earendil-works/pi-durable";
import { Saved, Version, cancelledWrite, timeline, type Catalog, type Point } from "./journal.ts";
import { check, samePosition, type Position, type Project } from "./project.ts";

type Stop = { submission: SubmissionId; tool: TaskId; generation: TaskId };
export type Plan = { point: Point; step: number; observed: Position; stop?: Stop };

// A review never schedules work. Only the two tasks of one interrupted offline write
// or a fork with no running work are eligible. All other cases stay inspectable.
export async function review(
  project: Project, h: Harness, book: Catalog, conv: Conversation, at: Position, observed: Position,
): Promise<Plan> {
  const pending = book.pending;
  check(pending, "没有待核对的操作。");
  check(!book.model, "真实模型会话暂不开放恢复。");
  check(!book.lines.find(b => b.conversation === conv.id)?.frozen, "恢复过程又发生了中断，请保留现场，不要重复分叉。");
  const { tasks, submissions, scheduling } = await h.inspect(ctx);
  const live = await h.snapshot(LiveDoc, conv.id, ctx);
  const inbox = await h.snapshot(InboxDoc, conv.id, ctx);
  check(scheduling === "paused" && !inbox?.items.length, "请退出后重开，检查调度状态和待处理输入。");

  let plan: Plan;
  if (pending.kind === "fork") {
    check(!live?.run && !tasks.length && !submissions.length && samePosition(at, observed), "来源分支或任务状态异常。");
    const { points, valid } = await timeline(conv);
    const step = points.findIndex(p => p.entry === pending.entry);
    const point = points[step];
    check(valid && point?.complete && point.handoff !== "start" && samePosition(point.at, pending.source),
      "分叉来源与对话记录不符。");
    // Never adopt the target by name or repeat the operation, even when its files match.
    plan = { point, step, observed };
  } else {
    const [submission] = submissions;
    const run = live?.run;
    const slot = live?.tools?.[0];
    check(submissions.length === 1 && submission.type === "input" && submission.status === "placed" &&
      submission.id === pending.submission && submission.conversationId === conv.id &&
      run && run.inputs.length === 1 && run.inputs[0] === submission.id && run.turns === 1 &&
      live.tools?.length === 1 && slot?.status === "running" && slot.taskId && !slot.entry,
      "只支持一条独立写入在工具返回前中断的情况。");
    const work = tasks.map(t => t.record);
    const tool = work.find(t => t.id === slot.taskId);
    const generation = work.find(t => t.id === run.taskId);
    check(work.length === 2 && work.every(t => t.conversationId === conv.id && !t.background && !t.abortRequested) &&
      tool?.kind === "pi.tool" && tool.owner === run.taskId && tool.state.status === "pending" &&
      generation?.kind === "pi.generation" && generation.state.status === "waiting",
      "存在无法确认归属的任务，保持只读。");

    // The current Version may already include the unpaired receipt. Only use
    // a complete boundary strictly before the interrupted user's entry.
    const { points, valid } = await timeline(conv, undefined, submission.entry);
    const point = points.at(-1);
    check(valid && point?.complete && !point.task && point.entry < submission.entry, "没有完整的上一次对话记录。");
    let intent = pending.intent;
    if (pending.receipt !== undefined) {
      const [ack] = (await conv.entries({ minEntryId: pending.receipt, maxEntryId: pending.receipt }, 1, undefined, ctx)).items;
      check(!intent && Saved.is(ack) && ack.conversationId === conv.id && ack.byTaskId === slot.taskId &&
        samePosition(ack.data.after, at) && samePosition(at, observed), "文件回执与当前版本不一致。");
      intent = ack.data;
    } else {
      check(samePosition(point.at, at), "写入前版本与 Pi 记录不一致。");
    }
    check(intent && intent.task === slot.taskId && intent.call === slot.callId && intent.action.tool === slot.name &&
      intent.last && samePosition(intent.before, point.at), "工具调用与上一次确认的文件不一致。");
    await project.checkObservedWrite(point.at, observed, intent.action, intent.task);
    plan = { point, step: points.length - 1, observed, stop: { submission: submission.id, tool: tool.id, generation: run.taskId } };
  }
  const saved = (await h.snapshotAsOf(Version, conv.id, plan.point.entry, ctx))?.at;
  check(saved && samePosition(plan.point.at, saved), "Pi 历史版本与恢复起点不一致。");
  await project.verify(plan.point.at, false);
  return plan;
}

// Only after stopInterrupted. An actual Pi Durable cancellation must be
// the final entry immediately after the reviewed receipt on this conversation.
export async function cancelledCut(h: Harness, conv: Conversation, receipt: EntryId, observed: Position) {
  const page = await conv.entries({ minEntryId: receipt, order: "ascending" }, 3, undefined, ctx);
  const [ack, result] = page.items;
  check(page.items.length === 2 && !page.next && Saved.is(ack) && ack.id === receipt &&
    ack.conversationId === conv.id && samePosition(ack.data.after, observed) && cancelledWrite(ack, result),
    "没有匹配的工具取消记录。");
  const saved = (await h.snapshotAsOf(Version, conv.id, result.id, ctx))?.at;
  check(saved && samePosition(saved, observed), "取消记录与文件版本不一致。");
  return result.id;
}

// abort() on a conversation enables scheduling before cancellation. Instead mark
// both tasks while paused, verify the entire session, then drain only abort handlers.
export async function stopInterrupted(h: Harness, stop: Stop) {
  const bounded = withAbortSignal(AbortSignal.timeout(5000), ctx);
  await h.abortTask(stop.tool, bounded);
  await h.abortTask(stop.generation, bounded);
  const marked = await h.inspect(bounded);
  check(marked.scheduling === "paused" && marked.tasks.length === 2 &&
    marked.tasks.every(({ record }) => record.abortRequested && (record.id === stop.tool || record.id === stop.generation)),
    "旧任务未全部标记停止，禁止调度。");
  await h.waitForIdle(bounded);
  const final = await h.inspect(bounded);
  const submission = await (await h.submission(stop.submission, bounded))?.status(bounded);
  check(!final.tasks.length && !final.submissions.length && submission?.status === "unanswered" &&
    submission.reason === "aborted", "旧任务尚未确认停止，已暂停恢复。");
}
