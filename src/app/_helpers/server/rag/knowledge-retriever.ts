/**
 * Server wiring for the hybrid retriever: real OpenAI, Pinecone and rerank
 * clients, settings from the environment, and the question-type rules from
 * doc-facts. /api/pinecone calls searchKnowledgeBase().
 */
import { Pinecone, type Index, type RecordMetadata } from "@pinecone-database/pinecone";
import { OpenAI } from "openai";
import {
  getHybridAlpha,
  getPineconeApiKey,
  getRerankModelName,
  isRerankEnabled,
} from "../hybrid-config";
import { hybridQuery } from "../hybrid-search";
import { generateSparseQueryEmbedding } from "../sparse-embeddings";
import { rerankDocuments } from "../rerank";
import {
  isAcknowledgementQuery,
  isBibliographicQuery,
  isOrgEscalationQuery,
  isOrgReportsQuery,
  isRelationEdgeQuery,
  isUsableDocFactContent,
} from "../doc-facts";
import { MULTI_QUERY_PROMPT_TEMPLATE } from "../multi-query-prompt";
import { parseQueryVariations, type IntentRule, type KnowledgeChunk, type Match } from "./fusion";
import {
  DEFAULT_RETRIEVER_CONFIG,
  retrieveKnowledge,
  type RetrievalResult,
  type RetrieverConfig,
  type RetrieverDeps,
} from "./hybrid-retriever";

/** Must match the model the index was built with (see ingest-vectors.ts). */
const EMBEDDING_MODEL = "text-embedding-ada-002";

function envNumber(name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return raw === "1" || raw === "true" || raw === "yes";
}

export function retrieverConfigFromEnv(): RetrieverConfig {
  const d = DEFAULT_RETRIEVER_CONFIG;
  return {
    fusion: process.env.RAG_FUSION?.trim().toLowerCase() === "convex" ? "convex" : "rrf",
    alpha: getHybridAlpha(),
    candidateK: envNumber("RAG_CANDIDATE_K", d.candidateK, 1, 100),
    siteFactK: envNumber("RAG_SITE_FACT_K", d.siteFactK, 0, 50),
    docFactK: envNumber("RAG_DOC_FACT_K", d.docFactK, 0, 50),
    // bge-reranker-v2-m3 accepts at most 100 documents.
    poolSize: envNumber("RERANK_CANDIDATES", d.poolSize, 1, 100),
    finalK: envNumber("RERANK_TOP_N", d.finalK, 1, 20),
    rerank: isRerankEnabled(),
    rerankTimeoutMs: envNumber("RAG_RERANK_TIMEOUT_MS", d.rerankTimeoutMs, 100, 30_000),
    expansion: envFlag("RAG_QUERY_EXPANSION", d.expansion),
    expansionTimeoutMs: envNumber("RAG_QUERY_EXPANSION_TIMEOUT_MS", d.expansionTimeoutMs, 100, 30_000),
    maxExpandedQueries: envNumber("RAG_QUERY_EXPANSION_COUNT", d.maxExpandedQueries, 0, 5),
    cacheTtlMs: envNumber("RAG_CACHE_TTL_MS", d.cacheTtlMs, 0, 3_600_000),
  };
}

let pinecone: Pinecone | null = null;
let openai: OpenAI | null = null;

function pineconeClient(): Pinecone {
  if (!pinecone) {
    pinecone = new Pinecone({
      apiKey: getPineconeApiKey(),
      // The first connection from a cold runtime can stall for ~10s and then
      // fail; a retry lands on a warm connection (measured in pinecone.js).
      // Only transport errors are retried; HTTP responses pass through.
      fetchApi: async (input: any, init: any) => {
        let lastError: unknown;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            return await fetch(input, init);
          } catch (error) {
            lastError = error;
            if (attempt < 3) await new Promise((r) => setTimeout(r, 300 * attempt));
          }
        }
        throw lastError;
      },
    });
  }
  return pinecone;
}

function openaiClient(): OpenAI {
  if (!openai) {
    openai = new OpenAI({
      apiKey: process.env.NEXT_PUBLIC_OPENAI_KEY?.trim(),
      timeout: 15_000,
      maxRetries: 1,
    });
  }
  return openai;
}

function hybridIndexName(): string {
  const name = process.env.NEXT_PUBLIC_PINECONE_HYBRID_INDEX?.trim();
  if (!name) throw new Error("NEXT_PUBLIC_PINECONE_HYBRID_INDEX is not configured");
  return name;
}

function legacyIndexName(): string | null {
  const name =
    process.env.PINECONE_LEGACY_INDEX?.trim() || process.env.NEXT_PUBLIC_PINECONE_INDEX?.trim() || "";
  return name && name !== hybridIndexName() ? name : null;
}

function matchesOf(response: { matches?: Array<{ id?: string; score?: number; metadata?: any }> }): Match[] {
  return (response.matches ?? []).map((m) => ({ id: m.id, score: m.score, metadata: m.metadata ?? {} }));
}

const has = (re: RegExp) => (c: KnowledgeChunk) => re.test(c.content);

/** Question types whose key chunks must survive reranking (ported from pinecone.js). */
export const INTENT_RULES: IntentRule[] = [
  {
    name: "bibliographic",
    matchesQuery: isBibliographicQuery,
    matchesChunk: (c) => c.chunk_type === "doc_fact" && isUsableDocFactContent(c.content),
    max: 3,
  },
  {
    name: "acknowledgement",
    matchesQuery: isAcknowledgementQuery,
    matchesChunk: (c) =>
      c.section_role === "acknowledgement" ||
      /\bACKNOWLEDG\w*\b/i.test(c.heading_path) ||
      has(/\bProject guide\b|\bSupervisor\b|\bAdvisor\b|\bHead of Department\b|\bACKNOWLEDG\w*\b|sincere gratitude|valuable guidance/i)(c),
    max: 3,
  },
  {
    name: "org-reports",
    matchesQuery: isOrgReportsQuery,
    matchesChunk: (c) => c.fact_type === "org_report" || has(/\bReports to\b/i)(c),
    max: 4,
  },
  {
    name: "org-escalation",
    matchesQuery: isOrgEscalationQuery,
    matchesChunk: (c) =>
      c.fact_type === "org_escalation" || has(/\bEscalates to\b|\bEscalation Rule\b|\bmust escalate\b/i)(c),
    max: 3,
  },
  {
    name: "relation-edge",
    matchesQuery: isRelationEdgeQuery,
    matchesChunk: (c) =>
      c.fact_type === "relation_edge" ||
      has(/\bRelation:\b|\b(?:flows to|depends on|is part of|next step is)\b/i)(c),
    max: 4,
  },
];

export function buildRetrieverDeps(log?: RetrieverDeps["log"]): RetrieverDeps {
  const hybridIndex: Index<RecordMetadata> = pineconeClient().index(hybridIndexName());
  const legacyName = legacyIndexName();
  const legacyIndex = legacyName ? pineconeClient().index(legacyName) : null;

  return {
    log,
    intents: INTENT_RULES,
    keepMatch: (m) =>
      m.metadata?.chunk_type !== "doc_fact" || isUsableDocFactContent(String(m.metadata?.content ?? "")),
    embedDense: async (text) => {
      const r = await openaiClient().embeddings.create({ model: EMBEDDING_MODEL, input: text });
      return r.data[0].embedding;
    },
    embedSparse: (text) => generateSparseQueryEmbedding(text),
    queryHybrid: async ({ namespace, dense, sparse, alpha, topK, filter }) =>
      matchesOf(
        await hybridQuery(hybridIndex, namespace, {
          denseVector: dense,
          sparseVector: sparse,
          alpha,
          topK,
          filter,
        })
      ),
    queryLegacyDense: legacyIndex
      ? async ({ namespace, dense, topK, filter }) =>
          matchesOf(
            await legacyIndex.namespace(namespace).query({ vector: dense, topK, filter, includeMetadata: true })
          )
      : undefined,
    rerank: async (query, docs, topN) =>
      (await rerankDocuments({
        query,
        documents: docs,
        topN,
        model: getRerankModelName(),
        // The retriever applies its own time budget on top of this.
        timeoutMs: 10_000,
      })) as KnowledgeChunk[],
    expandQuery: async (query, history) => {
      const prompt = MULTI_QUERY_PROMPT_TEMPLATE.replace("{queryCount}", "3")
        .replace("{chatHistory}", JSON.stringify(history ?? []))
        .replace("{question}", query);
      const r = await openaiClient().chat.completions.create({
        model: process.env.RAG_QUERY_EXPANSION_MODEL?.trim() || "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        max_tokens: 200,
      });
      return parseQueryVariations(r.choices[0]?.message?.content ?? "", query, 3);
    },
  };
}

export async function searchKnowledgeBase(
  input: { query: string; chatbotId: string; namespace: string; history?: unknown },
  options: { log?: RetrieverDeps["log"]; config?: Partial<RetrieverConfig> } = {}
): Promise<RetrievalResult> {
  return retrieveKnowledge(input, buildRetrieverDeps(options.log), {
    ...retrieverConfigFromEnv(),
    ...(options.config ?? {}),
  });
}
