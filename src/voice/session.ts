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
 *    The visitor's caption stays up while the bot answers (still taking
 *    their late words), and both become thread lines when the turn closes.
 *  - A delegation sends what was heard as a voice message. One chat message
 *    at a time: others wait in line.
 *  - A typed message in voice mode goes the same way, and its answer is
 *    spoken too.
 *  - A bot turn closes when its audio stops (or voice mode stops), and only
 *    then: the visitor's transcript lags their speech by a second or more,
 *    so the last words of a question often arrive after the bot has started
 *    answering. Everything heard by then is the turn's question.
 *  - A turn the bot handled by itself (greeting, small talk) is added to the
 *    thread, and so is a delegated turn's acknowledgement ("let me check")
 *    as a bot line. The spoken version of an answer already in the chat is
 *    not, and shows no caption: the voice says the answer word for word
 *    from its start, so the answer's bubble already shows what is being
 *    said. A turn with nothing new heard continues the one before (a pause
 *    mid-sentence splits a turn in two), so it is kept or left out like
 *    that one.
 *  - Status: speaking while the bot's audio plays, thinking while the chat
 *    is working on an answer, listening otherwise.
 *  - Voice mode turns itself off (a Live session is billed per minute, and a
 *    mic must never be left open): after SILENCE_MS in which nobody spoke
 *    (the bot speaking and the chat working don't count as silence), when
 *    the page is hidden, and after MAX_SESSION_MS. The browser sends a tick
 *    about once a second with the time; every other event is timeless.
 */

import type { InputMode } from "./input-mode";

export type VoiceStatus = "idle" | "listening" | "thinking" | "speaking";

export type CaptionSpeaker = "visitor" | "bot";

export type VoiceEvent =
  /** The Live session started. `nowMs` is on the same clock as tick's. */
  | { type: "start"; nowMs: number }
  | { type: "stop"; notice?: string }
  | { type: "inputTranscript"; delta: string }
  | { type: "outputTranscript"; delta: string }
  /** The Live model handed a request to us (session.delegation.created). */
  | { type: "delegation"; id: string }
  | { type: "typedSend"; text: string }
  /** The chat finished answering the message we sent; "" when it failed or wasn't sent. */
  | { type: "replyDone"; text: string }
  /** The bot's audio started or stopped being audible. */
  | { type: "botAudio"; playing: boolean }
  /** The time now, about once a second while voice mode is on. */
  | { type: "tick"; nowMs: number }
  /** The page (or the tab holding the widget) was hidden. */
  | { type: "visibilityHidden" };

export type VoiceCommand =
  | { type: "sendMessage"; text: string; inputMode: InputMode }
  /** PROTOTYPE (grok-voice): `answer` is the plain speakable answer, for engines that can say text verbatim. */
  | { type: "appendCommentary"; delegationId: string | null; content: string; answer?: string }
  | { type: "showCaption"; who: CaptionSpeaker; text: string }
  | { type: "clearCaption"; who: CaptionSpeaker }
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
  /** Captions on screen, in the order they appeared. */
  readonly captions: readonly CaptionSpeaker[];
  readonly botAudible: boolean;
  /** Sent to the chat, waiting for its reply. */
  readonly working: Job | null;
  readonly queue: readonly Job[];
  /** When this session started (tick clock). */
  readonly startedAt: number;
  /** When the current silence began; null when something happened since the last tick (the next tick starts it again). */
  readonly quietSince: number | null;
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
  captions: [],
  botAudible: false,
  working: null,
  queue: [],
  startedAt: 0,
  quietSince: null,
};

/** Voice mode turns off after this long with nobody speaking and no answer on its way. */
export const SILENCE_MS = 60_000;
/** The longest one voice session runs (each is billed per minute). */
export const MAX_SESSION_MS = 10 * 60_000;

export const QUIET_NOTICE = "Voice mode turned off because it went quiet.";
export const HIDDEN_NOTICE = "Voice mode turned off while this page was in the background.";
export const MAX_LENGTH_NOTICE = `Voice mode turned off after ${MAX_SESSION_MS / 60_000} minutes. Tap the voice button to start again.`;

/** A commentary append is limited to 500 tokens; this stays well under it. */
export const MAX_ANSWER_CHARS = 1500;
/** How much of a chat answer the voice reads out (about 40 s); the rest is left to the chat. */
export const SPOKEN_ANSWER_CHARS = 600;

export const GREETING =
  "The visitor just turned on voice mode. Greet them in one short sentence and ask how you can help.";

type Step = { state: VoiceState; commands: VoiceCommand[] };

/** Markdown and links as words worth saying; links stay in the chat. Lines end as sentences, so list items are said with a pause. */
export function speakable(text: string, maxChars = MAX_ANSWER_CHARS): string {
  let out = text
    .replace(/```[\s\S]*?```/g, " (code is in the chat) ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\((?:https?:|mailto:)[^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/\S+/g, "(link in the chat)")
    .replace(/[*_`#>]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, i, lines) => (i < lines.length - 1 && !/[.?!:;,)]$/.test(line) ? `${line}.` : line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > maxChars) {
    const cut = out.slice(0, maxChars);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
    out = (end > maxChars / 2 ? cut.slice(0, end + 1) : cut) + " (The rest is in the chat.)";
  }
  return out;
}

function answerCommentary(job: Job, reply: string): VoiceCommand | null {
  const answer = speakable(reply, SPOKEN_ANSWER_CHARS);
  if (job.kind === "delegation") {
    return {
      type: "appendCommentary",
      delegationId: job.id,
      ...(answer ? { answer } : {}),
      content: answer
        ? `The business's answer, shown to the visitor in the chat. Say it to them word for word, exactly as written, without adding to it or rephrasing it: ${answer}`
        : "The answer couldn't be found just now. Tell the visitor briefly and suggest they try again or type the question.",
    };
  }
  if (!answer) return null; // the chat shows its own error for a typed message
  return {
    type: "appendCommentary",
    delegationId: null,
    answer,
    content: `The visitor typed in the chat: "${job.text.slice(0, 300)}". The answer they were shown, to say to them word for word, exactly as written: ${answer}`,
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

function showCaption(state: VoiceState, commands: VoiceCommand[], who: CaptionSpeaker, text: string): VoiceState {
  commands.push({ type: "showCaption", who, text });
  return state.captions.includes(who) ? state : { ...state, captions: [...state.captions, who] };
}

/** Clears one caption, or all of them. */
function clearCaption(state: VoiceState, commands: VoiceCommand[], who?: CaptionSpeaker): VoiceState {
  const gone = state.captions.filter((c) => !who || c === who);
  if (!gone.length) return state;
  for (const c of gone) commands.push({ type: "clearCaption", who: c });
  return { ...state, captions: state.captions.filter((c) => !gone.includes(c)) };
}

/** Ends the bot turn being spoken, adding it to the thread if the voice model handled it itself. */
function closeTurn(state: VoiceState, commands: VoiceCommand[]): VoiceState {
  if (!state.said.trim()) return state;
  // An acknowledgement's question is already in the chat (sent as a voice message): it is a bot line.
  const question = state.turnReason === null ? state.heard.trim() : "";
  const inChat = state.turnReason === "answer" || (state.turnReason === null && !question && state.lastInChat);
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
  // What the visitor said over a spoken answer is the next turn's start: it shows now.
  const kept = next.heard.trim();
  if (kept) return showCaption(clearCaption(next, commands, "bot"), commands, "visitor", kept);
  return clearCaption(next, commands);
}

/** Starts the next waiting job when the chat is free. */
function pump(state: VoiceState, commands: VoiceCommand[]): VoiceState {
  if (state.working || state.queue.length === 0) return state;
  const [job, ...queue] = state.queue;
  commands.push({ type: "sendMessage", text: job.text, inputMode: job.kind === "delegation" ? "voice" : "text" });
  return { ...state, working: job, queue };
}

/** Someone spoke, or the chat was asked or answered: the quiet period starts again. */
function isActivity(event: VoiceEvent): boolean {
  switch (event.type) {
    case "inputTranscript":
    case "outputTranscript":
      return event.delta !== "";
    case "typedSend":
      return event.text.trim() !== "";
    case "delegation":
    case "replyDone":
    case "botAudio":
      return true;
    default:
      return false;
  }
}

export function voiceStep(state: VoiceState, event: VoiceEvent): Step {
  const step = stepOnce(state, event);
  if (step.state.status === "idle" || step.state.quietSince === null || !isActivity(event)) return step;
  return { ...step, state: { ...step.state, quietSince: null } };
}

function stepOnce(state: VoiceState, event: VoiceEvent): Step {
  if (state.status === "idle") {
    if (event.type !== "start") return { state, commands: [] };
    const started = { ...idleVoiceState, status: "listening" as const, startedAt: event.nowMs, quietSince: event.nowMs };
    return settle(started, [
      { type: "setStatus", status: "listening" },
      { type: "appendCommentary", delegationId: null, content: GREETING },
    ]);
  }

  const commands: VoiceCommand[] = [];
  switch (event.type) {
    case "start":
      return { state, commands };

    case "tick": {
      if (event.nowMs - state.startedAt >= MAX_SESSION_MS) {
        return stepOnce(state, { type: "stop", notice: MAX_LENGTH_NOTICE });
      }
      const busy = state.botAudible || state.working !== null || state.queue.length > 0;
      if (busy) return { state: { ...state, quietSince: null }, commands };
      if (state.quietSince === null) return { state: { ...state, quietSince: event.nowMs }, commands };
      if (event.nowMs - state.quietSince >= SILENCE_MS) {
        return stepOnce(state, { type: "stop", notice: QUIET_NOTICE });
      }
      return { state, commands };
    }

    case "visibilityHidden":
      return stepOnce(state, { type: "stop", notice: HIDDEN_NOTICE });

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
      // A caption already up keeps growing (late words of the question). One
      // doesn't start while the bot talks: those words are either the tail of
      // a question already sent to the chat, or said over an answer (shown
      // when it ends).
      const showing = state.captions.includes("visitor");
      if (heard.trim() && (showing || !state.said)) next = showCaption(next, commands, "visitor", heard.trim());
      return settle(next, commands);
    }

    case "outputTranscript": {
      if (!event.delta) return { state, commands };
      let next = state;
      if (!next.said) {
        // Nothing new heard after a spoken answer (and none due): the rest of it, after a pause.
        const answerStarts = !next.ackDue && next.answerDue > 0;
        const continuesAnswer = !next.ackDue && !answerStarts && next.lastInChat && !next.heard.trim();
        const reason: InChatReason = next.ackDue ? "ack" : answerStarts || continuesAnswer ? "answer" : null;
        next = {
          ...next,
          turnReason: reason,
          ackDue: false,
          answerDue: answerStarts ? next.answerDue - 1 : next.answerDue,
        };
      }
      const said = next.said + event.delta;
      next = { ...next, said };
      // A spoken answer's words are in its chat bubble already.
      if (said.trim() && next.turnReason !== "answer") next = showCaption(next, commands, "bot", said.trim());
      return settle(next, commands);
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
      next = clearCaption(next, commands, "visitor");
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
        // With no acknowledgement spoken yet, the next bot turn is this answer, not one.
        next = { ...next, ackDue: false, answerDue: next.answerDue + 1 };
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
