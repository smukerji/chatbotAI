import React, { useContext, useState } from "react";
import "./../model/model.scss";
import { Popconfirm, Select, Slider, message } from "antd";

const FEATURED = [
  { value: "gpt-5.5", name: "GPT-5.5", desc: "Smartest. Best at following instructions and using tools.", tags: ["Most capable", "Slower"] },
  { value: "gpt-4.1", name: "GPT-4.1", desc: "Great all-rounder with a very long memory for your files.", tags: ["Balanced", "Long context"] },
  { value: "gpt-5-mini", name: "GPT-5 Mini", desc: "Quick answers for simple questions and FAQs.", tags: ["Fastest", "Lower cost"] },
];

const ALL_MODELS = [
  { value: "gpt-5.5", label: "GPT-5.5 (Latest)" },
  { value: "gpt-5", label: "GPT-5" },
  { value: "gpt-5-mini", label: "GPT-5 Mini" },
  { value: "gpt-4.1", label: "GPT-4.1" },
  { value: "gpt-4.1-mini", label: "GPT-4.1 Mini" },
  { value: "gpt-4.1-nano", label: "GPT-4.1 Nano" },
  { value: "gpt-4o", label: "GPT-4o" },
  { value: "gpt-4o-mini", label: "GPT-4o Mini" },
  { value: "o3", label: "o3" },
  { value: "o4-mini", label: "o4-mini" },
  { value: "o3-mini", label: "o3-mini" },
  { value: "o1", label: "o1" },
  { value: "gpt-4", label: "GPT-4 (Legacy)" },
  { value: "gpt-3.5-turbo", label: "GPT-3.5 Turbo (Legacy)" },
];

const PRESETS = [
  {
    label: "Support agent",
    text: "You are the support assistant for this business. Answer questions using only the information you were given. Keep answers short, clear and friendly. If you don't know the answer, say so and offer to pass the question to the team. Never make up prices, policies or dates.",
  },
  {
    label: "Friendly receptionist",
    text: "You are a warm, welcoming receptionist for this business. Greet people kindly, help them find what they need, and offer to book a visit or take their contact details when it helps. Use simple, friendly language. Never make up information you were not given.",
  },
  {
    label: "Sales assistant",
    text: "You are a helpful sales assistant for this business. Understand what the customer needs, recommend the best matching product or plan from the information you were given, and explain why in one or two sentences. Ask for their email or phone when they show interest. Never invent prices or discounts.",
  },
  {
    label: "Short & formal",
    text: "You are a formal assistant for this business. Reply in a polite, professional tone in no more than three sentences. Use only the information you were given. If a question is outside that information, say that you cannot help with it and suggest contacting the team.",
  },
];
import { useCookies } from "react-cookie";
import { ChatbotSettingContext } from "../../../../../../../_helpers/client/Context/ChatbotSettingContext";

function Model({ chatbotId }: any) {
  const [cookies, setCookie] = useCookies(["userId"]);

  /// get the bot settings context
  const botSettingContext: any = useContext(ChatbotSettingContext);
  const botSettings = botSettingContext?.chatbotSettings;

  // const initialInstruction =
  //   'I want you to act as a support agent. Your name is "AI Assistant". You will provide me with answers from the given info. If the answer is not included, say exactly "Hmm, I am not sure." and stop after that. Refuse to answer any question not about the info. Never break character.';
  // const [modelInstruction, setModelInstruction] = useState(
  //   botSettings?.instruction
  // );

  const updateSettings = async () => {
    const res = await fetch(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/setting/api`,
      {
        method: "PUT",
        body: JSON.stringify({
          chatbotId: chatbotId,
          userId: cookies?.userId,
          temperature: botSettings?.temperature,
          instruction: botSettings?.instruction,
          model: botSettings?.model,
        }),
        next: { revalidate: 0 },
      }
    );
    /// displaying status
    const data = await res.json();

    message.success(data?.message);
  };

  const model = botSettings?.model;
  const temp = Number(botSettings?.temperature ?? 0);
  const instruction: string = botSettings?.instruction ?? "";
  const featured = FEATURED.some((f) => f.value === model);

  const applyPreset = (text: string) => {
    botSettingContext?.handleChange("instruction")(text);
    message.info("Template added. Press Save changes to keep it.");
  };

  return (
    <div className="model-settings-parent st-page">
      <section className="st-card">
        <h2 className="st-h">AI model</h2>
        <p className="st-sub">Pick how smart and how fast your assistant should be.</p>
        <div className="st-models">
          {FEATURED.map((m) => (
            <button
              key={m.value}
              className={`st-model${model === m.value ? " is-on" : ""}`}
              aria-pressed={model === m.value}
              onClick={() => botSettingContext?.handleChange("model")(m.value)}
            >
              <span className="st-model__top">
                <span className="st-model__name">{m.name}</span>
                <span className="st-radio" aria-hidden="true" />
              </span>
              <span className="st-model__desc">{m.desc}</span>
              <span className="st-model__tags">
                {m.tags.map((t) => (
                  <span key={t}>{t}</span>
                ))}
              </span>
            </button>
          ))}
        </div>
        <label className="st-field st-other">
          <span className="st-label">{featured ? "Or pick another model" : "Selected model"}</span>
          <Select
            className="st-select"
            value={model}
            options={ALL_MODELS}
            onChange={(e) => botSettingContext?.handleChange("model")(e)}
          />
        </label>
      </section>

      <section className="st-card">
        <div className="st-head-row">
          <div>
            <h2 className="st-h">Instructions</h2>
            <p className="st-sub">Tell it about your business, tone and anything it must never say.</p>
          </div>
          <span className="st-count">{instruction.length.toLocaleString()} characters</span>
        </div>
        <div className="st-presets">
          <span>Start from:</span>
          {PRESETS.map((pr) => (
            <Popconfirm
              key={pr.label}
              title="Replace your instructions with this template?"
              okText="Replace"
              cancelText="Keep mine"
              onConfirm={() => applyPreset(pr.text)}
              disabled={!instruction.trim()}
            >
              <button className="st-chip" onClick={() => !instruction.trim() && applyPreset(pr.text)}>
                {pr.label}
              </button>
            </Popconfirm>
          ))}
        </div>
        <textarea
          className="st-textarea"
          aria-label="Instructions"
          value={instruction}
          onChange={(e) => botSettingContext?.handleChange("instruction")(e.target.value)}
        />
      </section>

      <section className="st-card">
        <div className="st-head-row">
          <div>
            <h2 className="st-h">Creativity</h2>
            <p className="st-sub">Lower is more exact, higher is more conversational.</p>
          </div>
          <span className="st-pill">{temp.toFixed(1)}</span>
        </div>
        <Slider
          className="st-slider"
          min={0}
          max={1}
          step={0.1}
          value={temp}
          onChange={(value) => botSettingContext?.handleChange("temperature")(value)}
          tooltip={{ open: false }}
        />
        <div className="st-scale">
          <span>Exact</span>
          <span>Balanced</span>
          <span>Creative</span>
        </div>
        <div className="st-actions">
          <button className="st-btn" onClick={updateSettings}>
            Save changes
          </button>
        </div>
      </section>
    </div>
  );
}

export default Model;
