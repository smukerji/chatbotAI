import React, { useContext } from "react";
import "./security.scss";
import { Switch, message } from "antd";
import { useCookies } from "react-cookie";
import { ChatbotSettingContext } from "@/app/_helpers/client/Context/ChatbotSettingContext";
import {
  defaultBotVisibility,
  defaultRateLimit,
  defaultRateLimitMessage,
  defaultRateLimitTime,
} from "@/app/_helpers/constant";

function Security({ chatbotId }: any) {
  const [cookies, setCookies] = useCookies(["userId"]);

  /// get the bot settings context
  const botSettingContext: any = useContext(ChatbotSettingContext);
  const botSettings = botSettingContext?.chatbotSettings;

  const onChange = (checked: boolean) => {
    console.log(`switch to ${checked}`);
    botSettingContext?.handleChange("allowIframe")(checked);
  };

  const handleSave = async () => {
    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/setting/api`,
        {
          method: "PUT",
          body: JSON.stringify({
            chatbotId: chatbotId,
            userId: cookies?.userId,
            botVisibility: botSettings?.botVisibility
              ? botSettings?.botVisibility
              : defaultBotVisibility,
            allowIframe: botSettings?.allowIframe
              ? botSettings?.allowIframe
              : false,
            rateLimit: botSettings?.rateLimit
              ? botSettings?.rateLimit
              : defaultRateLimit,
            rateLimitTime: botSettings?.rateLimitTime
              ? botSettings?.rateLimitTime
              : defaultRateLimitTime,
            rateLimitMessage: botSettings?.rateLimitMessage
              ? botSettings?.rateLimitMessage
              : defaultRateLimitMessage,
          }),
          next: { revalidate: 0 },
        }
      );
      if (!res.ok) {
        throw await res.json();
      }
      /// displaying status
      const data = await res.json();

      message.success(data?.message);
    } catch (error: any) {
      message.error(error?.message);
    }
  };
  const visibility = botSettings?.botVisibility ? botSettings?.botVisibility : defaultBotVisibility;
  const limit = botSettings?.rateLimit ?? defaultRateLimit;
  const per = botSettings?.rateLimitTime ?? defaultRateLimitTime;
  const isPublic = visibility === "Public";

  return (
    <div className="security-container st-page">
      <section className={`st-card st-status${isPublic ? "" : " is-private"}`}>
        <span className="st-status__icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
        </span>
        <div>
          <div className="st-status__title">{isPublic ? "Your assistant is live and protected" : "Your assistant is private"}</div>
          <div className="st-help">
            {isPublic ? "Public" : "Only you can chat"} · {limit} messages every {per} seconds per visitor
          </div>
        </div>
      </section>

      <section className="st-card">
        <h2 className="st-h">Who can chat</h2>
        <div className="st-choice">
          {[
            { v: "Public", t: "Public", d: "Anyone with the link or on your website can chat." },
            { v: "Private", t: "Private", d: "Only you, from this dashboard." },
          ].map((o) => (
            <button
              key={o.v}
              className={`st-choice__opt${visibility === o.v ? " is-on" : ""}`}
              aria-pressed={visibility === o.v}
              onClick={() => botSettingContext?.handleChange("botVisibility")(o.v)}
            >
              <span className="st-choice__top">
                <span className="st-choice__title">{o.t}</span>
                <span className="st-radio" aria-hidden="true" />
              </span>
              <span className="st-help">{o.d}</span>
            </button>
          ))}
        </div>
        <div className="st-toggle-row">
          <div>
            <div className="st-toggle-row__title">Only allow the widget on specific domains</div>
            <div className="st-help">Stops other websites from embedding your assistant.</div>
          </div>
          <Switch
            onChange={onChange}
            checked={botSettings?.allowIframe ? botSettings?.allowIframe : false}
            aria-label="Only allow the widget on specific domains"
          />
        </div>
      </section>

      <section className="st-card">
        <h2 className="st-h">Spam limits</h2>
        <p className="st-sub">Stop one visitor from using up your messages. Doesn&apos;t apply to you on torri.ai.</p>
        <div className="st-inline">
          Allow
          <input
            className="st-input st-input--num"
            type="number"
            min={1}
            aria-label="Messages allowed"
            value={botSettings?.rateLimit ?? defaultRateLimit}
            onChange={(e) => botSettingContext?.handleChange("rateLimit")(e.target.value)}
          />
          messages every
          <input
            className="st-input st-input--num"
            type="number"
            min={1}
            aria-label="Seconds"
            value={botSettings?.rateLimitTime ?? defaultRateLimitTime}
            onChange={(e) => botSettingContext?.handleChange("rateLimitTime")(e.target.value)}
          />
          seconds
        </div>
        <label className="st-field">
          <span className="st-label">Message shown when the limit is hit</span>
          <input
            className="st-input"
            type="text"
            value={botSettings?.rateLimitMessage ?? defaultRateLimitMessage}
            onChange={(e) => botSettingContext?.handleChange("rateLimitMessage")(e.target.value)}
          />
        </label>
        <div className="st-actions">
          <button className="st-btn" onClick={handleSave}>
            Save changes
          </button>
        </div>
      </section>
    </div>
  );
}

export default Security;
