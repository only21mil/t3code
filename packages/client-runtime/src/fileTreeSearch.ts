import { PATH_QUERY_PREFIX_PATTERN } from "@t3tools/shared/searchRanking";

type Node<T> = {
  readonly path: string;
  readonly kind: string;
  readonly ignored?: boolean;
  readonly children: readonly T[];
};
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

const normalizeQuery = (query: string) =>
  query.trim().replaceAll("\\", "/").replace(PATH_QUERY_PREFIX_PATTERN, "").toLowerCase();

export function flatten<T extends Node<T>>(
  nodes: readonly T[],
  matches: ReadonlySet<string> | null,
  overrides?: Overrides,
  query = "",
) {
  if (!matches) return null;
  const normalizedQuery = normalizeQuery(query);
  const visible: Array<{ readonly node: T; readonly depth: number }> = [];
  const expandedPaths = new Set<string>();
  const visit = (
    node: T,
    depth: number,
    opened: boolean,
    emit: boolean,
    parentIgnored: boolean,
  ): boolean => {
    const isDir = node.kind === "directory";
    const ignored = parentIgnored || node.ignored === true;
    // Server search skips gitignored trees, so match already-listed ignored entries locally.
    const matched =
      matches.has(node.path) ||
      (ignored &&
        normalizedQuery.length > 0 &&
        (isDir ? `${node.path}/` : node.path).toLowerCase().includes(normalizedQuery));
    const override = isDir ? overrides?.get(node.path) : undefined;
    const start = emit ? visible.push({ node, depth }) - 1 : 0;
    const open = override === true;
    let descendant = false;
    for (const child of isDir ? node.children : [])
      if (visit(child, depth + 1, open, emit && override !== false, ignored)) descendant = true;
    if (emit && !opened && !matched && !descendant) {
      for (let index = start; index < visible.length; index++) {
        expandedPaths.delete(visible[index]!.node.path);
      }
      visible.length = start;
    } else if (emit && isDir && (override ?? descendant)) {
      expandedPaths.add(node.path);
    }
    return matched || descendant;
  };
  for (const node of nodes) visit(node, 0, false, true, false);
  return { visible, expandedPaths };
}
