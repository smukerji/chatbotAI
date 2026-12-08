import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { SharedContext } from "../shared-context";

const BASE = process.env.NEXT_PUBLIC_WEBSITE_URL || "http://localhost:3000/";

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
      const r = await fetch(`${BASE}api/integrations/perplexity/sonar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userQuery }),
      });
      if (!r.ok) return JSON.stringify({ success: false, message: "Web search failed" });
      const d = await r.json();
      return JSON.stringify({ success: true, data: d.message, sources: d.sources });
    },
    {
      name: "search_web",
      description: "Search the live web for information the business's own knowledge base would not hold.",
      schema: z.object({ userQuery: z.string() }),
    }
  );

  return [searchKnowledgeBase, searchWeb];
}
