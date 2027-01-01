import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  write: vi.fn(),
  remove: vi.fn(),
  checkAvailability: vi.fn<() => Promise<boolean>>(),
  prepare: vi.fn<(id: number) => Promise<{ locale: string; mode: number }>>(),
  startLive: vi.fn<() => Promise<string | null>>(),
  transcribe: vi.fn<(id: number, uri: string, locale: string, mode: number) => Promise<string>>(),
  cancel: vi.fn<(id: number) => Promise<void>>(),
  LiveVoiceRecorder: class {
    readonly uri = "file:///live.pcm";
  },
}));

vi.mock("expo-file-system", () => ({
  File: class {
    constructor(readonly uri: string) {}
    bytes = async () => new Uint8Array([1, 2, 3, 4]);
    write = mocks.write;
    delete = mocks.remove;
    exists = true;
  },
}));

vi.mock("react-native", () => ({
  Platform: {
    get Version() {
      return 31;
    },
  },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ isAvailable: () => true, ...mocks }),
}));

import {
  VoiceInputController,
  resetVoiceInputGlobalsForTests,
} from "../../../../packages/client-runtime/src/voice-input/controller";

import { getLocalVoiceTranscriber } from "./voiceTranscription.android";

it("wraps raw live samples for Android's file decoder and removes the temporary WAV on failure", async () => {
  vi.resetAllMocks();
  mocks.checkAvailability.mockResolvedValue(true);
  mocks.prepare.mockResolvedValue({ locale: "en-US", mode: 0 });
  mocks.transcribe.mockRejectedValue(new Error("busy"));
  const options = { signal: new AbortController().signal };
  const prepared = await (await getLocalVoiceTranscriber())!.prepare(options);
  await expect(prepared.transcribe("file:///live.pcm", options)).rejects.toThrow();
  expect(mocks.transcribe.mock.calls[0]?.[1]).toMatch(/\.wav$/);
  expect(mocks.write.mock.calls[0]?.[0].slice(44)).toEqual(new Uint8Array([1, 2, 3, 4]));
  expect(mocks.remove).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "waits for device support before offering a transcriber (%s)",
  async (supported) => {
    vi.resetAllMocks();
    const probe = Promise.withResolvers<boolean>();
    mocks.checkAvailability.mockReturnValue(probe.promise);
    let settled = false;
    const result = Promise.resolve(getLocalVoiceTranscriber()).then((transcriber) => {
      settled = true;
      return transcriber;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    probe.resolve(supported);
    expect((await result) !== null).toBe(supported);
  },
);

it.each([
  ["preparation", "storage", /disk|storage|space/i],
  ["transcription", "storage", /disk|storage|space/i],
  ["live", "no-speech", /no speech/i],
  ["live", "busy", /busy/i],
] as const)("preserves an actionable %s error: %s", async (phase, code, expected) => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  mocks.checkAvailability.mockResolvedValue(true);
  mocks.prepare.mockResolvedValue({ locale: "en-US", mode: 0 });
  mocks.transcribe.mockResolvedValue("Complete transcript.");
  mocks.cancel.mockResolvedValue(undefined);
  const rejection = Object.assign(new Error("Native SDK failure"), { code });
  mocks.startLive.mockResolvedValue(null);
  if (phase === "live") mocks.startLive.mockRejectedValueOnce(rejection);
  else (phase === "preparation" ? mocks.prepare : mocks.transcribe).mockRejectedValue(rejection);
  const transcriber = await getLocalVoiceTranscriber();
  const commit = vi.fn();
  const draft = {
    ownerKey: "acceptance:dictation",
    text: "Preserved draft.",
    selection: { start: 16, end: 16 },
    revision: 1,
  };
  const prepareToRecordAsync = vi.fn(async () => {});
  const controller = new VoiceInputController({
    retryFailedRecording: true,
    recordingDurationMillis: () => (code === "busy" ? 0 : 1000),
    recorder: {
      uri: "file:///acceptance.m4a",
      prepareToRecordAsync,
      record: () => {},
      stop: async () => {},
    },
    getTranscriber: () => transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    readDraft: () => draft,
    commitDraft: commit,
    onStateChange: () => {},
  });
  await controller.start();
  if (phase !== "preparation") await controller.stop();

  expect(controller.currentState).toMatchObject({ phase: "error", errorAction: "retry" });
  expect(commit).not.toHaveBeenCalled();
  expect(draft.text).toBe("Preserved draft.");
  expect(controller.currentState.error).toMatch(expected);
  expect(prepareToRecordAsync).toHaveBeenCalledTimes(phase === "preparation" ? 0 : 1);
  if (phase === "live") {
    expect(controller.currentState.hasRetainedRetry).toBeFalsy();
    await controller.start();
    expect(controller.currentState.phase).toBe("recording");
    await controller.stop();
  }
});
