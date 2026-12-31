import { type RepositoryIdentity, repositoryGroupingKeyOf } from "@t3tools/contracts/environment";

type Repository = Pick<RepositoryIdentity, "canonicalKey" | "origin"> & {
  readonly locator?: Pick<RepositoryIdentity["locator"], "selection"> | undefined;
};

/** Prefer the same fork, then a shared upstream. Active projects win over archived clones. */
export function projectsWithRepository<
  TProject extends {
    readonly repositoryIdentity?: Repository | null | undefined;
    readonly archivedAt?: string | null | undefined;
  },
>(projects: ReadonlyArray<TProject>, source: Repository): ReadonlyArray<TProject> {
  const group = repositoryGroupingKeyOf(source);
  const sameGroup = ({ repositoryIdentity }: TProject) =>
    repositoryIdentity != null && repositoryGroupingKeyOf(repositoryIdentity) === group;
  const matches = projects.filter(
    (project) =>
      sameGroup(project) || project.repositoryIdentity?.canonicalKey === source.canonicalKey,
  );
  const active = matches.filter((project) => project.archivedAt == null);
  const candidates = active.length > 0 ? active : matches;
  const exact = candidates.filter(
    ({ repositoryIdentity }) => repositoryIdentity?.canonicalKey === source.canonicalKey,
  );
  const grouped = candidates.filter(sameGroup);
  // An explicitly selected repository is the user's repository, even when its origin points at
  // the shared upstream. Default and PR-base remotes keep the fork grouping.
  if (source.locator?.selection === "explicit") {
    return exact.length > 0 ? exact : grouped.length > 0 ? grouped : candidates;
  }
  return grouped.length > 0 ? grouped : candidates;
}
