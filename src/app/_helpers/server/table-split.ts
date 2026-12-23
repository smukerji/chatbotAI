/**
 * Splits big spreadsheet tables into small, searchable pieces.
 *
 * The extraction backend turns each Excel sheet or CSV into one markdown table
 * written by pandas: every cell padded to the widest value, blank columns named
 * "Unnamed: 3", a row-number column, and multi-line cells (a Chinese label over
 * its English one) written as extra rows with no row number. A 27-line sheet
 * came out at 15,000 characters, and one vector for all of it could not find a
 * single row such as "Mid-year population 7498.9".
 *
 * This file cleans such a table and cuts it into groups of rows. Each group
 * repeats the sheet title and the header rows, so a piece read alone still says
 * what its numbers are. A cleaned copy of the whole table is kept as well when
 * it fits, for questions that compare every row. Small tables are left as they are.
 *
 * No imports: the unit tests load this file directly.
 */

export const SPLIT_ABOVE_CHARS = 3000;
export const PART_MAX_CHARS = 1200;
export const PART_MAX_ROWS = 25;
/** Largest cleaned table also kept whole, beside its pieces. */
export const WHOLE_MAX_CHARS = 8000;
const MAX_HEADER_ROWS = 3;

const SEPARATOR_CELL = /^:?-{2,}:?$/;
const UNNAMED = /^Unnamed: \d+$/;
const ROW_NUMBER = /^\d+$/;
const NUMBER = /^[-+(]?[\d,]*\.?\d+%?\)?$/;

function cellsOf(line: string): string[] {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return body.split("|").map((c) => c.trim());
}

function rowLine(cells: string[]): string {
  return "| " + cells.join(" | ") + " |";
}

/** Cleans one markdown table: header plus body rows, with no padding. */
export function cleanTable(lines: string[]): { header: string[]; rows: string[][] } {
  const parsed = lines.map(cellsOf);
  let header = parsed[0] ?? [];
  let body = parsed.slice(1).filter((cells) => !cells.every((c) => SEPARATOR_CELL.test(c) || c === ""));
  const width = Math.max(header.length, ...body.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(Math.max(0, width - r.length)).fill("")];
  header = pad(header);
  body = body.map(pad);

  // pandas row numbers: first column unnamed and every value a whole number or blank.
  const hasRowNumbers =
    header[0] === "" && body.length > 0 && body.every((r) => r[0] === "" || ROW_NUMBER.test(r[0]));

  if (hasRowNumbers) {
    // A row with no number continues the multi-line cells of the row above.
    const merged: string[][] = [];
    for (const r of body) {
      if (r[0] === "" && merged.length) {
        const prev = merged[merged.length - 1];
        r.forEach((c, i) => {
          if (i > 0 && c) prev[i] = prev[i] ? `${prev[i]} / ${c}` : c;
        });
      } else {
        merged.push([...r]);
      }
    }
    body = merged.map((r) => r.slice(1));
    header = header.slice(1);
  }

  body = body.filter((r) => r.some((c) => c !== ""));
  const keep = header.map((_, i) => body.some((r) => r[i] !== ""));
  header = header.filter((_, i) => keep[i]).map((h) => (UNNAMED.test(h) ? "" : h));
  body = body.map((r) => r.filter((_, i) => keep[i]));
  return { header, rows: mergeTranslations(body) };
}

const CJK = /[\u3400-\u9fff]/;
const LATIN = /[A-Za-z]/;

function firstText(r: string[]): string {
  return r.find((c) => c !== "") ?? "";
}

/**
 * Bilingual sheets put a Chinese row and its English translation on the next
 * row, numbers on the Chinese one only. Joins each such pair into one row so the
 * figure sits beside both names: "年中人口 / Mid-year population | 7498.9".
 */
function mergeTranslations(rows: string[][]): string[][] {
  const out: string[][] = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    const label = firstText(r);
    const isTranslation =
      prev &&
      CJK.test(firstText(prev)) &&
      !CJK.test(label) &&
      LATIN.test(label) &&
      !r.some((c) => NUMBER.test(c));
    if (isTranslation) {
      r.forEach((c, i) => {
        if (c) prev[i] = prev[i] ? `${prev[i]} / ${c}` : c;
      });
    } else {
      out.push([...r]);
    }
  }
  return out;
}

/** Splits one table into parts that each carry the title and header rows. */
function splitOne(title: string, lines: string[]): string[] {
  const { header, rows } = cleanTable(lines);
  if (!rows.length) return [];

  // Rows before the first number are headers too: sheets often hold their real
  // column names (in two languages) in the first rows rather than in row one.
  let lead = 0;
  while (lead < rows.length && lead < MAX_HEADER_ROWS && !rows[lead].some((c) => NUMBER.test(c))) lead++;
  if (lead === rows.length) lead = 0;

  const headLines: string[] = [];
  if (header.some((h) => h !== "")) headLines.push(rowLine(header));
  for (const r of rows.slice(0, lead)) headLines.push(rowLine(r));
  const head = [title, ...headLines].filter(Boolean).join("\n");

  const parts: string[] = [];
  let current: string[] = [];
  let size = head.length;
  for (const r of rows.slice(lead)) {
    const line = rowLine(r);
    if (current.length && (size + line.length + 1 > PART_MAX_CHARS || current.length >= PART_MAX_ROWS)) {
      parts.push([head, ...current].join("\n"));
      current = [];
      size = head.length;
    }
    current.push(line);
    size += line.length + 1;
  }
  if (current.length) parts.push([head, ...current].join("\n"));

  // Questions over every row ("cheapest lane from Rotterdam") need the whole
  // table in one piece, so a cleaned copy is kept too when it is small enough.
  if (parts.length > 1) {
    const whole = [head, ...rows.slice(lead).map(rowLine)].join("\n");
    if (whole.length <= WHOLE_MAX_CHARS) parts.push(whole);
  }
  return parts;
}

/**
 * Returns the pieces to index for one table's markdown. Tables at or under
 * SPLIT_ABOVE_CHARS come back unchanged, as a single piece.
 */
export function splitTableForIndex(content: string): string[] {
  if (!content || content.length <= SPLIT_ABOVE_CHARS) return [content];

  const parts: string[] = [];
  let title = "";
  let block: string[] = [];
  const flush = () => {
    if (block.length) parts.push(...splitOne(title, block));
    block = [];
  };
  for (const line of content.split("\n")) {
    if (line.trim().startsWith("|")) {
      block.push(line);
    } else {
      flush();
      if (line.trim()) title = line.trim();
    }
  }
  flush();
  return parts.length ? parts : [content];
}
