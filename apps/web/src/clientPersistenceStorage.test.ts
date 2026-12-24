import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it("reads and keeps the other settings around one this version does not know", async () => {
    const testWindow = getTestWindow();
    const key = "t3code:client-settings:v1";
    const value = JSON.stringify({
      chatWidth: "from-a-newer-version",
      diffLayout: "from-a-newer-version",
      wordWrap: false,
      favorites: [{ provider: "codex", model: "gpt" }],
    });
    testWindow.localStorage.setItem(key, value);
    const { readBrowserClientSettings, writeBrowserClientSettings } =
      await import("./clientPersistenceStorage");

    const settings = readBrowserClientSettings()!;
    expect(settings).toMatchObject({
      chatWidth: "comfortable",
      diffLayout: "stacked",
      wordWrap: false,
      favorites: [{ provider: "codex", model: "gpt" }],
    });
    expect(testWindow.localStorage.getItem(key)).toBe(value);

    writeBrowserClientSettings({ ...settings, diffLayout: "split", wordWrap: true });
    expect(JSON.parse(testWindow.localStorage.getItem(key)!)).toMatchObject({
      chatWidth: "from-a-newer-version",
      diffLayout: "split",
      wordWrap: true,
    });
  });

  it.each(["not-json", "[]"])(
    "does not treat invalid saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("t3code:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "t3code:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBe(value);
    },
  );
});
