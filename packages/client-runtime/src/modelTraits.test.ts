import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  createModelCapabilities,
  getProviderOptionDescriptors,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { buildTraitsTriggerDisplay, getDescriptorStringValue } from "./modelTraits.ts";

describe("buildTraitsTriggerDisplay", () => {
  it.each([
    { currentValue: undefined, defaultValue: undefined, value: null, label: "Thinking" },
    { currentValue: undefined, defaultValue: "high", value: "high", label: "High" },
    { currentValue: "low", defaultValue: undefined, value: "low", label: "Low" },
    { currentValue: "max", defaultValue: "high", value: "max", label: "Max" },
    { id: "effort", currentValue: undefined, defaultValue: undefined, value: null, label: "" },
  ])("labels Pi thinking without inventing a selection: $label ($value)", (input) => {
    const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
      id: input.id ?? "thinking",
      label: "Thinking",
      type: "select",
      options: ["low", "high", "max"].map((id) => ({
        id,
        label: id[0]!.toUpperCase() + id.slice(1),
        ...(id === input.defaultValue ? { isDefault: true } : {}),
      })),
      ...(input.currentValue ? { currentValue: input.currentValue } : {}),
    };

    expect(
      buildTraitsTriggerDisplay({
        descriptors: [descriptor],
        primarySelectDescriptorId: descriptor.id,
        ultrathinkPromptControlled: false,
      }).label,
    ).toBe(input.label);
    expect(getDescriptorStringValue(descriptor)).toBe(input.value);
  });

  it("keeps the Fast indicator when a custom preset's tier labels are translated", () => {
    const display = buildTraitsTriggerDisplay({
      descriptors: [
        {
          id: "serviceTier",
          label: "Velocidad",
          type: "select",
          options: [
            { id: "default", label: "Estándar", isDefault: true },
            { id: "fast", label: "Rápido" },
          ],
          currentValue: "fast",
        },
      ],
      primarySelectDescriptorId: null,
      ultrathinkPromptControlled: false,
    });

    expect(display).toMatchObject({ label: "Rápido", speedIcon: "fast" });
  });

  it("reflects reported serviceTier and preserves explicit draft overrides", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          role: "reasoning",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "serviceTier",
          label: "Speed",
          type: "select",
          options: [
            { id: "default", label: "Standard", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
      ],
    });
    const instanceId = ProviderInstanceId.make("codex");
    const reportedModelSelection = {
      instanceId,
      model: "gpt-5.4",
      options: [
        { id: "effort", value: "high" },
        { id: "serviceTier", value: "fast" },
      ],
    };

    const reportedDisplay = buildTraitsTriggerDisplay({
      descriptors: getProviderOptionDescriptors({ caps, selections: undefined }),
      primarySelectDescriptorId: "effort",
      ultrathinkPromptControlled: false,
      modelSelection: { instanceId, model: "gpt-5.4", options: [] },
      reportedModelSelection,
    });
    expect(reportedDisplay).toEqual({
      label: "High Fast",
      speedIcon: "fast",
      ultracode: false,
    });

    const explicitSelections = [{ id: "serviceTier", value: "default" }];
    const overriddenDisplay = buildTraitsTriggerDisplay({
      descriptors: getProviderOptionDescriptors({ caps, selections: explicitSelections }),
      primarySelectDescriptorId: "effort",
      ultrathinkPromptControlled: false,
      modelSelection: { instanceId, model: "gpt-5.4", options: explicitSelections },
      reportedModelSelection,
    });
    expect(overriddenDisplay).toEqual({
      label: "High",
      speedIcon: null,
      ultracode: false,
    });
  });

  it("reflects reported boolean options while preserving explicit false overrides", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [
        { id: "fastMode", label: "Fast", type: "boolean", currentValue: true },
        { id: "ultracode", label: "Ultracode", type: "boolean" },
        { id: "thinking", label: "Thinking", type: "boolean" },
      ],
    });
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const reportedModelSelection = {
      instanceId,
      model: "claude-opus-5",
      options: [
        { id: "fastMode", value: true },
        { id: "ultracode", value: true },
        { id: "thinking", value: true },
      ],
    };

    const implicitSelections = withImplicitFastModeDefault(caps, undefined);
    const implicitDescriptors = getProviderOptionDescriptors({
      caps,
      selections: implicitSelections,
    });

    // When fastMode is absent from modelSelection.options, reported values apply.
    expect(
      buildTraitsTriggerDisplay({
        descriptors: implicitDescriptors,
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
        modelSelection: { instanceId, model: "claude-opus-5", options: [] },
        reportedModelSelection,
      }),
    ).toEqual({
      label: "Ultracode · Thinking On · Fast",
      speedIcon: "fast",
      ultracode: true,
    });

    // When withImplicitFastModeDefault populates modelSelection.options with fastMode: false,
    // explicit false is preserved for fastMode while unset booleans still reflect reported values.
    expect(
      buildTraitsTriggerDisplay({
        descriptors: implicitDescriptors,
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
        modelSelection: {
          instanceId,
          model: "claude-opus-5",
          options: implicitSelections ?? [],
        },
        reportedModelSelection,
      }),
    ).toEqual({
      label: "Ultracode · Thinking On",
      speedIcon: null,
      ultracode: true,
    });

    // Without reportedModelSelection, withImplicitFastModeDefault keeps catalog fastMode off.
    expect(
      buildTraitsTriggerDisplay({
        descriptors: implicitDescriptors,
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
        modelSelection: { instanceId, model: "claude-opus-5", options: [] },
        reportedModelSelection: null,
      }),
    ).toEqual({
      label: "Thinking Off",
      speedIcon: null,
      ultracode: false,
    });
  });
});
