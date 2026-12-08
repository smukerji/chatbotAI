"use client";
import React, { useEffect, useState } from "react";
import { useCookies } from "react-cookie";
import MessageContent from "@/app/_components/MessageContent/MessageContent";
import WhatsappQRHistory from "../History/WhatsappQRHistory";
import TrLoader from "@/app/_components/TrLoader";

type Thread = {
  key: string;
  email?: string;
  sessionEndDate?: string;
  messages: { role: string; content: string; messageTime?: string }[];
};

/**
 * Conversation History, rebuilt for the ~328px agentic side panel. The legacy
 * `History.tsx` lays its thread list and message detail out side-by-side,
 * which only works at full-tab width — this reuses its same "normal" (web
 * widget) data source but renders list and detail as two views, one visible
 * at a time, with a back button instead of a split column.
 *
 * WhatsApp QR history is already its own self-contained component
 * (`WhatsappQRHistory`) and is reused as-is. The live WhatsApp (Meta) tab in
 * the legacy component is a chat-administration tool (auto-reply toggles,
 * live send) rather than a history browser, so it's left out of this panel
 * by design, not oversight.
 */
export default function AgenticHistoryPanel({ chatbotId }: { chatbotId: string }) {
  const [cookies] = useCookies(["userId"]);
  const [source, setSource] = useState<"normal" | "whatsapp-qr">("normal");
  const [threads, setThreads] = useState<Thread[]>([]);
  const [loading, setLoading] = useState(true);
  const [openThread, setOpenThread] = useState<Thread | null>(null);

  useEffect(() => {
    if (source !== "normal") return;
    let cancelled = false;
    setLoading(true);
    setOpenThread(null);
    fetch(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/history?chatbotId=${chatbotId}&userId=${cookies.userId}&startDate=null&endDate=null&page=1&pageSize=10&filterSource=history`
    )
      .then((r) => r.json())
      .then((content) => {
        if (cancelled) return;
        const chats = content?.chatHistory?.chats ?? {};
        const list: Thread[] = Object.entries(chats)
          .reverse()
          .map(([key, data]: any) => ({
            key,
            email: data?.email,
            sessionEndDate: data?.sessionEndDate,
            messages: data?.messages ?? [],
          }));
        setThreads(list);
      })
      .catch(() => !cancelled && setThreads([]))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [source, chatbotId, cookies.userId]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="a-filter-row">
        <span
          className={`a-filter-chip ${source === "normal" ? "a-active" : ""}`}
          onClick={() => setSource("normal")}
        >
          Web widget
        </span>
        <span
          className={`a-filter-chip ${source === "whatsapp-qr" ? "a-active" : ""}`}
          onClick={() => setSource("whatsapp-qr")}
        >
          WhatsApp QR
        </span>
      </div>

      {source === "whatsapp-qr" ? (
        <WhatsappQRHistory chatbotId={chatbotId} />
      ) : openThread ? (
        <div>
          <button className="a-history-back" onClick={() => setOpenThread(null)}>
            &larr; All conversations
          </button>
          <div className="a-history-thread">
            {openThread.messages.map((m, i) => (
              <div key={i} className={`a-history-msg a-history-msg-${m.role}`}>
                <MessageContent content={m.content} />
                {m.messageTime && <div className="a-history-time">{m.messageTime}</div>}
              </div>
            ))}
          </div>
        </div>
      ) : loading ? (
        <TrLoader label="Loading conversations…" />
      ) : threads.length === 0 ? (
        <div className="a-history-empty">No conversations yet.</div>
      ) : (
        threads.map((t) => {
          const last = t.messages[t.messages.length - 1];
          return (
            <div key={t.key} className="a-lead-card a-history-item" onClick={() => setOpenThread(t)}>
              <div className="a-top">
                <span className="a-who">{t.email && t.email !== "Anonymous" ? t.email : "Anonymous"}</span>
                <span className="a-when">{t.sessionEndDate ?? ""}</span>
              </div>
              {last && (
                <div className="a-history-preview">
                  {last.role === "assistant" ? "Bot: " : "User: "}
                  {String(last.content ?? "").replace(/<[^>]+>/g, "").slice(0, 90)}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
