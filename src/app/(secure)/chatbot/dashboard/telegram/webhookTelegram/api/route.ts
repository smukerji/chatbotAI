import { NextRequest } from "next/server";
import clientPromise from "../../../../../../../db";
import { ObjectId } from "mongodb";
import { encode } from "gpt-tokenizer";
import moment from "moment";
import { callAgent } from "@/agents";
import { must } from "@/app/_helpers/server/must";
export const maxDuration = 300;

interface WhatsAppChatHistoryType {
  _id?: ObjectId;
  userId: string;
  chatbotId: string;
  chats: {
    [key: string]: {
      messages: {
        role: string;
        content: string;
      }[];
      usage: {
        completion_tokens: number;
        prompt_tokens: number;
        total_tokens: number;
      };
    };
  };
}

async function getChatbotId(telegramToken: any) {
  const db = (await clientPromise!).db();
  const collection = db?.collection("telegram-bot");
  const result = await collection?.findOne({
    telegramToken,
  });
  if (result) {
    const { chatbotId, userId, isEnabled } = result;
    return { chatbotId, userId, isEnabled };
  }
  return null;
}

//--------------- This code is for sending message to telegram
async function sendMessageToTelegram(
  telegramToken: any,
  chatId: any,
  text: string
) {
  //sending message to telegram
  const url = `https://api.telegram.org/bot${telegramToken}/sendMessage`;

  const body = {
    chat_id: chatId,
    text: text,
  };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const responseData = await response.json();
  } catch (error) {
    console.log("Error sending message to Telegram:", error);
  }
}

const received = () => new Response("received", { status: 200 });

/**
 * Appends one exchange to the day's telegram-chat-history document (same shape
 * as before). The agent keeps its own conversation memory; this is the record
 * of what was said on the channel.
 */
async function saveTelegramExchange(opts: {
  userId: string;
  chatbotId: string;
  chatId: string;
  question: string;
  answer: string;
}) {
  const db = (await clientPromise!).db();
  const col = db.collection<WhatsAppChatHistoryType>("telegram-chat-history");
  const date = moment().utc().format("YYYY-MM-DD");
  const promptTokens = encode(opts.question).length;
  const completionTokens = encode(opts.answer).length;
  const key = `chats.${opts.chatId}`;
  const filter = { userId: opts.userId, date } as any;
  const doc = await col.findOne(filter);
  if (!doc) {
    await col.insertOne({
      userId: opts.userId,
      chatbotId: opts.chatbotId,
      date,
      chats: {
        [opts.chatId]: {
          messages: [
            { role: "user", content: opts.question },
            { role: "assistant", content: opts.answer },
          ],
          usage: {
            completion_tokens: completionTokens,
            prompt_tokens: promptTokens,
            total_tokens: promptTokens + completionTokens,
          },
        },
      },
    } as any);
    return;
  }
  await col.updateOne(filter, {
    $push: {
      [`${key}.messages`]: {
        $each: [
          { role: "user", content: opts.question },
          { role: "assistant", content: opts.answer },
        ],
      },
    },
    $inc: {
      [`${key}.usage.prompt_tokens`]: promptTokens,
      [`${key}.usage.total_tokens`]: promptTokens + completionTokens,
    },
    $set: { [`${key}.usage.completion_tokens`]: completionTokens },
  } as any);
}

/**
 * POST — Telegram webhook. Every message runs on the agent harness (callAgent):
 * knowledge / booking / commerce / lead agents with real tools, approvals,
 * owner takeover, and a turn in Live agent activity.
 */
export async function POST(request: NextRequest) {
  let step = 1;

  try {
    const req = await request.json();
    const chatId = req?.message?.chat?.id;
    const telegramToken = request?.nextUrl?.searchParams.get("token");
    const text: unknown = req?.message?.text;

    step = 2;
    const chatBotResult = await getChatbotId(telegramToken);
    // Bot deleted on our side while the customer is still messaging it.
    if (!chatBotResult) return received();
    const { chatbotId, userId, isEnabled } = chatBotResult;

    // Photos, stickers, edits, joins: nothing to answer.
    if (!chatId || typeof text !== "string" || !text.trim()) return received();

    const db = (await clientPromise!).db();

    step = 3;
    const user = await db.collection("users").findOne({ _id: new ObjectId(userId) });
    if (new Date() > user?.endDate) {
      await sendMessageToTelegram(telegramToken, chatId, "Your subscription has ended");
      return received();
    }

    step = 4;
    if (isEnabled === false) {
      console.log("Chatbot with Telegram is disabled ");
      return received();
    }

    step = 5;
    if (text === "/start") {
      await sendMessageToTelegram(telegramToken, chatId, "Welcome how can we help you?");
      return received();
    }

    step = 6;
    const userDetails = db.collection("user-details");
    const limits = must(await userDetails.findOne({ userId }), "User details");
    if (limits.totalMessageCount >= limits.messageLimit) {
      await sendMessageToTelegram(telegramToken, chatId, "Your limit reached please upgrade your plan");
      return received();
    }

    step = 7;
    // This bot's own settings (was looked up by userId, which picked whichever
    // of the owner's bots came first).
    const settings = await db.collection("chatbot-settings").findOne({ chatbotId });
    const reply = await callAgent({
      chatbotId,
      userId,
      threadId: String(chatId),
      userQuery: text,
      model: settings?.model,
      temperature: settings?.temperature,
      baseInstruction: settings?.instruction ?? "",
      channel: "telegram",
    });
    if (!reply.text) return received();

    step = 8;
    await sendMessageToTelegram(telegramToken, chatId, reply.text);

    step = 9;
    if (limits.totalMessageCount !== undefined) {
      await userDetails.updateOne({ userId }, { $inc: { totalMessageCount: 1 } });
    }

    step = 10;
    await saveTelegramExchange({
      userId,
      chatbotId,
      chatId: String(chatId),
      question: text,
      answer: reply.text,
    });

    return received();
  } catch (error: any) {
    console.log("error at step", step);
    console.log("error", error);
    // Telegram retries non-2xx deliveries; a retry would answer twice.
    return received();
  }
}
