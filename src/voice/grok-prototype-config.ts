/**
 * PROTOTYPE (throwaway, branch prototype/grok-voice): the Grok (xAI) Voice
 * Agent session voice mode would start, to check whether Grok can stand in
 * for OpenAI Live. Not production code: see the questions in
 * src/voice/browser/grok-prototype-connection.ts.
 *
 * Grok has no built-in "client delegation" like OpenAI Live, so the same
 * contract is copied with a function tool: the model calls `ask_backend`
 * for anything about the business, the browser runs it through the chat's
 * normal send path, and the answer is spoken (by force_message, verbatim,
 * or by the model reading it, per ?grokAnswer=).
 */

import { recentHistory } from "./live-config.ts";

export const GROK_MODEL = process.env.XAI_VOICE_MODEL || "grok-voice-latest";
export const GROK_API_BASE = (process.env.XAI_API_BASE || "https://api.x.ai").replace(/\/$/, "");
export const GROK_DEFAULT_VOICE = "eve";
export const ASK_BACKEND = "ask_backend";

/** Input rates Grok accepts for audio/pcm; the browser sends at its own AudioContext rate when it's one of these. */
export const GROK_PCM_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
export const GROK_OUTPUT_RATE = 24000;

export function grokInstructions(botName: string): string {
  const name = botName.trim().slice(0, 60) || "the assistant";
  return [
    `You are ${name}, the assistant on this business's website, talking with a visitor by voice in real time. The same conversation is also shown as a chat window on their screen.`,
    "Speak warmly and naturally, at an unhurried pace, clear and direct. Keep your own replies to one or two short sentences. Speak English. Never read out markdown symbols or code, or a web address or email letter by letter; if an answer has a link, say it's in the chat.",
    "# Interruption policy\nWhen the visitor starts talking, stop and listen. Don't repeat what you already said unless they ask.",
    [
      "# Backend policy",
      `You don't know anything about this business yourself: not its products, services, prices, availability, hours, locations, policies, people, or anything on its website. The ${ASK_BACKEND} tool has the business's knowledge and can take actions such as collecting the visitor's contact details or booking.`,
      `Call ${ASK_BACKEND} before giving any answer that depends on facts about the business, and whenever the visitor asks for something to be done. Call it for every such question, even if you think you know the answer. In the same turn, first say a very short acknowledgement such as "Let me check." and then call the tool.`,
      "Do not guess the result while waiting. When the result comes back, it is also shown to the visitor in the chat: say it word for word, exactly as written, without adding to it, shortening it or rephrasing it. Report an action as done only when the result says it is.",
      `Do not call ${ASK_BACKEND} for greetings, thanks, small talk, a request to repeat something already said, or a quick clarifying question when the request is unclear.`,
      "You may also be told what the visitor typed in the chat and the answer they were shown; say that answer to them word for word, exactly as written.",
    ].join("\n"),
  ].join("\n\n");
}

/** The session.update the browser sends once connected (Grok's client secret can't carry a session). */
export function grokSessionUpdate({
  botName,
  voice,
  inputRate,
}: {
  botName: string;
  voice: string;
  inputRate: number;
}) {
  return {
    type: "session.update",
    session: {
      instructions: grokInstructions(botName),
      voice,
      turn_detection: { type: "server_vad" },
      audio: {
        input: {
          format: { type: "audio/pcm", rate: inputRate },
          transcription: { model: "grok-transcribe", language_hint: "en" },
        },
        output: { format: { type: "audio/pcm", rate: GROK_OUTPUT_RATE } },
      },
      tools: [
        {
          type: "function",
          name: ASK_BACKEND,
          description:
            "Ask the business's backend: answers any question about the business and carries out requests (booking, leaving contact details). Returns the answer the visitor is shown in the chat.",
          parameters: {
            type: "object",
            properties: { question: { type: "string", description: "The visitor's request, in their words." } },
            required: ["question"],
          },
        },
      ],
    },
  };
}

/** Recent chat lines as Grok conversation items (same trimming as the OpenAI session). */
export function grokHistoryItems(history: unknown) {
  return recentHistory(history).map((item) => ({ type: "conversation.item.create", item }));
}
