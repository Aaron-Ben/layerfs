import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage as say, fauxToolCall as call } from "@earendil-works/pi-ai/providers/faux";
import { contentText } from "@earendil-works/pi-ai/utils/text";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { run } from "../../src/agent.ts";
import { command } from "../../src/commands.ts";
import { handoffNotice, timeline } from "../../src/journal.ts";
import { withMachine, type Machine } from "../../src/machine.ts";

function interrupt(stage = "recorded") {
  const home = mkdtempSync(join(tmpdir(), "pi-handoff-"));
  const child = spawnSync(process.execPath, [
    fileURLToPath(new URL("../../src/interrupt.ts", import.meta.url)), home, stage,
  ], { timeout: 15000, killSignal: "SIGKILL", encoding: "utf8" });
  assert.ifError(child.error);
  assert.equal(child.status, 71, child.stderr);
  return home;
}

function lastRead(messages: readonly Message[]) {
  const read = messages.findLast(m => m.role === "toolResult");
  assert.ok(read && read.toolName === "read" && !read.isError);
  const match = /^config.ts readAhead = (\d+) MiB$/.exec(contentText(read.content));
  assert.ok(match);
  return Number(match[1]);
}

async function handoff(m: Machine) {
  const { conv: parent } = await m.current();
  const observed = await m.project.inspect("original");
  const copy = await m.recover("continued", "handoff");
  const { conv, needsRead } = await m.current();
  assert.deepEqual(needsRead, copy);
  const start = (await m.points()).at(-1);
  assert.equal(start?.handoff, "start");
  return { id: conv.id, original: parent.id, observed, copy, start: start.entry, notice: handoffNotice(copy.value) };
}

test("保留 9 和原对话，核实文件后按新要求继续", async () => {
  const home = interrupt();
  console.log("1  LayerFS 先保存 4，再保存 9。实验程序把文件回执存到 Pi Durable 后，在工具返回前退出。");
  const cut = await withMachine({ home }, handoff);
  assert.equal(cut.observed.value, 9);
  assert.equal(cut.copy.commit, cut.observed.commit);
  assert.notEqual(cut.copy.id, cut.observed.id);
  console.log("2  Pi Durable 停止旧任务并记录取消结果。实验程序从 9 MiB 另开 continued，保留 original。");

  // Exercise the actual provider boundary after reopening both stores.
  const history = await withMachine({ home }, async m => {
    const { conv, at } = await m.current(true);
    assert.equal(conv.id, cut.id);
    assert.deepEqual(at, cut.copy);
    await assert.rejects(m.fork(0, "premature"), /chat read/);
    assert.equal((await timeline(conv)).valid, false);
    assert.ok((await m.points()).every(p => !p.canFork));
    const { harness, fake } = m.agent;
    const original = await harness.conversation(cut.original, ctx);
    assert.ok(original);
    const old = (await original.context(ctx)).messages;
    const idle = await harness.inspect(ctx);
    assert.equal(idle.tasks.length + idle.submissions.length, 0);
    const request = "请检查当前文件。";
    let sent: readonly Message[] = [];
    fake.setResponses([
      input => {
        sent = input.messages;
        return say(call("read", {}), { stopReason: "toolUse" });
      },
      input => say(`重新读到 ${lastRead(input.messages)} MiB。`),
    ]);
    const answer = await run(m.project, harness, conv, request);
    assert.deepEqual(sent.slice(0, old.length), old);
    assert.deepEqual(sent.filter(m => m.role === "user").map(m => m.content), ["优化预读窗口", "改成 9 MiB", request]);
    const results = sent.filter(m => m.role === "toolResult");
    assert.deepEqual(results.map(r => [r.toolName, r.isError]), [["read", false], ["edit", false], ["write", true]]);
    assert.match(contentText(results[0].content), / = 1 MiB/);
    assert.match(contentText(results[1].content), / = 4 MiB/);
    assert.match(contentText(results[2].content), /Tool write was aborted/);
    assert.doesNotMatch(JSON.stringify(sent), /missing_result/);
    assert.equal(sent.filter(m => m.role === "system" && m.content === cut.notice).length, 1);
    assert.match(getCurrentSystemPrompt(sent), /上次任务中断.*9 MiB.*不要重放旧写入/);
    assert.deepEqual(getCurrentTools(sent).map(t => t.name), ["read"]);
    assert.equal(answer, "重新读到 9 MiB。");
    assert.deepEqual(await m.project.inspect("continued"), cut.copy);
    console.log("3  离线模型收到原对话，包括读到 1、改到 4、用户要求改到 9 和工具取消记录。");
    console.log("   实验程序补充的系统消息", cut.notice);
    console.log("4  此时只开放 read。", answer);
    return old;
  });

  // No target value in the new instruction. The script computes it from
  // the real read result in the provider's input, never from the receipt.
  await withMachine({ home }, async m => {
    assert.equal((await m.current()).needsRead, undefined);
    const { conv } = await m.current(true);
    const { harness, fake } = m.agent;
    const request = "在刚读到的值上减少 3 MiB。";
    fake.setResponses([
      ({ messages }) => {
        assert.ok(getCurrentTools(messages).some(t => t.name === "edit"));
        assert.ok(getCurrentSystemPrompt(messages).includes(cut.notice));
        const user = messages.findLast(msg => msg.role === "user");
        assert.ok(user);
        const amount = /减少 (\d+) MiB/.exec(contentText(user.content));
        assert.ok(amount);
        const value = String(lastRead(messages) - Number(amount[1]));
        return say(call("edit", { value }), { stopReason: "toolUse" });
      },
      say("已完成。"),
    ]);
    await run(m.project, harness, conv, request);
    const { valid, points } = await timeline(conv, cut.start);
    assert.equal(valid, true);
    assert.deepEqual(points.filter(p => p.task).map(p => [p.label, p.before.value, p.at.value]), [
      ["read", 9, 9], ["edit", 9, 6],
    ]);
    console.log(`5  新要求「${request}」脚本用工具返回值计算，LayerFS 记录的文件差异如下。`);
    console.log(await m.project.diff(cut.copy, (await m.current()).at));
  });

  await withMachine({ home }, async m => {
    const { conv, at } = await m.current();
    assert.equal(at.value, 6);
    assert.deepEqual(await m.project.inspect("continued"), at);
    assert.deepEqual(await m.project.inspect("original"), cut.observed);
    const messages = await m.history();
    assert.deepEqual(messages.slice(0, history.length), history);
    assert.deepEqual(messages.filter(msg => msg.role === "toolResult").map(r => r.toolName),
      ["read", "edit", "write", "read", "edit"]);
    assert.equal((await timeline(conv)).valid, true);
    const steps = await m.points();
    assert.deepEqual(steps.filter(p => p.handoff).map(p => [p.handoff, p.canFork]), [["start", false], ["read", true]]);
    const edit = steps.find(p => p.label === "edit" && p.at.value === 6);
    assert.ok(edit?.canFork);
    console.log("6  重开后核对两个分支\n" + await command(m, "branches", []));
    await m.switchTo("original");
    assert.deepEqual(await m.history(), history);
    assert.equal((await timeline((await m.current()).conv)).valid, false);
    assert.ok((await m.points()).every(p => !p.canFork));
    await assert.rejects(m.current(true), /只读/);
    await m.switchTo("continued");
    console.log("7  从改到 6 的位置执行普通分叉，再单独改到 10。");
    console.log(await command(m, "fork", [String(edit.step), "trial-10"]));
    assert.deepEqual(await m.history(), (await conv.context(ctx, { at: edit.entry })).messages);
    await command(m, "chat", ["10"]);
  });
  await withMachine({ home }, async m => {
    const { conv, at } = await m.current();
    assert.equal(at.value, 10);
    assert.equal((await timeline(conv)).valid, true);
    assert.deepEqual((await m.history()).slice(0, history.length), history);
    assert.deepEqual((await m.branches()).map(b => [b.name, b.value, b.drift]), [
      ["original", 9, false], ["continued", 6, false], ["trial-10", 10, false],
    ]);
    console.log("8  再次重开，确认取消记录仍在，三条路线各自保留。\n" + await command(m, "branches", []));
    console.log(`查看对话和交接说明  npm start -- --home '${home.replaceAll("'", "'\\''")}' history`);
  });
});

test("即使文件是 9，缺少回执也拒绝交接", async () => {
  const home = interrupt("applied");
  await withMachine({ home }, async m => {
    const { book } = await m.current();
    assert.equal((await m.project.inspect("original")).value, 9);
    await assert.rejects(handoff(m), /缺少文件回执/);
    assert.deepEqual((await m.current()).book, book);
    await m.project.checkUnused("continued");
  });
});

test("文件被改走又改回 9，回执不再匹配，拒绝交接", async () => {
  await withMachine({ home: interrupt() }, async m => {
    const { book, at } = await m.current();
    const other = await m.project.apply(at, { tool: "edit", value: 8 }, 500);
    const returned = await m.project.apply(other, { tool: "edit", value: 9 }, 501);
    assert.equal(returned.value, at.value);
    assert.notEqual(returned.commit, at.commit);
    await assert.rejects(handoff(m), /文件回执与当前版本不一致/);
    assert.deepEqual((await m.current()).book, book);
    await m.project.checkUnused("continued");
  });
});

test("绕过读取直接请求写入，Pi Durable 拒绝执行，两个文件版本都不变", async () => {
  const home = interrupt();
  const cut = await withMachine({ home }, handoff);
  await withMachine({ home }, async m => {
    const { conv } = await m.current(true);
    m.agent.fake.setResponses([
      say(call("write", { value: "12" }), { stopReason: "toolUse" }), say("工具已拒绝。"),
    ]);
    await assert.rejects(run(m.project, m.agent.harness, conv, "请检查文件"), /工具记录不完整/);
    const last = (await m.history()).findLast(msg => msg.role === "toolResult");
    assert.ok(last?.isError && last.toolName === "write");
    assert.deepEqual(await m.project.inspect("continued"), cut.copy);
    assert.deepEqual(await m.project.inspect("original"), cut.observed);
    await assert.rejects(m.fork(0, "unsafe"), /待核对/);
    assert.ok((await m.points()).every(p => !p.canFork));
  });
});

test("交接分叉后再次中断，保持暂停，不接管或重发", async () => {
  const home = interrupt();
  const fault = (stage: string) => { if (stage === "forked") throw new Error("interrupted again"); };
  await assert.rejects(withMachine({ home, fault }, handoff), /interrupted again/);
  await withMachine({ home }, async m => {
    assert.equal((await m.project.inspect("continued")).value, 9);
    assert.equal((await m.branches()).length, 1);
    assert.match(await m.status(), /再次中断/);
    await assert.rejects(m.recover("again"), /又发生了中断/);
    await assert.rejects(m.current(true), /待核对/);
  });
});
