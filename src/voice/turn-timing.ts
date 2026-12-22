/**
 * Voice mode's turn timing (#116): how long the bot takes to start speaking
 * after the visitor stops, so the 1.5–2 s target is checked against real
 * turns. A pure step function, like the voice-session core: timestamped
 * events in, finished measurements out. The browser wiring (useVoiceMode)
 * feeds it and posts each measurement to /api/voice/latency. Tests in
 * scripts/turn-timing.test.ts.
 *
 *  - The end of the visitor's speech is the last moment the mic was loud
 *    before the bot's audio started. The mic while the bot is audible is
 *    ignored: it is the bot heard through the speakers, or the visitor
 *    talking over it.
 *  - A turn is measured at the bot's first audio after the visitor spoke.
 *    Bot audio with no speech before it (the spoken version of an answer, a
 *    pause mid-answer) is not a new turn.
 *  - The greeting is never measured: mic and audio before its first audio
 *    are ignored.
 *  - A turn is delegated when the voice handed a request to the chat for it
 *    (before or after its first audio, which is then the "let me check").
 *    It is finished when the chat's answer is handed back, which gives how
 *    long the chat took. Any other turn is finished when the visitor speaks
 *    again or voice mode stops, since its delegation could still arrive.
 *  - Voice mode stopping sends what was measured; a turn with no audio yet
 *    is dropped, and a delegated turn whose answer never came is sent without
 *    its chat time.
 */

export type TimingEvent =
  | { type: "start" }
  | { type: "stop" }
  /** The visitor's mic was loud at this moment (sampled while voice mode is on). */
  | { type: "micLoud"; atMs: number }
  /** The bot's audio became audible, or stopped being. */
  | { type: "botAudio"; playing: boolean; atMs: number }
  /** The voice handed a request to the chat. */
  | { type: "delegation"; id: string; atMs: number }
  /** The chat's answer to a delegation was handed back to the voice. `engine`: it came from the agent engine (false: the in-app agent; null: unknown). */
  | { type: "handedBack"; delegationId: string; atMs: number; engine: boolean | null };

export type TurnTiming = {
  /** From the end of the visitor's speech to the bot's first audio. */
  speechToAudioMs: number;
  delegated: boolean;
  /** From the delegation to its answer being handed back; null when not delegated or the answer never came. */
  agentMs: number | null;
  /** The answer came from the agent engine; null when not delegated or unknown. */
  engine: boolean | null;
};

type Delegation = { id: string; atMs: number; answer?: { atMs: number; engine: boolean | null } };

/** A turn whose first audio has played. */
type Turn = { speechToAudioMs: number; delegation: Delegation | null };

export type TimingState = {
  readonly on: boolean;
  /** The greeting's audio has started: from here on, turns are measured. */
  readonly greeted: boolean;
  readonly botAudible: boolean;
  /** The last loud mic moment since the last measured first audio. */
  readonly lastSpeechAt: number | null;
  /** A delegation for the turn being spoken, before its first audio. */
  readonly early: Delegation | null;
  /** The turn the bot is answering, until the visitor speaks again or it is handed its answer. */
  readonly current: Turn | null;
  /** Delegated turns still waiting for their answer after the visitor moved on. */
  readonly waiting: readonly Turn[];
};

export const idleTiming: TimingState = {
  on: false,
  greeted: false,
  botAudible: false,
  lastSpeechAt: null,
  early: null,
  current: null,
  waiting: [],
};

type Step = { state: TimingState; measured: TurnTiming[] };

function finished(turn: Turn): TurnTiming {
  const answer = turn.delegation?.answer;
  return {
    speechToAudioMs: turn.speechToAudioMs,
    delegated: turn.delegation !== null,
    agentMs: answer ? answer.atMs - turn.delegation!.atMs : null,
    engine: answer ? answer.engine : null,
  };
}

/** A turn is done once it isn't waiting on a chat answer. */
const done = (turn: Turn) => !turn.delegation || !!turn.delegation.answer;

/** The visitor moved on: the current turn is sent, or waits for its answer. */
function closeCurrent(state: TimingState, measured: TurnTiming[]): TimingState {
  const turn = state.current;
  if (!turn) return state;
  if (done(turn)) {
    measured.push(finished(turn));
    return { ...state, current: null };
  }
  return { ...state, current: null, waiting: [...state.waiting, turn] };
}

export function timingStep(state: TimingState, event: TimingEvent): Step {
  const measured: TurnTiming[] = [];
  if (!state.on) {
    return { state: event.type === "start" ? { ...idleTiming, on: true } : state, measured };
  }

  switch (event.type) {
    case "start":
      return { state, measured };

    case "stop": {
      if (state.current) measured.push(finished(state.current));
      measured.push(...state.waiting.map(finished));
      return { state: idleTiming, measured };
    }

    case "micLoud": {
      if (!state.greeted || state.botAudible) return { state, measured };
      return { state: { ...closeCurrent(state, measured), lastSpeechAt: event.atMs }, measured };
    }

    case "botAudio": {
      if (event.playing === state.botAudible) return { state, measured };
      let next: TimingState = { ...state, botAudible: event.playing };
      if (!event.playing) return { state: next, measured };
      if (!state.greeted) return { state: { ...next, greeted: true, lastSpeechAt: null, early: null }, measured };
      if (state.lastSpeechAt === null) return { state: next, measured }; // nobody spoke: not a new turn
      next = closeCurrent(next, measured);
      const turn: Turn = { speechToAudioMs: event.atMs - state.lastSpeechAt, delegation: state.early };
      next = { ...next, lastSpeechAt: null, early: null };
      if (done(turn) && turn.delegation) {
        measured.push(finished(turn)); // its answer came before any audio
        return { state: next, measured };
      }
      return { state: { ...next, current: turn }, measured };
    }

    case "delegation": {
      const delegation: Delegation = { id: event.id, atMs: event.atMs };
      // Speech since the last turn: the request is for the turn not yet spoken.
      if (state.lastSpeechAt !== null) {
        return { state: state.early ? state : { ...state, early: delegation }, measured };
      }
      if (state.current && !state.current.delegation) {
        return { state: { ...state, current: { ...state.current, delegation } }, measured };
      }
      return { state, measured };
    }

    case "handedBack": {
      const answer = { atMs: event.atMs, engine: event.engine };
      const answers = (turn: Turn) => turn.delegation?.id === event.delegationId && !turn.delegation.answer;
      const withAnswer = (turn: Turn): Turn => ({ ...turn, delegation: { ...turn.delegation!, answer } });
      if (state.current && answers(state.current)) {
        measured.push(finished(withAnswer(state.current)));
        return { state: { ...state, current: null }, measured };
      }
      const waiting = state.waiting.find(answers);
      if (waiting) {
        measured.push(finished(withAnswer(waiting)));
        return { state: { ...state, waiting: state.waiting.filter((t) => t !== waiting) }, measured };
      }
      if (state.early?.id === event.delegationId && !state.early.answer) {
        return { state: { ...state, early: { ...state.early, answer } }, measured };
      }
      return { state, measured };
    }
  }
}
