// Only the demo child exits abruptly. Creation requires an empty home.
import { withMachine } from "./machine.ts";
import { check } from "./project.ts";

const [home, stage] = process.argv.slice(2);
check(home && ["applied", "recorded", "forked"].includes(stage), "请从 npm run crash-demo 启动。");
let armed = false;
await withMachine({
  home, create: true,
  fault: where => { if (armed && stage === where) process.exit(71); },
}, async m => {
  await m.chat("优化预读窗口", [[{ tool: "read" }], [{ tool: "edit", value: 4 }]]);
  armed = true;
  if (stage === "forked") await m.fork(2, "reserved");
  else await m.chat("改成 9 MiB", [[{ tool: "write", value: 9 }]]);
});
throw new Error("未到达预期中断点。");
