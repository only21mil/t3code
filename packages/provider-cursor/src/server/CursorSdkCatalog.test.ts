import type { SDKModel, SDKUser } from "@cursor/sdk";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { vi } from "vite-plus/test";

const sdkLoad = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("Catalog must not load the SDK");
  }),
);
vi.mock("./sdk.ts", () => ({ loadCursorSdk: sdkLoad, isCursorSdkError: () => false }));

import * as CursorSdkCatalog from "./CursorSdkCatalog.ts";

const user = {
  apiKeyName: "test-key",
  userEmail: "cursor@example.com",
  createdAt: "2026-01-01T00:00:00.000Z",
} satisfies SDKUser;

const model = {
  id: "claude-opus-4-8",
  displayName: "Opus 4.8",
  parameters: [],
} satisfies SDKModel;

const catalogError = () =>
  new CursorSdkCatalog.CursorSdkCatalogError({
    authenticationFailure: false,
    cause: new Error("catalog unavailable"),
  });

describe("CursorSdkCatalog", () => {
  it.effect.each([
    { route: "me", status: 200, body: user, expected: "ready" },
    {
      route: "me",
      status: 401,
      body: { error: { code: "feature_unavailable" } },
      expected: "unauthenticated",
    },
    {
      route: "me",
      status: 403,
      body: { error: { code: "feature_unavailable" } },
      expected: "no-user",
    },
    { route: "me", status: 403, body: { code: "plan_required" }, expected: "plan" },
    { route: "models", status: 403, body: { error: { code: "plan_required" } }, expected: "plan" },
    { route: "me", status: 503, body: "Unavailable", expected: "error" },
  ])(
    "reads $route HTTP $status as $expected without loading the SDK",
    ({ route, status, body, expected }) =>
      Effect.gen(function* () {
        sdkLoad.mockClear();
        const requests: Array<string> = [];
        const models = [
          {
            ...model,
            aliases: ["opus"],
            parameters: [{ id: "fast", values: [{ value: "true" }] }],
            variants: [
              {
                displayName: "Fast",
                params: [{ id: "fast", value: "true" }],
                isDefault: true,
                isMaxMode: true,
              },
            ],
          },
        ];
        const client = HttpClient.make((request) => {
          expect(request.headers.authorization).toBe("Bearer test-key");
          expect(request.method).toBe("GET");
          requests.push(request.url);
          const matches = request.url === `https://api.cursor.com/v1/${route}`;
          const responseBody = matches
            ? body
            : request.url.endsWith("/me")
              ? user
              : { items: models };
          const response =
            typeof responseBody === "string"
              ? new Response(responseBody, { status: matches ? status : 200 })
              : Response.json(responseBody, { status: matches ? status : 200 });
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        });
        const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
          Effect.provide(
            CursorSdkCatalog.layer.pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            ),
          ),
        );
        expect(sdkLoad).not.toHaveBeenCalled();
        const result = yield* catalog.read("test-key").pipe(Effect.exit);
        expect(requests).toContain(`https://api.cursor.com/v1/${route}`);
        if (expected === "ready" || expected === "no-user") {
          expect(Exit.isSuccess(result)).toBe(true);
          if (Exit.isSuccess(result))
            expect(result.value).toEqual({
              user: expected === "no-user" ? undefined : user,
              models,
            });
        } else {
          expect(Exit.isFailure(result)).toBe(true);
          if (Exit.isFailure(result))
            expect(Cause.squash(result.cause)).toMatchObject({
              authenticationFailure: expected === "unauthenticated",
              planRequired: expected === "plan",
              accountBlocked: expected === "blocked",
            });
        }
        expect(sdkLoad).not.toHaveBeenCalled();
      }),
  );

  it.effect("does not cache failed or empty model discovery", () =>
    Effect.gen(function* () {
      let modelCalls = 0;
      const catalog = yield* CursorSdkCatalog.makeCursorSdkCatalog({
        readUser: () => Effect.succeed(user),
        readModels: () =>
          Effect.suspend(() => {
            modelCalls += 1;
            if (modelCalls === 1) return Effect.fail(catalogError());
            if (modelCalls === 2) return Effect.succeed([]);
            return Effect.succeed([model]);
          }),
      });

      expect(Exit.isFailure(yield* Effect.exit(catalog.read("test-key")))).toBe(true);
      expect((yield* catalog.read("test-key")).models).toEqual([]);
      expect((yield* catalog.read("test-key")).models).toEqual([model]);
      expect((yield* catalog.read("test-key")).models).toEqual([model]);
      expect(modelCalls).toBe(3);
    }),
  );

  it.effect(
    "uses the passed backend URL, sets endpoint, and falls back to server Config or api.cursor.com",
    () =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(request.url.endsWith("/v1/me") ? user : { items: [model] }),
            ),
          );
        });
        const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
          Effect.provide(
            CursorSdkCatalog.layer.pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({
                    CURSOR_BACKEND_URL: "https://server-gateway.example.com/",
                  }),
                ),
              ),
            ),
          ),
        );

        const entrySnapshot = yield* catalog.read(
          "entry-key",
          "https://entry-gateway.example.com/custom/",
        );
        const serverSnapshot = yield* catalog.read("entry-key");
        const defaultOverrideSnapshot = yield* catalog.read("entry-key", "https://api.cursor.com/");
        const api2OverrideSnapshot = yield* catalog.read("entry-key", "https://api2.cursor.sh/");
        const clearedOverrideSnapshot = yield* catalog.read("entry-key", "");
        const blankOverrideSnapshot = yield* catalog.read("entry-key", "   ");

        expect(entrySnapshot.endpoint).toBe("https://entry-gateway.example.com");
        expect(serverSnapshot.endpoint).toBe("https://server-gateway.example.com");
        expect(defaultOverrideSnapshot.endpoint).toBeUndefined();
        expect(api2OverrideSnapshot.endpoint).toBeUndefined();
        expect(clearedOverrideSnapshot.endpoint).toBeUndefined();
        expect(blankOverrideSnapshot.endpoint).toBeUndefined();
        expect(requests).toEqual(
          expect.arrayContaining([
            "https://entry-gateway.example.com/custom/v1/me",
            "https://entry-gateway.example.com/custom/v1/models",
            "https://server-gateway.example.com/v1/me",
            "https://server-gateway.example.com/v1/models",
            "https://api.cursor.com/v1/me",
            "https://api.cursor.com/v1/models",
          ]),
        );
        expect(requests.some((url) => url.startsWith("https://api2.cursor.sh/"))).toBe(false);
        expect(requests.filter((url) => url === "https://api.cursor.com/v1/models")).toHaveLength(
          1,
        );
        expect(requests.filter((url) => url === "https://api.cursor.com/v1/me")).toHaveLength(4);
      }),
  );

  it.effect("rejects malformed nonblank backend URL overrides before making requests", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const client = HttpClient.make((request) => {
        requests.push(request.url);
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
      });
      const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  CURSOR_BACKEND_URL: "https://server-gateway.example.com/",
                }),
              ),
            ),
          ),
        ),
      );

      for (const invalidUrl of ["/", "///", "not-a-url", "ftp://gateway.example.com"]) {
        const result = yield* catalog.read("entry-key", invalidUrl).pipe(Effect.exit);
        expect(Exit.isFailure(result)).toBe(true);
        if (Exit.isFailure(result)) {
          expect(Cause.squash(result.cause)).toMatchObject({ authenticationFailure: false });
        }
      }
      expect(requests).toEqual([]);

      const badServerCatalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ CURSOR_BACKEND_URL: "///" })),
            ),
          ),
        ),
      );
      expect(Exit.isFailure(yield* badServerCatalog.read("entry-key").pipe(Effect.exit))).toBe(
        true,
      );
      expect(requests).toEqual([]);
    }),
  );

  it.effect("does not share cached models across different backend URLs for the same key", () =>
    Effect.gen(function* () {
      const modelCalls: Array<string | undefined> = [];
      const catalog = yield* CursorSdkCatalog.makeCursorSdkCatalog({
        readUser: () => Effect.succeed(user),
        readModels: (_apiKey, backendUrl) =>
          Effect.sync(() => {
            modelCalls.push(backendUrl);
            return [
              {
                ...model,
                id: backendUrl === "https://gateway-a.example.com" ? "model-a" : "model-b",
                displayName: backendUrl ?? "default",
              },
            ];
          }),
      });

      const first = yield* catalog.read("shared-key", "https://gateway-a.example.com/");
      const firstCached = yield* catalog.read("shared-key", "https://gateway-a.example.com");
      const second = yield* catalog.read("shared-key", "https://gateway-b.example.com");

      expect(first.models.map((item) => item.id)).toEqual(["model-a"]);
      expect(firstCached.models.map((item) => item.id)).toEqual(["model-a"]);
      expect(second.models.map((item) => item.id)).toEqual(["model-b"]);
      expect(first.endpoint).toBe("https://gateway-a.example.com");
      expect(second.endpoint).toBe("https://gateway-b.example.com");
      const api2 = yield* catalog.read("shared-key", "https://api2.cursor.sh/");
      expect(api2.endpoint).toBeUndefined();
      expect(modelCalls).toEqual([
        "https://gateway-a.example.com",
        "https://gateway-b.example.com",
        "https://api.cursor.com",
      ]);
    }),
  );
});
