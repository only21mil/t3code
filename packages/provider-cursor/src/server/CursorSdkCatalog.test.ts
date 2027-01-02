import type { SDKModel, SDKUser } from "@cursor/sdk";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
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
    {
      route: "models",
      status: 401,
      body: { error: { message: "unauthorized" } },
      expected: "unauthenticated",
    },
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
          if (request.url.startsWith("https://api2.cursor.sh/")) {
            expect(request.method).toBe("POST");
            const responseBody = request.url.endsWith("/auth/exchange_user_api_key")
              ? { accessToken: "access-token" }
              : { useModelParameters: false, models: [] };
            return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(responseBody)));
          }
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

  it.effect("discovers early-access models from AvailableModels and caches merged results", () =>
    Effect.gen(function* () {
      let modelRequests = 0;
      let availableModelsRequests = 0;
      const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
        if (request.url === "https://api.cursor.com/v1/me") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
        }
        if (request.url === "https://api.cursor.com/v1/models") {
          modelRequests += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ items: [model] })),
          );
        }
        if (request.url === "https://api2.cursor.sh/auth/exchange_user_api_key") {
          expect(request.method).toBe("POST");
          expect(request.headers.authorization).toBe("Bearer test-key");
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ accessToken: "access-token" })),
          );
        }
        if (request.url === "https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels") {
          availableModelsRequests += 1;
          expect(request.method).toBe("POST");
          expect(request.headers.authorization).toBe("Bearer access-token");
          expect(request.headers["connect-protocol-version"]).toBe("1");
          expect(request.headers["x-cursor-client-type"]).toBe("sdk");
          const rawBody =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          expect(JSON.parse(rawBody)).toEqual({
            useModelParameters: true,
            doNotUseMarkdown: true,
          });
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                useModelParameters: true,
                models: [
                  {
                    name: "grok-5-beta",
                    clientDisplayName: "Grok 5 Beta (Full)",
                    inputboxShortModelName: "Grok 5 Beta",
                    idAliases: ["grok-5"],
                    parameterDefinitions: [
                      {
                        id: "effort",
                        name: "Effort",
                        parameterType: {
                          enumParameter: {
                            values: [
                              { value: "medium", displayName: "Medium" },
                              { value: "high", displayName: "High" },
                            ],
                          },
                        },
                      },
                      {
                        id: "fast",
                        name: "Fast",
                        parameterType: {
                          booleanParameter: {
                            values: [{ value: "false" }, { value: "true", displayName: "Fast" }],
                          },
                        },
                      },
                    ],
                    variants: [
                      {
                        parameterValues: [
                          { id: "effort", value: "medium" },
                          { id: "fast", value: "false" },
                        ],
                        displayName: "Grok 5 Beta Medium",
                        isDefaultNonMaxConfig: true,
                      },
                      {
                        parameterValues: [
                          { id: "effort", value: "high" },
                          { id: "fast", value: "false" },
                        ],
                        displayName: "Grok 5 Beta High",
                        displayNameOutsidePicker: "Grok 5 Beta High Max",
                        tagline: "Extended reasoning",
                        isDefaultMaxConfig: true,
                        isMaxMode: true,
                      },
                    ],
                  },
                  {
                    name: "auto-smart",
                    clientDisplayName: "Auto Smart",
                  },
                ],
              }),
            ),
          );
        }
        return Effect.die(`Unexpected request: ${request.url}`);
      });
      const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
        ),
      );

      const first = yield* catalog.read("test-key");
      const second = yield* catalog.read("test-key");
      expect(second).toEqual(first);
      expect(modelRequests).toBe(1);
      expect(availableModelsRequests).toBe(1);
      expect(first.models).toEqual([
        model,
        {
          id: "grok-5-beta",
          displayName: "Grok 5 Beta",
          aliases: ["grok-5"],
          parameters: [
            {
              id: "effort",
              displayName: "Effort",
              values: [
                { value: "medium", displayName: "Medium" },
                { value: "high", displayName: "High" },
              ],
            },
            {
              id: "fast",
              displayName: "Fast",
              values: [{ value: "false" }, { value: "true", displayName: "Fast" }],
            },
          ],
          variants: [
            {
              params: [
                { id: "effort", value: "medium" },
                { id: "fast", value: "false" },
              ],
              displayName: "Grok 5 Beta Medium",
            },
            {
              params: [
                { id: "effort", value: "high" },
                { id: "fast", value: "false" },
              ],
              displayName: "Grok 5 Beta High Max",
              description: "Extended reasoning",
              isDefault: true,
              isMaxMode: true,
            },
          ],
        },
        {
          id: "auto-smart",
          displayName: "Auto Smart",
        },
        {
          id: "default",
          displayName: "Auto",
          aliases: ["auto"],
        },
      ]);
    }),
  );

  it.effect(
    "retains last successful AvailableModels after HTTP 503 without caching the failure",
    () =>
      Effect.gen(function* () {
        const availableModelsCache = CursorSdkCatalog.makeAvailableModelsCache();
        let phase: "initial" | "outage" | "recovered" = "initial";
        let availableModelsRequests = 0;
        const earlyAccessModel = {
          name: "grok-5-beta",
          clientDisplayName: "Grok 5 Beta",
          parameterDefinitions: [
            {
              id: "effort",
              name: "Effort",
              parameterType: {
                enumParameter: { values: [{ value: "high", displayName: "High" }] },
              },
            },
          ],
          variants: [
            {
              parameterValues: [{ id: "effort", value: "high" }],
              displayName: "High",
              isDefaultNonMaxConfig: true,
            },
          ],
        };
        const client = HttpClient.make((request) => {
          if (request.url === "https://api.cursor.com/v1/me") {
            return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
          }
          if (request.url === "https://api.cursor.com/v1/models") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ items: [model] })),
            );
          }
          if (request.url === "https://api2.cursor.sh/auth/exchange_user_api_key") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ accessToken: "access-token" })),
            );
          }
          if (request.url === "https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels") {
            availableModelsRequests += 1;
            if (phase === "outage") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ error: { message: "unavailable" } }, { status: 503 }),
                ),
              );
            }
            const models =
              phase === "initial"
                ? [earlyAccessModel]
                : [
                    earlyAccessModel,
                    {
                      name: "grok-5-ultra",
                      clientDisplayName: "Grok 5 Ultra",
                      gatewayPublishedModelId: "grok-5-ultra",
                    },
                  ];
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ useModelParameters: true, models }),
              ),
            );
          }
          return Effect.die(`Unexpected request: ${request.url}`);
        });

        const readFresh = (apiKey: string) =>
          CursorSdkCatalog.CursorSdkCatalog.pipe(
            Effect.flatMap((catalog) => catalog.read(apiKey)),
            Effect.provide(
              CursorSdkCatalog.makeLayer({ availableModelsCache }).pipe(
                Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
              ),
            ),
          );

        const initial = yield* readFresh("key-a");
        expect(initial.models.map((entry) => entry.id)).toEqual(["claude-opus-4-8", "grok-5-beta"]);

        // Simulate a subsequent refresh in a fresh layer during an AvailableModels 503 outage.
        phase = "outage";
        const outageCatalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
          Effect.provide(
            CursorSdkCatalog.makeLayer({ availableModelsCache }).pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            ),
          ),
        );
        const duringOutage = yield* outageCatalog.read("key-a");
        expect(duringOutage.models).toEqual([
          model,
          {
            id: "grok-5-beta",
            displayName: "Grok 5 Beta",
            parameters: [
              {
                id: "effort",
                displayName: "Effort",
                values: [{ value: "high", displayName: "High" }],
              },
            ],
            variants: [
              {
                params: [{ id: "effort", value: "high" }],
                displayName: "High",
                isDefault: true,
              },
            ],
          },
        ]);

        // A different key must not inherit key-a's cached early-access models.
        const otherKey = yield* outageCatalog.read("key-b");
        expect(otherKey.models).toEqual([model]);

        // Outage result was not cached for the 30-minute success TTL, so recovery retries immediately.
        phase = "recovered";
        const recovered = yield* outageCatalog.read("key-a");
        expect(recovered.models.map((entry) => entry.id)).toEqual([
          "claude-opus-4-8",
          "grok-5-beta",
          "grok-5-ultra",
        ]);
        expect(availableModelsRequests).toBe(4);
      }),
  );

  it.effect("does not cache a first-read AvailableModels failure for the success TTL", () =>
    Effect.gen(function* () {
      let availableModelsRequests = 0;
      const client = HttpClient.make((request) => {
        if (request.url === "https://api.cursor.com/v1/me") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
        }
        if (request.url === "https://api.cursor.com/v1/models") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ items: [model] })),
          );
        }
        if (request.url === "https://api2.cursor.sh/auth/exchange_user_api_key") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ accessToken: "access-token" })),
          );
        }
        availableModelsRequests += 1;
        if (availableModelsRequests === 1) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ error: { message: "down" } }, { status: 503 }),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              useModelParameters: true,
              models: [
                {
                  name: "grok-5-beta",
                  clientDisplayName: "Grok 5 Beta",
                  gatewayPublishedModelId: "grok-5-beta",
                },
              ],
            }),
          ),
        );
      });
      const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
        ),
      );

      expect((yield* catalog.read("test-key")).models).toEqual([model]);
      expect((yield* catalog.read("test-key")).models.map((entry) => entry.id)).toEqual([
        "claude-opus-4-8",
        "grok-5-beta",
      ]);
      expect(availableModelsRequests).toBe(2);
    }),
  );

  it.effect(
    "keeps distinct models that share a generic alias separate with their own parameters",
    () =>
      Effect.gen(function* () {
        const publicModels: Array<SDKModel> = [
          {
            id: "claude-opus-5-5",
            displayName: "Opus 5.5",
            aliases: ["opus"],
            parameters: [{ id: "model_tag", values: [{ value: "claude-opus-5-5" }] }],
          },
          {
            id: "claude-opus-5",
            displayName: "Opus 5",
            aliases: ["opus"],
            parameters: [{ id: "model_tag", values: [{ value: "claude-opus-5" }] }],
          },
          {
            id: "claude-opus-4-8",
            displayName: "Opus 4.8",
            aliases: ["opus"],
            parameters: [{ id: "model_tag", values: [{ value: "claude-opus-4-8" }] }],
          },
        ];
        const availableEntry = (id: string, displayName: string) => ({
          name: id,
          clientDisplayName: displayName,
          idAliases: ["opus"],
          parameterDefinitions: [
            {
              id: "model_tag",
              parameterType: { enumParameter: { values: [{ value: id }] } },
            },
          ],
        });
        const client = HttpClient.make((request) => {
          if (request.url === "https://api.cursor.com/v1/me") {
            return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
          }
          if (request.url === "https://api.cursor.com/v1/models") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ items: publicModels })),
            );
          }
          if (request.url === "https://api2.cursor.sh/auth/exchange_user_api_key") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ accessToken: "access-token" })),
            );
          }
          if (request.url === "https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  useModelParameters: true,
                  models: [
                    availableEntry("claude-opus-4-8", "Opus 4.8"),
                    availableEntry("claude-opus-5-5", "Opus 5.5"),
                    availableEntry("claude-opus-5", "Opus 5"),
                    availableEntry("opus-early-access", "Opus Early Access"),
                  ],
                }),
              ),
            );
          }
          return Effect.die(`Unexpected request: ${request.url}`);
        });
        const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
          Effect.provide(
            CursorSdkCatalog.layer.pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            ),
          ),
        );

        const snapshot = yield* catalog.read("test-key");
        expect(snapshot.models).toEqual([
          {
            id: "claude-opus-5-5",
            displayName: "Opus 5.5",
            aliases: ["opus"],
            parameters: [{ id: "model_tag", values: [{ value: "claude-opus-5-5" }] }],
          },
          {
            id: "claude-opus-5",
            displayName: "Opus 5",
            aliases: ["opus"],
            parameters: [{ id: "model_tag", values: [{ value: "claude-opus-5" }] }],
          },
          {
            id: "claude-opus-4-8",
            displayName: "Opus 4.8",
            aliases: ["opus"],
            parameters: [{ id: "model_tag", values: [{ value: "claude-opus-4-8" }] }],
          },
          {
            id: "opus-early-access",
            displayName: "Opus Early Access",
            aliases: ["opus"],
            parameters: [{ id: "model_tag", values: [{ value: "opus-early-access" }] }],
          },
        ]);
      }),
  );

  it.effect("merges duplicate and alias-equivalent models without dropping metadata", () =>
    Effect.gen(function* () {
      const publicModels: Array<SDKModel> = [
        {
          id: "claude-opus-4-8",
          displayName: "Opus 4.8",
          description: "Public description",
          aliases: ["opus"],
          parameters: [{ id: "context", values: [{ value: "300k" }] }],
          variants: [{ displayName: "300K", params: [{ id: "context", value: "300k" }] }],
        },
        {
          id: "claude-4.5-sonnet",
          displayName: "Claude 4.5 Sonnet",
          aliases: ["claude-4-5-sonnet"],
        },
        {
          id: "grok-4.5",
          displayName: "Grok 4.5",
        },
        {
          id: "default",
          displayName: "Auto",
          aliases: [" auto "],
        },
      ];
      const client = HttpClient.make((request) => {
        if (request.url === "https://api.cursor.com/v1/me") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
        }
        if (request.url === "https://api.cursor.com/v1/models") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ items: publicModels })),
          );
        }
        if (request.url === "https://api2.cursor.sh/auth/exchange_user_api_key") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ accessToken: "access-token" })),
          );
        }
        if (request.url === "https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                useModelParameters: true,
                models: [
                  {
                    name: "claude-opus-4-8",
                    clientDisplayName: "Opus 4.8 Agent",
                    idAliases: ["opus", "opus-4-8"],
                    gatewayPublishedModelId: "claude-opus-4-8",
                  },
                  {
                    name: "claude-4-5-sonnet",
                    clientDisplayName: "Claude 4.5 Sonnet",
                    idAliases: ["claude-4.5-sonnet", "sonnet-4-5"],
                    parameterDefinitions: [
                      {
                        id: "effort",
                        parameterType: {
                          enumParameter: { values: [{ value: "medium", displayName: "Medium" }] },
                        },
                      },
                    ],
                    variants: [
                      {
                        parameterValues: [{ id: "effort", value: "medium" }],
                        displayName: "Medium",
                        isDefaultNonMaxConfig: true,
                      },
                    ],
                  },
                  {
                    name: "grok-4-5",
                    clientDisplayName: "Grok 4.5",
                    idAliases: [" grok-4.5 "],
                    parameterDefinitions: [
                      {
                        id: "effort",
                        parameterType: {
                          enumParameter: { values: [{ value: "high", displayName: "High" }] },
                        },
                      },
                    ],
                    variants: [
                      {
                        parameterValues: [{ id: "effort", value: "high" }],
                        displayName: "High",
                        isDefaultNonMaxConfig: true,
                      },
                    ],
                  },
                  {
                    name: "auto",
                    clientDisplayName: "Auto",
                  },
                  {
                    name: "auto-smart",
                    clientDisplayName: "Auto Smart",
                  },
                ],
              }),
            ),
          );
        }
        return Effect.die(`Unexpected request: ${request.url}`);
      });
      const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
        ),
      );

      const snapshot = yield* catalog.read("test-key");
      expect(snapshot.models).toEqual([
        {
          id: "claude-opus-4-8",
          displayName: "Opus 4.8",
          description: "Public description",
          aliases: ["opus", "opus-4-8"],
          parameters: [{ id: "context", values: [{ value: "300k" }] }],
          variants: [{ displayName: "300K", params: [{ id: "context", value: "300k" }] }],
        },
        {
          id: "claude-4.5-sonnet",
          displayName: "Claude 4.5 Sonnet",
          aliases: ["claude-4-5-sonnet", "sonnet-4-5"],
          parameters: [{ id: "effort", values: [{ value: "medium", displayName: "Medium" }] }],
          variants: [
            {
              params: [{ id: "effort", value: "medium" }],
              displayName: "Medium",
              isDefault: true,
            },
          ],
        },
        {
          id: "grok-4.5",
          displayName: "Grok 4.5",
          aliases: ["grok-4-5"],
          parameters: [{ id: "effort", values: [{ value: "high", displayName: "High" }] }],
          variants: [
            {
              params: [{ id: "effort", value: "high" }],
              displayName: "High",
              isDefault: true,
            },
          ],
        },
        {
          id: "default",
          displayName: "Auto",
          aliases: ["auto"],
        },
        {
          id: "auto-smart",
          displayName: "Auto Smart",
        },
      ]);
    }),
  );

  it.effect.each([
    {
      name: "AvailableModels returns HTTP 500",
      exchangeStatus: 200,
      availableStatus: 500,
      availableBody: { error: { message: "boom" } },
    },
    {
      name: "API key exchange fails",
      exchangeStatus: 503,
      availableStatus: 200,
      availableBody: { useModelParameters: true, models: [] },
    },
    {
      name: "AvailableModels reports useModelParameters false",
      exchangeStatus: 200,
      availableStatus: 200,
      availableBody: {
        useModelParameters: false,
        models: [
          {
            name: "legacy-model",
            parameterDefinitions: [
              { id: "effort", parameterType: { enumParameter: { values: [{ value: "high" }] } } },
            ],
          },
        ],
      },
    },
    {
      name: "AvailableModels omits useModelParameters",
      exchangeStatus: 200,
      availableStatus: 200,
      availableBody: {
        models: [
          {
            name: "legacy-model",
            gatewayPublishedModelId: "legacy-model",
            parameterDefinitions: [
              { id: "effort", parameterType: { enumParameter: { values: [{ value: "high" }] } } },
            ],
          },
        ],
      },
    },
    {
      name: "AvailableModels returns flat legacy models without parameter metadata",
      exchangeStatus: 200,
      availableStatus: 200,
      availableBody: {
        useModelParameters: true,
        models: [{ name: "flat-legacy-model", clientDisplayName: "Flat Legacy" }],
      },
    },
  ])("falls back to /v1/models when $name", ({ exchangeStatus, availableStatus, availableBody }) =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) => {
        if (request.url === "https://api.cursor.com/v1/me") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
        }
        if (request.url === "https://api.cursor.com/v1/models") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ items: [model] })),
          );
        }
        if (request.url === "https://api2.cursor.sh/auth/exchange_user_api_key") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                exchangeStatus === 200 ? { accessToken: "access-token" } : { error: "down" },
                { status: exchangeStatus },
              ),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(availableBody, { status: availableStatus }),
          ),
        );
      });
      const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
        ),
      );

      const snapshot = yield* catalog.read("test-key");
      expect(snapshot).toEqual({ user, models: [model] });
    }),
  );

  it.effect("does not query api2.cursor.sh when CURSOR_BACKEND_URL is customized", () =>
    Effect.gen(function* () {
      const requestedUrls: Array<string> = [];
      const client = HttpClient.make((request) => {
        requestedUrls.push(request.url);
        if (request.url === "https://cursor-proxy.example/v1/me") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
        }
        if (request.url === "https://cursor-proxy.example/v1/models") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ items: [model] })),
          );
        }
        return Effect.die(`Unexpected request: ${request.url}`);
      });
      const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { CURSOR_BACKEND_URL: "https://cursor-proxy.example" },
                }),
              ),
            ),
          ),
        ),
      );

      const snapshot = yield* catalog.read("test-key");
      expect(snapshot).toEqual({
        user,
        models: [model],
        endpoint: "https://cursor-proxy.example",
      });
      expect(requestedUrls.some((url) => url.includes("api2.cursor.sh"))).toBe(false);
    }),
  );

  it.effect("lets an explicit backendUrl override host CURSOR_BACKEND_URL", () =>
    Effect.gen(function* () {
      const requestedUrls: Array<string> = [];
      const client = HttpClient.make((request) => {
        requestedUrls.push(request.url);
        if (request.url === "https://api.cursor.com/v1/me") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
        }
        if (request.url === "https://api.cursor.com/v1/models") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ items: [model] })),
          );
        }
        if (request.url === "https://api2.cursor.sh/auth/exchange_user_api_key") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ accessToken: "access-token" })),
          );
        }
        if (request.url === "https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                useModelParameters: true,
                models: [
                  {
                    name: "grok-5-beta",
                    clientDisplayName: "Grok 5 Beta",
                    gatewayPublishedModelId: "grok-5-beta",
                  },
                ],
              }),
            ),
          );
        }
        return Effect.die(`Unexpected request: ${request.url}`);
      });
      const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.makeLayer({ backendUrl: "" }).pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { CURSOR_BACKEND_URL: "https://cursor-proxy.example" },
                }),
              ),
            ),
          ),
        ),
      );

      const snapshot = yield* catalog.read("test-key");
      expect(snapshot.endpoint).toBeUndefined();
      expect(snapshot.models.map((entry) => entry.id)).toEqual(["claude-opus-4-8", "grok-5-beta"]);
      expect(requestedUrls).toContain(
        "https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels",
      );
    }),
  );

  it.effect("does not query api2.cursor.sh when CURSOR_API_ENDPOINT is customized", () =>
    Effect.gen(function* () {
      const requestedUrls: Array<string> = [];
      const client = HttpClient.make((request) => {
        requestedUrls.push(request.url);
        if (request.url === "https://api.cursor.com/v1/me") {
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(user)));
        }
        if (request.url === "https://api.cursor.com/v1/models") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ items: [model] })),
          );
        }
        return Effect.die(`Unexpected request: ${request.url}`);
      });
      const catalog = yield* CursorSdkCatalog.CursorSdkCatalog.pipe(
        Effect.provide(
          CursorSdkCatalog.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: { CURSOR_API_ENDPOINT: "https://cursor-proxy.example" },
                }),
              ),
            ),
          ),
        ),
      );

      const snapshot = yield* catalog.read("test-key");
      expect(snapshot).toEqual({ user, models: [model] });
      expect(requestedUrls).toEqual([
        "https://api.cursor.com/v1/me",
        "https://api.cursor.com/v1/models",
      ]);
      expect(requestedUrls.some((url) => url.includes("api2.cursor.sh"))).toBe(false);
    }),
  );
});
