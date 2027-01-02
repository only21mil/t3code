import { resolveScopedPastedPath } from "@t3tools/client-runtime/scoped-settings";
import { useRef } from "react";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { DraftInput } from "../components/ui/draft-input";

describe("settings draft commits", () => {
  it("preserves an external update when an untouched field loses focus", async () => {
    let saved = "~/";
    const commit = (next: string) => {
      saved = next;
    };
    await using screen = await render(<DraftInput value={saved} onCommit={commit} />);
    const input = screen.getByRole("textbox");
    await input.click();

    saved = "/projects";
    await screen.rerender(<DraftInput value={saved} onCommit={commit} />);
    await userEvent.tab();

    expect(saved).toBe("/projects");
  });

  it("keeps a decoded paste bound to the hosts connected when it was edited", async () => {
    const linux = {
      environmentId: "linux",
      serverConfig: { environment: { platform: { os: "linux" } } },
    };
    const windows = {
      environmentId: "windows",
      serverConfig: { environment: { platform: { os: "windows" } } },
    };
    const commits: Array<{ value: string; environmentIds: readonly string[] | undefined }> = [];

    function Field(props: { readonly connected: readonly (typeof linux)[] }) {
      const draftTargets = useRef<Set<string> | null>(null);
      return (
        <DraftInput
          value="~/"
          onFocus={() => {
            draftTargets.current = null;
          }}
          onBlur={() => {
            draftTargets.current = null;
          }}
          onCommit={(value) => {
            commits.push({
              value,
              environmentIds: draftTargets.current ? [...draftTargets.current] : undefined,
            });
          }}
          normalizeDraft={(previous, next) => {
            const draftIds = draftTargets.current;
            const draftEnvironments =
              draftIds === null
                ? props.connected
                : props.connected.filter((environment) => draftIds.has(environment.environmentId));
            draftTargets.current = new Set(
              draftEnvironments.map((environment) => environment.environmentId),
            );
            return resolveScopedPastedPath(previous, next, draftEnvironments);
          }}
        />
      );
    }

    await using screen = await render(<Field connected={[linux]} />);
    const input = screen.getByRole("textbox");
    await input.click();
    await userEvent.fill(input, "~/work/");

    await screen.rerender(<Field connected={[linux, windows]} />);
    await userEvent.fill(input, "~/work/My\\ Repo");
    await expect.element(input).toHaveValue("~/work/My Repo");
    await userEvent.tab();

    expect(commits).toEqual([{ value: "~/work/My Repo", environmentIds: ["linux"] }]);
  });
});
