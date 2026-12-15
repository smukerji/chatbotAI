"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import React from "react";
import { HELPER_LABEL, TOOL_LABEL } from "./AgentTrace";
import "./agentic.css";
import "./activity-v3.scss";
import { describeAction } from "@/app/_helpers/client/approvalText";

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
  error?: string;
  createdAt: string;
};

type Pending = {
  _id: string;
  threadId?: string;
  request?: { actionRequests?: { name?: string; args?: Record<string, any>; description?: string }[] };
};

type EvType = "msg" | "helper" | "tool" | "err" | "appr" | "you" | "reply";
type Ev = {
  key: string;
  turnId: string;
  threadId: string;
  t: EvType;
  at: string;
  title: string;
  tool?: string;
  ms?: number | null;
  by?: string;
  quote?: string;
  result?: string;
  ok?: boolean;
  pending?: Pending;
};
type Kind = "all" | "tool" | "helper" | "err" | "appr";
type Status = "active" | "needs" | "ok" | "fail" | "you";

const CHANNEL: Record<string, string> = { web: "Website", whatsapp: "WhatsApp", telegram: "Telegram", slack: "Slack" };
const POLL_MS = 3000;
const LIMIT = 50;
const ACTIVE_MS = 5 * 60 * 1000;
const WAITING_NOTE = "waiting for approval";

const secs = (ms?: number | null) => (ms == null ? "" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const clock = (iso: string) => {
  const d = new Date(iso);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${time}`;
};
const isToday = (iso: string) => new Date(iso).toDateString() === new Date().toDateString();
function ago(iso: string) {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
const helperName = (id?: string) => (id ? HELPER_LABEL[id] ?? id : undefined);
const channelName = (c: string) => CHANNEL[c] ?? c;
const customerName = (t: Turn) => (t.channel === "web" ? "Visitor" : `${channelName(t.channel)} …${t.threadId.slice(-4)}`);
const initials = (t: Turn) => (t.channel === "web" ? "V" : channelName(t.channel)[0]?.toUpperCase() || "C");
const turnFailed = (t: Turn) => t.kind.includes("failed") || t.steps.some((s) => !s.ok && s.note !== WAITING_NOTE);

/** One agent turn as log events, oldest first (customer wrote → helpers → tools → reply). */
function turnEvents(t: Turn, pending?: Pending): Ev[] {
  const base = { turnId: t.id, threadId: t.threadId, at: t.createdAt };
  const out: Ev[] = [];
  if (t.kind.startsWith("approval")) {
    out.push({ ...base, key: `${t.id}-you`, t: "you", title: t.kind.endsWith("approve") ? "You approved" : "You declined" });
  } else if (t.customerMessage) {
    out.push({ ...base, key: `${t.id}-msg`, t: "msg", title: `${customerName(t)} wrote`, quote: t.customerMessage });
  }
  t.trace.forEach((h, i) =>
    out.push({ ...base, key: `${t.id}-h${i}`, t: "helper", title: `Handed to ${helperName(h.subagent)}`, quote: h.task ? `Task: ${h.task}` : undefined })
  );
  t.steps.forEach((s, i) => {
    const waiting = s.note === WAITING_NOTE;
    out.push({
      ...base,
      key: `${t.id}-s${i}`,
      t: waiting ? "appr" : s.ok ? "tool" : "err",
      title: waiting ? "Asked for your OK" : s.ok ? TOOL_LABEL[s.tool] ?? s.tool : `${TOOL_LABEL[s.tool] ?? s.tool} failed`,
      tool: s.tool,
      ms: waiting ? null : s.ms,
      by: helperName(s.agent),
      result: waiting ? undefined : s.note || (s.ok ? undefined : "Failed"),
      ok: s.ok,
      pending: waiting ? pending : undefined,
    });
  });
  if (t.pendingApproval && pending && !t.steps.some((s) => s.note === WAITING_NOTE)) {
    out.push({ ...base, key: `${t.id}-ap`, t: "appr", title: "Asked for your OK", pending });
  }
  if (t.error) out.push({ ...base, key: `${t.id}-err`, t: "err", title: "This reply failed", result: t.error, ok: false });
  if (t.takenOver) out.push({ ...base, key: `${t.id}-take`, t: "you", title: "You're replying, so the agent stayed quiet" });
  else if (t.reply) out.push({ ...base, key: `${t.id}-reply`, t: "reply", title: "Replied", quote: t.reply, ms: t.ms });
  return out;
}

const ICON: Record<EvType, React.ReactNode> = {
  msg: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
  helper: (
    <>
      <path d="M16 3h5v5" />
      <path d="M21 3l-7 7" />
      <path d="M8 21H3v-5" />
      <path d="M3 21l7-7" />
    </>
  ),
  tool: <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-.5-.5-2.5z" />,
  err: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v6M12 17h.01" />
    </>
  ),
  appr: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  you: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </>
  ),
  reply: <path d="M20 6L9 17l-5-5" />,
};

const STATUS: Record<Status, string> = {
  active: "Active now",
  needs: "Needs your OK",
  ok: "Answered",
  fail: "Couldn't answer",
  you: "You're replying",
};

/**
 * Live feed of what the agent does on EVERY channel for this bot: who is
 * chatting, and a log of every customer message, helper hand-off, tool call
 * (with its result and timing), approval and reply. Reads
 * /api/agents/activity (owner-only), written by callAgent()/resumeAgent() for
 * every turn. Nothing is simulated.
 */
export default function AgenticActivityPanel({ chatbotId }: { chatbotId: string }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const [kind, setKind] = useState<Kind>("all");
  const [chan, setChan] = useState("all");
  const [focus, setFocus] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [, setNow] = useState(0);
  const newest = useRef<string | null>(null);

  const loadPending = useCallback(async () => {
    try {
      const res = await fetch(`/api/agents/pending?chatbotId=${chatbotId}&status=pending`, { cache: "no-store" });
      if (res.ok) setPending(((await res.json())?.items ?? []) as Pending[]);
    } catch {
      /* the log still works without it */
    }
  }, [chatbotId]);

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
        setTurns((prev) => [...incoming, ...prev.filter((p) => !incoming.some((i) => i.id === p.id))].slice(0, LIMIT));
        loadPending();
      }
    } catch {
      setError("Couldn't reach the server.");
    } finally {
      setLoaded(true);
      setNow(Date.now());
    }
  }, [chatbotId, loaded, loadPending]);

  useEffect(() => {
    newest.current = null;
    setTurns([]);
    setPending([]);
    setLoaded(false);
    setFocus(null);
    loadPending();
  }, [chatbotId, loadPending]);

  useEffect(() => {
    load();
    if (paused) return;
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [load, paused]);

  // A pending approval belongs to the newest turn of its chat that paused for it.
  const approvalFor = useMemo(() => {
    const map = new Map<string, Pending>();
    for (const p of pending) {
      if (!p.threadId) continue;
      const turn = turns.find((t) => t.threadId === p.threadId && t.pendingApproval);
      if (turn && !map.has(turn.id)) map.set(turn.id, p);
    }
    return map;
  }, [pending, turns]);

  const decide = async (p: Pending, decision: "approve" | "reject") => {
    setDeciding(p._id + decision);
    try {
      const res = await fetch("/api/agents/pending/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId: p._id, decision }),
      });
      if (res.ok) {
        setPending((prev) => prev.filter((x) => x._id !== p._id));
        load();
      }
    } finally {
      setDeciding(null);
    }
  };

  // Customers: one row per chat, newest first, status from its latest turn.
  const customers = useMemo(() => {
    const byThread = new Map<string, Turn[]>();
    for (const t of turns) byThread.set(t.threadId, [...(byThread.get(t.threadId) ?? []), t]);
    return Array.from(byThread.entries()).map(([threadId, ts]) => {
      const last = ts[0];
      const firstCustomer = ts.find((t) => t.customerMessage);
      const status: Status = last.takenOver
        ? "you"
        : ts.some((t) => approvalFor.has(t.id))
        ? "needs"
        : turnFailed(last)
        ? "fail"
        : Date.now() - Date.parse(last.createdAt) < ACTIVE_MS
        ? "active"
        : "ok";
      return {
        threadId,
        channel: last.channel,
        name: customerName(last),
        ini: initials(last),
        last: (last.customerMessage || firstCustomer?.customerMessage || last.reply || "").slice(0, 120),
        at: last.createdAt,
        tools: ts.reduce((n, t) => n + t.steps.filter((s) => s.note !== WAITING_NOTE).length, 0),
        status,
      };
    });
  }, [turns, approvalFor]);

  const channels = useMemo(() => Array.from(new Set(turns.map((t) => t.channel))), [turns]);
  const focused = customers.find((c) => c.threadId === focus) ?? null;

  const events = useMemo(() => {
    const all: Ev[] = [];
    for (const t of turns) {
      if (chan !== "all" && t.channel !== chan) continue;
      if (focus && t.threadId !== focus) continue;
      // newest first overall: turns are newest first, events inside a turn reversed
      all.push(...turnEvents(t, approvalFor.get(t.id)).reverse());
    }
    return all.filter((e) =>
      kind === "all" ? true : kind === "tool" ? e.t === "tool" || e.t === "err" : kind === "appr" ? e.t === "appr" || e.t === "you" : e.t === kind
    );
  }, [turns, chan, focus, kind, approvalFor]);

  const today = turns.filter((t) => isToday(t.createdAt));
  const todaySteps = today.flatMap((t) => t.steps.filter((s) => s.note !== WAITING_NOTE));
  const failedToday = todaySteps.filter((s) => !s.ok).length + today.filter((t) => t.error).length;
  const replyMs = today
    .filter((t) => t.ms != null && !t.kind.startsWith("approval") && !t.takenOver)
    .map((t) => t.ms as number)
    .sort((a, b) => a - b);
  const typical = replyMs.length ? replyMs[Math.floor(replyMs.length / 2)] : null;
  const activeNow = customers.filter((c) => c.status === "active" || c.status === "needs").length;
  const lastAt = turns[0]?.createdAt;

  const KINDS: { k: Kind; label: string }[] = [
    { k: "all", label: "Everything" },
    { k: "tool", label: "Tool calls" },
    { k: "helper", label: "Helpers" },
    { k: "err", label: "Errors" },
    { k: "appr", label: "Approvals" },
  ];

  return (
    <div className={`al${paused ? " is-paused" : ""}`}>
      <section className="al-hero" aria-labelledby="al-hero-h">
        <div className="al-hero__top">
          <div>
            <span className="al-eyebrow">
              <i className="al-pulse" aria-hidden="true" />
              {paused ? "Paused" : "Live"}
            </span>
            <h2 id="al-hero-h" className="al-hero__h">
              {!loaded
                ? "Loading agent activity…"
                : activeNow
                ? `Your agent is working on ${activeNow} chat${activeNow === 1 ? "" : "s"}`
                : turns.length
                ? "No one is chatting right now"
                : "No chats yet"}
            </h2>
            {loaded && !activeNow && lastAt ? <p className="al-hero__sub">Last activity {ago(lastAt)}</p> : null}
          </div>
          <button className="al-pause" aria-pressed={paused} onClick={() => setPaused((p) => !p)}>
            {paused ? "Resume live updates" : "Pause live updates"}
          </button>
        </div>
        <div className="al-kpis">
          <div className="al-kpi">
            <b>{todaySteps.length}</b>
            <span>tool calls today</span>
          </div>
          <div className="al-kpi">
            <b>{failedToday}</b>
            <span>failed today</span>
          </div>
          <div className="al-kpi">
            <b>{pending.length}</b>
            <span>waiting for your OK</span>
          </div>
          <div className="al-kpi">
            <b>{typical == null ? "–" : secs(typical)}</b>
            <span>typical reply time</span>
          </div>
        </div>
      </section>

      {error ? (
        <div className="al-panel al-state" role="alert">
          <h3>Couldn&apos;t load agent activity</h3>
          <p>{error}</p>
          <button className="al-btn al-btn--go" onClick={() => load()}>
            Try again
          </button>
        </div>
      ) : !loaded ? (
        <div className="al-grid" aria-busy="true">
          <div className="al-panel">
            <div className="al-sk" />
            <div className="al-sk" />
            <div className="al-sk" />
          </div>
          <div className="al-panel">
            <div className="al-sk" />
            <div className="al-sk" />
            <div className="al-sk" />
            <div className="al-sk" />
          </div>
        </div>
      ) : turns.length === 0 ? (
        <div className="al-panel al-state">
          <h3>Your agent hasn&apos;t had a chat yet</h3>
          <p>
            Send a message from the test chat, your website or a connected WhatsApp. Each message, helper, tool call and result
            shows up here as it happens.
          </p>
        </div>
      ) : (
        <div className="al-grid">
          <section className="al-panel" aria-labelledby="al-cust-h">
            <div className="al-phead">
              <h3 id="al-cust-h">Customers</h3>
              {channels.length > 1 ? (
                <div className="al-seg" role="group" aria-label="Channel">
                  {["all", ...channels].map((c) => (
                    <button
                      key={c}
                      aria-pressed={chan === c}
                      onClick={() => {
                        setChan(c);
                        if (focus && c !== "all" && customers.find((x) => x.threadId === focus)?.channel !== c) setFocus(null);
                      }}
                    >
                      {c === "all" ? "All" : channelName(c)}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <ul className="al-cust">
              {customers
                .filter((c) => chan === "all" || c.channel === chan)
                .map((c) => (
                  <li key={c.threadId}>
                    <button
                      className="al-cust__row"
                      aria-pressed={focus === c.threadId}
                      onClick={() => setFocus((f) => (f === c.threadId ? null : c.threadId))}
                    >
                      <span className="al-av" aria-hidden="true">
                        {c.ini}
                      </span>
                      <span className="al-cust__mid">
                        <b>{c.name}</b>
                        <span>
                          {channelName(c.channel)} · {c.last || "No message"}
                        </span>
                        <span className="al-cust__meta">
                          {c.tools} tool call{c.tools === 1 ? "" : "s"} · {ago(c.at)}
                        </span>
                      </span>
                      <span className={`al-pill al-pill--${c.status}`}>{STATUS[c.status]}</span>
                    </button>
                  </li>
                ))}
            </ul>
            <p className="al-hint">Click a customer to see only their chat in the log. Shows the latest {LIMIT} replies, kept for 7 days.</p>
          </section>

          <section className="al-panel" aria-labelledby="al-log-h">
            <div className="al-phead">
              <h3 id="al-log-h">Agent log</h3>
              <div className="al-seg" role="group" aria-label="Show in log">
                {KINDS.map((k) => (
                  <button key={k.k} aria-pressed={kind === k.k} onClick={() => setKind(k.k)}>
                    {k.label}
                  </button>
                ))}
              </div>
            </div>
            {focused ? (
              <div className="al-focus">
                <b>Showing only {focused.name}</b>
                <span>{channelName(focused.channel)} · every step of this chat, newest first</span>
                <button className="al-link" onClick={() => setFocus(null)}>
                  Show all chats
                </button>
              </div>
            ) : null}
            {events.length === 0 ? (
              <div className="al-state al-state--inline">
                <h3>Nothing of this kind yet</h3>
                <p>Try &quot;Everything&quot;.</p>
              </div>
            ) : (
              <ol className="al-log" aria-live="polite">
                {events.map((e) => {
                  const action = e.pending?.request?.actionRequests?.[0];
                  return (
                    <li key={e.key} className={`al-ev al-ev--${e.t}${freshIds.has(e.turnId) ? " is-fresh" : ""}`}>
                      <span className="al-ic" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          {ICON[e.t]}
                        </svg>
                      </span>
                      <div className="al-ev__body">
                        <div className="al-ev__top">
                          <b>{e.title}</b>
                          <span className="al-when">{clock(e.at)}</span>
                        </div>
                        <div className="al-ev__meta">
                          {!focus ? (
                            <button className="al-who" onClick={() => setFocus(e.threadId)} aria-label={`Show only this chat`}>
                              {customers.find((c) => c.threadId === e.threadId)?.name ?? "Chat"}
                            </button>
                          ) : null}
                          {e.tool ? <code>{e.tool}</code> : null}
                          {e.ms != null && e.ms > 0 ? <span>{e.t === "reply" ? `${secs(e.ms)} total` : secs(e.ms)}</span> : null}
                          {e.by ? <span>by {e.by}</span> : null}
                        </div>
                        {e.quote ? <div className="al-quote">{e.quote}</div> : null}
                        {action ? (
                          <div className="al-quote">
                            {(() => {
                              const { title, details } = describeAction(action.name, action.args);
                              return details.length ? `${title} (${details.join(" · ")})` : title;
                            })()}
                          </div>
                        ) : null}
                        {e.result ? (
                          <div className={`al-res${e.ok ? " is-ok" : " is-bad"}`}>
                            <b>Result:</b> {e.result}
                          </div>
                        ) : null}
                        {e.pending ? (
                          <div className="al-acts">
                            <button className="al-btn al-btn--go" disabled={!!deciding} onClick={() => decide(e.pending!, "approve")}>
                              {deciding === e.pending._id + "approve" ? "Approving…" : "Approve"}
                            </button>
                            <button className="al-btn al-btn--ghost" disabled={!!deciding} onClick={() => decide(e.pending!, "reject")}>
                              {deciding === e.pending._id + "reject" ? "Declining…" : "Decline"}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
