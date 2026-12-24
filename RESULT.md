DONE

Branch `t3/repair-selected-folder-pathspec` started at `220adf79727e536a851b10d55923374da2c2c233`, with merge base `694b469943c584c20d4600180837c426cd016e8a` against `origin/main`.

Implemented the selected-folder partial-commit repair in `apps/server/src/vcs/GitVcsDriverCore.ts`.

- Normalizes trailing slashes before staged-path comparisons and filesystem lookup.
- Uses the shared cached-diff arguments with staged name-status output.
- Keeps exact non-deletion submodule matches while preserving the empty and ignored-only replacement behavior for staged deletions.
- Adds mixed new-folder and submodule coverage with a second edited file.

Proof from the final diff

- Focused tests passed with 5 tests and 278 skipped.
- Full `vp test run apps/server/src/vcs/GitVcsDriverCore.test.ts` passed with 281 tests and 2 skipped.
- `vp run check apps/server/src/vcs/GitVcsDriverCore.ts apps/server/src/vcs/GitVcsDriverCore.test.ts` passed formatting, lint, and type checks.
- `vp run check:changed --concurrency 1` passed format, check, knip, GraphQL, and the two-file test run with 283 tests and 2 skipped.
- `git diff --check` passed.
- `git merge-tree --write-tree HEAD origin/main` passed with exit 0.
- The final signed implementation commit is recorded by the branch head reported with this result.

Next action

Parent can review commit `HEAD` and decide whether to integrate it. No PR or Council was opened.
