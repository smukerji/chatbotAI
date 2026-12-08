import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { SharedContext } from "../shared-context";
import clientPromise from "../../db";

const BASE = process.env.NEXT_PUBLIC_WEBSITE_URL || "http://localhost:3000/";

/**
 * The business's own website domains, from the links the owner crawled as a
 * source. Web search is limited to these: an unscoped search for "services
 * offered by the real estate business" returned the industry in general, and
 * the agent presented that as this business's services.
 */
async function businessDomains(chatbotId: string): Promise<string[]> {
  try {
    const db = (await clientPromise).db();
    const doc = await db
      .collection("chatbots-data")
      .findOne({ chatbotId, source: "crawling" }, { projection: { "content.crawlLink": 1 } });
    const hosts = new Set<string>();
    for (const item of (doc?.content ?? []) as { crawlLink?: string }[]) {
      try {
        if (item?.crawlLink) hosts.add(new URL(item.crawlLink).hostname.replace(/^www\./, ""));
      } catch {
        // not a URL
      }
    }
    return Array.from(hosts).slice(0, 10);
  } catch {
    return [];
  }
}

const NO_WEB_ANSWER =
  "No information found on this business's own website. Do not fill the gap with general or industry " +
  "knowledge: tell the customer you don't have that information and offer to pass the question to the team.";

/** Wraps the exact routes whatsapp-server.js's own Responses-API loop calls — same business logic, no duplication. */
export function buildKnowledgeTools(ctx: SharedContext) {
  const searchKnowledgeBase = tool(
    async ({ userQuery }: { userQuery: string }) => {
      const r = await fetch(`${BASE}api/pinecone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userQuery, chatbotId: ctx.chatbotId, userId: ctx.userId }),
      });
      if (!r.ok) return JSON.stringify({ success: false, message: "Knowledge base search failed" });
      return JSON.stringify({ success: true, data: await r.json() });
    },
    {
      name: "search_knowledge_base",
      description:
        "Search this business's own knowledge base (website content, uploaded documents, Q&A) for an answer. " +
        "userQuery must be a standalone question — resolve pronouns/references from the conversation first.",
      schema: z.object({
        userQuery: z.string().describe("Standalone search query, no pronouns or unresolved references"),
      }),
    }
  );

  const searchWeb = tool(
    async ({ userQuery }: { userQuery: string }) => {
      const domains = await businessDomains(ctx.chatbotId);
      if (!domains.length) return JSON.stringify({ success: false, message: NO_WEB_ANSWER });
      const r = await fetch(`${BASE}api/integrations/perplexity/sonar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userQuery, domains }),
      });
      if (!r.ok) return JSON.stringify({ success: false, message: NO_WEB_ANSWER });
      const d = await r.json();
      return JSON.stringify({ success: true, searchedSites: domains, data: d.message, sources: d.sources });
    },
    {
      name: "search_web",
      description:
        "Search the business's own live website for something the knowledge base does not hold. " +
        "Only this business's site is searched; it is not a general web search.",
      schema: z.object({ userQuery: z.string() }),
    }
  );

  return [searchKnowledgeBase, searchWeb];
}
