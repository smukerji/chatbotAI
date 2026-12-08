"use client";
import { useEffect, useState, useCallback } from "react";
import { Empty } from "antd";
import TrLoader from "@/app/_components/TrLoader";

interface Lead {
  date?: string;
  name?: string;
  email?: string;
  number?: string;
}

/** Card-style Leads panel for the agentic view. Reuses the same real
 * data source Leads.tsx already fetches from (chatbot/api/lead) rather
 * than reimplementing data-fetching — only the presentation differs. */
export default function AgenticLeadsPanel({ chatbotId }: { chatbotId: string }) {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [filter, setFilter] = useState<"today" | "last-7-day" | "last-month">("today");
  const [loading, setLoading] = useState(false);

  const fetchLeads = useCallback(async (which: typeof filter) => {
    setLoading(true);
    try {
      const today = new Date().toLocaleDateString("en-CA");
      const start = new Date();
      if (which === "last-7-day") start.setDate(start.getDate() - 7);
      if (which === "last-month") start.setMonth(start.getMonth() - 1);
      const startDate = which === "today" ? today : start.toLocaleDateString("en-CA");

      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/lead?count=false&chatbotId=${chatbotId}&page=1&pageSize=50&startDate=${startDate}&endDate=${today}`
      );
      const data = await res.json();
      setLeads(data?.leads ?? []);
    } catch {
      setLeads([]);
    } finally {
      setLoading(false);
    }
  }, [chatbotId]);

  useEffect(() => {
    fetchLeads(filter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, chatbotId]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="a-filter-row">
        {(["today", "last-7-day", "last-month"] as const).map((f) => (
          <span
            key={f}
            className={`a-filter-chip${filter === f ? " a-active" : ""}`}
            onClick={() => setFilter(f)}
          >
            {f === "today" ? "Today" : f === "last-7-day" ? "Last 7 days" : "Last month"}
          </span>
        ))}
      </div>

      {loading && <TrLoader label="Loading leads…" />}

      {!loading && leads.length === 0 && (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="No leads in this range yet."
          style={{ marginTop: 32 }}
        />
      )}

      {!loading && leads.map((lead, i) => {
        const name = lead.name || "(no name given)";
        const initials = name
          .split(" ")
          .map((part) => part[0])
          .filter(Boolean)
          .slice(0, 2)
          .join("")
          .toUpperCase() || "?";
        return (
          <div className="a-lead-card" key={i}>
            <div className="a-top">
              <span className="a-avatar">{initials}</span>
              <span className="a-who">{name}</span>
              {lead.date && <span className="a-when">{lead.date}</span>}
            </div>
            {lead.email && (
              <div className="a-field">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                  <path d="M3 6h18v12H3z" />
                  <path d="m3 7 9 6 9-6" />
                </svg>
                {lead.email}
              </div>
            )}
            {lead.number && (
              <div className="a-field">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                  <path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11 11 0 0 0 3.4.55 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1 11 11 0 0 0 .55 3.4 1 1 0 0 1-.25 1z" />
                </svg>
                {lead.number}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
