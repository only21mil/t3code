import { expect, it, vi } from "vite-plus/test";

import { systemPlayback } from "./systemSpeech";

class FakeUtterance {
  readonly text: string;
  rate = 1;
  lang = "";
  voice: SpeechSynthesisVoice | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onboundary: ((event: SpeechSynthesisEvent) => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

function setup(userAgent: string) {
  const speak = vi.fn<(utterance: SpeechSynthesisUtterance) => void>();
  const pause = vi.fn();
  const resume = vi.fn();
  const cancel = vi.fn();
  const synthesis = {
    getVoices: vi.fn(() => [{ voiceURI: "test-voice" } as SpeechSynthesisVoice]),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    speak,
    pause,
    resume,
    cancel,
  } as unknown as SpeechSynthesis;
  vi.stubGlobal("window", { speechSynthesis: synthesis });
  vi.stubGlobal("speechSynthesis", synthesis);
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
  vi.stubGlobal("navigator", { userAgent });
  return { synthesis, speak, pause, cancel };
}

it("replays the current system voice piece after pausing on Linux", async () => {
  const { speak, pause, cancel } = setup(
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/152",
  );
  try {
    const playback = await systemPlayback(
      "The first sentence. The second sentence.",
      "test-voice",
      1,
      "auto",
      new AbortController().signal,
    );

    await playback.play();
    playback.pause();
    await playback.play();

    expect(pause).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(speak).toHaveBeenCalledTimes(2);
    expect(speak.mock.calls.map(([utterance]) => (utterance as FakeUtterance).text)).toEqual([
      "The first sentence. ",
      "The first sentence. ",
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
