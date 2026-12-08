import { NextResponse } from "next/server";

/**
 * POST /api/integrations/perplexity/sonar  { userQuery, domains? }
 *
 * Live web search for the agents' search_web tool. `domains` restricts the
 * search to those sites (the business's own website), so an answer is about
 * this business rather than its industry in general.
 *
 * The key comes from PERPLEXITY_API_KEY. It used to be hardcoded here, which
 * put it in git history; without the env var the route answers 503 and the
 * agent tells the customer it doesn't have that information.
 */
export async function POST(request: Request) {
  const apiKey = process.env.PERPLEXITY_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ message: null, sources: [], error: "Web search is not configured" }, { status: 503 });
  }

  const { userQuery, domains } = await request.json().catch(() => ({}));
  if (typeof userQuery !== "string" || !userQuery.trim()) {
    return NextResponse.json({ message: null, sources: [], error: "userQuery is required" }, { status: 400 });
  }
  const domainFilter = Array.isArray(domains)
    ? domains.filter((d: unknown): d is string => typeof d === "string" && d.length > 0).slice(0, 10)
    : [];

  try {
    const r = await fetch("https://api.perplexity.ai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "sonar-pro",
        messages: [
          {
            role: "system",
            content:
              "Answer only from the search results. If they do not contain the answer, say that plainly instead of giving general information.",
          },
          { role: "user", content: userQuery.slice(0, 2000) },
        ],
        max_tokens: 1000,
        stream: false,
        ...(domainFilter.length ? { search_domain_filter: domainFilter } : {}),
      }),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok) {
      console.error("[sonar] Perplexity error", r.status, JSON.stringify(data ?? {}).slice(0, 300));
      return NextResponse.json({ message: null, sources: [], error: "Web search failed" }, { status: 502 });
    }
    return NextResponse.json({
      message: data?.choices?.[0]?.message?.content,
      sources: data?.citations,
    });
  } catch (err: any) {
    console.error("[sonar] request failed", err?.message ?? err);
    return NextResponse.json({ message: null, sources: [], error: "Web search failed" }, { status: 502 });
  }
}

export const maxDuration = 300;
