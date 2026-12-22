"use client";

import { useEffect, useState, type CSSProperties } from "react";
import Image, { type StaticImageData } from "next/image";
import { ChevronDown, MessageSquareText, Mic, MicOff, PhoneOff } from "lucide-react";
import type { VoiceCaption } from "@/voice/browser/useVoiceMode";
import "./voice-call.scss";

/**
 * Voice mode (spec #104) shown as a phone call: the bot's picture with rings
 * that follow what the voice is doing, its name, the call timer, a live
 * caption, and Mute / Chat / End. "Chat" shrinks the call to a pill over the
 * thread, so the visitor can read or type while the call goes on.
 */

type Status = "idle" | "listening" | "thinking" | "speaking";

type Props = {
  botName: string;
  avatar: string | StaticImageData;
  /** The call's accent colour (the bot's message colour). */
  accent?: string;
  status: Status;
  starting: boolean;
  running: boolean;
  captions: VoiceCaption[];
  muted: boolean;
  onMute: (muted: boolean) => void;
  onEnd: () => void;
};

const STATUS_LABEL: Record<Status, string> = {
  idle: "",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
};

/** mm:ss, or h:mm:ss past an hour. */
function clock(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${h ? `${h}:` : ""}${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** Seconds since the call connected; 0 before. */
function useCallSeconds(running: boolean): number {
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return setStartedAt(null);
    const begun = Date.now();
    setStartedAt(begun);
    setNow(begun);
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return startedAt === null ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
}

export default function VoiceCall({
  botName,
  avatar,
  accent,
  status,
  starting,
  running,
  captions,
  muted,
  onMute,
  onEnd,
}: Props) {
  const [minimized, setMinimized] = useState(false);
  const seconds = useCallSeconds(running);

  // Each call opens full screen.
  useEffect(() => {
    if (starting) setMinimized(false);
  }, [starting]);

  const phase = starting ? "calling" : status;
  const stateLabel = starting ? "Calling…" : muted ? "You're muted" : STATUS_LABEL[status];
  const style = accent ? ({ "--call-accent": accent } as CSSProperties) : undefined;

  // The newest line being said right now: the bot's, or else the visitor's.
  const caption = captions.find((c) => c.who === "bot") ?? captions.find((c) => c.who === "visitor");

  const endButton = (compact: boolean) => (
    <button
      type="button"
      className={`call-btn call-btn--end${compact ? " call-btn--small" : ""}`}
      aria-label={starting ? "Cancel call" : "End call"}
      title={starting ? "Cancel call" : "End call"}
      onClick={onEnd}
    >
      <PhoneOff size={compact ? 16 : 24} aria-hidden="true" />
    </button>
  );

  if (minimized) {
    return (
      <div className="voice-call-pill" data-phase={phase} style={style} role="region" aria-label={`Voice call with ${botName}`}>
        <button type="button" className="voice-call-pill__return" onClick={() => setMinimized(false)} title="Return to call">
          <span className="voice-call-pill__dot" aria-hidden="true" />
          <span className="voice-call-pill__time">{running ? clock(seconds) : "Calling…"}</span>
          <span className="voice-call-pill__state" aria-live="polite">
            {running ? stateLabel : ""}
          </span>
          <span className="voice-call-pill__hint">Return to call</span>
        </button>
        {endButton(true)}
      </div>
    );
  }

  return (
    <div
      className="voice-call"
      data-phase={phase}
      data-muted={muted || undefined}
      style={style}
      role="region"
      aria-label={`Voice call with ${botName}`}
    >
      <div className="voice-call__top">
        <button
          type="button"
          className="voice-call__minimize"
          onClick={() => setMinimized(true)}
          aria-label="Show the chat"
          title="Show the chat"
        >
          <ChevronDown size={20} aria-hidden="true" />
        </button>
        <span className="voice-call__kind">Voice call</span>
        <span className="voice-call__top-spacer" />
      </div>

      <div className="voice-call__who">
        <div className="voice-call__avatar">
          <span className="voice-call__ring" aria-hidden="true" />
          <span className="voice-call__ring" aria-hidden="true" />
          <span className="voice-call__ring" aria-hidden="true" />
          <span className="voice-call__arc" aria-hidden="true" />
          <Image src={avatar} alt="" width={112} height={112} className="voice-call__photo" />
        </div>
        <h2 className="voice-call__name">{botName}</h2>
        <p className="voice-call__meta">
          {running && <span className="voice-call__time">{clock(seconds)}</span>}
          <span className="voice-call__state" role="status" aria-live="polite">
            {stateLabel}
          </span>
        </p>
      </div>

      <div className="voice-call__caption" aria-hidden={!caption}>
        {caption ? (
          <p key={caption.who} className={`voice-call__line voice-call__line--${caption.who}`}>
            {caption.who === "visitor" && <span className="voice-call__speaker">You</span>}
            {caption.text}
          </p>
        ) : (
          running &&
          status === "listening" && (
            <p className="voice-call__hint">{muted ? "Unmute to talk" : "Go ahead, I'm listening. You can interrupt any time."}</p>
          )
        )}
      </div>

      <div className="voice-call__controls">
        <div className="voice-call__control">
          <button
            type="button"
            className="call-btn call-btn--toggle"
            aria-pressed={muted}
            aria-label={muted ? "Unmute" : "Mute"}
            title={muted ? "Unmute" : "Mute"}
            onClick={() => onMute(!muted)}
            disabled={!running}
          >
            {muted ? <MicOff size={24} aria-hidden="true" /> : <Mic size={24} aria-hidden="true" />}
          </button>
          <span aria-hidden="true">{muted ? "Unmute" : "Mute"}</span>
        </div>
        <div className="voice-call__control">
          {endButton(false)}
          <span aria-hidden="true">{starting ? "Cancel" : "End"}</span>
        </div>
        <div className="voice-call__control">
          <button
            type="button"
            className="call-btn"
            aria-label="Show the chat"
            title="Show the chat (the call keeps going)"
            onClick={() => setMinimized(true)}
          >
            <MessageSquareText size={24} aria-hidden="true" />
          </button>
          <span aria-hidden="true">Chat</span>
        </div>
      </div>
    </div>
  );
}
