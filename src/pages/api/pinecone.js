import { Pinecone } from "@pinecone-database/pinecone";

import { createEmbedding } from "../../app/_helpers/server/embeddings";
import clientPromise from "../../db";
import { deletevectors } from "../../app/_helpers/server/pinecone";
import { PineconeStore } from "@langchain/pinecone";
import { ChatOpenAI, OpenAIEmbeddings } from "@langchain/openai";
import { PromptTemplate } from "@langchain/core/prompts";
import { openai } from "@/app/openai";
import {
  getHybridAlpha,
  getPineconeIndexName,
  getRerankCandidateLimit,
  getRerankTopN,
  isHybridSearchEnabled,
  isRerankEnabled,
} from "../../app/_helpers/server/hybrid-config";
import { hybridQuery } from "../../app/_helpers/server/hybrid-search";
import { generateSparseQueryEmbedding } from "../../app/_helpers/server/sparse-embeddings";
import { rerankDocuments } from "../../app/_helpers/server/rerank";
import {
  boostedRetrievalScore,
  contactSparseQuery,
  isContactQuery,
  isOrgHistoryQuery,
  orgHistorySparseQuery,
} from "../../app/_helpers/server/retrieval-boost";
import {
  isBibliographicQuery,
  isAcknowledgementQuery,
  isOrgReportsQuery,
  isOrgEscalationQuery,
  isRelationEdgeQuery,
  isUsableDocFactContent,
} from "../../app/_helpers/server/doc-facts";
import { MULTI_QUERY_PROMPT_TEMPLATE } from "../../app/_helpers/server/multi-query-prompt";
import { searchKnowledgeBase } from "../../app/_helpers/server/rag/knowledge-retriever";
import { invalidateRetrievalCache } from "../../app/_helpers/server/rag/hybrid-retriever";

/// retrieval does 2 LLM calls + pinecone searches; without this it hits the
/// default limit and returns FUNCTION_INVOCATION_TIMEOUT (504)
export const config = {
  maxDuration: 300,
};

function ragLogger() {
  const id = Math.random().toString(36).slice(2, 8);
  const startedAt = Date.now();
  let current = "init";
  return {
    get phase() {
      return current;
    },
    step(name, data) {
      current = name;
      console.log(
        `[rag ${id}] ${name} +${Date.now() - startedAt}ms`,
        data ? JSON.stringify(data) : ""
      );
    },
    fail(error) {
      console.error(
        `[rag ${id}] FAILED during "${current}" after ${Date.now() - startedAt}ms:`,
        error?.name,
        "-",
        error?.message,
        error?.cause ? `| cause: ${error.cause?.message ?? error.cause}` : ""
      );
      if (error?.stack) console.error(error.stack.split("\n").slice(0, 4).join("\n"));
    },
    elapsed: () => Date.now() - startedAt,
  };
}

/** Keep filter picks first, then backfill from ranked pool up to finalK. */
function mergeToFinalK(filtered, unfiltered, finalK) {
  const seen = new Set();
  const out = [];
  const keyOf = (doc) => doc?.content ?? doc?.pageContent ?? doc;

  for (const doc of filtered) {
    const key = keyOf(doc);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(doc);
    if (out.length >= finalK) break;
  }
  if (out.length < finalK) {
    for (const doc of unfiltered) {
      const key = keyOf(doc);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(doc);
      if (out.length >= finalK) break;
    }
  }
  const result = out.length > 0 ? out : unfiltered.slice(0, finalK);
  return result.sort((a, b) => (b?.score ?? 0) - (a?.score ?? 0));
}

export default async function handler(req, res) {
  if (req.method === "POST") {
    // await pinecone.init({
    //   environment: process.env.NEXT_PUBLIC_PINECONE_ENV,
    //   apiKey: process.env.NEXT_PUBLIC_PINECONE_KEY,
    // });
    // const index = pinecone.Index(process.env.NEXT_PUBLIC_PINECONE_INDEX);
    // const tr = await index.delete1({
    //   deleteAll: true,
    //   namespace: undefined,
    // });
    // return res.status(200).send(tr);
    /// parse the request object

    /// if req.body is not a string, parse it
    if (typeof req.body === "string") {
      try {
        req.body = JSON.parse(req.body);
      } catch (error) {
        console.error("Error parsing request body:", error);
        return res.status(400).send("Invalid JSON format in request body");
      }
    }
    const body = req.body;
    const userQuery = body?.userQuery;
    const chatbotId = body?.chatbotId;
    const userId = body?.userId;
    const messages = body?.messages ? body?.messages : {};

    /// a trailing newline in the env var makes node-fetch reject the auth
    /// header ("is not a legal HTTP header value"), which langchain retries 7
    /// times before failing — surfacing as a slow 500 rather than an auth error
    const openaiKey = process.env.NEXT_PUBLIC_OPENAI_KEY?.trim();
    const pineconeKey = process.env.NEXT_PUBLIC_PINECONE_KEY?.trim();
    const pineconeIndexName = getPineconeIndexName();
    let hybridSearchEnabled = isHybridSearchEnabled();
    let forceLlmFilter = false;

    const log = ragLogger();
    log.step("request", {
      chatbotId,
      namespace: userId,
      queryLength: userQuery?.length ?? 0,
      historyCount: Array.isArray(messages) ? messages.length : 0,
      hasPineconeKey: !!pineconeKey,
      pineconeIndex: pineconeIndexName ?? null,
      hybridSearchEnabled,
      hybridAlpha: hybridSearchEnabled ? getHybridAlpha() : null,
      rerankEnabled: isRerankEnabled(),
      hasOpenaiKey: !!openaiKey,
      /// flags the exact defect above without printing any secret.
      /// illegalHeaderChar uses node-fetch's own rule, so it catches invisible
      /// characters that trim() cannot strip (zero-width space and friends)
      openaiKeyNeededTrim:
        (process.env.NEXT_PUBLIC_OPENAI_KEY ?? "").length !==
        (openaiKey ?? "").length,
      openaiKeyIllegalHeaderChar: /[^\t\x20-\x7e\x80-\xff]/.test(openaiKey ?? ""),
      pineconeKeyNeededTrim:
        (process.env.NEXT_PUBLIC_PINECONE_KEY ?? "").length !==
        (pineconeKey ?? "").length,
    });

    /// missing ids mean retrieval can never match anything, so fail loudly
    /// rather than returning an empty context the model will answer blind from
    if (!userQuery || !chatbotId || !userId) {
      console.error("[rag] missing required field", {
        hasUserQuery: !!userQuery,
        hasChatbotId: !!chatbotId,
        hasUserId: !!userId,
      });
      return res
        .status(400)
        .json({ error: "userQuery, chatbotId and userId are required" });
    }
    /// Which retrieval pipeline answers: "hybrid" (one-pass hybrid retriever,
    /// the default whenever hybrid search is on), "legacy" (the multi-step
    /// path below) or "naive" (the legacy path forced to dense-only search
    /// plus the LLM relevance filter, i.e. what main runs). A per-request
    /// override exists only for benchmarking, behind its own env flag.
    const allowOverride =
      process.env.RAG_ALLOW_PIPELINE_OVERRIDE?.trim() === "1";
    const envPipeline = process.env.RAG_PIPELINE?.trim().toLowerCase();
    const pipeline =
      (allowOverride && ["hybrid", "legacy", "naive"].includes(body?.pipeline)
        ? body.pipeline
        : null) ||
      (["legacy", "naive"].includes(envPipeline) ? envPipeline : null) ||
      (hybridSearchEnabled ? "hybrid" : "legacy");

    if (pipeline === "hybrid") {
      try {
        const result = await searchKnowledgeBase(
          {
            query: userQuery,
            chatbotId,
            namespace: userId,
            history: messages,
            customerQuery: typeof body?.customerQuery === "string" ? body.customerQuery.slice(0, 2000) : undefined,
          },
          { log: (step, data) => log.step(`hybrid.${step}`, data) }
        );
        log.step("respond", {
          pipeline,
          chunks: result.chunks.length,
          cached: result.cached,
          totalMs: log.elapsed(),
        });
        if (result.chunks.length === 0) {
          console.error(
            `[rag] returning EMPTY context for chatbotId=${chatbotId} query="${userQuery?.slice(0, 80)}"`
          );
        }
        if (allowOverride) {
          res.setHeader("x-rag-pipeline", pipeline);
          res.setHeader("x-rag-ms", String(log.elapsed()));
          res.setHeader("x-rag-cached", String(result.cached));
        }
        return res.status(200).send(result.chunks);
      } catch (error) {
        log.fail(error);
        return res.status(500).json({
          error: "similarity search failed",
          phase: log.phase,
          name: error?.name,
          message: error?.message,
          elapsedMs: log.elapsed(),
        });
      }
    }
    /// naive keeps the same index, so a benchmark compares pipelines over the
    /// same data; only the search method changes (dense-only + LLM filter)
    if (pipeline === "naive") {
      hybridSearchEnabled = false;
      forceLlmFilter = true;
    }

    // /// create the embedding of user query
    // const embed = await createEmbedding(userQuery);

    // /// set the params of pinecone embeddings retrival
    // const queryRequest = {
    //   vector: embed,
    //   topK: 3,
    //   includeMetadata: true,
    //   filter: {
    //     chatbotId: chatbotId,
    //   },
    // };

    try {
      // const pinecone = new Pinecone({
      //   apiKey: process.env.NEXT_PUBLIC_PINECONE_KEY,
      // });
      // const index = pinecone.index(process.env.NEXT_PUBLIC_PINECONE_INDEX);
      // try {
      //   /// query embeddings
      //   const ns = index.namespace(userId);
      //   const response = await ns.query(queryRequest);
      //   /// extract the content
      //   const extractedContents = response?.matches?.map(
      //     (item) => item.metadata["content"]
      //   );
      //   return res.status(200).send(extractedContents);
      // } catch (error) {
      //   console.error("Error during queryfetch:", error);
      //   return res.status(200).send(error.message);
      // }

      /// no timeouts were set on any client, so a stalled dependency burned the
      /// whole function budget. Measured: PineconeConnectionError after 10s,
      /// and langchain retrying an unreachable OpenAI 7 times for ~105s.
      const pinecone = new Pinecone({
        apiKey: pineconeKey,
        /// Retry the transport, because the first connection to Pinecone from a
        /// cold runtime stalls and the SDK gives up before it completes.
        ///
        /// Measured over 8 consecutive calls from one process:
        ///   attempt 1   FAILED at 10702ms
        ///   attempt 2   FAILED at 10614ms
        ///   attempt 3       ok at   188ms
        ///   attempts 4-8    ok at  ~130ms
        ///
        /// Once a connection is warm the API answers in about a tenth of a
        /// second; it is only the first one that hangs. The SDK surfaces that
        /// as PineconeConnectionError "fetch failed", which reads like an
        /// outage and is not one - curl reached the same endpoint in 0.36s
        /// while node fetch was still stalling.
        ///
        /// Two retries with a short backoff turn that failure into a warm
        /// success. Errors are retried, HTTP responses are not: a 4xx or 5xx
        /// is a real answer and must reach the caller unchanged.
        fetchApi: async (input, init) => {
          let lastError;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              return await fetch(input, init);
            } catch (error) {
              lastError = error;
              if (attempt < 3) {
                await new Promise((r) => setTimeout(r, 300 * attempt));
              }
            }
          }
          throw lastError;
        },
      });

      const pineconeIndex = pinecone.Index(pineconeIndexName);

      log.step("pinecone.connect", { hybridSearchEnabled });
      /// confirms the index is actually reachable from this runtime, and
      /// whether the caller's namespace holds any vectors at all
      /// (logged only, so it runs alongside query expansion instead of before it)
      void pineconeIndex
        .describeIndexStats()
        .then((stats) =>
          log.step("pinecone.stats", {
            dimension: stats?.dimension,
            totalRecords: stats?.totalRecordCount,
            namespaceRecords: stats?.namespaces?.[userId]?.recordCount ?? 0,
            namespaceExists: !!stats?.namespaces?.[userId],
          })
        )
        .catch((err) => console.error("[rag] describeIndexStats failed:", err?.message));

      let vectorStore = null;
      if (!hybridSearchEnabled) {
        log.step("vectorstore.init");
        vectorStore = await PineconeStore.fromExistingIndex(
          new OpenAIEmbeddings({ apiKey: openaiKey, timeout: 20000, maxRetries: 2 }),
          { pineconeIndex, namespace: userId }
        );
      } else {
        log.step("vectorstore.skip", { reason: "hybrid-search-enabled" });
      }

      /// Custom Multi-Query Retriever with Scores
      /// Rewording the question into a few search queries is a small job: the
      /// mini model does it about 3x faster than gpt-4o, on every question.
      const llm = new ChatOpenAI({
        apiKey: openaiKey,
        model: process.env.RAG_QUERY_EXPANSION_MODEL?.trim() || "gpt-4o-mini",
        timeout: 25000,
        maxRetries: 2,
      });

      // Hub base: hwchase17/multi-query-retriever + intent-preservation for KB RAG
      const multiQueryPrompt = PromptTemplate.fromTemplate(
        MULTI_QUERY_PROMPT_TEMPLATE,
        { partialVariables: { chatHistory: JSON.stringify(messages) } }
      );

      // Generate query variations
      log.step("query-expansion.llm");
      const queryVariationsMsg = await llm.invoke(
        await multiQueryPrompt.format({
          question: userQuery,
          queryCount: 3,
        })
      );
      // ChatOpenAI returns an AIMessage; extract the string content
      const queryVariations =
        typeof queryVariationsMsg === "string"
          ? queryVariationsMsg
          : queryVariationsMsg?.content ?? "";

      // Extract queries from the response
      const extractQueries = (response) => {
        const questionsMatch = response.match(/<questions>(.*?)<\/questions>/s);
        if (questionsMatch) {
          const queries = questionsMatch[1]
            .trim()
            .split("\n")
            .map((q) => q.trim())
            .filter((q) => q.length > 0);

          // Always include the original query as the first query
          const uniqueQueries = [
            userQuery,
            ...queries.filter((q) => q !== userQuery),
          ];
          return uniqueQueries.slice(0, 10); // Limit to 3 queries max
        }
        return [userQuery]; // Fallback to original query
      };

      const queries = extractQueries(queryVariations);
      log.step("query-expansion.done", {
        variationsReturned: queries.length,
        usedFallback: queries.length === 1,
      });

      const rerankEnabled = !forceLlmFilter && isRerankEnabled();
      const CANDIDATE_K = hybridSearchEnabled
        ? getRerankCandidateLimit()
        : 20;
      const FINAL_K = rerankEnabled ? getRerankTopN() : 5;
      // When rerank is on, keep hybrid alpha fixed — no query-type routing.
      const orgHistoryQuery = !rerankEnabled && isOrgHistoryQuery(userQuery);
      const contactQuery = !rerankEnabled && isContactQuery(userQuery);
      const hybridAlpha =
        orgHistoryQuery || contactQuery ? 0.15 : getHybridAlpha();

      async function runHybridSearch(query, alpha, topK = CANDIDATE_K, extraFilter = null) {
        const [denseVector, sparseVector] = await Promise.all([
          createEmbedding(query),
          generateSparseQueryEmbedding(query),
        ]);
        const filter = { chatbotId: { $eq: chatbotId }, ...(extraFilter || {}) };
        const queryResponse = await hybridQuery(pineconeIndex, userId, {
          denseVector,
          sparseVector,
          topK,
          filter,
          alpha,
        });
        return (queryResponse.matches ?? []).map((match) => [
          {
            pageContent: match.metadata?.content ?? "",
            metadata: match.metadata ?? {},
          },
          match.score ?? 0,
        ]);
      }

      // Custom multi-query retrieval with scores
      const allResultsWithScores = [];

      // Search with each query variation
      let searchFailures = 0;
      /// All variations are searched at once (they used to run one after
      /// another); results are added in query order, as before.
      const perQueryResults = await Promise.all(queries.map(async (query, i) => {
        const searchStartedAt = Date.now();
        try {
          log.step(`search.${i}`, { query: query?.slice(0, 80), hybrid: hybridSearchEnabled });
          let results = [];

          if (hybridSearchEnabled) {
            results = await runHybridSearch(query, hybridAlpha);
          } else {
            results = await vectorStore.similaritySearchWithScore(
              query,
              CANDIDATE_K,
              {
                chatbotId: chatbotId,
              }
            );
          }

          log.step(`search.${i}.done`, {
            matches: results.length,
            ms: Date.now() - searchStartedAt,
            topScore: results[0]?.[1],
            hybrid: hybridSearchEnabled,
          });

          return results.map(([doc, score]) => [doc, score, query]);
        } catch (error) {
          /// one failed variation should not sink the request, but it must be
          /// visible - a silent catch here is why this looked like "no data"
          searchFailures++;
          console.error(
            `[rag] search.${i} failed after ${Date.now() - searchStartedAt}ms for "${query?.slice(0, 80)}":`,
            error?.name,
            "-",
            error?.message,
            error?.cause ? `| cause: ${error.cause?.message ?? error.cause}` : ""
          );
          return [];
        }
      }));
      for (const r of perQueryResults) allResultsWithScores.push(...r);

      /// Bots trained before hybrid search was switched on only have vectors in
      /// the old dense index; the hybrid index holds nothing for them, so every
      /// question came back empty. When hybrid finds nothing for this bot,
      /// search the old index the same way the non-hybrid path does.
      const legacyIndexName =
        process.env.PINECONE_LEGACY_INDEX?.trim() ||
        process.env.NEXT_PUBLIC_PINECONE_INDEX?.trim();
      if (
        hybridSearchEnabled &&
        allResultsWithScores.length === 0 &&
        legacyIndexName &&
        legacyIndexName !== pineconeIndexName
      ) {
        try {
          log.step("search.legacy-index", { index: legacyIndexName });
          const legacyStore = await PineconeStore.fromExistingIndex(
            new OpenAIEmbeddings({ apiKey: openaiKey, timeout: 20000, maxRetries: 2 }),
            { pineconeIndex: pinecone.Index(legacyIndexName), namespace: userId }
          );
          const legacyResults = await Promise.all(
            queries.map((query) =>
              legacyStore
                .similaritySearchWithScore(query, 20, { chatbotId: chatbotId })
                .then((results) => results.map(([doc, score]) => [doc, score, query]))
            )
          );
          for (const r of legacyResults) allResultsWithScores.push(...r);
          log.step("search.legacy-index.done", { matches: allResultsWithScores.length });
        } catch (error) {
          console.error("[rag] legacy-index search failed:", error?.message);
        }
      }

      if (hybridSearchEnabled && orgHistoryQuery) {
        try {
          log.step("search.org-history-sparse", { alpha: 0 });
          const sparseResults = await runHybridSearch(
            orgHistorySparseQuery(userQuery),
            0
          );
          sparseResults.forEach(([doc, score]) => {
            allResultsWithScores.push([doc, score, userQuery]);
          });
        } catch (error) {
          console.error("[rag] org-history sparse search failed:", error?.message);
        }
      }

      if (hybridSearchEnabled && contactQuery) {
        try {
          log.step("search.contact-sparse", { alpha: 0 });
          const sparseResults = await runHybridSearch(
            contactSparseQuery(userQuery),
            0
          );
          sparseResults.forEach(([doc, score]) => {
            allResultsWithScores.push([doc, score, userQuery]);
          });
        } catch (error) {
          console.error("[rag] contact sparse search failed:", error?.message);
        }
      }

      /// Site facts (phones/emails/etc.) are short vectors and lose to long page
      /// chunks in hybrid top-K. Always merge a dedicated site_fact pool so
      /// rerank can choose them — general, no contact-query routing.
      if (hybridSearchEnabled) {
        try {
          const SITE_FACT_K = 15;
          log.step("search.site-facts", { topK: SITE_FACT_K });
          const factResults = await runHybridSearch(
            userQuery,
            hybridAlpha,
            SITE_FACT_K,
            { chunk_type: { $eq: "site_fact" } }
          );
          factResults.forEach(([doc, score]) => {
            allResultsWithScores.push([doc, score, userQuery]);
          });
          log.step("search.site-facts.done", { matches: factResults.length });
        } catch (error) {
          console.error("[rag] site-fact search failed:", error?.message);
        }
      }

      /// Document bibliographic facts (paper ID / journal / authors) — same
      /// pattern as site_fact so identity queries are not drowned by References.
      if (hybridSearchEnabled) {
        try {
          const DOC_FACT_K = 12;
          log.step("search.doc-facts", { topK: DOC_FACT_K });
          const docFactResults = await runHybridSearch(
            userQuery,
            hybridAlpha,
            DOC_FACT_K,
            { chunk_type: { $eq: "doc_fact" } }
          );
          docFactResults.forEach(([doc, score]) => {
            const content =
              doc?.metadata?.content || doc?.pageContent || "";
            if (!isUsableDocFactContent(content)) return;
            allResultsWithScores.push([doc, score, userQuery]);
          });
          log.step("search.doc-facts.done", {
            matches: docFactResults.length,
            usable: docFactResults.filter(
              ([doc]) =>
                isUsableDocFactContent(
                  doc?.metadata?.content || doc?.pageContent || ""
                )
            ).length,
          });
        } catch (error) {
          console.error("[rag] doc-fact search failed:", error?.message);
        }
      }

      const bibliographicQuery = isBibliographicQuery(userQuery);
      const acknowledgementQuery = isAcknowledgementQuery(userQuery);
      const orgReportsQuery = isOrgReportsQuery(userQuery);
      const orgEscalationQuery = isOrgEscalationQuery(userQuery);
      const relationEdgeQuery = isRelationEdgeQuery(userQuery);

      log.step("search.all-done", {
        queries: queries.length,
        failures: searchFailures,
        rawMatches: allResultsWithScores.length,
        bibliographicQuery,
        acknowledgementQuery,
        orgReportsQuery,
        orgEscalationQuery,
        relationEdgeQuery,
      });

      // Remove duplicates and sort by score
      const uniqueResults = new Map();
      let droppedBadDocFacts = 0;
      allResultsWithScores.forEach(([doc, score, sourceQuery]) => {
        const content = doc.metadata?.content || doc.pageContent || "";
        if (
          doc?.metadata?.chunk_type === "doc_fact" &&
          !isUsableDocFactContent(content)
        ) {
          droppedBadDocFacts += 1;
          return;
        }
        // Create a unique key based on content and source
        const contentKey =
          content +
          (doc.metadata.source || "") +
          (doc.metadata.filename || "");

        if (
          !uniqueResults.has(contentKey) ||
          uniqueResults.get(contentKey)[1] < score
        ) {
          uniqueResults.set(contentKey, [doc, score, sourceQuery]);
        }
      });
      if (droppedBadDocFacts > 0) {
        log.step("rank.drop-bad-doc-facts", { dropped: droppedBadDocFacts });
      }

      // Keep a wide candidate set. Prefer raw hybrid scores when rerank is on;
      // legacy boosts only apply when rerank is disabled.
      // Site-fact / doc-fact vectors score lower than long page chunks — reserve
      // slots so they reach the reranker instead of being sliced away.
      const rankedUnique = Array.from(uniqueResults.values())
        .map(([doc, rawScore]) => {
          const chunkType = doc?.metadata?.chunk_type;
          const sectionRole = String(doc?.metadata?.section_role || "");
          const isSiteFact = chunkType === "site_fact";
          const isDocFact = chunkType === "doc_fact";
          const isReferences = sectionRole === "references";
          const contentStr = String(
            doc?.metadata?.content || doc?.pageContent || ""
          );
          const headingPath = String(doc?.metadata?.heading_path || "");
          const isAcknowledgement =
            sectionRole === "acknowledgement" ||
            /\bACKNOWLEDG\w*\b/i.test(headingPath) ||
            /\bACKNOWLEDG\w*\b|sincere gratitude|valuable guidance|project guide|supervised by/i.test(
              contentStr
            );
          const isAckFact =
            isDocFact &&
            /\bProject guide\b|\bAdvisor\b|\bHead of Department\b|\bAcknowledged\b|\backnowledg/i.test(
              contentStr
            );
          const isOrgReportFact =
            isDocFact &&
            (/\bReports to\b/i.test(contentStr) ||
              doc?.metadata?.fact_type === "org_report");
          const isOrgEscalationFact =
            isDocFact &&
            (/\bEscalates to\b/i.test(contentStr) ||
              doc?.metadata?.fact_type === "org_escalation");
          const isRelationEdgeFact =
            isDocFact &&
            (doc?.metadata?.fact_type === "relation_edge" ||
              /\bRelation:\b/i.test(contentStr) ||
              /\b(?:flows to|depends on|is part of|next step is|calls)\b/i.test(
                contentStr
              ));
          const isOrgHierarchyChunk =
            /\bOrganizational\s+Hierarchy\b|\breporting structure\b/i.test(
              contentStr + " " + headingPath
            ) && !/\bmust escalate\b|\bEscalation Rule\b/i.test(contentStr);
          const isEscalationRuleChunk =
            /\bEscalation Rule\b|\bmust escalate\b/i.test(contentStr);

          let sortScore = rerankEnabled
            ? rawScore
            : boostedRetrievalScore(userQuery, doc, rawScore);
          if (bibliographicQuery) {
            if (isDocFact) sortScore += 8;
            if (isReferences) sortScore -= 5;
          }
          if (acknowledgementQuery) {
            if (isAcknowledgement || isAckFact) sortScore += 12;
            if (isReferences) sortScore -= 4;
            if (sectionRole === "abstract") sortScore -= 3;
          }
          if (orgReportsQuery) {
            if (isOrgReportFact) sortScore += 16;
            if (isOrgHierarchyChunk && !isOrgReportFact) sortScore += 2;
            if (isEscalationRuleChunk || isOrgEscalationFact) sortScore -= 6;
            if (isAcknowledgement || isAckFact) sortScore -= 10;
          }
          if (orgEscalationQuery) {
            if (isOrgEscalationFact || isEscalationRuleChunk) sortScore += 14;
            if (isOrgReportFact) sortScore -= 2;
          }
          if (relationEdgeQuery) {
            if (isRelationEdgeFact) sortScore += 14;
            if (isOrgReportFact || isOrgEscalationFact) sortScore += 4;
          }
          return {
            doc,
            rawScore,
            sortScore,
            isSiteFact,
            isDocFact,
            isAcknowledgement: isAcknowledgement || isAckFact,
            isOrgReportFact,
            isOrgEscalationFact,
            isRelationEdgeFact,
            isOrgHierarchyChunk,
          };
        })
        .sort((a, b) => b.sortScore - a.sortScore);

      const SITE_FACT_RESERVE = 15;
      const DOC_FACT_RESERVE = 10;
      const ACK_RESERVE = acknowledgementQuery ? 8 : 0;
      const ORG_RESERVE =
        orgReportsQuery || orgEscalationQuery || relationEdgeQuery ? 10 : 0;
      const siteFactCandidates = rankedUnique
        .filter((r) => r.isSiteFact)
        .slice(0, SITE_FACT_RESERVE);
      const docFactCandidates = rankedUnique
        .filter((r) => r.isDocFact)
        .slice(0, DOC_FACT_RESERVE);
      const ackCandidates = rankedUnique
        .filter((r) => r.isAcknowledgement)
        .slice(0, ACK_RESERVE);
      const orgCandidates = rankedUnique
        .filter(
          (r) =>
            (orgReportsQuery && r.isOrgReportFact) ||
            (orgEscalationQuery &&
              (r.isOrgEscalationFact ||
                /\bEscalation Rule\b|\bmust escalate\b/i.test(
                  String(r.doc?.metadata?.content || "")
                ))) ||
            (relationEdgeQuery && r.isRelationEdgeFact)
        )
        .slice(0, ORG_RESERVE);
      const reserved = [
        ...orgCandidates,
        ...ackCandidates,
        ...docFactCandidates,
        ...siteFactCandidates,
      ];
      const pageCandidates = rankedUnique
        .filter(
          (r) => !r.isSiteFact && !r.isDocFact && !r.isAcknowledgement
        )
        .slice(0, Math.max(1, CANDIDATE_K - reserved.length));
      const retrievedDocsWithScores = [...pageCandidates, ...reserved];

      /// extract only needed field from the retrieved documents with scores
      let similaritySearch = retrievedDocsWithScores
        .filter(({ doc }) => {
          if (doc?.metadata?.chunk_type !== "doc_fact") return true;
          return isUsableDocFactContent(
            doc.metadata?.content || doc.pageContent || ""
          );
        })
        .map(({ doc, rawScore }) => {
        let content = doc.metadata.content || "";
        /// if the meta data has image link add it as the reference in similaritysearch
        if (doc?.metadata?.image_path) {
          content += `<img src=${doc.metadata.image_path} />`;
        }

        let source = "";
        if (doc?.metadata?.source) {
          source = doc.metadata.source;
        }

        let filename = "";
        if (doc?.metadata?.filename) {
          filename = doc.metadata.filename;
        } 

        let source_url = "";
        if (doc?.metadata?.source_url || doc?.metadata?.link) {
          source_url = doc.metadata.source_url || doc.metadata.link;
        }

        let dimensions = {};
        if (doc?.metadata?.dimensions) {
          dimensions = JSON.stringify(doc.metadata.dimensions);
        }

        const image_path = doc?.metadata?.image_path || "";

        return {
          content,
          source,
          filename,
          score: rawScore,
          source_url,
          dimensions,
          image_path,
          chunk_type: doc?.metadata?.chunk_type || "",
          fact_type: doc?.metadata?.fact_type || "",
          section_role: doc?.metadata?.section_role || "",
          heading_path: doc?.metadata?.heading_path || "",
          element_type: doc?.metadata?.element_type || doc?.metadata?.type || "",
        };
      });

      log.step("rank.done", {
        uniqueMatches: uniqueResults.size,
        kept: similaritySearch.length,
        candidateK: CANDIDATE_K,
        topScore: similaritySearch[0]?.score,
        emptyContent: similaritySearch.filter((c) => !c.content?.trim()).length,
        rerankEnabled,
      });

      // --- Cross-encoder rerank (preferred) or legacy LLM filter ---
      const unfiltered = similaritySearch;

      if (rerankEnabled && similaritySearch.length > 0) {
        log.step("rerank.start", {
          chunksIn: similaritySearch.length,
          topN: FINAL_K,
        });
        try {
          const reranked = await rerankDocuments({
            query: userQuery,
            documents: similaritySearch,
            topN: FINAL_K,
          });
          similaritySearch = reranked;
          log.step("rerank.done", {
            chunks: similaritySearch.length,
            topScore: similaritySearch[0]?.score,
            topPreview: String(similaritySearch[0]?.content || "")
              .replace(/\s+/g, " ")
              .slice(0, 120),
          });
        } catch (rerankError) {
          console.error(
            "[rag] rerank failed, falling back to hybrid top-K:",
            rerankError?.message || rerankError
          );
          similaritySearch = unfiltered.slice(0, FINAL_K);
          log.step("rerank.fallback", {
            chunks: similaritySearch.length,
            reason: rerankError?.message || "unknown",
          });
        }
      } else {
      log.step("relevance-filter.llm", { chunksIn: similaritySearch.length });
      try {
        const maxChunkChars = 1500;
        const chunksList = similaritySearch
          .map((c, i) => {
            const truncated = c.content
              ? c.content.slice(0, maxChunkChars)
              : "";
            return `${i}: ${truncated.replace(/\n+/g, " ")}`;
          })
          .join("\n\n");

        const systemPrompt = contactQuery
          ? 'You help select passages for a retrieval-augmented answer about contact details. Prefer keeping passages with WhatsApp, phone, email, address, opening hours, or location. Drop licensing, membership upsell, history-only lines, and unrelated service marketing when the question asks for contact info. Return a JSON object with a single key "keep" whose value is a list of integer indices, in original order. Do not return any other text.'
          : orgHistoryQuery
          ? 'You help select passages for a retrieval-augmented answer about an organization or publisher. Prefer keeping passages that mention years of experience, founding, history, readers, reviewers, mission, or company background. Drop passages about specific diseases, medical treatments, symptoms, or clinical articles when the question is about the organization itself. Return a JSON object with a single key "keep" whose value is a list of integer indices, in original order. Do not return any other text.'
          : 'You help select passages for a retrieval-augmented answer. Prefer keeping useful context over dropping it. A passage should be kept if it might contain facts, names, numbers, steps, definitions, or background that could help answer the question — even if it is only partly on topic. Drop a passage only when it is clearly about a different subject. Return a JSON object with a single key "keep" whose value is a list of integer indices, in original order. Do not return any other text.';

        const userPrompt = `Original question: ${userQuery}\n\nChunks:\n${chunksList}\n\nSelect up to ${FINAL_K} indices to keep. When in doubt, keep the passage. If several are useful, prefer the earlier indices. Never return an empty list. Only return valid JSON, for example: {"keep": [0,1,2,3,4]}`;

        const filterResp = await openai.chat.completions.create({
          model: process.env.NEXT_PUBLIC_OPENAI_MODEL || "gpt-4o",
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          temperature: 0,
          max_tokens: 500,
        });

        const raw =
          filterResp && filterResp.choices && filterResp.choices[0]?.message
            ? filterResp.choices[0].message.content
            : null;

        if (raw) {
          try {
            const jsonStart = raw.search(/[\{\[]/);
            if (jsonStart !== -1) {
              const parsed = JSON.parse(raw.slice(jsonStart));
              if (parsed && Array.isArray(parsed.keep)) {
                const keepSet = new Set(
                  parsed.keep
                    .map((n) => Number(n))
                    .filter((n) => Number.isInteger(n) && n >= 0 && n < unfiltered.length)
                );
                const filtered = unfiltered.filter((_, i) => keepSet.has(i));
                similaritySearch = mergeToFinalK(filtered, unfiltered, FINAL_K);
              } else {
                console.warn("OpenAI filter returned unexpected JSON, skipping filter.", parsed);
                similaritySearch = unfiltered.slice(0, FINAL_K);
              }
            } else {
              console.warn("No JSON found in OpenAI filter response, skipping filter.", raw);
              similaritySearch = unfiltered.slice(0, FINAL_K);
            }
          } catch (parseErr) {
            console.warn("Failed to parse OpenAI filter response, skipping filter.", parseErr, raw);
            similaritySearch = unfiltered.slice(0, FINAL_K);
          }
        } else {
          console.warn("Empty response from OpenAI filter, returning unfiltered results.");
          similaritySearch = unfiltered.slice(0, FINAL_K);
        }
      } catch (filterError) {
        console.error("Error while filtering chunks with OpenAI, returning unfiltered results:", filterError);
        similaritySearch = unfiltered.slice(0, FINAL_K);
      }
      }

      if (similaritySearch.length > FINAL_K) {
        similaritySearch = similaritySearch.slice(0, FINAL_K);
      }

      /// Bibliographic questions must keep at least one doc_fact in context when
      /// available — rerank can still prefer a References citation otherwise.
      if (bibliographicQuery) {
        const hasDocFact = similaritySearch.some(
          (c) => c?.chunk_type === "doc_fact"
        );
        if (!hasDocFact) {
          const inject = unfiltered
            .filter(
              (c) =>
                c?.chunk_type === "doc_fact" &&
                isUsableDocFactContent(c?.content || "")
            )
            .slice(0, 3);
          if (inject.length) {
            similaritySearch = [...inject, ...similaritySearch].slice(
              0,
              FINAL_K
            );
            log.step("doc-facts.inject", { injected: inject.length });
          }
        }
      }

      /// Acknowledgement / project-guide questions: keep ack section or guide fact
      /// ahead of abstract/title when rerank drifts to front-matter.
      if (acknowledgementQuery) {
        const hasAck = similaritySearch.some(
          (c) =>
            c?.section_role === "acknowledgement" ||
            /\bProject guide\b|\bSupervisor\b|\bAdvisor\b|\bHead of Department\b|\bACKNOWLEDG\w*\b|sincere gratitude|valuable guidance/i.test(
              c?.content || ""
            ) ||
            /\bACKNOWLEDG\w*\b/i.test(c?.heading_path || "")
        );
        if (!hasAck) {
          const inject = unfiltered
            .filter(
              (c) =>
                c?.section_role === "acknowledgement" ||
                /\bProject guide\b|\bSupervisor\b|\bAdvisor\b|\bHead of Department\b|\bACKNOWLEDG\w*\b|sincere gratitude|valuable guidance/i.test(
                  c?.content || ""
                ) ||
                /\bACKNOWLEDG\w*\b/i.test(c?.heading_path || "")
            )
            .slice(0, 3);
          if (inject.length) {
            similaritySearch = [...inject, ...similaritySearch].slice(
              0,
              FINAL_K
            );
            log.step("acknowledgement.inject", { injected: inject.length });
          }
        }
      }

      /// Org reports-to: only real Reports-to / org_report facts — never hierarchy blurbs alone.
      if (orgReportsQuery) {
        const hasReport = similaritySearch.some(
          (c) =>
            /\bReports to\b/i.test(c?.content || "") ||
            c?.fact_type === "org_report"
        );
        if (!hasReport) {
          const inject = unfiltered
            .filter(
              (c) =>
                /\bReports to\b/i.test(c?.content || "") ||
                c?.fact_type === "org_report"
            )
            .slice(0, 4);
          if (inject.length) {
            similaritySearch = [...inject, ...similaritySearch].slice(
              0,
              FINAL_K
            );
            log.step("org-report.inject", { injected: inject.length });
          }
        }
      }

      if (orgEscalationQuery) {
        const hasEsc = similaritySearch.some(
          (c) =>
            /\bEscalates to\b|\bEscalation Rule\b|\bmust escalate\b/i.test(
              c?.content || ""
            ) || c?.fact_type === "org_escalation"
        );
        if (!hasEsc) {
          const inject = unfiltered
            .filter(
              (c) =>
                /\bEscalates to\b|\bEscalation Rule\b|\bmust escalate\b/i.test(
                  c?.content || ""
                ) || c?.fact_type === "org_escalation"
            )
            .slice(0, 3);
          if (inject.length) {
            similaritySearch = [...inject, ...similaritySearch].slice(
              0,
              FINAL_K
            );
            log.step("org-escalation.inject", { injected: inject.length });
          }
        }
      }

      /// Phase 2: open relation edges (flows/depends/architecture).
      if (relationEdgeQuery) {
        const hasEdge = similaritySearch.some(
          (c) =>
            c?.fact_type === "relation_edge" ||
            /\bRelation:\b|\b(?:flows to|depends on|is part of|next step is)\b/i.test(
              c?.content || ""
            )
        );
        if (!hasEdge) {
          const inject = unfiltered
            .filter(
              (c) =>
                c?.fact_type === "relation_edge" ||
                /\bRelation:\b|\b(?:flows to|depends on|is part of|next step is)\b/i.test(
                  c?.content || ""
                )
            )
            .slice(0, 4);
          if (inject.length) {
            similaritySearch = [...inject, ...similaritySearch].slice(
              0,
              FINAL_K
            );
            log.step("relation-edge.inject", { injected: inject.length });
          }
        }
      }

      log.step("respond", {
        chunks: similaritySearch.length,
        candidates: unfiltered.length,
        totalMs: log.elapsed(),
      });
      /// an empty context here is why the model replies "I couldn't retrieve
      /// information about X" - make that case obvious in the logs
      if (similaritySearch.length === 0) {
        console.error(
          `[rag] returning EMPTY context for chatbotId=${chatbotId} query="${userQuery?.slice(0, 80)}"`
        );
      }
      return res.status(200).send(similaritySearch);
    } catch (error) {
      /// report which phase died and the real cause, instead of rethrowing a
      /// generic message that produced an opaque 500 html page
      log.fail(error);
      return res.status(500).json({
        error: "similarity search failed",
        phase: log.phase,
        name: error?.name,
        message: error?.message,
        cause: error?.cause?.message ?? String(error?.cause ?? ""),
        elapsedMs: log.elapsed(),
      });
    }
  } else {
    /// deleting the chatbot data from pinecone
    /// parse the request object
    const body = JSON.parse(req.body);
    const chatbotId = body?.chatbotId;
    const userId = body?.userId;

    /// fetch the IDs and user namespace from the DB
    const db = (await clientPromise).db();
    const collection = db.collection("chatbots-data");
    const userChatbots = db.collection("user-chatbots");
    const userChatbotSettings = db.collection("chatbot-settings");
    const cursor = collection.find({ chatbotId: chatbotId });

    let vectorId = [];
    let namespace = "";
    for await (const doc of cursor) {
      /// get the vector id's of website crawling list
      if (Array.isArray(doc.content)) {
        doc.content.forEach((content) => {
          vectorId.push(content.dataID);
        });
      } else {
        vectorId.push(doc.dataID);
      }
      namespace = userId;
    }

    /// close the cursor
    await cursor.close();

    /// No OpenAI assistant object to delete — Responses API is stateless
    /// (chatbot config lives only in MongoDB)

    vectorId = [].concat(...vectorId);
    invalidateRetrievalCache(chatbotId);
    /// delete the vectors
    await collection.deleteMany({ chatbotId: chatbotId });
    /// delete the chatbot
    await userChatbots.deleteOne({ chatbotId: chatbotId });
    /// delete chatbot settings
    await userChatbotSettings.deleteOne({ chatbotId: chatbotId });

    //delete the whatsapp details collection record against chatbotId
    const whatsappDetails = db.collection("whatsappbot_details"); //whatsappbot_details
    await whatsappDetails.deleteOne({ chatbotId: chatbotId });

    //delete the telegram details collection's record against chatbotId
    const telegramDetails = db.collection("telegram-bot"); //whatsappbot_details
    await telegramDetails.deleteOne({ chatbotId: chatbotId });

    /// deleting the chunks to avoid  Request Header Fields Too Large error
    const deleteBatchSize = 250;
    for (let i = 0; i <= vectorId.length; i += deleteBatchSize) {
      const deleteBatch = vectorId.slice(i, i + deleteBatchSize);
      deletevectors(deleteBatch, namespace);
    }
    return res.status(200).send({ text: "Deleted successfully" });
  }
}
