import assert from "node:assert/strict";
import test from "node:test";
import { marketingDateRangeForRange } from "../src/lib/marketingDateRange.ts";

test("60-day marketing range covers 60 complete days through yesterday", () => {
  const range = marketingDateRangeForRange("60d");
  const start = new Date(`${range.startDate}T00:00:00Z`);
  const end = new Date(`${range.endDate}T00:00:00Z`);
  const expectedEnd = new Date();
  expectedEnd.setUTCHours(0, 0, 0, 0);
  expectedEnd.setUTCDate(expectedEnd.getUTCDate() - 1);

  assert.equal(range.endDate, expectedEnd.toISOString().slice(0, 10));
  assert.equal((end.getTime() - start.getTime()) / 86_400_000 + 1, 60);
});
