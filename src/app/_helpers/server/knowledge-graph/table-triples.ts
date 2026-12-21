/**
 * Table rows -> graph facts, without an LLM: each row's first cell is the
 * entity and every other cell is one fact about it, named by its column
 * ("WH-07 -> Site manager -> Ines Varga", "LN-073 -> Destination -> Lyon").
 *
 * Input is the markdown the extraction backend sends (pandas to_markdown, with
 * its index column). Handles what the backend actually produced on long
 * documents: merged header cells flattened into numbered columns plus header
 * rows, and a table split across pages whose later parts start with a data row
 * where the header should be.
 */
import type { KgTriple } from "./graph.ts";

export type ParsedTable = { header: string[]; rows: string[][] };

function splitRow(line: string): string[] {
  const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.map((c) => c.trim());
}

const isSeparator = (cells: string[]) => cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
const shape = (s: string) => s.trim().replace(/[0-9]/g, "9").replace(/[a-z]/g, "a").replace(/[A-Z]/g, "A");
const hasDigit = (s: string) => /\d/.test(s);

/** Parse one pandas markdown table; drops the index column. */
export function parseMarkdownTable(md: string): ParsedTable | null {
  const lines = String(md ?? "")
    .split("\n")
    .filter((l) => l.trim().startsWith("|"));
  if (lines.length < 2) return null;
  let rows = lines.map(splitRow).filter((r) => !isSeparator(r));
  if (rows.length < 2) return null;
  const width = rows[0].length;
  rows = rows.filter((r) => r.length === width);
  // pandas index column: empty header, integers below.
  if (rows[0][0] === "" && rows.slice(1).every((r) => /^\d+$/.test(r[0]))) rows = rows.map((r) => r.slice(1));
  if (!rows.length || !rows[0].length) return null;
  return { header: rows[0], rows: rows.slice(1) };
}

/**
 * Fix the header of a parsed table:
 * - numbered columns ("0", "1", "2") mean merged header cells were flattened:
 *   the real header is in the first rows, until the first row with figures;
 * - a row repeating the header's first cell is a second header line;
 * - a header shaped like the previous table's rows is a page-split
 *   continuation: it is data, and the previous header applies.
 */
export function resolveHeader(table: ParsedTable, previous?: ParsedTable | null): ParsedTable {
  let { header, rows } = table;
  if (
    previous &&
    previous.header.length === header.length &&
    previous.rows.length &&
    header[0] &&
    shape(header[0]) === shape(previous.rows[previous.rows.length - 1][0])
  ) {
    return { header: previous.header, rows: [header, ...rows] };
  }
  const headerLines: string[][] = [];
  if (header.every((h) => /^\d+$/.test(h))) {
    while (rows.length && headerLines.length < 3 && rows[0].slice(1).every((c) => !hasDigit(c))) {
      headerLines.push(rows[0]);
      rows = rows.slice(1);
    }
    if (!headerLines.length) return table;
    header = headerLines[0].map(() => "");
  } else {
    headerLines.push(header);
    while (rows.length && headerLines.length < 3 && rows[0][0] && rows[0][0] === header[0]) {
      headerLines.push(rows[0]);
      rows = rows.slice(1);
    }
  }
  const merged = header.map((_, col) => {
    const parts: string[] = [];
    for (const line of headerLines) {
      const p = (line[col] ?? "").trim();
      if (p && !parts.includes(p)) parts.push(p);
    }
    return parts.join(" ");
  });
  return { header: merged, rows };
}

/** Coarse cell type, to see when a row's cells sit under the wrong columns. */
function cellKind(s: string): string {
  const t = String(s ?? "").trim();
  if (!t) return "";
  if (/^[A-Za-z]{1,4}-\d+$/.test(t)) return "code";
  if (/[€$£]|\d+\.\d{2}$/.test(t) && /\d/.test(t)) return "money";
  if (/^-?[\d,]+(\.\d+)?%?$/.test(t)) return "num";
  return "text";
}

/** The most common cell type of each column. */
function columnKinds(rows: string[][], width: number): string[] {
  return Array.from({ length: width }, (_, c) => {
    const counts = new Map<string, number>();
    for (const r of rows) {
      const k = cellKind(r[c]);
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  });
}

/**
 * Extraction sometimes shifts a page's rows by a column (the lane code ends up
 * last). When rotating a row lines its cell types up with the table's columns
 * better than leaving it, rotate it.
 */
export function realignRows(rows: string[][], kinds: string[]): string[][] {
  const width = kinds.length;
  const fit = (r: string[]) => r.reduce((n, cell, c) => n + (cellKind(cell) === kinds[c] ? 1 : 0), 0);
  return rows.map((row) => {
    if (row.length !== width) return row;
    let best = row;
    let bestFit = fit(row);
    for (let k = 1; k < width; k++) {
      const rotated = [...row.slice(width - k), ...row.slice(0, width - k)];
      const f = fit(rotated);
      if (f > bestFit + 1) {
        best = rotated;
        bestFit = f;
      }
    }
    return best;
  });
}

const ID_HEADER_RE = /\b(code|id|no\.?|number|ref|reference|sku|lane|item)\b/i;

/**
 * The same shift on a table's first page: the first column is named as an
 * identifier ("Site code") but its codes (WH-01) sit in another column. Rotate
 * every row so that column comes first.
 */
export function realignIdColumn(table: ParsedTable): ParsedTable {
  const width = table.header.length;
  if (width < 2 || table.rows.length < 2 || !ID_HEADER_RE.test(table.header[0] ?? "")) return table;
  const share = (c: number) => table.rows.filter((r) => cellKind(r[c]) === "code").length / table.rows.length;
  if (share(0) >= 0.5) return table;
  let col = -1;
  for (let c = 1; c < width; c++) if (share(c) >= 0.8) col = c;
  if (col < 0) return table;
  const k = width - col;
  return {
    header: table.header,
    rows: table.rows.map((r) => (r.length === width ? [...r.slice(width - k), ...r.slice(0, width - k)] : r)),
  };
}

/** One fact per non-empty cell after the first: row entity -> column -> value. */
export function tableToTriples(table: ParsedTable, context?: string): KgTriple[] {
  const out: KgTriple[] = [];
  for (const row of table.rows) {
    const entity = (row[0] ?? "").trim();
    if (!entity) continue;
    for (let c = 1; c < table.header.length; c++) {
      const relation = (table.header[c] ?? "").trim();
      const value = (row[c] ?? "").trim();
      if (!relation || !value || value.toLowerCase() === "nan") continue;
      out.push({ subject: entity, relation, object: value, sourceType: "table", ...(context ? { context } : {}) });
    }
  }
  return out;
}

/**
 * Two neighbouring cells merged into one ("" | "Lucia Ortega 2023" under Site
 * manager | Opened): split at the last space when both halves then match their
 * columns' types and the merged cell does not match its own. Same rule as the
 * extraction backend's table_repair.py, for files processed before that fix.
 */
export function splitMergedCells(rows: string[][], kinds: string[]): string[][] {
  const width = kinds.length;
  return rows.map((original) => {
    if (original.length !== width) return original;
    const row = [...original];
    for (let c = 0; c < width; c++) {
      if ((row[c] ?? "").trim()) continue;
      for (const n of [c + 1, c - 1]) {
        if (n < 0 || n >= width) continue;
        const merged = (row[n] ?? "").trim();
        const cut = merged.lastIndexOf(" ");
        if (cut < 0 || cellKind(merged) === kinds[n]) continue;
        const head = merged.slice(0, cut).trim();
        const tail = merged.slice(cut + 1).trim();
        const [left, right] = n > c ? [c, n] : [n, c];
        if (cellKind(head) === kinds[left] && cellKind(tail) === kinds[right]) {
          row[left] = head;
          row[right] = tail;
          break;
        }
      }
    }
    return row;
  });
}

/** All tables of one document, in order, so continuations inherit headers. */
export function tablesToTriples(tables: Array<{ content?: string; headings?: string[] | string }>): KgTriple[] {
  const out: KgTriple[] = [];
  let previous: ParsedTable | null = null;
  for (const t of tables ?? []) {
    const parsed = parseMarkdownTable(String(t?.content ?? ""));
    if (!parsed) continue;
    let resolved = resolveHeader(parsed, previous);
    // A continuation is checked against the column types of the part before it.
    if (previous && resolved.header === previous.header) {
      resolved = { ...resolved, rows: realignRows(resolved.rows, columnKinds(previous.rows, resolved.header.length)) };
    } else {
      resolved = realignIdColumn(resolved);
    }
    resolved = { ...resolved, rows: splitMergedCells(resolved.rows, columnKinds(resolved.rows, resolved.header.length)) };
    const context = Array.isArray(t.headings) ? t.headings.join(" > ") : t.headings || undefined;
    out.push(...tableToTriples(resolved, context));
    previous = resolved;
  }
  return out;
}
