import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { ConnectionBlockedError } from "../connection/model.ts";
import {
  accountEnvironmentActionTitle,
  accountEnvironmentDeregisterMessage,
  presentAccountEnvironment,
  resolveAccountEnvironmentAvailability,
  shortEnvironmentId,
} from "./accountEnvironmentPresentation.ts";
import {
  EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
  type RelayEnvironmentDiscoveryState,
} from "./discovery.ts";

const activeId = EnvironmentId.make("4f2b8a1c-9e4d-4b2a-8c3e-111111111111");
const staleId = EnvironmentId.make("9c7e2f10-3a4b-4d1e-9f2a-222222222222");

function makeEnvironment(
  environmentId: EnvironmentId,
  overrides: Partial<RelayClientEnvironmentRecord> = {},
): RelayClientEnvironmentRecord {
  return {
    environmentId,
    label: "MacBook Pro",
    endpoint: {
      httpBaseUrl: "https://host.example.test",
      wsBaseUrl: "wss://host.example.test",
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

describe("shortEnvironmentId", () => {
  it("uses an 8-char prefix for distinct UUIDs and keeps short IDs unchanged", () => {
    expect(shortEnvironmentId(activeId, [activeId, staleId])).toBe("4f2b8a1c");
    expect(shortEnvironmentId(staleId, [activeId, staleId])).toBe("9c7e2f10");
    expect(shortEnvironmentId("env-1", ["env-2"])).toBe("env-1");
  });

  it("extends past colliding prefixes and avoids trailing hyphens", () => {
    const first = "4f2b8a1c-1111-4b2a-8c3e-111111111111";
    const second = "4f2b8a1c-2222-4b2a-8c3e-222222222222";
    expect(shortEnvironmentId(first, [first, second])).toBe("4f2b8a1c-1");
    expect(shortEnvironmentId(second, [first, second])).toBe("4f2b8a1c-2");
    expect(shortEnvironmentId("abc-def-1234", [])).toBe("abc-def-1");
    expect(shortEnvironmentId("environment-1", ["environment-1", "environment-2"])).toBe(
      "environment-1",
    );
  });
});

describe("resolveAccountEnvironmentAvailability", () => {
  const env = makeEnvironment(activeId);

  it("maps discovery entry states and never calls probe failures offline", () => {
    const makeState = (availability: "online" | "offline" | "checking" | "error") =>
      ({
        ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
        listed: true,
        environments: new Map([
          [
            activeId,
            {
              environment: env,
              availability,
              status: Option.none(),
              error: Option.none(),
            },
          ],
        ]),
      }) satisfies RelayEnvironmentDiscoveryState;

    expect(resolveAccountEnvironmentAvailability(makeState("online"), activeId)).toBe("online");
    expect(resolveAccountEnvironmentAvailability(makeState("offline"), activeId)).toBe("offline");
    expect(resolveAccountEnvironmentAvailability(makeState("checking"), activeId)).toBe("checking");
    expect(resolveAccountEnvironmentAvailability(makeState("error"), activeId)).toBe("unavailable");
  });

  it("treats pre-list and in-flight refresh as checking, and offline/error/unlisted as unavailable", () => {
    expect(
      resolveAccountEnvironmentAvailability(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE, activeId),
    ).toBe("checking");

    expect(
      resolveAccountEnvironmentAvailability(
        { ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE, listed: true, refreshing: true },
        activeId,
      ),
    ).toBe("checking");

    expect(
      resolveAccountEnvironmentAvailability(
        { ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE, offline: true },
        activeId,
      ),
    ).toBe("unavailable");

    expect(
      resolveAccountEnvironmentAvailability(
        {
          ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
          error: Option.some(
            new ConnectionBlockedError({
              reason: "configuration",
              detail: "Relay unavailable",
            }),
          ),
        },
        activeId,
      ),
    ).toBe("unavailable");

    expect(
      resolveAccountEnvironmentAvailability(
        { ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE, listed: true, refreshing: false },
        activeId,
      ),
    ).toBe("unavailable");
  });

  it("ignores cached entry statuses when the client is offline or discovery failed", () => {
    const checkingId = EnvironmentId.make("1a2b3c4d-5e6f-4a7b-8c9d-333333333333");
    const staleEnv = makeEnvironment(staleId);
    const checkingEnv = makeEnvironment(checkingId);
    const populatedEnvironments = new Map([
      [
        activeId,
        {
          environment: env,
          availability: "online" as const,
          status: Option.none(),
          error: Option.none(),
        },
      ],
      [
        staleId,
        {
          environment: staleEnv,
          availability: "offline" as const,
          status: Option.none(),
          error: Option.none(),
        },
      ],
      [
        checkingId,
        {
          environment: checkingEnv,
          availability: "checking" as const,
          status: Option.none(),
          error: Option.none(),
        },
      ],
    ]);

    const offlineWithCache: RelayEnvironmentDiscoveryState = {
      ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
      listed: true,
      offline: true,
      environments: populatedEnvironments,
    };

    expect(resolveAccountEnvironmentAvailability(offlineWithCache, activeId)).toBe("unavailable");
    expect(resolveAccountEnvironmentAvailability(offlineWithCache, staleId)).toBe("unavailable");
    expect(resolveAccountEnvironmentAvailability(offlineWithCache, checkingId)).toBe("unavailable");

    const offlinePresented = presentAccountEnvironment({
      environment: env,
      peerEnvironmentIds: [activeId, staleId],
      discovery: offlineWithCache,
      locale: "en-US",
    });
    expect(offlinePresented.availabilityLabel).toBe("Status unknown");
    expect(offlinePresented.summaryLabel).toBe("Status unknown · ID 4f2b8a1c");
    expect(accountEnvironmentDeregisterMessage(offlinePresented)).toContain(
      "“MacBook Pro” (Status unknown · ID 4f2b8a1c)",
    );

    const erroredWithCache: RelayEnvironmentDiscoveryState = {
      ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
      listed: true,
      error: Option.some(
        new ConnectionBlockedError({
          reason: "configuration",
          detail: "Relay unavailable",
        }),
      ),
      environments: populatedEnvironments,
    };

    expect(resolveAccountEnvironmentAvailability(erroredWithCache, activeId)).toBe("unavailable");
    expect(resolveAccountEnvironmentAvailability(erroredWithCache, staleId)).toBe("unavailable");
    expect(resolveAccountEnvironmentAvailability(erroredWithCache, checkingId)).toBe("unavailable");
  });
});

describe("presentAccountEnvironment", () => {
  it("disambiguates two same-named hosts in row summaries, action titles, and deregister copy", () => {
    const active = makeEnvironment(activeId, { linkedAt: "2026-12-30T10:00:00.000Z" });
    const stale = makeEnvironment(staleId, {
      linkedAt: "not-a-date",
      endpoint: {
        httpBaseUrl: "https://stale.example.test",
        wsBaseUrl: "wss://stale.example.test",
        providerKind: "t3_relay",
      },
    });
    const discovery: RelayEnvironmentDiscoveryState = {
      ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
      listed: true,
      environments: new Map([
        [
          activeId,
          {
            environment: active,
            availability: "online",
            status: Option.none(),
            error: Option.none(),
          },
        ],
        [
          staleId,
          {
            environment: stale,
            availability: "offline",
            status: Option.none(),
            error: Option.none(),
          },
        ],
      ]),
    };

    const peerIds = [activeId, staleId];
    const activePresented = presentAccountEnvironment({
      environment: active,
      peerEnvironmentIds: peerIds,
      discovery,
      isCurrentDevice: true,
      locale: "en-US",
    });
    const stalePresented = presentAccountEnvironment({
      environment: stale,
      peerEnvironmentIds: peerIds,
      discovery,
      isCurrentDevice: false,
      locale: "en-US",
    });

    expect(activePresented.summaryLabel).toBe("Online · This device · ID 4f2b8a1c");
    expect(activePresented.metadataLabel).toContain("Managed tunnel");
    expect(accountEnvironmentActionTitle(activePresented)).toBe(
      "MacBook Pro (Online · This device · ID 4f2b8a1c)",
    );
    expect(accountEnvironmentDeregisterMessage(activePresented)).toContain(
      "“MacBook Pro” (Online · This device · ID 4f2b8a1c) is running on this device",
    );

    expect(stalePresented.summaryLabel).toBe("Offline · ID 9c7e2f10");
    expect(stalePresented.metadataLabel).toBe("Link date unavailable · Activity publishing only");
    expect(accountEnvironmentActionTitle(stalePresented)).toBe(
      "MacBook Pro (Offline · ID 9c7e2f10)",
    );
    expect(accountEnvironmentDeregisterMessage(stalePresented)).toContain(
      "“MacBook Pro” (Offline · ID 9c7e2f10) will be removed from this account.",
    );
  });
});
