"""
DeepEval comparison of the knowledge-search pipelines behind /api/pinecone.

  naive   dense-only search + LLM rewrite + LLM relevance filter (what main runs)
  legacy  the earlier hybrid path on torri-dev
  hybrid  the one-pass hybrid retriever (src/app/_helpers/server/rag/)

Stage 1, execute: for every question in scripts/rag-eval-set.json, call
/api/pinecone with each pipeline (real Pinecone, real reranker), time it, and
answer the question from the returned chunks with one fixed generator prompt.
The generator is the same for every pipeline, so differences in the scores
come from retrieval.

Stage 2, score with DeepEval (LLM-as-judge):
  retrieval   ContextualPrecision, ContextualRecall, ContextualRelevancy
  answer      Faithfulness, AnswerRelevancy, Correctness (GEval vs expected_output)

Needs a dev server started with RAG_ALLOW_PIPELINE_OVERRIDE=1 (and
RAG_CACHE_TTL_MS=0 so hybrid latency is not flattered by its cache), and a
bots file mapping each eval-set "bot" to { chatbotId, userId }.

Run:
  python evals-deepeval/hybrid-rag/run_deepeval.py --url http://localhost:3005 \
      --bots path/to/bots.json --env ../chatbotAI/.env.local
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

GENERATOR_PROMPT = """You answer customer questions for a business using only the knowledge-base passages below.
If the passages do not contain the answer, say you don't have that information. Be brief and specific.

Passages:
{context}"""

CTX_CHARS = 2000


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
    rows = []
    for pipeline in args.pipelines:
        print(f"\n[{pipeline}] executing {len(items)} questions")
        for item in items:
            bot = bots[item["bot"]]
            row = {"pipeline": pipeline, "bot": item["bot"], "input": item["query"],
                   "expected_output": item["expected_output"]}
            started = time.time()
            try:
                chunks, headers = post_json(
                    f"{args.url.rstrip('/')}/api/pinecone",
                    {"userQuery": item["query"], "chatbotId": bot["chatbotId"], "userId": bot["userId"],
                     "pipeline": pipeline},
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

            context = "\n\n".join(f"[{i + 1}] {c}" for i, c in enumerate(row["retrieval_context"])) or "(none)"
            g0 = time.time()
            reply = client.chat.completions.create(
                model=args.generator,
                temperature=0,
                messages=[{"role": "system", "content": GENERATOR_PROMPT.format(context=context)},
                          {"role": "user", "content": item["query"]}],
            )
            row["generation_ms"] = round((time.time() - g0) * 1000)
            row["actual_output"] = reply.choices[0].message.content.strip()
            rows.append(row)
            print(f"  . {row['retrieval_ms']:>6}ms  {item['query'][:60]}")
    return rows


def score(args, rows):
    from deepeval import evaluate
    from deepeval.evaluate.configs import AsyncConfig, DisplayConfig, ErrorConfig
    from deepeval.metrics import (AnswerRelevancyMetric, ContextualPrecisionMetric, ContextualRecallMetric,
                                  ContextualRelevancyMetric, FaithfulnessMetric, GEval)
    from deepeval.models import OpenAIModel
    from deepeval.test_case import LLMTestCase, LLMTestCaseParams

    judge = OpenAIModel(model=args.judge)

    def metrics():
        return [
            ContextualPrecisionMetric(model=judge, threshold=0.7),
            ContextualRecallMetric(model=judge, threshold=0.7),
            ContextualRelevancyMetric(model=judge, threshold=0.5),
            FaithfulnessMetric(model=judge, threshold=0.7),
            AnswerRelevancyMetric(model=judge, threshold=0.7),
            GEval(
                name="Correctness",
                model=judge,
                threshold=0.7,
                criteria="Judge whether the actual output gives the same facts as the expected output. "
                         "Missing or contradicting a key fact (number, time, price, name, contact detail) is "
                         "heavily penalised; extra correct detail is fine.",
                evaluation_params=[LLMTestCaseParams.INPUT, LLMTestCaseParams.ACTUAL_OUTPUT,
                                   LLMTestCaseParams.EXPECTED_OUTPUT],
            ),
        ]

    per_case = []
    for pipeline in args.pipelines:
        subset = [r for r in rows if r["pipeline"] == pipeline and not r.get("error")]
        if not subset:
            continue
        cases = [LLMTestCase(input=r["input"], actual_output=r["actual_output"],
                             expected_output=r["expected_output"],
                             retrieval_context=r["retrieval_context"] or ["(no passages retrieved)"])
                 for r in subset]
        print(f"\n[{pipeline}] scoring {len(cases)} cases with judge {args.judge}")
        result = evaluate(
            test_cases=cases,
            metrics=metrics(),
            async_config=AsyncConfig(max_concurrent=args.concurrency),
            display_config=DisplayConfig(print_results=False, show_indicator=False),
            error_config=ErrorConfig(ignore_errors=True),
        )
        by_input = {r["input"]: r for r in subset}
        for tr in result.test_results:
            src = by_input.get(tr.input, {})
            per_case.append({
                "pipeline": pipeline, "bot": src.get("bot"), "input": tr.input,
                "retrieval_ms": src.get("retrieval_ms"), "actual_output": tr.actual_output,
                "metrics": {m.name: {"score": m.score, "success": m.success, "reason": m.reason,
                                     "error": m.error} for m in (tr.metrics_data or [])},
            })
    return per_case


def summarize(rows, per_case, pipelines):
    names = ["Contextual Precision", "Contextual Recall", "Contextual Relevancy", "Faithfulness",
             "Answer Relevancy", "Correctness [GEval]"]
    lines = ["| pipeline | " + " | ".join(n.replace(" [GEval]", "") for n in names)
             + " | retrieval avg ms | p50 ms | p95 ms | errors |",
             "|---" * (len(names) + 5) + "|"]
    summary = {}
    for p in pipelines:
        cases = [c for c in per_case if c["pipeline"] == p]
        times = sorted(r["retrieval_ms"] for r in rows if r["pipeline"] == p and not r.get("error"))
        errors = sum(1 for r in rows if r["pipeline"] == p and r.get("error"))
        cells, summary[p] = [], {}
        for n in names:
            scores = [c["metrics"][n]["score"] for c in cases if n in c["metrics"] and c["metrics"][n]["score"] is not None]
            passed = sum(1 for c in cases if c["metrics"].get(n, {}).get("success"))
            avg = statistics.mean(scores) if scores else None
            summary[p][n] = {"avg": avg, "passed": passed, "of": len(cases)}
            cells.append(f"{avg:.2f} ({passed}/{len(cases)})" if avg is not None else "-")
        pct = lambda q: times[min(len(times) - 1, int(q * len(times)))] if times else 0
        avg_ms = round(statistics.mean(times)) if times else 0
        summary[p]["latency"] = {"avg": avg_ms, "p50": pct(0.5), "p95": pct(0.95), "errors": errors}
        lines.append(f"| {p} | " + " | ".join(cells) + f" | {avg_ms} | {pct(0.5)} | {pct(0.95)} | {errors} |")
    return "\n".join(lines), summary


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:3005")
    ap.add_argument("--bots", required=True)
    ap.add_argument("--env", default=str(ROOT / ".env.local"))
    ap.add_argument("--eval-set", default=str(ROOT / "scripts" / "rag-eval-set.json"))
    ap.add_argument("--pipelines", default="naive,legacy,hybrid")
    ap.add_argument("--generator", default="gpt-4o-mini")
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
        rows = [r for r in rows if r["pipeline"] in args.pipelines]
    else:
        items = json.loads(pathlib.Path(args.eval_set).read_text(encoding="utf-8"))
        if args.limit:
            items = items[: args.limit]
        bots = json.loads(pathlib.Path(args.bots).read_text(encoding="utf-8"))
        rows = execute(args, items, bots)
        (RESULTS / f"executed-{stamp}.json").write_text(json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf-8")

    per_case = score(args, rows)
    table, summary = summarize(rows, per_case, args.pipelines)
    failing = [f"- [{c['pipeline']}] {c['input']} -> " + ", ".join(
        f"{n} {v['score']:.2f}" for n, v in c["metrics"].items() if v["score"] is not None and not v["success"])
        for c in per_case if any(v["score"] is not None and not v["success"] for v in c["metrics"].values())]

    report = (f"# DeepEval: knowledge-search pipelines ({stamp})\n\n"
              f"Generator `{args.generator}`, judge `{args.judge}`, {len(rows)} executed turns. "
              "Cells: mean score (cases passing threshold).\n\n" + table
              + "\n\n## Cases below threshold\n\n" + ("\n".join(failing) or "none") + "\n")
    (RESULTS / f"scores-{stamp}.json").write_text(
        json.dumps({"summary": summary, "cases": per_case}, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    (RESULTS / f"report-{stamp}.md").write_text(report, encoding="utf-8")
    print("\n" + table)
    print(f"\nreport: {RESULTS / f'report-{stamp}.md'}")


if __name__ == "__main__":
    main()
