"use client";
import { useState } from "react";
import {
  ClipboardList,
  Package,
  CalendarClock,
  Users,
  Wrench,
  CheckCircle2,
  XCircle,
  PauseCircle,
  ChevronDown,
} from "lucide-react";
import "./agentic.css";

export type AgentTraceEntry = { subagent: string; task: string };
/** `agent`: which agent ran the tool (engine turns only, e.g. "booking-agent"). */
export type AgentStep = { tool: string; ok: boolean; ms: number; note?: string; agent?: string; rows?: string[]; parallel?: boolean };

const ICONS: Record<string, any> = {
  "knowledge-agent": ClipboardList,
  "commerce-agent": Package,
  "booking-agent": CalendarClock,
  "lead-agent": Users,
  "customer-agent": Users,
};

export const HELPER_LABEL: Record<string, string> = {
  "knowledge-agent": "Knowledge agent",
  "commerce-agent": "Products agent",
  "booking-agent": "Booking agent",
  "lead-agent": "Contacts agent",
  "customer-agent": "Contacts agent",
  coordinator: "Main agent",
};

export const TOOL_LABEL: Record<string, string> = {
  find_open_slots: "Checked calendar for open slots",
  get_booking: "Looked up a booking",
  create_booking: "Created a booking",
  update_booking: "Changed a booking",
  delete_booking: "Cancelled a booking",
  save_lead: "Saved contact details",
  get_lead: "Read contact details",
  search_knowledge_base: "Searched this business's knowledge base",
  knowledge_graph: "Checked the knowledge graph",
  search_web: "Checked the business's website",
  find_product: "Looked up a product",
  get_products: "Listed products",
  get_customer_orders: "Looked up the customer's orders",
};

const secs = (ms?: number | null) => (ms == null ? "" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** What the agent actually did for this reply — every entry is read straight
 * from callAgent()'s result (helpers delegated to, real tool calls with their
 * timing and outcome). Nothing here is invented by the UI. */
export default function AgentTrace({
  trace,
  pendingApprovalId,
  steps = [],
  ms = null,
  defaultOpen = false,
}: {
  trace: AgentTraceEntry[];
  pendingApprovalId?: string | null;
  steps?: AgentStep[];
  ms?: number | null;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if ((!trace || trace.length === 0) && steps.length === 0) return null;
  const primary = trace[0];
  const Icon = (primary && ICONS[primary.subagent]) ?? ClipboardList;
  const helpers = Array.from(new Set(trace.map((t) => HELPER_LABEL[t.subagent] ?? t.subagent)));

  return (
    <div>
      <button type="button" className="a-trace" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="a-hop">
          <Icon />
          {helpers.join(" + ") || "Main agent"}
        </span>
        {steps.length > 0 && (
          <span className="a-trace-meta">
            <Wrench /> {steps.length} tool call{steps.length === 1 ? "" : "s"}
          </span>
        )}
        {ms != null && <span className="a-trace-meta">{secs(ms)}</span>}
        <span className="a-arrow">&rarr;</span>
        {pendingApprovalId ? "held for approval" : "done"}
        <ChevronDown className={`a-chev${open ? " is-open" : ""}`} />
      </button>
      {open && (
        <ol className="a-timeline">
          <li className="a-tl-item">
            <span className="a-tl-dot is-main" />
            <div>
              <b>Main agent</b> read the message and decided who should handle it.
            </div>
          </li>
          {trace.map((t, i) => (
            <li className="a-tl-item" key={`t${i}`}>
              <span className="a-tl-dot" />
              <div>
                <b>{HELPER_LABEL[t.subagent] ?? t.subagent}</b> was given: <i>{t.task || "—"}</i>
              </div>
            </li>
          ))}
          {steps.map((s, i) => {
            const paused = s.note === "waiting for approval";
            const StatusIcon = paused ? PauseCircle : s.ok ? CheckCircle2 : XCircle;
            return (
              <li className="a-tl-item" key={`s${i}`}>
                <StatusIcon className={`a-tl-status ${paused ? "is-paused" : s.ok ? "is-ok" : "is-bad"}`} />
                <div>
                  {TOOL_LABEL[s.tool] ?? s.tool} <code className="a-tl-code">{s.tool}</code>
                  <span className="a-tl-time">{s.parallel ? "alongside the search" : secs(s.ms)}</span>
                  {s.agent && <span className="a-tl-by">by {HELPER_LABEL[s.agent] ?? s.agent}</span>}
                  {s.note && <div className={`a-tl-note${s.tool === "knowledge_graph" ? " is-graph" : ""}`}>{s.note}</div>}
                  {s.rows && s.rows.length > 0 && (
                    <ul className="a-tl-rows">
                      {s.rows.map((r, j) => (
                        <li key={j}>{r}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </li>
            );
          })}
          {pendingApprovalId && (
            <li className="a-tl-item">
              <PauseCircle className="a-tl-status is-paused" />
              <div>Paused — nothing is changed until you approve.</div>
            </li>
          )}
        </ol>
      )}
    </div>
  );
}
