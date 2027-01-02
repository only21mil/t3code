import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";
import { describe, expect, it } from "vite-plus/test";

import { scheduledTaskDestinationRows } from "./scheduledTaskDestination.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");

function shell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: envA,
    projectId: projectA,
    title: id,
    updatedAt: "2026-12-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { kind: "root" },
    ...overrides,
  } as EnvironmentThreadShell;
}

describe("scheduledTaskDestinationRows", () => {
  it("lists the bound thread first, then matching project threads newest first", () => {
    const boundId = ThreadId.make("thread-bound");
    const threads = [
      shell("thread-older", { title: "Café notes", updatedAt: "2026-12-09T00:00:00.000Z" }),
      shell("thread-bound", {
        title: "Release notes draft",
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
      shell("thread-newer", { title: "   ", updatedAt: "2026-12-10T12:00:00.000Z" }),
      shell("thread-archived", { archivedAt: "2026-12-10T00:00:00.000Z" }),
      shell("thread-other-project", { projectId: projectB }),
      shell("thread-other-env", { environmentId: envB }),
    ];

    expect(
      scheduledTaskDestinationRows(threads, {
        environmentId: envA,
        projectId: projectA,
        current: { id: boundId, title: "Release notes draft" },
        query: "",
        untitledTitle: "Untitled thread",
      }),
    ).toEqual([
      { id: boundId, title: "Release notes draft" },
      { id: ThreadId.make("thread-newer"), title: "Untitled thread" },
      { id: ThreadId.make("thread-older"), title: "Café notes" },
    ]);

    expect(
      scheduledTaskDestinationRows(threads, {
        environmentId: envA,
        projectId: projectA,
        current: { id: boundId, title: "Release notes draft" },
        query: "cafe",
        untitledTitle: "Untitled thread",
      }),
    ).toEqual([{ id: ThreadId.make("thread-older"), title: "Café notes" }]);
  });

  it("matches the normalized search prefix for oversized pastes, including graphemes across the cut", () => {
    const prefix = "x".repeat(199);
    const threads = [
      shell("thread-alpha", { title: "Alpha", updatedAt: "2026-12-10T00:00:00.000Z" }),
      shell("thread-cut-prefix", {
        title: `${prefix}a`,
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
      shell("thread-cut-grapheme", {
        title: `${prefix}e\u0301`,
        updatedAt: "2026-12-08T00:00:00.000Z",
      }),
      shell("thread-other", { title: "Other", updatedAt: "2026-12-07T00:00:00.000Z" }),
    ];
    const rowsFor = (query: string) =>
      scheduledTaskDestinationRows(threads, {
        environmentId: envA,
        projectId: projectA,
        current: null,
        query,
        untitledTitle: "Untitled thread",
      });

    const pasted = `Alpha${" ".repeat(195)}invoice`;
    expect(rowsFor(pasted)).toEqual(rowsFor(normalizeThreadSearchQuery(pasted)));
    expect(rowsFor(pasted)).toEqual([{ id: ThreadId.make("thread-alpha"), title: "Alpha" }]);

    const graphemeAcrossCut = `${prefix}e\u0301z`;
    expect(normalizeThreadSearchQuery(graphemeAcrossCut)).toBe(prefix);
    expect(rowsFor(graphemeAcrossCut)).toEqual(
      rowsFor(normalizeThreadSearchQuery(graphemeAcrossCut)),
    );
    expect(rowsFor(graphemeAcrossCut).map((row) => row.id)).toEqual([
      ThreadId.make("thread-cut-prefix"),
      ThreadId.make("thread-cut-grapheme"),
    ]);

    const hugePaste = `Alpha${" ".repeat(1024)}invoice`;
    expect(rowsFor(hugePaste)).toEqual(rowsFor(normalizeThreadSearchQuery(hugePaste)));
    expect(rowsFor(hugePaste)).toEqual([{ id: ThreadId.make("thread-alpha"), title: "Alpha" }]);
  });
});
