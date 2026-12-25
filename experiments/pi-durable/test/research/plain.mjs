// Optional control. Argument: a trusted local Pi source checkout with its dependencies.
// No Durable harness, AgentSession, provider requests or Connect process.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage as say, fauxText, fauxToolCall as call } from "@earendil-works/pi-ai/providers/faux";
import { Project, close } from "../../src/project.ts";

assert.ok(process.argv[2], "Pass the local Pi repository directory.");
const pkg = resolve(process.argv[2], "packages/coding-agent");
const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
const { SessionManager } = await import(pathToFileURL(join(pkg, "src/core/session-manager.ts")).href);
const home = mkdtempSync(join(tmpdir(), "pi-ordinary-"));
const sessions = join(home, "sessions");
mkdirSync(sessions);
const fs = new Project(home);
const open = file => SessionManager.open(file, sessions);
const user = content => ({ role: "user", content, timestamp: Date.now() });
const toolValues = message => message.content.filter(b => b.type === "toolCall").map(b => b.arguments.value);
const calls = session => session.buildSessionContext().messages.filter(m => m.role === "assistant").flatMap(toolValues);
const request = value => call("edit", { value: String(value) }, { id: "edit-" + value });
function result(pos) {
  return { role: "toolResult", toolName: "edit", toolCallId: "edit-" + pos.value, isError: false,
    content: [{ type: "text", text: "readAhead = " + pos.value }], details: { pos }, timestamp: Date.now() };
}

try {
  let serial = 0;
  async function write(session, at, value) {
    session.appendMessage(say(request(value), { stopReason: "toolUse" }));
    // The application must supply the mapping and operation number.
    const next = await fs.apply(at, { tool: "edit", value }, ++serial);
    return { next, entry: session.appendMessage(result(next)) };
  }

  const start = await fs.create();
  const parent = SessionManager.create(home, sessions);
  parent.appendMessage(user("优化预读窗口"));
  const four = await write(parent, start, 4);
  await write(parent, four.next, 8);
  parent.appendMessage(say("已完成。"));
  const file = parent.getSessionFile();
  for (const value of [2, 6]) {
    const session = open(file);
    const pos = session.getEntry(four.entry).message.details.pos;
    const branch = await fs.fork(pos, "trial-" + value);
    assert.equal(branch.value, 4);
    const childFile = session.createBranchedSession(four.entry);
    const child = open(childFile);
    assert.deepEqual(calls(child), ["4"]);
    child.appendMessage(user("试试 " + value));
    await write(child, branch, value);
    child.appendMessage(say("已完成。"));
    assert.deepEqual(calls(open(childFile)), ["4", String(value)]);
  }
  assert.deepEqual(calls(open(file)), ["4", "8"]);
  assert.equal((await fs.inspect("original")).value, 8);
  assert.equal((await fs.inspect("trial-2")).value, 2);
  assert.equal((await fs.inspect("trial-6")).value, 6);

  // Session projection only: a different synthetic transcript, no file calls here.
  const grouped = SessionManager.create(home, sessions);
  grouped.appendMessage(user("优化预读窗口"));
  const assistantId = grouped.appendMessage(say([
    fauxText("先改为 4，随后再改为 8。"), request(4), request(8),
  ], { stopReason: "toolUse" }));
  const first = grouped.appendMessage(result(four.next));
  const partialFile = open(grouped.getSessionFile()).createBranchedSession(first);
  const partial = open(partialFile);
  assert.deepEqual(calls(partial), ["4", "8"]);
  const content = partial.getEntry(assistantId).message.content.filter(b => b.type !== "toolCall" || b.id === "edit-4");
  partial.appendContextEdit(assistantId, { content });
  const edited = open(partialFile);
  assert.deepEqual(calls(edited), ["4"]);
  assert.deepEqual(toolValues(edited.getEntry(assistantId).message), ["4", "8"]);
  assert.match(JSON.stringify(edited.buildSessionContext().messages), /随后再改为 8/);
  assert.deepEqual(calls(open(grouped.getSessionFile())), ["4", "8"]);
  console.log(`PASS ordinary Pi ${version}: files 8/2/6, child context edit keeps raw calls and assistant prose.`);
} finally {
  close();
}
