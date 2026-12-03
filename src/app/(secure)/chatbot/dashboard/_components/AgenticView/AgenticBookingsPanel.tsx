"use client";
import { useEffect, useState, useCallback } from "react";
import { useCookies } from "react-cookie";
import { Empty } from "antd";
import TrLoader from "@/app/_components/TrLoader";

interface Booking {
  _id: string;
  bookingId: string;
  customerName: string;
  customerEmail: string;
  serviceType: string;
  dateTime: string;
  status: string;
}

/** Card-style Bookings panel for the agentic view. Reuses the same real
 * endpoints Bookings.tsx already calls (google-calendar/status, .../bookings,
 * .../auth) rather than reimplementing data-fetching. */
export default function AgenticBookingsPanel({ chatbotId }: { chatbotId: string }) {
  const [cookies] = useCookies(["userId"]);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [calendarConnected, setCalendarConnected] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);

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

  const fetchBookings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/integrations/google-calendar/bookings?chatbotId=${chatbotId}&userId=${cookies.userId}`
      );
      const data = await res.json();
      setBookings(data?.bookings ?? []);
    } catch {
      setBookings([]);
    } finally {
      setLoading(false);
    }
  }, [chatbotId, cookies.userId]);

  useEffect(() => {
    fetchCalendarStatus();
    fetchBookings();
  }, [fetchCalendarStatus, fetchBookings]);

  const connectCalendar = () => {
    window.location.href = `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/integrations/google-calendar/auth?chatbotId=${chatbotId}&userId=${cookies.userId}`;
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {calendarConnected === false && (
        <div className="a-connect-banner">
          <div className="a-head">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <rect x="3" y="4" width="18" height="18" rx="2" />
              <path d="M3 10h18M8 2v4M16 2v4" />
            </svg>
            Google Calendar not connected
          </div>
          <div className="a-body">
            Connect to let the booking-agent check real availability and sync confirmed
            appointments.
          </div>
          <button onClick={connectCalendar}>Connect Google Calendar</button>
        </div>
      )}

      {loading && <TrLoader label="Loading bookings…" />}

      {!loading && bookings.length === 0 && (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="No bookings yet. The booking agent will create entries here."
          style={{ marginTop: 32 }}
        />
      )}

      {!loading && bookings.map((b) => (
        <div className="a-lead-card" key={b._id}>
          <div className="a-top">
            <span className="a-who">{b.customerName}</span>
            <span className="a-when">{b.status}</span>
          </div>
          <div className="a-field">
            Service <b>{b.serviceType}</b>
          </div>
          <div className="a-field">
            When <b>{new Date(b.dateTime).toLocaleString()}</b>
          </div>
          <div className="a-field">
            Email <b>{b.customerEmail}</b>
          </div>
        </div>
      ))}
    </div>
  );
}
