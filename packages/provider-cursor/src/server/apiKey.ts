import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export const DEFAULT_CURSOR_API_ENDPOINT = "https://api2.cursor.sh";
export const DEFAULT_CURSOR_CATALOG_URL = "https://api.cursor.com";

export type ParsedCursorBackendUrl =
  | { readonly ok: true; readonly url: string; readonly isDefault: boolean }
  | { readonly ok: false; readonly cause: Error };

/**
 * Validates and normalizes `CURSOR_BACKEND_URL` or `CURSOR_API_ENDPOINT`.
 * Empty or blank values resolve to the default Cursor backend; malformed
 * nonblank values (such as `"/"` or `"///"`) fail instead of falling back.
 */
export function parseCursorBackendUrl(rawUrl: string | undefined): ParsedCursorBackendUrl {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return { ok: true, url: DEFAULT_CURSOR_API_ENDPOINT, isDefault: true };
  }
  const stripped = trimmed.replace(/\/+$/, "");
  if (!stripped) {
    return {
      ok: false,
      cause: new Error("CURSOR_BACKEND_URL must be an absolute HTTP(S) URL."),
    };
  }
  const parsed = URL.parse(stripped);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return {
      ok: false,
      cause: new Error("CURSOR_BACKEND_URL must be an absolute HTTP(S) URL."),
    };
  }
  const isDefault =
    !parsed.username &&
    !parsed.password &&
    (parsed.origin === DEFAULT_CURSOR_CATALOG_URL ||
      parsed.origin === DEFAULT_CURSOR_API_ENDPOINT) &&
    parsed.pathname === "/" &&
    parsed.search === "" &&
    parsed.hash === "";
  if (isDefault) {
    return { ok: true, url: DEFAULT_CURSOR_API_ENDPOINT, isDefault: true };
  }
  if (parsed.username || parsed.password) {
    return { ok: true, url: stripped, isDefault: false };
  }
  const pathname =
    parsed.search || parsed.hash ? parsed.pathname : parsed.pathname.replace(/\/+$/, "");
  return {
    ok: true,
    url: `${parsed.origin}${pathname}${parsed.search}${parsed.hash}`,
    isDefault: false,
  };
}

export function isDefaultCursorBackendUrl(rawUrl: string | undefined): boolean {
  const parsed = parseCursorBackendUrl(rawUrl);
  return parsed.ok && parsed.isDefault;
}

export function isSameCursorBackendUrl(
  left: string | undefined,
  right: string | undefined,
): boolean {
  const parsedLeft = parseCursorBackendUrl(left);
  const parsedRight = parseCursorBackendUrl(right);
  return parsedLeft.ok && parsedRight.ok && parsedLeft.url === parsedRight.url;
}

const ApiKeyExchange = Schema.Struct({ accessToken: Schema.NonEmptyString });

/** Trades a user API key for the access token Cursor's RPCs accept, as `@cursor/sdk` does. */
export const exchangeCursorApiKey = Effect.fn("exchangeCursorApiKey")(function* (apiKey: string) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.post(`${DEFAULT_CURSOR_API_ENDPOINT}/auth/exchange_user_api_key`).pipe(
      HttpClientRequest.bearerToken(apiKey),
      HttpClientRequest.bodyJsonUnsafe({}),
    ),
  );
  const { accessToken } = yield* HttpClientResponse.schemaBodyJson(ApiKeyExchange)(
    yield* HttpClientResponse.filterStatusOk(response),
  );
  return accessToken;
}, Effect.timeout("10 seconds"));
