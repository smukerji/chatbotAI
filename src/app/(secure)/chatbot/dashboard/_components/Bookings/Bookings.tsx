"use client";
import React, { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useCookies } from "react-cookie";
import { Popconfirm, Spin, message } from "antd";
import { ChatbotSettingContext } from "../../../../../_helpers/client/Context/ChatbotSettingContext";
import "./bookings.scss";

interface Booking {
  _id: string;
  bookingId: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  serviceType: string;
  dateTime: string;
  timezone: string;
  notes: string | null;
  status: "confirmed" | "rescheduled" | "cancelled";
  createdAt: string;
}

/** A booking change the agent proposed and is waiting for the owner's OK. */
interface Waiting {
  approvalId: string;
  kind: "create" | "update" | "delete";
  dateTime: string | null;
  serviceType: string;
  customer: string;
  contact: string;
  channel: string | null;
  description: string;
}

type Filter = "all" | "waiting" | "confirmed" | "cancelled";
type Row =
  | { type: "booking"; at: Date | null; b: Booking }
  | { type: "waiting"; at: Date | null; w: Waiting };

const BOOKING_TOOLS: Record<string, Waiting["kind"]> = {
  create_booking: "create",
  update_booking: "update",
  delete_booking: "delete",
};
const WEEKDAYS = ["M", "T", "W", "T", "F", "S", "S"];

const parse = (s?: string | null) => {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const timeOf = (d: Date | null) =>
  d ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "—";
const dayLabel = (d: Date) => d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

export default function Bookings({ chatbotId }: { chatbotId: string }) {
  const [cookies] = useCookies(["userId"]);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [when, setWhen] = useState<"upcoming" | "past">("upcoming");
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  const [pickedLabel, setPickedLabel] = useState("");
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [deciding, setDeciding] = useState<string | null>(null);
  const [calendarConnected, setCalendarConnected] = useState<boolean | null>(null);
  const [connectingCalendar, setConnectingCalendar] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();

  const settingCtx: any = useContext(ChatbotSettingContext);
  const settings = settingCtx?.chatbotSettings;
  const [approvalRequired, setApprovalRequired] = useState<boolean>(settings?.bookingApprovalRequired !== false);
  const [savingApproval, setSavingApproval] = useState(false);
  useEffect(() => {
    setApprovalRequired(settings?.bookingApprovalRequired !== false);
  }, [settings?.bookingApprovalRequired]);

  const fetchCalendarStatus = useCallback(async () => {
    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/integrations/google-calendar/status?chatbotId=${chatbotId}`
      );
      const data = await res.json();
      setCalendarConnected(!!data.connected);
    } catch {
      setCalendarConnected(false);
    }
  }, [chatbotId]);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    try {
      const [bRes, pRes] = await Promise.all([
        fetch(
          `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/integrations/google-calendar/bookings?chatbotId=${chatbotId}&userId=${cookies.userId}`
        ),
        fetch(`/api/agents/pending?chatbotId=${chatbotId}&status=pending`),
      ]);
      const bData = await bRes.json().catch(() => ({}));
      setBookings(bData.bookings ?? []);
      const pData = pRes.ok ? await pRes.json().catch(() => ({})) : {};
      const items: Waiting[] = [];
      for (const it of pData.items ?? []) {
        const req = it.request?.actionRequests?.[0] ?? it.request;
        const kind = BOOKING_TOOLS[req?.name];
        if (!kind) continue;
        const a = req?.args ?? {};
        items.push({
          approvalId: String(it._id),
          kind,
          dateTime: a.dateTime ?? a.newDateTime ?? null,
          serviceType: a.serviceType || (kind === "delete" ? "Cancel a booking" : kind === "update" ? "Move a booking" : "New booking"),
          customer: a.customerName || a.customerEmail || "Customer",
          contact: [a.customerEmail, a.customerPhone].filter(Boolean).join(" · "),
          channel: it.channel ?? null,
          description: req?.description || "",
        });
      }
      setWaiting(items);
    } catch {
      messageApi.error("Couldn't load bookings");
    } finally {
      setLoading(false);
    }
  }, [chatbotId, cookies.userId, messageApi]);

  useEffect(() => {
    fetchCalendarStatus();
    fetchAll();
    // OAuth callback lands back here with gcalSuccess / gcalError
    const params = new URLSearchParams(window.location.search);
    if (params.get("gcalSuccess")) {
      messageApi.success("Google Calendar connected.");
      params.delete("gcalSuccess");
      window.history.replaceState({}, "", `${window.location.pathname}?${params}`);
      fetchCalendarStatus();
    }
    if (params.get("gcalError")) {
      messageApi.error(`Google Calendar connection failed: ${params.get("gcalError")}`);
      params.delete("gcalError");
      window.history.replaceState({}, "", `${window.location.pathname}?${params}`);
    }
  }, [fetchCalendarStatus, fetchAll, messageApi]);

  const connectCalendar = () => {
    setConnectingCalendar(true);
    window.location.href = `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/integrations/google-calendar/auth?chatbotId=${chatbotId}&userId=${cookies.userId}`;
  };

  const disconnectCalendar = async () => {
    try {
      await fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}api/integrations/google-calendar/status?chatbotId=${chatbotId}`, {
        method: "DELETE",
      });
      setCalendarConnected(false);
      messageApi.success("Google Calendar disconnected.");
    } catch {
      messageApi.error("Couldn't disconnect Google Calendar.");
    }
  };

  const decide = async (w: Waiting, decision: "approve" | "reject") => {
    setDeciding(w.approvalId + decision);
    try {
      const res = await fetch("/api/agents/pending/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId: w.approvalId, decision }),
      });
      if (!res.ok) throw new Error(String(res.status));
      messageApi.success(decision === "approve" ? "Approved. The customer will be told." : "Declined. The customer will be told.");
      await fetchAll();
    } catch {
      messageApi.error("Couldn't save your decision. Try again.");
    } finally {
      setDeciding(null);
    }
  };

  const saveApproval = async (next: boolean) => {
    const prev = approvalRequired;
    setApprovalRequired(next);
    setSavingApproval(true);
    try {
      const res = await fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/setting/api`, {
        method: "PUT",
        body: JSON.stringify({ chatbotId, userId: cookies?.userId, bookingApprovalRequired: next }),
      });
      if (!res.ok) throw new Error(String(res.status));
      messageApi.success(next ? "Bookings will wait for your OK." : "Bookings will be made straight away.");
      settingCtx?.loadData?.({ ...settings, bookingApprovalRequired: next });
    } catch {
      setApprovalRequired(prev);
      messageApi.error("Couldn't save the setting");
    } finally {
      setSavingApproval(false);
    }
  };

  /* ---------- derived lists ---------- */
  const now = new Date();
  const counts = {
    all: bookings.length + waiting.length,
    waiting: waiting.length,
    confirmed: bookings.filter((b) => b.status !== "cancelled").length,
    cancelled: bookings.filter((b) => b.status === "cancelled").length,
  };

  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    if (filter === "all" || filter === "waiting") waiting.forEach((w) => out.push({ type: "waiting", at: parse(w.dateTime), w }));
    if (filter !== "waiting")
      bookings.forEach((b) => {
        if (filter === "confirmed" && b.status === "cancelled") return;
        if (filter === "cancelled" && b.status !== "cancelled") return;
        out.push({ type: "booking", at: parse(b.dateTime), b });
      });
    return out;
  }, [bookings, waiting, filter]);

  const visible = rows.filter((r) => {
    if (pickedDay) return r.at && dayKey(r.at) === pickedDay;
    if (r.type === "waiting") return true; // always show what needs you
    if (!r.at) return when === "upcoming";
    return when === "upcoming" ? r.at >= new Date(now.getFullYear(), now.getMonth(), now.getDate()) : r.at < now;
  });
  visible.sort((a, b) => {
    const ta = a.at?.getTime() ?? Infinity;
    const tb = b.at?.getTime() ?? Infinity;
    return when === "past" && !pickedDay ? tb - ta : ta - tb;
  });

  const groups: { label: string; rows: Row[] }[] = [];
  for (const r of visible) {
    const label = r.at ? dayLabel(r.at) : "Date to confirm";
    const g = groups[groups.length - 1];
    if (g && g.label === label) g.rows.push(r);
    else groups.push({ label, rows: [r] });
  }

  /* ---------- month calendar ---------- */
  const busy: Record<string, "booked" | "waiting"> = {};
  bookings.forEach((b) => {
    const d = parse(b.dateTime);
    if (d && b.status !== "cancelled") busy[dayKey(d)] = busy[dayKey(d)] || "booked";
  });
  waiting.forEach((w) => {
    const d = parse(w.dateTime);
    if (d) busy[dayKey(d)] = "waiting";
  });
  const firstWeekday = (month.getDay() + 6) % 7; // Monday first
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells = Array.from({ length: Math.ceil((firstWeekday + daysInMonth) / 7) * 7 }, (_, i) => {
    const n = i - firstWeekday + 1;
    return n >= 1 && n <= daysInMonth ? new Date(month.getFullYear(), month.getMonth(), n) : null;
  });
  const todayKey = dayKey(now);

  const statusTag = (b: Booking) =>
    b.status === "cancelled" ? (
      <span className="bk-tag bk-tag--no">Cancelled</span>
    ) : b.status === "rescheduled" ? (
      <span className="bk-tag bk-tag--moved">Rescheduled</span>
    ) : (
      <span className="bk-tag bk-tag--ok">Confirmed</span>
    );

  return (
    <div className="bk">
      {contextHolder}

      {/* ---------- calendar connection ---------- */}
      <section className={`bk-cal ${calendarConnected ? "is-on" : ""}`}>
        <span className="bk-cal__date" aria-hidden="true">
          <span>{now.toLocaleDateString(undefined, { month: "short" }).toUpperCase()}</span>
          <b>{now.getDate()}</b>
        </span>
        <div className="bk-cal__text">
          <div className="bk-cal__title">
            {calendarConnected === null ? "Checking Google Calendar…" : calendarConnected ? "Google Calendar connected" : "Connect Google Calendar"}
          </div>
          <div className="bk-cal__sub">
            {calendarConnected
              ? "The booking agent checks your free times and adds visits to your calendar automatically."
              : "Let the booking agent check your free times and add visits to your calendar automatically."}
          </div>
        </div>
        {calendarConnected ? (
          <Popconfirm
            title="Disconnect Google Calendar?"
            description="New bookings won't be added to your calendar."
            okText="Disconnect"
            okButtonProps={{ danger: true }}
            onConfirm={disconnectCalendar}
          >
            <button className="bk-btn bk-btn--ghost">Disconnect</button>
          </Popconfirm>
        ) : (
          <button className="bk-btn" onClick={connectCalendar} disabled={connectingCalendar || calendarConnected === null}>
            {connectingCalendar ? "Opening Google…" : "Connect calendar"}
          </button>
        )}
      </section>

      <div className="bk-cols">
        {/* ---------- list ---------- */}
        <section className="bk-main">
          <div className="bk-main__head">
            <div className="bk-seg">
              <button className={when === "upcoming" && !pickedDay ? "is-on" : ""} onClick={() => { setWhen("upcoming"); setPickedDay(null); }}>
                Upcoming
              </button>
              <button className={when === "past" && !pickedDay ? "is-on" : ""} onClick={() => { setWhen("past"); setPickedDay(null); }}>
                Past
              </button>
            </div>
            <div className="bk-filters">
              {(
                [
                  ["all", "All"],
                  ["waiting", "Waiting"],
                  ["confirmed", "Confirmed"],
                  ["cancelled", "Cancelled"],
                ] as [Filter, string][]
              ).map(([k, label]) => (
                <button key={k} className={`${filter === k ? "is-on" : ""} ${k === "waiting" && counts.waiting ? "has-alert" : ""}`} onClick={() => setFilter(k)}>
                  {label} · {counts[k]}
                </button>
              ))}
            </div>
          </div>

          {pickedDay ? (
            <div className="bk-picked">
              Showing {pickedLabel}
              <button onClick={() => setPickedDay(null)}>Show all</button>
            </div>
          ) : null}

          {loading ? (
            <div className="bk-empty">
              <Spin size="small" /> Loading bookings…
            </div>
          ) : groups.length === 0 ? (
            <div className="bk-empty">
              <span className="bk-empty__icon" aria-hidden="true">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><rect x="3" y="4" width="18" height="18" rx="3" /><path d="M16 2v4M8 2v4M3 10h18" /></svg>
              </span>
              <b>{pickedDay ? "Nothing booked that day" : when === "past" ? "No past bookings" : "No upcoming bookings"}</b>
              <span>When customers book through your assistant, the visits show up here.</span>
            </div>
          ) : (
            groups.map((g) => (
              <div key={g.label} className="bk-day">
                <div className="bk-day__label">{g.label}</div>
                {g.rows.map((r) =>
                  r.type === "waiting" ? (
                    <div key={r.w.approvalId} className="bk-row is-waiting">
                      <span className="bk-row__time">{timeOf(r.at)}</span>
                      <div className="bk-row__info">
                        <div className="bk-row__title">{r.w.serviceType}</div>
                        <div className="bk-row__who">
                          {r.w.customer}
                          {r.w.contact ? ` · ${r.w.contact}` : ""}
                          {r.w.channel ? ` · ${r.w.channel.charAt(0).toUpperCase()}${r.w.channel.slice(1)}` : ""}
                        </div>
                      </div>
                      <span className="bk-tag bk-tag--wait">
                        {r.w.kind === "delete" ? "Cancel request" : r.w.kind === "update" ? "Move request" : "Waiting for you"}
                      </span>
                      <div className="bk-row__acts">
                        <button className="bk-mini bk-mini--no" disabled={!!deciding} onClick={() => decide(r.w, "reject")}>
                          {deciding === r.w.approvalId + "reject" ? <Spin size="small" /> : "Decline"}
                        </button>
                        <button className="bk-mini bk-mini--ok" disabled={!!deciding} onClick={() => decide(r.w, "approve")}>
                          {deciding === r.w.approvalId + "approve" ? <Spin size="small" /> : "Approve"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div key={r.b._id} className={`bk-row ${r.b.status === "cancelled" ? "is-cancelled" : ""}`}>
                      <span className="bk-row__time">{timeOf(r.at)}</span>
                      <div className="bk-row__info">
                        <div className="bk-row__title">{r.b.serviceType || "Visit"}</div>
                        <div className="bk-row__who">
                          {r.b.customerName}
                          {r.b.customerPhone ? ` · ${r.b.customerPhone}` : r.b.customerEmail ? ` · ${r.b.customerEmail}` : ""}
                        </div>
                        {r.b.notes ? <div className="bk-row__note">{r.b.notes}</div> : null}
                      </div>
                      {statusTag(r.b)}
                    </div>
                  )
                )}
              </div>
            ))
          )}
        </section>

        {/* ---------- side ---------- */}
        <aside className="bk-side">
          <section className="bk-card">
            <div className="bk-month__head">
              <h2>{month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</h2>
              <span>
                <button aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>‹</button>
                <button aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>›</button>
              </span>
            </div>
            <div className="bk-month__wd">
              {WEEKDAYS.map((w, i) => (
                <span key={i}>{w}</span>
              ))}
            </div>
            <div className="bk-month__grid">
              {cells.map((d, i) => {
                if (!d) return <span key={i} />;
                const k = dayKey(d);
                const cls = [k === todayKey ? "is-today" : "", busy[k] ? "is-busy" : "", pickedDay === k ? "is-picked" : ""].join(" ");
                return (
                  <button key={i} className={cls} onClick={() => {
                      setPickedDay(pickedDay === k ? null : k);
                      setPickedLabel(dayLabel(d));
                    }} aria-label={dayLabel(d)}>
                    {d.getDate()}
                    {busy[k] ? <i className={busy[k] === "waiting" ? "is-wait" : ""} /> : null}
                  </button>
                );
              })}
            </div>
            <div className="bk-month__legend">
              <span><i /> Booked</span>
              <span><i className="is-wait" /> Waiting for you</span>
            </div>
          </section>

          <section className="bk-card">
            <h2 className="bk-card__title">Booking rules</h2>
            <label className="bk-rule">
              <span>
                <b>Ask me before confirming</b>
                <small>{approvalRequired ? "New, moved and cancelled bookings wait for your OK." : "The assistant books straight away."}</small>
              </span>
              <button
                role="switch"
                aria-checked={approvalRequired}
                className={`bk-switch ${approvalRequired ? "is-on" : ""}`}
                disabled={savingApproval}
                onClick={() => saveApproval(!approvalRequired)}
              >
                <span />
              </button>
            </label>
            <div className="bk-rule">
              <span>
                <b>Visit length</b>
              </span>
              <span className="bk-rule__val">60 min</span>
            </div>
            <div className="bk-rule">
              <span>
                <b>Calendar sync</b>
              </span>
              <span className="bk-rule__val">{calendarConnected ? "On" : "Off"}</span>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
