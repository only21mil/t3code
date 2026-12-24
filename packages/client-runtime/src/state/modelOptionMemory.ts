import { ProviderOptionSelection } from "@t3tools/contracts/model";
import * as Schema from "effect/Schema";

/** The options last used with each model, by provider instance and model. */
export const ModelOptionMemory = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Array(ProviderOptionSelection)),
);
export type ModelOptionMemory = typeof ModelOptionMemory.Type;

interface ModelWithOptions {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
}

export function rememberModelOptions(
  memory: ModelOptionMemory,
  { instanceId, model, options }: ModelWithOptions,
): ModelOptionMemory {
  if (!options?.length) return memory;
  return { ...memory, [instanceId]: { ...memory[instanceId], [model]: options } };
}

export function withRememberedModelOptions<T extends ModelWithOptions>(
  memory: ModelOptionMemory,
  selection: T,
): T {
  const options = memory[selection.instanceId]?.[selection.model];
  return options === undefined ||
    JSON.stringify(options) === JSON.stringify(selection.options ?? [])
    ? selection
    : { ...selection, options };
}
