import { withMachine } from "../src/machine.ts";

const [home, stop] = process.argv.slice(2);
await withMachine({
  home, create: true,
  fault: stage => { if (stage === stop) process.exit(71); },
}, async machine => {
  if (stop === "forked") await machine.fork(0, "reserved");
  else await machine.chat("写 9", [[{ tool: "write", value: 9 }]]);
});
throw new Error("The injected exit point was never reached.");
