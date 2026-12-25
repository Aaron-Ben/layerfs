import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage as say, fauxToolCall as call } from "@earendil-works/pi-ai/providers/faux";
import { run } from "../src/agent.ts";
import { command, demo } from "../src/commands.ts";
import { withMachine } from "../src/machine.ts";

function fresh() {
  return mkdtempSync(join(tmpdir(), "layerfs-pi-"));
}

function child(file: string, args: string[], status: number, input = "") {
  const entry = fileURLToPath(new URL(file, import.meta.url));
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8", timeout: 15000, killSignal: "SIGKILL", input,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr + result.stdout);
  return result.stdout + result.stderr;
}

test("a single request forks twice at 4 and survives a reopen", async () => {
  const home = fresh();
  await withMachine({ home, create: true }, async m => {
    const result = await demo(m);
    assert.match(result, /- export const config = \{ readAhead: 1 \};/);
    assert.match(result, /\+ export const config = \{ readAhead: 4 \};/);
  });
  await withMachine({ home }, async m => {
    const lines = await m.branches();
    assert.deepEqual(lines.map(b => [b.name, b.value, b.drift]), [
      ["original", 8, false], ["trial-2", 2, false], ["trial-6", 6, false],
    ]);
    assert.equal(new Set(lines.map(b => b.id)).size, 3);
    const [start, read, edit, write] = await m.points();
    assert.equal(start.at.commit, read.at.commit);
    assert.equal(await command(m, "diff", ["1"]), "无文件变更");
    assert.match(await command(m, "trace", [edit.at.commit]), /创建 · original · edit · task/);
    assert.doesNotMatch(await command(m, "preview", ["2"]), /"8"/);
    await m.switchTo("trial-6");
    const path = await command(m, "history", []);
    assert.match(path, /"4"/);
    assert.match(path, /"6"/);
    assert.doesNotMatch(path, /"8"|改成 2 MiB/);
    await assert.rejects(command(m, "trace", [write.at.commit]), /没有这个版本/);
    await assert.rejects(m.fork(2, "trial-2"), /已使用/);
    assert.equal((await m.fork(2, "nested")).value, 4);
    await m.chat("保持原值", [[{ tool: "edit", value: 4 }]]);
    const point = (await m.points()).at(-2)!;
    assert.equal(point.before.commit, point.at.commit);
    assert.equal((await m.switchTo("original")).value, 8);
  });
});

test("within one assistant message only the complete group can accept a new request", async () => {
  await withMachine({ home: fresh(), create: true }, async m => {
    await m.chat("尝试多个参数", [
      [{ tool: "write", value: 3 }, { tool: "edit", value: 4 }],
      [{ tool: "write", value: 8 }],
    ]);
    const [, partial, complete] = await m.points();
    assert.equal(partial.canFork, false);
    assert.equal(complete.canFork, true);
    assert.match(await command(m, "preview", ["1"]), /只.*预览/);
    assert.match(JSON.stringify(await m.history(partial)), /missing_result/);
    await assert.rejects(m.fork(1, "too-early"), /只能预览/);
    assert.equal((await m.branches()).length, 1);
    await m.fork(2, "complete");
    await m.chat("试 6", [[{ tool: "edit", value: 6 }]]);
    const messages = await m.history();
    assert.deepEqual(messages.filter(x => x.role === "user").map(x => x.content), ["尝试多个参数", "试 6"]);
    assert.deepEqual(messages.filter(x => x.role === "toolResult").map(x => x.toolName), ["write", "edit", "edit"]);
    assert.doesNotMatch(JSON.stringify(messages), /"value":"8"|missing_result/);
    assert.equal((await m.current()).at.value, 6);
  });
});

test("a repeated call ID is refused before either write", async () => {
  await withMachine({ home: fresh(), create: true }, async m => {
    const { at, conv } = await m.current();
    m.agent.fake.setResponses([
      say(["4", "8"].map(value => call("write", { value }, { id: "same" })), { stopReason: "toolUse" }),
      say("done"),
    ]);
    await assert.rejects(run(m.project, m.agent.harness, conv, "冲突编号"), /记录不完整/);
    assert.equal((await m.project.inspect("original")).commit, at.commit);
    await assert.rejects(m.chat("更多操作", [[{ tool: "read" }]]), /待核对/);
  });
});

test("CLI accepts piped commands, protects existing data and rejects concurrent opens", async () => {
  const home = fresh();
  const cli = (args: string[], status = 0, input = "") => child("../src/index.ts", ["--home", home, ...args], status, input);
  assert.match(cli(["init", "--model", "unregistered-local-test-model"], 1), /无法识别/);
  cli(["init"]);
  assert.match(cli(["init"], 1), /未覆盖/);
  assert.match(cli(["chat", "0"], 1), /正整数/);
  assert.match(cli(["shell"], 0, "chat 4 8\nfork 1 new\nchat 6\nbranches\nexit\n"), /new  +6 MiB/);
  assert.match(cli(["timeline"]), /1 → 4/);
  await withMachine({ home }, async m => {
    assert.match(cli(["chat", "7"], 1), /独占锁/);
    const { at } = await m.current();
    await m.project.apply(at, { tool: "edit", value: 12 }, 0);
    await assert.rejects(m.chat("不同版本", [[{ tool: "write", value: 5 }]]), /外部变化/);
    assert.match(await m.status(), /文件头与 Pi 记录不同/);
    await assert.rejects(m.fork(1, "stale"), /待核对/);
  });
});

test("a rejected call prevents later writes even if the provider asks again", async () => {
  await withMachine({ home: fresh(), create: true }, async m => {
    const { at, conv } = await m.current();
    m.agent.fake.setResponses([
      say(call("edit", { value: "invalid" }), { stopReason: "toolUse" }),
      say(call("write", { value: "8" }), { stopReason: "toolUse" }),
      say("done"),
    ]);
    await assert.rejects(run(m.project, m.agent.harness, conv, "异常参数"), /记录不完整/);
    assert.equal((await m.project.inspect("original")).commit, at.commit);
  });
});

for (const stage of ["applied", "recorded", "forked"]) {
  test(`process exit after ${stage} leaves evidence and cannot replay a write`, async () => {
    const home = fresh();
    child("./crash.ts", [home, stage], 71);
    await withMachine({ home }, async m => {
      const report = await m.status();
      assert.match(report, /待核对/);
      assert.match(report, stage === "applied" ? /缺少文件回执/ : stage === "recorded" ? /已有文件回执/ : /尚未绑定/);
      const branch = stage === "forked" ? "reserved" : "original";
      const saved = await m.project.inspect(branch);
      assert.equal(saved.value, stage === "forked" ? 1 : 9);
      assert.equal((await m.branches()).length, 1);
      await assert.rejects(m.fork(0, "again"), /待核对/);
      await assert.rejects(m.chat("写 10", [[{ tool: "write", value: 10 }]]), /待核对/);
      assert.equal((await m.project.inspect(branch)).commit, saved.commit);
      assert.ok((await m.points()).every(p => !p.canFork));
    });
  });
}
