// oxlint-disable effecttsgo/node-builtin-import -- The desktop and CLI enable caching before importing Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const maxIdleMs = 14 * 24 * 60 * 60 * 1_000;
const engineDirectory = /^v\d+\.\d+\.\d+-\w+-[a-f0-9]+(?:-\d+)?$/;
const cacheFile = /^[a-f0-9]{8}$/;

async function pruneActiveFiles(active: string, cutoff: number) {
  const names = await NodeFSP.readdir(active).catch(() => []);
  for (const name of names) {
    if (!cacheFile.test(name)) continue;
    const candidate = NodePath.join(active, name);
    try {
      const stat = await NodeFSP.lstat(candidate);
      if (stat.isFile() && Math.max(stat.mtimeMs, stat.atimeMs) < cutoff) {
        await NodeFSP.unlink(candidate);
      }
    } catch {
      // Another launch may have removed this cache file.
    }
  }
}

async function pruneEngines(directory: string, active: string, now: Date, pruneActive: boolean) {
  const cutoff = now.getTime() - maxIdleMs;
  const names = await NodeFSP.readdir(directory).catch(() => []);
  for (const name of names) {
    if (!engineDirectory.test(name)) continue;
    const candidate = NodePath.join(directory, name);
    try {
      const stat = await NodeFSP.lstat(candidate);
      if (!stat.isDirectory()) continue;
      if (candidate === active) {
        if (pruneActive) await pruneActiveFiles(active, cutoff);
        // Cache hits leave the directory mtime unchanged.
        await NodeFSP.utimes(active, now, now);
      } else if (stat.mtimeMs < cutoff) {
        await NodeFSP.rm(candidate, { recursive: true, force: true });
      }
    } catch {
      // Another launch may have removed this cache.
    }
  }
}

async function maintainCompileCache(root: string, active: string, server: boolean) {
  if (!(await NodeFSP.lstat(root)).isDirectory()) return;
  // oxlint-disable-next-line effecttsgo/global-date -- The Effect clock isn't available during bootstrap.
  const now = new Date();
  if (!server) return pruneEngines(root, active, now, true);

  const installations = NodePath.join(root, "server");
  if (!(await NodeFSP.lstat(installations)).isDirectory()) return;
  for (const entry of await NodeFSP.readdir(installations, { withFileTypes: true })) {
    if (entry.isDirectory() && /^[a-f0-9]{1,8}$/.test(entry.name)) {
      await pruneEngines(NodePath.join(installations, entry.name), active, now, false);
    }
  }
}

export function enableRuntimeCompileCache(root: string, serverDirectory?: string) {
  const result = NodeModule.enableCompileCache(
    serverDirectory ? { directory: serverDirectory, portable: true } : root,
  );
  const active = NodeModule.getCompileCacheDir();
  // NODE_COMPILE_CACHE can enable this directory or an unrelated one before startup.
  if (
    active &&
    !process.env.APPIMAGE &&
    NodePath.dirname(active) === NodePath.resolve(serverDirectory ?? root)
  ) {
    void maintainCompileCache(NodePath.resolve(root), active, serverDirectory !== undefined).catch(
      () => {},
    );
  }
  return result.status === NodeModule.constants.compileCacheStatus.ENABLED ? active : undefined;
}
