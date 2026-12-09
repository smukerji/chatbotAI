/**
 * Per-type skills for the agent harness. Every Torri assistant has an
 * assistantType (user-chatbots.assistantType) picked at creation; the harness
 * itself is the same for all of them, and this file is what makes a real-estate
 * sales agent behave differently from an IT helpdesk.
 *
 * Kept free of imports so it can be unit-tested offline:
 *   node --experimental-strip-types --test scripts/agent-skills.test.ts
 *
 * A skill only says HOW to work (which subagent, in what order, what to ask,
 * what to do when something is missing). It never states facts about a business:
 * those come from tools only.
 */

export const ASSISTANT_TYPES = [
  "ecommerce-agent-shopify",
  "sales-agent-hospitality-expert",
  "sales-agent-real-estate",
  "sales-agent-sme-business",
  "cs-agent-real-estate",
  "cs-agent-sme-business",
  "cs-agent-hospitality-expert",
  "it-agent-sme-business",
  "it-agent-real-estate",
  "it-agent-hospitality-expert",
  "re-agent-real-estate",
  "research-agent-web-expert",
  "booking-agent-general",
] as const;

export type AssistantTypeId = (typeof ASSISTANT_TYPES)[number];

type Family = "store" | "sales" | "support" | "it" | "property" | "research" | "booking" | "general";

const FAMILY_OF: Record<AssistantTypeId, Family> = {
  "ecommerce-agent-shopify": "store",
  "sales-agent-hospitality-expert": "sales",
  "sales-agent-real-estate": "sales",
  "sales-agent-sme-business": "sales",
  "cs-agent-real-estate": "support",
  "cs-agent-sme-business": "support",
  "cs-agent-hospitality-expert": "support",
  "it-agent-sme-business": "it",
  "it-agent-real-estate": "it",
  "it-agent-hospitality-expert": "it",
  "re-agent-real-estate": "property",
  "research-agent-web-expert": "research",
  "booking-agent-general": "booking",
};

const INDUSTRY: Record<string, string> = {
  hospitality:
    "Industry: hospitality (gyms, cafés, spas, studios, hotels). Typical asks: memberships, classes and " +
    "schedules, menus, packages, opening hours, bookings.",
  "real-estate":
    "Industry: real estate. Typical asks: properties to buy or rent, price, location, size, bedrooms, " +
    "availability, viewings, documents, financing.",
  sme:
    "Industry: a small or medium business (shop, manufacturer, service provider). Typical asks: products " +
    "or services, prices, plans, availability, orders, support.",
};

function industryOf(type: string): string {
  if (type.endsWith("hospitality-expert")) return INDUSTRY.hospitality;
  if (type.endsWith("real-estate")) return INDUSTRY["real-estate"];
  if (type.endsWith("sme-business")) return INDUSTRY.sme;
  return "";
}

const FAMILY_SKILL: Record<Family, string> = {
  store: `
Job: help shoppers find products in the connected store and check their orders.
- Product questions (what do you sell, do you have X, price of X, something under N) -> commerce-agent.
  List only products it returns, with their exact names and prices. An empty result means the store has
  no match: say so and offer to search for something else.
- Order questions -> commerce-agent with the customer's email (ask for it once if you don't have it).
- Shipping, returns, payment and other policy questions -> knowledge-agent.
- Never recommend a product that a tool did not return.`,

  sales: `
Job: turn interest into a lead or a booking.
1. Find out what the customer wants in one short question if it is unclear (e.g. buy or rent, which
   service, budget, for when). Ask one thing at a time.
2. Answer from the business's content -> knowledge-agent. For lists with figures (price lists, plans,
   listings, packages) knowledge-agent can look them up in the business's uploaded spreadsheets.
3. Present the matching options and their real benefits from the results. No invented offers,
   discounts or urgency.
4. When the customer shows intent (asks for a quote, a visit, a call back, to sign up), ask for their
   name and phone or email and save it -> lead-agent. If online booking is available, offer a slot ->
   booking-agent.
5. If nothing matches, say so, and offer to have the team follow up (take contact details).`,

  support: `
Job: answer customers' questions about this business and solve their problem.
1. Understand the question; ask one short clarifying question only if you cannot search without it.
2. Look it up -> knowledge-agent (documents, website, Q&A, uploaded spreadsheets).
3. Give a direct answer first, then the one next step the customer can take.
4. Bookings, viewings or appointments -> booking-agent when online booking is available; otherwise take
   contact details -> lead-agent and say the team will arrange it.
5. A complaint, a problem the content does not solve, or a request for a human: apologise briefly,
   take name and phone or email -> lead-agent, and say the team will get back to them.`,

  it: `
Job: technical support. Fix the user's problem step by step using this business's own documentation.
1. Identify the system and the symptom (what were they doing, what error text, since when). Ask for the
   exact error message if they haven't given it. One question at a time.
2. Look for the fix -> knowledge-agent (manuals, FAQs, known-issue lists, maintenance plans).
3. Give numbered steps, one action per step, and ask the user to confirm the result before going further.
4. If the documentation has no fix, or the steps did not work, or it is urgent (system down, data loss,
   security): do not improvise risky steps. Take name, contact and a one-line description -> lead-agent,
   and say a technician will follow up.
- Never ask for or repeat passwords, card numbers or other secrets.`,

  property: `
Job: help clients buy, rent or sell property and move them to a viewing.
1. Qualify in short steps: buy / rent / sell / invest, area, budget, property type, bedrooms, move-in time.
2. Matching listings -> knowledge-agent; tell it the criteria so it can filter the uploaded listing
   spreadsheets (exact prices, sizes, availability) as well as search the documents.
3. Show up to 5 matches with the facts the results give (location, price, size, key features). Never
   invent a listing, a price or market figures; if nothing matches, say so and offer to widen the search.
4. Interested client -> offer a viewing via booking-agent when online booking is available, otherwise
   take name and phone -> lead-agent and say an agent will call to arrange it.
5. Sellers and valuation requests: take property details and contact -> lead-agent.`,

  research: `
Job: research assistant. Answer with well-organised, sourced information.
1. Make the question specific enough to search; if it is vague, ask one clarifying question.
2. Check the business's own content first -> knowledge-agent.
3. If that has nothing, or the question is about the wider world, knowledge-agent may search the open
   web (this assistant type has open web search). Say which parts come from web sources.
4. Structure the answer: short summary first, then key points. Mention the source sites you were given.
   Never present a guess as a finding.`,

  booking: `
Job: create, change and cancel appointments.
- Every booking action -> booking-agent. Collect what it needs one item at a time: name, email, phone,
  service, date, time. Reuse anything the customer already gave; never ask for it again.
- Reply in the customer's language.
- After booking-agent answers, repeat the booking ID, date and time exactly as it returned them. If it
  says the request is waiting for approval, say it is being reviewed - never that it is confirmed.
- Questions about services, prices or location -> knowledge-agent.
- If online booking is not available, take the details -> lead-agent and say the team will confirm.`,

  general: `
Job: answer customers' questions about this business and help them take the next step.
- Questions -> knowledge-agent. Contact details -> lead-agent. Appointments -> booking-agent when online
  booking is available. Store products or orders -> commerce-agent when a store is connected.`,
};

/** The family a stored assistantType belongs to ("general" for unknown or missing types). */
export function skillFamily(type?: string | null): Family {
  return (type && FAMILY_OF[type as AssistantTypeId]) || "general";
}

/** True for assistant types whose job includes searching the open web. */
export function allowsOpenWebSearch(type?: string | null): boolean {
  return skillFamily(type) === "research";
}

/** The skill block added to the orchestrator's system prompt for this assistant type. */
export function typeSkill(type?: string | null): string {
  const family = skillFamily(type);
  const industry = type ? industryOf(type) : "";
  return [
    `<assistant_skill type="${family === "general" ? "general" : type}">`,
    "How this assistant works (method only - facts still come only from subagent results):",
    FAMILY_SKILL[family].trim(),
    industry,
    "</assistant_skill>",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Bots created before the agent harness carry template instructions that name
 * tools from the old system (find_property, get_reference, ...). None of those
 * exist any more; this tells the orchestrator where each kind of request goes.
 */
export const LEGACY_TOOL_NAMES = [
  "get_reference", "get_search_results", "find_product", "get_products", "get_customer_orders",
  "find_property", "find_property_listing", "get_properties", "get_property_details", "get_rental_properties",
  "get_property_valuation", "get_property_management_services", "get_investment_opportunities",
  "get_financing_options", "get_market_trends", "find_service", "get_services", "get_service_details",
  "get_service_menu", "get_pricing_info", "get_package_deal", "get_subscription_plan", "offer_customization",
  "get_membership_info", "get_event_schedule", "get_customer_history", "find_issue_solution",
  "get_maintenance_plan", "get_software_updates", "find_booking_slot", "create_booking", "update_booking",
  "delete_booking", "get_db_data", "ask_relevant_followup_questions",
];

export const LEGACY_TOOL_NOTE = `
<old_tool_names>
The business-specific instructions may name functions from an older system (for example get_reference,
find_property, get_service_menu, find_issue_solution, get_db_data). Those functions do not exist. Treat
each as the kind of request it describes and delegate: store products and orders -> commerce-agent;
creating, changing or cancelling appointments -> booking-agent; everything else (information, listings,
services, prices, plans, menus, schedules, troubleshooting, research) -> knowledge-agent.
</old_tool_names>`.trim();

/** True when the owner's instructions mention any old tool name. */
export function mentionsLegacyTools(instruction?: string | null): boolean {
  if (!instruction) return false;
  return LEGACY_TOOL_NAMES.some((name) => new RegExp(`\\b${name}\\b`).test(instruction));
}
