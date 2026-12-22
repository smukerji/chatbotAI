import React from "react";
import { Mic } from "lucide-react";

/**
 * The small mic shown on a user message that was spoken in voice mode
 * (spec #104). Rendered from the message's saved `inputMode`, so it shows in
 * the live chat and in conversation history alike.
 */
export default function VoiceInputMarker() {
  return (
    <span
      title="Spoken in voice mode"
      aria-label="Spoken in voice mode"
      role="img"
      style={{ display: "inline-flex", verticalAlign: "-2px", marginRight: 6, opacity: 0.75 }}
    >
      <Mic size={14} strokeWidth={2.25} aria-hidden="true" />
    </span>
  );
}

/** True when a chat message (or its saved history entry) was spoken. */
export const isSpoken = (...entries: any[]) => entries.some((m) => m?.inputMode === "voice");
