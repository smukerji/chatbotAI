import { NextRequest, NextResponse } from "next/server";

import clientPromise from "@/db";
import { ObjectId, type Document } from "mongodb";
import { encode } from "gpt-tokenizer";

import moment from "moment";
import { callAgent } from "@/agents";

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
        timestamp: string; // ISO timestamp for when message was sent/received
        messageTime?: string; // Formatted time for frontend display
      }[];
      usage: {
        completion_tokens: number;
        prompt_tokens: number;
        total_tokens: number;
      };
      // For Assistant API
      threadId?: string;
      assistantId?: string;
    };
  };
  date: string; // Date string in YYYY-MM-DD format
  createdAt?: Date; // When the document was first created
  updatedAt?: Date; // When the document was last updated
}

// Enhanced logging utility
const logWithTimestamp = (message: string, data?: any) => {
  const timestamp = new Date().toISOString();
  console.log(
    `[${timestamp}] ${message}`,
    data ? JSON.stringify(data, null, 2) : ""
  );
};

const logError = (message: string, error: any, step?: number) => {
  const timestamp = new Date().toISOString();
  console.error(
    `[${timestamp}] ERROR${step ? ` at step ${step}` : ""}: ${message}`,
    {
      error: error.message || error,
      stack: error.stack,
    }
  );
};

// Enhanced API call with timeout and retry
const makeAPICallWithTimeout = async (
  url: string,
  options: RequestInit,
  timeoutMs: number = 30000,
  retries: number = 2
): Promise<Response> => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
    logError(
      `API call timeout after ${timeoutMs}ms`,
      new Error("Timeout"),
      undefined
    );
  }, timeoutMs);

  const enhancedOptions = {
    ...options,
    signal: controller.signal,
  };

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      logWithTimestamp(`API call attempt ${attempt}/${retries + 1} to ${url}`);

      const response = await fetch(url, enhancedOptions);
      clearTimeout(timeoutId);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      logWithTimestamp(`API call successful to ${url}`);
      return response;
    } catch (error: any) {
      logError(`API call attempt ${attempt} failed`, error);

      if (attempt === retries + 1 || error.name === "AbortError") {
        clearTimeout(timeoutId);
        throw error;
      }

      // Wait before retry (exponential backoff)
      const waitTime = Math.pow(2, attempt - 1) * 1000;
      logWithTimestamp(`Retrying in ${waitTime}ms...`);
      await new Promise((resolve) => setTimeout(resolve, waitTime));
    }
  }

  clearTimeout(timeoutId);
  throw new Error("All retry attempts failed");
};

const getWhatsAppDetails = async (wa_id: any) => {
  try {
    logWithTimestamp(`Getting WhatsApp details for wa_id: ${wa_id}`);
    const db = (await clientPromise!).db();
    const collection = db.collection("whatsappbot_details");
    const result = await collection.findOne({
      phoneNumberID: wa_id,
      isEnabled: true,
    });

    if (result?.chatbotId) {
      logWithTimestamp(
        `WhatsApp details found for chatbotId: ${result.chatbotId}`
      );
      return result;
    }

    logWithTimestamp(`No WhatsApp details found for wa_id: ${wa_id}`);
    return null;
  } catch (error) {
    logError("Error getting chatbotID", error);
    return "error";
  }
};

const getResponseNumber = (res: any) => {
  const waId = res?.entry?.[0]?.changes?.[0]?.value?.contacts[0]?.wa_id;
  logWithTimestamp(`Extracted response number: ${waId}`);
  return waId;
};

//-----------------------------------------------------------This function will send message to whatsapp
async function sendMessageToWhatsapp(
  phoneNumberId: any,
  recipientPhoneNumber: any,
  accessToken: any,
  message: any
) {
  const version = "v18.0";
  const url = `https://graph.facebook.com/${version}/${phoneNumberId}/messages`;

  logWithTimestamp(`Sending WhatsApp message to ${recipientPhoneNumber}`, {
    phoneNumberId,
    messageLength: message?.length || 0,
  });

  const data = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: `${recipientPhoneNumber}`,
    type: "text",
    text: {
      preview_url: false,
      body: message,
    },
  };

  const options = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(data),
  };

  try {
    const response = await makeAPICallWithTimeout(url, options, 15000);
    logWithTimestamp(
      `WhatsApp message sent successfully to ${recipientPhoneNumber}`
    );
  } catch (error) {
    logError(
      `Failed to send WhatsApp message to ${recipientPhoneNumber}`,
      error
    );
    throw error; // Re-throw to handle upstream
  }
}

// Deterministic fallback: strips any HTML tags so raw markup never reaches
// WhatsApp, even if the LLM conversion below fails or is incomplete.
function stripHtmlTags(html: string): string {
  return html
    .replace(/<\/(p|div|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Format HTML/assistant output into WhatsApp-friendly plain text using OpenAI
async function formatMessageForWhatsApp(
  htmlMessage: string,
  model = "gpt-3.5-turbo"
) {
  if (!htmlMessage || htmlMessage.trim().length === 0) return htmlMessage;
  // Only bother calling the formatter when the response looks like HTML
  if (!/<[a-z][\s\S]*>/i.test(htmlMessage)) return htmlMessage;

  try {
    const systemPrompt = `Format provided content as pre whatsapp messaging style. Output ONLY the converted text without any extra notes.`;

    const payload = {
      model,
      temperature: 0.2,
      top_p: 1,
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `Convert the following content for WhatsApp delivery. Output ONLY the converted text without any extra notes:\n\n${htmlMessage}`,
        },
      ],
    };

    const resp = await makeAPICallWithTimeout(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.NEXT_PUBLIC_OPENAI_KEY}`,
        },
        body: JSON.stringify(payload),
      },
      15000,
      1
    );

    const text = await resp.text();
    const parsed = JSON.parse(text || "{}");
    const formatted = (
      parsed?.choices?.[0]?.message?.content ||
      parsed?.choices?.[0]?.text ||
      ""
    ).trim();

    if (!formatted) {
      logError("Empty response formatting message for WhatsApp, stripping tags instead", new Error("Empty formatter response"));
      return stripHtmlTags(htmlMessage);
    }

    // Safety net: the LLM conversion is non-deterministic and can leave stray
    // tags behind (e.g. <li> in list-heavy replies). Strip anything left over
    // rather than let raw markup reach WhatsApp.
    if (/<[a-z][\s\S]*>/i.test(formatted)) {
      logError("LLM left HTML tags in formatted WhatsApp message, stripping remainder", new Error("Incomplete HTML conversion"));
      return stripHtmlTags(formatted);
    }

    return formatted;
  } catch (error: any) {
    logError("Failed to format message for WhatsApp, stripping tags instead", error);
    return stripHtmlTags(htmlMessage); // Deterministic fallback instead of raw HTML
  }
}

export async function GET(req: NextRequest) {
  let hubMode = req.nextUrl.searchParams.get("hub.mode");
  let hubChallenge = req.nextUrl.searchParams.get("hub.challenge");
  let hubToken = req.nextUrl.searchParams.get("hub.verify_token");

  logWithTimestamp("Webhook verification request", { hubMode, hubToken });

  try {
    const db = (await clientPromise!).db();
    const collection = db?.collection("whatsappbot_details");

    const tokenDetails = await collection?.findOne({
      webhook_verification_token: hubToken,
    });

    if (
      hubMode === "subscribe" &&
      hubToken === tokenDetails?.webhook_verification_token
    ) {
      if (tokenDetails) {
        await collection?.updateOne(
          { webhook_verification_token: hubToken },
          { $set: { isTokenVerified: true } }
        );
        logWithTimestamp("Token verified and updated in database");
      }

      logWithTimestamp("Webhook verified successfully");
      return new Response(hubChallenge);
    }

    logWithTimestamp("Invalid webhook credentials");
    return new Response("Invalid Credentials", { status: 400 });
  } catch (error) {
    logError("Error in webhook verification", error);
    return new Response("Internal Server Error", { status: 500 });
  }
}

// Global Map to track processed messages and prevent duplicates
const processedMessages = new Map<string, number>();
const processingMessages = new Set<string>();

// Circuit breaker to prevent rapid successive failures
const circuitBreaker = new Map<
  string,
  { failureCount: number; lastFailure: number; isOpen: boolean }
>();

// Clean up old entries every 5 minutes
setInterval(() => {
  const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
  processedMessages.forEach((timestamp, key) => {
    if (timestamp < fiveMinutesAgo) {
      processedMessages.delete(key);
    }
  });

  // Reset circuit breakers after 10 minutes
  const tenMinutesAgo = Date.now() - 10 * 60 * 1000;
  circuitBreaker.forEach((state, key) => {
    if (state.lastFailure < tenMinutesAgo) {
      circuitBreaker.delete(key);
    }
  });
}, 5 * 60 * 1000);

// Helper function to check and update circuit breaker
const checkCircuitBreaker = (userKey: string): boolean => {
  const state = circuitBreaker.get(userKey);
  if (!state) return true; // No failures yet, allow processing

  const now = Date.now();
  const fiveMinutesAgo = now - 5 * 60 * 1000;

  // Reset circuit breaker if enough time has passed
  if (state.lastFailure < fiveMinutesAgo) {
    circuitBreaker.delete(userKey);
    return true;
  }

  // Block if too many failures recently
  if (state.failureCount >= 5 && state.isOpen) {
    logWithTimestamp(
      `Circuit breaker OPEN for user: ${userKey}, blocking request`
    );
    return false;
  }

  return true;
};

const recordFailure = (userKey: string) => {
  const now = Date.now();
  const state = circuitBreaker.get(userKey) || {
    failureCount: 0,
    lastFailure: 0,
    isOpen: false,
  };

  state.failureCount += 1;
  state.lastFailure = now;
  state.isOpen = state.failureCount >= 5;

  circuitBreaker.set(userKey, state);

  if (state.isOpen) {
    logWithTimestamp(
      `Circuit breaker OPENED for user: ${userKey} after ${state.failureCount} failures`
    );
  }
};

export async function POST(req: NextRequest) {
  const startTime = Date.now();
  let step = 0;

  try {
    step = 1;
    let res: any = await req.json();
    logWithTimestamp("Received WhatsApp webhook", {
      hasEntry: !!res?.entry,
      entryLength: res?.entry?.length || 0,
    });

    // Enhanced validation to ignore status updates and delivery receipts
    const change = res?.entry?.[0]?.changes?.[0];
    const value = change?.value;

    // Check if this is a status update (delivery receipt, read receipt, etc.)
    if (value?.statuses && value?.statuses?.length > 0) {
      logWithTimestamp("Received status update, ignoring");
      return new Response("received", { status: 200 });
    }

    // Check if this is a message or something else
    const messages = value?.messages;
    if (!messages || messages.length === 0) {
      logWithTimestamp("No messages in webhook, ignoring");
      return new Response("received", { status: 200 });
    }

    const message = messages[0];
    const messageId = message?.id;
    const messageType = message?.type;

    // Only process text messages
    if (messageType !== "text") {
      logWithTimestamp(
        `Received non-text message type: ${messageType}, ignoring`
      );
      return new Response("received", { status: 200 });
    }

    step = 2;
    let questionFromWhatsapp = message?.text?.body;
    const userPhoneNumber = value?.contacts?.[0]?.wa_id;
    const businessAccountNumber = value?.metadata?.phone_number_id;

    logWithTimestamp(`Extracted question from WhatsApp`, {
      hasQuestion: !!questionFromWhatsapp,
      questionLength: questionFromWhatsapp?.length || 0,
      question: questionFromWhatsapp?.substring(0, 100),
      messageId,
      userPhoneNumber,
      businessAccountNumber,
    });

    if (questionFromWhatsapp === "this is a text message") {
      logWithTimestamp("Received test message, ignoring");
      return new Response("received", { status: 200 });
    }

    if (
      questionFromWhatsapp == undefined ||
      questionFromWhatsapp.trim().length <= 0
    ) {
      logWithTimestamp("No valid question received, ignoring");
      return new Response("received", { status: 200 });
    }

    // Create a unique identifier for this message
    const messageKey = `${businessAccountNumber}:${userPhoneNumber}:${messageId}:${questionFromWhatsapp}`;
    const userCircuitKey = `${businessAccountNumber}:${userPhoneNumber}`;

    // Check circuit breaker first
    if (!checkCircuitBreaker(userCircuitKey)) {
      return new Response("received", { status: 200 });
    }

    // Check if we've already processed this exact message
    if (processedMessages.has(messageKey)) {
      const processedTime = processedMessages.get(messageKey);
      const timeSinceProcessed = Date.now() - processedTime!;
      logWithTimestamp(`Duplicate message detected, ignoring`, {
        messageKey: messageKey.substring(0, 50) + "...",
        timeSinceProcessed: `${timeSinceProcessed}ms`,
      });
      return new Response("received", { status: 200 });
    }

    // Check if we're currently processing this message
    if (processingMessages.has(messageKey)) {
      logWithTimestamp(`Message already being processed, ignoring duplicate`, {
        messageKey: messageKey.substring(0, 50) + "...",
      });
      return new Response("received", { status: 200 });
    }

    // Mark message as being processed
    processingMessages.add(messageKey);

    try {
      step = 3;
      logWithTimestamp("Starting WhatsApp operation");
      await whatsAppOperation(res);

      // Mark message as successfully processed
      processedMessages.set(messageKey, Date.now());

      const totalTime = Date.now() - startTime;
      logWithTimestamp(
        `WhatsApp operation completed successfully in ${totalTime}ms`
      );

      return new Response("received", { status: 200 });
    } catch (operationError: any) {
      // Record failure in circuit breaker
      recordFailure(userCircuitKey);
      throw operationError;
    } finally {
      // Always remove from processing set, even if operation fails
      processingMessages.delete(messageKey);
    }
  } catch (error: any) {
    const totalTime = Date.now() - startTime;
    logError(`WhatsApp POST handler failed after ${totalTime}ms`, error, step);

    // Still return 200 to WhatsApp to avoid retries
    return new Response("received", { status: 200 });
  }
}

async function whatsAppOperation(res: any) {
  const operationStartTime = Date.now();
  let step = 0;
  let questionFromWhatsapp = "";
  let userPhoneNumber = "";
  let whatsAppDetailsResult: any = null;

  try {
    step = 1;
    questionFromWhatsapp =
      res?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.text?.body;
    const binessAccountNumber =
      res?.entry?.[0]?.changes?.[0]?.value?.metadata["phone_number_id"];

    logWithTimestamp(`Starting WhatsApp operation`, {
      businessAccountNumber: binessAccountNumber,
      questionLength: questionFromWhatsapp?.length || 0,
    });

    step = 2;
    whatsAppDetailsResult = await getWhatsAppDetails(binessAccountNumber);
    userPhoneNumber = getResponseNumber(res);

    if (!whatsAppDetailsResult || whatsAppDetailsResult === "error") {
      logWithTimestamp("No valid WhatsApp details found, exiting");
      return;
    }

    logWithTimestamp(`WhatsApp details retrieved`, {
      chatbotId: whatsAppDetailsResult.chatbotId,
      userPhoneNumber,
      isEnabled: whatsAppDetailsResult.isEnabled,
    });

    // Create a user-specific lock to prevent concurrent processing
    const userLockKey = `${binessAccountNumber}:${userPhoneNumber}`;

    if (processingMessages.has(userLockKey)) {
      logWithTimestamp(
        `User ${userPhoneNumber} is already being processed, skipping`,
        {
          userLockKey: userLockKey.substring(0, 30) + "...",
        }
      );
      return;
    }

    // Add user lock
    processingMessages.add(userLockKey);

    try {
      step = 3;
      const db = (await clientPromise!).db();
      const userChatBotcollections = db.collection("user-chatbots");
      const userChatBotResult = await userChatBotcollections.findOne({
        chatbotId: whatsAppDetailsResult.chatbotId,
      });

      if (!userChatBotResult) {
        logWithTimestamp("No chatbot configuration found");
        return;
      }

      step = 4;
      const userCollection = db?.collection("users");
      const userData = await userCollection.findOne({
        _id: new ObjectId(userChatBotResult.userId),
      });

      const endDate = userData?.endDate;
      const currentDate = new Date();

      logWithTimestamp(`User subscription check`, {
        userId: userChatBotResult.userId,
        endDate: endDate?.toISOString(),
        currentDate: currentDate.toISOString(),
        isExpired: currentDate > endDate,
      });

      if (currentDate > endDate) {
        logWithTimestamp("Subscription expired, sending notification");
        await sendMessageToWhatsapp(
          whatsAppDetailsResult.phoneNumberID,
          "+" + userPhoneNumber,
          whatsAppDetailsResult.whatsAppAccessToken,
          "Your subscription has ended"
        );
        return;
      }

      step = 5;
      if (whatsAppDetailsResult.isEnabled === false) {
        logWithTimestamp("Chatbot disabled, exiting");
        return;
      }

      const userID = userChatBotResult.userId;

      // ========== MOVED: Store user message immediately, before processing AI response ==========
      step = 5.5;
      // Create user message with timestamp immediately when we receive it
      const userMessage = createMessageWithTimestamp(
        "user",
        questionFromWhatsapp
      );

      // Get or create chat history and store user message immediately
      let userChatHistoryCollection = db.collection("whatsapp-chat-history");
      
      // Get chatbot settings to determine which API to use (needed for chat history structure)
      let userChatBotSetting = db.collection("chatbot-settings");
      let userChatBotModel = await userChatBotSetting.findOne({
        userId: userID,
        chatbotId: userChatBotResult.chatbotId,
      });

      const dateKey = moment().utc().format("YYYY-MM-DD");
      const phoneKey = `${userPhoneNumber}`;

      // FIXED: Check for existing thread FIRST before creating a new one
      // This prevents creating multiple threads for the same user
      let existingChatDoc = await userChatHistoryCollection.findOne({
        userId: userID,
        date: dateKey,
      });

      // Check if this phone number already has a conversation today
      const phoneAlreadyExists = existingChatDoc?.chats?.[phoneKey];
      
      if (phoneAlreadyExists) {
        // Phone number exists - use existing thread or create if missing
        logWithTimestamp(`Phone ${phoneKey} already has conversation today`);
        
        
        // Atomically push message to existing conversation
        await userChatHistoryCollection.updateOne(
          { userId: userID, date: dateKey },
          {
            $push: { [`chats.${phoneKey}.messages`]: userMessage } as Document,
            $set: { updatedAt: new Date() }
          }
        );
        
        logWithTimestamp("Added user message to existing conversation");
        
      } else if (existingChatDoc) {
        // Document exists but phone number is new
        logWithTimestamp(`Adding new phone ${phoneKey} to existing document`);
        
        
        // Atomically add new phone conversation
        const updateDoc: any = {
          [`chats.${phoneKey}.messages`]: [userMessage],
          [`chats.${phoneKey}.usage`]: {
            completion_tokens: 0,
            prompt_tokens: 0,
            total_tokens: 0,
          },
          updatedAt: new Date(),
        };
        
        await userChatHistoryCollection.updateOne(
          { userId: userID, date: dateKey },
          { $set: updateDoc }
        );
        
        logWithTimestamp("Added new phone conversation to existing document");
        
      } else {
        // No document exists for today - create new one
        logWithTimestamp("Creating new document for today");
        
        
        // Create new document
        const now = new Date();
        const newChatDoc: any = {
          userId: userID,
          chatbotId: whatsAppDetailsResult.chatbotId,
          chats: {
            [phoneKey]: {
              messages: [userMessage],
              usage: {
                completion_tokens: 0,
                prompt_tokens: 0,
                total_tokens: 0,
              },
            },
          },
          date: dateKey,
          createdAt: now,
          updatedAt: now,
        };
        
        await userChatHistoryCollection.insertOne(newChatDoc);
        logWithTimestamp("Created new chat history document");
      }
      // ========== END MOVED SECTION ==========

      // New: If the incoming user's phone number already exists in the
      // whatsappbot_details document for this chatbot+user, do not send any
      // WhatsApp messages and return early. This prevents duplicate/outbound
      // notifications to phone numbers that are already registered.
      step = 6;
      try {
        const whatsAppDetailsCollection = db.collection("whatsappbot_details");
        const numberForms = [userPhoneNumber, `+${userPhoneNumber}`];

        const existingNumberDoc = await whatsAppDetailsCollection.findOne({
          chatbotId: whatsAppDetailsResult.chatbotId,
          userId: userID,
          numbers: { $in: numberForms },
        });

        if (existingNumberDoc) {
          logWithTimestamp(
            "Incoming number already present in whatsappbot_details, skipping any outbound messages",
            {
              chatbotId: whatsAppDetailsResult.chatbotId,
              userId: userID,
              userPhoneNumber,
            }
          );
          return; // early return; finally block will still remove user lock
        }
      } catch (err) {
        logError("Error checking existing numbers in whatsappbot_details", err);
        // proceed normally if the check fails (do not block processing)
      }

      step = 7;
      const userDetailsCollection = db?.collection("user-details");
      const userDetailsResult = await userDetailsCollection.findOne({
        userId: userID,
      });

      logWithTimestamp(`User limits check`, {
        totalMessageCount: userDetailsResult?.totalMessageCount || 0,
        messageLimit: userDetailsResult?.messageLimit || 0,
        limitReached:
          (userDetailsResult?.totalMessageCount || 0) >=
          (userDetailsResult?.messageLimit || 0),
      });

      if (
        (userDetailsResult?.totalMessageCount || 0) >=
        (userDetailsResult?.messageLimit || 0)
      ) {
        logWithTimestamp("Message limit reached, sending notification");
        await sendMessageToWhatsapp(
          whatsAppDetailsResult.phoneNumberID,
          "+" + userPhoneNumber,
          whatsAppDetailsResult.whatsAppAccessToken,
          "Your limit reached please upgrade your plan"
        );
        return;
      }

      step = 8;
      // userChatBotModel was already fetched above, so we can use it directly
      if (!userChatBotModel) {
        logWithTimestamp("No chatbot model configuration found");
        return;
      }

      logWithTimestamp(`Chatbot configuration`, {
        model: userChatBotModel?.model,
        temperature: userChatBotModel?.temperature,
      });

      step = 9;
      let aiResponse: string = "";
      let usage: any = {
        completion_tokens: 0,
        prompt_tokens: 0,
        total_tokens: 0,
      };

      logWithTimestamp("Generating reply on the agent harness");

      const agentResult = await callAgent({
        chatbotId: whatsAppDetailsResult.chatbotId,
        userId: userID,
        threadId: phoneKey,
        userQuery: questionFromWhatsapp,
        model: userChatBotModel.model,
        temperature: userChatBotModel.temperature,
        baseInstruction: userChatBotModel?.instruction ?? "",
        channel: "whatsapp",
        // No knownContact here on purpose: this POST does not verify Meta's
        // X-Hub-Signature-256, so the sender number could be forged. Add
        // signature verification before trusting it as a verified identity.
      });
      aiResponse = agentResult.text;
      const completionTokens = encode(aiResponse).length;
      const promptTokens = encode(questionFromWhatsapp).length;
      usage = {
        completion_tokens: completionTokens,
        prompt_tokens: promptTokens,
        total_tokens: completionTokens + promptTokens,
      };

      const assistantMessage = createMessageWithTimestamp(
        "assistant",
        aiResponse
      );
      await userChatHistoryCollection.updateOne(
        { userId: userID, date: dateKey },
        {
          $push: { [`chats.${phoneKey}.messages`]: assistantMessage } as Document,
          $inc: {
            [`chats.${phoneKey}.usage.completion_tokens`]: usage.completion_tokens,
            [`chats.${phoneKey}.usage.prompt_tokens`]: usage.prompt_tokens,
            [`chats.${phoneKey}.usage.total_tokens`]: usage.total_tokens,
          },
          $set: { updatedAt: new Date() },
        }
      );

      logWithTimestamp("Added assistant message from the agent harness");

      // Update message count using atomic increment
      const collections = db?.collection("user-details");
      if (aiResponse) {
        await collections.updateOne(
          { userId: userID },
          { $inc: { totalMessageCount: 1 } }
        );
      }

      step = 10;
      // Send response to WhatsApp (format assistant HTML to WhatsApp-friendly text first)
      if (aiResponse) {
        const formattedMessage = await formatMessageForWhatsApp(aiResponse);
        await sendMessageToWhatsapp(
          whatsAppDetailsResult.phoneNumberID,
          "+" + userPhoneNumber,
          whatsAppDetailsResult.whatsAppAccessToken,
          formattedMessage
        );
      }

      const operationTime = Date.now() - operationStartTime;
      logWithTimestamp(`WhatsApp operation completed in ${operationTime}ms`);
    } finally {
      // Always remove user lock
      processingMessages.delete(userLockKey);
    }
  } catch (error: any) {
    const operationTime = Date.now() - operationStartTime;
    logError(`WhatsApp operation failed after ${operationTime}ms`, error, step);

    // Send error notification to user if we have the details
    if (whatsAppDetailsResult && userPhoneNumber) {
      try {
        await sendMessageToWhatsapp(
          whatsAppDetailsResult.phoneNumberID,
          "+" + userPhoneNumber,
          whatsAppDetailsResult.whatsAppAccessToken,
          "I'm experiencing technical difficulties. Please try again in a moment."
        );
      } catch (notificationError) {
        logError("Failed to send error notification", notificationError);
      }
    }

    throw error; // Re-throw to be handled by caller
  }
}

// Helper function to create message with timestamp
function createMessageWithTimestamp(role: string, content: string) {
  const now = new Date();
  const timestamp = now.toISOString();
  const messageTime = moment(now).format("YYYY/MM/DD HH:mm:ss"); // Format like 2025/08/05 10:10:59

  return {
    role,
    content,
    timestamp,
    messageTime,
  };
}

