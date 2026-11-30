import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_CREDIT_CHECK_RULES,
  effectiveCreditDecision,
  evaluateCreditDecision,
  isCreditCheckStale,
} from "../src/lib/accountsCreditCheckCore.ts";

const baseReport = {
  connectId: "GB-123",
  companyName: "Example Ltd",
  companyNumber: "00123456",
  companyStatus: "Active",
  creditScore: 72,
  ratingBand: "B",
  ratingDescription: "Low risk",
  creditLimit: 12000,
  incorporationDate: "2018-01-01",
  yearsTrading: 8,
  latestAccountsDate: "2025-12-31",
  ccjCount12m: 0,
  ccjValue12m: 0,
  directors: [],
  environment: "sandbox",
  checkedAt: "2026-11-30T12:00:00.000Z",
};

test("credit check defaults match the approved Accounts rules", () => {
  assert.deepEqual(DEFAULT_CREDIT_CHECK_RULES, {
    approveMinScore: 51,
    declineBelowScore: 30,
    minYearsTradingForApprove: 2,
    ccjLookbackMonths: 12,
    creditLimitMonthsOfRental: 6,
    recheckAfterDays: 90,
  });
});

test("decision collects every decline reason and takes precedence over referral reasons", () => {
  const result = evaluateCreditDecision(
    { ...baseReport, companyStatus: "Dissolved", creditScore: 20, yearsTrading: 1 },
    DEFAULT_CREDIT_CHECK_RULES,
    1000,
  );

  assert.equal(result.decision, "DECLINE");
  assert.equal(result.reasons.length, 3);
  assert.ok(result.reasons.some(reason => reason.includes("Dissolved")));
  assert.ok(result.reasons.some(reason => reason.includes("below the decline threshold")));
  assert.ok(result.reasons.some(reason => reason.includes("below the 2-year minimum")));
});

test("decision refers for all applicable risk conditions", () => {
  const result = evaluateCreditDecision({
    ...baseReport,
    creditScore: 42,
    creditLimit: 1000,
    yearsTrading: 1.3,
    directors: [{
      name: "Jane Example",
      role: null,
      appointedOn: "2026-06-01",
      resignedOn: null,
    }],
  }, DEFAULT_CREDIT_CHECK_RULES, 500, "resolved", new Date("2026-11-30T12:00:00.000Z"), {
    report: {
      negativeInformation: {
        countyCourtJudgments: [
          { judgmentDate: "2026-05-01", value: { value: 2350 } },
        ],
      },
    },
  });

  assert.equal(result.decision, "REFER");
  assert.equal(result.reasons.length, 5);
  assert.ok(result.reasons.some(reason => reason.includes("below the approval threshold")));
  assert.ok(result.reasons.some(reason => reason.includes("below the 2-year minimum")));
  assert.ok(result.reasons.some(reason => reason.includes("1 CCJ (£2,350)")));
  assert.ok(result.reasons.some(reason => reason.includes("Jane Example was appointed")));
  assert.ok(result.reasons.some(reason => reason.includes("below 6 months of rental")));
});

test("missing and ambiguous matches are saved as a manual REFER", () => {
  const noMatch = evaluateCreditDecision(null, DEFAULT_CREDIT_CHECK_RULES, null, "no_match");
  const unresolved = evaluateCreditDecision(null, DEFAULT_CREDIT_CHECK_RULES, null, "unresolved");

  assert.equal(noMatch.decision, "REFER");
  assert.match(noMatch.reasons[0], /No Creditsafe match/);
  assert.equal(unresolved.decision, "REFER");
  assert.match(unresolved.reasons[0], /unresolved/);
});

test("effective decisions use overrides without changing the original decision", () => {
  assert.equal(effectiveCreditDecision("REFER", "APPROVE"), "APPROVE");
  assert.equal(effectiveCreditDecision("REFER", "DECLINE"), "DECLINE");
  assert.equal(effectiveCreditDecision("REFER", null), "REFER");
});

test("stale checks are flagged only after the configured window", () => {
  const now = new Date("2026-11-30T12:00:00.000Z");
  assert.equal(isCreditCheckStale("2026-09-01T12:00:00.000Z", 90, now), false);
  assert.equal(isCreditCheckStale("2026-08-31T12:00:00.000Z", 90, now), true);
  assert.equal(isCreditCheckStale("not-a-date", 90, now), true);
});
