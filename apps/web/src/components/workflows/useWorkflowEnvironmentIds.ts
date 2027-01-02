import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { serializeWorkflowThreadIdsByEnvironment } from "@t3tools/client-runtime/state/thread-subagents";
import type { ThreadBackgroundWorkflow } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  environmentPresentations,
  environmentSummaries,
  environmentUnreachableAtom,
} from "../../state/presentation";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { serverEnvironment } from "../../state/server";
import { expectsPrimaryEnvironment } from "../../state/shell";
import { environmentStarting } from "./workflowsStartup.logic";

const workflowEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter((id) => configs.get(id)?.settings.workflowsEnabled === true);
});

const EMPTY_BACKGROUND_WORKFLOWS: ReadonlyMap<
  string,
  ReadonlyArray<ThreadBackgroundWorkflow>
> = new Map();
const EMPTY_BACKGROUND_WORKFLOWS_ATOM = Atom.make(EMPTY_BACKGROUND_WORKFLOWS);

const workflowEnvironmentIdsKeyAtom = Atom.make((get) => {
  const ids = get(workflowEnvironmentIdsAtom);
  return ids.length === 0 ? "[]" : JSON.stringify([...ids].sort());
});

/** Active top-level background workflow runs for the given thread ids, scoped to each owning server. */
export function useActiveBackgroundWorkflows(
  threadIdsByEnvironment: ReadonlyArray<readonly [EnvironmentId, ReadonlyArray<string>]>,
): ReadonlyMap<string, ReadonlyArray<ThreadBackgroundWorkflow>> {
  const envKey = useAtomValue(workflowEnvironmentIdsKeyAtom);
  const key =
    envKey === "[]" || threadIdsByEnvironment.length === 0
      ? "[]"
      : serializeWorkflowThreadIdsByEnvironment(
          threadIdsByEnvironment,
          new Set(JSON.parse(envKey) as EnvironmentId[]),
        );
  return useAtomValue(
    key === "[]"
      ? EMPTY_BACKGROUND_WORKFLOWS_ATOM
      : serverEnvironment.activeBackgroundWorkflowsForThreads(key),
  );
}

const environmentStartingAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    return environmentStarting({
      phase: presentation?.connection.phase ?? null,
      unreachable: get(environmentUnreachableAtom(environmentId)),
      hasServerConfig: presentation?.serverConfig != null,
      // Counted from when this page first reads it, which is as long as an open editor has been up.
      connectedBefore: get(environmentCatalog.sessionGenerationAtom(environmentId)) > 0,
    });
  }),
);

const workflowsStartingAtom = Atom.family((asked: EnvironmentId | null) =>
  Atom.make((get) => {
    if (asked !== null) return get(environmentStartingAtom(asked));
    if (get(workflowEnvironmentIdsAtom).length > 0) return false;
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return true;
    if (expectsPrimaryEnvironment() && get(primaryEnvironmentIdAtom) === null) return true;
    return Array.from(enabledEnvironmentIds(catalog)).some((id) =>
      get(environmentStartingAtom(id)),
    );
  }),
);

/** The connected environments whose server has workflows turned on in Labs. */
export function useWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(workflowEnvironmentIdsAtom);
}

/**
 * Whether the app is still starting up for `asked`, or with none asked for any environment that
 * could have workflows: until then the page cannot say one is away or has workflows off.
 */
export function useWorkflowsStarting(asked: EnvironmentId | null): boolean {
  return useAtomValue(workflowsStartingAtom(asked));
}

export function readWorkflowEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return appAtomRegistry.get(workflowEnvironmentIdsAtom);
}
