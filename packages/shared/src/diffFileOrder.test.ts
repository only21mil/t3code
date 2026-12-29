import { describe, expect, it } from "vite-plus/test";

import { orderDiffFilesForReview } from "./diffFileOrder.ts";

const order = (paths: ReadonlyArray<string>) => orderDiffFilesForReview(paths, (path) => path);

describe("orderDiffFilesForReview", () => {
  it("places source before tests and generated files across path conventions", () => {
    const source = ["src/app.ts", "src/dist.ts", "src/testing.ts"];
    const tests = [
      "src/__tests__/app.ts",
      "src/app_test.go",
      "src/app.spec.tsx",
      "src/app.test.ts",
      "src/test_app.py",
      "test/app.ts",
      "tests/helpers/app.ts",
    ];
    const generated = [
      "apps/web/package-lock.json",
      "dist/app.js",
      "packages/core/vendor/lib.js",
      "pnpm-lock.yaml",
      "public/app.min.js",
      "src/__snapshots__/app.ts",
      "src/api.generated.ts",
      "src/app.test.ts.snap",
    ];
    expect(order([...generated, ...tests, ...source].toReversed())).toEqual([
      ...source,
      ...tests.slice(0, 5),
      // Generated files under src/ stay in src/ so the list matches the tree.
      "src/__snapshots__/app.ts",
      "src/api.generated.ts",
      "src/app.test.ts.snap",
      ...tests.slice(5),
      ...generated.slice(0, 5),
    ]);
  });

  it("pulls a test listed last into its directory", () => {
    expect(
      order([
        "server/device/Host.ts",
        "web/settings.ts",
        "server/ws.ts",
        "server/device/Host.test.ts",
        "web/settings.test.ts",
      ]),
    ).toEqual([
      "server/device/Host.ts",
      "server/device/Host.test.ts",
      "server/ws.ts",
      "web/settings.ts",
      "web/settings.test.ts",
    ]);
  });

  it("is prefix-monotonic so appending review-ordered pages never moves earlier files", () => {
    const paths = [
      "README.md",
      "CHANGELOG.md",
      "pnpm-lock.yaml",
      "dist/bundle.js",
      "apps/server/src/ws.ts",
      "apps/server/src/ws.test.ts",
      "apps/server/src/pullRequest/PullRequestService.ts",
      "apps/server/src/pullRequest/PullRequestService.test.ts",
      "apps/web/src/components/App.tsx",
      "apps/web/src/components/App.test.tsx",
      "apps/web/src/components/__snapshots__/App.test.tsx.snap",
      "apps/web/package-lock.json",
      "packages/shared/src/diffFileOrder.ts",
      "packages/shared/src/diffFileOrder.test.ts",
      "packages/shared/src/api.generated.ts",
      "packages/core/vendor/lib.js",
      "tests/e2e/smoke.spec.ts",
      "docs/guide.md",
      "a/only-test.test.ts",
      "z/deep/nested/source.ts",
      "z/deep/nested/source.test.ts",
    ];
    const full = order(paths);
    for (let prefixLength = 1; prefixLength <= full.length; prefixLength += 1) {
      const prefix = full.slice(0, prefixLength);
      expect(order(prefix)).toEqual(prefix);
    }
  });

  it("uses fixed en-locale natural ordering independent of runtime locale and input order", () => {
    // Czech sorts "dog" before "chat" ("ch" is a digraph after "h"); Danish sorts "aa" after "z".
    expect(order(["dog.ts", "chat.ts", "ab.ts", "aa.ts"])).toEqual([
      "aa.ts",
      "ab.ts",
      "chat.ts",
      "dog.ts",
    ]);
    // Natural numeric ordering keeps file2 ahead of file10.
    expect(order(["src/file10.ts", "src/file2.ts", "src/file1.ts"])).toEqual([
      "src/file1.ts",
      "src/file2.ts",
      "src/file10.ts",
    ]);
    // Case-only ties resolve deterministically regardless of input order.
    expect(order(["src/foo.ts", "src/Foo.ts"])).toEqual(order(["src/Foo.ts", "src/foo.ts"]));
  });
});
