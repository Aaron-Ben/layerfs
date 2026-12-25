// Use this checkout, including its ARM64 Cargo profile. Keep the addon local to the experiment.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const suffix = { darwin: "dylib", linux: "so" }[process.platform];
if (!suffix) throw new Error("Build the experiment on macOS or Linux.");
if (process.env.RUSTFLAGS || process.env.CARGO_ENCODED_RUSTFLAGS || process.env.CARGO_BUILD_TARGET) {
  throw new Error("Unset custom Rust flags and cross-build targets to use the repository profile.");
}
const out = fileURLToPath(new URL(".build/", import.meta.url));
mkdirSync(out, { recursive: true });
execFileSync("cargo", ["build", "--locked", "-p", "layerfs-node", "--config", 'profile.dev.strip="none"'], {
  cwd: new URL("../../", import.meta.url),
  stdio: "inherit",
  env: { ...process.env, CARGO_TARGET_DIR: join(out, "target"), CARGO_PROFILE_DEV_DEBUG: "0" },
});
const staged = join(out, `addon-${process.pid}.tmp`);
copyFileSync(join(out, "target/debug/liblayerfs_node." + suffix), staged);
renameSync(staged, join(out, "layerfs.node"));
