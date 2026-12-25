import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeProcessDocResults } from "../src/app/_helpers/client/process-doc-merge.ts";

const part = (n: number, texts: number, tables: number) => ({
  message: "Document processed successfully.",
  charLength: 1000 * n,
  filepath: `report.pdf`,
  sourceUrl: `https://blob/report-${n}.pdf`,
  fileType: "application/pdf",
  texts,
  tables,
  pictures: 0,
  fileText: {
    texts: Array.from({ length: texts }, (_, i) => ({ id: String(i + 1), source: "report.pdf", content: `p${n} text ${i}` })),
    tables: Array.from({ length: tables }, (_, i) => ({ id: String(i + 1), source: "report.pdf", content: `p${n} table ${i}` })),
    pictures: [],
  },
});

test("a single part comes back unchanged", () => {
  const one = part(1, 2, 1);
  assert.equal(mergeProcessDocResults([one], "report.pdf"), one);
});

test("parts merge in order with unique ids and summed totals", () => {
  const merged = mergeProcessDocResults([part(1, 2, 1), part(2, 3, 2)], "report.pdf");
  assert.equal(merged.charLength, 3000);
  assert.equal(merged.texts, 5);
  assert.equal(merged.tables, 3);
  assert.equal(merged.parts, 2);
  assert.equal(merged.fileType, "application/pdf");
  assert.deepEqual(
    merged.fileText!.texts!.map((t) => t.content),
    ["p1 text 0", "p1 text 1", "p2 text 0", "p2 text 1", "p2 text 2"]
  );
  const ids = [...merged.fileText!.texts!, ...merged.fileText!.tables!].map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length, "ids unique across parts");
  assert.ok(merged.fileText!.tables!.every((t) => t.source === "report.pdf"));
});
