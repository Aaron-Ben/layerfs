// Offline API probes. These tests do not add CLI commands or grant writes at a partial group.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage as say, fauxText, fauxToolCall as call } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, ConversationId, EntryId, Tx } from "@earendil-works/pi-durable";
import { run } from "../../src/agent.ts";
import { command } from "../../src/commands.ts";
import { Book, Saved, boundary, timeline } from "../../src/journal.ts";
import { withMachine } from "../../src/machine.ts";
import type { Position } from "../../src/project.ts";

const fresh = () => mkdtempSync(join(tmpdir(), "pi-api-probe-"));
const owner = { kind: "ownerless" } as const;
const calls = (messages: readonly Message[]) => messages.flatMap(msg => msg.role === "assistant"
  ? msg.content.flatMap(block => block.type === "toolCall" ? [block.arguments.value] : []) : []);
const results = (messages: readonly Message[]) => messages.flatMap(msg => msg.role === "toolResult"
  ? [msg.isError ? msg.details : msg.toolName] : []);

for (const commentary of [false, true]) {
  test(`context-only edit at a partial tool group, with assistant text = ${commentary}`, async () => {
    const home = fresh();
    const editedId = await withMachine({ home, create: true }, async m => {
      const { conv } = await m.current();
      const { harness, fake } = m.agent;
      fake.setResponses([
        say([
          ...(commentary ? [fauxText("先改为 4，随后再改为 8。")] : []),
          call("edit", { value: "4" }, { id: "first" }),
          call("edit", { value: "8" }, { id: "second" }),
        ], { stopReason: "toolUse" }),
        say("已完成。"),
      ]);
      await run(m.project, harness, conv, "优化预读窗口");
      const cut = await m.select(1);
      assert.equal(cut.at.value, 4);
      assert.equal(cut.complete, false);
      assert.equal(cut.canFork, false);
      await assert.rejects(m.fork(1, "not-allowed"), /只能预览/);
      const prefix = await conv.context(ctx, { at: cut.entry });
      assert.deepEqual(calls(prefix.messages), ["4", "8"]);
      assert.deepEqual(results(prefix.messages), ["edit", { reason: "missing_result" }]);
      const entry = prefix.entries.find(e => e.model?.[0]?.role === "assistant");
      const assistant = entry?.model?.[0];
      assert.ok(entry && assistant?.role === "assistant");
      // Only change the contribution to model context in an isolated Pi child.
      // No registration in Book means this child has no write authority.
      const child = await conv.fork(cut.entry, {
        ownership: owner,
        init: async (tx, id) => {
          const content = assistant.content.filter(block => block.type !== "toolCall" || block.id === "first");
          await tx.appendEntry(id, {
            kind: "research.context-cut",
            edits: [{ target: entry.id, action: "replace", messages: [{ ...assistant, content }] }],
          });
        },
      }, ctx);
      const view = await child.context(ctx);
      assert.deepEqual(calls(view.messages), ["4"]);
      assert.deepEqual(results(view.messages), ["edit"]);
      assert.deepEqual(calls(view.entries.flatMap(e => e.model ?? [])), ["4", "8"]);
      assert.equal((await timeline(child)).valid, false);
      assert.deepEqual(calls((await conv.context(ctx)).messages), ["4", "8"]);
      assert.equal((await m.project.inspect("original")).value, 8);
      return child.id;
    });

    // Reopen before the next model request. Capture the actual request supplied to the fake provider.
    await withMachine({ home }, async m => {
      const child = await m.agent.harness.conversation(editedId, ctx);
      assert.ok(child);
      let sent: readonly Message[] = [];
      m.agent.fake.setResponses([input => {
        sent = input.messages;
        return say("仅查看上下文。");
      }]);
      const request = await child.submit({ type: "input", content: "接下来试试 6。" }, ctx);
      assert.equal((await request.wait(ctx)).status, "done");
      await child.waitForIdle(ctx);
      assert.deepEqual(calls(sent), ["4"]);
      assert.deepEqual(results(sent), ["edit"]);
      assert.equal(JSON.stringify(sent).includes("随后再改为 8"), commentary);
      assert.deepEqual(sent.filter(m => m.role === "user").map(m => m.content), ["优化预读窗口", "接下来试试 6。"]);
      assert.equal((await timeline(child)).valid, false);
      assert.deepEqual((await m.branches()).map(b => [b.name, b.value]), [["original", 8]]);
    });
  });
}

async function verifyReceipt(conv: Conversation, id: EntryId) {
  const [entry] = (await conv.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, ctx)).items;
  assert.ok(Saved.is(entry) && entry.conversationId === conv.id && entry.byTaskId === entry.data.task);
  return entry.data;
}

// A test-only binding for a fresh destination. No fault handling between the two stores.
function bindCopy(copy: Position, from: string) {
  return async (tx: Tx, id: ConversationId) => {
    const state = await tx.doc(Book);
    assert.equal(state.pending, undefined);
    await boundary(tx, id, copy, "文件交接实验");
    state.lines.push({ name: copy.branch, conversation: id, from });
    state.current = copy.branch;
  };
}

test("after cancelling a recorded write, open its verified file with a fresh conversation", async () => {
  const home = fresh();
  const interrupted = spawnSync(process.execPath, [
    fileURLToPath(new URL("../../src/interrupt.ts", import.meta.url)), home, "recorded",
  ], { timeout: 15000, killSignal: "SIGKILL", encoding: "utf8" });
  assert.ifError(interrupted.error);
  assert.equal(interrupted.status, 71, interrupted.stderr);
  await withMachine({ home }, async m => {
    const { conv } = await m.current();
    const restored = await m.recover("rescued");
    assert.equal(restored.value, 4);
    const { book } = await m.current();
    const incident = book.lines.find(b => b.conversation === conv.id)?.frozen;
    assert.ok(incident?.interrupted.kind === "run" && incident.interrupted.receipt);
    const receipt = await verifyReceipt(conv, incident.interrupted.receipt);
    assert.deepEqual(receipt.after, incident.observed);
    assert.deepEqual(await m.project.inspect("original"), receipt.after);
    assert.equal(receipt.after.value, 9);
    assert.equal(receipt.before.commit, restored.commit);
    const { harness } = m.agent;
    const work = await harness.inspect(ctx);
    assert.equal(work.tasks.length + work.submissions.length, 0);

    // Simulate a new, explicitly chosen destination in a disposable test home.
    // This exercises the SDK calls, not a crash-safe transfer protocol.
    const copy = await m.project.fork(receipt.after, "files-only");
    assert.notEqual(copy.id, incident.observed.id);
    await harness.createConversation({
      ownership: owner,
      agent: { model: { provider: "faux", modelId: "faux-1" }, instructions: "Inspect config.ts." },
      init: bindCopy(copy, "original · file only"),
    }, ctx);
    assert.deepEqual((await m.history()).filter(msg => msg.role !== "system"), []);
  });
  await withMachine({ home }, async m => {
    assert.equal((await m.current()).at.value, 9);
    await m.chat("请读取配置", [[{ tool: "read" }]]);
    const seen = await m.history();
    assert.deepEqual(seen.filter(msg => msg.role === "user").map(msg => msg.content), ["请读取配置"]);
    assert.deepEqual(results(seen), ["read"]);
    assert.match(JSON.stringify(seen), /readAhead = 9 MiB/);
    await m.chat("试试 6", [[{ tool: "edit", value: 6 }]]);
  });
  await withMachine({ home }, async m => {
    assert.deepEqual((await m.branches()).map(b => [b.name, b.value]), [
      ["original", 9], ["rescued", 4], ["files-only", 6],
    ]);
    assert.equal((await timeline((await m.current()).conv)).valid, true);
    assert.deepEqual(calls(await m.history()), [undefined, "6"]);
    assert.doesNotMatch(JSON.stringify(await m.history()), /优化预读窗口|改成 9 MiB/);
  });
});

test("separate conversation and file cuts: retain the earlier read, then re-read the selected file", async () => {
  const home = fresh();
  const { readEntry, editEntry, original, atFour } = await withMachine({ home, create: true }, async m => {
    const { conv } = await m.current();
    const { fake, harness } = m.agent;
    fake.setResponses([
      say(call("read", {}, { id: "inspect" }), { stopReason: "toolUse" }),
      say([
        fauxText("先改为 4，随后再改为 8。"),
        call("edit", { value: "4" }, { id: "first" }),
        call("edit", { value: "8" }, { id: "second" }),
      ], { stopReason: "toolUse" }),
      say("已完成。"),
    ]);
    await run(m.project, harness, conv, "优化预读窗口");
    const read = await m.select(1);
    const edit = await m.select(2);
    assert.equal(read.canFork, true);
    assert.equal(read.at.value, 1);
    assert.equal(edit.canFork, false);
    assert.equal(edit.at.value, 4);
    const original = await m.project.inspect("original");
    assert.equal(original.value, 8);
    const copy = await m.project.fork(edit.at, "separate");
    await conv.fork(read.entry, {
      ownership: owner,
      init: bindCopy(copy, `original · messages @${read.entry} · file @${edit.entry}`),
    }, ctx);
    return { readEntry: read.entry, editEntry: edit.entry, original, atFour: edit.at };
  });
  await withMachine({ home }, async m => {
    const { conv, at } = await m.current();
    assert.equal(at.commit, atFour.commit);
    assert.equal(at.value, 4);
    const before = await m.history();
    assert.deepEqual(results(before), ["read"]);
    assert.match(JSON.stringify(before), /readAhead = 1 MiB/);
    assert.doesNotMatch(JSON.stringify(before), /随后再改为 8|missing_result/);
    assert.deepEqual((await timeline(conv)).points.filter(p => p.task).map(p => p.entry), [readEntry]);

    // This is a new user-authorized read, not a replay or a forged historical result.
    let afterRead: readonly Message[] = [];
    m.agent.fake.setResponses([
      say(call("read", {}, { id: "check-selected-copy" }), { stopReason: "toolUse" }),
      input => { afterRead = input.messages; return say("已读取文件。"); },
    ]);
    await run(m.project, m.agent.harness, conv, "从选中的文件版本另开，请重新读当前值。");
    assert.deepEqual(results(afterRead), ["read", "read"]);
    assert.match(JSON.stringify(afterRead), /readAhead = 1 MiB[\s\S]*readAhead = 4 MiB/);
    assert.doesNotMatch(JSON.stringify(afterRead), /随后再改为 8|missing_result/);
    await m.chat("试试 6", [[{ tool: "edit", value: 6 }]]);
  });
  await withMachine({ home }, async m => {
    const { conv, at, book } = await m.current();
    assert.equal(at.value, 6);
    assert.deepEqual(await m.project.inspect("original"), original);
    assert.equal((await timeline(conv)).valid, true);
    assert.deepEqual(results(await m.history()), ["read", "read", "edit"]);
    assert.equal((await m.points()).some(p => p.entry === editEntry), false);
    const trace = await command(m, "trace", [atFour.commit]);
    assert.match(trace, /引用/);
    assert.doesNotMatch(trace, /创建/);
    assert.equal(book.lines.at(-1)?.from, `original · messages @${readEntry} · file @${editEntry}`);
    assert.equal((await m.switchTo("original")).commit, original.commit);
    assert.match(await command(m, "trace", [atFour.commit]), /创建 · original · edit/);
    assert.deepEqual(calls(await m.history()), [undefined, "4", "8"]);
  });
});

test("one LayerFS log tag can describe two distinct forks at the same file version", async () => {
  await withMachine({ home: fresh(), create: true }, async m => {
    const { at } = await m.current();
    const { fs } = m.project;
    const tag = "research:two-independent-forks";
    const opts = { caller: "pi-research", detail: true, at: at.commit, log_tag: tag };
    await fs.branch.fork("lab/window", "case-a", at.branch, opts);
    await fs.branch.fork("lab/window", "case-b", at.branch, opts);
    const first = await m.project.inspect("case-a");
    const second = await m.project.inspect("case-b");
    assert.notEqual(first.id, second.id);
    assert.equal(first.commit, at.commit);
    assert.equal(second.commit, at.commit);
    const log = await fs.home.log({ caller: opts.caller, detail: true, tag, call: "branch.fork" });
    assert.ok(Array.isArray(log.items));
    assert.equal(log.items.length, 2);
    for (const row of log.items) {
      assert.ok(row && typeof row === "object" && "commit" in row && "tag" in row);
      assert.equal(row.commit, at.commit);
      assert.equal(row.tag, tag);
    }
  });
});
