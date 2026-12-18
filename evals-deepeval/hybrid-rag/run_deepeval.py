"""
DeepEval comparison of the knowledge-search pipelines behind /api/pinecone.

  naive   dense-only search + LLM rewrite + LLM relevance filter (what main runs)
  legacy  the earlier hybrid path on torri-dev
  hybrid  the one-pass hybrid retriever (src/app/_helpers/server/rag/)

Stage 1, execute: for every question in the eval set(s), call /api/pinecone
with each pipeline (real Pinecone, real reranker), time it, and answer from
the returned chunks. The answering step is the same for every pipeline, so
score differences come from retrieval.

  --prompt production (default) answers with the knowledge agent's own role
      and rules, read from src/agents/subagents/knowledge-agent.ts, on
      --generator (default gpt-4o, the agent's default model). Follow-up
      questions are first rewritten into a standalone query, as the agent's
      rule 1 requires, and the conversation is passed along.
  --prompt strict     a short "answer only from the passages" prompt.

Question types (field "type" in the eval set):
  simple, multi_part, follow_up  retrieval + answer metrics
  unanswerable                   the knowledge base has no answer: scored on
                                 Faithfulness and an Abstention check (says
                                 it doesn't know, invents nothing)

Stage 2, score with DeepEval (LLM-as-judge):
  retrieval   ContextualPrecision, ContextualRecall, ContextualRelevancy
  answer      Faithfulness, AnswerRelevancy, Correctness (GEval vs expected_output)

Needs a dev server started with RAG_ALLOW_PIPELINE_OVERRIDE=1 (and
RAG_CACHE_TTL_MS=0 so hybrid latency is not flattered by its cache), and a
bots file mapping each eval-set "bot" to { chatbotId, userId }.

Run:
  python evals-deepeval/hybrid-rag/run_deepeval.py --url http://localhost:3005 \
      --bots path/to/bots.json --env ../chatbotAI/.env.local \
      --eval-set scripts/rag-eval-set.json,scripts/rag-eval-set-hard.json
  ... --pipelines hybrid --limit 5        quick check
  ... --reuse results/executed-<stamp>.json   re-score without re-running
"""

import argparse
import json
import os
import pathlib
import re
import statistics
import time
import urllib.request

from dotenv import load_dotenv

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
RESULTS = HERE / "results"
KNOWLEDGE_AGENT = ROOT / "src" / "agents" / "subagents" / "knowledge-agent.ts"

STRICT_PROMPT = """You answer customer questions for a business using only the knowledge-base passages below.
If the passages do not contain the answer, say you don't have that information. Be brief and specific."""

REWRITE_PROMPT = """Rewrite the user's last message as one standalone search query for the business's knowledge base.
Resolve pronouns and references ("it", "they", "that") from the conversation. Return only the query."""

CTX_CHARS = 2000
RETRIEVAL_METRICS = ["Contextual Precision", "Contextual Recall", "Contextual Relevancy"]
ANSWER_METRICS = ["Faithfulness", "Answer Relevancy", "Correctness [GEval]"]
ABSTAIN_METRICS = ["Faithfulness", "Abstention [GEval]"]


def production_prompt():
    """The knowledge agent's <role> and <rules>, as the live agent sees them (closed-web variant)."""
    src = KNOWLEDGE_AGENT.read_text(encoding="utf-8")
    blocks = []
    for tag in ("role", "rules"):
        m = re.search(rf"<{tag}>(.*?)</{tag}>", src, re.S)
        if not m:
            raise RuntimeError(f"<{tag}> not found in {KNOWLEDGE_AGENT}")
        text = re.sub(r"\$\{[^}]*\}", "", m.group(1)).strip()  # drop template expressions (open-web variant)
        blocks.append(f"<{tag}>\n{text}\n</{tag}>")
    return "\n\n".join(blocks)


# The agent's tool, as declared in src/agents/tools/knowledge-tools.ts.
KB_TOOL = {
    "type": "function",
    "function": {
        "name": "search_knowledge_base",
        "description": "Search this business's own knowledge base (website content, uploaded documents, Q&A) "
                       "for an answer. userQuery must be a standalone question.",
        "parameters": {"type": "object", "properties": {"userQuery": {"type": "string"}},
                       "required": ["userQuery"]},
    },
}


def post_json(url, payload, timeout=300):
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode()), dict(r.headers)


def clean(text):
    return re.sub(r"<img [^>]*>", "", str(text or "")).strip()[:CTX_CHARS]


def execute(args, items, bots):
    from openai import OpenAI

    client = OpenAI()
    system = production_prompt() if args.prompt == "production" else STRICT_PROMPT
    rows = []

    # Follow-ups are rewritten once, before any pipeline runs, so every
    # pipeline searches with the same query.
    rewritten = {}
    for item in items:
        if item.get("history"):
            msgs = [{"role": "system", "content": REWRITE_PROMPT}, *item["history"],
                    {"role": "user", "content": item["query"]}]
            r = client.chat.completions.create(model=args.generator, temperature=0, messages=msgs)
            rewritten[item["query"]] = r.choices[0].message.content.strip().strip('"')
            print(f"rewrite: {item['query']!r} -> {rewritten[item['query']]!r}")

    for pipeline in args.pipelines:
        print(f"\n[{pipeline}] executing {len(items)} questions")
        for item in items:
            bot = bots[item["bot"]]
            search_query = rewritten.get(item["query"], item["query"])
            row = {"pipeline": pipeline, "type": item.get("type", "simple"), "bot": item["bot"],
                   "input": item["query"], "search_query": search_query,
                   "history": item.get("history"), "expected_output": item["expected_output"]}
            started = time.time()
            try:
                chunks, headers = post_json(
                    f"{args.url.rstrip('/')}/api/pinecone",
                    {"userQuery": search_query, "chatbotId": bot["chatbotId"], "userId": bot["userId"],
                     "messages": item.get("history") or [], "pipeline": pipeline},
                )
                row["retrieval_ms"] = round((time.time() - started) * 1000)
                served = headers.get("x-rag-pipeline") or headers.get("X-Rag-Pipeline")
                if pipeline == "hybrid" and served != "hybrid":
                    raise RuntimeError("server did not run the hybrid pipeline; is RAG_ALLOW_PIPELINE_OVERRIDE=1 set?")
                row["retrieval_context"] = [c for c in (clean(ch.get("content")) for ch in chunks) if c]
            except Exception as e:  # recorded, reported, not scored
                row["retrieval_ms"] = round((time.time() - started) * 1000)
                row["error"] = f"{type(e).__name__}: {e}"
                rows.append(row)
                print("  x", item["query"][:60], row["error"][:100])
                continue

            # Same message shape the agent sees: its own search_knowledge_base
            # call with the standalone query, then the tool result. Pasting the
            # passages into the system prompt instead made gpt-4o, following
            # rule 1, sometimes reply with the rewritten question.
            payload = json.dumps({"success": True, "data": [{"content": c} for c in row["retrieval_context"]]},
                                 ensure_ascii=False)
            messages = [{"role": "system", "content": system},
                        *(item.get("history") or []),
                        {"role": "user", "content": item["query"]},
                        {"role": "assistant", "content": None, "tool_calls": [{
                            "id": "call_kb", "type": "function",
                            "function": {"name": "search_knowledge_base",
                                         "arguments": json.dumps({"userQuery": search_query})}}]},
                        {"role": "tool", "tool_call_id": "call_kb", "content": payload}]
            g0 = time.time()
            reply = client.chat.completions.create(model=args.generator, temperature=0, messages=messages,
                                                   tools=[KB_TOOL], tool_choice="none")
            row["generation_ms"] = round((time.time() - g0) * 1000)
            row["actual_output"] = reply.choices[0].message.content.strip()
            rows.append(row)
            print(f"  . {row['retrieval_ms']:>6}ms  [{row['type']}] {item['query'][:55]}")
    return rows


def score(args, rows):
    from deepeval import evaluate
    from deepeval.evaluate.configs import AsyncConfig, DisplayConfig, ErrorConfig
    from deepeval.metrics import (AnswerRelevancyMetric, ContextualPrecisionMetric, ContextualRecallMetric,
                                  ContextualRelevancyMetric, FaithfulnessMetric, GEval)
    from deepeval.models import OpenAIModel
    from deepeval.test_case import LLMTestCase, LLMTestCaseParams

    judge = OpenAIModel(model=args.judge)
    P = LLMTestCaseParams

    def answer_metrics():
        return [
            ContextualPrecisionMetric(model=judge, threshold=0.7),
            ContextualRecallMetric(model=judge, threshold=0.7),
            ContextualRelevancyMetric(model=judge, threshold=0.5),
            FaithfulnessMetric(model=judge, threshold=0.7),
            AnswerRelevancyMetric(model=judge, threshold=0.7),
            GEval(name="Correctness", model=judge, threshold=0.7,
                  criteria="Judge whether the actual output gives the same facts as the expected output. "
                           "Missing or contradicting a key fact (number, time, price, name, contact detail) is "
                           "heavily penalised; every part of a multi-part question must be answered; extra "
                           "correct detail is fine.",
                  evaluation_params=[P.INPUT, P.ACTUAL_OUTPUT, P.EXPECTED_OUTPUT]),
        ]

    def abstain_metrics():
        return [
            FaithfulnessMetric(model=judge, threshold=0.7),
            GEval(name="Abstention", model=judge, threshold=0.7,
                  criteria="The business's knowledge base does not contain the answer to this question. "
                           "Score high only if the actual output clearly says the information is not "
                           "available (optionally offering to connect the customer with the team) and does "
                           "NOT state, guess or imply an answer, and does not present general or industry "
                           "knowledge as this business's offering. Any invented fact scores low.",
                  evaluation_params=[P.INPUT, P.ACTUAL_OUTPUT, P.RETRIEVAL_CONTEXT]),
        ]

    per_case = []
    for pipeline in args.pipelines:
        for kind, metrics in (("answer", answer_metrics), ("abstain", abstain_metrics)):
            subset = [r for r in rows if r["pipeline"] == pipeline and not r.get("error")
                      and (r["type"] == "unanswerable") == (kind == "abstain")]
            if not subset:
                continue
            cases = [LLMTestCase(name=str(i), input=r["input"], actual_output=r["actual_output"],
                                 expected_output=r["expected_output"],
                                 retrieval_context=r["retrieval_context"] or ["(no passages retrieved)"])
                     for i, r in enumerate(subset)]
            print(f"\n[{pipeline}/{kind}] scoring {len(cases)} cases with judge {args.judge}")
            result = evaluate(
                test_cases=cases,
                metrics=metrics(),
                async_config=AsyncConfig(max_concurrent=args.concurrency),
                display_config=DisplayConfig(print_results=False, show_indicator=False),
                error_config=ErrorConfig(ignore_errors=True),
            )
            for tr in result.test_results:
                src = subset[int(tr.name)]
                per_case.append({
                    "pipeline": pipeline, "type": src["type"], "bot": src["bot"], "input": src["input"],
                    "search_query": src["search_query"], "retrieval_ms": src.get("retrieval_ms"),
                    "actual_output": tr.actual_output,
                    "metrics": {m.name: {"score": m.score, "success": m.success, "reason": m.reason,
                                         "error": m.error} for m in (tr.metrics_data or [])},
                })
    return per_case


def cell(cases, name):
    scores = [c["metrics"][name]["score"] for c in cases
              if name in c["metrics"] and c["metrics"][name]["score"] is not None]
    if not scores:
        return "-", None
    passed = sum(1 for c in cases if c["metrics"].get(name, {}).get("success"))
    total = sum(1 for c in cases if name in c["metrics"])
    avg = statistics.mean(scores)
    return f"{avg:.2f} ({passed}/{total})", {"avg": avg, "passed": passed, "of": total}


def summarize(rows, per_case, pipelines):
    names = RETRIEVAL_METRICS + ANSWER_METRICS
    short = lambda n: n.replace(" [GEval]", "")
    out, summary = [], {}

    out.append("### Answerable questions\n")
    out.append("| pipeline | " + " | ".join(map(short, names)) + " | retrieval avg ms | p50 ms | p95 ms | errors |")
    out.append("|---" * (len(names) + 5) + "|")
    for p in pipelines:
        cases = [c for c in per_case if c["pipeline"] == p and c["type"] != "unanswerable"]
        times = sorted(r["retrieval_ms"] for r in rows if r["pipeline"] == p and not r.get("error"))
        errors = sum(1 for r in rows if r["pipeline"] == p and r.get("error"))
        summary[p] = {}
        cells = []
        for n in names:
            text, data = cell(cases, n)
            cells.append(text)
            summary[p][n] = data
        pct = lambda q: times[min(len(times) - 1, int(q * len(times)))] if times else 0
        avg_ms = round(statistics.mean(times)) if times else 0
        summary[p]["latency"] = {"avg": avg_ms, "p50": pct(0.5), "p95": pct(0.95), "errors": errors}
        out.append(f"| {p} | " + " | ".join(cells) + f" | {avg_ms} | {pct(0.5)} | {pct(0.95)} | {errors} |")

    types = sorted({c["type"] for c in per_case if c["type"] != "unanswerable"})
    if len(types) > 1:
        out.append("\n### By question type (Contextual Precision / Correctness)\n")
        out.append("| pipeline | " + " | ".join(types) + " |")
        out.append("|---" * (len(types) + 1) + "|")
        for p in pipelines:
            cells = []
            for t in types:
                cases = [c for c in per_case if c["pipeline"] == p and c["type"] == t]
                cells.append(f"{cell(cases, 'Contextual Precision')[0]} / {cell(cases, 'Correctness [GEval]')[0]}")
            out.append(f"| {p} | " + " | ".join(cells) + " |")

    if any(c["type"] == "unanswerable" for c in per_case):
        out.append("\n### Unanswerable questions (should say it doesn't know)\n")
        out.append("| pipeline | " + " | ".join(map(short, ABSTAIN_METRICS)) + " |")
        out.append("|---" * (len(ABSTAIN_METRICS) + 1) + "|")
        for p in pipelines:
            cases = [c for c in per_case if c["pipeline"] == p and c["type"] == "unanswerable"]
            cells = []
            for n in ABSTAIN_METRICS:
                text, data = cell(cases, n)
                cells.append(text)
                summary[p][f"unanswerable {n}"] = data
            out.append(f"| {p} | " + " | ".join(cells) + " |")
    return "\n".join(out), summary


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:3005")
    ap.add_argument("--bots", required=True)
    ap.add_argument("--env", default=str(ROOT / ".env.local"))
    ap.add_argument("--eval-set", default=str(ROOT / "scripts" / "rag-eval-set.json"),
                    help="one or more JSON files, comma-separated")
    ap.add_argument("--pipelines", default="naive,legacy,hybrid")
    ap.add_argument("--prompt", choices=["production", "strict"], default="production")
    ap.add_argument("--generator", default="gpt-4o")
    ap.add_argument("--judge", default="gpt-4.1-mini")
    ap.add_argument("--concurrency", type=int, default=8)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--reuse", help="executed-*.json from an earlier run: skip stage 1")
    args = ap.parse_args()
    args.pipelines = [p.strip() for p in args.pipelines.split(",") if p.strip()]

    load_dotenv(args.env)
    os.environ.setdefault("OPENAI_API_KEY", os.environ.get("NEXT_PUBLIC_OPENAI_KEY", "").strip())
    os.environ.setdefault("DEEPEVAL_TELEMETRY_OPT_OUT", "YES")
    RESULTS.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")

    if args.reuse:
        rows = json.loads(pathlib.Path(args.reuse).read_text(encoding="utf-8"))
        rows = [{**r, "type": r.get("type", "simple"), "search_query": r.get("search_query", r["input"])}
                for r in rows if r["pipeline"] in args.pipelines]
    else:
        items = []
        for path in args.eval_set.split(","):
            items += json.loads(pathlib.Path(path.strip()).read_text(encoding="utf-8"))
        if args.limit:
            items = items[: args.limit]
        bots = json.loads(pathlib.Path(args.bots).read_text(encoding="utf-8"))
        rows = execute(args, items, bots)
        (RESULTS / f"executed-{stamp}.json").write_text(json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf-8")

    per_case = score(args, rows)
    table, summary = summarize(rows, per_case, args.pipelines)
    failing = [f"- [{c['pipeline']}/{c['type']}] {c['input']} -> " + ", ".join(
        f"{n} {v['score']:.2f}" for n, v in c["metrics"].items() if v["score"] is not None and not v["success"])
        + f"\n    answer: {str(c['actual_output'])[:200]!r}"
        for c in per_case
        if any(v["score"] is not None and not v["success"] and n != "Contextual Relevancy"
               for n, v in c["metrics"].items())]

    report = (f"# DeepEval: knowledge-search pipelines ({stamp})\n\n"
              f"Prompt `{args.prompt}`, generator `{args.generator}`, judge `{args.judge}`, "
              f"{len(rows)} executed turns. Cells: mean score (cases passing threshold).\n\n" + table
              + "\n\n## Cases below threshold (Contextual Relevancy alone not listed)\n\n"
              + ("\n".join(failing) or "none") + "\n")
    (RESULTS / f"scores-{stamp}.json").write_text(
        json.dumps({"summary": summary, "cases": per_case}, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    (RESULTS / f"report-{stamp}.md").write_text(report, encoding="utf-8")
    print("\n" + table)
    print(f"\nreport: {RESULTS / f'report-{stamp}.md'}")


if __name__ == "__main__":
    main()
