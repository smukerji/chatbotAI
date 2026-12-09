import clientPromise from "../../db";
import userSchemaClientPromise from "../../userSchemaDb";

/**
 * Rows from a chatbot's uploaded spreadsheet, for the chat widget's
 * get_db_data function call.
 *
 * This used to run any MongoDB query the caller sent, against any collection
 * in the spreadsheet database, with no login: anyone could read every
 * customer's uploaded data or run server-side JavaScript ($where). The widget
 * calls it from the browser, so it stays public, but is now limited to:
 * - a table that belongs to the given chatbot (its chatbots-data schema_info),
 * - plain comparison/logic operators only (no $where, $function, $expr, ...),
 * - at most MAX_ROWS rows.
 */
const MAX_ROWS = 50;
const MAX_DEPTH = 5;
const ALLOWED_OPS = new Set([
  "$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin",
  "$regex", "$options", "$exists", "$and", "$or", "$nor", "$not",
]);

function safeFilter(value, depth = 0) {
  if (depth > MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.length <= 100 && value.every((v) => safeFilter(v, depth + 1));
  if (value && typeof value === "object") {
    return Object.entries(value).every(([k, v]) => {
      if (k.startsWith("$") && !ALLOWED_OPS.has(k)) return false;
      if (k === "$regex" && (typeof v !== "string" || v.length > 200)) return false;
      if (k === "$options" && (typeof v !== "string" || !/^[imx]*$/.test(v))) return false;
      return safeFilter(v, depth + 1);
    });
  }
  return ["string", "number", "boolean"].includes(typeof value) || value === null;
}

function safeProjection(projection) {
  if (projection == null) return undefined;
  if (typeof projection !== "object" || Array.isArray(projection)) return null;
  const out = {};
  for (const [k, v] of Object.entries(projection)) {
    if (k.startsWith("$") || ![0, 1, true, false].includes(v)) return null;
    out[k] = v;
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method not allowed" });
  }
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body ?? {};
    const { chatbotId, collection } = body;
    const filter = body.filter ?? {};
    const projection = safeProjection(body.projection);

    if (typeof chatbotId !== "string" || typeof collection !== "string" || !chatbotId || !collection) {
      return res.status(400).json({ message: "chatbotId and collection are required" });
    }
    if (!safeFilter(filter) || projection === null) {
      return res.status(400).json({ message: "Unsupported filter" });
    }

    // The table must be one this chatbot uploaded. (Table names contain dots,
    // e.g. "prices.xlsx_table_1", so compare keys rather than query a path.)
    const sources = await (await clientPromise).db()
      .collection("chatbots-data")
      .find({ chatbotId, schema_info: { $exists: true } }, { projection: { schema_info: 1 } })
      .toArray();
    const owned = sources.some((s) => Object.prototype.hasOwnProperty.call(s.schema_info ?? {}, collection));
    if (!owned || collection.includes("$")) {
      return res.status(404).json({ message: "Table not found" });
    }

    const db = (await userSchemaClientPromise).db();
    const data = await db
      .collection(collection)
      .find(filter, { projection })
      .limit(MAX_ROWS)
      .toArray();
    return res.status(200).json(data);
  } catch (error) {
    console.error("Error fetching data from MongoDB:", error?.message);
    return res.status(500).json({ message: "Internal server error" });
  }
}
