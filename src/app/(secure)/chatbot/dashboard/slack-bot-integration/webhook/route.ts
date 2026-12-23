import clientPromise from "@/db";
import { encode } from "gpt-tokenizer";
import moment from "moment";
import { ObjectId } from "mongodb";
import { NextRequest, NextResponse } from "next/server";
import { callAgent } from "@/agents";
const { WebClient } = require("@slack/web-api");

interface SlackAppData {
  appId: string;
  userId: string;
  authOToken: string;
  chatBotId: string;
}
interface SlackChatHistoryType {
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
  date: string;
}

export async function POST(req: NextRequest) {
  try {
    let retryNum = req.headers.get("X-Slack-Retry-Num");
    //if retryNum is available then return the response with status 200
    if (retryNum) {
      return new NextResponse("", { status: 200 });
    }
    //read the incomming parameter from webhook
    let resData: any = await req.json();
    // return the challenge on first time verification
    if (resData.challenge) {
      return new NextResponse(
        JSON.stringify({ challenge: resData.challenge }),
        { status: 200 }
      );
    } else {
      if (resData.event.type === "app_mention") {
        // setImmediate(async () => {
        await writeInDataBase(resData);
        // });

        return new NextResponse("", { status: 200 });
      } else {
        //handle else part here.
      }
    }
  } catch (error: any) {
    console.log("error", error);
  }
}

/**
 * Answers one @mention on the agent harness (callAgent): knowledge / booking /
 * commerce / lead agents with real tools, approvals, owner takeover, and a turn
 * in Live agent activity. Each Slack thread is one conversation.
 */
async function writeInDataBase(data: any) {
  const db = (await clientPromise!)?.db();
  const userDetails = db.collection("user-details");
  let counted: string | null = null;

  try {
    const appId = data.api_app_id;
    const channelId = data.event.channel;
    const threadTs = data.event.thread_ts ?? data.event.ts;

    const appDetails = await db
      .collection("slack-app-details")
      .findOne<SlackAppData>({ appId });
    if (!appDetails) return;

    const chatBotId = appDetails.chatBotId;
    const userID = appDetails.userId;
    const message = String(data.event.text ?? "").replace(/<@.*?>\s*\n?/, "").trim();
    const client = new WebClient(appDetails.authOToken);
    const say = (text: string) =>
      client.chat.postMessage({ channel: channelId, text, thread_ts: threadTs });

    if (message.length === 0) {
      await say("I guess you sent me an empty message.");
      return;
    }

    const limits = await userDetails.findOne({ userId: userID });
    if (limits && limits.totalMessageCount >= limits.messageLimit) {
      await say("You have reached the limit of message count. Please try again later.");
      return;
    }
    const inc = await userDetails.updateOne({ userId: userID }, { $inc: { totalMessageCount: 1 } });
    if (inc.modifiedCount > 0) counted = userID;

    // This bot's own settings (was looked up by userId, which picked whichever
    // of the owner's bots came first).
    const settings = await db.collection("chatbot-settings").findOne({ chatbotId: chatBotId });
    const reply = await callAgent({
      chatbotId: chatBotId,
      userId: userID,
      threadId: `${channelId}:${threadTs}`,
      userQuery: message,
      model: settings?.model,
      temperature: settings?.temperature,
      baseInstruction: settings?.instruction ?? "",
      channel: "slack",
    });

    if (!reply.text) {
      await say("Torri AI is not able to answer for your query. Please try again later.");
      throw new Error("empty agent reply");
    }
    await say(reply.text);
    counted = null; // answered: the message stays counted

    await saveSlackExchange({ userId: userID, chatbotId: chatBotId, appId, question: message, answer: reply.text });
  } catch (error: any) {
    console.log("error", error?.message ?? error);
    // Not answered: give the message back.
    if (counted) {
      await userDetails
        .updateOne({ userId: counted }, { $inc: { totalMessageCount: -1 } })
        .catch(() => null);
    }
  }
}

/** Appends one exchange to the day's slack-chat-history document (same shape as before). */
async function saveSlackExchange(opts: {
  userId: string;
  chatbotId: string;
  appId: string;
  question: string;
  answer: string;
}) {
  const db = (await clientPromise!).db();
  const col = db.collection<SlackChatHistoryType>("slack-chat-history");
  const date = moment().utc().format("YYYY-MM-DD");
  const promptTokens = encode(opts.question).length;
  const completionTokens = encode(opts.answer).length;
  const key = `chats.${opts.appId}`;
  const filter = { userId: opts.userId, date } as any;
  const exchange = [
    { role: "user", content: opts.question },
    { role: "assistant", content: opts.answer },
  ];
  if (!(await col.findOne(filter))) {
    await col.insertOne({
      userId: opts.userId,
      chatbotId: opts.chatbotId,
      date,
      chats: {
        [opts.appId]: {
          messages: exchange,
          usage: {
            completion_tokens: completionTokens,
            prompt_tokens: promptTokens,
            total_tokens: promptTokens + completionTokens,
          },
        },
      },
    });
    return;
  }
  await col.updateOne(filter, {
    $push: { [`${key}.messages`]: { $each: exchange } },
    $inc: {
      [`${key}.usage.completion_tokens`]: completionTokens,
      [`${key}.usage.prompt_tokens`]: promptTokens,
      [`${key}.usage.total_tokens`]: promptTokens + completionTokens,
    },
  } as any);
}
