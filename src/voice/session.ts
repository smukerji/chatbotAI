/**
 * Voice-session core for duplex voice mode: every voice-mode decision, as a
 * pure step function. Events in, commands out. No I/O, no timers, no clock:
 * the browser wiring (useVoiceMode) turns the OpenAI Live data channel, the
 * bot's audio level and the chat stream into events and carries out the
 * commands. Tests in scripts/voice-session.test.ts.
 *
 * The Live model hears the visitor and talks back by itself (it handles turn
 * taking and being interrupted). It only knows how to talk: anything needing
 * the business's knowledge it delegates, and we run that through the chat's
 * normal send path (so it is answered by the bot's brain, saved in history,
 * counted against the plan and shown in the thread), then hand the answer
 * back as commentary for it to say in its own words.
 *
 *  - Visitor speech builds up `heard` and shows as a live caption.
 *  - Bot speech builds up `said` for the current bot turn, captioned too.
 *  - A delegation sends what was heard as a voice message. One chat message
 *    at a time: others wait in line.
 *  - A typed message in voice mode goes the same way, and its answer is
 *    spoken too.
 *  - A bot turn closes when its audio stops (or voice mode stops), and only
 *    then: the visitor's transcript lags their speech by a second or more,
 *    so the last words of a question often arrive after the bot has started
 *    answering. Everything heard by then is the turn's question.
 *  - A turn the bot handled by itself (greeting, small talk) is added to the
 *    thread. A delegated turn ("let me check") and the spoken version of an
 *    answer already in the chat are not, so nothing shows twice. A turn with
 *    nothing new heard continues the one before (a pause mid-sentence splits
 *    a turn in two), so it is kept or left out like that one.
 *  - Status: speaking while the bot's audio plays, thinking while the chat
 *    is working on an answer, listening otherwise.
 */

import type { InputMode } from "./input-mode";

export type VoiceStatus = "idle" | "listening" | "thinking" | "speaking";

export type CaptionSpeaker = "visitor" | "bot";

export type VoiceEvent =
  /** The Live session started. */
  | { type: "start" }
  | { type: "stop"; notice?: string }
  | { type: "inputTranscript"; delta: string }
  | { type: "outputTranscript"; delta: string }
  /** The Live model handed a request to us (session.delegation.created). */
  | { type: "delegation"; id: string }
  | { type: "typedSend"; text: string }
  /** The chat finished answering the message we sent; "" when it failed or wasn't sent. */
  | { type: "replyDone"; text: string }
  /** The bot's audio started or stopped being audible. */
  | { type: "botAudio"; playing: boolean };

export type VoiceCommand =
  | { type: "sendMessage"; text: string; inputMode: InputMode }
  | { type: "appendCommentary"; delegationId: string | null; content: string }
  | { type: "showCaption"; who: CaptionSpeaker; text: string }
  | { type: "clearCaption" }
  /** A turn the voice model handled itself, for the chat thread. `question` is "" for a bot-only line, `answer` "" for a visitor-only one. */
  | { type: "addExchange"; question: string; answer: string }
  | { type: "setStatus"; status: VoiceStatus }
  | { type: "turnOff"; notice?: string };

type Job = { kind: "delegation"; id: string; text: string } | { kind: "typed"; text: string };

/** Why the current bot turn is already in the chat: it acknowledges a delegation, or says an answer the chat shows. */
type InChatReason = "ack" | "answer" | null;

export type VoiceState = {
  readonly status: VoiceStatus;
  /** Visitor speech not yet part of a closed turn or a request. */
  readonly heard: string;
  /** Bot speech in the turn now being spoken ("" when none is open). */
  readonly said: string;
  readonly turnReason: InChatReason;
  /** The last closed bot turn was left out of the thread. */
  readonly lastInChat: boolean;
  /** A delegation came before the bot spoke: its next turn is the acknowledgement. */
  readonly ackDue: boolean;
  /** Spoken versions of answers already in the chat, still to come. */
  readonly answerDue: number;
  /** The visitor's last question, for a delegation that comes after it was answered. */
  readonly lastQuestion: string;
  readonly caption: CaptionSpeaker | null;
  readonly botAudible: boolean;
  /** Sent to the chat, waiting for its reply. */
  readonly working: Job | null;
  readonly queue: readonly Job[];
};

export const idleVoiceState: VoiceState = {
  status: "idle",
  heard: "",
  said: "",
  turnReason: null,
  lastInChat: false,
  ackDue: false,
  answerDue: 0,
  lastQuestion: "",
  caption: null,
  botAudible: false,
  working: null,
  queue: [],
};

/** A commentary append is limited to 500 tokens; this stays well under it. */
export const MAX_ANSWER_CHARS = 1500;

export const GREETING =
  "The visitor just turned on voice mode. Greet them in one short sentence and ask how you can help.";

type Step = { state: VoiceState; commands: VoiceCommand[] };

/** Markdown and links as words worth saying; links stay in the chat. */
export function speakable(text: string): string {
  let out = text
    .replace(/```[\s\S]*?```/g, " (code is in the chat) ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\((?:https?:|mailto:)[^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/\S+/g, "(link in the chat)")
    .replace(/[*_`#>]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > MAX_ANSWER_CHARS) {
    const cut = out.slice(0, MAX_ANSWER_CHARS);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
    out = (end > MAX_ANSWER_CHARS / 2 ? cut.slice(0, end + 1) : cut) + " (The rest is in the chat.)";
  }
  return out;
}

function answerCommentary(job: Job, reply: string): VoiceCommand | null {
  const answer = speakable(reply);
  if (job.kind === "delegation") {
    return {
      type: "appendCommentary",
      delegationId: job.id,
      content: answer
        ? `The business's answer (also shown to the visitor in the chat): ${answer}`
        : "The answer couldn't be found just now. Tell the visitor briefly and suggest they try again or type the question.",
    };
  }
  if (!answer) return null; // the chat shows its own error for a typed message
  return {
    type: "appendCommentary",
    delegationId: null,
    content: `The visitor typed in the chat: "${job.text.slice(0, 300)}". The answer they were shown: ${answer}`,
  };
}

const statusOf = (s: VoiceState): VoiceStatus =>
  s.status === "idle" ? "idle" : s.botAudible ? "speaking" : s.working ? "thinking" : "listening";

/** Adds a setStatus command when the status changed. */
function settle(state: VoiceState, commands: VoiceCommand[]): Step {
  const status = statusOf(state);
  if (status === state.status) return { state, commands };
  return { state: { ...state, status }, commands: [...commands, { type: "setStatus", status }] };
}

function clearCaption(state: VoiceState, commands: VoiceCommand[]): VoiceState {
  if (!state.caption) return state;
  commands.push({ type: "clearCaption" });
  return { ...state, caption: null };
}

/** Ends the bot turn being spoken, adding it to the thread if the voice model handled it itself. */
function closeTurn(state: VoiceState, commands: VoiceCommand[]): VoiceState {
  if (!state.said.trim()) return state;
  const question = state.turnReason === "answer" ? "" : state.heard.trim();
  const inChat = state.turnReason !== null || (!question && state.lastInChat);
  if (!inChat) commands.push({ type: "addExchange", question, answer: state.said.trim() });
  // Words heard by the end of an acknowledgement are the tail of the question
  // just sent to the chat: dropped with it. Words heard while an answer is
  // spoken are the visitor replying to it: kept for the next turn.
  const next: VoiceState = {
    ...state,
    heard: state.turnReason === "answer" ? state.heard : "",
    said: "",
    turnReason: null,
    lastInChat: inChat,
    lastQuestion: question && !inChat ? question : state.lastQuestion,
  };
  return clearCaption(next, commands);
}

/** Starts the next waiting job when the chat is free. */
function pump(state: VoiceState, commands: VoiceCommand[]): VoiceState {
  if (state.working || state.queue.length === 0) return state;
  const [job, ...queue] = state.queue;
  commands.push({ type: "sendMessage", text: job.text, inputMode: job.kind === "delegation" ? "voice" : "text" });
  return { ...state, working: job, queue };
}

export function voiceStep(state: VoiceState, event: VoiceEvent): Step {
  if (state.status === "idle") {
    if (event.type !== "start") return { state, commands: [] };
    return settle({ ...idleVoiceState, status: "listening" }, [
      { type: "setStatus", status: "listening" },
      { type: "appendCommentary", delegationId: null, content: GREETING },
    ]);
  }

  const commands: VoiceCommand[] = [];
  switch (event.type) {
    case "start":
      return { state, commands };

    case "stop": {
      let next = closeTurn(state, commands);
      // Something said that the bot never got to answer still belongs in the thread.
      const unanswered = next.heard.trim();
      if (unanswered) commands.push({ type: "addExchange", question: unanswered, answer: "" });
      next = clearCaption(next, commands);
      commands.push({ type: "setStatus", status: "idle" }, { type: "turnOff", notice: event.notice });
      return { state: idleVoiceState, commands };
    }

    case "inputTranscript": {
      if (!event.delta) return { state, commands };
      const heard = state.heard + event.delta;
      let next: VoiceState = { ...state, heard };
      // While the bot talks its caption stays; late words of the question still count.
      if (!state.said && heard.trim()) {
        commands.push({ type: "showCaption", who: "visitor", text: heard.trim() });
        next = { ...next, caption: "visitor" };
      }
      return settle(next, commands);
    }

    case "outputTranscript": {
      if (!event.delta) return { state, commands };
      let next = state;
      if (!next.said) {
        const reason: InChatReason = next.ackDue ? "ack" : next.answerDue > 0 ? "answer" : null;
        next = {
          ...next,
          turnReason: reason,
          ackDue: false,
          answerDue: reason === "answer" ? next.answerDue - 1 : next.answerDue,
        };
      }
      const said = next.said + event.delta;
      if (said.trim()) commands.push({ type: "showCaption", who: "bot", text: said.trim() });
      return settle({ ...next, said, caption: said.trim() ? "bot" : next.caption }, commands);
    }

    case "delegation": {
      const text = state.heard.trim() || state.lastQuestion;
      // The request goes into the chat as a voice message, so it leaves the caption and isn't added again.
      let next: VoiceState = {
        ...state,
        heard: "",
        lastQuestion: text,
        ...(state.said ? { turnReason: state.turnReason ?? "ack" } : { ackDue: true }),
      };
      if (next.caption === "visitor") next = clearCaption(next, commands);
      if (!text) {
        commands.push({
          type: "appendCommentary",
          delegationId: event.id,
          content: "You didn't catch the request. Ask the visitor to say it again.",
        });
        return settle(next, commands);
      }
      next = pump({ ...next, queue: [...next.queue, { kind: "delegation", id: event.id, text }] }, commands);
      return settle(next, commands);
    }

    case "typedSend": {
      const text = event.text.trim();
      if (!text) return { state, commands };
      const next = pump({ ...state, queue: [...state.queue, { kind: "typed", text }] }, commands);
      return settle(next, commands);
    }

    case "replyDone": {
      if (!state.working) return { state, commands };
      const commentary = answerCommentary(state.working, event.text);
      let next: VoiceState = { ...state, working: null };
      if (commentary) {
        commands.push(commentary);
        // With no acknowledgement spoken yet, the answer takes the turn ackDue already covers.
        next = next.ackDue ? next : { ...next, answerDue: next.answerDue + 1 };
      }
      next = pump(next, commands);
      return settle(next, commands);
    }

    case "botAudio": {
      if (event.playing === state.botAudible) return { state, commands };
      let next: VoiceState = { ...state, botAudible: event.playing };
      if (!event.playing) next = closeTurn(next, commands);
      return settle(next, commands);
    }
  }
}
