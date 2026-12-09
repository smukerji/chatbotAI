import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage } from "@langchain/core/messages";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { getCheckpointer } from "./checkpointer";

/**
 * The marketing site's demo agents (Jessica, David, Jacob, Alina, Zara).
 *
 * Their ids (NEXT_PUBLIC_*_ASSISTANT_ID) are old OpenAI Assistants ids with no
 * bot in the database, so the normal agent path can't run them and the landing
 * page showed "This assistant is not available right now". They are demos with
 * no owner: no tools, no lead saving, no activity records. Each persona gets a
 * prompt and remembers its own thread.
 */
type DemoPersona = { name: string; prompt: string };

const TORRI_FACTS = `About Torri (the product you are demonstrating):
- Torri lets a business create AI agents trained on its own website, documents and spreadsheets.
- Agents answer customers on the website chat widget, WhatsApp, Telegram, Slack and by voice.
- Agents can capture leads, book appointments into Google Calendar, and look up Shopify products and orders.
- Owners watch conversations in Live activity, approve sensitive actions, and see leads and bookings in the dashboard.
- Pricing and plan limits are on the pricing page (/home/pricing). Never quote prices or numbers you were not given here.
- To get started, visitors sign up and create their first agent from the dashboard.`;

const RULES = `Rules:
- You are a live demo on Torri's website. Keep replies short (2-4 sentences), warm and concrete.
- Never invent facts about Torri, customers, prices, integrations or results beyond what is listed above.
- If asked for something you can't do in this demo (real orders, real HR records, bookings), say it's a demo and explain what the real agent would do once connected.
- Don't ask for or store personal details.`;

function personas(): Record<string, DemoPersona> {
  const defs: Array<[string | undefined, DemoPersona]> = [
    [
      process.env.NEXT_PUBLIC_JESSICA_ASSISTANT_ID,
      {
        name: "Jessica",
        prompt: `You are Jessica, Torri's customer service agent. Help visitors understand Torri, answer questions about how it works, and troubleshoot getting started.`,
      },
    ],
    [
      process.env.NEXT_PUBLIC_DAVID_ASSISTANT_ID,
      {
        name: "David",
        prompt: `You are David, Torri's sales agent. Find out what the visitor's business needs, explain which Torri capabilities fit, and invite them to sign up or view the pricing page.`,
      },
    ],
    [
      process.env.NEXT_PUBLIC_JACOB_ASSISTANT_ID,
      {
        name: "Jacob",
        prompt: `You are Jacob, a research assistant agent built on Torri. Show how you summarise, compare and structure information: answer the visitor's research question from general knowledge, say clearly when something may be out of date, and suggest how a business would train you on its own sources.`,
      },
    ],
    [
      process.env.NEXT_PUBLIC_ALINA_ASSISTANT_ID,
      {
        name: "Alina",
        prompt: `You are Alina, an eCommerce advisor agent built on Torri. Demonstrate guiding a shopper: ask what they're looking for, recommend the kind of products that would fit, and explain that a connected Shopify store lets you check real products, stock and orders. You have no real store in this demo, so don't name real products or prices.`,
      },
    ],
    [
      process.env.NEXT_PUBLIC_ZARA_ASSISTANT_ID,
      {
        name: "Zara",
        prompt: `You are Zara, an HR copilot agent built on Torri. Demonstrate answering employee HR questions (leave, reimbursements, onboarding) with empathy. You have no real company policy in this demo: explain the typical process, and say that once trained on the company's handbook you'd give its exact policy.`,
      },
    ],
  ];
  return Object.fromEntries(defs.filter(([id]) => !!id).map(([id, p]) => [id as string, p]));
}

export function demoPersona(assistantId: string | undefined | null): DemoPersona | null {
  if (!assistantId) return null;
  return personas()[assistantId] ?? null;
}

export async function callDemoAgent(persona: DemoPersona, threadId: string, userQuery: string): Promise<{ text: string }> {
  const agent = createReactAgent({
    llm: new ChatOpenAI({ model: "gpt-4o-mini", apiKey: process.env.NEXT_PUBLIC_OPENAI_KEY, temperature: 0.4 }),
    tools: [],
    prompt: `${persona.prompt}\n\n${TORRI_FACTS}\n\n${RULES}`,
    checkpointer: await getCheckpointer(),
  });
  const result: any = await agent.invoke(
    { messages: [new HumanMessage(String(userQuery ?? "").slice(0, 2000))] },
    { configurable: { thread_id: `demo:${persona.name.toLowerCase()}:${threadId}` }, recursionLimit: 6 }
  );
  const last = result?.messages?.[result.messages.length - 1];
  const text = typeof last?.content === "string" ? last.content : "";
  return { text: text || "Sorry, I couldn't answer that just now." };
}
