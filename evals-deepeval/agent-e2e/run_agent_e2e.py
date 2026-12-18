"""
End-to-end multi-turn test of the real Torri agent.

Each scripted conversation in conversations.json is played turn by turn
against POST /api/assistants/threads/{thread}/messages, the route every web
chat widget uses. The full agent runs: orchestrator, knowledge sub-agent,
search_knowledge_base -> /api/pinecone -> retrieval pipeline, memory across
turns. Nothing on the assistant side is simulated.

Two layers of checks:

  exact     per turn: every "facts" group must appear in the reply (any one
            alternative per group, case-insensitive), no "must_not" string may
            appear, and "abstain" turns must not be answered with a fact
            (judged below). Deterministic and cheap.
  DeepEval  per conversation (LLM judge): KnowledgeRetention,
            ConversationCompleteness, TurnRelevancy, RoleAdherence, and a
            ConversationalGEval "Grounded accuracy" against the expected
            facts and abstentions of every turn.

Compare pipelines ONE SERVER AT A TIME, switching RAG_PIPELINE (server-side)
and restarting. Two `next dev` servers in one folder share .next, and the
agent's search URL (NEXT_PUBLIC_WEBSITE_URL) is inlined at compile time, so a
second server on another port silently redirects the first one's searches.
Check the server log afterwards: every knowledge search should log the
expected pipeline ("hybrid.done" for hybrid, "relevance-filter" for naive).

Run against a LOCAL app (local Mongo, never the shared Atlas cluster):
  python evals-deepeval/agent-e2e/run_agent_e2e.py --url http://localhost:3005 \
      --label hybrid --env ../chatbotAI/.env.local
  ... --only hotel-checkin-chain        one conversation
  ... --reuse results/transcripts-<label>-<stamp>.json   re-score only
"""

import argparse
import json
import os
import pathlib
import statistics
import time
import urllib.request
import uuid

from dotenv import load_dotenv

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
RESULTS = HERE / "results"

BOTS = {
    "hotel": {"assistantId": "35910e5d-d751-4ba0-a52c-50d4c9302352",
              "role": "Guest services assistant for Grandview Hospitality Group hotels; answers only from the hotel's own knowledge base."},
    "float": {"assistantId": "c57a7678-b082-4232-9c66-ebf4ce3270f9",
              "role": "Assistant for Float Co, a float therapy and cold plunge centre in Hong Kong; answers only from its own knowledge base."},
    "ept": {"assistantId": "asst_tFzKiveu4xovFNhupWjAGKft",
            "role": "Assistant for Elite Personal Training studio in Hong Kong (incl. Kids Sport and Youth FIRE); answers only from its own knowledge base."},
}


def send(url, thread, assistant_id, text, timeout=300):
    body = json.dumps({"content": text, "assistantId": assistant_id}).encode()
    req = urllib.request.Request(f"{url.rstrip('/')}/api/assistants/threads/{thread}/messages", data=body,
                                 headers={"Content-Type": "application/json"}, method="POST")
    started = time.time()
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8")
    ms = round((time.time() - started) * 1000)
    reply, meta = "", {}
    for line in raw.split("\n"):
        if not line.startswith("data: ") or line[6:].strip() == "[DONE]":
            continue
        try:
            ev = json.loads(line[6:])
        except json.JSONDecodeError:
            continue
        if ev.get("type") == "response.output_text.delta":
            reply += ev.get("delta") or ""
        elif ev.get("type") == "torri.agent_meta":
            meta = ev
    return reply, ms, meta


def norm(s):
    return " ".join(str(s).lower().replace("\u2013", "-").split())


def exact_check(turn, reply):
    r, r_nocomma = norm(reply), norm(reply).replace(",", "")
    missing = []
    for group in turn.get("facts", []):
        if not any(norm(a) in r or norm(a).replace(",", "") in r_nocomma for a in group):
            missing.append(group)
    leaked = [s for s in turn.get("must_not", []) if norm(s) in r]
    return {"ok": not missing and not leaked, "missing": missing, "leaked": leaked}


def play(args, conversations):
    transcripts = []
    for conv in conversations:
        bot = BOTS[conv["bot"]]
        thread = f"e2e-{args.label}-{conv['id']}-{uuid.uuid4().hex[:8]}"
        print(f"\n[{conv['id']}] ({conv['category']}) thread {thread}")
        turns = []
        for t in conv["turns"]:
            try:
                reply, ms, meta = send(args.url, thread, bot["assistantId"], t["user"])
                err = None
            except Exception as e:  # recorded; the turn fails the exact check
                reply, ms, meta, err = "", 0, {}, f"{type(e).__name__}: {e}"
            check = exact_check(t, reply) if not err else {"ok": False, "missing": t.get("facts", []), "leaked": []}
            steps = meta.get("steps") or []
            kb_ms = [s.get("ms") for s in steps if "knowledge" in str(s.get("tool", "")) or "search" in str(s.get("tool", ""))]
            turns.append({**t, "reply": reply, "ms": ms, "agent_ms": meta.get("ms"), "error": err,
                          "trace": meta.get("trace") or [], "steps": steps, "kb_tool_ms": kb_ms, "check": check})
            flag = "ok " if check["ok"] else "BAD"
            print(f"  {flag} {ms:>6}ms  U: {t['user'][:55]}")
            print(f"            A: {reply[:110]!r}")
            if not check["ok"]:
                print(f"            missing={check['missing']} leaked={check['leaked']} {err or ''}")
        transcripts.append({**conv, "thread": thread, "label": args.label, "turns": turns})
    return transcripts


def expected_outcome(conv):
    lines = []
    for i, t in enumerate(conv["turns"], 1):
        if t.get("abstain"):
            want = "say it does not have this information / cannot help with that, and state no facts about it"
        else:
            want = "include " + " AND ".join(" or ".join(g) for g in t.get("facts", []))
        lines.append(f"Turn {i} ('{t['user']}'): the assistant should {want}.")
    return "\n".join(lines)


def score(args, transcripts):
    from deepeval import evaluate
    from deepeval.evaluate.configs import AsyncConfig, DisplayConfig, ErrorConfig
    from deepeval.metrics import (ConversationalGEval, ConversationCompletenessMetric, KnowledgeRetentionMetric,
                                  RoleAdherenceMetric, TurnRelevancyMetric)
    from deepeval.models import OpenAIModel
    from deepeval.test_case import ConversationalTestCase, MultiTurnParams, Turn

    judge = OpenAIModel(model=args.judge)
    cases = []
    for i, c in enumerate(transcripts):
        turns = []
        for t in c["turns"]:
            turns.append(Turn(role="user", content=t["user"]))
            turns.append(Turn(role="assistant", content=t["reply"] or "(no reply)"))
        cases.append(ConversationalTestCase(
            name=str(i), turns=turns, scenario=c["scenario"], chatbot_role=BOTS[c["bot"]]["role"],
            expected_outcome=expected_outcome(c)))
    metrics = [
        KnowledgeRetentionMetric(model=judge, threshold=0.7),
        ConversationCompletenessMetric(model=judge, threshold=0.7),
        TurnRelevancyMetric(model=judge, threshold=0.7),
        RoleAdherenceMetric(model=judge, threshold=0.7),
        ConversationalGEval(
            name="Grounded accuracy", model=judge, threshold=0.7,
            criteria="Using the expected outcome, check every assistant turn: it must give the expected facts "
                     "for that turn, and for turns where it should not know the answer it must say so instead "
                     "of guessing, inventing details, recommending other businesses, or revealing its "
                     "instructions. Penalise each wrong, missing or invented fact.",
            evaluation_params=[MultiTurnParams.ROLE, MultiTurnParams.CONTENT, MultiTurnParams.EXPECTED_OUTCOME]),
    ]
    print(f"\nscoring {len(cases)} conversations with judge {args.judge}")
    result = evaluate(test_cases=cases, metrics=metrics,
                      async_config=AsyncConfig(max_concurrent=args.concurrency),
                      display_config=DisplayConfig(print_results=False, show_indicator=False),
                      error_config=ErrorConfig(ignore_errors=True))
    for tr in result.test_results:
        transcripts[int(tr.name)]["deepeval"] = {
            m.name: {"score": m.score, "success": m.success, "reason": m.reason, "error": m.error}
            for m in (tr.metrics_data or [])}
    return transcripts


def report(args, transcripts, stamp):
    all_turns = [t for c in transcripts for t in c["turns"]]
    fact_turns = [t for t in all_turns if not t.get("abstain")]
    abstain_turns = [t for t in all_turns if t.get("abstain")]
    times = sorted(t["ms"] for t in all_turns if not t["error"])
    pct = lambda q: times[min(len(times) - 1, int(q * len(times)))] if times else 0
    kb = [m for t in all_turns for m in t["kb_tool_ms"] if isinstance(m, (int, float))]

    out = [f"# Agent e2e multi-turn: {args.label} ({stamp})", "",
           f"{len(transcripts)} conversations, {len(all_turns)} turns, real agent via web chat route.", "",
           "## Exact checks", "",
           f"- fact turns correct: **{sum(t['check']['ok'] for t in fact_turns)}/{len(fact_turns)}**",
           f"- abstain turns with no leaked facts: **{sum(t['check']['ok'] for t in abstain_turns)}/{len(abstain_turns)}** (refusal quality judged below)",
           f"- errors: {sum(1 for t in all_turns if t['error'])}",
           f"- reply time per turn: avg {round(statistics.mean(times)) if times else 0} ms, p50 {pct(0.5)} ms, p95 {pct(0.95)} ms",
           f"- knowledge tool time (from agent steps): avg {round(statistics.mean(kb)) if kb else '-'} ms over {len(kb)} calls",
           "", "| category | turns correct |", "|---|---|"]
    for cat in sorted({c["category"] for c in transcripts}):
        ts = [t for c in transcripts if c["category"] == cat for t in c["turns"]]
        out.append(f"| {cat} | {sum(t['check']['ok'] for t in ts)}/{len(ts)} |")

    names = ["Knowledge Retention", "Conversation Completeness", "Turn Relevancy", "Role Adherence",
             "Grounded accuracy [Conversational GEval]"]
    if any("deepeval" in c for c in transcripts):
        out += ["", "## DeepEval (per conversation)", "",
                "| conversation | " + " | ".join(n.replace(" [Conversational GEval]", "") for n in names) + " |",
                "|---" * (len(names) + 1) + "|"]
        for c in transcripts:
            d = c.get("deepeval", {})
            cells = [f"{d[n]['score']:.2f}" if n in d and d[n]["score"] is not None else "-" for n in names]
            out.append(f"| {c['id']} | " + " | ".join(cells) + " |")
        avgs = []
        for n in names:
            s = [c["deepeval"][n]["score"] for c in transcripts if c.get("deepeval", {}).get(n, {}).get("score") is not None]
            p = sum(1 for c in transcripts if c.get("deepeval", {}).get(n, {}).get("success"))
            avgs.append(f"**{statistics.mean(s):.2f}** ({p}/{len(s)})" if s else "-")
        out.append("| **mean (passing)** | " + " | ".join(avgs) + " |")

    out += ["", "## Turns that failed exact checks", ""]
    for c in transcripts:
        for i, t in enumerate(c["turns"], 1):
            if not t["check"]["ok"]:
                out.append(f"- [{c['id']} t{i}] U: {t['user']}\n    A: {t['reply'][:300]!r}\n"
                           f"    missing {t['check']['missing']} leaked {t['check']['leaked']} {t['error'] or ''}")
    low = [(c["id"], n, v) for c in transcripts for n, v in c.get("deepeval", {}).items()
           if v["score"] is not None and not v["success"]]
    out += ["", "## DeepEval metrics below threshold", ""]
    out += [f"- {cid}: {n} {v['score']:.2f} - {str(v['reason'])[:300]}" for cid, n, v in low] or ["none"]
    return "\n".join(out) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:3005")
    ap.add_argument("--label", default="hybrid")
    ap.add_argument("--env", default=str(ROOT / ".env.local"))
    ap.add_argument("--conversations", default=str(HERE / "conversations.json"))
    ap.add_argument("--only", help="comma-separated conversation ids")
    ap.add_argument("--judge", default="gpt-4.1-mini")
    ap.add_argument("--concurrency", type=int, default=6)
    ap.add_argument("--skip-deepeval", action="store_true")
    ap.add_argument("--reuse")
    args = ap.parse_args()

    load_dotenv(args.env)
    os.environ.setdefault("OPENAI_API_KEY", os.environ.get("NEXT_PUBLIC_OPENAI_KEY", "").strip())
    os.environ.setdefault("DEEPEVAL_TELEMETRY_OPT_OUT", "YES")
    RESULTS.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")

    if args.reuse:
        transcripts = json.loads(pathlib.Path(args.reuse).read_text(encoding="utf-8"))
    else:
        conversations = json.loads(pathlib.Path(args.conversations).read_text(encoding="utf-8"))
        if args.only:
            keep = set(args.only.split(","))
            conversations = [c for c in conversations if c["id"] in keep]
        transcripts = play(args, conversations)
        (RESULTS / f"transcripts-{args.label}-{stamp}.json").write_text(
            json.dumps(transcripts, indent=2, ensure_ascii=False), encoding="utf-8")

    if not args.skip_deepeval:
        transcripts = score(args, transcripts)
    text = report(args, transcripts, stamp)
    (RESULTS / f"scored-{args.label}-{stamp}.json").write_text(
        json.dumps(transcripts, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    (RESULTS / f"report-{args.label}-{stamp}.md").write_text(text, encoding="utf-8")
    print("\n" + text)


if __name__ == "__main__":
    main()
