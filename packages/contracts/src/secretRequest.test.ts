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

  it("strips CR/LF while preserving spaces and tabs on decode and encode", () => {
    for (const [raw, expected] of [
      [" pass ", " pass "],
      ["   ", "   "],
      ["\tkey\t", "\tkey\t"],
      ["whsec_abc\n", "whsec_abc"],
      ["\r\n pass \r\n", " pass "],
    ] as const) {
      const single = { ...base, answer: { type: "save" as const, secret: raw } };
      const singleExpected = { ...base, answer: { type: "save" as const, secret: expected } };
      expect(decode(single)).toEqual(singleExpected);
      expect(encode(single)).toEqual(singleExpected);

      const fields = { ...base, answer: { type: "save" as const, values: { password: raw } } };
      const fieldsExpected = {
        ...base,
        answer: { type: "save" as const, values: { password: expected } },
      };
      expect(decode(fields)).toEqual(fieldsExpected);
      expect(encode(fields)).toEqual(fieldsExpected);
    }
  });

  it("rejects empty and line-break-only values", () => {
    for (const empty of ["", "\n", "\r\n"]) {
      const single = { ...base, answer: { type: "save" as const, secret: empty } };
      const fields = { ...base, answer: { type: "save" as const, values: { password: empty } } };
      expect(() => decode(single)).toThrow();
      expect(() => encode(single)).toThrow();
      expect(() => decode(fields)).toThrow();
      expect(() => encode(fields)).toThrow();
    }
  });
});
