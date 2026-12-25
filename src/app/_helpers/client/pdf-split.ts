/**
 * Sends a document to the extraction backend, splitting long PDFs first.
 *
 * process-doc times out on PDFs of roughly 80 pages or more (an 80-page annual
 * report and a 123-page budget speech both came back as 504s), while 20-page
 * parts took 1-3 minutes each. PDFs over SPLIT_ABOVE_PAGES are cut into
 * PAGES_PER_PART-page parts, sent PART_CONCURRENCY at a time with one retry
 * each, and the answers merged into one.
 */
import { PDFDocument } from "pdf-lib";
import { mergeProcessDocResults, type ProcessDocResult } from "./process-doc-merge";

export const PROCESS_DOC_URL =
  "https://torri-extraction-backend-108437277455.us-west3.run.app/process-doc";
export const SPLIT_ABOVE_PAGES = 30;
export const PAGES_PER_PART = 20;
const PART_CONCURRENCY = 2;

function isPdf(file: File): boolean {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

/** The file itself, or its 20-page parts when it is a long PDF. */
export async function splitPdf(file: File): Promise<File[]> {
  if (!isPdf(file)) return [file];
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
  } catch {
    return [file]; // unreadable here: let the backend try the whole file
  }
  const pageCount = doc.getPageCount();
  if (pageCount <= SPLIT_ABOVE_PAGES) return [file];

  const parts: File[] = [];
  for (let start = 0; start < pageCount; start += PAGES_PER_PART) {
    const end = Math.min(start + PAGES_PER_PART, pageCount);
    const part = await PDFDocument.create();
    const pages = await part.copyPages(doc, Array.from({ length: end - start }, (_, i) => start + i));
    pages.forEach((p) => part.addPage(p));
    const bytes = await part.save();
    // Same name as the original, so every extracted item names the real file.
    parts.push(new File([bytes], file.name, { type: "application/pdf" }));
  }
  return parts;
}

type Fields = Record<string, string | undefined>;

async function sendOnce(file: File, fields: Fields): Promise<ProcessDocResult> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, v);
  form.append("file", file, file.name);
  const res = await fetch(PROCESS_DOC_URL, { method: "POST", body: form });
  if (!res.ok) throw new Error(`process-doc returned ${res.status}`);
  const body = (await res.json()) as ProcessDocResult;
  if (!body?.charLength && !body?.fileText) throw new Error(body?.message || "process-doc returned no content");
  return body;
}

async function send(file: File, fields: Fields): Promise<ProcessDocResult> {
  try {
    return await sendOnce(file, fields);
  } catch {
    return sendOnce(file, fields); // one retry: a cold or busy backend often succeeds second time
  }
}

/**
 * Extracts `file` through process-doc, sending `fields` (such as userId) with
 * every part. `onPart` reports progress as parts finish (done, total); it is
 * called once with (1, 1) for unsplit files.
 */
export async function processDocument(
  file: File,
  fields: Fields = {},
  onPart?: (done: number, total: number) => void
): Promise<ProcessDocResult> {
  const parts = await splitPdf(file);
  const results: ProcessDocResult[] = new Array(parts.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < parts.length) {
      const i = next++;
      results[i] = await send(parts[i], fields);
      onPart?.(++done, parts.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, parts.length) }, worker));
  return mergeProcessDocResults(results, file.name);
}
