import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";

import type { RemoteOpenState } from "./remoteOpen";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  run: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
  remote: { mode: "local-exec" } as RemoteOpenState,
  openUrl: vi.fn(async (_url: string) => true),
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("react", () => ({ useCallback: (callback: unknown) => callback }));
vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./remoteOpen", () => ({
  useRemoteOpenState: () => state.remote,
  useRemoteCapableEditors: () => ["vscode", "zed"],
  openRemoteEditorUrl: state.openUrl,
}));
vi.mock("./state/session", () => ({
  readPreparedConnection: () => ({ target: { label: "Build box" } }),
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId),
}));
vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: vi.fn(),
}));

import { useOpenInPreferredEditor } from "./editorPreferences";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");

beforeEach(() => {
  state.allowed.clear();
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.getPreference.mockReset().mockReturnValue(null);
  state.setPreference.mockReset();
  state.remote = { mode: "local-exec" };
  state.openUrl.mockReset().mockResolvedValue(true);
});

it("does not use another environment's grant or change preferences when denied", async () => {
  state.allowed.add(primary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  const result = await open("/work/readme.md");
  assert(result._tag === "Failure");
  const error = Cause.squash(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(state.run).not.toHaveBeenCalled();
  expect(state.getPreference).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});

it.each([
  ["file:///work/read%20me.md", "/work/read me.md", {}],
  ["file:///work/report.txt:12#L5C3", "/work/report.txt:12", { line: 5, column: 3 }],
])(
  "sends a plain exact path for %s to compatible and older servers",
  async (uri, cwd, position) => {
    state.allowed.add(secondary);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await open(uri);
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  },
);

it("keeps a numeric colon suffix in an exact plain path", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  await open("/work/report.txt:12", { exactPath: true });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/report.txt:12", position: {}, editor: "vscode" },
  });
});

it("opens a saved Devin preference", async () => {
  state.allowed.add(secondary);
  state.getPreference.mockReturnValue("devin");
  const open = useOpenInPreferredEditor(secondary, ["devin", "vscode", "file-manager"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "devin" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work", editor: "devin" },
  });
});

it("opens another machine's paths in the viewer's editor, never on that machine", async () => {
  state.allowed.add(secondary);
  state.remote = { mode: "remote-links", host: { kind: "mdns", host: "box.local" } };
  const open = useOpenInPreferredEditor(secondary, ["cursor"]);
  await open("/work/main.c:12:25");
  await open("/work/report.txt", { exactPath: true });
  await open("file:///work/read%20me.md#L5C3");
  await open("/work/logs", { isDirectory: true });
  state.getPreference.mockReturnValue("zed");
  await open("/work/main.c:12:25");
  const link = "vscode://vscode-remote/ssh-remote+box.local/work";
  expect(state.openUrl.mock.calls.flat()).toEqual([
    `${link}/main.c:12:25`,
    `${link}/report.txt:1:1`,
    `${link}/read%20me.md:5:3`,
    `${link}/logs?windowId=_blank`,
    "zed://ssh/box.local/work/main.c:12:25",
  ]);

  state.openUrl.mockResolvedValue(false);
  const refused = await open("/work/main.c");
  assert(refused._tag === "Failure");
  expect(Cause.squash(refused.cause)).toMatchObject({ message: "Could not open in Zed" });

  state.remote = { mode: "remote-unavailable" };
  const unreachable = await useOpenInPreferredEditor(secondary, ["cursor"])("/work/main.c");
  assert(unreachable._tag === "Failure");
  expect(Cause.squash(unreachable.cause)).toMatchObject({
    message: "No SSH route to Build box",
  });
  expect(state.run).not.toHaveBeenCalled();
});
