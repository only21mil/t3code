import * as Option from "effect/Option";

import { normalizeDesktopAppFlavor, type DesktopAppFlavor } from "../app/DesktopStatePaths.ts";

export const R3_CLI_SHIM_MARKER = "Written by R3 Code: runs the desktop app's bundled t3 CLI.";

export function isExplicitR3AppFlavor(value: string | null | undefined): boolean {
  return value !== null && value !== undefined && normalizeDesktopAppFlavor(value) === "r3";
}

/**
 * A packaged R3 build always keeps its baked R3 identity and ignores inherited T3CODE_HOME /
 * T3CODE_PORT unless the caller explicitly sets T3CODE_APP_FLAVOR=r3 (or bots).
 */
export function resolvePackagedDesktopFlavorEnvironment(input: {
  readonly isPackaged: boolean;
  readonly embeddedAppFlavor: DesktopAppFlavor | undefined;
  readonly configuredAppFlavor: Option.Option<string>;
  readonly t3Home: Option.Option<string>;
  readonly configuredBackendPort: Option.Option<number>;
}): {
  readonly appFlavor: DesktopAppFlavor;
  readonly t3Home: Option.Option<string>;
  readonly configuredBackendPort: Option.Option<number>;
} {
  if (input.isPackaged && input.embeddedAppFlavor === "r3") {
    const explicitR3 =
      Option.isSome(input.configuredAppFlavor) &&
      isExplicitR3AppFlavor(input.configuredAppFlavor.value);
    return {
      appFlavor: "r3",
      t3Home: explicitR3 ? input.t3Home : Option.none(),
      configuredBackendPort: explicitR3 ? input.configuredBackendPort : Option.none(),
    };
  }

  const appFlavor = Option.isSome(input.configuredAppFlavor)
    ? normalizeDesktopAppFlavor(input.configuredAppFlavor.value)
    : (input.embeddedAppFlavor ?? "standard");
  return {
    appFlavor,
    t3Home: input.t3Home,
    configuredBackendPort: input.configuredBackendPort,
  };
}

/**
 * Early pre-ready Linux startup runs before DesktopEnvironment exists. Keep packaged R3 on its
 * own home unless T3CODE_APP_FLAVOR explicitly selects R3.
 */
export function resolveEarlyPackagedR3Env(
  env: NodeJS.ProcessEnv,
  packagedFlavor: DesktopAppFlavor | undefined,
): NodeJS.ProcessEnv {
  if (packagedFlavor !== "r3" || isExplicitR3AppFlavor(env.T3CODE_APP_FLAVOR)) {
    return env;
  }
  return {
    ...env,
    T3CODE_APP_FLAVOR: "r3",
    T3CODE_HOME: undefined,
    T3CODE_PORT: undefined,
  };
}

export function cliShimMarker(
  appFlavor: DesktopAppFlavor | undefined,
  standardMarker: string,
): string {
  return appFlavor === "r3" ? R3_CLI_SHIM_MARKER : standardMarker;
}

/** Accepts either R3's marker or the legacy upstream marker when updating/running R3's own launcher file. */
export function isManagedCliShimContent(
  content: string,
  appFlavor: DesktopAppFlavor | undefined,
  standardMarker: string,
): boolean {
  if (appFlavor === "r3") {
    return content.includes(R3_CLI_SHIM_MARKER) || content.includes(standardMarker);
  }
  return content.includes(standardMarker);
}

/**
 * R3 owns symlinks to R3 shims (plus pre-existing symlinks pointing specifically to this R3
 * launcher before its shim is rewritten), never symlinks to official T3 Code's launcher.
 */
export function isOwnedCliLinkContent(input: {
  readonly appFlavor: DesktopAppFlavor | undefined;
  readonly content: string;
  readonly leadsHere: boolean;
  readonly standardMarker: string;
}): boolean {
  if (input.appFlavor === "r3") {
    return (
      input.content.includes(R3_CLI_SHIM_MARKER) ||
      (input.leadsHere && input.content.includes(input.standardMarker))
    );
  }
  return input.content.includes(input.standardMarker);
}

const stripTrailingSeparators = (value: string): string => {
  const stripped = value.replace(/[\\/]+$/, "");
  return stripped.length > 0 ? stripped : value;
};

export function renderR3CliShimEnvLines(input: {
  readonly platform: "posix" | "windows";
  readonly t3Home: string;
  readonly officialT3Home?: string | undefined;
  readonly shellWord: (value: string) => string;
  readonly cmdText: (value: string) => string;
}): ReadonlyArray<string> {
  const official =
    input.officialT3Home === undefined
      ? undefined
      : stripTrailingSeparators(input.officialT3Home.trim());
  const normalizedOfficial = official && official.length > 0 ? official : undefined;

  if (input.platform === "windows") {
    const homeText = input.cmdText(input.t3Home);
    const officialChecks =
      normalizedOfficial === undefined
        ? []
        : [
            `if /i "%T3CODE_HOME%"=="${input.cmdText(normalizedOfficial)}" set "T3CODE_HOME=${homeText}"`,
            `if /i "%T3CODE_HOME%"=="${input.cmdText(normalizedOfficial)}\\" set "T3CODE_HOME=${homeText}"`,
          ];
    return [
      'if /i "%T3CODE_APP_FLAVOR%"=="r3" goto r3_env',
      'if /i "%T3CODE_APP_FLAVOR%"=="bots" goto r3_env',
      `set "T3CODE_HOME=${homeText}"`,
      'set "T3CODE_PORT="',
      "goto r3_env_done",
      ":r3_env",
      `if not defined T3CODE_HOME set "T3CODE_HOME=${homeText}"`,
      ...officialChecks,
      ":r3_env_done",
      'set "T3CODE_APP_FLAVOR=r3"',
    ];
  }

  const officialGuard =
    normalizedOfficial === undefined
      ? ""
      : ` || [ "$r3_home" = ${input.shellWord(normalizedOfficial)} ]`;
  const ws = " \t";
  return [
    `home=${input.shellWord(input.t3Home)}`,
    'r3_flavor="${T3CODE_APP_FLAVOR:-}"',
    `r3_flavor="\${r3_flavor#"\${r3_flavor%%[!${ws}]*}"}"`,
    `r3_flavor="\${r3_flavor%"\${r3_flavor##*[!${ws}]}"}"`,
    'case "$r3_flavor" in',
    "  [rR]3|[bB][oO][tT][sS])",
    '    r3_home="${T3CODE_HOME:-}"',
    `    r3_home="\${r3_home#"\${r3_home%%[!${ws}]*}"}"`,
    `    r3_home="\${r3_home%"\${r3_home##*[!${ws}]}"}"`,
    '    while [ "${r3_home%/}" != "$r3_home" ] && [ "$r3_home" != "/" ]; do r3_home="${r3_home%/}"; done',
    '    r3_user_home="${HOME:-}"',
    '    while [ "${r3_user_home%/}" != "$r3_user_home" ] && [ "$r3_user_home" != "/" ]; do r3_user_home="${r3_user_home%/}"; done',
    `    if [ -z "$r3_home" ]${officialGuard} || { [ -n "$r3_user_home" ] && [ "$r3_home" = "\${r3_user_home%/}/.t3" ]; }; then`, // r3-compat: allow
    '      export T3CODE_HOME="$home"',
    "    else",
    '      export T3CODE_HOME="$r3_home"',
    "    fi",
    "    ;;",
    "  *)",
    '    export T3CODE_HOME="$home"',
    "    unset T3CODE_PORT",
    "    ;;",
    "esac",
    "export T3CODE_APP_FLAVOR=r3",
  ];
}
