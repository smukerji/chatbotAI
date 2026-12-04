"use client";
import { useEffect, useState } from "react";
import { MessagesSquare, Users, CalendarClock, Send } from "lucide-react";

interface Props {
  chatbotId: string;
  userId: string;
  /** noOfMessagesSent from the chatbot record (chatbot/api list). */
  messagesSent: number | null;
  onOpenPanel: (key: string) => void;
}

type Count = number | null | "error";

/** KPI strip — every number comes from an endpoint the dashboard panels
 * already use. No trends or percentages: the APIs don't expose history. */
export default function AgenticKpis({ chatbotId, userId, messagesSent, onOpenPanel }: Props) {
  const [conversations, setConversations] = useState<Count>(null);
  const [leads, setLeads] = useState<Count>(null);
  const [bookings, setBookings] = useState<Count>(null);
  const [calendarConnected, setCalendarConnected] = useState<boolean | null>(null);

  useEffect(() => {
    if (!chatbotId || !userId) return;
    let cancelled = false;
    const base = process.env.NEXT_PUBLIC_WEBSITE_URL;

    fetch(
      `${base}chatbot/api/history?chatbotId=${chatbotId}&userId=${userId}&startDate=null&endDate=null&page=1&pageSize=1&filterSource=history`
    )
      .then((r) => r.json())
      .then((d) => !cancelled && setConversations(Number(d?.historyCount ?? 0)))
      .catch(() => !cancelled && setConversations("error"));

    fetch(
      `${base}chatbot/api/lead?count=true&chatbotId=${chatbotId}&page=1&pageSize=1&startDate=null&endDate=null`
    )
      .then((r) => r.json())
      .then((d) => !cancelled && setLeads(Number(d?.leadsCount ?? 0)))
      .catch(() => !cancelled && setLeads("error"));

    fetch(`${base}api/integrations/google-calendar/status?chatbotId=${chatbotId}`)
      .then((r) => r.json())
      .then(async (s) => {
        if (cancelled) return;
        const connected = !!s?.connected;
        setCalendarConnected(connected);
        if (!connected) return;
        const r = await fetch(
          `${base}api/integrations/google-calendar/bookings?chatbotId=${chatbotId}&userId=${userId}`
        );
        const d = await r.json();
        if (!cancelled) setBookings(Array.isArray(d?.bookings) ? d.bookings.length : 0);
      })
      .catch(() => !cancelled && setBookings("error"));

    return () => {
      cancelled = true;
    };
  }, [chatbotId, userId]);

  const show = (c: Count) =>
    c === null ? <span className="a-kpi-skel" aria-label="Loading" /> : c === "error" ? "—" : c.toLocaleString();

  const tiles = [
    {
      key: "history",
      tone: "blue",
      icon: <MessagesSquare />,
      label: "Conversations",
      value: show(conversations),
      note: "All-time chats with visitors",
    },
    {
      key: "leads",
      tone: "orange",
      icon: <Users />,
      label: "Leads",
      value: show(leads),
      note: "Contacts collected",
    },
    {
      key: "bookings",
      tone: "green",
      icon: <CalendarClock />,
      label: "Bookings",
      value: calendarConnected === false ? "—" : show(bookings),
      note: calendarConnected === false ? "Connect Google Calendar" : "From Google Calendar",
    },
    {
      key: null,
      tone: "violet",
      icon: <Send />,
      label: "Messages sent",
      value: messagesSent === null ? show(null) : messagesSent.toLocaleString(),
      note: "Replies by this assistant",
    },
  ];

  return (
    <div className="a-kpis" role="list">
      {tiles.map((t) => {
        const inner = (
          <>
            <span className="a-kpi-ico">{t.icon}</span>
            <span className="a-kpi-txt">
              <span className="a-kpi-label">{t.label}</span>
              <span className="a-kpi-value">{t.value}</span>
              <span className="a-kpi-note">{t.note}</span>
            </span>
          </>
        );
        return t.key ? (
          <button
            key={t.label}
            role="listitem"
            className={`a-kpi a-kpi-${t.tone}`}
            onClick={() => onOpenPanel(t.key as string)}
            title={`Open ${t.label}`}
          >
            {inner}
          </button>
        ) : (
          <div key={t.label} role="listitem" className={`a-kpi a-kpi-${t.tone}`}>
            {inner}
          </div>
        );
      })}
    </div>
  );
}
