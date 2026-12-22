import { NextRequest, NextResponse } from "next/server";
import { ownerOf } from "@/app/api/agents/_lib/owner";
import { isKnowledgeGraphEnabled } from "@/app/_helpers/server/knowledge-graph/build";
import { loadBotEdges } from "@/app/_helpers/server/knowledge-graph/store";
import {
  focusView,
  graphSummary,
  onlyFile,
  overview,
  searchItems,
} from "@/app/_helpers/server/knowledge-graph/view";

export const runtime = "nodejs";

/**
 * GET /api/knowledge-graph?chatbotId=&view=summary|focus|overview|search&q=&file=
 * Read-only views of the bot's knowledge graph for its owner's Data Sources
 * page. `file` limits every view to the links built from one uploaded file.
 */
export async function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  const chatbotId = p.get("chatbotId");
  if (!(await ownerOf(chatbotId))) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  if (!isKnowledgeGraphEnabled()) return NextResponse.json({ enabled: false });

  const edges = onlyFile(await loadBotEdges(chatbotId!), p.get("file"));
  const view = p.get("view") ?? "summary";
  const q = (p.get("q") ?? "").slice(0, 120);

  if (view === "search") return NextResponse.json({ enabled: true, items: searchItems(edges, q) });
  if (view === "focus") return NextResponse.json({ enabled: true, ...focusView(edges, q) });
  if (view === "overview") return NextResponse.json({ enabled: true, ...overview(edges) });
  return NextResponse.json({ enabled: true, ...graphSummary(edges) });
}
