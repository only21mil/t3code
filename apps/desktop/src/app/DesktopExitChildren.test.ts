// oxlint-disable effecttsgo/node-builtin-import -- Spawns a real process tree for /proc.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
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

describe.runIf(NodeFS.existsSync("/proc/self/task"))("relaunchAppImage", () => {
  it.each(["URL handler", "extraction flag"])("preserves extraction via %s", (source) => {
    using root = NodeFS.mkdtempDisposableSync("/tmp/t3 launch-");
    const fromLink = source === "URL handler";
    const tmp = fromLink
      ? NodeChildProcess.execFileSync("mktemp", ["-d"], {
          env: { ...process.env, TMPDIR: root.path },
          encoding: "utf8",
        }).trim()
      : root.path;
    const moduleUrl = new URL("./DesktopExitChildren.ts", import.meta.url).href;
    const launcher = `
      import { relaunchAppImage } from ${JSON.stringify(moduleUrl)};
      import { rmdirSync } from "node:fs";
      const probe = 'test "$APPIMAGE_EXTRACT_AND_RUN" = 1 && mkdir "$TMPDIR/app" && echo "$TMPDIR"';
      relaunchAppImage("/bin/sh", ["-c", probe]);
      if (process.env.APPIMAGE_EXTRACT_AND_RUN) rmdirSync(process.env.TMPDIR);
      process.exit(0);
    `;
    const args = ["--input-type=module", "-e", launcher];
    const dir = NodeChildProcess.execFileSync(process.execPath, args, {
      env: {
        ...process.env,
        TMPDIR: tmp,
        APPDIR: `${tmp}/appimage_extracted_0123456789abcdef0123456789abcdef`,
        APPIMAGE_EXTRACT_AND_RUN: fromLink ? "1" : undefined,
      },
      encoding: "utf8",
      timeout: 5_000,
    }).trim();
    assert.equal(NodePath.dirname(dir), root.path);
    assert.isFalse(NodeFS.existsSync(dir));
  });
});
