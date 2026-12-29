import { PATH_QUERY_PREFIX_PATTERN } from "@t3tools/shared/searchRanking";

type Node<T> = { path: string; kind: string; ignored?: boolean; children: readonly T[] };
type Overrides = ReadonlyMap<string, boolean>;
export type SearchExpansion = { readonly key: string; readonly overrides: Overrides };
export const toggle = (cur: SearchExpansion | null, key: string, path: string, open: boolean) => ({
  key,
  overrides: new Map(cur?.key === key ? cur.overrides : undefined).set(path, open),
});
export const clearOpen = (cur: SearchExpansion | null, path: string) =>
  cur?.overrides.get(path) === true
    ? { key: cur.key, overrides: new Map([...cur.overrides].filter(([p]) => p !== path)) }
    : cur;

export function flatten<T extends Node<T>>(
  nodes: readonly T[],
  matches: ReadonlySet<string> | null,
  expansion?: SearchExpansion | null,
  query = "",
) {
  if (!matches) return null;
  const overrides = expansion?.key === query ? expansion.overrides : undefined;
  const q = query.trim().replaceAll("\\", "/").replace(PATH_QUERY_PREFIX_PATTERN, "").toLowerCase();
  const visible: Array<{ readonly node: T; readonly depth: number }> = [];
  const expandedPaths = new Set<string>();
  const visit = (node: T, depth: number, opened: boolean, emit: boolean, ign: boolean): boolean => {
    const isDir = node.kind === "directory";
    const ignored = ign || node.ignored === true;
    // Server search skips gitignored trees, so match already-listed ignored entries locally.
    const matched =
      matches.has(node.path) ||
      (ignored && !!q && (isDir ? `${node.path}/` : node.path).toLowerCase().includes(q));
    const override = isDir ? overrides?.get(node.path) : undefined;
    const start = emit ? visible.push({ node, depth }) - 1 : 0;
    let descendant = false;
    for (const child of isDir ? node.children : [])
      if (visit(child, depth + 1, override === true, emit && override !== false, ignored))
        descendant = true;
    if (emit && !opened && !matched && !descendant)
      while (visible.length > start) expandedPaths.delete(visible.pop()!.node.path);
    else if (emit && isDir && (override ?? descendant)) expandedPaths.add(node.path);
    return matched || descendant;
  };
  for (const node of nodes) visit(node, 0, false, true, false);
  return { visible, expandedPaths };
}
