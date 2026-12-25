import { NextResponse } from "next/server";
import { listGatewayModels } from "@/agents/gateway-models";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/models
 * The AI Gateway models a chatbot can run on, for the Settings → "Model &
 * instructions" picker (#124): id, name, provider, context window, prices
 * per 1M tokens and whether it accepts a temperature. Only models this
 * team's gateway settings allow are listed, cached on the server for an
 * hour. 503 when the list can't be fetched, so the picker can say so.
 */
export async function GET() {
  const models = await listGatewayModels();
  if (!models) {
    return NextResponse.json({ error: "The model list isn't available right now." }, { status: 503 });
  }
  return NextResponse.json({ models });
}
