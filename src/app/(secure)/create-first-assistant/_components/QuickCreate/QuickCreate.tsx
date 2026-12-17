"use client";
import React, { useContext, useMemo, useState } from "react";
import { message } from "antd";
import { useCookies } from "react-cookie";
import "./quick-create.scss";
import TrLoader from "@/app/_components/TrLoader";
import PricingWrapperNew from "@/app/(secure)/home/pricing/_components/PricingWrapperNew";
import { UserDetailsContext } from "@/app/_helpers/client/Context/UserDetailsContext";
import { AssistantType } from "@/app/_helpers/assistant-creation-contants";
import VoiceSetup, { type VoiceProfile, type VoiceCall } from "./VoiceSetup";

/// "Your business" chips. Each maps to the assistantType code store-v2 expects
/// (the same codes the old 5-step flow produced) plus the live-preview copy.
type Business = {
  key: string;
  label: string;
  type: string;
  greeting: string;
  chips: [string, string];
  ask: string;
  reply: string;
};

const BUSINESSES: Business[] = [
  {
    key: "general", label: "General", type: AssistantType.CUSTOMER_SUPPORT_SME_BUSINESS,
    greeting: "Hi! I can answer questions about our services. How can I help?",
    chips: ["What do you offer?", "Opening hours"],
    ask: "Are you open on Saturdays?", reply: "Yes — Saturdays 10:00 to 16:00. Anything else?",
  },
  {
    key: "support", label: "Customer support", type: AssistantType.CUSTOMER_SUPPORT_SME_BUSINESS,
    greeting: "Hi! I'm here to help with any question or problem.",
    chips: ["Track my request", "Talk to a person"],
    ask: "How do I change my plan?", reply: "Open Account → Plan and pick a new one. Want me to walk you through it?",
  },
  {
    key: "store", label: "Online store", type: AssistantType.ECOMMERCE_AGENT_SHOPIFY,
    greeting: "Hi! Looking for something? Tell me what you need.",
    chips: ["Track my order", "Best sellers"],
    ask: "Do you have this in medium?", reply: "Yes, medium is in stock — shall I add it to your cart?",
  },
  {
    key: "dental", label: "Dental clinic", type: AssistantType.BOOKING_AGENT,
    greeting: "Hi! I can answer questions and book appointments. How can I help?",
    chips: ["Book a check-up", "Opening hours"],
    ask: "Can I come in on Friday?", reply: "Sure — 10:00 or 14:30 are free. Which suits you?",
  },
  {
    key: "realestate", label: "Real estate", type: AssistantType.REAL_ESTATE_AGENT,
    greeting: "Hi! Looking to buy or rent? I can show you what's available.",
    chips: ["Book a viewing", "See listings"],
    ask: "Any 2-bedroom flats near the centre?", reply: "Three right now, from $1,450/month. Want to book a viewing?",
  },
  {
    key: "restaurant", label: "Restaurant", type: AssistantType.CUSTOMER_SUPPORT_HOSPITALITY_EXPERT,
    greeting: "Hi! Want to see the menu or book a table?",
    chips: ["See the menu", "Book a table"],
    ask: "Do you have vegan options?", reply: "Yes — five vegan dishes, marked on the menu. Shall I book you a table?",
  },
  {
    key: "it", label: "IT support", type: AssistantType.IT_SUPPORT_SME_BUSINESS,
    greeting: "Hi! Having a technical issue? Let's sort it out together.",
    chips: ["Reset my password", "Report a problem"],
    ask: "I can't log in to my email.", reply: "Let's fix that. Are you seeing an error message, or no response at all?",
  },
  {
    key: "salon", label: "Salon & spa", type: AssistantType.BOOKING_AGENT,
    greeting: "Hi! I can book your next visit or answer any question.",
    chips: ["Book a haircut", "Prices"],
    ask: "Any slots tomorrow afternoon?", reply: "Yes — 15:00 or 16:30. Which one should I hold for you?",
  },
  {
    key: "education", label: "Education", type: AssistantType.CUSTOMER_SUPPORT_SME_BUSINESS,
    greeting: "Hi! Ask me about courses, fees or how to enrol.",
    chips: ["Course list", "How to enrol"],
    ask: "When does the next course start?", reply: "The next intake starts on January 12. Shall I send you the details?",
  },
];

/// "More…" opens this full list of templates.
const MORE_TYPES: { value: string; label: string }[] = [
  { value: AssistantType.CUSTOMER_SUPPORT_SME_BUSINESS, label: "Customer support · General business" },
  { value: AssistantType.CUSTOMER_SUPPORT_HOSPITALITY_EXPERT, label: "Customer support · Hotels & restaurants" },
  { value: AssistantType.CUSTOMER_SUPPORT_REAL_ESTATE, label: "Customer support · Real estate" },
  { value: AssistantType.SALES_AGENT_SME_BUSINESS, label: "Sales · General business" },
  { value: AssistantType.SALES_AGENT_HOSPITALITY_EXPERT, label: "Sales · Hotels & restaurants" },
  { value: AssistantType.SALES_AGENT_REAL_ESTATE, label: "Sales · Real estate" },
  { value: AssistantType.IT_SUPPORT_SME_BUSINESS, label: "IT support · General business" },
  { value: AssistantType.IT_SUPPORT_HOSPITALITY_EXPERT, label: "IT support · Hotels & restaurants" },
  { value: AssistantType.IT_SUPPORT_REAL_ESTATE, label: "IT support · Real estate" },
  { value: AssistantType.REAL_ESTATE_AGENT, label: "Real estate agent" },
  { value: AssistantType.BOOKING_AGENT, label: "Booking agent" },
  { value: AssistantType.ECOMMERCE_AGENT_SHOPIFY, label: "Shopify store assistant" },
  { value: AssistantType.RESEARCH_WEB, label: "Web research assistant" },
];

/// "https://www.acme.co.uk/about" -> "acme.co.uk"
function hostOf(url: string): string {
  try {
    const u = new URL(url.includes("://") ? url : `https://${url}`);
    return u.hostname.includes(".") ? u.hostname.replace(/^www\./, "") : "";
  } catch {
    return "";
  }
}

/// Accepts "acme.com" or "https://acme.com"; returns a full URL or "".
function normalizeUrl(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  try {
    const u = new URL(value.includes("://") ? value : `https://${value}`);
    return u.hostname.includes(".") ? u.toString() : "";
  } catch {
    return "";
  }
}

type Props = {
  /// result of check-plan: undefined while loading, `price` set when active
  plan: any;
  onChooseVoice: () => void;
};

export default function QuickCreate({ plan, onChooseVoice }: Props) {
  const [cookies] = useCookies(["userId"]);
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

  const [name, setName] = useState("");
  const [nameError, setNameError] = useState("");
  const [businessKey, setBusinessKey] = useState("general");
  const [moreType, setMoreType] = useState("");
  const [showMore, setShowMore] = useState(false);
  const [website, setWebsite] = useState("");
  const [websiteError, setWebsiteError] = useState("");
  const [creating, setCreating] = useState(false);
  const [voiceMode, setVoiceMode] = useState(false);

  const business = BUSINESSES.find((b) => b.key === businessKey) ?? BUSINESSES[0];
  const host = hostOf(website);

  const planLoading = plan === undefined;
  const hasPlan = !!plan?.price;
  /// plan caps are stored as strings ("5") and some accounts use "unlimited"
  const rawLimit = userDetails?.plan?.numberOfChatbot;
  const limit = Number(rawLimit);
  const used = Number(userDetails?.noOfChatbotsUserCreated);
  const limitKnown = rawLimit !== undefined && rawLimit !== null && Number.isFinite(limit) && Number.isFinite(used);
  const atLimit = limitKnown && used + 1 > limit;

  const planLine = useMemo(() => {
    if (!limitKnown) return "";
    return `${used} of ${limit} assistants used on your plan`;
  }, [limitKnown, used, limit]);

  function checkName(): string | null {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError("Give your assistant a name.");
      setVoiceMode(false);
      setTimeout(() => document.getElementById("qc-name")?.focus(), 0);
      return null;
    }
    return trimmedName;
  }

  function startVoice() {
    if (!checkName()) return;
    if (website.trim() && !normalizeUrl(website)) {
      setWebsiteError("That doesn't look like a website address. Try something like yourbusiness.com, or leave it empty.");
      document.getElementById("qc-site")?.focus();
      return;
    }
    setVoiceMode(true);
    window.scrollTo({ top: 0 });
  }

  /// `thenUpload` sends the user straight to Data sources after creating;
  /// `voiceProfile` is what the owner said in the voice setup, saved onto the new bot
  async function create(thenUpload = false, voiceProfile?: VoiceProfile, voiceCall?: VoiceCall) {
    const trimmedName = checkName();
    if (!trimmedName) return;
    const learnFrom = normalizeUrl(website);
    if (website.trim() && !learnFrom) {
      setWebsiteError("That doesn't look like a website address. Try something like yourbusiness.com, or leave it empty.");
      document.getElementById("qc-site")?.focus();
      return;
    }
    if (atLimit || !hasPlan) return;

    const assistantType = moreType || business.type;
    /// store-v2 keeps a provided id for new bots, so we know where to send the user next
    const chatbotId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;

    /// Same payload shape as Home.createCustomBot (home/page.tsx), with no
    /// sources: the website is learned in the background after the bot exists.
    const formData = new FormData();
    formData.append("updateChatbot", "false");
    formData.append("isTextUpdated", "false");
    formData.append("chatbotId", chatbotId);
    formData.append("defaultFileList", "[]");
    formData.append("deleteFileList", "[]");
    formData.append("deleteQAList", "[]");
    formData.append("crawledList", "[]");
    formData.append("numberOfCharacterTrained", "0");
    formData.append("deleteCrawlList", "[]");
    formData.append("userId", cookies.userId);
    formData.append("qaList", "[]");
    formData.append("text", "");
    formData.append("chatbotText", trimmedName);
    formData.append("assistantType", assistantType);
    formData.append("botType", "bot-v2");
    formData.append("integrations", "{}");

    setCreating(true);
    /// never leave the user on an endless spinner if the server stalls
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    try {
      const response = await fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}api/store-v2`, {
        method: "POST",
        headers: { cache: "no-store" },
        body: formData,
        signal: controller.signal,
      });
      if (!response.ok) {
        const serverText = await response.text().catch(() => "");
        message.warning(
          serverText && serverText.length < 200
            ? serverText
            : "Something went wrong while creating your assistant. Please try again."
        );
        setCreating(false);
        return;
      }
      if (voiceProfile) {
        const applied = await fetch("/api/onboarding/voice/apply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chatbotId, profile: voiceProfile, call: voiceCall }),
        }).catch(() => null);
        if (!applied?.ok) {
          message.warning("Your assistant was created, but the voice setup wasn't saved. You can add those details in its settings.");
        }
      }
      const chatbot = { id: chatbotId, name: trimmedName, botType: "bot-v2", assistantType };
      const params = new URLSearchParams({
        chatbot: JSON.stringify(chatbot),
        editChatbotSource: thenUpload ? "sources" : "chatbot",
        justCreated: "1",
      });
      if (learnFrom) params.set("learnFrom", learnFrom);
      window.location.href = `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/dashboard?${params.toString()}`;
    } catch (e: any) {
      message.error(
        e?.name === "AbortError"
          ? "Creating your assistant is taking too long. Check My Assistants before trying again."
          : e?.message || "Network error. Please try again."
      );
      setCreating(false);
    } finally {
      clearTimeout(timeout);
    }
  }

  const previewName = name.trim() || "Your assistant";
  const canCreate = hasPlan && !atLimit && !creating;

  return (
    <div className="qc2">
      {creating && (
        <div className="qc2-overlay">
          <TrLoader label="Creating your assistant…" size="large" />
        </div>
      )}

      {voiceMode ? (
        <VoiceSetup
          name={name.trim()}
          host={host}
          canCreate={canCreate}
          onCancel={() => setVoiceMode(false)}
          onCreate={(profile, call) => create(false, profile, call)}
        />
      ) : (
      <div className="qc2-split">
        {/* LEFT: the form */}
        <section className="qc2-form">
          <a href="/chatbot" className="qc2-back">← My Assistants</a>
          <h1>Create your assistant</h1>
          <p className="qc2-sub">Only the name is needed. Watch it come to life on the right.</p>

          <div className="qc2-block">
            <label htmlFor="qc-name" className="qc2-q">
              Assistant name <span className="qc2-req">Required</span>
            </label>
            <input
              id="qc-name"
              className={`qc2-name${nameError ? " is-invalid" : ""}`}
              placeholder="e.g. Front desk assistant"
              autoComplete="off"
              maxLength={60}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") create();
              }}
            />
            {nameError && <p className="qc2-error" role="alert">{nameError}</p>}
          </div>

          <div className="qc2-block">
            <span className="qc2-q" id="qc-type-label">Type</span>
            <div className="qc2-types" role="radiogroup" aria-labelledby="qc-type-label">
              <button type="button" role="radio" aria-checked="true" className="qc2-type is-on">
                <span className="qc2-type-icon is-blue" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="8" width="16" height="12" rx="3" /><path d="M12 4v4M9.5 13.5v1M14.5 13.5v1M9.5 17h5M2 13v3M22 13v3" /><circle cx="12" cy="3.5" r="1" /></svg>
                </span>
                <span>
                  <span className="qc2-type-title">Chatbot</span>
                  <span className="qc2-type-hint">Website, WhatsApp, Telegram</span>
                </span>
              </button>
              <button type="button" role="radio" aria-checked="false" className="qc2-type" onClick={onChooseVoice}>
                <span className="qc2-type-icon is-lilac" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#5b45d6" strokeWidth="2"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z" /></svg>
                </span>
                <span>
                  <span className="qc2-type-title">Voicebot</span>
                  <span className="qc2-type-hint">Answers phone calls</span>
                </span>
              </button>
            </div>
          </div>

          <div className="qc2-block">
            <span className="qc2-q" id="qc-biz-label">
              Your business <span className="qc2-opt">Optional</span>
            </span>
            <div className="qc2-chips" role="radiogroup" aria-labelledby="qc-biz-label">
              {BUSINESSES.map((b) => {
                const on = !moreType && b.key === businessKey;
                return (
                  <button
                    key={b.key}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    className={`qc2-chip${on ? " is-on" : ""}`}
                    onClick={() => {
                      setBusinessKey(b.key);
                      setMoreType("");
                      setShowMore(false);
                    }}
                  >
                    {b.label}
                  </button>
                );
              })}
              <button
                type="button"
                className={`qc2-chip${moreType || showMore ? " is-on" : ""}`}
                aria-expanded={showMore}
                onClick={() => setShowMore((v) => !v)}
              >
                More…
              </button>
            </div>
            {showMore && (
              <select
                className="qc2-select"
                aria-label="Pick a template"
                value={moreType}
                onChange={(e) => setMoreType(e.target.value)}
              >
                <option value="">Pick a template…</option>
                {MORE_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="qc2-block">
            <label htmlFor="qc-site" className="qc2-q">
              Teach it <span className="qc2-opt">Optional · or later</span>
            </label>
            <div className={`qc2-teach${websiteError ? " is-invalid" : ""}`}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#7a7168" strokeWidth="2" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20" />
              </svg>
              <input
                id="qc-site"
                type="url"
                inputMode="url"
                autoComplete="off"
                placeholder="Your website, e.g. yourbusiness.com"
                value={website}
                onChange={(e) => {
                  setWebsite(e.target.value);
                  if (websiteError) setWebsiteError("");
                }}
              />
              <button
                type="button"
                className="qc2-upload"
                disabled={!canCreate}
                title="Creates the assistant, then opens Data sources so you can add files"
                onClick={() => create(true)}
              >
                Upload files
              </button>
            </div>
            {websiteError ? (
              <p className="qc2-error" role="alert">{websiteError}</p>
            ) : (
              host && <p className="qc2-help">It will read {host} right after you create it.</p>
            )}
          </div>

          <div className="vs-entry">
            <button
              type="button"
              className="vs-entry__mic"
              onClick={startVoice}
              disabled={!canCreate}
              aria-label="Set it up by talking"
            >
              <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
            </button>
            <div className="vs-entry__text">
              <div className="vs-entry__kicker">Optional · about 2 minutes</div>
              <h2>Or set it up by talking</h2>
              <p>
                Tap the mic and answer a few questions out loud: what you offer, your hours, how bookings work, how it
                should sound. Torri fills in the setup, and you check everything before it goes live.
              </p>
            </div>
          </div>

          <div className="qc2-foot">
            {planLoading ? (
              <TrLoader label="Checking your plan…" />
            ) : !hasPlan ? (
              <p className="qc2-note" role="note">
                Choose a plan below to create your assistant. Once it&apos;s active you&apos;ll come back here to finish.
              </p>
            ) : (
              <>
                {atLimit && (
                  <p className="qc2-note is-warn" role="alert">
                    You&apos;ve used all {limit} assistants on your plan. <a href="/home/pricing">Upgrade to add more</a>, or delete one you no longer need.
                  </p>
                )}
                <div className="qc2-cta-row">
                  <button type="button" className="qc2-create" onClick={() => create()} disabled={!canCreate}>
                    Create assistant
                  </button>
                  <span className="qc2-cta-note">Goes live on your website. Add WhatsApp after.</span>
                </div>
                {planLine && <span className="qc2-plan-line">{planLine}</span>}
              </>
            )}
          </div>
        </section>

        {/* RIGHT: live preview on a sample website */}
        <section className="qc2-preview" aria-label="Live preview of your assistant">
          <div className="qc2-preview-head">
            <span className="qc2-preview-title">How customers will see it</span>
            <span className="qc2-live"><span aria-hidden="true" />Live preview</span>
          </div>

          <div className="qc2-browser">
            <div className="qc2-browser-bar">
              <span className="qc2-dots" aria-hidden="true"><i /><i /><i /></span>
              <span className="qc2-url">{host || "yourbusiness.com"}</span>
            </div>
            <div className="qc2-site" aria-hidden="true">
              <div className="qc2-site-nav"><span /><span><i /><i /><i /></span></div>
              <div className="qc2-bar qc2-bar--h1" />
              <div className="qc2-bar qc2-bar--h2" />
              <div className="qc2-bar qc2-bar--p1" />
              <div className="qc2-bar qc2-bar--p2" />
              <div className="qc2-bar qc2-bar--btn" />
              <div className="qc2-cards"><span /><span /></div>
            </div>

            <div className="qc2-widget" key={business.key + moreType}>
              <div className="qc2-widget-head">
                <span className="qc2-widget-avatar" aria-hidden="true">
                  <svg width="24" height="24" viewBox="0 0 40 40"><circle cx="20" cy="21" r="11" fill="#eef2ff" /><rect x="12" y="17" width="16" height="7" rx="3.5" fill="#1e1b4b" /><circle cx="16.5" cy="20.5" r="1.6" fill="#60a5fa" /><circle cx="23.5" cy="20.5" r="1.6" fill="#60a5fa" /></svg>
                  <i />
                </span>
                <div className="qc2-widget-id">
                  <div className="qc2-widget-name">{previewName}</div>
                  <div className="qc2-widget-status">Replies instantly</div>
                </div>
                <span className="qc2-widget-x" aria-hidden="true">×</span>
              </div>
              <div className="qc2-widget-body">
                <div className="qc2-msg qc2-msg--bot">{business.greeting}</div>
                <div className="qc2-widget-chips">
                  {business.chips.map((c) => (
                    <span key={c}>{c}</span>
                  ))}
                </div>
                <div className="qc2-msg qc2-msg--user">{business.ask}</div>
                <div className="qc2-msg qc2-msg--bot">{business.reply}</div>
              </div>
              <div className="qc2-widget-input">
                <span>Type a message…</span>
                <span className="qc2-send" aria-hidden="true">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2"><path d="m22 2-7 20-4-9-9-4z" /><path d="M22 2 11 13" /></svg>
                </span>
              </div>
            </div>
            <span className="qc2-launcher" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
            </span>
          </div>
        </section>
      </div>
      )}

      {!voiceMode && !planLoading && !hasPlan && (
        <section className="qc2-plan" aria-label="Choose a plan">
          <h2>Choose a plan to create your assistant</h2>
          <PricingWrapperNew firstPurchase={true} />
        </section>
      )}
    </div>
  );
}
