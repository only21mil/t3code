// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
// -p skips BASH_ENV and exported functions in the helper only; the AppImage still receives both.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The detached helper must outlive the lifecycle fiber's scope.
import * as NodeChildProcess from "node:child_process";
export const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';
const APP_IMAGE_RELAUNCH_COMMAND = `read -r; exec </dev/null; ${CLOSE_INHERITED_FDS_THEN_EXEC}`;

// prettier-ignore
export const relaunchAppImage = (appImagePath: string, args: ReadonlyArray<string>) => NodeChildProcess.spawn("bash", ["-p", "-c", APP_IMAGE_RELAUNCH_COMMAND, "t3code", appImagePath, ...args], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
