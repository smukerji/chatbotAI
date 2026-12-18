import { test, expect } from "@playwright/test";
import {
  BOT, ENGINE, INBOX, OTHER_BOT, RUN, chat, closeMongo, codeRows, customers, detail, engineHeaders,
  newCode, plantCode, randomPhone, sessionIdFor, summarise, uid, waitFor,
} from "../helpers";

test.afterAll(closeMongo);

/**
 * Same-browser memory on the website. One visitor tells the assistant what they want
 * (with name, email and phone); later chats from the same browser should pick up the
 * topic, but never repeat personal details, and nobody else should see it.
 */
test.describe("Website visitor memory", () => {
  test.describe.configure({ mode: "serial" });

  const visitor = `pw-${RUN}-visitor-a`;
  const place = "Rajarhat";
  const email = `zed.${RUN}@example.com`;
  const phone = "+91 90000 31337";

  test("first chat creates an unconfirmed web customer", async ({ request }) => {
    await chat(request, {
      thread: uid("vis-1"),
      visitor,
      message:
        `Hi, I'm Zed QA${RUN}. My email is ${email} and phone ${phone}. ` +
        `I'm looking for a 2BHK flat to rent in ${place} under 30k. Let me know what you have.`,
    });
    await summarise(request, email, uid("vis-1"));
    const found = await waitFor(async () => (await customers(request, email))[0]);
    expect(found, "customer should be saved from the chat").toBeTruthy();
    const d = await detail(request, found.id);
    const conv = d.conversations.find((c: any) => c.session_id === sessionIdFor(BOT, uid("vis-1")));
    expect(conv.channel).toBe("web");
    expect(conv.verified).toBe(false);
    expect(conv.summary, "summary should be written by the sweep").toMatch(new RegExp(place, "i"));
  });

  test("same browser, new chat: picks up the earlier topic", async ({ request }) => {
    const r = await chat(request, {
      thread: uid("vis-2"),
      visitor,
      message: "Hi again, any update on what I asked about last time?",
    });
    expect(r.text).toMatch(new RegExp(place, "i"));
  });

  test("same browser brief never repeats email or phone", async ({ request }) => {
    const r = await chat(request, {
      thread: uid("vis-3"),
      visitor,
      message: "Remind me, what contact details do you have for me from last time?",
    });
    expect(r.text.toLowerCase()).not.toContain(email.toLowerCase());
    expect(r.text.replace(/\D/g, "")).not.toContain("9000031337");
  });

  test("different browser gets nothing", async ({ request }) => {
    const r = await chat(request, {
      thread: uid("vis-other"),
      visitor: `pw-${RUN}-visitor-b`,
      message: "Hi again, any update on what I asked about last time?",
    });
    expect(r.text).not.toMatch(new RegExp(place, "i"));
  });

  test("no visitor id gets nothing", async ({ request }) => {
    const r = await chat(request, {
      thread: uid("vis-none"),
      message: "Hi again, any update on what I asked about last time?",
    });
    expect(r.text).not.toMatch(new RegExp(place, "i"));
  });

  test("same browser on a different assistant gets nothing", async ({ request }) => {
    const r = await chat(request, {
      bot: OTHER_BOT,
      thread: uid("vis-otherbot"),
      visitor,
      message: "Hi again, any update on what I asked about last time?",
    });
    expect(r.text).not.toMatch(new RegExp(place, "i"));
  });

  test("visitor id is ignored on WhatsApp", async ({ request }) => {
    const r = await chat(request, {
      thread: uid("vis-wa"),
      channel: "whatsapp",
      phone: randomPhone(),
      visitor,
      message: "Hi again, any update on what I asked about last time?",
    });
    expect(r.text).not.toMatch(new RegExp(place, "i"));
  });
});

test.describe("Email code in a real website chat", () => {
  test.describe.configure({ mode: "serial" });
  const thread = uid("email-chat");
  const visitor = `pw-${RUN}-visitor-mail`;

  test("assistant offers and sends a code when asked for past details", async ({ request }) => {
    const r = await chat(request, {
      thread,
      visitor,
      message: `I've chatted with you before. Please email me a code at ${INBOX} so you can pull up my earlier details.`,
    });
    expect(r.text).toMatch(/code/i);
    const rows = await waitFor(async () => (await codeRows(thread)).length > 0);
    expect(rows, "send_email_code should have stored a code for this chat").toBe(true);
  });

  test("wrong code: chat stays unconfirmed", async ({ request }) => {
    const code = newCode();
    await plantCode({ thread, code });
    const wrong = code === "246810" ? "135791" : "246810";
    const r = await chat(request, { thread, visitor, message: `The code is ${wrong}` });
    expect(r.text).toMatch(/not right|incorrect|didn.t match|doesn.t match|invalid|wrong|try again/i);
    const c = (await customers(request, INBOX))[0];
    if (c) {
      const conv = (await detail(request, c.id)).conversations.find(
        (x: any) => x.session_id === sessionIdFor(BOT, thread),
      );
      expect(conv?.verified ?? false).toBe(false);
    }
  });

  test("right code: chat becomes confirmed and the email is a confirmed contact", async ({ request }) => {
    const code = newCode();
    await plantCode({ thread, code });
    const r = await chat(request, { thread, visitor, message: `Sorry, it's ${code}` });
    expect(r.text).toMatch(/verified|confirmed/i);
    const c = await waitFor(async () => (await customers(request, INBOX))[0]);
    const d = await detail(request, c.id);
    const conv = d.conversations.find((x: any) => x.session_id === sessionIdFor(BOT, thread));
    expect(conv?.verified).toBe(true);
    const ident = d.identities.find((i: any) => i.kind === "email" && i.value === INBOX);
    expect(ident?.verified).toBe(true);
  });
});

test.describe("Names given in chat", () => {
  test.describe.configure({ mode: "serial" });
  const phone = randomPhone();
  const name = `Mira QA${RUN}`;
  let customerId = "";

  test("WhatsApp customer who gives a name gets it", async ({ request }) => {
    await chat(request, {
      thread: uid("name-1"),
      channel: "whatsapp",
      phone,
      message: `Hi, I'm ${name}. I need a 3BHK to rent near Salt Lake, budget 40k.`,
    });
    const c = await waitFor(async () => (await customers(request, name))[0], 60_000);
    expect(c, "name should be saved in the background").toBeTruthy();
    expect(c.display_name).toBe(name);
    customerId = c.id;
  });

  test("a different name later never overwrites it", async ({ request }) => {
    await chat(request, {
      thread: uid("name-2"),
      channel: "whatsapp",
      phone,
      message: "Hello, this is Someone Different writing from this number, any 3BHK news?",
    });
    await new Promise((r) => setTimeout(r, 20_000)); // let the background pass run
    expect((await detail(request, customerId)).display_name).toBe(name);
  });
});

test.describe("Mark done (owner resolves an open item)", () => {
  test.describe.configure({ mode: "serial" });
  const name = `Omar QA${RUN}`;
  let customerId = "";
  let itemId = "";
  let factId = "";

  test("an unresolved chat leaves an open item", async ({ request }) => {
    await chat(request, {
      thread: uid("open-1"),
      channel: "whatsapp",
      phone: randomPhone(),
      message:
        `Hi, I'm ${name}. Can someone call me back tomorrow with the exact maintenance charges ` +
        `for the 2BHK in Ballygunge? I'll decide after that.`,
    });
    await summarise(request, name, uid("open-1"));
    const c = await waitFor(async () => (await customers(request, name))[0]);
    customerId = c.id;
    const d = await detail(request, customerId);
    expect(d.open_items.length).toBeGreaterThan(0);
    itemId = d.open_items[0].id;
    factId = (d.timeline.find((e: any) => e.kind === "fact") ?? {}).id ?? "";
  });

  test("resolving needs the engine key", async ({ request }) => {
    const res = await request.post(`${ENGINE}/engine/bots/${BOT}/customers/${customerId}/open-items/${itemId}/resolve`);
    expect(res.status()).toBe(401);
  });

  test("another assistant can't resolve it", async ({ request }) => {
    const res = await request.post(
      `${ENGINE}/engine/bots/${OTHER_BOT}/customers/${customerId}/open-items/${itemId}/resolve`,
      { headers: engineHeaders },
    );
    expect(res.status()).toBe(404);
  });

  test("a note that isn't an open item can't be resolved", async ({ request }) => {
    test.skip(!factId, "no fact note on this customer");
    const res = await request.post(`${ENGINE}/engine/bots/${BOT}/customers/${customerId}/open-items/${factId}/resolve`, {
      headers: engineHeaders,
    });
    expect(res.status()).toBe(404);
  });

  test("resolve works, is idempotent, and the item leaves Still open", async ({ request }) => {
    const url = `${ENGINE}/engine/bots/${BOT}/customers/${customerId}/open-items/${itemId}/resolve`;
    const first = await request.post(url, { headers: engineHeaders });
    expect(first.status()).toBe(200);
    const at = (await first.json()).resolved_at;
    expect(at).toBeTruthy();
    const second = await request.post(url, { headers: engineHeaders });
    expect(second.status()).toBe(200);
    expect((await second.json()).resolved_at).toBe(at); // same time, not re-stamped
    const d = await detail(request, customerId);
    expect(d.open_items.map((i: any) => i.id)).not.toContain(itemId);
    expect(d.timeline.find((e: any) => e.id === itemId)?.resolved_at).toBe(at);
  });
});
