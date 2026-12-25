import React, { useContext, useEffect, useMemo, useState } from "react";
import "./../model/model.scss";
import { Popconfirm, Select, Slider, message } from "antd";
import {
  directOpenAIModels,
  formatContext,
  formatPrice,
  isDirectOpenAIModel,
  normalizeModel,
  type GatewayModel,
} from "@/agents/gateway-models";

/**
 * The recommended models shown as cards, one per major provider (#124). A
 * card is left out when its model isn't in the gateway's list. `name` is
 * used only when the list couldn't be loaded.
 */
const FEATURED_MODELS = [
  {
    id: "openai/gpt-5.5",
    name: "GPT-5.5",
    desc: "OpenAI's smartest model. Best with long instructions and tools.",
    tags: ["Most capable"],
  },
  {
    id: "anthropic/claude-sonnet-5.6",
    name: "Claude Sonnet 5.6",
    desc: "Anthropic's model. Natural replies that stick to your rules.",
    tags: ["Great at following instructions"],
  },
  {
    id: "google/gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    desc: "Google's quick model for simple questions and FAQs.",
    tags: ["Fastest", "Lower cost"],
  },
];

/** Providers listed first in the dropdown; the rest follow by name. */
const PROVIDER_ORDER = ["openai", "anthropic", "google"];

const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  meta: "Meta",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  alibaba: "Alibaba (Qwen)",
  xai: "xAI",
  zai: "Z.ai",
  moonshotai: "Moonshot AI",
  nvidia: "NVIDIA",
  amazon: "Amazon",
  minimax: "MiniMax",
  cohere: "Cohere",
  bytedance: "ByteDance",
};

function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** "128k context · $2.50 in / $10.00 out per 1M tokens", leaving out what the gateway doesn't say. */
function modelFacts(m: GatewayModel): string {
  const context = formatContext(m.contextWindow);
  const input = formatPrice(m.inputPrice);
  const output = formatPrice(m.outputPrice);
  return [
    context && `${context} context`,
    input && output && `${input} in / ${output} out per 1M tokens`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** An entry for a saved model the list doesn't have, so the dropdown can still show it. */
function unlistedModel(id: string): GatewayModel {
  return {
    id,
    name: id,
    provider: id.split("/")[0],
    contextWindow: null,
    inputPrice: null,
    outputPrice: null,
    acceptsTemperature: true,
  };
}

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

function Model({ chatbotId, botType }: any) {
  const [cookies, setCookie] = useCookies(["userId"]);

  /// get the bot settings context
  const botSettingContext: any = useContext(ChatbotSettingContext);
  const botSettings = botSettingContext?.chatbotSettings;

  // const initialInstruction =
  //   'I want you to act as a support agent. Your name is "AI Assistant". You will provide me with answers from the given info. If the answer is not included, say exactly "Hmm, I am not sure." and stop after that. Refuse to answer any question not about the info. Never break character.';
  // const [modelInstruction, setModelInstruction] = useState(
  //   botSettings?.instruction
  // );

  /// the gateway's models: undefined while loading, null when unavailable
  const [listed, setListed] = useState<GatewayModel[] | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}api/models`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => !cancelled && setListed(Array.isArray(data?.models) ? data.models : null))
      .catch(() => !cancelled && setListed(null));
    return () => {
      cancelled = true;
    };
  }, []);

  /// old bots (bot-v1) call OpenAI directly, so they get only its models (#126)
  const openAIOnly = botType !== "bot-v2";
  const models = useMemo(() => (listed && openAIOnly ? directOpenAIModels(listed) : listed), [listed, openAIOnly]);

  /// old bots saved bare OpenAI names: show them as their gateway name
  const model = normalizeModel(botSettings?.model);
  const temp = Number(botSettings?.temperature ?? 0);
  const instruction: string = botSettings?.instruction ?? "";

  const selected = models?.find((m) => m.id === model) ?? null;
  /// saved earlier, but not a model the bot can run on now
  const unavailable = Boolean(models) && !selected;
  /// hidden only when the list says the model refuses a temperature
  const acceptsTemperature = selected?.acceptsTemperature ?? true;

  const cards = useMemo(
    () =>
      FEATURED_MODELS.flatMap((card) => {
        if (!models) return openAIOnly && !isDirectOpenAIModel(card.id) ? [] : [{ ...card }];
        const entry = models.find((m) => m.id === card.id);
        return entry ? [{ ...card, name: entry.name }] : [];
      }),
    [models, openAIOnly]
  );
  const onCard = cards.some((c) => c.id === model);

  /// the dropdown: every listed model grouped by provider, plus the saved
  /// model if the list doesn't have it
  const options = useMemo(() => {
    const list = [...(models ?? [])];
    if (!list.some((m) => m.id === model)) list.push(selected ?? unlistedModel(model));
    const groups = new Map<string, GatewayModel[]>();
    for (const m of list) groups.set(m.provider, [...(groups.get(m.provider) ?? []), m]);
    const rank = (p: string) => (PROVIDER_ORDER.includes(p) ? PROVIDER_ORDER.indexOf(p) : PROVIDER_ORDER.length);
    return Array.from(groups.entries())
      .sort(([a], [b]) => rank(a) - rank(b) || providerLabel(a).localeCompare(providerLabel(b)))
      .map(([provider, group]) => {
        const label = providerLabel(provider);
        return {
          label,
          title: label,
          search: `${label} ${provider}`.toLowerCase(),
          options: group
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((m) => ({
              value: m.id,
              label: unavailable && m.id === model ? `${m.name} (not available)` : m.name,
              disabled: unavailable && m.id === model,
              search: `${m.name} ${m.id} ${label}`.toLowerCase(),
              model: m,
            })),
        };
      });
  }, [models, model, selected, unavailable]);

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
          model,
        }),
        next: { revalidate: 0 },
      }
    );
    /// displaying status
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      message.error(data?.message || "Couldn't save your changes. Please try again.");
      return;
    }
    botSettingContext?.handleChange("model")(model);
    message.success(data?.message);
  };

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
          {cards.map((m) => (
            <button
              key={m.id}
              className={`st-model${model === m.id ? " is-on" : ""}`}
              aria-pressed={model === m.id}
              onClick={() => botSettingContext?.handleChange("model")(m.id)}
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
        <div className="st-field st-other st-other--models">
          <span className="st-label">{onCard ? "Or pick another model" : "Selected model"}</span>
          <Select
            className="st-select"
            aria-label="AI model"
            value={model}
            options={options}
            loading={models === undefined}
            showSearch
            placeholder="Search by name or provider"
            filterOption={(input, option: any) =>
              Boolean(option?.search?.includes(input.trim().toLowerCase()))
            }
            optionRender={(option: any) => {
              const m: GatewayModel | undefined = option.data?.model;
              if (!m) return option.label;
              return (
                <div className="st-modelopt">
                  <span className="st-modelopt__name">{m.name}</span>
                  <span className="st-modelopt__facts">{[m.id, modelFacts(m)].filter(Boolean).join(" · ")}</span>
                </div>
              );
            }}
            listHeight={360}
            /// the virtual list scrolls in jerky steps with these taller rows;
            /// ~150 plain rows scroll smoothly with the browser's own scrolling
            virtual={false}
            onChange={(e) => botSettingContext?.handleChange("model")(e)}
          />
          <span className="st-help">
            {models === null
              ? `${model} · The model list couldn't be loaded. You can still save.`
              : unavailable
              ? "This model isn't available right now. Pick another one to save your changes."
              : [model, selected && modelFacts(selected)].filter(Boolean).join(" · ")}
          </span>
        </div>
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
            <p className="st-sub">
              {acceptsTemperature
                ? "Lower is more exact, higher is more conversational."
                : "This model sets its own creativity, so there's nothing to adjust here."}
            </p>
          </div>
          {acceptsTemperature && <span className="st-pill">{temp.toFixed(1)}</span>}
        </div>
        {acceptsTemperature && (
          <>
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
          </>
        )}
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
