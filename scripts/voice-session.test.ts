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
  assert.deepEqual(ofType(whileTalking, "sendMessage"), [], "nothing is sent while the person is still talking");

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

test("speech heard while thinking is not sent (the bot is still working on an answer)", () => {
  const s = session();
  s.send({ type: "start" });
  s.send({ type: "transcriptFinal", text: "Are you open?" }, { type: "utteranceEnd" });

  const whileThinking = s.send(
    { type: "transcriptInterim", text: "um" },
    { type: "transcriptFinal", text: "um" },
    { type: "utteranceEnd" }
  );
  assert.deepEqual(whileThinking, [], "no caption, no send, no stop while thinking");

  s.send({ type: "replyDone", text: "We are open until nine." }, { type: "audioStarted" }, { type: "audioEnded" });

  // ...and none of it leaks into the next utterance.
  s.send({ type: "transcriptFinal", text: "Thanks" }, { type: "utteranceEnd" });
  assert.deepEqual(ofType(s.all, "sendMessage").map((c) => c.text), ["Are you open?", "Thanks"]);
});

test("reply events nobody is waiting for are ignored while listening", () => {
  const s = session();
  s.send({ type: "start" });
  const out = s.send({ type: "replyStarted" }, { type: "replyDone", text: "Stray answer." });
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

/** Start, ask something, and get the bot speaking its reply. */
function speaking(reply = "We open at nine on weekdays and ten on Sundays.") {
  const s = session();
  s.send({ type: "start" });
  s.send({ type: "transcriptFinal", text: "When do you open?" }, { type: "utteranceEnd" });
  s.send({ type: "replyStarted" }, { type: "replyDone", text: reply }, { type: "audioStarted" });
  return s;
}

// ---- Live captions (#109) ----

test("captions show, update as the person talks, and clear just before the utterance is sent", () => {
  const s = session();
  s.send({ type: "start" });

  assert.deepEqual(s.send({ type: "transcriptInterim", text: "What" }), [
    { type: "showCaption", text: "What" },
  ]);
  assert.deepEqual(s.send({ type: "transcriptInterim", text: "What time do" }), [
    { type: "showCaption", text: "What time do" },
  ]);
  // A final piece settles; the next interim continues after it.
  assert.deepEqual(s.send({ type: "transcriptFinal", text: "What time do you open" }), [
    { type: "showCaption", text: "What time do you open" },
  ]);
  assert.deepEqual(s.send({ type: "transcriptInterim", text: "on Sun" }), [
    { type: "showCaption", text: "What time do you open on Sun" },
  ]);
  s.send({ type: "transcriptFinal", text: "on Sunday?" });

  assert.deepEqual(s.send({ type: "utteranceEnd" }), [
    { type: "clearCaption" },
    { type: "sendMessage", text: "What time do you open on Sunday?", inputMode: "voice" },
    { type: "setStatus", status: "thinking" },
  ]);
});

test("an empty interim (silence) doesn't blank a caption that is showing", () => {
  const s = session();
  s.send({ type: "start" }, { type: "transcriptFinal", text: "Hello" });
  assert.deepEqual(s.send({ type: "transcriptInterim", text: "  " }), []);
});

test("a caption that never became words is cleared when the utterance ends, and nothing is sent", () => {
  const s = session();
  s.send({ type: "start" }, { type: "transcriptInterim", text: "hm" });
  assert.deepEqual(s.send({ type: "utteranceEnd" }), [{ type: "clearCaption" }]);
  assert.deepEqual(s.send({ type: "utteranceEnd" }), [], "cleared only once");
  assert.equal(ofType(s.all, "sendMessage").length, 0);
});

test("stop clears a caption that is showing", () => {
  const s = session();
  s.send({ type: "start" }, { type: "transcriptInterim", text: "Can I" });
  assert.deepEqual(s.send({ type: "stop" }), [
    { type: "stopAudio" },
    { type: "clearCaption" },
    { type: "setStatus", status: "idle" },
    { type: "turnOff" },
  ]);
});

// ---- Barge-in (#109) ----

test("words heard while the bot speaks stop the audio at once, mark the reply cut off, and listen", () => {
  const s = speaking();
  assert.deepEqual(s.send({ type: "transcriptInterim", text: "Actually" }), [
    { type: "stopAudio" },
    { type: "markReplyInterrupted" },
    { type: "setStatus", status: "listening" },
    { type: "showCaption", text: "Actually" },
  ]);

  // The new utterance is sent normally.
  s.send({ type: "transcriptFinal", text: "Actually, what about Saturday?" });
  const sent = s.send({ type: "utteranceEnd" });
  assert.deepEqual(ofType(sent, "sendMessage"), [
    { type: "sendMessage", text: "Actually, what about Saturday?", inputMode: "voice" },
  ]);
  assert.deepEqual(statuses(s.all), ["listening", "thinking", "speaking", "listening", "thinking"]);
});

test("a final transcript while speaking barges in too, and starts the new utterance", () => {
  const s = speaking();
  const out = s.send({ type: "transcriptFinal", text: "Stop" });
  assert.deepEqual(out, [
    { type: "stopAudio" },
    { type: "markReplyInterrupted" },
    { type: "setStatus", status: "listening" },
    { type: "showCaption", text: "Stop" },
  ]);
  assert.deepEqual(ofType(s.send({ type: "utteranceEnd" }), "sendMessage").map((c) => c.text), ["Stop"]);
});

test("no words while speaking (a cough, a door, the bot's own echo cancelled) never stops it", () => {
  const s = speaking();
  const out = s.send(
    { type: "transcriptInterim", text: "" },
    { type: "transcriptInterim", text: "   " },
    { type: "transcriptFinal", text: "" },
    { type: "utteranceEnd" }
  );
  assert.deepEqual(out, []);
  assert.deepEqual(statuses(s.send({ type: "audioEnded" })), ["listening"]);
  assert.equal(ofType(s.all, "stopAudio").length, 0);
  assert.equal(ofType(s.all, "markReplyInterrupted").length, 0);
});

test("barge-in happens once: the audio that ends after it changes nothing", () => {
  const s = speaking();
  s.send({ type: "transcriptInterim", text: "Wait" });
  const after = s.send({ type: "transcriptInterim", text: "Wait a" }, { type: "audioEnded" });
  assert.deepEqual(after, [{ type: "showCaption", text: "Wait a" }]);
  assert.equal(ofType(s.all, "markReplyInterrupted").length, 1);
});

// ---- Typing in voice mode (#109) ----

test("typedSend while listening sends the typed message and waits to speak its reply", () => {
  const s = session();
  s.send({ type: "start" });
  assert.deepEqual(s.send({ type: "typedSend", text: "me@example.com" }), [
    { type: "sendMessage", text: "me@example.com", inputMode: "text" },
    { type: "setStatus", status: "thinking" },
  ]);
  const done = s.send({ type: "replyStarted" }, { type: "replyDone", text: "Thanks, noted." });
  assert.deepEqual(ofType(done, "speak"), [{ type: "speak", text: "Thanks, noted." }]);
  s.send({ type: "audioStarted" }, { type: "audioEnded" });
  assert.deepEqual(statuses(s.all), ["listening", "thinking", "speaking", "listening"]);
});

test("typedSend while speaking stops the audio, marks the reply cut off, then sends", () => {
  const s = speaking();
  assert.deepEqual(s.send({ type: "typedSend", text: "Order #4417" }), [
    { type: "stopAudio" },
    { type: "markReplyInterrupted" },
    { type: "sendMessage", text: "Order #4417", inputMode: "text" },
    { type: "setStatus", status: "thinking" },
  ]);
  // Its reply is spoken.
  const done = s.send({ type: "replyDone", text: "Found it." });
  assert.deepEqual(ofType(done, "speak"), [{ type: "speak", text: "Found it." }]);
});

test("typedSend drops half-heard speech and its caption", () => {
  const s = session();
  s.send({ type: "start" }, { type: "transcriptFinal", text: "my email is" });
  assert.deepEqual(s.send({ type: "typedSend", text: "me@example.com" }), [
    { type: "clearCaption" },
    { type: "sendMessage", text: "me@example.com", inputMode: "text" },
    { type: "setStatus", status: "thinking" },
  ]);
  s.send({ type: "replyDone", text: "Got it." }, { type: "audioStarted" }, { type: "audioEnded" });
  s.send({ type: "transcriptFinal", text: "Thanks" }, { type: "utteranceEnd" });
  assert.deepEqual(ofType(s.all, "sendMessage").map((c) => c.text), ["me@example.com", "Thanks"]);
});

test("typedSend while a reply is still arriving: the old reply is not spoken, the new one is", () => {
  const s = session();
  s.send({ type: "start" });
  s.send({ type: "transcriptFinal", text: "List your services" }, { type: "utteranceEnd" });
  s.send({ type: "replyStarted" });

  assert.deepEqual(s.send({ type: "typedSend", text: "Just prices please" }), [
    { type: "sendMessage", text: "Just prices please", inputMode: "text" },
  ]);
  assert.deepEqual(s.send({ type: "replyDone", text: "We offer A, B and C." }), [], "stale reply stays silent");
  assert.deepEqual(ofType(s.send({ type: "replyDone", text: "A is $10." }), "speak"), [
    { type: "speak", text: "A is $10." },
  ]);
});

test("typedSend after a reply was handed to speech but before audio started cancels that speech", () => {
  const s = session();
  s.send({ type: "start" });
  s.send({ type: "transcriptFinal", text: "Hi" }, { type: "utteranceEnd" });
  s.send({ type: "replyDone", text: "Hello there." });
  assert.deepEqual(s.send({ type: "typedSend", text: "Prices?" }), [
    { type: "stopAudio" },
    { type: "sendMessage", text: "Prices?", inputMode: "text" },
  ]);
  // The cancelled reply's audio never comes; the new reply is spoken.
  assert.deepEqual(ofType(s.send({ type: "replyDone", text: "From $10." }), "speak"), [
    { type: "speak", text: "From $10." },
  ]);
});

test("typing without sending is not an event, so the bot keeps speaking", () => {
  // The chat only reports typedSend when a message is actually sent; there is
  // no keystroke event, so prove nothing else in a speaking turn stops audio.
  const s = speaking();
  s.send({ type: "replyStarted" });
  assert.equal(ofType(s.all, "stopAudio").length, 0);
  assert.deepEqual(statuses(s.send({ type: "audioEnded" })), ["listening"]);
});

test("an empty typed message, or one before voice mode starts, does nothing", () => {
  const s = session();
  assert.deepEqual(s.send({ type: "typedSend", text: "hi" }), []);
  s.send({ type: "start" });
  assert.deepEqual(s.send({ type: "typedSend", text: "   " }), []);
});
