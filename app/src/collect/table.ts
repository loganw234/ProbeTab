// How the table on the screen changes from one render to the next, as plain data: a reading added
// is one new row at the top, and every other row is left as it is, so that a screen reader that is
// inside the table does not lose its place. Anything more than that changes the whole table.
// page.ts only applies the plan.

import type { Row } from "./view.ts";

/** What the page does to the rows it shows. */
export type TablePlan =
  /** Nothing differs. */
  | { readonly kind: "keep" }
  /** One reading was added: its row goes on top, and the row that was the newest is no longer. */
  | { readonly kind: "add"; readonly row: Row }
  /** More than that changed (the °F box, a restored run, Clear, another run): build every row again. */
  | { readonly kind: "rebuild" };

function sameCells(a: Row, b: Row): boolean {
  return a.time === b.time && a.value === b.value;
}

/**
 * The plan from the rows now on show to the rows the view gives, both newest first. `shown` is null
 * while the page has built no rows yet, and an empty list while it shows its one row that says there
 * are no readings.
 */
export function planTable(shown: readonly Row[] | null, next: readonly Row[]): TablePlan {
  if (shown === null) {
    return { kind: "rebuild" };
  }
  if (shown.length === next.length && shown.every((row, i) => sameCells(row, next[i] as Row) && row.newest === (next[i] as Row).newest)) {
    return { kind: "keep" };
  }
  const top = next[0];
  if (
    top !== undefined &&
    top.newest &&
    shown.length > 0 &&
    next.length === shown.length + 1 &&
    shown.every((row, i) => sameCells(row, next[i + 1] as Row) && !(next[i + 1] as Row).newest)
  ) {
    return { kind: "add", row: top };
  }
  return { kind: "rebuild" };
}
