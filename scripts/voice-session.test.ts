/**
 * Offline tests for the duplex voice-session core (voice mode spec #104).
 * Events in, commands out: no browser, no network, no real clock.
 *
 *   node --experimental-strip-types --test scripts/voice-session.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GREETING,
  HIDDEN_NOTICE,
  MAX_ANSWER_CHARS,
  MAX_SESSION_MS,
  MAX_LENGTH_NOTICE,
  QUIET_NOTICE,
  SILENCE_MS,
  SPOKEN_ANSWER_CHARS,
  idleVoiceState,
  speakable,
  voiceStep,
  type VoiceCommand,
  type VoiceEvent,
} from "../src/voice/session.ts";

/** Drives the core through its public step function, like the browser wiring does. */
function session(started = true) {
  let state = idleVoiceState;
  const all: VoiceCommand[] = [];
  const s = {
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
    /** The visitor says something (in transcript pieces). */
    hear: (...deltas: string[]) => s.send(...deltas.map((delta): VoiceEvent => ({ type: "inputTranscript", delta }))),
    /** The bot says something out loud, start to finish. */
    speak: (...deltas: string[]) =>
      s.send(
        { type: "botAudio", playing: true },
        ...deltas.map((delta): VoiceEvent => ({ type: "outputTranscript", delta })),
        { type: "botAudio", playing: false }
      ),
    all,
    get state() {
      return state;
    },
  };
  if (started) s.send({ type: "start", nowMs: 0 });
  return s;
}

const ofType = <T extends VoiceCommand["type"]>(cmds: VoiceCommand[], type: T) =>
  cmds.filter((c) => c.type === type) as Extract<VoiceCommand, { type: T }>[];

const statuses = (cmds: VoiceCommand[]) => ofType(cmds, "setStatus").map((c) => c.status);
const sends = (cmds: VoiceCommand[]) => ofType(cmds, "sendMessage").map((c) => [c.text, c.inputMode]);
const cleared = (cmds: VoiceCommand[]) => ofType(cmds, "clearCaption").map((c) => c.who).sort();
const exchanges = (cmds: VoiceCommand[]) => ofType(cmds, "addExchange").map((c) => [c.question, c.answer]);

test("start listens and asks the voice to greet the visitor", () => {
  const s = session(false);
  const out = s.send({ type: "start", nowMs: 0 });
  assert.deepEqual(statuses(out), ["listening"]);
  assert.deepEqual(ofType(out, "appendCommentary"), [{ type: "appendCommentary", delegationId: null, content: GREETING }]);
});

test("events before start do nothing", () => {
  const s = session(false);
  const out = s.send(
    { type: "inputTranscript", delta: "hello" },
    { type: "delegation", id: "d1" },
    { type: "typedSend", text: "hi" },
    { type: "replyDone", text: "x" },
    { type: "botAudio", playing: true },
    { type: "tick", nowMs: SILENCE_MS * 10 },
    { type: "visibilityHidden" },
    { type: "stop" }
  );
  assert.deepEqual(out, []);
});

test("the greeting is added to the thread as a bot-only line once it has been said", () => {
  const s = session();
  const out = s.speak("Hi there!", " How can I help?");
  assert.deepEqual(exchanges(out), [["", "Hi there! How can I help?"]]);
  assert.deepEqual(statuses(out), ["speaking", "listening"]);
});

test("visitor speech shows as a live caption that grows piece by piece", () => {
  const s = session();
  const out = s.hear("Do you", " deliver", " on Sundays?");
  assert.deepEqual(
    ofType(out, "showCaption").map((c) => [c.who, c.text]),
    [
      ["visitor", "Do you"],
      ["visitor", "Do you deliver"],
      ["visitor", "Do you deliver on Sundays?"],
    ]
  );
});

test("small talk the voice answers itself goes into the thread when the bot finishes speaking", () => {
  const s = session();
  s.hear("Thanks", " so much!");
  const during = s.send({ type: "botAudio", playing: true }, { type: "outputTranscript", delta: "You're welcome!" });
  assert.deepEqual(ofType(during, "showCaption").map((c) => [c.who, c.text]), [["bot", "You're welcome!"]]);
  assert.deepEqual(exchanges(during), []);
  assert.deepEqual(cleared(during), [], "the visitor's words stay on screen while the bot answers");
  const done = s.send({ type: "botAudio", playing: false });
  assert.deepEqual(exchanges(done), [["Thanks so much!", "You're welcome!"]]);
  assert.deepEqual(cleared(done), ["bot", "visitor"], "both captions become thread lines together");
  assert.deepEqual(statuses(done), ["listening"]);
});

test("a delegated question goes through the chat as a voice message, and its answer is handed back to be said", () => {
  const s = session();
  s.hear("What are", " your hours?");
  const asked = s.send({ type: "delegation", id: "d1" });
  assert.deepEqual(sends(asked), [["What are your hours?", "voice"]]);
  assert.deepEqual(cleared(asked), ["visitor"], "the question now shows as a chat message");
  assert.deepEqual(statuses(asked), ["thinking"]);

  const ack = s.speak("Let me check that.");
  assert.deepEqual(exchanges(ack), [["", "Let me check that."]], "the acknowledgement stays in the thread as a bot line");
  assert.deepEqual(statuses(ack), ["speaking", "thinking"]);

  const answered = s.send({ type: "replyDone", text: "We're open **9am to 5pm**, Monday to Friday." });
  const [commentary] = ofType(answered, "appendCommentary");
  assert.equal(commentary.delegationId, "d1");
  assert.match(commentary.content, /word for word/);
  assert.match(commentary.content, /We're open 9am to 5pm, Monday to Friday\./);
  assert.deepEqual(statuses(answered), ["listening"]);

  const said = s.speak("We're open 9am to 5pm, Monday to Friday.");
  assert.deepEqual(exchanges(said), [], "the chat already shows the answer");
  assert.deepEqual(ofType(said, "showCaption"), [], "no caption: the answer's bubble shows the words being said");
  assert.deepEqual(statuses(said), ["speaking", "listening"]);
});

test("a delegation after the bot has started its acknowledgement still sends what the visitor asked", () => {
  const s = session();
  s.hear("Can I book a table?");
  s.send({ type: "botAudio", playing: true }, { type: "outputTranscript", delta: "Sure, one moment." });
  const out = s.send({ type: "delegation", id: "d1" }, { type: "botAudio", playing: false });
  assert.deepEqual(sends(out), [["Can I book a table?", "voice"]]);
  assert.deepEqual(exchanges(out), [["", "Sure, one moment."]]);
});

test("with no acknowledgement spoken, the answer's spoken version is still kept out, and later small talk isn't", () => {
  const s = session();
  s.hear("What's the price?");
  s.send({ type: "delegation", id: "d1" }, { type: "replyDone", text: "It's $10." });
  assert.deepEqual(exchanges(s.speak("It's ten dollars.")), []);
  s.hear("Great, thanks");
  assert.deepEqual(exchanges(s.speak("Anytime!")), [["Great, thanks", "Anytime!"]]);
});

test("one chat message at a time: a second delegation waits for the first answer", () => {
  const s = session();
  s.hear("Hours?");
  const first = s.send({ type: "delegation", id: "d1" });
  s.hear("And where are you?");
  const second = s.send({ type: "delegation", id: "d2" });
  assert.deepEqual(sends(first), [["Hours?", "voice"]]);
  assert.deepEqual(sends(second), []);
  const done = s.send({ type: "replyDone", text: "9 to 5." });
  assert.equal(ofType(done, "appendCommentary")[0].delegationId, "d1");
  assert.deepEqual(sends(done), [["And where are you?", "voice"]]);
  const done2 = s.send({ type: "replyDone", text: "Main Street." });
  assert.equal(ofType(done2, "appendCommentary")[0].delegationId, "d2");
});

test("a failed answer tells the voice so, instead of leaving it waiting", () => {
  const s = session();
  s.hear("Hours?");
  s.send({ type: "delegation", id: "d1" });
  const out = s.send({ type: "replyDone", text: "" });
  const [commentary] = ofType(out, "appendCommentary");
  assert.equal(commentary.delegationId, "d1");
  assert.match(commentary.content, /couldn't be found/);
});

test("a delegation with nothing new heard uses what the visitor last said", () => {
  const s = session();
  s.hear("Do you ship abroad?");
  s.speak("Good question.");
  const out = s.send({ type: "delegation", id: "d1" });
  assert.deepEqual(sends(out), [["Do you ship abroad?", "voice"]]);
});

test("a delegation before the visitor said anything asks them to repeat it", () => {
  const s = session();
  const out = s.send({ type: "delegation", id: "d1" });
  assert.deepEqual(sends(out), []);
  assert.match(ofType(out, "appendCommentary")[0].content, /say it again/);
});

test("a typed message in voice mode goes through the chat as text, and its answer is spoken", () => {
  const s = session();
  const sent = s.send({ type: "typedSend", text: "  my email is a@b.co  " });
  assert.deepEqual(sends(sent), [["my email is a@b.co", "text"]]);
  assert.deepEqual(statuses(sent), ["thinking"]);
  const done = s.send({ type: "replyDone", text: "Thanks, noted." });
  const [commentary] = ofType(done, "appendCommentary");
  assert.equal(commentary.delegationId, null);
  assert.match(commentary.content, /typed in the chat: "my email is a@b.co"/);
  assert.match(commentary.content, /word for word/);
  assert.match(commentary.content, /Thanks, noted\./);
  assert.deepEqual(exchanges(s.speak("Got it, thanks!")), []);
});

test("a typed message whose answer failed isn't spoken, and an empty one does nothing", () => {
  const s = session();
  assert.deepEqual(s.send({ type: "typedSend", text: "   " }), []);
  s.send({ type: "typedSend", text: "hi" });
  assert.deepEqual(ofType(s.send({ type: "replyDone", text: "" }), "appendCommentary"), []);
});

test("the last words of a question can arrive after the bot starts answering; they still belong to it", () => {
  // Seen live: the visitor's transcript lags their speech by over a second.
  const s = session();
  s.hear("Okay,", " thank you", " so");
  s.send({ type: "botAudio", playing: true }, { type: "outputTranscript", delta: "You're" });
  const late = s.hear(" much");
  assert.deepEqual(
    ofType(late, "showCaption").map((c) => [c.who, c.text]),
    [["visitor", "Okay, thank you so much"]],
    "the visitor's caption stays up and keeps their late words"
  );
  assert.deepEqual(cleared(late), []);
  const out = s.send({ type: "outputTranscript", delta: " welcome." }, { type: "botAudio", playing: false });
  assert.deepEqual(exchanges(out), [["Okay, thank you so much", "You're welcome."]]);
});

test("words the visitor says over a spoken answer start the next turn", () => {
  const s = session();
  s.hear("Hours?");
  s.send({ type: "delegation", id: "d1" });
  s.speak("Let me check.");
  s.send({ type: "replyDone", text: "9 to 5." });
  s.send({ type: "botAudio", playing: true }, { type: "outputTranscript", delta: "We're open nine to five." });
  const over = s.hear("Okay");
  assert.deepEqual(ofType(over, "showCaption"), [], "nothing new shows while the answer is spoken");
  const answered = s.send({ type: "botAudio", playing: false });
  assert.deepEqual(exchanges(answered), []);
  assert.deepEqual(
    ofType(answered, "showCaption").map((c) => [c.who, c.text]),
    [["visitor", "Okay"]],
    "what they said over the answer shows once it ends"
  );
  s.hear(", thanks");
  assert.deepEqual(exchanges(s.speak("You're welcome!")), [["Okay, thanks", "You're welcome!"]]);
});

test("the late tail of a question already sent to the chat never shows as a caption", () => {
  const s = session();
  s.hear("What are your");
  s.send({ type: "delegation", id: "d1" });
  s.send({ type: "botAudio", playing: true }, { type: "outputTranscript", delta: "Let me check." });
  const tail = s.hear(" hours?");
  assert.deepEqual(ofType(tail, "showCaption"), []);
  const done = s.send({ type: "botAudio", playing: false });
  assert.deepEqual(ofType(done, "showCaption"), []);
  assert.deepEqual(cleared(done), ["bot"]);
  assert.deepEqual(exchanges(done), [["", "Let me check."]], "the acknowledgement alone, without the tail");
});

test("a pause mid-turn splits it, and the second part is treated like the first", () => {
  const s = session();
  // A delegated turn's acknowledgement, spoken in two goes: both parts are bot lines.
  s.hear("What are your hours?");
  s.send({ type: "delegation", id: "d1" });
  assert.deepEqual(exchanges([...s.speak("Sure —"), ...s.speak(" let me check our hours.")]), [
    ["", "Sure —"],
    ["", "let me check our hours."],
  ]);
  // Small talk in two goes: both parts are kept.
  s.send({ type: "replyDone", text: "9 to 5." });
  s.speak("Nine to five.");
  s.hear("Cool");
  assert.deepEqual(exchanges(s.speak("Glad")), [["Cool", "Glad"]]);
  assert.deepEqual(exchanges(s.speak(" I could help!")), [["", " I could help!".trim()]]);
});

test("a pause in the bot's audio without new speech adds nothing", () => {
  const s = session();
  const out = s.send({ type: "botAudio", playing: true }, { type: "botAudio", playing: false });
  assert.deepEqual(exchanges(out), []);
});

test("chat replies nobody asked for are ignored", () => {
  const s = session();
  assert.deepEqual(s.send({ type: "replyDone", text: "Stray answer." }), []);
});

test("stop keeps the turn in progress, clears the caption, and turns off with the notice", () => {
  const s = session();
  s.hear("Hi");
  s.send({ type: "botAudio", playing: true }, { type: "outputTranscript", delta: "Hello!" });
  const out = s.send({ type: "stop", notice: "Voice mode ended." });
  assert.deepEqual(exchanges(out), [["Hi", "Hello!"]]);
  assert.deepEqual(cleared(out), ["bot", "visitor"]);
  assert.deepEqual(statuses(out), ["idle"]);
  assert.deepEqual(ofType(out, "turnOff"), [{ type: "turnOff", notice: "Voice mode ended." }]);
});

test("stop clears a visitor caption that is showing, and keeps what the bot never got to answer", () => {
  const s = session();
  s.hear("one more thing");
  const out = s.send({ type: "stop" });
  assert.deepEqual(cleared(out), ["visitor"]);
  assert.deepEqual(exchanges(out), [["one more thing", ""]]);
});

test("after stop, a late answer or speech does nothing", () => {
  const s = session();
  s.hear("Hours?");
  s.send({ type: "delegation", id: "d1" }, { type: "stop" });
  assert.deepEqual(s.send({ type: "replyDone", text: "9 to 5" }, { type: "outputTranscript", delta: "x" }), []);
});

// Automatic off (#114). Ticks come about once a second from the browser; times are ms since start.

const tick = (nowMs: number): VoiceEvent => ({ type: "tick", nowMs });
const turnOffs = (cmds: VoiceCommand[]) => ofType(cmds, "turnOff");

test("voice mode turns off after 60 s in which nobody spoke", () => {
  const s = session();
  assert.equal(SILENCE_MS, 60_000);
  assert.deepEqual(s.send(tick(1_000), tick(30_000), tick(SILENCE_MS - 1)), []);
  const out = s.send(tick(SILENCE_MS));
  assert.deepEqual(turnOffs(out), [{ type: "turnOff", notice: QUIET_NOTICE }]);
  assert.deepEqual(statuses(out), ["idle"]);
  assert.equal(s.state.status, "idle");
});

test("the visitor speaking starts the quiet period again", () => {
  const s = session();
  s.send(tick(50_000));
  s.hear("Hello?");
  // Counted from the first tick after the speech, so never early.
  assert.deepEqual(s.send(tick(51_000), tick(51_000 + SILENCE_MS - 1)), []);
  assert.equal(turnOffs(s.send(tick(51_000 + SILENCE_MS))).length, 1);
});

test("time the bot spends speaking doesn't count as silence", () => {
  const s = session();
  s.send({ type: "botAudio", playing: true }, { type: "outputTranscript", delta: "A long story..." });
  assert.deepEqual(turnOffs(s.send(tick(10_000), tick(90_000), tick(200_000))), []);
  s.send({ type: "botAudio", playing: false });
  assert.deepEqual(turnOffs(s.send(tick(201_000), tick(201_000 + SILENCE_MS - 1))), []);
  assert.equal(turnOffs(s.send(tick(201_000 + SILENCE_MS))).length, 1);
});

test("time the chat spends working on an answer doesn't count as silence", () => {
  const s = session();
  s.hear("What are your hours?");
  s.send({ type: "delegation", id: "d1" });
  assert.deepEqual(turnOffs(s.send(tick(1_000), tick(70_000), tick(150_000))), []);
  s.send({ type: "replyDone", text: "9 to 5." });
  s.send(tick(151_000));
  assert.deepEqual(turnOffs(s.send(tick(151_000 + SILENCE_MS - 1))), []);
  assert.equal(turnOffs(s.send(tick(151_000 + SILENCE_MS))).length, 1);
});

test("a typed message waiting in line keeps voice mode on too", () => {
  const s = session();
  s.send({ type: "typedSend", text: "first" }, { type: "typedSend", text: "second" });
  s.send({ type: "replyDone", text: "One." });
  assert.deepEqual(turnOffs(s.send(tick(1_000), tick(100_000))), []);
});

test("turning off for silence still keeps what was said in the thread", () => {
  const s = session();
  s.hear("um");
  s.send(tick(1_000));
  const out = s.send(tick(1_000 + SILENCE_MS));
  assert.deepEqual(exchanges(out), [["um", ""]]);
  assert.equal(turnOffs(out).length, 1);
});

test("voice mode turns off when the page is hidden", () => {
  const s = session();
  s.hear("Hi");
  const out = s.send({ type: "visibilityHidden" });
  assert.deepEqual(turnOffs(out), [{ type: "turnOff", notice: HIDDEN_NOTICE }]);
  assert.deepEqual(statuses(out), ["idle"]);
});

test("voice mode turns off at the maximum length, even mid-conversation, and says how to start again", () => {
  const s = session();
  assert.equal(MAX_SESSION_MS, 10 * 60_000);
  assert.match(MAX_LENGTH_NOTICE, /10 minutes/);
  assert.match(MAX_LENGTH_NOTICE, /voice button/);
  s.send({ type: "botAudio", playing: true }, { type: "outputTranscript", delta: "Talking" });
  assert.deepEqual(s.send(tick(MAX_SESSION_MS - 1)), []);
  const out = s.send(tick(MAX_SESSION_MS));
  assert.deepEqual(turnOffs(out), [{ type: "turnOff", notice: MAX_LENGTH_NOTICE }]);
});

test("the maximum length counts from when this session started", () => {
  const s = session(false);
  s.send({ type: "start", nowMs: 5_000 }, { type: "botAudio", playing: true });
  assert.deepEqual(s.send(tick(5_000 + MAX_SESSION_MS - 1)), []);
  assert.equal(turnOffs(s.send(tick(5_000 + MAX_SESSION_MS))).length, 1);
});

test("after an automatic turn-off, a late answer does nothing and voice mode can start again", () => {
  const s = session();
  s.hear("Hours?");
  s.send({ type: "delegation", id: "d1" }, { type: "visibilityHidden" });
  assert.deepEqual(s.send({ type: "replyDone", text: "9 to 5" }, tick(SILENCE_MS * 3)), []);
  const again = s.send({ type: "start", nowMs: 1_000_000 });
  assert.deepEqual(statuses(again), ["listening"]);
  assert.deepEqual(s.send(tick(1_000_000 + SILENCE_MS - 1)), []);
  assert.equal(turnOffs(s.send(tick(1_000_000 + SILENCE_MS))).length, 1);
});

test("speakable turns markdown into words and leaves links and code to the chat", () => {
  assert.equal(speakable("**Bold** and _it_ [our menu](https://x.co/menu)."), "Bold and it our menu.");
  assert.equal(speakable("See https://x.co/a?b=1 now"), "See (link in the chat) now");
  assert.equal(speakable("# Title\n- one\n- two"), "Title. one. two");
  assert.match(speakable("Run:\n```js\nx()\n```"), /code is in the chat/);
});

test("speakable cuts a long answer at a sentence and says the rest is in the chat", () => {
  const long = "This is a sentence. ".repeat(200);
  const out = speakable(long);
  assert.ok(out.length <= MAX_ANSWER_CHARS + 40);
  assert.match(out, /sentence\. \(The rest is in the chat\.\)$/);
});

test("a long answer is said word for word from its start, then points to the chat", () => {
  const s = session();
  s.hear("What products do you sell?");
  s.send({ type: "delegation", id: "d1" });
  const items = Array.from({ length: 12 }, (_, i) =>
    `${i + 1}. **Item ${i + 1}**\n   - Price: ${50 + i}.00 HKD\n   - Description: A fresh dish made today.`
  ).join("\n");
  const [commentary] = ofType(
    s.send({ type: "replyDone", text: `Here are the products available in the store:\n\n${items}` }),
    "appendCommentary"
  );
  assert.match(commentary.content, /word for word/);
  assert.match(
    commentary.content,
    /Here are the products available in the store: 1\. Item 1\. Price: 50\.00 HKD\. Description: A fresh dish made today\. 2\. Item 2\./
  );
  const spoken = commentary.content.slice(commentary.content.indexOf("Here are"));
  assert.ok(spoken.length <= SPOKEN_ANSWER_CHARS + 40, `${spoken.length} chars`);
  assert.match(spoken, /\. \(The rest is in the chat\.\)$/);
});

test("a spoken answer split by pauses shows no caption for any part, and adds nothing", () => {
  const s = session();
  s.hear("What products do you sell?");
  s.send({ type: "delegation", id: "d1" });
  s.speak("Sure, let me check.");
  s.send({ type: "replyDone", text: "Here are our products: a Buddha Bowl. A quiche." });
  const parts = [...s.speak("Here are our products:"), ...s.speak(" a Buddha Bowl."), ...s.speak(" A quiche.")];
  assert.deepEqual(ofType(parts, "showCaption"), []);
  assert.deepEqual(exchanges(parts), []);
  s.hear("Thanks");
  const next = s.speak("You're welcome!");
  assert.deepEqual(ofType(next, "showCaption").map((c) => c.who), ["bot"], "the next small talk is captioned again");
  assert.deepEqual(exchanges(next), [["Thanks", "You're welcome!"]]);
});
