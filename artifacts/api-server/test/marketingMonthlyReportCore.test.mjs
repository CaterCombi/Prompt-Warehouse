import assert from "node:assert/strict";
import test from "node:test";
import {
  dueMarketingReportMonth,
  monthlyMarketingReportFilename,
} from "../src/lib/marketingMonthlyReportCore.ts";

test("monthly report is due on the final day at 16:00 London time and reports that month", () => {
  assert.equal(dueMarketingReportMonth(new Date("2026-11-30T15:59:00.000Z")), null);
  assert.equal(dueMarketingReportMonth(new Date("2026-11-30T16:00:00.000Z")), "2026-11");
  assert.equal(dueMarketingReportMonth(new Date("2026-11-30T20:00:00.000Z")), "2026-11");
});

test("monthly report timing follows London daylight saving time and never catches up on other dates", () => {
  assert.equal(dueMarketingReportMonth(new Date("2026-07-31T14:59:00.000Z")), null);
  assert.equal(dueMarketingReportMonth(new Date("2026-07-31T15:00:00.000Z")), "2026-07");
  assert.equal(dueMarketingReportMonth(new Date("2026-08-01T15:00:00.000Z")), null);
});

test("monthly report scheduling rejects invalid clock values", () => {
  assert.throws(() => dueMarketingReportMonth(new Date(Number.NaN)), /valid current time/);
});

test("monthly marketing report filenames use the reporting month end date", () => {
  assert.equal(monthlyMarketingReportFilename("2026-11"), "Marketing-2026-11-30.pdf");
  assert.equal(monthlyMarketingReportFilename("2024-02"), "Marketing-2024-02-29.pdf");
  assert.throws(() => monthlyMarketingReportFilename("November 2026"), /YYYY-MM/);
});
