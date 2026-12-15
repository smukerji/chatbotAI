import React, { useContext, useState } from "react";
import "./lead.scss";
import { Switch, message } from "antd";
import { useCookies } from "react-cookie";
import { ChatbotSettingContext } from "../../../../../../../_helpers/client/Context/ChatbotSettingContext";
import {
  defaultLeadTitle,
  defaultLeadUserDetails,
} from "../../../../../../../_helpers/constant";

function Lead({ chatbotId }: any) {
  const [cookies, setCookies] = useCookies(["userId"]);

  /// get the bot settings context
  const botSettingContext: any = useContext(ChatbotSettingContext);
  const botSettings = botSettingContext?.chatbotSettings;

  // To check switch value. Initially all false.
  const [switchValue, setSwitchValue] = useState({
    name: false,
    email: false,
    number: false,
  });

  // Radio  button group for selecting the type of lead source. Default is do-not-collect
  // const [collectUserDetail, setCollectUserDetail] = useState("do-not-collect");
  const onChange = (e: any) => {
    botSettingContext?.handleChange("userDetails")(e.target.value);
  };

  // State for initially setup all leads field values
  const [leadFieldValues, setLeadFieldValues] = useState({
    name: "Name",
    email: "Email",
    number: "Number",
  });

  // Save btn functionality

  const updateLeads = async () => {
    try {
      if (
        (botSettings?.userDetails === "collect" ||
          botSettings?.userDetails === "mandatory") &&
        botSettings?.leadFields?.name?.isChecked === false &&
        botSettings?.leadFields?.email?.isChecked === false &&
        botSettings?.leadFields?.number?.isChecked === false
      ) {
        message.error("Please, enable any one lead fields.");
        return;
      }
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/setting/api`,
        {
          method: "PUT",
          body: JSON.stringify({
            chatbotId: chatbotId,
            userId: cookies?.userId,
            leadTitle: botSettings?.leadTitle
              ? botSettings?.leadTitle
              : defaultLeadTitle,
            userDetails: botSettings?.userDetails
              ? botSettings?.userDetails
              : defaultLeadUserDetails,
            leadFields: botSettings?.leadFields,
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

  const mode = botSettings?.userDetails ? botSettings?.userDetails : defaultLeadUserDetails;
  const title = botSettings?.leadTitle ? botSettings?.leadTitle : defaultLeadTitle;
  const fields = botSettings?.leadFields ?? {};
  const setField = (key: "name" | "email" | "number", patch: Record<string, any>) => {
    botSettingContext?.handleChange("leadFields")({
      ...fields,
      [key]: { ...(fields?.[key] ?? {}), ...patch },
    });
  };
  const FIELD_META: { key: "name" | "email" | "number"; label: string; reset: string; locked?: boolean }[] = [
    { key: "name", label: "Name", reset: "name" },
    { key: "email", label: "Email address", reset: "email", locked: true },
    { key: "number", label: "Phone number", reset: "number" },
  ];
  const MODES = [
    { v: "do-not-collect", t: "Don't collect", d: "Never show the contact form." },
    { v: "collect", t: "Optional", d: "Visitors can skip the form and keep chatting." },
    { v: "mandatory", t: "Required", d: "Visitors fill in the form before chatting." },
  ];
  const off = mode === "do-not-collect";
  const shown = FIELD_META.filter((f) => fields?.[f.key]?.isChecked);

  return (
    <div className="lead-container st-page st-split">
      <div className="st-split__main">
        <section className="st-card">
          <h2 className="st-h">Collect leads</h2>
          <p className="st-sub">Ask visitors for their contact details so you can follow up.</p>
          <div className="st-choice st-choice--3">
            {MODES.map((o) => (
              <button
                key={o.v}
                className={`st-choice__opt${mode === o.v ? " is-on" : ""}`}
                aria-pressed={mode === o.v}
                onClick={() => onChange({ target: { value: o.v } })}
              >
                <span className="st-choice__top">
                  <span className="st-choice__title">{o.t}</span>
                  <span className="st-radio" aria-hidden="true" />
                </span>
                <span className="st-help">{o.d}</span>
              </button>
            ))}
          </div>
        </section>

        <section className={`st-card${off ? " is-muted" : ""}`}>
          <div className="st-head-row">
            <div>
              <h2 className="st-h">Form</h2>
              <p className="st-sub">What the form says and which details it asks for.</p>
            </div>
          </div>
          <label className="st-field">
            <span className="st-label">
              Form title
              <button className="st-link" onClick={() => botSettingContext?.handleChange("leadTitle")(defaultLeadTitle)}>
                Reset
              </button>
            </span>
            <input
              type="text"
              className="st-input"
              placeholder="Let us know how to contact you"
              value={title}
              onChange={(e) => botSettingContext?.handleChange("leadTitle")(e.target.value)}
            />
          </label>
          <div className="st-fields">
            {FIELD_META.map((f) => {
              const on = !!fields?.[f.key]?.isChecked;
              return (
                <div key={f.key} className={`st-fieldrow${on ? " is-on" : ""}`}>
                  <div className="st-fieldrow__head">
                    <span className="st-fieldrow__name">
                      {f.label}
                      {f.locked ? <span className="st-req">Always asked</span> : null}
                    </span>
                    <Switch
                      checked={on}
                      disabled={f.locked}
                      onChange={(checked) => setField(f.key, { isChecked: checked })}
                      aria-label={`Ask for ${f.label}`}
                    />
                  </div>
                  {on ? (
                    <div className="st-fieldrow__label">
                      <input
                        type="text"
                        className="st-input"
                        aria-label={`${f.label} label shown to visitors`}
                        value={fields?.[f.key]?.value ?? ""}
                        onChange={(e) => setField(f.key, { value: e.target.value })}
                      />
                      <button className="st-link" onClick={() => setField(f.key, { value: f.reset })}>
                        Reset
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <aside className="st-card st-preview">
        <div className="st-preview__label">How it looks for visitors</div>
        {off ? (
          <div className="st-preview__off">The contact form is turned off. The assistant can still save details people share in the chat.</div>
        ) : (
          <div className="st-form">
            <div className="st-form__title">{title}</div>
            {shown.map((f) => (
              <div key={f.key} className="st-form__input">
                {fields?.[f.key]?.value || f.label}
              </div>
            ))}
            <div className="st-form__btns">
              {mode === "collect" ? <span className="st-form__skip">Skip</span> : null}
              <span className="st-form__send">Submit</span>
            </div>
          </div>
        )}
        <button className="st-btn st-btn--full" onClick={updateLeads}>
          Save changes
        </button>
      </aside>
    </div>
  );
}
export default Lead;
