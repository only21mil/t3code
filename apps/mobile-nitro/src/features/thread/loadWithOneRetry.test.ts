import { expect, it, vi } from "vite-plus/test";

import { loadWithOneRetry } from "./loadWithOneRetry.ts";

it("spends one retry for a file revision even when refresh signs another URL", async () => {
  const spent = { current: null as string | null };
  const load = vi.fn(async () => {
    throw new Error("unreadable");
  });
  const refresh = vi.fn(async () => undefined);
  const input = {
    load,
    source: "workspace:shot.png@revision-1",
    spent,
    refresh,
    isLive: () => true,
  };

  await expect(loadWithOneRetry(input)).rejects.toThrow("unreadable");
  await expect(loadWithOneRetry(input)).rejects.toThrow("unreadable");

  expect(load).toHaveBeenCalledTimes(3);
  expect(refresh).toHaveBeenCalledOnce();
});

it("allows one retry when the file revision changes", async () => {
  const spent = { current: null as string | null };
  const load = vi.fn(async () => {
    throw new Error("unreadable");
  });
  const refresh = vi.fn(async () => undefined);
  const base = {
    load,
    spent,
    refresh,
    isLive: () => true,
  };

  await expect(
    loadWithOneRetry({ ...base, source: "workspace:shot.png@revision-1" }),
  ).rejects.toThrow("unreadable");
  await expect(
    loadWithOneRetry({ ...base, source: "workspace:shot.png@revision-2" }),
  ).rejects.toThrow("unreadable");

  expect(load).toHaveBeenCalledTimes(4);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("does not replenish the retry after the replacement image loads", async () => {
  const spent = { current: null as string | null };
  const load = vi
    .fn<() => Promise<{ readonly width: number; readonly height: number }>>()
    .mockRejectedValueOnce(new Error("expired URL"))
    .mockResolvedValueOnce({ width: 10, height: 10 })
    .mockRejectedValueOnce(new Error("unreadable"));
  const refresh = vi.fn(async () => undefined);
  const input = {
    load,
    source: "workspace:shot.png@revision-1",
    spent,
    refresh,
    isLive: () => true,
  };

  await expect(loadWithOneRetry(input)).resolves.toMatchObject({ retried: true });
  await expect(loadWithOneRetry(input)).rejects.toThrow("unreadable");

  expect(load).toHaveBeenCalledTimes(3);
  expect(refresh).toHaveBeenCalledOnce();
});
