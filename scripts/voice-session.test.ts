/**
 * Offline tests for the voice-session core (voice mode spec #104, test seam 1).
 * Events in, commands out: no browser, no network, no real clock.
 *
 *   node --experimental-strip-types --test scripts/voice-session.test.ts
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import {
  idleVoiceState,
  voiceStep,
  type VoiceCommand,
  type VoiceEvent,
} from "../src/voice/session.ts";

/** Drives the core through its public step function, like the browser wiring does. */
function session() {
  let state = idleVoiceState;
  const all: VoiceCommand[] = [];
  return {
    send(...events: VoiceEvent[]): VoiceCommand[] {
      const out: VoiceCommand[] = [];
      for (const event of events) {
        const step = voiceStep(state, event);
        state = step.state;
        out.push(...step.commands);
      }
      all.push(...out);
      return out;
    },
    all,
  };
}

const ofType = <T extends VoiceCommand["type"]>(cmds: VoiceCommand[], type: T) =>
  cmds.filter((c) => c.type === type) as Extract<VoiceCommand, { type: T }>[];

const statuses = (cmds: VoiceCommand[]) => ofType(cmds, "setStatus").map((c) => c.status);

test("start begins listening", () => {
  const s = session();
  assert.deepEqual(s.send({ type: "start" }), [{ type: "setStatus", status: "listening" }]);
});

test("final pieces build up and are sent as one voice message when the utterance ends", () => {
  const s = session();
  s.send({ type: "start" });
  const whileTalking = s.send(
    { type: "transcriptFinal", text: "What time" },
    { type: "transcriptFinal", text: " do you open " },
    { type: "transcriptFinal", text: "on Sunday?" }
  );
  assert.deepEqual(whileTalking, [], "nothing is sent while the person is still talking");

  const atEnd = s.send({ type: "utteranceEnd" });
  assert.deepEqual(ofType(atEnd, "sendMessage"), [
    { type: "sendMessage", text: "What time do you open on Sunday?", inputMode: "voice" },
  ]);
  assert.deepEqual(statuses(atEnd), ["thinking"]);

  // A late second utterance-end for the same speech sends nothing more.
  assert.deepEqual(s.send({ type: "utteranceEnd" }), []);
  assert.equal(ofType(s.all, "sendMessage").length, 1);
});

test("an empty utterance sends nothing", () => {
  const s = session();
  s.send({ type: "start" });
  assert.deepEqual(s.send({ type: "utteranceEnd" }), []);
  assert.deepEqual(s.send({ type: "transcriptFinal", text: "   " }, { type: "utteranceEnd" }), []);
  assert.equal(ofType(s.all, "sendMessage").length, 0);
});

test("a full turn moves idle -> listening -> thinking -> speaking -> listening and speaks the whole reply", () => {
  const s = session();
  s.send({ type: "start" });
  s.send({ type: "transcriptFinal", text: "Do you deliver?" }, { type: "utteranceEnd" });
  s.send({ type: "replyStarted" });
  const done = s.send({ type: "replyDone", text: "Yes, we deliver within 5 km. Orders over $20 ship free." });
  assert.deepEqual(ofType(done, "speak"), [
    { type: "speak", text: "Yes, we deliver within 5 km. Orders over $20 ship free." },
  ]);
  s.send({ type: "audioStarted" });
  s.send({ type: "audioEnded" });

  assert.deepEqual(statuses(s.all), ["listening", "thinking", "speaking", "listening"]);
});

test("voice mode keeps going turn after turn", () => {
  const s = session();
  s.send({ type: "start" });
  for (const said of ["First question", "Second question"]) {
    s.send({ type: "transcriptFinal", text: said }, { type: "utteranceEnd" });
    s.send({ type: "replyStarted" }, { type: "replyDone", text: "An answer." });
    s.send({ type: "audioStarted" }, { type: "audioEnded" });
  }
  assert.deepEqual(
    ofType(s.all, "sendMessage").map((c) => c.text),
    ["First question", "Second question"]
  );
  assert.deepEqual(statuses(s.all), [
    "listening",
    "thinking", "speaking", "listening",
    "thinking", "speaking", "listening",
  ]);
});

test("an empty reply goes straight back to listening without speaking", () => {
  const s = session();
  s.send({ type: "start" });
  s.send({ type: "transcriptFinal", text: "Hello" }, { type: "utteranceEnd" });
  const done = s.send({ type: "replyDone", text: "  " });
  assert.deepEqual(ofType(done, "speak"), []);
  assert.deepEqual(statuses(done), ["listening"]);
});

test("speech heard while thinking or speaking is not sent (the bot can hear itself)", () => {
  const s = session();
  s.send({ type: "start" });
  s.send({ type: "transcriptFinal", text: "Are you open?" }, { type: "utteranceEnd" });

  s.send({ type: "transcriptFinal", text: "um" }, { type: "utteranceEnd" }); // thinking
  s.send({ type: "replyDone", text: "We are open until nine." }, { type: "audioStarted" });
  s.send({ type: "transcriptFinal", text: "we are open until nine" }, { type: "utteranceEnd" }); // speaking
  s.send({ type: "audioEnded" });

  assert.deepEqual(ofType(s.all, "sendMessage").map((c) => c.text), ["Are you open?"]);

  // ...and none of it leaks into the next utterance.
  s.send({ type: "transcriptFinal", text: "Thanks" }, { type: "utteranceEnd" });
  assert.deepEqual(ofType(s.all, "sendMessage").map((c) => c.text), ["Are you open?", "Thanks"]);
});

test("reply events for a typed message sent while listening are ignored", () => {
  const s = session();
  s.send({ type: "start" });
  const out = s.send({ type: "replyStarted" }, { type: "replyDone", text: "Typed answer." });
  assert.deepEqual(out, []);
});

test("stop ends voice mode from any state with stopAudio and turnOff", () => {
  for (const reach of [
    [] as VoiceEvent[],
    [{ type: "transcriptFinal", text: "Hi" }, { type: "utteranceEnd" }] as VoiceEvent[],
    [
      { type: "transcriptFinal", text: "Hi" },
      { type: "utteranceEnd" },
      { type: "replyDone", text: "Hello!" },
      { type: "audioStarted" },
    ] as VoiceEvent[],
  ]) {
    const s = session();
    s.send({ type: "start" }, ...reach);
    const out = s.send({ type: "stop" });
    assert.deepEqual(out, [
      { type: "stopAudio" },
      { type: "setStatus", status: "idle" },
      { type: "turnOff" },
    ]);
  }
});

test("after stop, nothing more is sent or spoken", () => {
  const s = session();
  s.send({ type: "start" }, { type: "transcriptFinal", text: "half a sentence" }, { type: "stop" });
  const after = s.send(
    { type: "utteranceEnd" },
    { type: "replyDone", text: "Late reply." },
    { type: "audioStarted" },
    { type: "stop" }
  );
  assert.deepEqual(after, []);
  assert.equal(ofType(s.all, "sendMessage").length, 0);
});

test("events before start do nothing", () => {
  const s = session();
  const out = s.send(
    { type: "transcriptFinal", text: "hello" },
    { type: "utteranceEnd" },
    { type: "replyDone", text: "x" },
    { type: "audioEnded" },
    { type: "stop" }
  );
  assert.deepEqual(out, []);
});

test("the core never reads the real clock: a fake clock jumping hours between events changes nothing", () => {
  const run = (advance: (ms: number) => void) => {
    const s = session();
    const script: VoiceEvent[] = [
      { type: "start" },
      { type: "transcriptFinal", text: "Book me in" },
      { type: "utteranceEnd" },
      { type: "replyStarted" },
      { type: "replyDone", text: "Sure, what day?" },
      { type: "audioStarted" },
      { type: "audioEnded" },
    ];
    for (const event of script) {
      s.send(event);
      advance(3 * 60 * 60 * 1000);
    }
    return s.all;
  };

  // Object form needs Node 20.11+; the repo's @types/node (20.4) only knows the old array form.
  (mock.timers as any).enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 });
  try {
    const frozen = run(() => {});
    const jumping = run((ms) => mock.timers.tick(ms));
    assert.deepEqual(jumping, frozen);
  } finally {
    mock.timers.reset();
  }
});
