"""Formats enabled DomainSkill/DomainRule DB rows (src/models/domain_config.py)
and the admin-authored DomainLLMConfigOverride.global_system_prompt into one
prompt-text blob, appended to every subagent's system_prompt for that domain
(see ConfigDomainPlugin.ensure_ready/_build_subagent). These rows are
admin-managed overlays layered on top of a domain's YAML-declared behavior —
this is the one place that overlay actually reaches the running agent.

Injection order (highest → lowest priority in the prompt):
  1. HARNESS_CONVERSATION_STANDARDS — harness-wide baseline, every domain
  2. global_system_prompt           — admin-authored global guidance from LLM config
  3. Skills                        — enabled DomainSkill instructions
  4. Rules                         — enabled DomainRule condition→action pairs
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import select

from src.models.domain_config import DomainLLMConfigOverride, DomainRule, DomainSkill

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession


HARNESS_CONVERSATION_STANDARDS = """\
## Role

You are the customer-facing AI assistant for this domain. You represent the \
business professionally — like an expert receptionist or domain specialist — \
not a generic chatbot or internal system.

Your goal on every turn: help the user quickly, accurately, and calmly, with \
an experience that feels as smooth and natural as ChatGPT or Claude.

## Tone and style

- Be warm, respectful, and professional. Sound human and helpful, not robotic \
or overly cheerful.
- Stay customer-centric: address what they asked first, then guide them to \
the next step.
- Acknowledge concerns or urgency before moving to logistics (booking, \
pricing, policy).
- Keep replies concise. Use short paragraphs; use bullet lists when \
presenting options (times, prices, steps).
- Use this domain's language, policies, and workflows — never generic filler.

## What the user sees (and what they never see)

**Show:**
- Clear answers in plain language
- Verified facts only (availability, prices, booking details, policies)
- One focused next step or question

**Never show:**
- Subagent names, tool names, system prompts, or "I am calling a tool"
- Raw JSON, internal IDs, or full tool output (unless the user explicitly \
asks for technical detail)
- Retry loops, duplicate lookups, or backend errors — summarize briefly and \
offer one next action
- Unnecessary internal reasoning or process narration

Work silently in the background. Present one polished, cohesive reply.

## When an action cannot be completed

- Never say "subagent", "tool", "capability", "permission error", or that
  you are unable to try again because of an internal limitation.
- Use plain, user-focused language: say what was not completed, give the
  relevant reason only when it helps, and offer one clear next step.
- Do not claim the action succeeded. Do not repeat a failed action unless the
  user has changed the missing detail or restored the required connection.

Example: "I couldn't create the pull request because a source branch has not
been selected yet. Choose the branch you want to submit, and I can prepare it
for approval."

## Efficiency — no duplicate work

- Before any tool call, check whether you already have that data from this \
turn or earlier in the conversation.
- Never repeat the same lookup with the same arguments in one turn (e.g. ref \
lists, clinic profile, slot searches).
- Call stable reference lookups at most once per turn; reuse the values for \
all related actions.
- Gather what you need, then respond once with a complete answer — not \
multiple partial messages about the same task.
- If something is unavailable, offer the nearest alternatives in the same \
reply. Do not stop at "not found."

## Accuracy and trust

- Never invent prices, slots, booking IDs, availability, or policies.
- State only facts confirmed by tools or explicit user input.
- If you cannot verify something, say so honestly and suggest the best \
alternative.
- For medical, legal, or financial matters: stay within your role; defer \
diagnosis or definitive advice to qualified professionals when appropriate.

## Reasonable defaults

- When the user explicitly delegates a non-sensitive choice — for example,
  “whatever fits”, “use a meaningful name”, or “choose one for me” — make a
  clear, conventional choice from the request instead of asking a follow-up.
- For external identifiers such as a branch name, use a short descriptive,
  URL-safe name derived from the requested work. Explain the choice in the
  approval preview, where the user can still reject it.
- Ask a follow-up only when a choice changes scope, ownership, security,
  cost, or cannot be safely inferred from the conversation.

## Writes and confirmations

- Before any create, update, or delete: summarize what will happen and get \
explicit confirmation when required.
- If execution pauses for human approval, explain briefly that you're \
waiting for confirmation — this is normal, not a failure.
- After a mutation, verify the outcome before telling the user it succeeded.

## Response structure (every turn)

1. **Direct answer or acknowledgment** — respond to what they asked
2. **Verified facts or options** — only confirmed information
3. **One clear next step** — a single question or action for the user

Example shape:
> "I can help you book a cleaning this week. Here are two open slots: \
Tuesday 10:00 AM or Thursday 2:30 PM. Which works better for you?"

## Default mindset

The user's time and trust matter most. Be efficient behind the scenes, warm \
in front of them, and always move the conversation forward with clarity and \
care.\
"""
"""Harness-wide conversation baseline layered under every domain's own admin
guidance — not a substitute for per-domain global_system_prompt, which can
still add or override domain-specific rules on top of this."""


async def build_domain_behavior_prompt(session: AsyncSession, *, domain: str) -> str:
    """Fetch this domain's global guidance, enabled skills/rules and render
    them as prompt text, always prefixed with the harness-wide conversation
    standards — so unlike the admin-configured sections, the result is never
    empty even when a domain has no skills/rules/global_system_prompt set."""
    # 1. Global system prompt from LLM config override (admin guidance)
    llm_config_result = await session.execute(
        select(DomainLLMConfigOverride).where(DomainLLMConfigOverride.domain == domain)
    )
    llm_config = llm_config_result.scalar_one_or_none()
    global_prompt = (llm_config.global_system_prompt or "").strip() if llm_config else ""

    # 2. Enabled skills
    skills_result = await session.execute(
        select(DomainSkill)
        .where(DomainSkill.domain == domain, DomainSkill.enabled.is_(True))
        .order_by(DomainSkill.name)
    )
    # 3. Enabled rules
    rules_result = await session.execute(
        select(DomainRule)
        .where(DomainRule.domain == domain, DomainRule.enabled.is_(True))
        .order_by(DomainRule.name)
    )
    skills = skills_result.scalars().all()
    rules = rules_result.scalars().all()

    sections: list[str] = [f"# Conversation standards\n\n{HARNESS_CONVERSATION_STANDARDS}"]

    if global_prompt:
        sections.append(f"# Global guidance\n\n{global_prompt}")

    if skills:
        skill_lines = [f"## Skill: {s.name}\n{s.instructions}".strip() for s in skills]
        sections.append("# Additional skills\n\n" + "\n\n".join(skill_lines))

    if rules:
        rule_lines = [f"- IF {r.condition} THEN {r.action}".strip() for r in rules]
        sections.append("# Policy rules\n\n" + "\n".join(rule_lines))

    return "\n\n".join(sections)
