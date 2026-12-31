import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ThreadId, TurnItemId } from "./baseSchemas.ts";
import { SecretRequestAnswerInput, secretRequestPageUrl } from "./secretRequest.ts";

describe("secretRequestPageUrl", () => {
  it("opens only http and https pages", () => {
    expect(secretRequestPageUrl("https://accounts.google.com/o/oauth2/auth?x=1")?.host).toBe(
      "accounts.google.com",
    );
    expect(secretRequestPageUrl("javascript:alert(1)")).toBeNull();
    expect(secretRequestPageUrl("https://?state=x")).toBeNull();
    expect(secretRequestPageUrl("not a url")).toBeNull();
  });
});

describe("SecretRequestAnswerInput", () => {
  const decode = Schema.decodeUnknownSync(SecretRequestAnswerInput);
  const encode = Schema.encodeUnknownSync(SecretRequestAnswerInput);
  const base = {
    threadId: ThreadId.make("thread-1"),
    turnItemId: TurnItemId.make("item-1"),
  };

  it("preserves leading, trailing, and space-only values on decode and encode", () => {
    for (const secret of [" pass ", "   ", "\tkey\t"]) {
      const single = { ...base, answer: { type: "save" as const, secret } };
      expect(decode(single)).toEqual(single);
      expect(encode(single)).toEqual(single);

      const fields = { ...base, answer: { type: "save" as const, values: { password: secret } } };
      expect(decode(fields)).toEqual(fields);
      expect(encode(fields)).toEqual(fields);
    }
  });

  it("rejects empty values", () => {
    expect(() => decode({ ...base, answer: { type: "save", secret: "" } })).toThrow();
    expect(() => decode({ ...base, answer: { type: "save", values: { password: "" } } })).toThrow();
  });
});
