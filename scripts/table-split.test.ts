import { test } from "node:test";
import assert from "node:assert/strict";
import { splitTableForIndex, cleanTable, SPLIT_ABOVE_CHARS } from "../src/app/_helpers/server/table-split.ts";

const pad = (s: string, n = 40) => s.padEnd(n, " ");

/** A sheet written the way the extraction backend writes Excel (pandas markdown). */
function pandasSheet(rows: string[][]): string {
  const header = ["", "1", "主要統計指標", "Unnamed: 2", "Unnamed: 3"];
  const lines = [
    "### Sheet: 1",
    "|" + header.map((c) => pad(c)).join("|") + "|",
    "|" + header.map(() => ":" + "-".repeat(39)).join("|") + "|",
    ...rows.map((r) => "|" + r.map((c) => pad(c)).join("|") + "|"),
  ];
  return lines.join("\n");
}

test("small tables come back unchanged", () => {
  const t = "| a | b |\n|---|---|\n| 1 | 2 |";
  assert.deepEqual(splitTableForIndex(t), [t]);
});

test("multi-line cells merge, blank and row-number columns drop", () => {
  const { header, rows } = cleanTable([
    "|    | 1   | Unnamed: 2 | Unnamed: 3 |",
    "|---:|:----|:-----------|:-----------|",
    "|  4 | 年中人口 | 千人 |  |",
    "|    | Mid-year population | '000 |  |",
    "|    |  |  |  |",
  ]);
  assert.deepEqual(header, ["1", ""]);
  assert.deepEqual(rows, [["年中人口 / Mid-year population", "千人 / '000"]]);
});

test("a big sheet splits into pieces that each repeat the title and header rows", () => {
  const rows: string[][] = [
    ["0", "", "Key Indicators", "", ""],
    ["2", "指標", "", "單位", "數值"],
    ["3", "Indicator", "", "Unit", "Magnitude"],
  ];
  for (let i = 0; i < 80; i++) {
    rows.push([String(4 + 2 * i), `指標${i}`, "", "千人", String(1000 + i)]);
    rows.push(["", `Indicator ${i}`, "", "'000", ""]);
  }
  rows.push(["300", "年中人口", "", "千人", "7498.9"]);
  rows.push(["", "Mid-year population", "", "'000", ""]);
  const sheet = pandasSheet(rows);
  assert.ok(sheet.length > SPLIT_ABOVE_CHARS);

  const all = splitTableForIndex(sheet);
  const whole = all[all.length - 1];
  const parts = all.slice(0, -1);
  assert.ok(parts.length > 1, "split into several pieces");
  for (const p of all) {
    assert.ok(p.startsWith("### Sheet: 1"), "title on every piece");
    assert.ok(p.includes("指標 / Indicator"), "header rows on every piece");
    assert.ok(!p.includes("Unnamed"), "no pandas column names");
  }
  for (const p of parts) assert.ok(p.length <= 1400, `piece small enough (${p.length})`);
  const hit = parts.filter((p) => p.includes("7498.9"));
  assert.equal(hit.length, 1);
  assert.ok(hit[0].includes("年中人口 / Mid-year population |  | 千人 / '000 | 7498.9"));

  // The whole cleaned table is kept too, so questions over every row can see them all.
  assert.ok(whole.includes("指標0 / Indicator 0") && whole.includes("7498.9"));
});

test("an English row under a Chinese row joins it, even with its own row number", () => {
  const { rows } = cleanTable([
    "|    | 1   | Unnamed: 2 | Unnamed: 3 |",
    "|---:|:----|:-----------|:-----------|",
    "|  4 | 年中人口 | 千人 | 7498.9 |",
    "|  5 | Mid-year population | '000 |  |",
    "|  6 | 失業率 | % | 3.7 |",
    "|  7 | Unemployment rate |  |  |",
  ]);
  assert.deepEqual(rows, [
    ["年中人口 / Mid-year population", "千人 / '000", "7498.9"],
    ["失業率 / Unemployment rate", "%", "3.7"],
  ]);
});

test("English data rows with numbers stay separate", () => {
  const { rows } = cleanTable([
    "|    | Lane | Rate |",
    "|---:|:-----|-----:|",
    "|  0 | 華沙 | 196 |",
    "|  1 | Lyon | 210 |",
  ]);
  assert.equal(rows.length, 2);
});
