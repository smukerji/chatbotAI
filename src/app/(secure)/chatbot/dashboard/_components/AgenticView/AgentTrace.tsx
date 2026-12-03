"use client";
import { useState } from "react";
import { ClipboardList, Package, CalendarClock, Users } from "lucide-react";
import "./agentic.css";

export type AgentTraceEntry = { subagent: string; task: string };

const ICONS: Record<string, any> = {
  "knowledge-agent": ClipboardList,
  "commerce-agent": Package,
  "booking-agent": CalendarClock,
  "lead-agent": Users,
};

/** Collapsible chip naming which subagent handled a reply — a direct
 * read-out of the real `trace` field callAgent() returns, nothing invented. */
export default function AgentTrace({
  trace,
  pendingApprovalId,
}: {
  trace: AgentTraceEntry[];
  pendingApprovalId?: string | null;
}) {
  const [open, setOpen] = useState(false);
  if (!trace || trace.length === 0) return null;
  const primary = trace[0];
  const Icon = ICONS[primary.subagent] ?? ClipboardList;

  return (
    <div>
      <div className="a-trace" onClick={() => setOpen((o) => !o)}>
        <span className="a-hop">
          <Icon />
          {primary.subagent}
        </span>
        <span className="a-arrow">&rarr;</span>
        {pendingApprovalId ? "held for approval" : "done"}
      </div>
      {open && (
        <div className="a-trace-detail">
          {trace.map((t, i) => (
            <div className="a-step" key={i}>
              <b>{i + 1}.</b> {t.task || `Delegated to ${t.subagent}.`}
            </div>
          ))}
          {pendingApprovalId && (
            <div className="a-step">
              <b>{trace.length + 1}.</b> Paused for human approval before making the change.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
