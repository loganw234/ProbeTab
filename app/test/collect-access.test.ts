// Held here: what the keyboard and screen-reader pass added to the classroom screen that Node can
// hold: the line after Save (its words, and that the view gives it only while the page says a file
// was handed over); the choice between a row added and a table rebuilt (src/collect/table.ts); and
// the page's markup for the two headings that are heard and not seen and for the Save line's region.
//
// Not held: that the page writes a live region only when its words change, that the headings and
// the line are in Chromium's accessibility tree, that they take no space, and where focus goes.
// Only the gate's walk check (tools/walk.mjs) runs the page, and holds those.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileName } from "../src/collect/csv.ts";
import { planTable } from "../src/collect/table.ts";
import type { Row } from "../src/collect/view.ts";
import { viewOf, type Situation } from "../src/collect/view.ts";
import { sentToSaveLine } from "../src/collect/words.ts";
import type { KeptRun } from "../src/collect/types.ts";

const html = readFileSync(new URL("../collect/index.html", import.meta.url), "utf8");

function row(time: number, newest = false): Row {
  return { time: String(time), value: `${20 + time}.0`, newest };
}

/** Rows as the view gives them for n readings, newest first. */
function rowsFor(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => row(n - 1 - i, i === 0));
}

const RUN: KeptRun = {
  version: 1,
  practice: true,
  storedUnit: "C",
  startedAt: new Date(2026, 11, 8, 17, 12).toISOString(),
  settings: { everySeconds: 1, forSeconds: 60 },
  end: "stopped",
  readings: [{ t: 0, v: 75 }, { t: 1, v: 74.6 }],
};

function situation(over: Partial<Situation> = {}): Situation {
  return { phase: "finished", run: RUN, restored: false, unit: "C", storageOk: true, connected: true, connectedPractice: true, ...over };
}

test("the line after Save names the file handed to the browser, and claims no more", () => {
  const name = fileName(RUN);
  assert.equal(name, "probetab-practice-run-2026-12-08-1712.csv");
  assert.equal(sentToSaveLine(name), "Sent to your browser to save: probetab-practice-run-2026-12-08-1712.csv");
  assert.equal(
    sentToSaveLine(fileName({ ...RUN, practice: false })),
    "Sent to your browser to save: probetab-run-2026-12-08-1712.csv",
  );
  // The page cannot tell where the browser put the file, or whether it asked.
  assert.ok(!/saved|downloaded|folder|Downloads/.test(sentToSaveLine(name).replace("save:", "")), sentToSaveLine(name));
});

test("the view has the line only for a file the page says it handed over", () => {
  assert.equal(viewOf(situation(), "").saveLine, null);
  assert.equal(viewOf(situation({ savedAs: null }), "").saveLine, null);
  assert.equal(viewOf(situation({ savedAs: "a.csv" }), "").saveLine, "Sent to your browser to save: a.csv");
  // The page clears it at each change of step; the view does not decide when.
  assert.equal(viewOf(situation({ phase: "ready", run: null, savedAs: "a.csv" }), "").saveLine, "Sent to your browser to save: a.csv");
});

test("a reading added is one row on top and the others are left alone", () => {
  assert.deepEqual(planTable(rowsFor(1), rowsFor(2)), { kind: "add", row: row(1, true) });
  assert.deepEqual(planTable(rowsFor(5), rowsFor(6)), { kind: "add", row: row(5, true) });
});

test("nothing changed keeps the rows", () => {
  assert.deepEqual(planTable(rowsFor(3), rowsFor(3)), { kind: "keep" });
  assert.deepEqual(planTable([], []), { kind: "keep" });
});

test("anything more than one reading added rebuilds the rows", () => {
  assert.deepEqual(planTable(null, rowsFor(3)), { kind: "rebuild" }, "nothing built yet");
  assert.deepEqual(planTable(null, []), { kind: "rebuild" }, "the empty row is not built yet");
  assert.deepEqual(planTable([], rowsFor(1)), { kind: "rebuild" }, "the empty row goes");
  assert.deepEqual(planTable(rowsFor(3), []), { kind: "rebuild" }, "Clear");
  assert.deepEqual(planTable(rowsFor(3), rowsFor(5)), { kind: "rebuild" }, "two readings at once");
  assert.deepEqual(planTable(rowsFor(3), rowsFor(2)), { kind: "rebuild" }, "a shorter run");
  const inF = rowsFor(3).map((r) => ({ ...r, value: `${r.value}F` }));
  assert.deepEqual(planTable(rowsFor(3), inF), { kind: "rebuild" }, "the °F box: the same readings in another unit");
  const another = rowsFor(4).map((r) => ({ ...r, value: `${r.value}x` }));
  assert.deepEqual(planTable(rowsFor(3), another), { kind: "rebuild" }, "a new run that is one row longer");
  const unmarked = rowsFor(3).map((r) => ({ ...r, newest: false }));
  assert.deepEqual(planTable(rowsFor(3), unmarked), { kind: "rebuild" }, "the newest mark moved without a row added");
});

test("a row is added only when it is the newest, and the row that was newest is no longer", () => {
  // The view always marks the top row newest, so a plan from other rows must not add them.
  assert.deepEqual(planTable(rowsFor(1), [row(1), row(0)]), { kind: "rebuild" }, "the top row is not marked newest");
  // The row that was newest is still marked: adding the new one on top would leave two marked.
  assert.deepEqual(planTable(rowsFor(1), [row(1, true), row(0, true)]), { kind: "rebuild" }, "the old mark stays");
  assert.deepEqual(planTable(rowsFor(2), [row(2, true), row(1, true), row(0)]), { kind: "rebuild" }, "the old mark stays");
});

test("the page has the two headings, heard and not seen, and the Save line's region from the load", () => {
  assert.match(html, /<h2 class="heard" id="action-h">What to do next<\/h2>/);
  assert.match(html, /<h2 class="heard" id="now-h">The reading now<\/h2>/);
  assert.match(html, /<section class="card action" aria-labelledby="action-h">/);
  assert.match(html, /<section class="card" aria-labelledby="now-h">/);
  assert.ok(!/aria-label="What to do next"|aria-label="The reading now"/.test(html), "a static name that the heading now gives");
  assert.match(html, /<p class="small" id="save-line" role="status"><\/p>/, "empty, and not hidden");
  const heard = /\.heard \{([^}]*)\}/.exec(html)?.[1] ?? "";
  for (const wanted of ["position: absolute", "width: 1px", "height: 1px", "overflow: hidden", "clip-path: inset(50%)", "white-space: nowrap"]) {
    assert.ok(heard.includes(wanted), `.heard lacks ${wanted}`);
  }
  assert.ok(!/display:\s*none|visibility:\s*hidden/.test(heard), ".heard would hide the headings from a screen reader too");
});
