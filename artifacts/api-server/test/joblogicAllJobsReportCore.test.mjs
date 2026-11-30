import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_JOBS_REPORT_MAX_AGE_DAYS_ENV,
  ALL_JOBS_REPORT_WARNING_LEAD_DAYS_ENV,
  assessAllJobsReportFreshness,
  assessAllJobsReportEarlyWarning,
  buildAllJobsReportEarlyWarningEmail,
  buildAllJobsSharePointFilename,
  buildMonthlyAllJobsReportObservation,
  getLondonDateKey,
  isLastWorkingDayOfLondonMonth,
  isLondonAtOrAfterTime,
  lastWorkingDateKeyForMonth,
  parseEnglandAndWalesBankHolidayDates,
  resolveAllJobsReportMaxAgeDays,
  resolveAllJobsReportWarningLeadDays,
  selectNewestAllJobsReport,
  validateAllJobsReportMaxAgeDays,
  validateAllJobsReportWarningLeadDays,
} from "../src/lib/joblogicAllJobsReportCore.ts";
import { scheduleMonthlyAllJobsReport } from "../src/lib/joblogicAllJobsReportSchedulerCore.ts";

function buildWarningForTest(report, maxAgeDays, warningLeadDays, now) {
  const assessment = assessAllJobsReportEarlyWarning(
    new Date(report.sourceModifiedAt),
    now,
    maxAgeDays,
    warningLeadDays,
  );
  return assessment.shouldWarn
    ? {
        ...report,
        ageDays: assessment.ageDays,
        maxAgeDays: assessment.maxAgeDays,
        remainingDays: assessment.remainingDays,
      }
    : null;
}

test("records only safe monthly All Jobs report metadata and freshness", () => {
  const observedAt = new Date("2026-11-26T12:00:00Z");
  const report = buildMonthlyAllJobsReportObservation({
    status: "uploaded",
    filename: "All Jobs_October.csv",
    sourceModifiedAt: "2026-10-15T08:01:26.000Z",
  }, observedAt, 35);

  assert.deepEqual(report, {
    status: "stale",
    filename: "All Jobs_October.csv",
    sourceModifiedAt: "2026-10-15T08:01:26.000Z",
    ageDays: (observedAt.getTime() - Date.parse("2026-10-15T08:01:26.000Z")) / (24 * 60 * 60 * 1000),
    maxAgeDays: 35,
    observedAt: observedAt.toISOString(),
  });
  assert.equal("content" in report, false);
  assert.equal("credentials" in report, false);
});

test("records a recent monthly All Jobs report as fresh", () => {
  const report = buildMonthlyAllJobsReportObservation({
    status: "already_uploaded",
    filename: "All Jobs_November.csv",
    sourceModifiedAt: "2026-11-20T08:01:26.000Z",
  }, new Date("2026-11-26T12:00:00Z"), 35);

  assert.equal(report.status, "fresh");
  assert.equal(report.filename, "All Jobs_November.csv");
  assert.equal(
    report.ageDays,
    (Date.parse("2026-11-26T12:00:00Z") - Date.parse("2026-11-20T08:01:26.000Z"))
      / (24 * 60 * 60 * 1000),
  );
});

test("records a missing monthly All Jobs report without inventing file metadata", () => {
  const report = buildMonthlyAllJobsReportObservation(
    { status: "no_report" },
    new Date("2026-11-26T12:00:00Z"),
    35,
  );

  assert.deepEqual(report, {
    status: "missing",
    filename: null,
    sourceModifiedAt: null,
    ageDays: null,
    maxAgeDays: 35,
    observedAt: "2026-11-26T12:00:00.000Z",
  });
});

test("defaults the configurable report age limit to 35 days", () => {
  assert.equal(resolveAllJobsReportMaxAgeDays(undefined), 35);
});

test("accepts a configured non-negative report age limit", () => {
  assert.equal(resolveAllJobsReportMaxAgeDays("42"), 42);
  assert.equal(resolveAllJobsReportMaxAgeDays("0"), 0);
  assert.equal(resolveAllJobsReportMaxAgeDays(" 35.5 "), 35.5);
});

test("rejects invalid configured report age limits with the setting name", () => {
  for (const value of ["", "abc", "-1", "Infinity"]) {
    assert.throws(
      () => resolveAllJobsReportMaxAgeDays(value),
      new RegExp(ALL_JOBS_REPORT_MAX_AGE_DAYS_ENV),
    );
  }
});

test("defaults the report early-warning lead time to seven days", () => {
  assert.equal(resolveAllJobsReportWarningLeadDays(undefined), 7);
  assert.equal(resolveAllJobsReportWarningLeadDays("12"), 12);
  assert.equal(resolveAllJobsReportWarningLeadDays("0"), 0);
  for (const value of ["", "abc", "-1", "Infinity"]) {
    assert.throws(
      () => resolveAllJobsReportWarningLeadDays(value),
      new RegExp(ALL_JOBS_REPORT_WARNING_LEAD_DAYS_ENV),
    );
  }
  assert.equal(validateAllJobsReportWarningLeadDays(2.5), 2.5);
  assert.throws(() => validateAllJobsReportWarningLeadDays(-1), /non-negative number of days/);
});

test("early warning starts at the configured lead time and stops when the report is stale", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  const days = 24 * 60 * 60 * 1000;

  assert.deepEqual(
    assessAllJobsReportEarlyWarning(new Date(now.getTime() - 28 * days), now, 35, 7),
    { shouldWarn: true, ageDays: 28, maxAgeDays: 35, remainingDays: 7 },
  );
  assert.equal(
    assessAllJobsReportEarlyWarning(new Date(now.getTime() - 27 * days), now, 35, 7).shouldWarn,
    false,
  );
  assert.equal(
    assessAllJobsReportEarlyWarning(new Date(now.getTime() - 36 * days), now, 35, 7).shouldWarn,
    false,
  );
  assert.equal(
    assessAllJobsReportEarlyWarning(new Date(now.getTime() - 28 * days), now, 35, 0).shouldWarn,
    false,
  );
});

test("early-warning email includes the report, its age, limit, and remaining time", () => {
  const email = buildAllJobsReportEarlyWarningEmail({
    filename: "All Jobs_November.csv",
    sourceModifiedAt: "2026-10-29T12:00:00.000Z",
    ageDays: 28,
    maxAgeDays: 35,
    remainingDays: 7,
  });

  assert.match(email.subject, /approaching/);
  assert.match(email.content, /All Jobs_November\.csv/);
  assert.match(email.content, /Current age: 28\.0 days/);
  assert.match(email.content, /Configured age limit: 35\.0 days/);
  assert.match(email.content, /Time remaining before the limit: 7\.0 days/);
});

test("validates manager-supplied report age limits before saving", () => {
  assert.equal(validateAllJobsReportMaxAgeDays(42), 42);
  assert.equal(validateAllJobsReportMaxAgeDays(0), 0);
  assert.equal(validateAllJobsReportMaxAgeDays(35.5), 35.5);
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, "42", null]) {
    assert.throws(
      () => validateAllJobsReportMaxAgeDays(value),
      /non-negative number of days/,
    );
  }
});

test("treats a report within the 35-day limit as fresh", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  const result = assessAllJobsReportFreshness(
    new Date(now.getTime() - 35 * 24 * 60 * 60 * 1000),
    now,
  );

  assert.deepEqual(result, { stale: false, ageDays: 35 });
});

test("treats a report older than the 35-day limit as stale", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  const result = assessAllJobsReportFreshness(
    new Date(now.getTime() - 36 * 24 * 60 * 60 * 1000),
    now,
  );

  assert.deepEqual(result, { stale: true, ageDays: 36 });
});

test("uses a configured report age limit for the stale decision", () => {
  const now = new Date("2026-11-26T12:00:00Z");
  const result = assessAllJobsReportFreshness(
    new Date(now.getTime() - 41 * 24 * 60 * 60 * 1000),
    now,
    resolveAllJobsReportMaxAgeDays("40"),
  );

  assert.deepEqual(result, { stale: true, ageDays: 41 });
  assert.equal(
    assessAllJobsReportFreshness(
      new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000),
      now,
      resolveAllJobsReportMaxAgeDays("40"),
    ).stale,
    false,
  );
});

test("monthly scheduler sends an early warning once per report version", async () => {
  const modifiedAt = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000);
  const sendAttempts = [];
  const sentWarnings = [];
  const reservedReportVersions = new Set();
  let scheduledRun;

  scheduleMonthlyAllJobsReport({
    ready: true,
    isProduction: true,
    getMaxAgeDays: async () => 35,
    warningReady: true,
    getWarningLeadDays: async () => 7,
    inspectNewestReport: async () => ({
      filename: "All Jobs_November.csv",
      sourceModifiedAt: modifiedAt.toISOString(),
    }),
    buildEarlyWarning: buildWarningForTest,
    sendEarlyWarning: async warning => {
      sendAttempts.push(warning);
      const key = `${warning.filename}\0${warning.sourceModifiedAt}`;
      if (reservedReportVersions.has(key)) return false;
      reservedReportVersions.add(key);
      sentWarnings.push(warning);
      return true;
    },
    runReport: async () => ({ status: "not_due" }),
    recordObservation: async () => {},
    recordCheckOutcome: async () => {},
    isUploadError: () => false,
    startDaily: run => { scheduledRun = run; },
    log: {
      info() {},
      warn() {},
      error(fields, message) {
        throw new Error(`Unexpected scheduler error: ${message} ${JSON.stringify(fields)}`);
      },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof scheduledRun, "function");
  assert.equal(sendAttempts.length, 1);
  assert.equal(sentWarnings.length, 1);
  assert.equal(sentWarnings[0].filename, "All Jobs_November.csv");
  assert.equal(sentWarnings[0].maxAgeDays, 35);
  assert.ok(sentWarnings[0].remainingDays > 5 && sentWarnings[0].remainingDays <= 6);

  await scheduledRun();
  assert.equal(sendAttempts.length, 2);
  assert.equal(sentWarnings.length, 1);
});

test("monthly scheduler uses the configured age limit for stale checks and warnings", async () => {
  const now = new Date("2026-11-26T12:00:00Z");
  const modifiedAt = new Date(now.getTime() - 41 * 24 * 60 * 60 * 1000);
  const configuredLimits = [];
  const warnings = [];
  let currentMaxAgeDays = 40;
  let scheduledRun;
  let resolveFirstWarning;
  const firstWarning = new Promise(resolve => { resolveFirstWarning = resolve; });
  const log = {
    info() {},
    warn(fields, message) {
      warnings.push({ fields, message });
      resolveFirstWarning();
    },
    error(fields, message) {
      throw new Error(`Unexpected scheduler error: ${message} ${JSON.stringify(fields)}`);
    },
  };

  scheduleMonthlyAllJobsReport({
    ready: true,
    isProduction: true,
    getMaxAgeDays: async () => currentMaxAgeDays,
    warningReady: false,
    getWarningLeadDays: async () => 7,
    inspectNewestReport: async () => null,
    buildEarlyWarning: buildWarningForTest,
    sendEarlyWarning: async () => {},
    runReport: async maxAgeDays => {
      configuredLimits.push(maxAgeDays);
      const freshness = assessAllJobsReportFreshness(modifiedAt, now, maxAgeDays);
      if (freshness.stale) {
        return {
          status: "stale",
          filename: "All Jobs_October.csv",
          sourceModifiedAt: modifiedAt.toISOString(),
          ageDays: freshness.ageDays,
          maxAgeDays,
        };
      }
      return {
        status: "uploaded",
        filename: "All Jobs_October.csv",
        sourceModifiedAt: modifiedAt.toISOString(),
        sourceSizeBytes: 100,
        sharePointSizeBytes: 100,
        sizeMatches: true,
      };
    },
    recordObservation: async () => {},
    recordCheckOutcome: async () => {},
    isUploadError: () => false,
    startDaily: run => { scheduledRun = run; },
    log,
  });

  await firstWarning;
  assert.equal(typeof scheduledRun, "function");
  assert.deepEqual(configuredLimits, [40]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].message, "Newest Joblogic All Jobs report is stale; it was not uploaded");
  assert.equal(warnings[0].fields.ageDays, 41);
  assert.equal(warnings[0].fields.maxAgeDays, 40);

  currentMaxAgeDays = 39;
  await scheduledRun();
  assert.deepEqual(configuredLimits, [40, 39]);
  assert.equal(warnings[1].fields.maxAgeDays, 39);
});

test("an invalid monthly report age setting skips checks and keeps the schedule available", async () => {
  const errors = [];
  let scheduleStarts = 0;
  let reportChecks = 0;
  let scheduledRun;

  scheduleMonthlyAllJobsReport({
    ready: true,
    isProduction: true,
    getMaxAgeDays: async () => resolveAllJobsReportMaxAgeDays("not-a-number"),
    warningReady: false,
    getWarningLeadDays: async () => 7,
    inspectNewestReport: async () => null,
    buildEarlyWarning: buildWarningForTest,
    sendEarlyWarning: async () => {},
    runReport: async () => {
      reportChecks += 1;
      return { status: "no_report" };
    },
    recordObservation: async () => {},
    recordCheckOutcome: async () => {},
    isUploadError: () => false,
    startDaily: run => { scheduleStarts += 1; scheduledRun = run; },
    log: {
      info() {},
      warn() {},
      error(fields, message) { errors.push({ fields, message }); },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(scheduleStarts, 1);
  assert.equal(reportChecks, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].fields.errorType, "Error");
  assert.match(errors[0].message, /age limit could not be loaded/);
  await scheduledRun();
  assert.equal(reportChecks, 0);
  assert.equal(errors.length, 2);
});

test("a failed monthly source check records a safe failure outcome without a freshness observation", async () => {
  const outcomes = [];
  let observationCount = 0;
  const errors = [];
  let scheduledRun;

  scheduleMonthlyAllJobsReport({
    ready: true,
    isProduction: true,
    getMaxAgeDays: async () => 35,
    warningReady: false,
    getWarningLeadDays: async () => 7,
    inspectNewestReport: async () => null,
    buildEarlyWarning: buildWarningForTest,
    sendEarlyWarning: async () => {},
    runReport: async () => {
      throw new Error("sensitive provider response must not be exposed");
    },
    recordObservation: async () => { observationCount += 1; },
    recordCheckOutcome: async status => { outcomes.push(status); },
    isUploadError: () => false,
    startDaily: run => { scheduledRun = run; },
    log: {
      info() {},
      warn() {},
      error(fields, message) { errors.push({ fields, message }); },
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(outcomes, ["failed"]);
  assert.equal(observationCount, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].fields.errorType, "Error");
  assert.equal(JSON.stringify(errors).includes("sensitive provider response"), false);

  await scheduledRun();
  assert.deepEqual(outcomes, ["failed", "failed"]);
  assert.equal(observationCount, 0);
});

test("does not assess a report with a missing modified time", () => {
  assert.throws(
    () => assessAllJobsReportFreshness(null, new Date("2026-11-26T12:00:00Z")),
    /Modified time was missing/,
  );
});

test("selects the newest matching All Jobs CSV by modified time", () => {
  const selected = selectNewestAllJobsReport([
    { name: "All Jobs_old.csv", type: 1, modifiedAt: new Date("2026-09-01T10:00:00Z") },
    { name: "All Jobs_new.csv", type: 1, modifiedAt: new Date("2026-10-15T08:01:26Z") },
    { name: "All Jobs_folder.csv", type: 2, modifiedAt: new Date("2026-11-01T10:00:00Z") },
    { name: "All Sites_new.csv", type: 1, modifiedAt: new Date("2026-11-01T10:00:00Z") },
  ]);

  assert.equal(selected?.name, "All Jobs_new.csv");
});

test("builds the SharePoint filename from the report date in London time", () => {
  assert.equal(
    buildAllJobsSharePointFilename(new Date("2026-11-30T16:00:00Z")),
    "All Jobs 2026-11-30.csv",
  );
  assert.equal(
    buildAllJobsSharePointFilename(new Date("2026-03-31T23:30:00Z")),
    "All Jobs 2026-04-01.csv",
  );
  assert.throws(
    () => buildAllJobsSharePointFilename(new Date(Number.NaN)),
    /Modified time was missing/,
  );
});

test("returns null when the FTP root has no matching report", () => {
  assert.equal(
    selectNewestAllJobsReport([
      { name: "All Jobs.csv", type: 1, modifiedAt: new Date("2026-11-01T10:00:00Z") },
      { name: "All Jobs_new.csv", type: 2, modifiedAt: new Date("2026-11-02T10:00:00Z") },
    ]),
    null,
  );
});

test("refuses to choose a newest file if a matching report lacks its modified time", () => {
  assert.throws(
    () => selectNewestAllJobsReport([
      { name: "All Jobs_known.csv", type: 1, modifiedAt: new Date("2026-11-01T10:00:00Z") },
      { name: "All Jobs_unknown.csv", type: 1, modifiedAt: null },
    ]),
    /Modified time was missing/,
  );
});

test("parses only the England and Wales bank holiday dates", () => {
  const dates = parseEnglandAndWalesBankHolidayDates({
    "england-and-wales": { events: [{ date: "2026-12-25" }, { date: "2026-12-28" }] },
    scotland: { events: [{ date: "2026-11-30" }] },
  });

  assert.deepEqual([...dates], ["2026-12-25", "2026-12-28"]);
  assert.throws(() => parseEnglandAndWalesBankHolidayDates({}), /England and Wales/);
});

test("finds the last working date after a weekend and bank holiday", () => {
  assert.equal(
    lastWorkingDateKeyForMonth(2026, 8, new Set(["2026-08-31", "2026-08-28"])),
    "2026-08-27",
  );
});

test("uses Europe/London local dates and handles British Summer Time", () => {
  const beforeSixteenLondon = new Date("2026-03-31T14:59:00Z");
  const atSixteenLondon = new Date("2026-03-31T15:00:00Z");

  assert.equal(getLondonDateKey(atSixteenLondon), "2026-03-31");
  assert.equal(isLondonAtOrAfterTime(beforeSixteenLondon, 16, 0), false);
  assert.equal(isLondonAtOrAfterTime(atSixteenLondon, 16, 0), true);
  assert.equal(
    isLastWorkingDayOfLondonMonth(atSixteenLondon, new Set()),
    true,
  );
});

test("treats a month-ending bank holiday as non-working", () => {
  assert.equal(
    isLastWorkingDayOfLondonMonth(
      new Date("2026-08-28T15:00:00Z"),
      new Set(["2026-08-31"]),
    ),
    true,
  );
  assert.equal(
    isLastWorkingDayOfLondonMonth(
      new Date("2026-08-27T15:00:00Z"),
      new Set(["2026-08-31"]),
    ),
    false,
  );
});
