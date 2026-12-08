"use client";
import React, { useContext, useMemo, useState } from "react";
import { message } from "antd";
import { useCookies } from "react-cookie";
import "./quick-create.scss";
import TrLoader from "@/app/_components/TrLoader";
import PricingWrapperNew from "@/app/(secure)/home/pricing/_components/PricingWrapperNew";
import { UserDetailsContext } from "@/app/_helpers/client/Context/UserDetailsContext";
import { AssistantType } from "@/app/_helpers/assistant-creation-contants";

/// Industries the per-industry assistant types exist for.
const INDUSTRIES = [
  { value: "sme-business", label: "General business" },
  { value: "hospitality-expert", label: "Hotels & restaurants" },
  { value: "real-estate", label: "Real estate" },
] as const;
type Industry = (typeof INDUSTRIES)[number]["value"];

type Goal = {
  key: string;
  title: string;
  hint: string;
  icon: React.ReactNode;
  /// colour family for the icon tile + selected state (see quick-create.scss)
  tone: "blue" | "orange" | "green" | "pink" | "cyan" | "amber";
  /// live-preview copy: greeting tail after "Hi! I'm {name}.", a sample
  /// customer message and two suggestion chips
  greeting: string;
  sample: string;
  chips: [string, string];
  /// assistant type prefix combined with the industry, or a fixed type
  prefix?: "cs-agent" | "sales-agent" | "it-agent";
  fixedType?: string;
};

const stroke = {
  width: 22,
  height: 22,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  "aria-hidden": true,
} as const;

const GOALS: Goal[] = [
  {
    key: "support",
    title: "Answer customer questions",
    hint: "FAQs, opening hours, policies",
    prefix: "cs-agent",
    tone: "blue",
    greeting: "Ask me anything about our services, hours or prices.",
    sample: "Are you open on Saturdays?",
    chips: ["What do you offer?", "Where are you located?"],
    icon: (
      <svg {...stroke}>
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
    ),
  },
  {
    key: "sales",
    title: "Get more leads & sales",
    hint: "Recommend and collect contacts",
    prefix: "sales-agent",
    tone: "orange",
    greeting: "Looking for the right option? I can help you choose.",
    sample: "Which plan is best for a small team?",
    chips: ["See pricing", "Talk to sales"],
    icon: (
      <svg {...stroke}>
        <path d="M3 3v18h18" />
        <path d="m7 14 4-4 4 4 5-5" />
      </svg>
    ),
  },
  {
    key: "booking",
    title: "Book appointments",
    hint: "Take bookings in the chat",
    fixedType: AssistantType.BOOKING_AGENT,
    tone: "green",
    greeting: "Want to book an appointment? I can find you a time.",
    sample: "Can I come in tomorrow afternoon?",
    chips: ["Book a visit", "Change my booking"],
    icon: (
      <svg {...stroke}>
        <rect x="3" y="4" width="18" height="18" rx="2" />
        <path d="M16 2v4M8 2v4M3 10h18" />
      </svg>
    ),
  },
  {
    key: "shop",
    title: "Help shoppers on my store",
    hint: "Shopify — connect it after",
    fixedType: AssistantType.ECOMMERCE_AGENT_SHOPIFY,
    tone: "pink",
    greeting: "Looking for a product? Tell me what you need.",
    sample: "Do you have this in a medium size?",
    chips: ["Track my order", "Best sellers"],
    icon: (
      <svg {...stroke}>
        <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z" />
        <path d="M3 6h18M16 10a4 4 0 0 1-8 0" />
      </svg>
    ),
  },
  {
    key: "it",
    title: "IT & tech help",
    hint: "Troubleshoot for your users",
    prefix: "it-agent",
    tone: "cyan",
    greeting: "Having a technical issue? Let's sort it out together.",
    sample: "I can't log in to my account.",
    chips: ["Reset my password", "Report a problem"],
    icon: (
      <svg {...stroke}>
        <rect x="2" y="3" width="20" height="14" rx="2" />
        <path d="M8 21h8M12 17v4" />
      </svg>
    ),
  },
  {
    key: "property",
    title: "Property inquiries",
    hint: "Listings, viewings, rentals",
    fixedType: AssistantType.REAL_ESTATE_AGENT,
    tone: "amber",
    greeting: "Looking to buy or rent? I can show you what's available.",
    sample: "Any 2-bedroom flats near the city centre?",
    chips: ["Book a viewing", "See listings"],
    icon: (
      <svg {...stroke}>
        <path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      </svg>
    ),
  },
];

/// Plain-language names for the "pick a template manually" list.
const ADVANCED_TYPES: { value: string; label: string }[] = [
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

const HOSPITALITY_WORDS = ["hotel", "resort", "restaurant", "cafe", "bistro", "inn", "hostel", "bnb", "travel", "hospitality", "dining", "kitchen", "bar"];
const REAL_ESTATE_WORDS = ["realty", "realestate", "estate", "property", "properties", "homes", "housing", "rental", "rentals", "realtor", "apartments"];

/// "https://www.acme-dental.co.uk/about" -> "acme-dental.co.uk"
function hostOf(url: string): string {
  try {
    const u = new URL(url.includes("://") ? url : `https://${url}`);
    return u.hostname.replace(/^www\./, "");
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
    if (!u.hostname.includes(".")) return "";
    return u.toString();
  } catch {
    return "";
  }
}

/// "acme-dental.co.uk" -> "Acme Dental Assistant"
function nameFromHost(host: string): string {
  const base = host.split(".")[0] || "";
  const words = base.split(/[-_]+/).filter(Boolean);
  if (!words.length) return "";
  return `${words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ")} Assistant`;
}

function guessIndustry(text: string): Industry {
  const t = text.toLowerCase();
  if (REAL_ESTATE_WORDS.some((w) => t.includes(w))) return "real-estate";
  if (HOSPITALITY_WORDS.some((w) => t.includes(w))) return "hospitality-expert";
  return "sme-business";
}

/// The one function that turns the user's plain choices into the
/// assistantType code store-v2 expects (same codes as the old 5-step flow).
export function resolveAssistantType(goal: Goal, industry: Industry, advancedType: string): string {
  if (advancedType) return advancedType;
  if (goal.fixedType) return goal.fixedType;
  return `${goal.prefix}-${industry}`;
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

  const [website, setWebsite] = useState("");
  const [skipWebsite, setSkipWebsite] = useState(false);
  const [goalKey, setGoalKey] = useState<string>("support");
  const [industry, setIndustry] = useState<Industry>("sme-business");
  const [industryTouched, setIndustryTouched] = useState(false);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [advancedType, setAdvancedType] = useState("");
  const [creating, setCreating] = useState(false);
  const [nameError, setNameError] = useState("");
  const [websiteError, setWebsiteError] = useState("");

  const goal = GOALS.find((g) => g.key === goalKey) ?? GOALS[0];
  const host = hostOf(website);
  const usesIndustry = !advancedType && !!goal.prefix;

  /// pre-fill name + industry from the website until the user edits them
  const onWebsiteChange = (value: string) => {
    setWebsite(value);
    setWebsiteError("");
    const h = hostOf(value);
    if (!nameTouched) setName(h ? nameFromHost(h) : "");
    if (!industryTouched) setIndustry(guessIndustry(h));
  };

  const onNameChange = (value: string) => {
    setName(value);
    setNameTouched(true);
    if (!industryTouched && !host) setIndustry(guessIndustry(value));
    if (nameError) setNameError("");
  };

  const planLoading = plan === undefined;
  const hasPlan = !!plan?.price;
  /// plan caps are stored as strings ("5") and some accounts use "unlimited"
  const rawLimit = userDetails?.plan?.numberOfChatbot;
  const limit = Number(rawLimit);
  const used = Number(userDetails?.noOfChatbotsUserCreated);
  const limitKnown = rawLimit !== undefined && rawLimit !== null && Number.isFinite(limit) && Number.isFinite(used);
  const atLimit = limitKnown && used + 1 > limit;

  const planLine = useMemo(() => {
    const planName = userDetails?.plan?.name;
    if (!limitKnown) return planName ? `${capitalize(planName)} plan` : "";
    return `${planName ? capitalize(planName) + " plan · " : ""}${used} of ${limit} assistants used`;
  }, [userDetails?.plan?.name, limitKnown, used, limit]);

  async function create() {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError("Give your assistant a name.");
      document.getElementById("qc-name")?.focus();
      return;
    }
    const learnFrom = skipWebsite ? "" : normalizeUrl(website);
    if (!skipWebsite && website.trim() && !learnFrom) {
      setWebsiteError("That doesn't look like a website address — try something like acme.com, or skip it.");
      document.getElementById("qc-site")?.focus();
      return;
    }
    if (atLimit) return;

    const assistantType = resolveAssistantType(goal, industry, advancedType);
    /// store-v2 keeps a provided id for new bots (it only generates one when it
    /// receives the string "undefined"), so we know where to send the user next.
    const chatbotId =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;

    /// Same payload shape as Home.createCustomBot (home/page.tsx), with no sources:
    /// the website is learned in the background after the bot exists.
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
      const chatbot = { id: chatbotId, name: trimmedName, botType: "bot-v2", assistantType };
      const params = new URLSearchParams({
        chatbot: JSON.stringify(chatbot),
        editChatbotSource: "chatbot",
        justCreated: "1",
      });
      if (learnFrom) params.set("learnFrom", learnFrom);
      window.location.href = `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/dashboard?${params.toString()}`;
    } catch (e: any) {
      message.error(
        e?.name === "AbortError"
          ? "Creating your assistant is taking too long. Check My Assistants before trying again."
          : e?.message || "Network error — please try again."
      );
      setCreating(false);
    } finally {
      clearTimeout(timeout);
    }
  }

  /// progress: each of the three questions counts once it has a usable answer
  const stepsDone = [skipWebsite || !!host, !!advancedType || !!goalKey, name.trim().length > 0];
  const previewName = name.trim() || "Your assistant";
  const previewInitials =
    previewName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join("") || "AI";

  return (
    <div className="qc-root">
      {creating && (
        <div className="qc-overlay">
          <TrLoader label="Creating your assistant…" size="large" />
        </div>
      )}
      <div className="qc-layout">
      <main className="qc-main">
        <div className="qc-intro">
          <span className="qc-badge">
            <SparkleIcon />
            Ready in under a minute
          </span>
          <h1>
            Build your AI assistant
            <span className="qc-gradient-text">in three simple steps</span>
          </h1>
          <p>Tell us about your business and watch your assistant come to life — you can change anything later.</p>
        </div>

        <div
          className="qc-progress"
          role="progressbar"
          aria-label="Setup progress"
          aria-valuemin={0}
          aria-valuemax={3}
          aria-valuenow={stepsDone.filter(Boolean).length}
        >
          {stepsDone.map((done, i) => (
            <span key={i} className={`qc-progress-seg qc-seg-${i + 1}${done ? " qc-done" : ""}`} />
          ))}
        </div>

        {/* 1. website */}
        <section className="qc-section">
          <div className="qc-step-head">
            <span className="qc-step-num qc-num-1" aria-hidden="true">1</span>
            <label htmlFor="qc-site" className="qc-q">What&apos;s your business website?</label>
          </div>
          {skipWebsite ? (
            <div className="qc-skipped">
              <span>No website — you can add documents or text after creating.</span>
              <button type="button" className="qc-link" onClick={() => setSkipWebsite(false)}>
                Add a website
              </button>
            </div>
          ) : (
            <>
              <div className={`qc-input-wrap${websiteError ? " qc-invalid" : ""}`}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20" />
                </svg>
                <input
                  id="qc-site"
                  type="url"
                  inputMode="url"
                  /// off: browser form-history autofill silently pre-filled old
                  /// test values (and drove the industry guess from them)
                  autoComplete="off"
                  placeholder="yourbusiness.com"
                  value={website}
                  onChange={(e) => onWebsiteChange(e.target.value)}
                />
                {host && !websiteError && <span className="qc-ok">✓ Looks good</span>}
              </div>
              {websiteError ? (
                <p className="qc-error" role="alert">{websiteError}</p>
              ) : (
                <div className="qc-help-row">
                  <span>We&apos;ll read your pages so your assistant knows your business.</span>
                  <button
                    type="button"
                    className="qc-link"
                    onClick={() => {
                      setSkipWebsite(true);
                      setWebsiteError("");
                    }}
                  >
                    No website? Skip
                  </button>
                </div>
              )}
            </>
          )}
        </section>

        {/* 2. goal */}
        <section className="qc-section">
          <div className="qc-step-head">
            <span className="qc-step-num qc-num-2" aria-hidden="true">2</span>
            <span className="qc-q" id="qc-goal-label">What should your assistant do?</span>
          </div>
          <div className="qc-goals" role="radiogroup" aria-labelledby="qc-goal-label">
            {GOALS.map((g) => {
              const selected = !advancedType && g.key === goalKey;
              return (
                <button
                  key={g.key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`qc-goal qc-tone-${g.tone}${selected ? " qc-selected" : ""}`}
                  onClick={() => {
                    setGoalKey(g.key);
                    setAdvancedType("");
                  }}
                >
                  {selected && (
                    <span className="qc-goal-check" aria-hidden="true">
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    </span>
                  )}
                  <span className="qc-goal-icon">{g.icon}</span>
                  <span className="qc-goal-title">{g.title}</span>
                  <span className="qc-goal-hint">{g.hint}</span>
                </button>
              );
            })}
          </div>
          {usesIndustry && (
            <div className="qc-industry">
              <label htmlFor="qc-industry">Industry:</label>
              <select
                id="qc-industry"
                value={industry}
                onChange={(e) => {
                  setIndustry(e.target.value as Industry);
                  setIndustryTouched(true);
                }}
              >
                {INDUSTRIES.map((i) => (
                  <option key={i.value} value={i.value}>
                    {i.label}
                  </option>
                ))}
              </select>
              {!industryTouched && host && <span>suggested from your website</span>}
            </div>
          )}
        </section>

        {/* 3. name */}
        <section className="qc-section">
          <div className="qc-step-head">
            <span className="qc-step-num qc-num-3" aria-hidden="true">3</span>
            <label htmlFor="qc-name" className="qc-q">Give it a name</label>
          </div>
          <input
            id="qc-name"
            className={`qc-input${nameError ? " qc-invalid" : ""}`}
            placeholder="e.g. Acme Support"
            autoComplete="off"
            maxLength={60}
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
          />
          {nameError ? (
            <p className="qc-error" role="alert">{nameError}</p>
          ) : (
            <span className="qc-help">Customers see this name in the chat window.</span>
          )}
        </section>

        <details className="qc-more">
          <summary>More options</summary>
          <div className="qc-more-body">
            <label htmlFor="qc-advanced">Use a specific template</label>
            <select id="qc-advanced" value={advancedType} onChange={(e) => setAdvancedType(e.target.value)}>
              <option value="">Use my answer above (recommended)</option>
              {ADVANCED_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            <p className="qc-help">
              Files, text, Q&amp;A, a logo and integrations like Shopify or WhatsApp can all be added from the dashboard after
              your assistant is created.
            </p>
          </div>
        </details>

        {/* create / plan */}
        {planLoading ? (
          <TrLoader label="Checking your plan…" />
        ) : !hasPlan ? (
          <div className="qc-limit qc-plan-note" role="note">
            Choose a plan below to create your assistant — once it&apos;s active you&apos;ll come back here to finish.
          </div>
        ) : (
          <div className="qc-cta">
            {atLimit && (
              <div className="qc-limit" role="alert">
                You&apos;ve used all {limit} assistants on your plan.{" "}
                <a href="/home/pricing">Upgrade to add more</a>, or delete one you no longer need.
              </div>
            )}
            <button type="button" className="qc-create" onClick={create} disabled={creating || atLimit}>
              <SparkleIcon size={18} />
              Create my assistant
            </button>
            {planLine && <span className="qc-plan-line">{planLine}</span>}
          </div>
        )}

        <button type="button" className="qc-link qc-voice" onClick={onChooseVoice}>
          Building a voice agent instead? →
        </button>
      </main>

      {/* live preview of the customer-facing chat widget */}
      <aside className="qc-preview" aria-label="Live preview of your assistant">
        <div className="qc-preview-label">
          <span className="qc-live-dot" aria-hidden="true" />
          Live preview
        </div>
        <div className={`qc-widget-frame qc-tone-${goal.tone}`}>
          <div className="qc-widget">
            <div className="qc-widget-head">
              <span className="qc-widget-avatar" aria-hidden="true">{previewInitials}</span>
              <div className="qc-widget-id">
                <span className="qc-widget-name">{previewName}</span>
                <span className="qc-widget-status">
                  <span className="qc-status-dot" aria-hidden="true" />
                  Online · replies instantly
                </span>
              </div>
            </div>
            <div className="qc-widget-body">
              <div className="qc-bubble qc-bot" key={`greet-${goal.key}`}>
                Hi! I&apos;m {previewName}. {goal.greeting}
              </div>
              <div className="qc-bubble qc-user" key={`sample-${goal.key}`}>
                {goal.sample}
              </div>
              <div className="qc-typing" aria-label="Assistant is typing">
                <span />
                <span />
                <span />
              </div>
              <div className="qc-chips">
                {goal.chips.map((c) => (
                  <span key={c} className="qc-chip">
                    {c}
                  </span>
                ))}
              </div>
            </div>
            <div className="qc-widget-input">
              <span className="qc-fake-input">Type a message…</span>
              <span className="qc-send" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <path d="m22 2-7 20-4-9-9-4z" />
                  <path d="M22 2 11 13" />
                </svg>
              </span>
            </div>
          </div>
        </div>
        <div className="qc-preview-note">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="12" cy="12" r="10" />
            <path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20" />
          </svg>
          {!skipWebsite && host ? (
            <span>
              Will learn from <b>{host}</b> right after you create it
            </span>
          ) : (
            <span>Add knowledge anytime from Sources on the dashboard</span>
          )}
        </div>
      </aside>
      </div>

      {!planLoading && !hasPlan && (
        <section className="qc-plan" aria-label="Choose a plan">
          <h2>Choose a plan to create your assistant</h2>
          <div className="qc-pricing">
            <PricingWrapperNew firstPurchase={true} />
          </div>
        </section>
      )}
    </div>
  );
}

function SparkleIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
      <path d="M12 3l1.9 5.8L20 10l-6.1 1.2L12 17l-1.9-5.8L4 10l6.1-1.2z" />
    </svg>
  );
}

function capitalize(s: string) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
