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
  Activity,
} from "lucide-react";
import AgenticKpis from "./AgenticKpis";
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
  activity: <Activity />,
  leads: <Users />,
  bookings: <CalendarClock />,
  history: <MessagesSquare />,
  embedSite: <Code2 />,
  sources: <Database />,
  integrations: <Plug />,
  settings: <Settings2 />,
};

/** Colour family per section — drives the rail tile gradient, its glow and
 * the panel header tile (see .a-tone-* in agentic.css). */
const PANEL_TONES: Record<string, string> = {
  activity: "violet",
  leads: "orange",
  bookings: "green",
  history: "blue",
  embedSite: "pink",
  sources: "teal",
  integrations: "amber",
  settings: "slate",
};

/** Stable gradient per bot so each one keeps its colour in the rail. */
// No amber: white initials on a yellow tile fail contrast.
const BOT_TONES = ["blue", "violet", "orange", "green", "pink", "teal"];
function botTone(id: string): string {
  let h = 0;
  for (let i = 0; i < (id || "").length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return BOT_TONES[h % BOT_TONES.length];
}

/** Panels that host full legacy forms (multi-column layouts, code blocks)
 * get a wider slot so they don't collapse into a cramped column. */
const WIDE_PANELS = new Set(["activity", "embedSite", "sources", "integrations", "settings"]);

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

/** Header title: last word gets the gradient treatment (mock DashboardV2). */
function nameHead(name: string): string {
  const words = (name || "").trim().split(/\s+/);
  return words.length > 1 ? words.slice(0, -1).join(" ") + " " : name;
}
function nameTail(name: string): string {
  const words = (name || "").trim().split(/\s+/);
  return words.length > 1 ? words[words.length - 1] : "";
}

/** Header shortcuts — they only open the existing panels. */
const QUICK_ACTIONS = [
  { key: "embedSite", label: "Get embed code" },
  { key: "sources", label: "Sources" },
  { key: "integrations", label: "Channels" },
];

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
  const [botsLoaded, setBotsLoaded] = useState(false);
  const activePanel = panels.find((p) => p.key === activeKey) ?? null;
  const currentBot = bots.find((b: any) => b?.id === chatbotId) ?? null;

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
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setBotsLoaded(true);
      });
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
            className={`a-bot-dot a-tone-${botTone(b.id)}${b.id === chatbotId ? " a-active" : ""}`}
            title={b.name}
            aria-label={b.id === chatbotId ? `${b.name} (current)` : `Switch to ${b.name}`}
            aria-current={b.id === chatbotId ? "page" : undefined}
            onClick={() => b.id !== chatbotId && switchToBot(b)}
          >
            {initials(b.name)}
            {b.id === chatbotId && <span className="a-live-pip" />}
          </button>
        ))}
        <button
          className="a-bot-dot a-bot-new"
          title="New chatbot"
          aria-label="New chatbot"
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
          <div className={`a-hero-avatar a-tone-${botTone(chatbotId)}`} aria-hidden="true">
            {initials(botName)}
          </div>
          <div className="a-bot-id">
            <h1 className="a-name">
              {nameHead(botName)}
              {nameTail(botName) && <span className="a-grad-text">{nameTail(botName)}</span>}
            </h1>
            <div className="a-sub">
              <span className="a-live-chip">
                <span className="a-ring" />
                Live
              </span>
              <span>{botSub}</span>
            </div>
          </div>
          <div className="a-spacer" />
          <div className="a-quick" aria-label="Quick actions">
            {QUICK_ACTIONS.filter((q) => panels.some((p) => p.key === q.key)).map((q) => (
              <button
                key={q.key}
                className={`a-quick-chip a-tone-${PANEL_TONES[q.key]}${activeKey === q.key ? " a-active" : ""}`}
                onClick={() => onActiveKeyChange(activeKey === q.key ? null : q.key)}
              >
                {DEFAULT_ICONS[q.key]}
                <span>{q.label}</span>
              </button>
            ))}
          </div>
          {pendingCount > 0 && (
            <button
              className="a-approval-pill"
              onClick={() => {
                const bookingsPanel = panels.find((p) => p.key === "bookings");
                if (bookingsPanel) onActiveKeyChange(bookingsPanel.key);
              }}
            >
              <CalendarClock />
              <span className="lbl">Needs approval</span>
              <span className="a-count">{pendingCount}</span>
            </button>
          )}
        </div>
        <JustCreatedBanner
          chatbotId={chatbotId}
          userId={userId}
          botName={botName}
          onOpenPanel={(key) => onActiveKeyChange(key)}
        />
        <AgenticKpis
          chatbotId={chatbotId}
          userId={userId}
          messagesSent={botsLoaded ? Number(currentBot?.noOfMessagesSent || 0) : null}
          onOpenPanel={(key) => panels.some((p) => p.key === key) && onActiveKeyChange(key)}
        />
        <div className="a-chat-card">
          <div className="a-chat-label">
            <span className="a-chat-dot" />
            Try your assistant
            <span className="a-chat-hint">Test chats here work like your live widget</span>
          </div>
          <div className="a-chat-body">
            {primaryLoading && (
              <div className="a-primary-loading">
                <TrLoader label="Loading assistant…" />
              </div>
            )}
            {primary}
          </div>
        </div>
      </div>

      <nav className="a-rightrail" aria-label="Assistant tools">
        {panels.map((p) => (
          <button
            key={p.key}
            className={`a-rail-btn a-tone-${PANEL_TONES[p.key] ?? "slate"}${activeKey === p.key ? " a-active" : ""}`}
            onClick={() => onActiveKeyChange(activeKey === p.key ? null : p.key)}
            title={p.label}
            aria-label={p.label}
            aria-pressed={activeKey === p.key}
          >
            <span className="a-rail-ico">{p.icon ?? DEFAULT_ICONS[p.key] ?? <Plus />}</span>
            <span className="a-rail-lbl">{p.label}</span>
            {!!p.badge && <span className="a-badge">{p.badge}</span>}
          </button>
        ))}
      </nav>

      {activePanel && (
        <div className={`a-panel${WIDE_PANELS.has(activePanel.key) ? " a-panel-wide" : ""}`}>
          <div className="a-phead">
            <span className={`a-phead-ico a-tone-${PANEL_TONES[activePanel.key] ?? "slate"}`} aria-hidden="true">
              {activePanel.icon ?? DEFAULT_ICONS[activePanel.key] ?? <Plus />}
            </span>
            <div className="a-phead-txt">
              <h2 className="a-t">{activePanel.label}</h2>
              {activePanel.description && <div className="a-d">{activePanel.description}</div>}
            </div>
            <button className="a-close" onClick={() => onActiveKeyChange(null)} aria-label={`Close ${activePanel.label}`}>
              &times;
            </button>
          </div>
          <div className="a-pbody-native">{activePanel.content}</div>
        </div>
      )}
    </div>
  );
}
