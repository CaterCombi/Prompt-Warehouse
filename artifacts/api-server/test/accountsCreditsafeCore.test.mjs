import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyCompanySearch,
  mapCompanySearchResponse,
  mapCreditsafeReport,
} from "../src/lib/accountsCreditsafeCore.ts";

test("company lookup distinguishes names and normalizes UK company numbers", () => {
  assert.deepEqual(classifyCompanySearch(" CaterCombi "), {
    searchType: "name",
    normalizedQuery: "CaterCombi",
  });
  assert.deepEqual(classifyCompanySearch("123456"), {
    searchType: "number",
    normalizedQuery: "00123456",
  });
  assert.deepEqual(classifyCompanySearch("SC 123456"), {
    searchType: "number",
    normalizedQuery: "SC123456",
  });
});

test("invalid number-like values and empty searches are rejected before API access", () => {
  assert.throws(() => classifyCompanySearch("SC123"), /valid UK company number/);
  assert.throws(() => classifyCompanySearch(" "), /Enter a company name or number/);
  assert.throws(() => classifyCompanySearch("A"), /at least 2 characters/);
});

test("Creditsafe search results normalize common match shapes without leaking report data", () => {
  const result = mapCompanySearchResponse(
    {
      totalSize: 1,
      companies: [{
        connectId: "GB-123",
        regNo: "00123456",
        name: "Example Company Ltd",
        companyStatus: { status: "Active" },
        address: { simpleValue: "London, UK" },
        creditScore: { hidden: "not returned by search" },
      }],
    },
    "number",
    "00123456",
    "sandbox",
  );

  assert.deepEqual(result, {
    searchType: "number",
    normalizedQuery: "00123456",
    environment: "sandbox",
    matches: [{
      connectId: "GB-123",
      companyNumber: "00123456",
      name: "Example Company Ltd",
      status: "Active",
      address: "London, UK",
    }],
  });
});

test("Creditsafe report mapping extracts the expected summary fields defensively", () => {
  const now = new Date("2026-11-30T12:00:00.000Z");
  const report = mapCreditsafeReport(
    {
      report: {
        companySummary: {
          businessName: "Example Company Ltd",
          companyStatus: { status: "Active" },
        },
        companyIdentification: {
          basicInformation: {
            companyRegistrationDate: "2020-11-30",
            companyRegistrationNumber: "00123456",
          },
        },
        creditScore: {
          currentCreditRating: {
            providerValue: { value: 73 },
            commonValue: "B",
            commonDescription: "Low risk",
            creditLimit: { value: 12000 },
          },
        },
        financialStatements: [{ yearEndDate: "2025-12-31" }],
        negativeInformation: {
          countyCourtJudgments: { last12Months: { count: 1, value: 450 } },
        },
        directors: {
          currentDirectors: [{
            firstName: "Jane",
            lastName: "Example",
            appointmentDate: "2025-04-01",
          }],
        },
      },
    },
    "GB-123",
    "sandbox",
    now,
  );

  assert.deepEqual(report, {
    connectId: "GB-123",
    companyName: "Example Company Ltd",
    companyNumber: "00123456",
    companyStatus: "Active",
    creditScore: 73,
    ratingBand: "B",
    ratingDescription: "Low risk",
    creditLimit: 12000,
    incorporationDate: "2020-11-30",
    yearsTrading: 6,
    latestAccountsDate: "2025-12-31",
    ccjCount12m: 1,
    ccjValue12m: 450,
    directors: [{
      name: "Jane Example",
      role: null,
      appointedOn: "2025-04-01",
      resignedOn: null,
    }],
    environment: "sandbox",
    checkedAt: "2026-11-30T12:00:00.000Z",
  });
});

test("missing report paths remain null or empty rather than causing failures", () => {
  const report = mapCreditsafeReport({}, "GB-123", "production", new Date("2026-11-30T12:00:00.000Z"));
  assert.equal(report.companyName, null);
  assert.equal(report.creditScore, null);
  assert.equal(report.creditLimit, null);
  assert.equal(report.ccjCount12m, null);
  assert.deepEqual(report.directors, []);
  assert.equal(report.environment, "production");
});
