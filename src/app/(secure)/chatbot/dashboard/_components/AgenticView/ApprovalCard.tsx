"use client";
import { useState } from "react";
import { CalendarClock } from "lucide-react";
import "./agentic.css";

export type PendingApproval = {
  _id: string;
  // Persisted shape, straight from LangGraph's interrupt value (see
  // src/agents/index.ts persistPendingApproval) — one or more requested
  // actions, not a single flat {name, args, description}.
  request: {
    actionRequests?: { name?: string; args?: Record<string, any>; description?: string }[];
    name?: string;
    args?: Record<string, any>;
    description?: string;
  };
};

export type ResolveResult = { text: string; trace: any[]; pendingApprovalId?: string };

/** One real pending booking approval, wired to the actual
 * /api/agents/pending/decide route — not a visual stub. */
export default function ApprovalCard({
  approval,
  onResolved,
}: {
  approval: PendingApproval;
  onResolved: (approvalId: string, outcome: "approved" | "rejected", result?: ResolveResult) => void;
}) {
  const [loading, setLoading] = useState<"approve" | "reject" | null>(null);
  const [resolved, setResolved] = useState<"approved" | "rejected" | null>(null);

  const decide = async (decision: "approve" | "reject") => {
    setLoading(decision);
    try {
      const res = await fetch("/api/agents/pending/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId: approval._id, decision }),
      });
      if (res.ok) {
        const result: ResolveResult = await res.json();
        const outcome = decision === "approve" ? "approved" : "rejected";
        setResolved(outcome);
        onResolved(approval._id, outcome, result);
      }
    } finally {
      setLoading(null);
    }
  };

  // The real interrupt payload holds one or more requested actions under
  // actionRequests — fall back to a flat shape only for safety.
  const actionRequest = approval.request?.actionRequests?.[0] ?? approval.request;
  const toolName = actionRequest?.name ?? "booking-agent";
  const args = actionRequest?.args ?? {};
  const description =
    actionRequest?.description ||
    `${toolName}(${Object.entries(args).map(([k, v]) => `${k}: ${v}`).join(", ")})`;

  if (resolved) {
    return (
      <div className="a-approval-card">
        <div className="a-approval-resolved">
          {resolved === "approved" ? <b>Approved</b> : <b>Rejected</b>} &mdash; {description}
        </div>
      </div>
    );
  }

  return (
    <div className="a-approval-card">
      <div className="a-head">
        <CalendarClock />
        {toolName} wants to:{" "}
        <b style={{ color: "var(--a-ink)", fontWeight: 600 }}>{description}</b>
      </div>
      <div className="a-row">
        <button className="a-approve" disabled={loading !== null} onClick={() => decide("approve")}>
          {loading === "approve" ? "Doing it…" : "Do it"}
        </button>
        <button className="a-reject" disabled={loading !== null} onClick={() => decide("reject")}>
          {loading === "reject" ? "…" : "Don’t"}
        </button>
      </div>
    </div>
  );
}
