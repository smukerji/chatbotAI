"""Curated starting points for customer-facing public agent presentation."""

from __future__ import annotations

from typing import Final

PUBLIC_AGENT_TEMPLATE_SEEDS: Final[list[dict[str, object]]] = [
    {
        "id": "focused",
        "name": "Focused",
        "description": "Minimal conversation-first assistant for fast, everyday requests.",
        "profile": {
            "template": "focused",
            "display_name": "Ask our team",
            "welcome_title": "How can we help?",
            "welcome_body": "Ask a question or tell us what you need help with.",
            "suggested_prompts": ["What can you help me with?", "Help me get started"],
        },
    },
    {
        "id": "concierge",
        "name": "Concierge",
        "description": "A welcoming, guided experience for service and support agents.",
        "profile": {
            "template": "concierge",
            "display_name": "Your concierge",
            "welcome_title": "Welcome — let's find the right next step.",
            "welcome_body": "Share what you are trying to do and we will guide you through it.",
            "suggested_prompts": ["I need help with an order", "Show me the available options"],
        },
    },
    {
        "id": "editorial",
        "name": "Editorial",
        "description": "A calm, high-trust layout for expert guidance and detailed answers.",
        "profile": {
            "template": "editorial",
            "display_name": "Knowledge desk",
            "welcome_title": "Clear answers, when you need them.",
            "welcome_body": "Ask for an explanation, a summary, or help with your next decision.",
            "suggested_prompts": ["Explain this in simple terms", "Summarize my options"],
        },
    },
]
