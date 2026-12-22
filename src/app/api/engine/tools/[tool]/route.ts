import { NextRequest, NextResponse } from "next/server";
import { buildEngineTools, engineAuthorized, engineContext } from "../../_lib/tools";

export const runtime = "nodejs";

/**
 * POST /api/engine/tools/{tool}
 * body: { chatbotId, threadId, channel?, verifiedPhone?, customerMessage?, args: {...} }
 *
 * Runs one in-app tool for one bot and returns its result string. Approval for
 * booking changes is enforced by the engine (it pauses before calling the write
 * tools), so a call that reaches here has already been approved when required.
 */
export async function POST(req: NextRequest, { params }: { params: { tool: string } }) {
  if (!engineAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const { chatbotId, threadId, channel, verifiedPhone, customerMessage, args } = body || {};
  if (!chatbotId || !threadId) {
    return NextResponse.json({ error: "chatbotId and threadId are required" }, { status: 400 });
  }
  const ctx = await engineContext({ chatbotId, threadId, channel, verifiedPhone });
  if (!ctx) return NextResponse.json({ error: "unknown bot" }, { status: 404 });
  // The customer's own words: the knowledge search finds the Q&A pair written for them.
  if (typeof customerMessage === "string" && customerMessage.trim()) ctx.customerMessage = customerMessage.slice(0, 2000);

  const tool = buildEngineTools(ctx).get(params.tool);
  if (!tool) return NextResponse.json({ error: `unknown tool ${params.tool}` }, { status: 404 });

  try {
    const result = await tool.invoke(args ?? {});
    return NextResponse.json({ result: typeof result === "string" ? result : JSON.stringify(result) });
  } catch (err: any) {
    // Schema-validation errors are the model's fault and safe to show it, so it
    // can correct the call; anything else stays generic.
    const message = err?.name === "ToolInputParsingException" ? String(err.message) : "tool failed";
    console.error("engine_tool_failed", params.tool, err?.message);
    return NextResponse.json({ error: message }, { status: err?.name === "ToolInputParsingException" ? 422 : 500 });
  }
}
