import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { refreshProvidersSingleFlightKey } from "./server.ts";

const ENVIRONMENT_ID = EnvironmentId.make("refresh-providers-test");

describe("server refreshProviders", () => {
  it("keeps a manual secret reload separate from a quiet refresh", () => {
    const quiet = refreshProvidersSingleFlightKey(
      { environmentId: ENVIRONMENT_ID, input: { refreshModels: true } },
      true,
    );
    const manual = refreshProvidersSingleFlightKey(
      { environmentId: ENVIRONMENT_ID, input: { refreshModels: true, reloadSecrets: true } },
      true,
    );

    expect(manual).not.toBe(quiet);
  });
});
