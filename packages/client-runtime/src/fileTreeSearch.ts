type Node<T> = { readonly path: string; readonly kind: string; readonly children: readonly T[] };
type Overrides = ReadonlyMap<string, boolean>;
export type SearchExpansion = { readonly key: string; readonly overrides: Overrides };
export const toggle = (cur: SearchExpansion | null, key: string, path: string, open: boolean) => ({
  key,
  overrides: new Map(cur?.key === key ? cur.overrides : undefined).set(path, open),
});
export const clearOpen = (cur: SearchExpansion | null, path: string) => {
  if (cur?.overrides.get(path) !== true) return cur;
  const overrides = new Map(cur.overrides);
  overrides.delete(path);
  return { key: cur.key, overrides };
};

export function flatten<T extends Node<T>>(
  nodes: readonly T[],
  matches: ReadonlySet<string> | null,
  overrides?: Overrides,
) {
  if (!matches) return null;
  const visible: Array<{ readonly node: T; readonly depth: number }> = [];
  const expandedPaths = new Set<string>();
  const visit = (node: T, depth: number, opened: boolean, emit: boolean): boolean => {
    const isDir = node.kind === "directory";
    const matched = matches.has(node.path);
    const override = isDir ? overrides?.get(node.path) : undefined;
    const start = emit ? visible.push({ node, depth }) - 1 : 0;
    const open = override === true && (matched || opened);
    let descendant = false;
    for (const child of isDir ? node.children : [])
      if (visit(child, depth + 1, open, emit && override !== false)) descendant = true;
    if (emit && !opened && !matched && !descendant) visible.length = start;
    else if (emit && isDir && (override ?? descendant)) expandedPaths.add(node.path);
    return matched || descendant;
  };
  for (const node of nodes) visit(node, 0, false, true);
  return { visible, expandedPaths };
}
