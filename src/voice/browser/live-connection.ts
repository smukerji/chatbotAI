"use client";

/**
 * Voice mode's connection to an OpenAI Live (speech-to-speech) session over
 * WebRTC. No voice logic: it carries the mic up and the bot's voice down,
 * turns data-channel events into callbacks, and reports when the bot's audio
 * is audible. The offer goes through /api/voice/live, which holds the API key
 * and checks the bot may use voice mode.
 *
 * Event names are from the openai SDK's live types (resources/live/live.d.ts).
 */

/** Audible when the bot's audio level (RMS) is above this. */
const AUDIBLE_RMS = 0.01;
/** The visitor counts as speaking when their mic level (RMS, after noise suppression) is above this. */
const MIC_SPEECH_RMS = 0.02;
/** Quiet for this long before the bot counts as done speaking (pauses between sentences don't end a turn). */
const QUIET_MS = 700;
const LEVEL_POLL_MS = 50;
const START_TIMEOUT_MS = 15_000;
/** A connection "disconnected" this long counts as dropped; "failed" alone can take much longer to arrive. */
const DISCONNECTED_MS = 5_000;

export type LiveHandlers = {
  onInputTranscript: (delta: string) => void;
  onOutputTranscript: (delta: string) => void;
  onDelegation: (id: string) => void;
  onBotAudio: (playing: boolean) => void;
  /** The visitor's mic was loud just now (about every 50 ms while they speak); for the latency log. */
  onMicLoud: () => void;
  /** The session ended without close() being called. `reason` is from OpenAI when it said why. */
  onEnded: (reason: string | null) => void;
};

export type LiveConnection = {
  /** Sends a client event on the data channel (dropped if it's not open). */
  send: (event: object) => void;
  close: () => void;
};

export class VoiceStartError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export async function openLiveConnection({
  chatbotId,
  history,
  mic,
  audio,
  handlers,
}: {
  chatbotId: string;
  /** Recent chat lines ({ role, content }), so voice picks up where typing left off. */
  history: { role: string; content: string }[];
  mic: MediaStream;
  /** Unlocked during the tap that started voice mode; used to measure the bot's level. */
  audio: AudioContext;
  handlers: LiveHandlers;
}): Promise<LiveConnection> {
  const pc = new RTCPeerConnection();
  const player = new Audio();
  player.autoplay = true;
  let closing = false;
  let started = false;
  const levelTimers: ReturnType<typeof setInterval>[] = [];
  let disconnectTimer: ReturnType<typeof setTimeout> | null = null;

  let markStarted: () => void = () => {};
  let failStart: (err: Error) => void = () => {};
  const startedPromise = new Promise<void>((resolve, reject) => {
    markStarted = resolve;
    failStart = reject;
  });
  startedPromise.catch(() => {}); // handled where it's awaited; an early failure mustn't be "unhandled"

  const channel = pc.createDataChannel("oai-events");
  const send = (event: object) => {
    if (channel.readyState === "open") channel.send(JSON.stringify(event));
  };

  const teardown = () => {
    levelTimers.splice(0).forEach(clearInterval);
    if (disconnectTimer) clearTimeout(disconnectTimer);
    disconnectTimer = null;
    try {
      channel.close();
    } catch {
      /* already closed */
    }
    pc.close();
    player.pause();
    player.srcObject = null;
  };

  const close = () => {
    if (closing) return;
    closing = true;
    send({ type: "session.close" });
    teardown();
  };

  const ended = (reason: string | null) => {
    if (closing) return;
    closing = true;
    teardown();
    if (started) handlers.onEnded(reason);
    else failStart(new VoiceStartError("the voice connection closed"));
  };

  /** Samples a stream's level (RMS) every LEVEL_POLL_MS. */
  const meter = (stream: MediaStream, onLevel: (rms: number, now: number) => void) => {
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    audio.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    levelTimers.push(
      setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
        onLevel(Math.sqrt(sum / samples.length), performance.now());
      }, LEVEL_POLL_MS)
    );
  };

  /** Watches the bot's audio level, so the core knows when it is talking. */
  const watchLevel = (stream: MediaStream) => {
    let playing = false;
    let lastLoud = 0;
    meter(stream, (rms, now) => {
      const loud = rms > AUDIBLE_RMS;
      if (loud) lastLoud = now;
      const next = loud || (playing && now - lastLoud < QUIET_MS);
      if (next !== playing) {
        playing = next;
        handlers.onBotAudio(playing);
      }
    });
  };

  pc.addEventListener("track", (e) => {
    const stream = e.streams[0] ?? new MediaStream([e.track]);
    player.srcObject = stream;
    player.play().catch(() => {});
    watchLevel(stream);
  });
  pc.addEventListener("connectionstatechange", () => {
    const state = pc.connectionState;
    if (state === "failed") return ended(null);
    if (state === "disconnected") {
      // Often a blip that recovers by itself; if it doesn't, the session is gone.
      disconnectTimer ??= setTimeout(() => ended(null), DISCONNECTED_MS);
    } else if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  });
  for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
  // The same meter on the mic: the end of the visitor's speech, for the latency log (#116).
  meter(mic, (rms) => {
    if (rms > MIC_SPEECH_RMS) handlers.onMicLoud();
  });


  channel.addEventListener("message", ({ data }) => {
    let event: any;
    try {
      event = JSON.parse(String(data));
    } catch {
      return;
    }
    switch (event?.type) {
      case "session.started":
        started = true;
        markStarted();
        return;
      case "session.input_transcript.delta":
        if (event.delta) handlers.onInputTranscript(event.delta);
        return;
      case "session.output_transcript.delta":
        if (event.delta) handlers.onOutputTranscript(event.delta);
        return;
      case "session.delegation.created":
        if (event.delegation?.target === "client" && event.delegation.id) handlers.onDelegation(event.delegation.id);
        return;
      case "session.closed":
        ended(event.reason ?? null);
        return;
      case "error":
        console.warn("[voice] live:", event.error?.code ?? "", event.error?.message ?? "");
        return;
    }
  });
  channel.addEventListener("close", () => ended(null));

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const res = await fetch("/api/voice/live", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatbotId, sdp: offer.sdp, history }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body?.sdp !== "string") {
      throw new VoiceStartError(body?.error || "Voice mode is unavailable right now", res.status);
    }
    await pc.setRemoteDescription({ type: "answer", sdp: body.sdp });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new VoiceStartError("the voice connection didn't start")), START_TIMEOUT_MS);
    });
    try {
      await Promise.race([startedPromise, timedOut]);
    } finally {
      clearTimeout(timer);
    }
    return { send, close };
  } catch (err) {
    if (!closing) {
      closing = true;
      teardown();
    }
    throw err;
  }
}
