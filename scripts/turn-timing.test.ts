/**
 * Offline tests for voice mode's turn timing (#116): how long the bot takes to
 * start speaking after the visitor stops, measured from timestamped events
 * under a fake clock. No browser, no network.
 *
 *   node --experimental-strip-types --test scripts/turn-timing.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { idleTiming, timingStep, type TimingEvent, type TurnTiming } from "../src/voice/turn-timing.ts";

/** Drives the timing core like the browser wiring does, with a fake clock. */
function session({ greeted = true } = {}) {
  let state = idleTiming;
  let now = 0;
  const measured: TurnTiming[] = [];
  const s = {
    /** Moves the clock on by `ms`. */
    wait(ms: number) {
      now += ms;
      return s;
    },
    send(event: TimingEvent) {
      const step = timingStep(state, event);
      state = step.state;
      measured.push(...step.measured);
      return step.measured;
    },
    /** The visitor speaks for `ms`: mic loud every 50 ms, the last sample at the end. */
    talk(ms: number) {
      for (let t = 0; t <= ms; t += 50) s.send({ type: "micLoud", atMs: now + t });
      now += ms;
      return s;
    },
    botStarts: () => s.send({ type: "botAudio", playing: true, atMs: now }),
    botStops: () => s.send({ type: "botAudio", playing: false, atMs: now }),
    delegate: (id: string) => s.send({ type: "delegation", id, atMs: now }),
    handBack: (id: string, engine: boolean | null = true) => s.send({ type: "handedBack", delegationId: id, atMs: now, engine }),
    stop: () => s.send({ type: "stop" }),
    measured,
  };
  s.send({ type: "start" });
  if (greeted) {
    s.wait(400).botStarts();
    s.wait(2_000).botStops();
  }
  return s;
}

test("an answer the voice gives by itself is measured from the end of speech to the bot's first audio", () => {
  const s = session();
  s.wait(1_000).talk(1_500); // speech ends at 4_900
  s.wait(1_300).botStarts(); // 6_200
  s.wait(2_000).botStops();
  assert.deepEqual(s.measured, [], "not yet: a delegation can still arrive for this turn");
  s.wait(3_000).talk(500);
  assert.deepEqual(s.measured, [{ speechToAudioMs: 1_300, delegated: false, agentMs: null, engine: null }]);
});

test("the greeting is never measured, even if the visitor spoke before it", () => {
  const s = session({ greeted: false });
  s.talk(400).wait(800);
  s.botStarts();
  s.wait(2_000).botStops();
  s.stop();
  assert.deepEqual(s.measured, []);
});

test("a delegated turn is measured once its answer is handed back, with how long the chat took", () => {
  const s = session();
  s.wait(1_000).talk(2_000); // speech ends at 5_400
  s.wait(900).delegate("d1"); // 6_300
  s.wait(600).botStarts(); // "let me check" at 6_900
  s.wait(1_200).botStops();
  assert.deepEqual(s.measured, []);
  s.wait(3_000).handBack("d1", true); // 3_000 + 1_200 + 600 after the delegation
  assert.deepEqual(s.measured, [{ speechToAudioMs: 1_500, delegated: true, agentMs: 4_800, engine: true }]);
  // The spoken answer isn't a turn of its own: nobody spoke before it.
  s.wait(500).botStarts();
  s.wait(4_000).botStops();
  s.stop();
  assert.equal(s.measured.length, 1);
});

test("a delegation that arrives after the acknowledgement started still marks the turn delegated", () => {
  const s = session();
  s.wait(500).talk(1_000);
  s.wait(1_100).botStarts();
  s.wait(300).delegate("d1");
  s.wait(800).botStops();
  s.wait(2_000).handBack("d1", false);
  assert.deepEqual(s.measured, [{ speechToAudioMs: 1_100, delegated: true, agentMs: 2_800, engine: false }]);
});

test("an answer handed back before the bot said anything is measured at its first audio", () => {
  const s = session();
  s.wait(500).talk(1_000);
  s.wait(200).delegate("d1");
  s.wait(1_500).handBack("d1", null);
  assert.deepEqual(s.measured, []);
  s.wait(700).botStarts();
  assert.deepEqual(s.measured, [{ speechToAudioMs: 2_400, delegated: true, agentMs: 1_500, engine: null }]);
});

test("the end of speech is the last loud moment before the bot's audio, not echo or talk over it", () => {
  const s = session();
  s.wait(500).talk(1_000);
  s.wait(1_000).botStarts();
  s.wait(100).talk(800); // the bot heard through the mic, or the visitor talking over it
  s.wait(500).botStops();
  s.stop();
  assert.deepEqual(s.measured, [{ speechToAudioMs: 1_000, delegated: false, agentMs: null, engine: null }]);
});

test("a pause in the bot's audio with no new speech doesn't start another measurement", () => {
  const s = session();
  s.wait(500).talk(1_000);
  s.wait(1_200).botStarts();
  s.wait(1_000).botStops();
  s.wait(900).botStarts();
  s.wait(1_000).botStops();
  s.stop();
  assert.deepEqual(s.measured, [{ speechToAudioMs: 1_200, delegated: false, agentMs: null, engine: null }]);
});

test("exactly one measurement per answered turn across a conversation", () => {
  const s = session();
  s.wait(500).talk(1_000);
  s.wait(1_000).botStarts();
  s.wait(1_500).botStops();
  s.wait(2_000).talk(1_200);
  s.wait(800).delegate("d1");
  s.wait(400).botStarts();
  s.wait(1_000).botStops();
  s.wait(2_500).handBack("d1");
  s.wait(300).botStarts();
  s.wait(3_000).botStops();
  s.wait(1_000).talk(600);
  s.wait(1_700).botStarts();
  s.wait(900).botStops();
  s.stop();
  assert.deepEqual(s.measured, [
    { speechToAudioMs: 1_000, delegated: false, agentMs: null, engine: null },
    { speechToAudioMs: 1_200, delegated: true, agentMs: 3_900, engine: true },
    { speechToAudioMs: 1_700, delegated: false, agentMs: null, engine: null },
  ]);
});

test("a turn where voice mode turned off before any audio isn't measured", () => {
  const s = session();
  s.wait(500).talk(1_000);
  s.wait(300).delegate("d1");
  s.wait(500).stop();
  s.handBack("d1"); // a late answer after stop
  assert.deepEqual(s.measured, []);
});

test("stop sends a turn still open, and a delegated turn whose answer never came without its chat time", () => {
  const plain = session();
  plain.wait(500).talk(1_000);
  plain.wait(900).botStarts();
  plain.wait(500).stop();
  assert.deepEqual(plain.measured, [{ speechToAudioMs: 900, delegated: false, agentMs: null, engine: null }]);

  const waiting = session();
  waiting.wait(500).talk(1_000);
  waiting.wait(400).delegate("d1");
  waiting.wait(600).botStarts();
  waiting.wait(1_000).botStops();
  waiting.wait(1_000).stop();
  assert.deepEqual(waiting.measured, [{ speechToAudioMs: 1_000, delegated: true, agentMs: null, engine: null }]);
});

test("a visitor speaking while a delegated answer is on its way doesn't lose that turn", () => {
  const s = session();
  s.wait(500).talk(1_000);
  s.wait(500).delegate("d1");
  s.wait(500).botStarts();
  s.wait(1_000).botStops();
  s.wait(1_000).talk(500); // "hello?"
  assert.deepEqual(s.measured, []);
  s.wait(1_500).handBack("d1");
  assert.deepEqual(s.measured, [{ speechToAudioMs: 1_000, delegated: true, agentMs: 4_500, engine: true }]);
});

test("a hand-back for an unknown delegation, and events before start, measure nothing", () => {
  const s = session();
  s.wait(500).handBack("nope");
  let state = idleTiming;
  for (const event of [
    { type: "micLoud", atMs: 10 },
    { type: "botAudio", playing: true, atMs: 900 },
    { type: "stop" },
  ] as TimingEvent[]) {
    const step = timingStep(state, event);
    state = step.state;
    assert.deepEqual(step.measured, []);
  }
  assert.deepEqual(s.measured, []);
});
