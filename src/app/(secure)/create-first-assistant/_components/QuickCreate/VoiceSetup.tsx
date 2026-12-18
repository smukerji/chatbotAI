"use client";
import React, { useCallback, useEffect, useRef, useState } from "react";
import "./voice-setup.scss";

export type VoiceProfile = {
  offer: string;
  hours: string;
  bookings: string;
  bookingNeedsApproval: boolean | null;
  tone: string;
  neverDo: string[];
  otherFacts: string[];
};
type Turn = { role: "assistant" | "user"; text: string };
export type CallLanguage = "en" | "hi";
/** What the call itself was, saved with the assistant so the owner can look back at it. */
export type VoiceCall = { language: CallLanguage; seconds: number; turns: Turn[] };

/** Per language: speech-to-text, voice and greeting. Settings always come out in English. */
const LANGUAGES: Record<
  CallLanguage,
  { label: string; transcriber: string; voiceId: string; greeting: (name: string) => string; style: string }
> = {
  en: {
    label: "English",
    transcriber: "en-IN",
    voiceId: "andrew",
    greeting: (name) => `Hi! Let's set up ${name}. In a sentence or two, what does your business offer?`,
    style: "Speak English.",
  },
  hi: {
    label: "Hindi / Hinglish",
    transcriber: "hi",
    voiceId: "hi-IN-MadhurNeural",
    greeting: (name) => `Namaste! Chaliye ${name} set up karte hain. Ek do line mein bataiye, aapka business kya offer karta hai?`,
    style:
      "Speak simple, natural Hindi the way business owners in India talk, mixing in common English words (Hinglish). Match the owner: if they switch to English, reply in English.",
  },
};
type Stage = "talk" | "review";
type CallState = "connecting" | "live" | "ended" | "error";

const EMPTY: VoiceProfile = {
  offer: "",
  hours: "",
  bookings: "",
  bookingNeedsApproval: null,
  tone: "",
  neverDo: [],
  otherFacts: [],
};

const TOPICS: { key: keyof VoiceProfile; label: string }[] = [
  { key: "offer", label: "What you offer" },
  { key: "hours", label: "Opening hours" },
  { key: "bookings", label: "Bookings" },
  { key: "tone", label: "How it should sound" },
  { key: "neverDo", label: "House rules" },
];

function covered(p: VoiceProfile, key: keyof VoiceProfile) {
  if (key === "bookings") return !!p.bookings || p.bookingNeedsApproval !== null;
  const v = p[key];
  return Array.isArray(v) ? v.length > 0 : !!v;
}
function topicText(p: VoiceProfile, key: keyof VoiceProfile) {
  if (key === "bookings") {
    const rule =
      p.bookingNeedsApproval === true ? "Needs your OK before it's confirmed" : p.bookingNeedsApproval === false ? "Confirmed straight away" : "";
    return [rule, p.bookings].filter(Boolean).join(". ");
  }
  const v = p[key];
  return Array.isArray(v) ? v.join(" · ") : String(v || "");
}

function interviewPrompt(name: string, language: CallLanguage) {
  return `You are Torri, helping a business owner set up the AI assistant "${name}" in a short voice call.
${LANGUAGES[language].style}
Find out these five things, one short question at a time, in this order, skipping anything they already told you:
1. What the business offers, and who for.
2. Opening hours or availability.
3. Bookings: should a booking wait for the owner's OK, or be confirmed straight away? Anything else about how bookings work.
4. How the assistant should sound (tone, languages).
5. Anything it must never say or do.
Keep every turn under 25 words. Acknowledge answers in a few words; don't read them back.
Never ask for a website, phone number, email, password or payment details. Don't give business advice.
If they drift off topic, steer back politely.
When all five are covered, say exactly: "That's everything I need. Tap I'm done to check it." Then stop asking questions.`;
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

type Props = {
  name: string;
  host: string;
  canCreate: boolean;
  onCancel: () => void;
  onCreate: (profile: VoiceProfile, call: VoiceCall) => void;
};

export default function VoiceSetup({ name, host, canCreate, onCancel, onCreate }: Props) {
  const [stage, setStage] = useState<Stage>("talk");
  const [call, setCall] = useState<CallState>("connecting");
  const [error, setError] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [profile, setProfile] = useState<VoiceProfile>(EMPTY);
  const [reading, setReading] = useState(false);
  const [muted, setMuted] = useState(false);
  const [speaking, setSpeaking] = useState<"assistant" | "user" | null>(null);
  const [level, setLevel] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const [question, setQuestion] = useState("");
  const [tests, setTests] = useState<{ q: string; a: string }[]>([]);
  const [asking, setAsking] = useState(false);
  const [round, setRound] = useState(0);
  const [language, setLanguage] = useState<CallLanguage>("en");
  const [totalSeconds, setTotalSeconds] = useState(0);

  const vapiRef = useRef<any>(null);
  const turnsRef = useRef<Turn[]>([]);
  const extractTimer = useRef<any>(null);
  const extractSeq = useRef(0);
  const logRef = useRef<HTMLDivElement>(null);

  const extract = useCallback(
    async (all: Turn[]) => {
      const seq = ++extractSeq.current;
      setReading(true);
      try {
        const r = await fetch("/api/onboarding/voice/extract", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, turns: all }),
        });
        const data = await r.json().catch(() => null);
        if (r.ok && data?.profile && seq === extractSeq.current) setProfile(data.profile);
      } catch {
        /* keep the last good profile; the next answer retries */
      } finally {
        if (seq === extractSeq.current) setReading(false);
      }
    },
    [name]
  );

  // Start the voice call (one per round; "Talk again" starts a new round).
  useEffect(() => {
    if (stage !== "talk") return;
    let stopped = false;
    let tick: any;
    setCall("connecting");
    setError("");
    setSeconds(0);
    (async () => {
      const key = process.env.NEXT_PUBLIC_VAP_API;
      if (!key) {
        setCall("error");
        setError("Voice setup isn't available right now. You can fill in the details by typing.");
        return;
      }
      const { default: Vapi } = await import("@vapi-ai/web");
      if (stopped) return;
      const vapi: any = new Vapi(key);
      vapiRef.current = vapi;
      vapi.on("call-start", () => {
        setCall("live");
        tick = setInterval(() => {
          setSeconds((s) => s + 1);
          setTotalSeconds((s) => s + 1);
        }, 1000);
      });
      vapi.on("call-end", () => {
        setCall((c) => (c === "error" ? c : "ended"));
        clearInterval(tick);
      });
      // A call that ends on its own (time limit, network drop) keeps what was said so far.
      vapi.on("speech-start", () => setSpeaking("assistant"));
      vapi.on("speech-end", () => setSpeaking(null));
      vapi.on("volume-level", (v: number) => setLevel(v));
      vapi.on("message", (m: any) => {
        if (m?.type !== "transcript" || m?.transcriptType !== "final" || !m?.transcript) return;
        const turn: Turn = { role: m.role === "assistant" ? "assistant" : "user", text: String(m.transcript) };
        turnsRef.current = [...turnsRef.current, turn];
        setTurns(turnsRef.current);
        if (turn.role === "user") {
          clearTimeout(extractTimer.current);
          extractTimer.current = setTimeout(() => extract(turnsRef.current), 1200);
        }
      });
      vapi.on("error", (e: any) => {
        const msg = String(e?.error?.message || e?.message || e?.errorMsg || "");
        setCall("error");
        setError(
          /permission|NotAllowed|microphone/i.test(msg)
            ? "Torri couldn't use your microphone. Allow microphone access in your browser, or fill in the details by typing."
            : "The voice call stopped. You can try again, or fill in the details by typing."
        );
        clearInterval(tick);
      });
      try {
        await vapi.start({
          name: "Torri setup",
          firstMessage: turnsRef.current.length
            ? language === "hi"
              ? "Chaliye wahin se aage badhte hain."
              : "Let's pick up where we left off."
            : LANGUAGES[language].greeting(name),
          transcriber: { provider: "deepgram", model: "nova-2", language: LANGUAGES[language].transcriber },
          model: {
            provider: "openai",
            model: "gpt-4o-mini",
            temperature: 0.3,
            messages: [
              { role: "system", content: interviewPrompt(name, language) },
              // On a restart (dropped call, language change) Torri knows what was already said.
              ...(turnsRef.current.length
                ? [
                    {
                      role: "system",
                      content:
                        "Earlier in this call:\n" +
                        turnsRef.current
                          .slice(-30)
                          .map((t) => `${t.role === "assistant" ? "Torri" : "Owner"}: ${t.text}`)
                          .join("\n"),
                    },
                  ]
                : []),
            ],
          },
          voice: { provider: "azure", voiceId: LANGUAGES[language].voiceId },
          maxDurationSeconds: 420,
        });
      } catch {
        if (!stopped) {
          setCall("error");
          setError("The voice call couldn't start. You can try again, or fill in the details by typing.");
        }
      }
    })();
    return () => {
      stopped = true;
      clearInterval(tick);
      clearTimeout(extractTimer.current);
      try {
        vapiRef.current?.stop();
      } catch {
        /* already stopped */
      }
      vapiRef.current = null;
    };
  }, [stage, round, name, extract, language]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [turns]);

  const finish = async () => {
    try {
      vapiRef.current?.stop();
    } catch {
      /* already stopped */
    }
    clearTimeout(extractTimer.current);
    if (turnsRef.current.some((t) => t.role === "user")) await extract(turnsRef.current);
    setStage("review");
  };
  const toggleMute = () => {
    const next = !muted;
    vapiRef.current?.setMuted(next);
    setMuted(next);
  };
  const talkAgain = () => {
    turnsRef.current = [];
    setTurns([]);
    setTests([]);
    setStage("talk");
    setRound((r) => r + 1);
  };
  const ask = async () => {
    const q = question.trim();
    if (!q || asking) return;
    setAsking(true);
    setQuestion("");
    try {
      const r = await fetch("/api/onboarding/voice/try", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, profile, question: q }),
      });
      const data = await r.json().catch(() => null);
      setTests((t) => [...t, { q, a: r.ok && data?.reply ? data.reply : "Couldn't answer just now. Try again." }]);
    } finally {
      setAsking(false);
    }
  };
  const set = (patch: Partial<VoiceProfile>) => setProfile((p) => ({ ...p, ...patch }));
  const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);

  const nowKey = TOPICS.find((t) => !covered(profile, t.key))?.key;
  const bars = Array.from({ length: 9 }, (_, i) => {
    const wave = [0.4, 0.7, 1, 0.6, 0.9, 0.5, 0.8, 0.35, 0.65][i];
    const live = call === "live" && !muted ? Math.max(level, speaking ? 0.25 : 0.05) : 0.05;
    return Math.round(10 + 50 * live * wave);
  });

  if (stage === "talk") {
    return (
      <div className="vs">
        <section className="vs-call">
          <div className="vs-call__top">
            <div>
              <div className="vs-kicker">Setting up {name}</div>
              <h1>
                {call === "connecting"
                  ? "Connecting…"
                  : call === "error"
                    ? "Voice call stopped"
                    : call === "ended"
                      ? "Call ended"
                      : muted
                        ? "Paused"
                        : speaking === "assistant"
                          ? "Torri is speaking"
                          : "Torri is listening"}
              </h1>
            </div>
            <span className="vs-timer" aria-label="Call length">{mmss(seconds)}</span>
          </div>

          <div className="vs-lang" role="group" aria-label="Call language">
            {(Object.keys(LANGUAGES) as CallLanguage[]).map((l) => (
              <button
                key={l}
                type="button"
                className={`vs-lang__opt${language === l ? " is-on" : ""}`}
                aria-pressed={language === l}
                onClick={() => language !== l && setLanguage(l)}
              >
                {LANGUAGES[l].label}
              </button>
            ))}
            <span className="vs-lang__note">Settings are written in English either way.</span>
          </div>

          <div className="vs-mic-row">
            <button
              type="button"
              className={`vs-mic${muted ? " is-muted" : ""}`}
              onClick={toggleMute}
              disabled={call !== "live"}
              aria-label={muted ? "Resume" : "Pause"}
            >
              {muted ? (
                <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
              ) : (
                <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M9 6v12M15 6v12" /></svg>
              )}
            </button>
            <div className="vs-wave" aria-hidden="true">
              {bars.map((h, i) => (
                <span key={i} style={{ height: h }} className={i % 2 ? "" : "is-bright"} />
              ))}
            </div>
            <p className="vs-hint">
              {call === "live" ? (muted ? "Your mic is off. Tap to carry on." : "Just talk. Tap to pause.") : call === "connecting" ? "Allow the microphone if your browser asks." : ""}
            </p>
          </div>

          {error && (
            <div className="vs-error" role="alert">
              {error}{" "}
              <button type="button" className="vs-link vs-link--light" onClick={() => setRound((r) => r + 1)}>Try again</button>
            </div>
          )}

          <div className="vs-log" ref={logRef} aria-live="polite">
            <div className="vs-log__label">Conversation</div>
            {turns.length === 0 ? (
              <p className="vs-muted">The conversation will appear here as you talk.</p>
            ) : (
              turns.map((t, i) => (
                <div key={i} className="vs-turn">
                  <span className={t.role === "assistant" ? "vs-who" : "vs-who vs-who--you"}>{t.role === "assistant" ? "Torri" : "You"}</span>
                  <span>{t.text}</span>
                </div>
              ))
            )}
          </div>

          <div className="vs-actions">
            <button type="button" className="vs-btn vs-btn--white" onClick={finish} disabled={call === "connecting" && !error}>
              I&apos;m done, show me what you got
            </button>
            <button type="button" className="vs-btn vs-btn--ghost" onClick={finish}>Switch to typing</button>
            <button type="button" className="vs-link vs-link--light" onClick={onCancel}>Back</button>
          </div>
        </section>

        <aside className="vs-side">
          <h2>What I&apos;ve got so far</h2>
          <p className="vs-muted">Fills in while you talk. You can fix all of it next.{reading ? " Updating…" : ""}</p>
          <div className="vs-topics">
            {TOPICS.map((t) => {
              const done = covered(profile, t.key);
              const now = !done && t.key === nowKey && call === "live";
              return (
                <div key={t.key} className={`vs-topic${done ? " is-done" : now ? " is-now" : ""}`}>
                  <div className="vs-topic__label">{done ? "Done" : now ? "Now" : "Next"} · {t.label}</div>
                  {done && <div className="vs-topic__text">{topicText(profile, t.key)}</div>}
                </div>
              );
            })}
            {host && (
              <div className="vs-topic">
                <div className="vs-topic__label">Also · reads {host} after you create it</div>
              </div>
            )}
          </div>
        </aside>
      </div>
    );
  }

  return (
    <div className="vs">
      <section className="vs-review">
        <div className="vs-review__top">
          <div>
            {totalSeconds > 0 && <div className="vs-kicker vs-kicker--green">Talked for {mmss(totalSeconds)}</div>}
            <h1>Here&apos;s your assistant</h1>
            <p className="vs-muted">Check what Torri understood. Change anything before you create it.</p>
          </div>
          <button type="button" className="vs-btn vs-btn--outline" onClick={talkAgain}>Talk again</button>
        </div>

        <div className="vs-fields">
          <label className="vs-field">
            <span>What you offer</span>
            <textarea rows={3} maxLength={600} value={profile.offer} onChange={(e) => set({ offer: e.target.value })} placeholder="e.g. Cleaning, fillings and braces. Kids welcome." />
          </label>
          <label className="vs-field">
            <span>Opening hours</span>
            <textarea rows={3} maxLength={600} value={profile.hours} onChange={(e) => set({ hours: e.target.value })} placeholder="e.g. Mon to Sat, 10:00 to 19:00" />
          </label>
          <div className="vs-field">
            <span id="vs-book-label">Bookings</span>
            <label className="vs-check">
              <input
                type="checkbox"
                checked={profile.bookingNeedsApproval !== false}
                onChange={(e) => set({ bookingNeedsApproval: e.target.checked })}
              />
              Wait for my OK before a booking is confirmed
            </label>
            <textarea rows={2} maxLength={600} aria-labelledby="vs-book-label" value={profile.bookings} onChange={(e) => set({ bookings: e.target.value })} placeholder="Anything else about bookings" />
          </div>
          <label className="vs-field">
            <span>How it sounds</span>
            <textarea rows={2} maxLength={300} value={profile.tone} onChange={(e) => set({ tone: e.target.value })} placeholder="e.g. Warm and calm, short answers" />
          </label>
          <label className="vs-field vs-field--wide vs-field--warn">
            <span>House rules (one per line)</span>
            <textarea rows={3} value={profile.neverDo.join("\n")} onChange={(e) => set({ neverDo: lines(e.target.value).slice(0, 10) })} placeholder="e.g. Never quotes treatment prices. For bulk orders, takes a phone number for a callback" />
          </label>
          {profile.otherFacts.length > 0 && (
            <label className="vs-field vs-field--wide">
              <span>Also good to know (one per line)</span>
              <textarea rows={3} value={profile.otherFacts.join("\n")} onChange={(e) => set({ otherFacts: lines(e.target.value).slice(0, 10) })} />
            </label>
          )}
        </div>

        {host && <p className="vs-muted">After you create it, your assistant also reads {host}.</p>}

        <div className="vs-create">
          <button
            type="button"
            className="vs-btn vs-btn--orange"
            disabled={!canCreate}
            onClick={() => onCreate(profile, { language, seconds: totalSeconds, turns: turnsRef.current })}
          >
            Create assistant
          </button>
          <span className="vs-muted">Goes live on your website. Add WhatsApp after.</span>
          <button type="button" className="vs-link" onClick={onCancel}>Back to the form</button>
        </div>
      </section>

      <aside className="vs-side vs-side--try">
        <h2>Try it before it goes live</h2>
        <div className="vs-chat" aria-live="polite">
          {tests.length === 0 && <p className="vs-muted">Ask something a customer would, like &quot;Are you open on Sunday?&quot;</p>}
          {tests.map((t, i) => (
            <React.Fragment key={i}>
              <div className="vs-msg vs-msg--user">{t.q}</div>
              <div className="vs-msg vs-msg--bot">{t.a}</div>
            </React.Fragment>
          ))}
          {asking && <div className="vs-msg vs-msg--bot vs-muted">Thinking…</div>}
        </div>
        <form
          className="vs-ask"
          onSubmit={(e) => {
            e.preventDefault();
            ask();
          }}
        >
          <label className="vs-grow">
            <span className="vs-sr">Test question</span>
            <input value={question} maxLength={300} onChange={(e) => setQuestion(e.target.value)} placeholder="Type a question…" />
          </label>
          <button type="submit" className="vs-btn" disabled={asking || !question.trim()}>Ask</button>
        </form>
      </aside>
    </div>
  );
}
