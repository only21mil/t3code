import { SavedClientSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { fromLenientJson } from "./schemaJson.ts";

/** The desktop app keeps its client settings in this file in its state directory. */
export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(SavedClientSettings);

/** The settings object as saved, from the `{ settings: {...} }` document or its flat legacy shape. */
export const parseClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  // Select the shape before validation so invalid legacy settings cannot become defaults.
  return Object.hasOwn(document, "settings") ? document.settings : document;
});

export const decodeClientSettingsJson = (raw: string) =>
  parseClientSettingsJson(raw).pipe(Effect.flatMap(decodeClientSettingsValue));
