import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";

import * as DesktopBackendPool from "./DesktopBackendPool.ts";

// Each /oauth/token attempt may take 10 s, so a backend busy after ready needs several attempts.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
const BEARER_REFRESH_SKEW_MS = 60_000;
const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);

const isTransientBearerBootstrapError = (error: RemoteEnvironmentRequestError): boolean => {
  switch (error._tag) {
    case "RemoteEnvironmentAuthFetchError":
    case "RemoteEnvironmentAuthTimeoutError":
      return true;
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status);
    default:
      return false;
  }
};

export class DesktopLocalEnvironmentAuthBackendNotConfiguredError extends Schema.TaggedError<DesktopLocalEnvironmentAuthBackendNotConfiguredError>()(
  "DesktopLocalEnvironmentAuthBackendNotConfiguredError",
  {},
) {
  override get message(): string {
    return "Local backend is not configured.";
  }
}

export class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<DesktopLocalEnvironmentAuthSessionBootstrapError>()(
  "DesktopLocalEnvironmentAuthSessionBootstrapError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to create the local desktop bearer session.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

interface DesktopSession {
  readonly token: string;
  readonly httpBaseUrl: string;
}

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    readonly getSession: Effect.Effect<DesktopSession, DesktopLocalEnvironmentAuthError>;
    /** Drops a token the server refused, so the next `getSession` signs in again. */
    readonly forgetBearerToken: (token: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const tokenRef = yield* Ref.make(
    Option.none<{ readonly session: DesktopSession; readonly refreshAtMs: number }>(),
  );
  const mutex = yield* Semaphore.make(1);

  const primary = yield* pool.primary;
  const getSession = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        const cached = yield* Ref.get(tokenRef);
        if (Option.isSome(cached) && (yield* Clock.currentTimeMillis) < cached.value.refreshAtMs) {
          const config = yield* primary.currentConfig;
          if (
            Option.isSome(config) &&
            config.value.httpBaseUrl.href === cached.value.session.httpBaseUrl &&
            (yield* primary.snapshot).ready
          ) {
            return cached.value.session;
          }
        }
        if (!(yield* primary.waitForReady(Duration.infinity))) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const exchange = Effect.gen(function* () {
          // A restart between attempts can replace both the endpoint and its credential.
          if (!(yield* primary.waitForReady(Duration.infinity))) {
            return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
          }
          const config = yield* primary.currentConfig;
          if (Option.isNone(config)) {
            return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
          }
          const { bootstrap, httpBaseUrl } = config.value;
          const secret = bootstrap.desktopBootstrapSecret;
          const credential =
            secret === undefined
              ? bootstrap.desktopBootstrapToken
              : yield* currentDesktopBootstrapToken(secret, yield* Clock.currentTimeMillis).pipe(
                  Effect.provideService(Mac.Mac, mac),
                );
          if (!credential) {
            return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
          }
          const session = yield* bootstrapRemoteBearerSession({
            httpBaseUrl: httpBaseUrl.href,
            credential,
            clientMetadata: {
              label: "T3 Code Desktop",
              deviceType: "desktop",
            },
          }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
          const refreshAtMs =
            (yield* Clock.currentTimeMillis) + session.expires_in * 1_000 - BEARER_REFRESH_SKEW_MS;
          const result = { token: session.access_token, httpBaseUrl: httpBaseUrl.href };
          yield* Ref.set(tokenRef, Option.some({ session: result, refreshAtMs }));
          return result;
        });
        return yield* exchange.pipe(
          Effect.retry({
            while: (error) =>
              error._tag !== "DesktopLocalEnvironmentAuthBackendNotConfiguredError" &&
              isTransientBearerBootstrapError(error),
            schedule: Schedule.spaced(BOOTSTRAP_TRANSIENT_RETRY_INTERVAL),
          }),
          Effect.timeout(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT),
          Effect.mapError((cause) =>
            cause._tag === "DesktopLocalEnvironmentAuthBackendNotConfiguredError"
              ? cause
              : new DesktopLocalEnvironmentAuthSessionBootstrapError({ cause }),
          ),
        );
      }),
    )
    .pipe(Effect.withSpan("desktop.localEnvironmentAuth.getSession"));

  const forgetBearerToken = (token: string) =>
    Ref.update(
      tokenRef,
      Option.filter((cached) => cached.session.token !== token),
    );

  return DesktopLocalEnvironmentAuth.of({ getSession, forgetBearerToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
