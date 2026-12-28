import {
  appleSystemSpeechRate,
  createSystemSpeech,
  isAppleWebKit,
  type SpeechPlayback,
} from "@t3tools/client-runtime/read-aloud";

// Chromium starts loading the voices when they are first asked for, and returns none until then.
// A computer without voices never reports any, so the wait is bounded.
async function loadSystemVoices(speechSynthesis: SpeechSynthesis) {
  if (speechSynthesis.getVoices().length > 0) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      speechSynthesis.removeEventListener("voiceschanged", check);
      resolve();
    };
    const check = () => {
      if (speechSynthesis.getVoices().length > 0) finish();
    };
    const timer = setTimeout(finish, 2_000);
    speechSynthesis.addEventListener("voiceschanged", check);
  });
}

function shouldReplayAfterPause() {
  const userAgent = navigator.userAgent;
  return /\bLinux\b/i.test(userAgent) && !/Android|Mobile/i.test(userAgent);
}

export async function systemPlayback(
  text: string,
  voice: string,
  speed: number,
  language: string,
  signal: AbortSignal,
): Promise<SpeechPlayback> {
  if (!("speechSynthesis" in window))
    throw new Error("System voices are not available in this browser.");
  if (voice) await loadSystemVoices(speechSynthesis);
  signal.throwIfAborted();
  const systemVoice = speechSynthesis.getVoices().find((entry) => entry.voiceURI === voice) ?? null;
  // Chrome drops the events of an utterance nothing refers to.
  const utterances: SpeechSynthesisUtterance[] = [];
  const speech = createSystemSpeech({
    text,
    voice: JSON.stringify([voice, language]),
    speakPiece: (piece, { onWord, onDone, onError }) => {
      const utterance = new SpeechSynthesisUtterance(piece);
      utterance.rate = isAppleWebKit(navigator.userAgent) ? appleSystemSpeechRate(speed) : speed;
      if (language !== "auto") utterance.lang = language;
      utterance.voice = systemVoice;
      utterance.onend = onDone;
      utterance.onerror = () =>
        onError(new Error("The system voice could not read this response."));
      // Some voices, such as Chrome's network voices, send no boundaries; those read unhighlighted.
      utterance.onboundary = (event) => {
        if (event.name === "word") onWord(event.charIndex);
      };
      utterances.push(utterance);
      speechSynthesis.speak(utterance);
    },
  });
  let started = false;
  let replayAfterPause = false;
  return {
    play: async () => {
      speechSynthesis.resume();
      if (started && !replayAfterPause) return;
      replayAfterPause = false;
      started = true;
      speech.speak();
    },
    pause: () => {
      if (!shouldReplayAfterPause()) {
        speechSynthesis.pause();
        return;
      }
      // Chromium's Linux speech-dispatcher backend can report a paused utterance as ended and
      // leave the synthesizer paused after cancel. Restart from the last highlighted word instead
      // of relying on native pause/resume state, which keeps later pieces playable.
      speech.interrupt();
      speechSynthesis.cancel();
      replayAfterPause = true;
    },
    stop: () => {
      speech.interrupt();
      speechSynthesis.cancel();
      utterances.length = 0;
      speech.finish();
    },
    finished: speech.finished,
    position: speech.position,
    words: speech.words,
  };
}
