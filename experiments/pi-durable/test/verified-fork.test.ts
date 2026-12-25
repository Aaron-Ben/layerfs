import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage as say } from "@earendil-works/pi-ai/providers/faux";
import { run } from "../src/agent.ts";
import { command } from "../src/commands.ts";
import { timeline } from "../src/journal.ts";
import { withMachine } from "../src/machine.ts";

function cli(args: string[], input: string) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args], {
    input, encoding: "utf8", timeout: 15000, killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout;
}

test("normal fork after handoff keeps the cancellation, verified read and independent file versions", async () => {
  const first = cli(["crash-demo", "recorded"], "handoff continued\nhistory\nexit\n");
  const home = /独立实验目录 (.+)/.exec(first)?.[1];
  assert.ok(home);
  assert.match(first, /Tool write was aborted[\s\S]*上次任务中断/);
  const shell = (input: string) => cli(["--home", home, "shell"], input + "exit\n");
  await withMachine({ home }, async m => {
    const { at, conv } = await m.current();
    assert.equal(at.value, 9);
    assert.equal((await timeline(conv)).valid, false);
    assert.ok((await m.points()).every(p => !p.canFork));
    await assert.rejects(command(m, "chat", ["12"]), /chat read/);
    await assert.rejects(m.fork(4, "too-early"), /chat read/);
    assert.deepEqual(await m.project.inspect("continued"), at);
    assert.equal((await m.current()).book.pending, undefined);
  });
  const read = shell("chat read\ntimeline\n");
  assert.match(read, /#4 .*9 MiB.*只读/);
  assert.match(read, /#5 .*read .*9 MiB.*可分叉/);
  const edit = shell("chat 6\ntimeline\n");
  assert.match(edit, /#7 .*edit .*9 → 6 MiB.*可分叉/);
  await withMachine({ home }, async m => {
    await assert.rejects(m.fork(4, "unverified"), /只读/);
    await m.project.checkUnused("unverified");
  });

  // Fork at the read result itself (before the answer) and at the edit result.
  assert.match(shell("fork 5 from-read\nchat 2\n"), /from-read · 2 MiB/);
  assert.match(shell("switch continued\nfork 7 from-edit\nchat 10\n"), /from-edit · 10 MiB/);
  assert.match(shell("fork 7 nested\nchat 11\n"), /nested · 11 MiB/);
  await withMachine({ home }, async m => {
    const branches = await m.branches();
    assert.deepEqual(branches.map(b => [b.name, b.value, b.drift]), [
      ["original", 9, false], ["continued", 6, false], ["from-read", 2, false],
      ["from-edit", 10, false], ["nested", 11, false],
    ]);
    assert.equal(new Set(branches.map(b => b.id)).size, branches.length);
    assert.equal(new Set(branches.map(b => b.conversation)).size, branches.length);
    await m.switchTo("original");
    const old = await m.history();
    const errors = old.filter(msg => msg.role === "toolResult" && msg.isError);
    assert.equal(errors.length, 1);
    assert.ok((await m.points()).every(p => !p.canFork));
    await assert.rejects(m.fork(2, "frozen"), /只读/);
    for (const branch of branches.slice(1)) {
      await m.switchTo(branch.name);
      const messages = await m.history();
      assert.deepEqual(messages.slice(0, old.length), old);
      assert.deepEqual(messages.filter(msg => msg.role === "toolResult" && msg.isError), errors);
      assert.equal(messages.filter(msg => msg.role === "toolResult" && msg.toolName === "write").length, 1);
      assert.equal(messages.filter(msg => msg.role === "system" && /上次任务中断/.test(String(msg.content))).length, 1);
      const edits = messages.flatMap(msg => msg.role === "assistant"
        ? msg.content.flatMap(b => b.type === "toolCall" && b.name === "edit" ? [b.arguments.value] : []) : []);
      const prefix = branch.name === "from-read" || branch.name === "continued" ? ["4"] : ["4", "6"];
      assert.deepEqual(edits, [...prefix, String(branch.value)]);
      assert.equal((await m.points()).at(-1)?.canFork, true);
    }
  });
});

test("an answer claiming to have read the file cannot unlock an unverified handoff", async () => {
  const first = cli(["crash-demo", "recorded"], "handoff checked\nexit\n");
  const home = /独立实验目录 (.+)/.exec(first)?.[1];
  assert.ok(home);
  await withMachine({ home }, async m => {
    const { conv } = await m.current(true);
    m.agent.fake.setResponses([say("已重新读取，当前是 9 MiB。")]);
    await assert.rejects(run(m.project, m.agent.harness, conv, "请检查配置。"), /尚未核实文件/);
  });
  await withMachine({ home }, async m => {
    const { conv, needsRead } = await m.current();
    assert.deepEqual(needsRead, await m.project.inspect("checked"));
    assert.equal((await timeline(conv)).valid, false);
    assert.ok((await m.points()).every(p => !p.canFork));
    await assert.rejects(m.fork(4, "unsafe"), /待核对/);
    await m.project.checkUnused("unsafe");
  });
});
