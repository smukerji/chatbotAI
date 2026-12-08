import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { summarizeToolResult } from "./rules";

/** One real tool call made during a turn, by the main agent or any helper. */
export type AgentStep = {
  tool: string;
  ok: boolean;
  ms: number;
  /** Short, safe readout of the result (never the full payload). */
  note?: string;
};

// deepagents' own housekeeping tools — not business actions, so not shown.
const HIDDEN = new Set(["task", "write_todos", "ls", "read_file", "write_file", "edit_file", "glob", "grep"]);

/**
 * LangChain callback that sees every tool call in the turn — including the
 * ones helpers make inside their own runs, which the main agent's message
 * list never shows. Lets the dashboard prove what actually ran.
 */
export class StepRecorder extends BaseCallbackHandler {
  name = "torri-step-recorder";
  steps: AgentStep[] = [];
  private started = new Map<string, { tool: string; t: number }>();

  async handleToolStart(tool: any, _input: string, runId: string, _p?: string, _t?: string[], _m?: any, runName?: string) {
    const name = runName ?? tool?.name ?? (Array.isArray(tool?.id) ? tool.id[tool.id.length - 1] : "tool");
    this.started.set(runId, { tool: name, t: Date.now() });
  }

  async handleToolEnd(output: any, runId: string) {
    const s = this.started.get(runId);
    if (!s) return;
    this.started.delete(runId);
    if (HIDDEN.has(s.tool)) return;
    this.steps.push({ tool: s.tool, ms: Date.now() - s.t, ...summarizeToolResult(output) });
  }

  async handleToolError(err: any, runId: string) {
    const s = this.started.get(runId);
    if (!s) return;
    this.started.delete(runId);
    if (HIDDEN.has(s.tool)) return;
    // An approval pause surfaces as an interrupt "error" — not a failure.
    const paused = /interrupt/i.test(String(err?.name ?? err?.message ?? ""));
    this.steps.push({ tool: s.tool, ms: Date.now() - s.t, ok: paused, note: paused ? "waiting for approval" : "error" });
  }
}
