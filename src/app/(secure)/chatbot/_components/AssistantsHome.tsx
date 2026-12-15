"use client";
import React, { useEffect, useMemo, useState } from "react";
import { MoreOutlined } from "@ant-design/icons";
import TableLayout from "./TableLayout";
import "./assistants-home.scss";

type Summary = {
  perBot: Record<string, { conversations: number; leads: number; approvals: number; upcomingBookings: number; lastActive: string | null }>;
  totals: {
    conversations: number;
    leads: number;
    leadsThisWeek: number;
    approvals: number;
    upcomingBookings: number;
    nextBooking: { dateTime: string; serviceType?: string } | null;
  };
  series: { day: string; conversations: number }[];
};

const THEMES = ["sky", "peach", "mint", "lav"] as const;
type Filter = "all" | "approval" | "training";

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

function ago(iso?: string | null) {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

function nextBookingNote(dt?: string) {
  if (!dt) return "none booked";
  const d = new Date(dt);
  if (Number.isNaN(d.getTime())) return "next coming up";
  return "next " + d.toLocaleDateString(undefined, { weekday: "short" }) + " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export default function AssistantsHome({
  chatbotData,
  loading,
  voiceCount,
  onVoice,
  onOpen,
  onNew,
  newDisabled,
  listType,
  setListType,
  menu,
}: {
  chatbotData: any[];
  loading: boolean;
  voiceCount: number;
  onVoice: () => void;
  onOpen: (id: string) => void;
  onNew: () => void;
  newDisabled: boolean;
  listType: "grid" | "table";
  setListType: (v: "grid" | "table") => void;
  menu: {
    setChatbotId: (id: string) => void;
    openShare: () => void;
    openRename: () => void;
    openDelete: () => void;
    tableProps: any;
  };
}) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [menuFor, setMenuFor] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/assistants/summary", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live) return;
        if (d && !d.error) setSummary(d);
        else setSummaryFailed(true);
      })
      .catch(() => live && setSummaryFailed(true));
    return () => {
      live = false;
    };
  }, [chatbotData?.length]);

  useEffect(() => {
    if (!menuFor) return;
    const close = () => setMenuFor(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [menuFor]);

  const bots = chatbotData || [];
  const stats = (id: string) => summary?.perBot?.[id];
  const trained = (b: any) => !!b.lastTrained;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bots.filter((b: any) => {
      if (q && !String(b.name || "").toLowerCase().includes(q)) return false;
      if (filter === "approval") return (stats(b.id)?.approvals || 0) > 0;
      if (filter === "training") return !trained(b);
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bots, filter, query, summary]);

  const t = summary?.totals;
  const series = summary?.series || [];
  const max = Math.max(1, ...series.map((s) => s.conversations));
  const half = Math.floor(series.length / 2);
  const firstHalf = series.slice(0, half).reduce((a, s) => a + s.conversations, 0);
  const secondHalf = series.slice(series.length - half).reduce((a, s) => a + s.conversations, 0);
  const trend = firstHalf > 0 ? Math.round(((secondHalf - firstHalf) / firstHalf) * 100) : null;

  const sentence = t
    ? [
        `${t.leadsThisWeek} new lead${t.leadsThisWeek === 1 ? "" : "s"} this week`,
        `${t.upcomingBookings} upcoming booking${t.upcomingBookings === 1 ? "" : "s"}`,
        t.approvals ? `${t.approvals} waiting for your OK` : "nothing waiting for your OK",
      ].join(", ") + "."
    : summaryFailed
      ? "Open an assistant to see its chats, leads and bookings."
      : "Loading your numbers…";

  const pick = (id: string, fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    setMenuFor(null);
    menu.setChatbotId(id);
    fn();
  };

  return (
    <div className="ah">
      {/* ---------------- hero ---------------- */}
      <section className="ah-hero">
        <div className="ah-hero__text">
          <span className="ah-hero__live">
            <span className="ah-hero__dot" />
            {loading ? "Loading assistants…" : `${bots.length} assistant${bots.length === 1 ? "" : "s"} live`}
          </span>
          <h1 className="ah-hero__title">
            {greeting()}!{" "}
            {t && t.conversations > 0 ? (
              <>
                Your AI team handled <span>{t.conversations} conversation{t.conversations === 1 ? "" : "s"}</span> this week
              </>
            ) : (
              <>Your AI team is ready for its first customers</>
            )}
          </h1>
          <p className="ah-hero__sub">{sentence}</p>
          <div className="ah-hero__actions">
            <button className="ah-btn ah-btn--white" onClick={onNew} disabled={newDisabled}>
              + New assistant
            </button>
            {t && t.approvals > 0 && bots.find((b: any) => (stats(b.id)?.approvals || 0) > 0) ? (
              <button
                className="ah-btn ah-btn--glass"
                onClick={() => onOpen(bots.find((b: any) => (stats(b.id)?.approvals || 0) > 0).id)}
              >
                Review approvals <span className="ah-badge">{t.approvals}</span>
              </button>
            ) : null}
          </div>
        </div>
        <div className="ah-hero__stats">
          <div className="ah-stat">
            <div className="ah-stat__label">Leads</div>
            <div className="ah-stat__value">{t ? t.leads : "–"}</div>
            <div className="ah-stat__note">{t ? `+${t.leadsThisWeek} this week` : " "}</div>
          </div>
          <div className="ah-stat">
            <div className="ah-stat__label">Bookings</div>
            <div className="ah-stat__value">{t ? t.upcomingBookings : "–"}</div>
            <div className="ah-stat__note">{t ? nextBookingNote(t.nextBooking?.dateTime) : " "}</div>
          </div>
          <div className="ah-stat">
            <div className="ah-stat__label">To approve</div>
            <div className="ah-stat__value">{t ? t.approvals : "–"}</div>
            <div className="ah-stat__note">{t ? (t.approvals ? "needs you" : "all clear") : " "}</div>
          </div>
          <div className="ah-chart">
            <div className="ah-chart__head">
              <span>Conversations · last 7 days</span>
              {trend !== null ? (
                <span className={trend >= 0 ? "ah-up" : "ah-down"}>
                  {trend >= 0 ? "↑" : "↓"} {Math.abs(trend)}%
                </span>
              ) : null}
            </div>
            <div className="ah-chart__bars">
              {(series.length ? series : Array.from({ length: 7 }, () => ({ day: "", conversations: 0 }))).map((s, i, arr) => (
                <span
                  key={i}
                  title={s.day ? `${s.day}: ${s.conversations}` : undefined}
                  className={i === arr.length - 1 ? "is-today" : i >= arr.length - 3 ? "is-recent" : ""}
                  style={{ height: `${Math.max(6, (s.conversations / max) * 100)}%` }}
                />
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ---------------- toolbar ---------------- */}
      <div className="ah-bar">
        <div className="ah-bar__left">
          <div className="ah-seg">
            <button className="is-on">Chatbots · {bots.length}</button>
            <button onClick={onVoice}>Voicebots · {voiceCount}</button>
          </div>
          <div className="ah-filters">
            {(
              [
                ["all", "All"],
                ["approval", "Needs approval"],
                ["training", "Needs training"],
              ] as [Filter, string][]
            ).map(([k, label]) => (
              <button key={k} className={filter === k ? "is-on" : ""} onClick={() => setFilter(k)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="ah-bar__right">
          <label className="ah-search">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#7a7168" strokeWidth="2" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input placeholder="Search assistants" aria-label="Search assistants" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <div className="ah-seg ah-seg--icons">
            <button aria-label="Grid view" className={listType === "grid" ? "is-on" : ""} onClick={() => setListType("grid")}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="7" height="7" rx="2" /><rect x="14" y="3" width="7" height="7" rx="2" /><rect x="3" y="14" width="7" height="7" rx="2" /><rect x="14" y="14" width="7" height="7" rx="2" /></svg>
            </button>
            <button aria-label="List view" className={listType === "table" ? "is-on" : ""} onClick={() => setListType("table")}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></svg>
            </button>
          </div>
        </div>
      </div>

      {/* ---------------- list ---------------- */}
      {listType === "table" ? (
        <TableLayout {...menu.tableProps} chatbotData={filtered} />
      ) : (
        <section className="ah-grid" aria-label="Chatbots">
          {filtered.map((b: any, i: number) => {
            const s = stats(b.id);
            const theme = THEMES[i % THEMES.length];
            const isTrained = trained(b);
            const last = ago(s?.lastActive) || ago(b.lastUsed) || "no chats yet";
            return (
              <div
                key={b.id}
                role="link"
                tabIndex={0}
                className={`ah-card ah-card--${theme}`}
                onClick={() => onOpen(b.id)}
                onKeyDown={(e) => e.key === "Enter" && onOpen(b.id)}
              >
                <div className="ah-card__top">
                  <span className="ah-card__bg" aria-hidden="true"></span>
                  <div className="ah-card__tags">
                    {s && s.approvals > 0 ? <span className="ah-tag ah-tag--accent">{s.approvals} to approve</span> : null}
                    <button
                      className="ah-card__more"
                      aria-label={`More actions for ${b.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuFor(menuFor === b.id ? null : b.id);
                      }}
                    >
                      <MoreOutlined />
                    </button>
                  </div>
                  {menuFor === b.id ? (
                    <div className="ah-menu" onClick={(e) => e.stopPropagation()}>
                      <button onClick={pick(b.id, menu.openShare)}>Share</button>
                      <button onClick={pick(b.id, menu.openRename)}>Rename</button>
                      <button className="is-danger" onClick={pick(b.id, menu.openDelete)}>Delete</button>
                    </div>
                  ) : null}
                  <span className="ah-card__avatar" aria-hidden="true">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="8" width="16" height="12" rx="3" /><path d="M12 4v4M9.5 13.5v1M14.5 13.5v1M9.5 17h5M2 13v3M22 13v3" /><circle cx="12" cy="3.5" r="1" /></svg>
                  </span>
                </div>
                <div className="ah-card__body">
                  <div>
                    <div className="ah-card__name">{b.name}</div>
                    <div className="ah-card__status">
                      <span className={isTrained ? "ah-dot ah-dot--ok" : "ah-dot ah-dot--warn"} />
                      {isTrained ? "Trained" : "Needs training"} · {last}
                    </div>
                  </div>
                  <div className="ah-card__nums">
                    <div><b>{s ? s.conversations : "–"}</b><span>Chats · 7d</span></div>
                    <div><b>{s ? s.leads : "–"}</b><span>Leads</span></div>
                    <div><b>{s ? s.upcomingBookings : "–"}</b><span>Bookings</span></div>
                  </div>
                  <div className="ah-card__foot">
                    <span className="ah-chip">Website</span>
                    <span className="ah-card__open">Open →</span>
                  </div>
                </div>
              </div>
            );
          })}

          {!loading ? (
            <button className="ah-create" onClick={onNew} disabled={newDisabled}>
              <span className="ah-create__plus">+</span>
              <span className="ah-create__title">Create a new assistant</span>
              <span className="ah-create__sub">Name it, pick your business, done. Takes a minute.</span>
            </button>
          ) : null}
        </section>
      )}

      {!loading && bots.length > 0 && filtered.length === 0 ? (
        <p className="ah-empty">
          No assistants match.{" "}
          <button className="ah-link" onClick={() => { setFilter("all"); setQuery(""); }}>Show all</button>
        </p>
      ) : null}
      {loading ? <p className="ah-empty">Loading your assistants…</p> : null}
    </div>
  );
}
