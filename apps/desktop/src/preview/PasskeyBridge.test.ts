import * as NodeVM from "node:vm";

import { assert, describe, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";

import { PASSKEY_CREATE_CHANNEL, PASSKEY_GET_CHANNEL } from "./GuestProtocol.ts";
import { installPasskeyBridge } from "./PasskeyBridge.ts";

const base64Url = (bytes: ReadonlyArray<number>) => Buffer.from(bytes).toString("base64url");
const bytesOf = (buffer: ArrayBuffer | null) => (buffer ? [...new Uint8Array(buffer)] : null);

const assertionData = {
  credentialId: base64Url([1, 2, 3]),
  clientDataJSON: base64Url([4]),
  authenticatorData: base64Url([5]),
  signature: base64Url([6, 7]),
  userHandle: base64Url([8]),
  extensions: { prf: { results: { first: base64Url([9]) } } },
};

const illegalInvocation = (): never => {
  throw new TypeError("Illegal invocation");
};

const install = (respond: (channel: string) => unknown) => {
  const nativeCreate = vi.fn(async (_options?: unknown) => "native-create");
  const nativeGet = vi.fn(async (_options?: unknown) => "native-get");
  class FakeCredentialsContainer {
    create(options?: unknown) {
      return nativeCreate(options);
    }
    get(options?: unknown) {
      return nativeGet(options);
    }
  }
  class FakePublicKeyCredential {
    get id() {
      return illegalInvocation();
    }
    get response() {
      return illegalInvocation();
    }
  }
  class FakeAttestationResponse {
    get clientDataJSON() {
      return illegalInvocation();
    }
  }
  class FakeAssertionResponse {
    get signature() {
      return illegalInvocation();
    }
  }
  vi.stubGlobal("CredentialsContainer", FakeCredentialsContainer);
  vi.stubGlobal("PublicKeyCredential", FakePublicKeyCredential);
  vi.stubGlobal("AuthenticatorAttestationResponse", FakeAttestationResponse);
  vi.stubGlobal("AuthenticatorAssertionResponse", FakeAssertionResponse);

  const invoke = vi.fn(async (channel: string, _publicKey: unknown) => respond(channel));
  installPasskeyBridge(invoke);
  return {
    invoke,
    nativeCreate,
    nativeGet,
    credentials: new FakeCredentialsContainer() as unknown as CredentialsContainer,
    FakePublicKeyCredential,
    FakeAttestationResponse,
    FakeAssertionResponse,
  };
};

describe("installPasskeyBridge", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves passkey sign-in through the main process with a credential pages can verify", async () => {
    const { invoke, credentials, FakePublicKeyCredential, FakeAssertionResponse } = install(() => ({
      success: true,
      data: assertionData,
    }));
    const challenge = new Uint8Array([0, 1, 2, 3]).subarray(1);

    const credential = (await credentials.get({
      publicKey: {
        challenge,
        rpId: "example.com",
        allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }],
        extensions: { onHint: () => {} } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential;

    assert.deepStrictEqual(invoke.mock.calls[0], [
      PASSKEY_GET_CHANNEL,
      {
        challenge: new Uint8Array([1, 2, 3]),
        rpId: "example.com",
        allowCredentials: [{ type: "public-key", id: new Uint8Array([1, 2, 3]) }],
        extensions: {},
      },
    ]);
    const response = credential.response as AuthenticatorAssertionResponse;
    assert.instanceOf(credential, FakePublicKeyCredential);
    assert.instanceOf(response, FakeAssertionResponse);
    assert.strictEqual(credential.id, assertionData.credentialId);
    assert.deepStrictEqual(bytesOf(credential.rawId), [1, 2, 3]);
    assert.deepStrictEqual(bytesOf(response.signature), [6, 7]);
    assert.deepStrictEqual(bytesOf(response.userHandle), [8]);
    assert.deepStrictEqual(
      bytesOf(credential.getClientExtensionResults().prf?.results?.first as ArrayBuffer),
      [9],
    );
    assert.deepStrictEqual(credential.toJSON(), {
      id: assertionData.credentialId,
      rawId: assertionData.credentialId,
      type: "public-key",
      response: {
        clientDataJSON: assertionData.clientDataJSON,
        authenticatorData: assertionData.authenticatorData,
        signature: assertionData.signature,
        userHandle: assertionData.userHandle,
      },
      clientExtensionResults: { prf: { results: { first: base64Url([9]) } } },
    });
  });

  it("rejects as soon as the page aborts, without waiting on the system sheet", async () => {
    const { credentials } = install(() => new Promise(() => {}));
    const controller = new AbortController();

    const pending = credentials
      .get({ publicKey: { challenge: new Uint8Array([1]) }, signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();

    const error = await pending;
    assert.instanceOf(error, DOMException);
    assert.strictEqual((error as DOMException).name, "AbortError");
  });

  it("handles large extension blobs, cross-realm buffers, and cyclic options", async () => {
    const largeBytes = Uint8Array.from({ length: 150_000 }, (_, index) => index & 0xff);
    const largeBlobBase64Url = Buffer.from(largeBytes).toString("base64url");
    const { invoke, credentials } = install(() => ({
      success: true,
      data: {
        ...assertionData,
        extensions: {
          largeBlob: { blob: largeBlobBase64Url },
        },
      },
    }));

    const crossRealmChallenge = NodeVM.runInNewContext(
      "new Uint8Array([10, 20, 30, 40]).buffer",
    ) as ArrayBuffer;
    const crossRealmView = NodeVM.runInNewContext(
      "new Uint8Array([1, 2, 3, 4]).subarray(1, 3)",
    ) as Uint8Array;
    const sharedDescriptor = { type: "public-key" as const, id: crossRealmView };
    const cyclicArray: Array<unknown> = ["ok"];
    cyclicArray.push(cyclicArray);
    const spoofedBuffer = { [Symbol.toStringTag]: "ArrayBuffer", label: "plain" };
    const publicKey: Record<string, unknown> = {
      challenge: crossRealmChallenge,
      allowCredentials: [sharedDescriptor, sharedDescriptor],
      extra: cyclicArray,
      spoofed: spoofedBuffer,
    };
    publicKey.self = publicKey;

    const credential = (await credentials.get({
      publicKey: publicKey as unknown as PublicKeyCredentialRequestOptions,
    })) as PublicKeyCredential;

    const sentPublicKey = invoke.mock.calls[0]?.[1] as Record<string, unknown>;
    assert.instanceOf(sentPublicKey.challenge, ArrayBuffer);
    assert.deepStrictEqual(bytesOf(sentPublicKey.challenge as ArrayBuffer), [10, 20, 30, 40]);
    assert.deepStrictEqual(sentPublicKey.allowCredentials, [
      { type: "public-key", id: new Uint8Array([2, 3]) },
      { type: "public-key", id: new Uint8Array([2, 3]) },
    ]);
    assert.deepStrictEqual(sentPublicKey.extra, ["ok"]);
    assert.deepStrictEqual(sentPublicKey.spoofed, { label: "plain" });
    assert.isFalse("self" in sentPublicKey);

    const largeJson = credential.toJSON() as {
      readonly clientExtensionResults: { readonly largeBlob: { readonly blob: string } };
    };
    assert.strictEqual(largeJson.clientExtensionResults.largeBlob.blob, largeBlobBase64Url);

    const extensionResults = credential.getClientExtensionResults() as Record<string, unknown>;
    extensionResults.largeBlob = {
      blob: NodeVM.runInNewContext("new Uint8Array([9, 8, 7]).buffer"),
    };
    extensionResults.prf = {
      results: {
        first: NodeVM.runInNewContext("new DataView(new Uint8Array([5, 6, 7, 8]).buffer, 1, 2)"),
      },
    };
    extensionResults.self = extensionResults;

    const crossRealmJson = credential.toJSON() as { readonly clientExtensionResults: unknown };
    assert.deepStrictEqual(crossRealmJson.clientExtensionResults, {
      largeBlob: { blob: base64Url([9, 8, 7]) },
      prf: { results: { first: base64Url([6, 7]) } },
    });
  });

  it("delegates conditional and silent mediation to native credentials without invoking the bridge", async () => {
    const { invoke, nativeCreate, nativeGet, credentials } = install(() => ({
      success: true,
      data: assertionData,
    }));
    const publicKey = { challenge: new Uint8Array([1]) };

    for (const mediation of ["conditional", "silent"] as const) {
      const getOptions = { publicKey, mediation };
      const createOptions = {
        publicKey: publicKey as unknown as PublicKeyCredentialCreationOptions,
        mediation,
      };
      assert.strictEqual<unknown>(await credentials.get(getOptions), "native-get");
      assert.strictEqual<unknown>(await credentials.create(createOptions), "native-create");
      assert.strictEqual(nativeGet.mock.calls.at(-1)?.[0], getOptions);
      assert.strictEqual(nativeCreate.mock.calls.at(-1)?.[0], createOptions);
    }
    assert.strictEqual(invoke.mock.calls.length, 0);

    await credentials.get({ publicKey, mediation: "optional" });
    await credentials.create({
      publicKey: publicKey as unknown as PublicKeyCredentialCreationOptions,
      mediation: "required",
    } as CredentialCreationOptions);
    assert.deepStrictEqual(
      invoke.mock.calls.map(([channel]) => channel),
      [PASSKEY_GET_CHANNEL, PASSKEY_CREATE_CHANNEL],
    );
  });
});
