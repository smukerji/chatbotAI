"use client";

/**
 * PROTOTYPE (throwaway, branch prototype/grok-voice): voice mode over Grok's
 * (xAI) realtime WebSocket instead of OpenAI Live's WebRTC, with the same
 * interface as openLiveConnection so the voice core (../session.ts) runs
 * unchanged. Turn it on in the dashboard preview with ?voiceEngine=grok
 * (optional: &grokVoice=<id>, &grokAnswer=model to have the model read
 * answers instead of force_message).
 *
 * Questions it answers:
 *  1. Does the ask_backend tool + force_message copy OpenAI's delegation
 *     (acknowledge, wait, say the chat's answer word for word)?
 *  2. Is audio over a WebSocket good enough: echo, gaps, latency?
 *  3. Does barge-in work (does Grok send input_audio_buffer.speech_started)?
 *  4. Which endpoint / secret shape works (see the route's server log)?
 *
 * Every event Grok sends is logged to the console as "[grok] <type>" and
 * counted in window.__grokVoice, so what arrives (and what doesn't) is visible.
 */

import { VoiceStartError, type LiveConnection, type LiveHandlers } from "./live-connection";

const AUDIBLE_HANGOVER_MS = 700;
const MIC_SPEECH_RMS = 0.02;
const LEVEL_POLL_MS = 50;
const START_TIMEOUT_MS = 15_000;
const OUTPUT_RATE = 24000;
/** Small lead so the first chunk doesn't start late and click. */
const PLAY_LEAD_S = 0.05;
const ASK_BACKEND = "ask_backend";

const MIC_TAP = `
class GrokMicTap extends AudioWorkletProcessor {
  constructor() { super(); this.size = Math.round(sampleRate / 10); this.buf = new Float32Array(this.size); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.size) { this.port.postMessage(this.buf); this.buf = new Float32Array(this.size); this.n = 0; }
    }
    return true;
  }
}
registerProcessor("grok-mic-tap", GrokMicTap);
`;

function floatToPcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  }
  return btoa(bin);
}

function pcm16Base64ToFloat(b64: string): Float32Array {
  const bin = atob(b64);
  const out = new Float32Array(bin.length >> 1);
  for (let i = 0; i < out.length; i++) {
    let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    out[i] = v / 0x8000;
  }
  return out;
}

type GrokLog = { counts: Record<string, number>; events: { t: number; type: string; detail?: string }[] };

export async function openGrokConnection({
  chatbotId,
  history,
  mic,
  audio,
  handlers,
}: {
  chatbotId: string;
  history: { role: string; content: string }[];
  mic: MediaStream;
  audio: AudioContext;
  handlers: LiveHandlers;
}): Promise<LiveConnection> {
  const params = new URLSearchParams(window.location.search);
  const answerMode = params.get("grokAnswer") === "model" ? "model" : "force";
  const log: GrokLog = { counts: {}, events: [] };
  (window as any).__grokVoice = log;
  const t0 = performance.now();
  const note = (type: string, detail?: string) => {
    log.counts[type] = (log.counts[type] ?? 0) + 1;
    if (/\.delta$|\.append$/.test(type)) return; // counted, not printed
    log.events.push({ t: Math.round(performance.now() - t0), type, detail });
    console.log(`[grok] +${Math.round(performance.now() - t0)}ms ${type}`, detail ?? "");
  };
  console.log(`[grok] answer mode: ${answerMode}`);

  let ws: WebSocket | null = null;
  let closing = false;
  let started = false;
  const timers: ReturnType<typeof setInterval>[] = [];
  let tapNode: AudioWorkletNode | null = null;
  let tapSource: MediaStreamAudioSourceNode | null = null;
  let tapSink: GainNode | null = null;

  let markStarted: () => void = () => {};
  let failStart: (err: Error) => void = () => {};
  const startedPromise = new Promise<void>((resolve, reject) => {
    markStarted = resolve;
    failStart = reject;
  });
  startedPromise.catch(() => {});

  const wsSend = (event: any) => {
    if (ws?.readyState !== WebSocket.OPEN) return;
    note(`→ ${event.type}`, event.item?.type ? `item: ${event.item.type}` : undefined);
    ws.send(JSON.stringify(event));
  };

  // ---- playback (Grok sends 24 kHz PCM16 chunks, faster than real time) ----
  const sources = new Set<AudioBufferSourceNode>();
  let playEnd = 0;
  let currentResponse: string | null = null;
  let mutedResponse: string | null = null;
  const play = (b64: string) => {
    const samples = pcm16Base64ToFloat(b64);
    if (!samples.length) return;
    const buf = audio.createBuffer(1, samples.length, OUTPUT_RATE);
    buf.getChannelData(0).set(samples);
    const src = audio.createBufferSource();
    src.buffer = buf;
    src.connect(audio.destination);
    const at = Math.max(playEnd, audio.currentTime + PLAY_LEAD_S);
    src.start(at);
    playEnd = at + buf.duration;
    sources.add(src);
    src.onended = () => sources.delete(src);
  };
  const flushPlayback = () => {
    sources.forEach((s) => {
      try {
        s.stop();
      } catch {
        /* not started */
      }
    });
    sources.clear();
    playEnd = 0;
  };

  // The bot is audible while scheduled audio is still ahead (pauses under the hangover don't end a turn).
  let playing = false;
  let lastAudible = 0;
  timers.push(
    setInterval(() => {
      const now = performance.now();
      if (sources.size > 0 && audio.currentTime < playEnd) lastAudible = now;
      const next = now - lastAudible < AUDIBLE_HANGOVER_MS && lastAudible > 0;
      if (next !== playing) {
        playing = next;
        handlers.onBotAudio(playing);
      }
    }, LEVEL_POLL_MS)
  );

  // ---- mic level, for the latency log (same as the OpenAI connection) ----
  {
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    audio.createMediaStreamSource(mic).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    timers.push(
      setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
        if (Math.sqrt(sum / samples.length) > MIC_SPEECH_RMS) handlers.onMicLoud();
      }, LEVEL_POLL_MS)
    );
  }

  // ---- responses: a response.create / force_message waits for the active response to finish ----
  let responseActive = false;
  const waiting: (() => void)[] = [];
  const whenIdle = (fn: () => void) => (responseActive ? waiting.push(fn) : fn());
  const forceSay = (text: string) =>
    wsSend({
      type: "conversation.item.create",
      item: { type: "force_message", role: "assistant", interruptible: true, content: [{ type: "output_text", text }] },
    });

  /** The voice core's commands, written for OpenAI Live, carried out on Grok. */
  const send = (event: any) => {
    if (event?.type === "session.close") return;
    if (event?.type !== "session.commentary.append") return;
    const { delegation_id: callId, content, answer } = event as { delegation_id: string | null; content: string; answer?: string };
    whenIdle(() => {
      if (callId) {
        const forced = answerMode === "force" && !!answer;
        wsSend({
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: callId,
            output: forced ? "The answer is shown to the visitor in the chat and is being read out to them now." : content,
          },
        });
        if (forced) forceSay(answer!);
        else wsSend({ type: "response.create" });
      } else if (answerMode === "force" && answer) {
        forceSay(answer);
      } else {
        wsSend({ type: "response.create", response: { instructions: content } });
      }
    });
  };

  // ---- transcripts: Grok's input transcript is cumulative per item ----
  const heardSoFar = new Map<string, string>();
  const inputTranscript = (itemId: string, full: string) => {
    const before = heardSoFar.get(itemId) ?? "";
    heardSoFar.set(itemId, full);
    if (full.startsWith(before)) {
      const delta = full.slice(before.length);
      if (delta) handlers.onInputTranscript(delta);
    } else {
      console.warn("[grok] input transcript was revised, not appended:", JSON.stringify({ before, full }));
    }
  };

  const teardown = () => {
    timers.splice(0).forEach(clearInterval);
    flushPlayback();
    tapNode?.port.close();
    tapNode?.disconnect();
    tapSource?.disconnect();
    tapSink?.disconnect();
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    console.log("[grok] event counts", JSON.stringify(log.counts));
  };

  const close = () => {
    if (closing) return;
    closing = true;
    teardown();
  };

  const ended = (reason: string | null) => {
    if (closing) return;
    closing = true;
    teardown();
    if (started) handlers.onEnded(reason);
    else failStart(new VoiceStartError(reason ? `the voice connection closed (${reason})` : "the voice connection closed"));
  };

  const onMessage = (data: string) => {
    let event: any;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    const type: string = event?.type ?? "?";
    switch (type) {
      case "session.updated":
        note(type);
        if (!started) {
          started = true;
          markStarted();
        }
        return;
      case "response.created":
        note(type);
        responseActive = true;
        currentResponse = event.response?.id ?? null;
        return;
      case "response.done":
        note(type, event.response?.status);
        responseActive = false;
        waiting.splice(0).forEach((fn) => fn());
        return;
      case "response.output_audio.delta":
      case "response.audio.delta":
        note(type);
        if (event.response_id && event.response_id === mutedResponse) return;
        if (event.delta) play(event.delta);
        return;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        note(type);
        if (event.delta) handlers.onOutputTranscript(event.delta);
        return;
      case "conversation.item.input_audio_transcription.updated":
      case "conversation.item.input_audio_transcription.completed":
        note(type, event.transcript);
        if (typeof event.transcript === "string") inputTranscript(event.item_id ?? "?", event.transcript);
        return;
      case "conversation.item.input_audio_transcription.delta":
        note(type);
        if (event.delta) handlers.onInputTranscript(event.delta);
        return;
      case "input_audio_buffer.speech_started":
        note(type, `barge-in, flushing ${sources.size} queued chunks`);
        mutedResponse = currentResponse;
        flushPlayback();
        return;
      case "response.function_call_arguments.done":
        note(type, `${event.name} ${event.arguments}`);
        if (event.name === ASK_BACKEND && event.call_id) handlers.onDelegation(event.call_id);
        return;
      case "error":
        note(type, JSON.stringify(event.error ?? event));
        console.warn("[grok] error", event.error ?? event);
        return;
      default:
        note(type, type.endsWith(".delta") ? undefined : JSON.stringify(event).slice(0, 300));
    }
  };

  try {
    const inputRate = audio.sampleRate;
    const res = await fetch("/api/voice/grok-prototype", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chatbotId, history, voice: params.get("grokVoice") || undefined, inputRate }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body?.secret !== "string") {
      throw new VoiceStartError(body?.error || "Grok voice is unavailable", res.status);
    }
    note("secret received", body.url);

    ws = new WebSocket(body.url, [`xai-client-secret.${body.secret}`]);
    ws.addEventListener("open", () => {
      note("socket open");
      for (const event of body.setup) wsSend(event);
    });
    ws.addEventListener("message", ({ data }) => onMessage(String(data)));
    ws.addEventListener("error", () => note("socket error"));
    ws.addEventListener("close", (e) => {
      note("socket close", `${e.code} ${e.reason}`);
      ended(e.reason || `code ${e.code}`);
    });

    // Mic: 100 ms PCM16 chunks at the AudioContext's own rate (Grok accepts 8-48 kHz).
    const url = URL.createObjectURL(new Blob([MIC_TAP], { type: "application/javascript" }));
    await audio.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    tapSource = audio.createMediaStreamSource(mic);
    tapNode = new AudioWorkletNode(audio, "grok-mic-tap");
    tapSink = audio.createGain();
    tapSink.gain.value = 0;
    tapSource.connect(tapNode).connect(tapSink).connect(audio.destination);
    tapNode.port.onmessage = ({ data }) => {
      if (started && !closing) wsSend({ type: "input_audio_buffer.append", audio: floatToPcm16Base64(data) });
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new VoiceStartError("the Grok session didn't start")), START_TIMEOUT_MS);
    });
    try {
      await Promise.race([startedPromise, timedOut]);
    } finally {
      clearTimeout(timer);
    }
    note("started", `input ${inputRate} Hz`);
    return { send, close };
  } catch (err) {
    if (!closing) {
      closing = true;
      teardown();
    }
    throw err;
  }
}
