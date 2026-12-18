/**
 * Code-owned check: the orchestrator is told to search before saying it
 * doesn't have a detail, and in the multi-turn tests it still skipped the
 * search in about a fifth of the failing turns ("What's your email?" ->
 * "I couldn't find the email", with the email in the knowledge base). When a
 * reply says the information isn't available and nothing searched this turn,
 * the caller makes the agent search and answer again.
 */

const NO_INFO_PATTERNS: RegExp[] = [
  /\b(don't|do not|doesn't|does not|couldn't|could not|can't|cannot|unable to|wasn't able to|not able to)\b[^.!?\n]{0,40}\b(have|find|found|access|locate|provide|confirm|see)\b/i,
  /\bno (specific |exact |further )?(information|details?|record)\b/i,
  /\bnot (sure|certain)\b/i,
  /\b(pass|forward|send) (this|that|it|your)( (question|request|concern|query|issue))? (on|along|over|to)\b/i,
  /\b(contact|contacting|reach out to|reaching out to) (the|our|them|us)( [a-z]+){0,3} directly\b/i,
];

/** True when the reply says, in any of the usual ways, that it lacks the information. */
export function saysNoInformation(reply: string): boolean {
  const text = (reply || "").replace(/[\u2018\u2019]/g, "'");
  return NO_INFO_PATTERNS.some((re) => re.test(text));
}

type ToolCall = { name?: string; args?: Record<string, unknown> };
type MessageLike = { tool_calls?: ToolCall[] };

const LOOKUP_SUBAGENTS = new Set(["knowledge-agent"]);
/** Subagents whose own tools are the source of truth for the reply. */
const ACTION_SUBAGENTS = new Set(["booking-agent", "commerce-agent"]);

/** What ran in this turn's messages: a knowledge search, and a booking/store action. */
export function turnActivity(messages: MessageLike[]): { searched: boolean; action: boolean } {
  let searched = false;
  let action = false;
  for (const m of messages) {
    for (const tc of m?.tool_calls ?? []) {
      if (tc?.name === "search_knowledge_base") searched = true;
      const sub = tc?.name === "task" ? String(tc.args?.subagent_type ?? "") : "";
      if (LOOKUP_SUBAGENTS.has(sub)) searched = true;
      if (ACTION_SUBAGENTS.has(sub)) action = true;
    }
  }
  return { searched, action };
}

/** Should this turn be answered again after a forced search? */
export function needsSearchRetry(reply: string, turnMessages: MessageLike[]): boolean {
  if (!reply.trim()) return false;
  const { searched, action } = turnActivity(turnMessages);
  return !searched && !action && saysNoInformation(reply);
}

export const SEARCH_GUARD_NOTE =
  "(Automatic check, not written by the customer.) Your last reply said you don't have that " +
  "information, but you did not search this turn. Call search_knowledge_base now for the " +
  "customer's latest message, written as a standalone query, then answer the customer again " +
  "using what it returns. If it still finds nothing relevant, say so and offer to pass the " +
  "question on, as before. Do not mention this check.";
