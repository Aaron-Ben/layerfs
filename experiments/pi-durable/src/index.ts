import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { command, demo, help } from "./commands.ts";
import { withMachine, type Machine } from "./machine.ts";
import { check } from "./project.ts";
import { crashDemo } from "./crash-demo.ts";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

async function shell(machine: Machine) {
  console.log(await machine.status());
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("输入 help 查看命令，exit 退出。");
    if (process.stdin.isTTY) rl.prompt();
    for await (const line of rl) {
      const [verb, ...args] = line.trim().split(/\s+/);
      if (verb === "exit" || verb === "quit") break;
      try {
        if (verb) console.log(await command(machine, verb, args));
      } catch (e) {
        console.error(message(e));
        if (!process.stdin.isTTY) process.exitCode = 1;
      }
      if (process.stdin.isTTY) rl.prompt();
    }
  } finally {
    rl.close();
  }
}

async function main(argv: string[]) {
  let home = fileURLToPath(new URL("../.state", import.meta.url));
  if (argv[0] === "crash-demo") {
    const demoHome = crashDemo(argv.slice(1));
    return withMachine({ home: demoHome }, shell);
  }
  if (argv[0] === "--home") {
    check(argv[1]?.trim(), "--home 需要目录。");
    home = resolve(argv[1]);
    argv = argv.slice(2);
  }
  const [verb, ...args] = argv;
  if (!verb || ["help", "-h", "--help"].includes(verb)) return console.log(help);
  const create = verb === "init" || verb === "demo";
  const model = verb === "init" && args[0] === "--model" ? args[1] : undefined;
  if (create || verb === "shell") {
    check(args.length === 0 || (args.length === 2 && model?.trim()), "请查看 help 确认参数。");
  }
  await withMachine({ home, create, model }, async machine => {
    if (verb === "shell") return shell(machine);
    if (create) console.log("实验目录 " + home);
    if (verb === "demo") return console.log(await demo(machine));
    console.log(await command(machine, create ? "status" : verb, create ? [] : args));
  });
}

main(process.argv.slice(2)).catch(e => {
  console.error(message(e));
  process.exitCode = 1;
});
