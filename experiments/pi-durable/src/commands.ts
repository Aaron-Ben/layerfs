import { check, size, type Action } from "./project.ts";
import type { Machine } from "./machine.ts";

export const help = `Pi Durable × LayerFS · config.ts 预读窗口实验
  npm run demo                    初始化并演示一次请求内的双分叉
  npm run crash-demo              在临时目录中断子进程并重开，可选 -- recorded 或 -- forked
  npm start -- init               新建空白实验，初始值为 1 MiB
  npm start -- shell              进入逐行命令模式，exit 退出
  npm start -- <命令>             单独执行下列命令

  chat 4 8                        分两批编辑，允许从 4 分叉
  chat batch 4 8                  一批发出两个调用，中间位置只读
  chat read | chat write 6        读取配置或写入完整配置
  timeline                        查看当前对话的历史位置
  preview 2 | diff 2              预览对话和文件，或查看变更
  trace <提交前缀>                反查当前历史中创建和引用该版本的工具
  fork 2 trial                    从位置 #2 创建并切换到 trial
  branches | switch original      查看路线或切回原路线
  history | status                模型上下文，或中断与版本状态
  recover rescued                 停止中断的任务并封存原分支，从 status 的起点另开
  handoff continued               从已核实的中断文件另开，保留取消记录，先用 chat read

  --home <新目录>                 指定独立实验目录，放在命令之前
  init --model <OpenAI 模型 ID>   显式启用真实模型，此后 chat 会发送对话和工具内容`;

function number(text: string) {
  check(/^\d+$/.test(text) && Number.isSafeInteger(Number(text)), "请输入非负整数。");
  return Number(text);
}

function plan(args: string[]): Action[][] {
  if (args.length === 1 && args[0] === "read") return [[{ tool: "read" }]];
  const [command, ...rest] = args;
  const values = ["batch", "write", "edit"].includes(command) ? rest : args;
  check(values.length && (command !== "write" || values.length === 1), "离线示例用法见 help。");
  const actions = values.map((value): Action => ({
    tool: command === "write" ? "write" : "edit", value: size(number(value)),
  }));
  return command === "batch" ? [actions] : actions.map(a => [a]);
}

function text(content: string | readonly { type: string; text?: string }[]) {
  return typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("");
}

function history(messages: Awaited<ReturnType<Machine["history"]>>) {
  const lines: string[] = [];
  for (const msg of messages) {
    if (msg.role === "system" && text(msg.content).startsWith("上次任务中断")) {
      lines.push("交接  " + text(msg.content));
    }
    if (msg.role === "user") lines.push("用户  " + text(msg.content));
    if (msg.role === "assistant") {
      for (const b of msg.content) {
        if (b.type === "toolCall") lines.push(`调用  ${b.name} ${JSON.stringify(b.arguments)}`);
        if (b.type === "text") lines.push("回答  " + b.text);
      }
    }
    if (msg.role === "toolResult") {
      const missing = msg.details && typeof msg.details === "object" &&
        "reason" in msg.details && msg.details.reason === "missing_result";
      const label = missing ? "缺失" : msg.isError ? "错误" : "返回";
      lines.push(`${label}  ${text(msg.content)}`);
    }
  }
  return lines.join("\n") || "尚无消息";
}

const short = (hash: string) => hash.slice(0, 12);

export async function command(m: Machine, verb: string, args: string[]) {
  const [first, second] = args;
  if (verb !== "chat") {
    const arity = verb === "fork" ? 2 : ["switch", "preview", "diff", "trace", "recover", "handoff"].includes(verb) ? 1 : 0;
    check(args.length === arity, "参数数量不对，请查看 help。");
  }
  switch (verb) {
    case "help": return help;
    case "status": return m.status();
    case "history": return history(await m.history());
    case "branches": {
      const lines = await m.branches();
      return lines.map(b => `${b.current ? "*" : " "} ${b.name}  ${b.value} MiB  ${short(b.commit)}  ← ${b.from}` +
        (b.frozen ? " · 中断现场只读" : "") + (b.drift ? " · 文件已偏离" : "")).join("\n");
    }
    case "timeline": {
      const { book } = await m.current();
      const points = await m.points();
      return [`${book.current} · config.ts`, ...points.map(p => {
        const value = p.before.commit !== p.at.commit ? `${p.before.value} → ${p.at.value}` : String(p.at.value);
        const task = p.task ? ` · task ${p.task}` : "";
        return `#${p.step}  ${p.label}  ${value} MiB  ${short(p.at.commit)}  @${p.entry}${task}  ${p.canFork ? "可分叉" : "只读"}`;
      })].join("\n");
    }
    case "trace": {
      check(/^[0-9a-f]{8,}$/.test(first), "请提供至少 8 位的提交前缀。");
      const points = (await m.points()).filter(p => p.at.commit.startsWith(first));
      check(points.length, "当前对话路径中没有这个版本。");
      check(new Set(points.map(p => p.at.commit)).size === 1, "前缀有歧义，请提供更多位。");
      return [points[0].at.commit, ...points.map(p => {
        const task = p.task ? ` · task ${p.task}` : "";
        return `#${p.step} @${p.entry} ${p.before.commit === p.at.commit ? "引用" : "创建"} · ${p.at.branch} · ${p.label}${task}`;
      })].join("\n");
    }
    case "diff": {
      const p = await m.select(number(first));
      return m.project.diff(p.before, p.at);
    }
    case "preview": {
      const p = await m.select(number(first));
      const hint = p.complete ? "" : "同批调用未结束，下方包含 Pi 补出的缺失结果。只能预览。\n";
      return `${hint}${p.at.commit}\n${await m.project.read(p.at)}\n${history(await m.history(p))}`;
    }
    case "fork": {
      const p = await m.fork(number(first), second);
      return `已从 #${first} 切到 ${p.branch} · ${p.value} MiB`;
    }
    case "switch": {
      const p = await m.switchTo(first);
      return `当前分支 ${p.branch} · ${p.value} MiB${(await m.current()).frozen ? " · 中断现场只读" : ""}`;
    }
    case "recover": {
      const p = await m.recover(first);
      return `已保留中断现场，未重发原操作。当前分支 ${p.branch} · ${p.value} MiB\n输入 history 核对对话，再试 chat 6 和 branches。`;
    }
    case "handoff": {
      const p = await m.recover(first, "handoff");
      return `已保留中断对话和取消记录。当前分支 ${p.branch} · ${p.value} MiB\n先用 chat read 核实文件，再用 timeline 查看可分叉的位置。`;
    }
    case "chat": {
      check(args.length, "请输入请求，例如 chat 6。");
      const { book } = await m.current(true);
      const answer = await m.chat(args.join(" "), book.model ? undefined : plan(args));
      const { at } = await m.current();
      return `${answer}\n${at.branch} · ${at.value} MiB · ${short(at.commit)}`;
    }
    default: throw new Error("未知命令，请查看 help。");
  }
}

export async function demo(m: Machine) {
  const logs = ["1  离线脚本模型 · 一次请求，先读配置，再分两次修改"];
  await m.chat("优化预读窗口", [[{ tool: "read" }], [{ tool: "edit", value: 4 }], [{ tool: "write", value: 8 }]]);
  const step = (await m.points()).find(p => p.at.value === 4 && p.canFork)?.step;
  check(step !== undefined, "没有找到 4 MiB 的完整工具组。");
  logs.push(await command(m, "timeline", []), `\n2  #${step} 的文件差异`, await command(m, "diff", [String(step)]));
  logs.push(`\n3  两次从 #${step} 另开对话`);
  for (const value of [2, 6]) {
    logs.push(await command(m, "fork", [String(step), "trial-" + value]));
    await m.chat(`改成 ${value} MiB`, [[{ tool: "edit", value }]]);
    await m.switchTo("original");
  }
  logs.push("\n4  返回原对话", await command(m, "branches", []),
    "\n进入同一实验目录的 shell 后，试试 switch trial-6 和 history。");
  return logs.join("\n");
}
