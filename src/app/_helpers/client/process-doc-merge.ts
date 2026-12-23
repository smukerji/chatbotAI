/**
 * Joins the extraction backend's answers for the parts of one long PDF.
 *
 * The backend (process-doc) times out on PDFs of roughly 80 pages or more, so
 * the upload box sends long PDFs as 20-page parts (see pdf-split.ts) and this
 * file turns the part answers back into the one answer the rest of the app
 * expects: the same fields, with texts, tables and pictures in page order.
 *
 * No imports: the unit tests load this file directly.
 */

export type ProcessDocItem = { id?: string | number; source?: string; [key: string]: unknown };

export type ProcessDocResult = {
  message?: string;
  charLength?: number;
  texts?: number;
  tables?: number;
  pictures?: number;
  filepath?: string;
  sourceUrl?: string;
  fileText?: { texts?: ProcessDocItem[]; tables?: ProcessDocItem[]; pictures?: ProcessDocItem[] };
  [key: string]: unknown;
};

const KINDS = ["texts", "tables", "pictures"] as const;

/**
 * Merges part results, in part order, into one result for `fileName`.
 * Item ids are renumbered so they stay unique across parts, and every item's
 * source is the original file name rather than the part's.
 */
export function mergeProcessDocResults(parts: ProcessDocResult[], fileName: string): ProcessDocResult {
  if (parts.length === 1) return parts[0];

  const fileText: Required<NonNullable<ProcessDocResult["fileText"]>> = { texts: [], tables: [], pictures: [] };
  let nextId = 1;
  for (const part of parts) {
    for (const kind of KINDS) {
      for (const item of part.fileText?.[kind] ?? []) {
        fileText[kind].push({ ...item, id: String(nextId++), source: fileName });
      }
    }
  }

  const first = parts[0];
  return {
    ...first,
    filepath: fileName,
    charLength: parts.reduce((sum, p) => sum + (Number(p.charLength) || 0), 0),
    texts: fileText.texts.length,
    tables: fileText.tables.length,
    pictures: fileText.pictures.length,
    fileText,
    parts: parts.length,
  };
}
