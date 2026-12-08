import { NextRequest, NextResponse } from "next/server";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { createInitialContext } from "@/agents/shared-context";
import { buildEngineTools, engineAuthorized } from "../_lib/tools";

export const runtime = "nodejs";

/** GET /api/engine/tools — the tool catalog (name, description, JSON schema). */
export async function GET(req: NextRequest) {
  if (!engineAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // A placeholder context is enough to read names and schemas; nothing runs.
  const tools = buildEngineTools(createInitialContext({ chatbotId: "", userId: "", threadId: "" }));
  return NextResponse.json({
    tools: Array.from(tools.values()).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: toJsonSchema(t.schema as any),
    })),
  });
}
