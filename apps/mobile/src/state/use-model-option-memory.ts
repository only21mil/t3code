import * as ModelOptionMemory from "@t3tools/client-runtime/state/model-option-memory";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import { appAtomRegistry } from "./atom-registry";
import { modelOptionMemoryAtom, schedulePersistComposerState } from "./use-composer-drafts";

export function rememberModelOptions(
  instanceId: string,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection>,
): void {
  const current = appAtomRegistry.get(modelOptionMemoryAtom);
  const next = ModelOptionMemory.rememberModelOptions(current, { instanceId, model, options });
  if (next !== current) {
    appAtomRegistry.set(modelOptionMemoryAtom, next);
    schedulePersistComposerState();
  }
}

export function withRememberedModelOptions<
  T extends {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
  },
>(selection: T): T {
  return ModelOptionMemory.withRememberedModelOptions(
    appAtomRegistry.get(modelOptionMemoryAtom),
    selection,
  );
}
