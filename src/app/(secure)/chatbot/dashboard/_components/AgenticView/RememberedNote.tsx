"use client";
import { BookmarkCheck } from "lucide-react";
import "./agentic.css";

/** Plain readout of what lead-agent just saved, derived from the real trace
 * entry's task text. Undo has no safe real inverse yet (would need to know
 * the lead doc's prior field values) — left as a visible TODO rather than
 * faked as working. */
export default function RememberedNote({ fact }: { fact: string }) {
  return (
    <div className="a-remembered">
      <BookmarkCheck />
      Remembered: <b>{fact}</b>
      <span className="a-undo" title="Not wired yet — needs the lead's prior values to invert safely">
        Undo
      </span>
    </div>
  );
}
