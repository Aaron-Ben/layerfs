import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import { obj, str } from "@earendil-works/pi-schema";
import {
  defineDoc, defineEntry, defineTool, LiveDoc, ToolResultEntry,
  type Conversation, type ConversationId, type Cursor, type EntryId, type EntryRecord,
  type SubmissionId, type TaskId, type ToolExecutionApi, type Tx,
} from "@earendil-works/pi-durable";
import { check, size, type Action, type Position, type Project } from "./project.ts";

export type Line = {
  name: string; conversation: ConversationId; from: string;
  frozen?: { interrupted: Run | Fork; observed: Position; destination: string; entry: EntryId; time: number };
};
type Intent = { task: TaskId; call: string; action: Action; last: boolean; before: Position };
type Receipt = Intent & { after: Position };
type Run = { kind: "run"; submission: SubmissionId; intent?: Intent; receipt?: EntryId };
type Fork = { kind: "fork"; name: string; source: Position; entry: EntryId; created?: Position };
export type Catalog = { current: string; lines: Line[]; model: string; pending?: Run | Fork };

export const Book = defineDoc<Catalog>({
  kind: "window.catalog", scope: "session", version: 1,
  initial: () => ({ current: "", lines: [], model: "" }), checkpointWhen: () => false,
});

// A historical version can be inherited. Permission to write comes only from Book.current.
export const Version = defineDoc<{ at?: Position }>({
  kind: "window.version", scope: "conversation", version: 1,
  history: "rewindable", fork: "asOf", initial: () => ({}), checkpointWhen: () => false,
});
export const Saved = defineEntry<Receipt>("window.receipt");
const Boundary = defineEntry<{ label: string; at: Position }>("window.boundary");

export async function boundary(tx: Tx, id: ConversationId, at: Position, label: string) {
  (await tx.doc(Version, id)).at = { ...at };
  await tx.appendEntry(Boundary, id, { data: { label, at: { ...at } } });
}

function matches(receipt: Receipt, entry: EntryRecord | undefined) {
  const msg = entry?.model?.[0];
  return ToolResultEntry.is(entry) && entry.byTaskId === receipt.task && msg?.role === "toolResult" &&
    !msg.isError && msg.toolCallId === receipt.call && msg.toolName === receipt.action.tool &&
    msg.details && typeof msg.details === "object" && "task" in msg.details && msg.details.task === receipt.task;
}

// An external write, our receipt and Pi's tool result are three separate events.
// Check the previous pair before permitting another effect, including in the same round.
export async function checkLast(tx: Tx, id: ConversationId, run: Run) {
  check(!run.intent, "上一操作缺少文件回执。");
  const submission = await tx.submission(run.submission);
  check(submission?.type === "input" && submission.entry && submission.conversationId === id,
    "工具找不到对应的用户输入。");
  const query = { conversationId: id, minEntryId: run.receipt ?? submission.entry, order: "ascending" } as const;
  let cursor: Cursor | undefined;
  let paired = run.receipt === undefined;
  do {
    const page = await tx.scanEntries(query, 64, cursor);
    const [ack, result] = page.items;
    if (!paired) {
      check(Saved.is(ack) && ack.id === run.receipt && matches(ack.data, result), "工具结果与文件回执不匹配。");
      paired = true;
    }
    // A refused or malformed call can have a Pi result without ever entering our tool.
    const tail = page.items.slice(!cursor && run.receipt !== undefined ? 2 : 0);
    check(!tail.some(e => ToolResultEntry.is(e) || Saved.is(e)), "有未配对的工具记录，已暂停写入。");
    cursor = page.next;
  } while (cursor);
}

export type FaultHook = (stage: "applied" | "recorded" | "forked") => void;

export function tools(project: Project, fault?: FaultHook) {
  async function execute(action: Action, api: ToolExecutionApi, context: Context) {
    const { conversationId: id, taskId: task, callId: call } = api;
    const intent = await api.commit(async tx => {
      const book = await tx.doc(Book);
      const run = book.pending;
      const before = (await tx.doc(Version, id)).at;
      check(run?.kind === "run" && before && before.branch === book.current &&
        book.lines.some(line => line.name === book.current && line.conversation === id && !line.frozen), "工具没有活动分支。");
      await checkLast(tx, id, run);
      const slots = (await tx.doc(LiveDoc, id)).tools;
      check(slots && new Set(slots.map(s => s.callId)).size === slots.length, "同一批调用编号重复。");
      const index = slots.findIndex(s => s.taskId === task && s.callId === call && s.name === action.tool);
      check(index >= 0 && slots.slice(0, index).every(s => s.status === "done" && s.entry !== undefined),
        "前一个工具尚未结束。");
      const record = { task, call, action, before: { ...before }, last: index === slots.length - 1 };
      run.intent = record;
      return record;
    }, context);

    const after = await project.apply(intent.before, action, task);
    fault?.("applied");
    await api.commit(async tx => {
      const run = (await tx.doc(Book)).pending;
      check(run?.kind === "run" && run.intent?.task === task, "丢失操作意图。");
      (await tx.doc(Version, id)).at = { ...after };
      const ack = await tx.appendEntry(Saved, id, { data: { ...intent, after: { ...after } } });
      run.receipt = ack.id;
      delete run.intent;
    }, context);
    fault?.("recorded");
    return {
      output: [{ type: "text" as const, text: `config.ts readAhead = ${after.value} MiB` }],
      details: { task },
    };
  }

  const policy = { replay: "unsafe", executionMode: "sequential", callers: ["model"] } as const;
  const change = (tool: "write" | "edit") => defineTool({
    ...policy, name: tool, description: `${tool} the readAhead field of config.ts, in positive integer MiB.`,
    parameters: obj({ value: str() }),
    execute: ({ value }, api, c) => execute({ tool, value: size(Number(value)) }, api, c),
  });
  return [
    defineTool({ ...policy, name: "read", parameters: obj({}), description: "Read config.ts.",
      execute: (_, api, c) => execute({ tool: "read" }, api, c) }),
    change("write"), change("edit"),
  ];
}

export type Point = {
  entry: EntryId; before: Position; at: Position; label: string; task?: TaskId; complete: boolean;
};

// Read only the selected conversation's visible prefix, even across nested forks.
export async function timeline(conv: Conversation, minEntryId?: EntryId, maxEntryId?: EntryId) {
  const points: Point[] = [];
  let cursor: Cursor | undefined;
  let receipt: Receipt | undefined;
  let calls: string[] = [];
  let valid = true;
  do {
    const page = await conv.entries({ order: "ascending", minEntryId, maxEntryId }, 100, cursor, ctx);
    for (const entry of page.items) {
      const msg = entry.model?.[0];
      if (Boundary.is(entry)) {
        const { label, at } = entry.data;
        points.push({ label, at, before: at, entry: entry.id, complete: true });
      } else if (msg?.role === "assistant") {
        if (calls.length || receipt) valid = false;
        calls = msg.content.filter(b => b.type === "toolCall").map(b => b.id);
      } else if (Saved.is(entry)) {
        if (receipt || entry.byTaskId !== entry.data.task) valid = false;
        receipt = entry.data;
      } else if (ToolResultEntry.is(entry)) {
        if (!receipt || !matches(receipt, entry) || calls.shift() !== receipt.call ||
            receipt.last !== (calls.length === 0)) {
          valid = false;
          continue;
        }
        const { before, after, task, action, last } = receipt;
        points.push({ label: action.tool, at: after, before, task, entry: entry.id, complete: last });
        receipt = undefined;
      }
    }
    cursor = page.next;
  } while (cursor);
  return { points, valid: valid && !receipt && calls.length === 0 };
}
