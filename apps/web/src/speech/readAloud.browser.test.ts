import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { expect, it, vi } from "vite-plus/test";
import { stubGlobal } from "../../test/render";
import { readAloudController } from "./readAloud";

class FakeSpeechSynthesis extends EventTarget {
  voices: SpeechSynthesisVoice[] = [];
  spoken: SpeechSynthesisUtterance[] = [];
  getVoices() {
    return this.voices;
  }
  speak(utterance: SpeechSynthesisUtterance) {
    this.spoken.push(utterance);
  }
  pause() {}
  resume() {}
  cancel() {}
}

class FakeSpeechSynthesisUtterance {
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

const voice = {
  voiceURI: "Fred",
  name: "Fred",
  lang: "en-US",
  localService: true,
} as SpeechSynthesisVoice;

it("waits for a chosen voice while honoring pause and stop", async () => {
  const synthesis = new FakeSpeechSynthesis();
  using _synthesis = stubGlobal("speechSynthesis", synthesis);
  using _utterance = stubGlobal("SpeechSynthesisUtterance", FakeSpeechSynthesisUtterance);
  const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" as const, voice: "Fred" };

  const run = readAloudController.start("voice-wait", "A reply.", settings);
  await Promise.resolve();
  readAloudController.pause();
  expect(synthesis.spoken).toHaveLength(0);
  synthesis.voices = [voice];
  synthesis.dispatchEvent(new Event("voiceschanged"));
  await Promise.resolve();
  expect(synthesis.spoken).toHaveLength(0);
  await readAloudController.resume();
  await vi.waitFor(() => expect(synthesis.spoken).toHaveLength(1));
  expect(synthesis.spoken[0]?.voice).toBe(voice);
  readAloudController.stop();
  await run;

  synthesis.voices = [];
  const stopped = readAloudController.start("voice-stop", "Another reply.", settings);
  await Promise.resolve();
  readAloudController.stop();
  synthesis.voices = [voice];
  synthesis.dispatchEvent(new Event("voiceschanged"));
  await stopped;
  expect(synthesis.spoken).toHaveLength(1);
});
