/**
 * Voice-session core: every voice-mode decision, as a pure step function.
 * Events in, commands out. No I/O, no timers, no clock: the browser wiring
 * (useVoiceMode) turns microphone, Deepgram and chat-stream activity into
 * events and carries out the commands. Spec #104, test seam 1;
 * tests in scripts/voice-session.test.ts.
 *
 * Turn cycle: idle -> listening -> thinking -> speaking -> listening.
 *  - listening: interim transcripts show as a live caption; final pieces build
 *    up, and when the utterance ends the caption clears and the combined text
 *    is sent as one voice message (empty utterances send nothing).
 *  - thinking: waiting for the reply. Speech heard now is dropped, so the bot
 *    never answers a half-heard aside.
 *  - speaking: the whole reply is being played; when it ends we listen again.
 *    Barge-in: any transcript with words stops the audio at once, marks the
 *    reply cut off and goes straight to listening, where that speech becomes
 *    the next utterance. Raw sound never does; the mic's echo cancellation
 *    keeps the bot's own voice from producing words.
 *  - typedSend: a typed message sent in voice mode. It stops any speech in
 *    progress (cutting off a reply that was audibly playing), drops
 *    half-heard speech, and its reply is spoken. A reply still arriving when
 *    it is sent is left unspoken.
 *
 * Later tickets add events here (sentence streaming #111, fillers #113,
 * auto-off and failures #114, latency #116).
 */

import type { InputMode } from "./input-mode";

export type VoiceStatus = "idle" | "listening" | "thinking" | "speaking";

export type VoiceEvent =
  | { type: "start" }
  | { type: "stop" }
  | { type: "transcriptInterim"; text: string }
  | { type: "transcriptFinal"; text: string }
  | { type: "utteranceEnd" }
  | { type: "typedSend"; text: string }
  | { type: "replyStarted" }
  | { type: "replyDone"; text: string }
  | { type: "audioStarted" }
  | { type: "audioEnded" };

export type VoiceCommand =
  | { type: "sendMessage"; text: string; inputMode: InputMode }
  | { type: "showCaption"; text: string }
  | { type: "clearCaption" }
  | { type: "speak"; text: string }
  | { type: "stopAudio" }
  | { type: "markReplyInterrupted" }
  | { type: "setStatus"; status: VoiceStatus }
  | { type: "turnOff"; notice?: string };

export type VoiceState = {
  readonly status: VoiceStatus;
  /** Final transcript pieces of the utterance in progress. */
  readonly heard: readonly string[];
  /** A live caption is on screen. */
  readonly captioning: boolean;
  /** While thinking: the reply has been handed to speech and audio is due. */
  readonly speechQueued: boolean;
  /** Replies still on their way that were superseded by a typed message and must not be spoken. */
  readonly staleReplies: number;
};

export const idleVoiceState: VoiceState = {
  status: "idle",
  heard: [],
  captioning: false,
  speechQueued: false,
  staleReplies: 0,
};

type Step = { state: VoiceState; commands: VoiceCommand[] };

const listening = (state: VoiceState): VoiceState => ({
  ...idleVoiceState,
  status: "listening",
  staleReplies: state.staleReplies,
});
const unchanged = (state: VoiceState): Step => ({ state, commands: [] });
const to = (state: VoiceState, ...commands: VoiceCommand[]): Step => ({ state, commands });
const setStatus = (status: VoiceStatus): VoiceCommand => ({ type: "setStatus", status });
const clearCaption = (state: VoiceState): VoiceCommand[] => (state.captioning ? [{ type: "clearCaption" }] : []);

/** Words heard while speaking: stop now, mark the reply cut off, and listen from here. */
function bargeIn(state: VoiceState, heard: string[], caption: string): Step {
  return to(
    { ...listening(state), heard, captioning: true },
    { type: "stopAudio" },
    { type: "markReplyInterrupted" },
    setStatus("listening"),
    { type: "showCaption", text: caption }
  );
}

export function voiceStep(state: VoiceState, event: VoiceEvent): Step {
  if (state.status === "idle") {
    return event.type === "start" ? to(listening(idleVoiceState), setStatus("listening")) : unchanged(state);
  }

  switch (event.type) {
    case "start":
      return unchanged(state);

    case "stop":
      return to(idleVoiceState, { type: "stopAudio" }, ...clearCaption(state), setStatus("idle"), { type: "turnOff" });

    case "transcriptInterim": {
      const words = event.text.trim();
      if (!words) return unchanged(state);
      if (state.status === "speaking") return bargeIn(state, [], words);
      if (state.status !== "listening") return unchanged(state);
      return to({ ...state, captioning: true }, { type: "showCaption", text: [...state.heard, words].join(" ") });
    }

    case "transcriptFinal": {
      const piece = event.text.trim();
      if (!piece) return unchanged(state);
      if (state.status === "speaking") return bargeIn(state, [piece], piece);
      if (state.status !== "listening") return unchanged(state);
      const heard = [...state.heard, piece];
      return to({ ...state, heard, captioning: true }, { type: "showCaption", text: heard.join(" ") });
    }

    case "utteranceEnd": {
      if (state.status !== "listening") return unchanged(state);
      if (state.heard.length === 0) {
        return state.captioning ? to({ ...state, captioning: false }, { type: "clearCaption" }) : unchanged(state);
      }
      return to(
        { ...listening(state), status: "thinking" },
        ...clearCaption(state),
        { type: "sendMessage", text: state.heard.join(" "), inputMode: "voice" },
        setStatus("thinking")
      );
    }

    case "typedSend": {
      const text = event.text.trim();
      if (!text) return unchanged(state);
      const send: VoiceCommand = { type: "sendMessage", text, inputMode: "text" };
      if (state.status === "thinking") {
        // Already waiting: the new message's reply replaces whatever was due.
        if (state.speechQueued) return to({ ...state, speechQueued: false }, { type: "stopAudio" }, send);
        return to({ ...state, staleReplies: state.staleReplies + 1 }, send);
      }
      const thinking: VoiceState = { ...listening(state), status: "thinking" };
      if (state.status === "speaking") {
        return to(thinking, { type: "stopAudio" }, { type: "markReplyInterrupted" }, send, setStatus("thinking"));
      }
      return to(thinking, ...clearCaption(state), send, setStatus("thinking"));
    }

    case "replyStarted":
      return unchanged(state);

    case "replyDone": {
      if (state.status !== "thinking" || state.speechQueued) return unchanged(state);
      if (state.staleReplies > 0) return to({ ...state, staleReplies: state.staleReplies - 1 });
      const text = event.text.trim();
      if (!text) return to(listening(state), setStatus("listening"));
      return to({ ...state, speechQueued: true }, { type: "speak", text });
    }

    case "audioStarted":
      if (state.status !== "thinking" || !state.speechQueued) return unchanged(state);
      return to({ ...listening(state), status: "speaking" }, setStatus("speaking"));

    case "audioEnded":
      // Also covers a queued reply whose audio never started (nothing playable).
      if (state.status === "speaking" || (state.status === "thinking" && state.speechQueued)) {
        return to(listening(state), setStatus("listening"));
      }
      return unchanged(state);
  }
}
