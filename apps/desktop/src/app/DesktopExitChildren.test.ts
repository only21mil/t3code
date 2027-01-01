// oxlint-disable effecttsgo/node-builtin-import -- Spawns a real process tree for /proc.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import { assert, describe, it } from "@effect/vitest";

import { stopZygotesBeforeExit } from "./DesktopExitChildren.ts";

const isRunning = (pid: number) => {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !"ZX".includes(stat.charAt(stat.lastIndexOf(")") + 2));
  } catch {
    return false;
  }
};

describe.runIf(NodeFS.existsSync("/proc/self/task"))("stopChildProcessesBeforeExit", () => {
  it("kills zygote children before returning and leaves other helpers running", async () => {
    const spawnTitled = async (title: string) => {
      const child = NodeChildProcess.spawn("sleep", ["60"], { argv0: title, stdio: "ignore" });
      await new Promise((resolve) => child.once("spawn", resolve));
      return child;
    };
    // Chromium rewrites a zygote's argv into one space-separated title.
    const zygote = await spawnTitled("/opt/T3 Code/t3code --type=zygote --no-sandbox");
    const utility = await spawnTitled("/opt/T3 Code/t3code --type=utility");
    try {
      stopZygotesBeforeExit(process.pid);

      assert.isFalse(isRunning(zygote.pid!));
      assert.isTrue(isRunning(utility.pid!));
    } finally {
      zygote.kill("SIGKILL");
      utility.kill("SIGKILL");
    }
  });
});

it.runIf(NodeFS.existsSync("/proc/self/task"))("extracts outside the old TMPDIR", () => {
  const moduleUrl = new URL("./DesktopExitChildren.ts", import.meta.url).href;
  const launcher = `
    import { relaunchAppImage } from ${JSON.stringify(moduleUrl)};
    import { mkdtempSync, rmdirSync } from "node:fs";
    process.env.TMPDIR = mkdtempSync("/tmp/t3-launch-");
    process.env.APPIMAGE_EXTRACT_AND_RUN = "1";
    const probe = 'test "$APPIMAGE_EXTRACT_AND_RUN" = 1 && mkdir "$TMPDIR/app" && echo "$TMPDIR"';
    relaunchAppImage("/bin/sh", ["-c", probe]);
    rmdirSync(process.env.TMPDIR);
    process.exit(0);
  `;
  const args = ["--input-type=module", "-e", launcher];
  const dir = NodeChildProcess.execFileSync(process.execPath, args, {
    encoding: "utf8",
    timeout: 5_000,
  }).trim();
  assert.isNotEmpty(dir);
  assert.isFalse(NodeFS.existsSync(dir));
});
