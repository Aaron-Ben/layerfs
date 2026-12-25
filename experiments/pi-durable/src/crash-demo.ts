import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "./project.ts";

const stages = {
  applied: "LayerFS 写入 9 MiB 后、Pi 保存文件回执前",
  recorded: "Pi 保存 9 MiB 文件回执后、工具返回结果前",
  forked: "LayerFS 创建 reserved 分支后、Pi 保存分叉回执前",
};

export function crashDemo(args: string[]) {
  const [stage = "applied"] = args;
  check(args.length <= 1 && Object.hasOwn(stages, stage), "用法：npm run crash-demo -- applied、recorded 或 forked（三选一）。");
  const home = mkdtempSync(join(tmpdir(), "pi-recovery-"));
  console.log("独立实验目录 " + home);
  console.log("1  子进程先完成一次读取和修改，保留 4 MiB 的对话。");
  console.log(`2  ${stages[stage as keyof typeof stages]}，中断子进程。`);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./interrupt.ts", import.meta.url)), home, stage], {
    stdio: ["ignore", "inherit", "inherit"], timeout: 30000, killSignal: "SIGKILL",
  });
  if (child.error) throw child.error;
  check(child.status === 71, `未在指定位置中断，退出状态 ${child.status ?? child.signal}。请保留现场。`);
  console.log("3  子进程已退出（71），正在重新打开同一目录。");
  console.log(`退出后可重开：npm start -- --home '${home.replaceAll("'", "'\\''")}' shell\n`);
  return home;
}
