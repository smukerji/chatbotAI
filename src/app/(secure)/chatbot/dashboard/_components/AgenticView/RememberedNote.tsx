"use client";
import { useState } from "react";
import { BookmarkCheck } from "lucide-react";
import "./agentic.css";

type UndoState = "idle" | "working" | "undone" | "error";

/** Readout of what lead-agent just saved, with a real Undo: the lead tool logs
 * each save's before/after values (agent_lead_changes), and the undo route
 * restores them — refusing if the lead has changed again since. */
export default function RememberedNote({
  fact,
  changeId,
}: {
  fact: string;
  changeId?: string | null;
}) {
  const [state, setState] = useState<UndoState>("idle");
  const [error, setError] = useState("");

  const undo = async () => {
    if (!changeId || state === "working" || state === "undone") return;
    setState("working");
    setError("");
    try {
      const res = await fetch("/api/agents/lead-changes/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changeId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json?.error || "Couldn't undo this change.");
        setState("error");
        return;
      }
      setState("undone");
    } catch {
      setError("Couldn't reach the server. Try again.");
      setState("error");
    }
  };

  return (
    <div className="a-remembered">
      <BookmarkCheck />
      {state === "undone" ? (
        <span>
          Undone: <b>{fact}</b>
        </span>
      ) : (
        <span>
          Remembered: <b>{fact}</b>
        </span>
      )}
      {changeId && state !== "undone" && (
        <button
          type="button"
          className="a-undo"
          onClick={undo}
          disabled={state === "working"}
          aria-label="Undo this saved contact change"
        >
          {state === "working" ? "Undoing…" : "Undo"}
        </button>
      )}
      {state === "error" && (
        <span className="a-undo-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
