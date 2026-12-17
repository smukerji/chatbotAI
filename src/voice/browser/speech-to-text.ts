"use client";

import { createClient, LiveTranscriptionEvents, type LiveSchema } from "@deepgram/sdk";

/**
 * Voice mode's microphone and speech-to-text adapter (spec #104). No voice
 * logic: it turns Deepgram events into the core's `transcriptInterim`,
 * `transcriptFinal` and `utteranceEnd` events. Only transcripts with words
 * reach the core, so raw sound (a cough, a door) can never barge in.
 *
 * It opens its own live connection rather than the dictation one in
 * DeepgramContext: dictation keeps its nova-2 / 3 s settings and its single
 * shared connection, and voice mode must release the mic when it stops.
 */

/** nova-3 with short endpointing so a pause ends the turn quickly. */
export const VOICE_LISTEN_OPTIONS: LiveSchema = {
  model: "nova-3",
  language: "en",
  smart_format: true,
  interim_results: true, // required by utterance_end_ms
  endpointing: 300,
  utterance_end_ms: 1000,
  vad_events: true,
};

const OPEN_TIMEOUT_MS = 10_000;

/** Asks for the mic. Throws the browser's error (NotAllowedError when denied). */
export function openMicrophone(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

export type SpeechToTextHandlers = {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onUtteranceEnd: () => void;
  /** The connection dropped without close() being called. */
  onFailure: (reason: string) => void;
};

export type SpeechToText = { close: () => void };

export function openSpeechToText(
  key: string,
  mic: MediaStream,
  handlers: SpeechToTextHandlers
): Promise<SpeechToText> {
  const connection = createClient(key).listen.live(VOICE_LISTEN_OPTIONS);
  let closing = false;
  let recorder: MediaRecorder | null = null;

  const close = () => {
    if (closing) return;
    closing = true;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    try {
      connection.requestClose();
    } catch {
      /* already closed */
    }
  };

  connection.on(LiveTranscriptionEvents.Transcript, (data: any) => {
    const text: string = data?.channel?.alternatives?.[0]?.transcript ?? "";
    if (!text.trim()) return;
    if (data?.is_final) handlers.onFinal(text);
    else handlers.onInterim(text);
  });
  connection.on(LiveTranscriptionEvents.UtteranceEnd, () => handlers.onUtteranceEnd());

  return new Promise<SpeechToText>((resolve, reject) => {
    let opened = false;
    const timer = setTimeout(() => {
      if (!opened) {
        close();
        reject(new Error("speech-to-text did not connect"));
      }
    }, OPEN_TIMEOUT_MS);

    connection.on(LiveTranscriptionEvents.Open, () => {
      opened = true;
      clearTimeout(timer);
      recorder = new MediaRecorder(mic);
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0 && connection.isConnected()) connection.send(e.data);
      };
      recorder.start(250);
      resolve({ close });
    });

    const dropped = (reason: string) => {
      if (closing) return;
      if (!opened) {
        clearTimeout(timer);
        closing = true;
        reject(new Error(reason));
        return;
      }
      close();
      handlers.onFailure(reason);
    };
    connection.on(LiveTranscriptionEvents.Error, () => dropped("speech-to-text error"));
    connection.on(LiveTranscriptionEvents.Close, () => dropped("speech-to-text closed"));
  });
}
