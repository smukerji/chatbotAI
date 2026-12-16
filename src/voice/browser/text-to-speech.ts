"use client";

/**
 * Voice mode's text-to-speech adapter (spec #104): one Deepgram Aura-2
 * streaming websocket per voice-mode session, played through Web Audio.
 * No voice logic: it runs the core's `speak` / `stopAudio` commands and
 * reports `audioStarted` / `audioEnded` back.
 *
 * Browsers can't set headers on a websocket, so the key goes in the
 * subprotocol (["token", key]), the same way the Deepgram SDK does it.
 */

const SAMPLE_RATE = 24_000;
/** Deepgram rejects Speak messages over 2,000 characters. */
const MAX_SPEAK_CHARS = 1_800;
const OPEN_TIMEOUT_MS = 10_000;

export type TextToSpeechHandlers = {
  onAudioStarted: () => void;
  onAudioEnded: () => void;
  /** The socket dropped without close() being called. */
  onFailure: (reason: string) => void;
};

export type TextToSpeech = {
  speak: (text: string) => void;
  stop: () => void;
  close: () => void;
};

/** Splits text into Speak-sized pieces, preferring sentence then word breaks. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_SPEAK_CHARS) {
    const window = rest.slice(0, MAX_SPEAK_CHARS);
    const cut =
      Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "), window.lastIndexOf("\n")) + 1 ||
      window.lastIndexOf(" ") + 1 ||
      MAX_SPEAK_CHARS;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function openTextToSpeech(
  key: string,
  voiceId: string,
  audio: AudioContext,
  handlers: TextToSpeechHandlers
): Promise<TextToSpeech> {
  const url =
    `wss://api.deepgram.com/v1/speak?model=${encodeURIComponent(voiceId)}` +
    `&encoding=linear16&sample_rate=${SAMPLE_RATE}`;
  const ws = new WebSocket(url, ["token", key]);
  ws.binaryType = "arraybuffer";

  let closing = false;
  /** A reply is being spoken (from speak() until its audio has all played). */
  let active = false;
  let started = false;
  let flushed = false;
  /** After stop(), audio still in flight for the old reply is dropped until Deepgram confirms the clear. */
  let discarding = false;
  let nextStart = 0;
  let carry: Uint8Array | null = null;
  const playing = new Set<AudioBufferSourceNode>();

  const send = (msg: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  const finishIfDone = () => {
    if (active && flushed && playing.size === 0) {
      active = false;
      handlers.onAudioEnded();
    }
  };

  const play = (data: ArrayBuffer) => {
    if (!active || discarding) return;
    // linear16 is little-endian 16-bit; keep an odd trailing byte for the next frame.
    let bytes = new Uint8Array(data);
    if (carry) {
      const joined = new Uint8Array(carry.length + bytes.length);
      joined.set(carry);
      joined.set(bytes, carry.length);
      bytes = joined;
      carry = null;
    }
    if (bytes.length % 2) {
      carry = bytes.slice(-1);
      bytes = bytes.slice(0, -1);
    }
    const samples = bytes.length / 2;
    if (!samples) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const buffer = audio.createBuffer(1, samples, SAMPLE_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples; i++) channel[i] = view.getInt16(i * 2, true) / 32768;

    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.connect(audio.destination);
    const at = Math.max(audio.currentTime + 0.02, nextStart);
    source.start(at);
    nextStart = at + buffer.duration;
    playing.add(source);
    source.onended = () => {
      playing.delete(source);
      finishIfDone();
    };
    if (!started) {
      started = true;
      handlers.onAudioStarted();
    }
  };

  const stop = () => {
    if (active) {
      discarding = true;
      send({ type: "Clear" });
    }
    active = false;
    carry = null;
    nextStart = 0;
    playing.forEach((source) => {
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* never started */
      }
    });
    playing.clear();
  };

  const speak = (text: string) => {
    stop();
    active = true;
    started = false;
    flushed = false;
    for (const piece of pieces(text)) send({ type: "Speak", text: piece });
    send({ type: "Flush" });
  };

  const close = () => {
    if (closing) return;
    closing = true;
    stop();
    send({ type: "Close" });
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  };

  ws.onmessage = (event) => {
    if (typeof event.data !== "string") return play(event.data as ArrayBuffer);
    let msg: any;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === "Cleared") discarding = false;
    else if (msg.type === "Flushed" && !discarding) {
      flushed = true;
      finishIfDone();
    } else if (msg.type === "Warning" || msg.type === "Error") {
      console.warn("[voice] text-to-speech:", msg.description ?? msg.err_msg ?? msg.type);
    }
  };

  return new Promise<TextToSpeech>((resolve, reject) => {
    let opened = false;
    const timer = setTimeout(() => {
      if (!opened) {
        close();
        reject(new Error("text-to-speech did not connect"));
      }
    }, OPEN_TIMEOUT_MS);

    ws.onopen = () => {
      opened = true;
      clearTimeout(timer);
      resolve({ speak, stop, close });
    };
    ws.onclose = () => {
      if (closing) return;
      closing = true;
      stop();
      if (!opened) {
        clearTimeout(timer);
        reject(new Error("text-to-speech closed"));
      } else {
        handlers.onFailure("text-to-speech closed");
      }
    };
  });
}
