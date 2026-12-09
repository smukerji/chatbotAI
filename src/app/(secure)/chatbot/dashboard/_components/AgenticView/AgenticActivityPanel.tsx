"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Globe, MessageCircle, Send, Hash, Radio, UserRound, Bot, PauseCircle, Hand } from "lucide-react";
import AgentTrace from "./AgentTrace";
import MessageContent from "@/app/_components/MessageContent/MessageContent";
import "./agentic.css";

type Turn = {
  id: string;
  threadId: string;
  channel: string;
  kind: string;
  customerMessage: string | null;
  reply: string;
  trace: { subagent: string; task: string }[];
  steps: { tool: string; ok: boolean; ms: number; note?: string; agent?: string }[];
  ms: number | null;
  pendingApproval: boolean;
  takenOver: boolean;
  createdAt: string;
};

const CHANNEL: Record<string, { label: string; Icon: any; tone: string }> = {
  web: { label: "Website chat", Icon: Globe, tone: "blue" },
  whatsapp: { label: "WhatsApp", Icon: MessageCircle, tone: "green" },
  telegram: { label: "Telegram", Icon: Send, tone: "teal" },
  slack: { label: "Slack", Icon: Hash, tone: "violet" },
};

const POLL_MS = 3000;

function timeAgo(iso: string) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * Live feed of what the agent does on EVERY channel for this bot — the
 * customer's message, which helpers ran, each real tool call with timing,
 * approvals and the reply. Reads /api/agents/activity (owner-only), which is
 * written by callAgent()/resumeAgent() for every turn. Nothing is simulated.
 */
export default function AgenticActivityPanel({ chatbotId }: { chatbotId: string }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const newest = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ chatbotId });
      if (newest.current) qs.set("since", newest.current);
      const res = await fetch(`/api/agents/activity?${qs}`, { cache: "no-store" });
      if (!res.ok) {
        setError(res.status === 403 ? "Only the owner of this assistant can see its activity." : "Couldn't load activity.");
        return;
      }
      setError("");
      const { turns: incoming } = (await res.json()) as { turns: Turn[] };
      if (incoming.length) {
        newest.current = incoming[0].createdAt;
        if (loaded) setFreshIds(new Set(incoming.map((t) => t.id)));
        setTurns((prev) => [...incoming, ...prev.filter((p) => !incoming.some((i) => i.id === p.id))].slice(0, 50));
      }
    } catch {
      setError("Couldn't reach the server.");
    } finally {
      setLoaded(true);
    }
  }, [chatbotId, loaded]);

  useEffect(() => {
    newest.current = null;
    setTurns([]);
    setLoaded(false);
  }, [chatbotId]);

  useEffect(() => {
    load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  return (
    <div className="a-activity">
      <div className="a-activity-live">
        <span className="a-live-dot" aria-hidden="true" />
        Live — every conversation on every connected channel, as it happens
      </div>

      {error && <div className="a-activity-empty" role="alert">{error}</div>}

      {loaded && !error && turns.length === 0 && (
        <div className="a-activity-empty">
          <Radio />
          <div>
            <b>Waiting for the first message.</b>
            <div>Send a message to this assistant from the chat, your website or a connected WhatsApp — each step the agent takes shows up here.</div>
          </div>
        </div>
      )}

      <ul className="a-activity-list">
        {turns.map((t) => {
          const ch = CHANNEL[t.channel] ?? { label: t.channel, Icon: Globe, tone: "slate" };
          const isApproval = t.kind.startsWith("approval");
          return (
            <li key={t.id} className={`a-turn${freshIds.has(t.id) ? " is-fresh" : ""}`}>
              <div className="a-turn-head">
                <span className={`a-chan a-chan-${ch.tone}`}>
                  <ch.Icon /> {ch.label}
                </span>
                <span className="a-turn-thread" title={t.threadId}>
                  chat …{t.threadId.slice(-6)}
                </span>
                <span className="a-turn-time">{timeAgo(t.createdAt)}</span>
              </div>

              {isApproval ? (
                <div className="a-turn-msg is-owner">
                  <Hand /> You {t.kind.endsWith("approve") ? "approved" : "rejected"} the held booking change
                </div>
              ) : (
                t.customerMessage && (
                  <div className="a-turn-msg">
                    <UserRound /> {t.customerMessage}
                  </div>
                )
              )}

              {t.takenOver ? (
                <div className="a-turn-note">
                  <PauseCircle /> You&apos;ve taken this conversation over — the AI did not run.
                </div>
              ) : (
                <AgentTrace
                  trace={t.trace}
                  steps={t.steps}
                  ms={t.ms}
                  pendingApprovalId={t.pendingApproval ? "pending" : null}
                  defaultOpen
                />
              )}

              {t.reply && (
                <div className="a-turn-reply">
                  <Bot /> <MessageContent content={t.reply} className="a-turn-reply-text" />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
