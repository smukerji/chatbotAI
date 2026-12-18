"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { InputMode } from "../input-mode";
import {
  HIDDEN_NOTICE,
  idleVoiceState,
  voiceStep,
  type CaptionSpeaker,
  type VoiceCommand,
  type VoiceEvent,
  type VoiceStatus,
} from "../session";
import { openLiveConnection, VoiceStartError, type LiveConnection } from "./live-connection";

/**
 * Wires the pure voice-session core to the browser (duplex voice mode, spec
 * #104): the OpenAI Live connection and the chat stream become core events,
 * and the core's commands are carried out here. All voice decisions live in
 * ../session.ts.
 */

type Options = {
  chatbotId: string;
  /** Sends a message (a spoken request, or typed in voice mode) through the chat's normal send path. Resolves false if it wasn't sent. */
  sendMessage: (text: string, inputMode: InputMode) => Promise<boolean>;
  /** Adds a turn the voice model handled itself (greeting, small talk) to the thread. `question` is "" for a bot-only line. */
  addExchange: (question: string, answer: string) => void;
  /** Recent chat lines, given to the voice session when it starts. */
  recentMessages: () => { role: string; content: string }[];
  /** Shows a one-line notice (start failures, dropped connections). */
  notify: (text: string) => void;
};

/** How often the core is told the time (for the silence and maximum-length limits). */
const TICK_MS = 1_000;

type Resources = {
  audio?: AudioContext;
  mic?: MediaStream;
  live?: LiveConnection;
};

export type VoiceCaption = { who: CaptionSpeaker; text: string };

function startFailureNotice(err: any): string {
  if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
    return "Voice mode needs your microphone. Allow mic access for this site and try again.";
  }
  if (err?.name === "NotFoundError") return "No microphone was found.";
  if (err instanceof VoiceStartError && err.status === 429) return `Voice mode couldn't start: ${err.message}.`;
  return `Voice mode couldn't start: ${err?.message || "please try again"}.`;
}

function endedNotice(reason: string | null): string {
  if (reason === "expired") return "Voice mode ended: the voice session reached its time limit.";
  if (reason === "content") return "Voice mode ended.";
  return "Voice mode stopped: the voice connection dropped.";
}

export function useVoiceMode({ chatbotId, sendMessage, addExchange, recentMessages, notify }: Options) {
  const [status, setStatus] = useState<VoiceStatus>("idle");
  /** Live captions of what is being said right now, in the order they appeared (visitor and/or bot). */
  const [captions, setCaptions] = useState<VoiceCaption[]>([]);
  const [starting, setStarting] = useState(false);

  const state = useRef(idleVoiceState);
  const res = useRef<Resources>({});
  /** Bumped by every start and stop, so a start that is still connecting knows it was cancelled. */
  const session = useRef(0);
  const queue = useRef<VoiceEvent[]>([]);
  const draining = useRef(false);

  // Latest callbacks, so the stable dispatch below never calls a stale closure.
  const latest = useRef({ sendMessage, addExchange, recentMessages, notify });
  latest.current = { sendMessage, addExchange, recentMessages, notify };

  const release = useCallback(() => {
    const { audio, mic, live } = res.current;
    res.current = {};
    live?.close();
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
              // Not sent (plan limit, still connecting...): the core tells the voice it failed.
              if (!sent) dispatch({ type: "replyDone", text: "" });
            });
          return;
        case "appendCommentary":
          res.current.live?.send({
            type: "session.commentary.append",
            delegation_id: command.delegationId,
            content: command.content,
          });
          return;
        case "showCaption": {
          const { who, text } = command;
          setCaptions((prev) =>
            prev.some((c) => c.who === who)
              ? prev.map((c) => (c.who === who ? { who, text } : c))
              : [...prev, { who, text }]
          );
          return;
        }
        case "clearCaption":
          setCaptions((prev) => prev.filter((c) => c.who !== command.who));
          return;
        case "addExchange":
          latest.current.addExchange(command.question, command.answer);
          return;
        case "setStatus":
          setStatus(command.status);
          return;
        case "turnOff":
          setCaptions([]);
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

    // Each piece joins res.current only if this start is still wanted; a start
    // cancelled mid-way closes just what it opened, never a newer session's.
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (cancelled()) return mic.getTracks().forEach((track) => track.stop());
      res.current.mic = mic;

      const live = await openLiveConnection({
        chatbotId,
        history: latest.current.recentMessages(),
        mic,
        audio,
        handlers: {
          onInputTranscript: (delta) => dispatch({ type: "inputTranscript", delta }),
          onOutputTranscript: (delta) => dispatch({ type: "outputTranscript", delta }),
          onDelegation: (id) => dispatch({ type: "delegation", id }),
          onBotAudio: (playing) => dispatch({ type: "botAudio", playing }),
          onEnded: (reason) => {
            if (cancelled()) return;
            console.warn("[voice] session ended:", reason ?? "connection lost");
            dispatch({ type: "stop", notice: endedNotice(reason) });
          },
        },
      });
      if (cancelled()) return live.close();
      res.current.live = live;

      setStarting(false);
      dispatch({ type: "start", nowMs: performance.now() });
    } catch (err: any) {
      if (cancelled()) return; // stop() already cleaned up
      session.current++;
      release();
      setStarting(false);
      latest.current.notify(startFailureNotice(err));
    }
  }, [chatbotId, dispatch, release]);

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

  // The core decides when it has been quiet or running too long; it needs the time.
  const running = status !== "idle";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => dispatch({ type: "tick", nowMs: performance.now() }), TICK_MS);
    return () => clearInterval(timer);
  }, [running, dispatch]);

  // A hidden page (another tab, minimised window, locked phone) turns voice
  // mode off, and cancels a start that is still connecting. In the widget the
  // iframe's document is hidden along with the host page.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return;
      if (state.current.status !== "idle") return dispatch({ type: "visibilityHidden" });
      if (!res.current.audio) return; // voice mode is off
      session.current++;
      release();
      setStarting(false);
      latest.current.notify(HIDDEN_NOTICE);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [dispatch, release]);

  // Leaving the page or chat ends the session and releases the mic.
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
    captions,
    /** Voice mode is on, or turning on. */
    active: starting || status !== "idle",
    start,
    stop,
    /** Sends a typed message while voice mode is on; its answer is spoken. Use only when `running` is true. */
    typedSend: useCallback((text: string) => dispatch({ type: "typedSend", text }), [dispatch]),
    /** Voice mode is running (not off, not still connecting): typed sends go through typedSend. */
    running,
    /** The chat stream finished a reply; `text` is the whole reply shown ("" if it failed). */
    replyDone: useCallback((text: string) => dispatch({ type: "replyDone", text }), [dispatch]),
  };
}
