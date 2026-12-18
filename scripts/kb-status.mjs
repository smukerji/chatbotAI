/**
 * Knowledge-base health: which bots are fully indexed for hybrid search.
 * Read-only (describe, list, fetch); writes nothing.
 *
 * Without KB_NAMESPACE: per-namespace record counts in the hybrid and legacy
 * indexes. A namespace with records only in the legacy index belongs to bots
 * trained before hybrid search; their questions take the slower dense-only
 * fallback until `npm run hybrid:backfill` re-indexes them.
 *
 * With KB_NAMESPACE=<userId>: per-bot detail for that namespace: chunk count,
 * chunk types, and whether every vector carries sparse values.
 *
 * Usage:
 *   node --env-file=.env.local scripts/kb-status.mjs
 *   KB_NAMESPACE=<userId> node --env-file=.env.local scripts/kb-status.mjs
 */
import { Pinecone } from "@pinecone-database/pinecone";

const apiKey = process.env.NEXT_PUBLIC_PINECONE_KEY?.trim();
const hybridName = process.env.NEXT_PUBLIC_PINECONE_HYBRID_INDEX?.trim();
const legacyName =
  process.env.PINECONE_LEGACY_INDEX?.trim() || process.env.NEXT_PUBLIC_PINECONE_INDEX?.trim();
if (!apiKey || !hybridName) {
  console.error("Set NEXT_PUBLIC_PINECONE_KEY and NEXT_PUBLIC_PINECONE_HYBRID_INDEX");
  process.exit(1);
}

const pc = new Pinecone({ apiKey });
const hybrid = pc.index(hybridName);
const namespace = process.env.KB_NAMESPACE?.trim();

if (!namespace) {
  const [h, l] = await Promise.all([
    hybrid.describeIndexStats(),
    legacyName && legacyName !== hybridName ? pc.index(legacyName).describeIndexStats() : null,
  ]);
  const names = new Set([...Object.keys(h.namespaces ?? {}), ...Object.keys(l?.namespaces ?? {})]);
  const rows = [...names].map((ns) => {
    const inHybrid = h.namespaces?.[ns]?.recordCount ?? 0;
    const inLegacy = l?.namespaces?.[ns]?.recordCount ?? 0;
    return {
      namespace: ns,
      hybrid: inHybrid,
      legacy: inLegacy,
      status: inHybrid === 0 ? "legacy only: backfill" : inLegacy > inHybrid ? "partial: check bots" : "ok",
    };
  });
  rows.sort((a, b) => (a.status === b.status ? b.legacy - a.legacy : a.status.localeCompare(b.status)));
  console.log(`hybrid index ${hybridName}: ${h.totalRecordCount} records; legacy ${legacyName ?? "-"}: ${l?.totalRecordCount ?? "-"}`);
  console.table(rows);
  console.log("Per-bot detail: KB_NAMESPACE=<namespace> node --env-file=.env.local scripts/kb-status.mjs");
  process.exit(0);
}

const bots = new Map();
let token;
do {
  const page = await hybrid.namespace(namespace).listPaginated({ limit: 100, paginationToken: token });
  const ids = (page.vectors ?? []).map((v) => v.id);
  if (ids.length) {
    const { records } = await hybrid.namespace(namespace).fetch(ids);
    for (const r of Object.values(records ?? {})) {
      const id = String(r.metadata?.chatbotId ?? "(none)");
      const b = bots.get(id) ?? { chunks: 0, withSparse: 0, emptyContent: 0, types: {} };
      b.chunks++;
      if (r.sparseValues?.indices?.length) b.withSparse++;
      if (!String(r.metadata?.content ?? "").trim()) b.emptyContent++;
      const type = String(r.metadata?.chunk_type || "page/file");
      b.types[type] = (b.types[type] ?? 0) + 1;
      bots.set(id, b);
    }
  }
  token = page.pagination?.next;
} while (token);

console.table(
  [...bots.entries()].map(([chatbotId, b]) => ({
    chatbotId,
    chunks: b.chunks,
    sparse: `${Math.round((100 * b.withSparse) / b.chunks)}%`,
    emptyContent: b.emptyContent,
    types: Object.entries(b.types).map(([t, n]) => `${t}:${n}`).join(" "),
    status: b.withSparse < b.chunks ? "missing sparse: backfill" : b.emptyContent ? "empty chunks" : "ok",
  }))
);
