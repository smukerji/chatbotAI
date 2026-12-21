/**
 * Offline tests for heading paths on Docling text chunks.
 *
 *   node --experimental-strip-types --test scripts/doc-structure.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildStructuredTextChunks } from "../src/app/_helpers/server/doc-structure.ts";

const paths = (texts: any[]) => buildStructuredTextChunks(texts).map((r) => r.meta.heading_path);

test("a chunk whose first line is a heading starts a new section", () => {
  // Shape from the operations report: a short chunk that looks like a
  // header, then long chunks that carry their heading on the first line.
  const got = paths([
    { content: "5 Fleet\nFigure 5.1 Fleet composition." },
    { content: "9 Regional Operations Review\nIn Central Europe, the maintenance team reviewed downtime. ".repeat(3) },
    { content: "14 Safety Performance\nThe lost-time injury frequency rate fell to 1.9 per million hours." },
  ]);
  assert.equal(got[0], "5 Fleet\nFigure 5.1 Fleet composition.".replace(/\s+/g, " "));
  assert.equal(got[1], "9 Regional Operations Review");
  assert.equal(got[2], "14 Safety Performance");
});

test("headings sent by the backend win over inferred ones", () => {
  const got = paths([
    { content: "Intro text that is long enough to be body copy, not a heading at all.", headings: ["1 Executive Summary"] },
    { content: "14 Safety Performance\nBody.", headings: ["Annual Report", "14 Safety Performance"] },
  ]);
  assert.deepEqual(got, ["1 Executive Summary", "Annual Report > 14 Safety Performance"]);
});

test("a sentence on the first line is not taken as a heading", () => {
  const got = paths([
    { content: "2 Warehouse Network" },
    { content: "The network grew this year.\nMore detail follows here." },
  ]);
  assert.deepEqual(got, ["2 Warehouse Network", "2 Warehouse Network"]);
});
