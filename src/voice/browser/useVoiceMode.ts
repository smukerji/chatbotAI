"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { InputMode } from "../input-mode";
import { idleVoiceState, voiceStep, type VoiceCommand, type VoiceEvent, type VoiceStatus } from "../session";
import { openMicrophone, openSpeechToText, type SpeechToText } from "./speech-to-text";
import { openTextToSpeech, type TextToSpeech } from "./text-to-speech";

/**
 * Wires the pure voice-session core to the browser (spec #104): adapters turn
 * mic, Deepgram and chat-stream activity into core events, and the core's
 * commands are carried out here. All voice decisions live in ../session.ts.
 */

type Options = {
  chatbotId: string;
  voiceId: string;
  /** Sends a message (spoken, or typed in voice mode) through the chat's normal send path. Resolves false if it wasn't sent. */
  sendMessage: (text: string, inputMode: InputMode) => Promise<boolean>;
  /** Marks the reply being spoken as cut off (barge-in or a typed send). */
  markReplyInterrupted: () => void;
  /** Shows a one-line notice (start failures, dropped connections). */
  notify: (text: string) => void;
};

type Resources = {
  audio?: AudioContext;
  mic?: MediaStream;
  stt?: SpeechToText;
  tts?: TextToSpeech;
};

async function fetchSpeechKey(chatbotId: string): Promise<string> {
  const res = await fetch("/api/voice/speech-key", {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chatbotId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.key) throw new Error(body?.error || "Voice mode is unavailable right now");
  return body.key;
}

function startFailureNotice(err: any): string {
  if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
    return "Voice mode needs your microphone. Allow mic access for this site and try again.";
  }
  if (err?.name === "NotFoundError") return "No microphone was found.";
  return `Voice mode couldn't start: ${err?.message || "please try again"}.`;
}

export function useVoiceMode({ chatbotId, voiceId, sendMessage, markReplyInterrupted, notify }: Options) {
  const [status, setStatus] = useState<VoiceStatus>("idle");
  /** What the person is saying right now, or null when no caption is showing. */
  const [caption, setCaption] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const state = useRef(idleVoiceState);
  const res = useRef<Resources>({});
  /** Bumped by every start and stop, so a start that is still connecting knows it was cancelled. */
  const session = useRef(0);
  const queue = useRef<VoiceEvent[]>([]);
  const draining = useRef(false);

  // Latest callbacks, so the stable dispatch below never calls a stale closure.
  const latest = useRef({ sendMessage, markReplyInterrupted, notify });
  latest.current = { sendMessage, markReplyInterrupted, notify };

  const release = useCallback(() => {
    const { audio, mic, stt, tts } = res.current;
    res.current = {};
    stt?.close();
    tts?.close();
    mic?.getTracks().forEach((track) => track.stop());
    audio?.close().catch(() => {});
  }, []);

  const dispatch = useCallback((event: VoiceEvent) => {
    queue.current.push(event);
    if (draining.current) return; // a command raised an event; it runs after this one
    draining.current = true;
    try {
      while (queue.current.length) {
        const step = voiceStep(state.current, queue.current.shift()!);
        state.current = step.state;
        step.commands.forEach(run);
      }
    } finally {
      draining.current = false;
    }

    function run(command: VoiceCommand) {
      switch (command.type) {
        case "sendMessage":
          latest.current
            .sendMessage(command.text, command.inputMode)
            .catch(() => false)
            .then((sent) => {
              // Not sent (plan limit, still connecting...): go back to listening.
              if (!sent) dispatch({ type: "replyDone", text: "" });
            });
          return;
        case "showCaption":
          setCaption(command.text);
          return;
        case "clearCaption":
          setCaption(null);
          return;
        case "markReplyInterrupted":
          latest.current.markReplyInterrupted();
          return;
        case "speak":
          res.current.tts?.speak(command.text);
          return;
        case "stopAudio":
          res.current.tts?.stop();
          return;
        case "setStatus":
          setStatus(command.status);
          return;
        case "turnOff":
          setCaption(null);
          session.current++;
          release();
          if (command.notice) latest.current.notify(command.notice);
          return;
      }
    }
  }, [release]);

  const start = useCallback(async () => {
    if (state.current.status !== "idle" || res.current.audio) return;
    const mine = ++session.current;
    const cancelled = () => session.current !== mine;

    // Created and resumed inside the tap: iOS Safari only lets a user gesture unlock audio.
    const Ctx: typeof AudioContext = window.AudioContext || (window as any).webkitAudioContext;
    const audio = new Ctx();
    audio.resume().catch(() => {});
    res.current = { audio };
    setStarting(true);

    const dropped = (reason: string) => {
      if (cancelled()) return;
      console.warn("[voice]", reason);
      if (state.current.status === "idle") {
        // Dropped while the other socket was still connecting.
        session.current++;
        release();
        setStarting(false);
      } else {
        dispatch({ type: "stop" });
      }
      latest.current.notify("Voice mode stopped: the speech connection dropped.");
    };

    // Each piece joins res.current only if this start is still wanted; a start
    // cancelled mid-way closes just what it opened, never a newer session's.
    try {
      const mic = await openMicrophone();
      if (cancelled()) return mic.getTracks().forEach((track) => track.stop());
      res.current.mic = mic;

      // Fetched after the mic prompt: the key only lives 60 s.
      const key = await fetchSpeechKey(chatbotId);
      if (cancelled()) return mic.getTracks().forEach((track) => track.stop());

      const stt = await openSpeechToText(key, mic, {
        onInterim: (text) => dispatch({ type: "transcriptInterim", text }),
        onFinal: (text) => dispatch({ type: "transcriptFinal", text }),
        onUtteranceEnd: () => dispatch({ type: "utteranceEnd" }),
        onFailure: dropped,
      });
      if (cancelled()) return stt.close();
      res.current.stt = stt;

      const tts = await openTextToSpeech(key, voiceId, audio, {
        onAudioStarted: () => dispatch({ type: "audioStarted" }),
        onAudioEnded: () => dispatch({ type: "audioEnded" }),
        onFailure: dropped,
      });
      if (cancelled()) return tts.close();
      res.current.tts = tts;

      setStarting(false);
      dispatch({ type: "start" });
    } catch (err: any) {
      if (cancelled()) return; // stop() already cleaned up
      session.current++;
      release();
      setStarting(false);
      latest.current.notify(startFailureNotice(err));
    }
  }, [chatbotId, voiceId, dispatch, release]);

  const stop = useCallback(() => {
    setStarting(false);
    if (state.current.status === "idle") {
      // Still connecting: cancel the start and free whatever it opened.
      session.current++;
      release();
      return;
    }
    dispatch({ type: "stop" });
  }, [dispatch, release]);

  // Leaving the page or chat closes both sockets and releases the mic.
  useEffect(
    () => () => {
      session.current++;
      state.current = idleVoiceState;
      release();
    },
    [release]
  );

  return {
    status,
    starting,
    caption,
    /** Voice mode is on, or turning on. */
    active: starting || status !== "idle",
    start,
    stop,
    /**
     * Sends a typed message while voice mode is on: stops the bot speaking and
     * speaks the reply. Use only when `running` is true.
     */
    typedSend: useCallback((text: string) => dispatch({ type: "typedSend", text }), [dispatch]),
    /** Voice mode is running (not off, not still connecting): typed sends go through typedSend. */
    running: status !== "idle",
    /** The chat stream began a reply. */
    replyStarted: useCallback(() => dispatch({ type: "replyStarted" }), [dispatch]),
    /** The chat stream finished a reply; `text` is the whole reply shown. */
    replyDone: useCallback((text: string) => dispatch({ type: "replyDone", text }), [dispatch]),
  };
}
