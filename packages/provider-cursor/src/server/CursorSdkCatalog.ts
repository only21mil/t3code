import type { SDKModel, SDKUser } from "@cursor/sdk";
import * as Cache from "effect/Cache";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DEFAULT_CURSOR_API_ENDPOINT, exchangeCursorApiKey } from "./apiKey.ts";

export interface CursorSdkCatalogSnapshot {
  readonly user: SDKUser | undefined;
  readonly models: ReadonlyArray<SDKModel>;
  /** Origin of a backend set with `CURSOR_BACKEND_URL`. Its models can have any name. */
  readonly endpoint?: string;
}

export class CursorSdkCatalogError extends Schema.TaggedError<CursorSdkCatalogError>()(
  "CursorSdkCatalogError",
  {
    authenticationFailure: Schema.Boolean,
    status: Schema.optionalKey(Schema.Number),
    code: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.authenticationFailure
      ? "Cursor SDK authentication failed."
      : "Cursor SDK catalog request failed.";
  }

  get planRequired(): boolean {
    return this.code === "plan_required";
  }

  get accountBlocked(): boolean {
    return this.status === 403 && !this.planRequired;
  }
}

export class CursorSdkCatalog extends Context.Service<
  CursorSdkCatalog,
  {
    readonly read: (
      apiKey: string,
    ) => Effect.Effect<CursorSdkCatalogSnapshot, CursorSdkCatalogError>;
  }
>()("@t3tools/provider-cursor/server/CursorSdkCatalog") {}

export interface CursorSdkCatalogProbes {
  /** See `CursorSdkCatalogSnapshot.endpoint`. */
  readonly endpoint?: string;
  readonly readUser: (apiKey: string) => Effect.Effect<SDKUser, CursorSdkCatalogError>;
  readonly readModels: (
    apiKey: string,
  ) => Effect.Effect<ReadonlyArray<SDKModel>, CursorSdkCatalogError>;
}

const CatalogUser = Schema.Struct({
  apiKeyName: Schema.String,
  createdAt: Schema.String,
  userId: Schema.optionalKey(Schema.Number),
  userEmail: Schema.optionalKey(Schema.String),
  userFirstName: Schema.optionalKey(Schema.String),
  userLastName: Schema.optionalKey(Schema.String),
});
const ModelParameterValue = Schema.Struct({ id: Schema.String, value: Schema.String });
const CatalogModel = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  description: Schema.optionalKey(Schema.String),
  aliases: Schema.optionalKey(Schema.Array(Schema.String).pipe(Schema.mutable)),
  parameters: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        displayName: Schema.optionalKey(Schema.String),
        values: Schema.Array(
          Schema.Struct({ value: Schema.String, displayName: Schema.optionalKey(Schema.String) }),
        ).pipe(Schema.mutable),
      }),
    ).pipe(Schema.mutable),
  ),
  variants: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        params: Schema.Array(ModelParameterValue).pipe(Schema.mutable),
        displayName: Schema.String,
        description: Schema.optionalKey(Schema.String),
        isDefault: Schema.optionalKey(Schema.Boolean),
        isMaxMode: Schema.optionalKey(Schema.Boolean),
      }),
    ).pipe(Schema.mutable),
  ),
});
const CatalogModels = Schema.Struct({ items: Schema.Array(CatalogModel).pipe(Schema.mutable) });
const AvailableModelParameterValue = Schema.Struct({
  value: Schema.String,
  displayName: Schema.optionalKey(Schema.String),
});
const AvailableModelParameterValues = Schema.Struct({
  values: Schema.optionalKey(Schema.Array(AvailableModelParameterValue).pipe(Schema.mutable)),
});
const AvailableModelParameterDefinition = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  parameterType: Schema.optionalKey(
    Schema.Struct({
      enumParameter: Schema.optionalKey(AvailableModelParameterValues),
      booleanParameter: Schema.optionalKey(AvailableModelParameterValues),
    }),
  ),
});
const AvailableModelVariant = Schema.Struct({
  parameterValues: Schema.optionalKey(Schema.Array(ModelParameterValue).pipe(Schema.mutable)),
  displayName: Schema.optionalKey(Schema.String),
  displayNameOutsidePicker: Schema.optionalKey(Schema.String),
  tagline: Schema.optionalKey(Schema.String),
  isDefaultMaxConfig: Schema.optionalKey(Schema.Boolean),
  isDefaultNonMaxConfig: Schema.optionalKey(Schema.Boolean),
  isMaxMode: Schema.optionalKey(Schema.Boolean),
});
const AvailableModel = Schema.Struct({
  name: Schema.String,
  clientDisplayName: Schema.optionalKey(Schema.String),
  inputboxShortModelName: Schema.optionalKey(Schema.String),
  idAliases: Schema.optionalKey(Schema.Array(Schema.String).pipe(Schema.mutable)),
  parameterDefinitions: Schema.optionalKey(
    Schema.Array(AvailableModelParameterDefinition).pipe(Schema.mutable),
  ),
  variants: Schema.optionalKey(Schema.Array(AvailableModelVariant).pipe(Schema.mutable)),
  gatewayPublishedModelId: Schema.optionalKey(Schema.String),
});
const AvailableModelsResponse = Schema.Struct({
  models: Schema.optionalKey(Schema.Array(AvailableModel).pipe(Schema.mutable)),
  useModelParameters: Schema.optionalKey(Schema.Boolean),
});
const ApiError = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
const ApiErrorEnvelope = Schema.Struct({ error: ApiError });
const decodeApiError = Schema.decodeUnknownOption(ApiError);
const decodeApiErrorEnvelope = Schema.decodeUnknownOption(ApiErrorEnvelope);
const isCatalogError = Schema.is(CursorSdkCatalogError);

const CURSOR_BACKEND_URL = "https://api.cursor.com";
const AVAILABLE_MODELS_PATH = "/aiserver.v1.AiService/AvailableModels";
const NO_REDIRECT: RequestInit = { redirect: "error" };

interface ParsedAvailableModels {
  readonly models: ReadonlyArray<SDKModel>;
  readonly hasAutoSmart: boolean;
}

const EMPTY_AVAILABLE_MODELS: ParsedAvailableModels = { models: [], hasAutoSmart: false };

function trimNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function hasModelIdOrAlias(models: ReadonlyArray<SDKModel>, id: string): boolean {
  return models.some((model) => model.id === id || model.aliases?.includes(id) === true);
}

function uniqueAliases(...groups: ReadonlyArray<ReadonlyArray<string> | undefined>): Array<string> {
  const seen = new Set<string>();
  const aliases: Array<string> = [];
  for (const group of groups) {
    for (const raw of group ?? []) {
      const alias = trimNonEmpty(raw);
      if (alias === undefined || seen.has(alias)) continue;
      seen.add(alias);
      aliases.push(alias);
    }
  }
  return aliases;
}

function mergeCatalogModel(existing: SDKModel, incoming: SDKModel): SDKModel {
  const displayName = trimNonEmpty(existing.displayName) ?? incoming.displayName;
  const description = existing.description ?? incoming.description;
  const aliases = uniqueAliases(existing.aliases, incoming.aliases);
  const parameters =
    incoming.parameters !== undefined && incoming.parameters.length > 0
      ? incoming.parameters
      : existing.parameters;
  const variants =
    incoming.variants !== undefined && incoming.variants.length > 0
      ? incoming.variants
      : existing.variants;
  return {
    id: existing.id,
    displayName,
    ...(description === undefined ? {} : { description }),
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(parameters === undefined ? {} : { parameters }),
    ...(variants === undefined ? {} : { variants }),
  };
}

function mergeCatalogModels(
  publicModels: ReadonlyArray<SDKModel>,
  available: ParsedAvailableModels,
): ReadonlyArray<SDKModel> {
  if (available.models.length === 0 && !available.hasAutoSmart) return publicModels;
  const merged: Array<SDKModel> = [];
  const indexById = new Map<string, number>();
  const add = (model: SDKModel) => {
    const id = model.id.trim();
    if (!id) return;
    const existingIndex = indexById.get(id);
    if (existingIndex === undefined) {
      indexById.set(id, merged.length);
      merged.push(model);
      return;
    }
    merged[existingIndex] = mergeCatalogModel(merged[existingIndex]!, model);
  };
  for (const model of publicModels) add(model);
  for (const model of available.models) add(model);
  if (
    available.hasAutoSmart &&
    !hasModelIdOrAlias(merged, "default") &&
    !hasModelIdOrAlias(merged, "auto")
  ) {
    merged.push({ id: "default", displayName: "Auto", aliases: ["auto"] });
  }
  return merged;
}

function parseAvailableModels(
  response: typeof AvailableModelsResponse.Type,
): ParsedAvailableModels {
  if (response.useModelParameters === false) return EMPTY_AVAILABLE_MODELS;
  const entries = response.models ?? [];
  if (
    entries.length > 0 &&
    !entries.some(
      (entry) =>
        (entry.parameterDefinitions?.length ?? 0) > 0 ||
        (entry.variants?.length ?? 0) > 0 ||
        trimNonEmpty(entry.gatewayPublishedModelId) !== undefined,
    )
  ) {
    return EMPTY_AVAILABLE_MODELS;
  }
  const models: Array<SDKModel> = [];
  let hasAutoSmart = false;
  for (const entry of entries) {
    const id = trimNonEmpty(entry.name);
    if (id === undefined) continue;
    if (id === "auto-smart") hasAutoSmart = true;
    const displayName =
      trimNonEmpty(entry.inputboxShortModelName) ?? trimNonEmpty(entry.clientDisplayName) ?? id;
    const parameters = (entry.parameterDefinitions ?? []).flatMap((definition) => {
      const rawValues =
        definition.parameterType?.booleanParameter?.values ??
        definition.parameterType?.enumParameter?.values ??
        [];
      if (rawValues.length === 0) return [];
      const paramName = trimNonEmpty(definition.name);
      return [
        {
          id: definition.id,
          ...(paramName === undefined ? {} : { displayName: paramName }),
          values: rawValues.map((value) => {
            const label = trimNonEmpty(value.displayName);
            return { value: value.value, ...(label === undefined ? {} : { displayName: label }) };
          }),
        },
      ];
    });
    const rawVariants = entry.variants ?? [];
    const defaultVariant =
      rawVariants.find((variant) => variant.isDefaultMaxConfig === true) ??
      rawVariants.find((variant) => variant.isDefaultNonMaxConfig === true);
    const variants = rawVariants.map((variant) => {
      const variantLabel =
        trimNonEmpty(variant.displayNameOutsidePicker) ??
        trimNonEmpty(variant.displayName) ??
        displayName;
      const description = trimNonEmpty(variant.tagline);
      return {
        params: (variant.parameterValues ?? []).map(({ id: paramId, value }) => ({
          id: paramId,
          value,
        })),
        displayName: variantLabel,
        ...(description === undefined ? {} : { description }),
        ...(variant === defaultVariant ? { isDefault: true } : {}),
        ...(variant.isMaxMode === true ? { isMaxMode: true } : {}),
      };
    });
    const aliases = uniqueAliases(entry.idAliases);
    models.push({
      id,
      displayName,
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(variants.length > 0 ? { variants } : {}),
    });
  }
  return { models, hasAutoSmart };
}

// Catalog discovery uses public HTTP routes so signed-in startup does not initialize the agent runtime.
const makeLiveProbes = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const baseUrl = (yield* Config.String("CURSOR_BACKEND_URL").pipe(
    Config.withDefault(CURSOR_BACKEND_URL),
    Effect.orDie,
  )).replace(/\/$/, "");
  const endpoint =
    baseUrl === CURSOR_BACKEND_URL ? undefined : (URL.parse(baseUrl)?.origin ?? baseUrl);
  const request = Effect.fn("CursorSdkCatalog.request")(function* (apiKey: string, path: string) {
    const response = yield* client
      .execute(
        HttpClientRequest.get(`${baseUrl}${path}`).pipe(HttpClientRequest.bearerToken(apiKey)),
      )
      .pipe(
        Effect.mapError(
          (cause) => new CursorSdkCatalogError({ authenticationFailure: false, cause }),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      const body = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
      const nested = decodeApiErrorEnvelope(body);
      const parsed = Option.isSome(nested) ? Option.some(nested.value.error) : decodeApiError(body);
      const error = Option.getOrUndefined(parsed);
      return yield* new CursorSdkCatalogError({
        authenticationFailure: response.status === 401,
        status: response.status,
        ...(error?.code === undefined ? {} : { code: error.code }),
        cause: new Error(error?.message ?? `Cursor ${path} returned HTTP ${response.status}.`),
      });
    }
    return response;
  });
  const readAvailableModels = Effect.fn("CursorSdkCatalog.readAvailableModels")(
    function* (apiKey: string) {
      const accessToken = yield* exchangeCursorApiKey(apiKey).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const response = yield* client
        .execute(
          HttpClientRequest.post(`${DEFAULT_CURSOR_API_ENDPOINT}${AVAILABLE_MODELS_PATH}`).pipe(
            HttpClientRequest.bearerToken(accessToken),
            HttpClientRequest.setHeaders({
              "connect-protocol-version": "1",
              "x-cursor-client-type": "sdk",
            }),
            HttpClientRequest.bodyJsonUnsafe({
              useModelParameters: true,
              doNotUseMarkdown: true,
            }),
          ),
        )
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT));
      const body = yield* HttpClientResponse.schemaBodyJson(AvailableModelsResponse)(
        yield* HttpClientResponse.filterStatusOk(response),
      );
      return parseAvailableModels(body);
    },
    Effect.timeout("10 seconds"),
    (effect) =>
      effect.pipe(
        Effect.tapError(() => Effect.logDebug("Cursor AvailableModels catalog lookup unavailable")),
        Effect.orElseSucceed(() => EMPTY_AVAILABLE_MODELS),
      ),
  );
  return {
    ...(endpoint === undefined ? {} : { endpoint }),
    readUser: (apiKey) =>
      request(apiKey, "/v1/me").pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(CatalogUser)),
        Effect.mapError((cause) =>
          isCatalogError(cause)
            ? cause
            : new CursorSdkCatalogError({ authenticationFailure: false, cause }),
        ),
      ),
    readModels: (apiKey) => {
      const readPublicModels = request(apiKey, "/v1/models").pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(CatalogModels)),
        Effect.map((body) => body.items),
        Effect.mapError((cause) =>
          isCatalogError(cause)
            ? cause
            : new CursorSdkCatalogError({ authenticationFailure: false, cause }),
        ),
      );
      if (endpoint !== undefined) return readPublicModels;
      // Early-access models can appear in AvailableModels before /v1/models lists them.
      return Effect.all(
        {
          publicModels: readPublicModels,
          available: readAvailableModels(apiKey),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map(({ publicModels, available }) => mergeCatalogModels(publicModels, available)),
      );
    },
  } satisfies CursorSdkCatalogProbes;
});

export const makeCursorSdkCatalog = Effect.fn("CursorSdkCatalog.make")(function* (
  probes: CursorSdkCatalogProbes,
) {
  const modelCache = yield* Cache.makeWith(probes.readModels, {
    capacity: 32,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value.length > 0 ? Duration.minutes(30) : Duration.zero,
  });
  return CursorSdkCatalog.of({
    read: Effect.fn("CursorSdkCatalog.read")(function (apiKey) {
      return Effect.all(
        {
          // Enterprise teams can block account labels while model discovery still works.
          user: Effect.catchIf(
            probes.readUser(apiKey),
            (error: CursorSdkCatalogError): boolean => error.accountBlocked,
            () => Effect.undefined,
            (error: CursorSdkCatalogError) => Effect.fail(error),
          ),
          models: Cache.get(modelCache, apiKey),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map((snapshot) =>
          probes.endpoint === undefined ? snapshot : { ...snapshot, endpoint: probes.endpoint },
        ),
      );
    }),
  });
});

export const layer = Layer.effect(
  CursorSdkCatalog,
  Effect.flatMap(makeLiveProbes, makeCursorSdkCatalog),
);

export function layerTest(
  read: CursorSdkCatalog["Service"]["read"],
): Layer.Layer<CursorSdkCatalog> {
  return Layer.succeed(CursorSdkCatalog, CursorSdkCatalog.of({ read }));
}
