/** Binds a git quick-action row to the checkout, branch, and action it was rendered with. */
export function gitQuickActionMenuId(input: {
  readonly cwd: string | null;
  readonly branch: string | null | undefined;
  readonly kind: string;
  readonly action: string | undefined;
}): string {
  return `git-quick-action:${JSON.stringify([
    input.cwd,
    input.branch ?? null,
    input.kind,
    input.action ?? null,
  ])}`;
}
