import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  cliShimMarker,
  isExplicitR3AppFlavor,
  isManagedCliShimContent,
  isOwnedCliLinkContent,
  R3_CLI_SHIM_MARKER,
  resolveEarlyPackagedR3Env,
  resolveEffectivePackagedAppFlavor,
  resolvePackagedDesktopFlavorEnvironment,
} from "./envIsolation.ts";

describe("envIsolation", () => {
  it("detects explicit R3 app flavor values", () => {
    assert.isTrue(isExplicitR3AppFlavor("r3"));
    assert.isTrue(isExplicitR3AppFlavor("  R3  "));
    assert.isTrue(isExplicitR3AppFlavor("bots"));
    assert.isFalse(isExplicitR3AppFlavor(undefined));
    assert.isFalse(isExplicitR3AppFlavor(""));
    assert.isFalse(isExplicitR3AppFlavor("   "));
    assert.isFalse(isExplicitR3AppFlavor("standard"));
  });

  it("keeps packaged R3 flavor authoritative over inherited T3CODE_APP_FLAVOR=standard", () => {
    assert.equal(
      resolveEffectivePackagedAppFlavor({
        isPackaged: true,
        embeddedAppFlavor: "r3",
        configuredAppFlavor: "standard",
      }),
      "r3",
    );
    assert.equal(
      resolveEffectivePackagedAppFlavor({
        isPackaged: true,
        embeddedAppFlavor: "r3",
        configuredAppFlavor: "",
      }),
      "r3",
    );
    assert.equal(
      resolveEffectivePackagedAppFlavor({
        isPackaged: false,
        embeddedAppFlavor: undefined,
        configuredAppFlavor: "r3",
      }),
      "r3",
    );
    assert.equal(
      resolveEffectivePackagedAppFlavor({
        isPackaged: true,
        embeddedAppFlavor: undefined,
        configuredAppFlavor: undefined,
      }),
      "standard",
    );
  });

  it("isolates packaged R3 home and port unless T3CODE_APP_FLAVOR explicitly selects R3", () => {
    const inherited = resolvePackagedDesktopFlavorEnvironment({
      isPackaged: true,
      embeddedAppFlavor: "r3",
      configuredAppFlavor: Option.none(),
      t3Home: Option.some("/home/alice/.t3-nightly"),
      configuredBackendPort: Option.some(3774),
    });
    assert.deepEqual(inherited, {
      appFlavor: "r3",
      t3Home: Option.none(),
      configuredBackendPort: Option.none(),
    });

    const standardOverride = resolvePackagedDesktopFlavorEnvironment({
      isPackaged: true,
      embeddedAppFlavor: "r3",
      configuredAppFlavor: Option.some("standard"),
      t3Home: Option.some("/home/alice/.t3-nightly"),
      configuredBackendPort: Option.some(3774),
    });
    assert.deepEqual(standardOverride, {
      appFlavor: "r3",
      t3Home: Option.none(),
      configuredBackendPort: Option.none(),
    });

    const explicit = resolvePackagedDesktopFlavorEnvironment({
      isPackaged: true,
      embeddedAppFlavor: "r3",
      configuredAppFlavor: Option.some("r3"),
      t3Home: Option.some("/tmp/custom-r3"),
      configuredBackendPort: Option.some(3900),
    });
    assert.deepEqual(explicit, {
      appFlavor: "r3",
      t3Home: Option.some("/tmp/custom-r3"),
      configuredBackendPort: Option.some(3900),
    });

    const dev = resolvePackagedDesktopFlavorEnvironment({
      isPackaged: false,
      embeddedAppFlavor: undefined,
      configuredAppFlavor: Option.some("r3"),
      t3Home: Option.some("/tmp/dev-r3"),
      configuredBackendPort: Option.some(3775),
    });
    assert.deepEqual(dev, {
      appFlavor: "r3",
      t3Home: Option.some("/tmp/dev-r3"),
      configuredBackendPort: Option.some(3775),
    });
  });

  it("strips inherited T3CODE_HOME and T3CODE_PORT for early packaged R3 startup", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      T3CODE_HOME: "/home/alice/.t3-nightly",
      T3CODE_PORT: "3774",
      PATH: "/usr/bin",
    };
    const isolated = resolveEarlyPackagedR3Env(baseEnv, "r3");
    assert.equal(isolated.T3CODE_APP_FLAVOR, "r3");
    assert.isUndefined(isolated.T3CODE_HOME);
    assert.isUndefined(isolated.T3CODE_PORT);
    assert.equal(isolated.PATH, "/usr/bin");

    const explicitEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      T3CODE_APP_FLAVOR: "r3",
    };
    assert.strictEqual(resolveEarlyPackagedR3Env(explicitEnv, "r3"), explicitEnv);
    assert.strictEqual(resolveEarlyPackagedR3Env(baseEnv, undefined), baseEnv);
  });

  it("separates R3 and official T3 CLI shim ownership while protecting legacy R3 links", () => {
    const standardMarker = "Written by T3 Code: runs the desktop app's bundled t3 CLI.";
    const r3DefaultLauncher = "/home/alice/.r3-code/bin/t3";
    const officialLauncher = "/home/alice/.t3/bin/t3";
    const oldStandardLauncher = "/home/alice/old-t3/bin/t3";

    assert.equal(cliShimMarker("r3", standardMarker), R3_CLI_SHIM_MARKER);
    assert.equal(cliShimMarker("standard", standardMarker), standardMarker);
    assert.equal(cliShimMarker(undefined, standardMarker), standardMarker);

    assert.isTrue(isManagedCliShimContent(`# ${R3_CLI_SHIM_MARKER}`, "r3", standardMarker));
    assert.isTrue(isManagedCliShimContent(`# ${standardMarker}`, "r3", standardMarker));
    assert.isFalse(isManagedCliShimContent("# custom user script", "r3", standardMarker));
    assert.isFalse(isManagedCliShimContent(`# ${R3_CLI_SHIM_MARKER}`, "standard", standardMarker));

    // R3 never owns official T3's symlink.
    assert.isFalse(
      isOwnedCliLinkContent({
        appFlavor: "r3",
        content: `# ${standardMarker}`,
        leadsHere: false,
        resolvedTarget: officialLauncher,
        r3DefaultLauncher,
        standardMarker,
      }),
    );
    // R3 owns its own legacy symlink pointing to ~/.r3-code/bin/t3.
    assert.isTrue(
      isOwnedCliLinkContent({
        appFlavor: "r3",
        content: `# ${standardMarker}`,
        leadsHere: true,
        resolvedTarget: r3DefaultLauncher,
        r3DefaultLauncher,
        standardMarker,
      }),
    );
    // R3 owns any link carrying the R3 marker.
    assert.isTrue(
      isOwnedCliLinkContent({
        appFlavor: "r3",
        content: `# ${R3_CLI_SHIM_MARKER}`,
        leadsHere: false,
        resolvedTarget: "/home/alice/old-r3/bin/t3",
        r3DefaultLauncher,
        standardMarker,
      }),
    );
    // Standard T3 never claims a new R3 link or a legacy R3 link pointing to ~/.r3-code/bin/t3.
    assert.isFalse(
      isOwnedCliLinkContent({
        appFlavor: "standard",
        content: `# ${R3_CLI_SHIM_MARKER}`,
        leadsHere: false,
        resolvedTarget: r3DefaultLauncher,
        r3DefaultLauncher,
        standardMarker,
      }),
    );
    assert.isFalse(
      isOwnedCliLinkContent({
        appFlavor: "standard",
        content: `# ${standardMarker}`,
        leadsHere: false,
        resolvedTarget: r3DefaultLauncher,
        r3DefaultLauncher,
        standardMarker,
      }),
    );
    // Standard T3 still recognizes a previous standard T3 home's symlink.
    assert.isTrue(
      isOwnedCliLinkContent({
        appFlavor: "standard",
        content: `# ${standardMarker}`,
        leadsHere: false,
        resolvedTarget: oldStandardLauncher,
        r3DefaultLauncher,
        standardMarker,
      }),
    );
  });
});
