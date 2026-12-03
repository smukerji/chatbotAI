"use client";
import { useEffect, useState } from "react";
import {
  Users,
  CalendarClock,
  Database,
  Plug,
  Settings2,
  Plus,
  MessagesSquare,
  Code2,
} from "lucide-react";
import "./agentic.css";
import TrLoader from "@/app/_components/TrLoader";
import JustCreatedBanner from "./JustCreatedBanner";

export interface AgenticPanel {
  key: string;
  label: string;
  description?: string;
  icon?: React.ReactNode;
  badge?: number;
  content: React.ReactNode;
}

export interface AgenticViewProps {
  primary: React.ReactNode;
  panels: AgenticPanel[];
  activeKey: string | null;
  onActiveKeyChange: (key: string | null) => void;
  botName: string;
  botSub: string;
  chatbotId: string;
  userId: string;
  /** Shows a loader over the chat while the bot's details are fetched,
   * without unmounting the chat component underneath. */
  primaryLoading?: boolean;
}

const DEFAULT_ICONS: Record<string, React.ReactNode> = {
  leads: <Users />,
  bookings: <CalendarClock />,
  history: <MessagesSquare />,
  embedSite: <Code2 />,
  sources: <Database />,
  integrations: <Plug />,
  settings: <Settings2 />,
};

/** Panels that host full legacy forms (multi-column layouts, code blocks)
 * get a wider slot so they don't collapse into a cramped column. */
const WIDE_PANELS = new Set(["embedSite", "sources", "integrations", "settings"]);

/** Shell matching the approved mockup (claude.ai/artifact/1zasD2Dggr2cCSxXzGe1RA):
 * chat as the hero surface, a slim icon rail on the right that opens one
 * panel at a time (never three columns at once), real pending-approval
 * count in the topbar pill. Mounts the real existing tab components inside
 * panel slots — doesn't reimplement Settings/Leads/etc internals. */
/** First letters of up to two words — same idea as any avatar-initials pattern. */
function initials(name: string): string {
  const words = (name || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export default function AgenticView({
  primary,
  panels,
  activeKey,
  onActiveKeyChange,
  botName,
  botSub,
  chatbotId,
  userId,
  primaryLoading = false,
}: AgenticViewProps) {
  const [pendingCount, setPendingCount] = useState(0);
  const [bots, setBots] = useState<any[]>([]);
  const activePanel = panels.find((p) => p.key === activeKey) ?? null;

  // Reuses the same `POST chatbot/api {userId}` source the real "My Chatbots"
  // list page (src/app/(secure)/chatbot/page.tsx) already fetches from —
  // no new endpoint.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api`, {
      method: "POST",
      body: JSON.stringify({ userId }),
    })
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled) setBots(data?.chatbots ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const [switchingTo, setSwitchingTo] = useState<string | null>(null);

  // Full navigation on purpose: the dashboard page reads the bot from the URL
  // once on mount, so a client-side router.push would keep the old bot's data.
  function switchToBot(bot: any) {
    setSwitchingTo(bot?.name || "assistant");
    window.location.href = `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/dashboard?chatbot=${encodeURIComponent(
      JSON.stringify(bot)
    )}&editChatbotSource=chatbot`;
  }

  useEffect(() => {
    let cancelled = false;
    const poll = () => {
      fetch(`/api/agents/pending?chatbotId=${chatbotId}&userId=${userId}&status=pending`)
        .then((r) => r.json())
        .then((data) => {
          if (!cancelled) setPendingCount(data?.items?.length ?? 0);
        })
        .catch(() => {});
    };
    poll();
    const id = setInterval(poll, 15000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [chatbotId, userId]);

  return (
    <div className="agentic-root agentic-shell">
      {switchingTo && (
        <div className="a-switching">
          <TrLoader label={`Opening ${switchingTo}…`} />
        </div>
      )}
      <div className="a-botrail">
        {bots.map((b: any) => (
          <button
            key={b.id}
            className={`a-bot-dot${b.id === chatbotId ? " a-active" : ""}`}
            title={b.name}
            onClick={() => b.id !== chatbotId && switchToBot(b)}
          >
            {initials(b.name)}
            {b.id === chatbotId && <span className="a-live-pip" />}
          </button>
        ))}
        <button
          className="a-bot-dot"
          title="New chatbot"
          onClick={() => {
            setSwitchingTo("new chatbot setup");
            window.location.href = "/create-first-assistant?source=chatbot";
          }}
        >
          <Plus size={16} />
        </button>
      </div>

      <div className="a-main">
        <div className="a-topbar">
          <div className="a-bot-id">
            <div className="a-name">{botName}</div>
            <div className="a-sub">{botSub}</div>
          </div>
          <div className="a-live-chip">
            <span className="a-ring" />
            Agent live
          </div>
          <div className="a-spacer" />
          {pendingCount > 0 && (
            <div
              className="a-approval-pill"
              onClick={() => {
                const bookingsPanel = panels.find((p) => p.key === "bookings");
                if (bookingsPanel) onActiveKeyChange(bookingsPanel.key);
              }}
            >
              <CalendarClock />
              <span className="lbl">Needs approval</span>
              <span className="a-count">{pendingCount}</span>
            </div>
          )}
        </div>
        <JustCreatedBanner
          chatbotId={chatbotId}
          userId={userId}
          botName={botName}
          onOpenPanel={(key) => onActiveKeyChange(key)}
        />
        <div style={{ flex: "1 1 auto", minHeight: 0, display: "flex", flexDirection: "column", position: "relative" }}>
          {primaryLoading && (
            <div className="a-primary-loading">
              <TrLoader label="Loading assistant…" />
            </div>
          )}
          {primary}
        </div>
      </div>

      <div className="a-rightrail">
        {panels.map((p) => (
          <button
            key={p.key}
            className={`a-rail-btn${activeKey === p.key ? " a-active" : ""}`}
            onClick={() => onActiveKeyChange(activeKey === p.key ? null : p.key)}
            title={p.label}
          >
            {p.icon ?? DEFAULT_ICONS[p.key] ?? <Plus />}
            {!!p.badge && <span className="a-badge">{p.badge}</span>}
          </button>
        ))}
      </div>

      {activePanel && (
        <div className={`a-panel${WIDE_PANELS.has(activePanel.key) ? " a-panel-wide" : ""}`}>
          <div className="a-phead">
            <div>
              <div className="a-t">{activePanel.label}</div>
              {activePanel.description && <div className="a-d">{activePanel.description}</div>}
            </div>
            <button className="a-close" onClick={() => onActiveKeyChange(null)}>
              &times;
            </button>
          </div>
          <div className="a-pbody-native">{activePanel.content}</div>
        </div>
      )}
    </div>
  );
}
