/**
 * Voice-session core: every voice-mode decision, as a pure step function.
 * Events in, commands out. No I/O, no timers, no clock: the browser wiring
 * (useVoiceMode) turns microphone, Deepgram and chat-stream activity into
 * events and carries out the commands. Spec #104, test seam 1;
 * tests in scripts/voice-session.test.ts.
 *
 * Turn cycle: idle -> listening -> thinking -> speaking -> listening.
 *  - listening: final transcript pieces build up; when the utterance ends the
 *    combined text is sent as one voice message (empty utterances send nothing).
 *  - thinking: waiting for the reply. Speech heard now is dropped, so the bot
 *    never answers its own voice or a half-heard aside.
 *  - speaking: the whole reply is being played; when it ends we listen again.
 *
 * Later tickets add events here (interim captions and barge-in #109, sentence
 * streaming #111, fillers #113, auto-off and failures #114, latency #116).
 */

export type VoiceStatus = "idle" | "listening" | "thinking" | "speaking";

export type VoiceEvent =
  | { type: "start" }
  | { type: "stop" }
  | { type: "transcriptFinal"; text: string }
  | { type: "utteranceEnd" }
  | { type: "replyStarted" }
  | { type: "replyDone"; text: string }
  | { type: "audioStarted" }
  | { type: "audioEnded" };

export type VoiceCommand =
  | { type: "sendMessage"; text: string; inputMode: "voice" }
  | { type: "speak"; text: string }
  | { type: "stopAudio" }
  | { type: "setStatus"; status: VoiceStatus }
  | { type: "turnOff"; notice?: string };

export type VoiceState = {
  readonly status: VoiceStatus;
  /** Final transcript pieces of the utterance in progress. */
  readonly heard: readonly string[];
  /** While thinking: the reply has been handed to speech and audio is due. */
  readonly speechQueued: boolean;
};

export const idleVoiceState: VoiceState = { status: "idle", heard: [], speechQueued: false };

type Step = { state: VoiceState; commands: VoiceCommand[] };

const listening: VoiceState = { status: "listening", heard: [], speechQueued: false };
const unchanged = (state: VoiceState): Step => ({ state, commands: [] });
const to = (state: VoiceState, ...commands: VoiceCommand[]): Step => ({ state, commands });
const setStatus = (status: VoiceStatus): VoiceCommand => ({ type: "setStatus", status });

export function voiceStep(state: VoiceState, event: VoiceEvent): Step {
  if (state.status === "idle") {
    return event.type === "start" ? to(listening, setStatus("listening")) : unchanged(state);
  }

  switch (event.type) {
    case "start":
      return unchanged(state);

    case "stop":
      return to(idleVoiceState, { type: "stopAudio" }, setStatus("idle"), { type: "turnOff" });

    case "transcriptFinal": {
      const piece = event.text.trim();
      if (state.status !== "listening" || !piece) return unchanged(state);
      return to({ ...state, heard: [...state.heard, piece] });
    }

    case "utteranceEnd": {
      if (state.status !== "listening" || state.heard.length === 0) return unchanged(state);
      return to(
        { status: "thinking", heard: [], speechQueued: false },
        { type: "sendMessage", text: state.heard.join(" "), inputMode: "voice" },
        setStatus("thinking")
      );
    }

    case "replyStarted":
      return unchanged(state);

    case "replyDone": {
      if (state.status !== "thinking" || state.speechQueued) return unchanged(state);
      const text = event.text.trim();
      if (!text) return to(listening, setStatus("listening"));
      return to({ ...state, speechQueued: true }, { type: "speak", text });
    }

    case "audioStarted":
      if (state.status !== "thinking" || !state.speechQueued) return unchanged(state);
      return to({ status: "speaking", heard: [], speechQueued: false }, setStatus("speaking"));

    case "audioEnded":
      // Also covers a queued reply whose audio never started (nothing playable).
      if (state.status === "speaking" || (state.status === "thinking" && state.speechQueued)) {
        return to(listening, setStatus("listening"));
      }
      return unchanged(state);
  }
}
