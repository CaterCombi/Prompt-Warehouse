import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyFtpReportContent,
  isServiceDeskScheduleFtpFilename,
  isScheduleFtpFileFresh,
  serviceDeskFtpFilePath,
  serviceDeskFtpContentSha256,
  serviceDeskFtpReportFamily,
} from "../src/lib/serviceDeskFtpReports.ts";
import {
  isNoActiveScheduleVisitsError,
  parseOutstandingScheduleCsv,
} from "../src/lib/serviceDeskScheduleCsv.ts";

const dailyFilename = "Outstanding Jobs by Engineer_0ea8cd13-a559-45ac-81c4-9d4ed7c1fb3e.csv";

test("recognizes Joblogic's UUID-suffixed daily engineer schedule name", () => {
  assert.equal(serviceDeskFtpReportFamily(dailyFilename), "outstanding jobs by engineer");
  assert.equal(
    serviceDeskFtpReportFamily("Outstanding Jobs by Engineer.csv"),
    "outstanding jobs by engineer",
  );
});

test("recognizes the new engineer visits report title and underscore filename", () => {
  assert.equal(
    serviceDeskFtpReportFamily("Engineer visits Past 14 days + Future Visits.csv"),
    "outstanding jobs by engineer",
  );
  assert.equal(
    serviceDeskFtpReportFamily("Engineer_visits_Past_14_days_+_Future_Visits_0ea8cd13-a559-45ac-81c4-9d4ed7c1fb3e.csv"),
    "outstanding jobs by engineer",
  );
  assert.equal(isServiceDeskScheduleFtpFilename("Engineer visits Past 14 days + Future Visits backup.csv"), false);
});

test("builds absolute FTP download paths from the configured report directory", () => {
  assert.equal(
    serviceDeskFtpFilePath("/home/reports", "schedule.csv"),
    "/home/reports/schedule.csv",
  );
  assert.equal(
    serviceDeskFtpFilePath("/", "schedule.csv"),
    "/schedule.csv",
  );
});

test("ignores unsupported schedule names and unrelated CSV files", () => {
  assert.equal(serviceDeskFtpReportFamily("Outstanding Jobs by Engineer backup.csv"), null);
  assert.equal(serviceDeskFtpReportFamily("customer-jobs.csv"), null);
});

test("skips identical content but detects changed content at a reused filename", () => {
  const original = Buffer.from("ID,Visit StartDate\nJ-100,01/10/2026");
  const updated = Buffer.from("ID,Visit StartDate\nJ-100,02/10/2026");
  const processed = {
    contentSha256: serviceDeskFtpContentSha256(original),
    processedAt: new Date("2026-09-28T10:00:00.000Z"),
  };

  assert.equal(
    classifyFtpReportContent(processed, serviceDeskFtpContentSha256(original), new Date("2026-09-30T08:00:00Z")),
    "unchanged",
  );
  assert.equal(
    classifyFtpReportContent(processed, serviceDeskFtpContentSha256(updated), new Date("2026-09-30T08:00:00Z")),
    "changed",
  );
});

test("a legacy processed file with an older server timestamp is baselined, not reimported", () => {
  const processed = {
    contentSha256: null,
    processedAt: new Date("2026-09-28T10:46:00.000Z"),
  };
  assert.equal(
    classifyFtpReportContent(processed, "current-hash", new Date("2026-09-24T08:00:00.000Z")),
    "legacy-unchanged",
  );
});

test("only a recent daily report can refresh schedule freshness", () => {
  const now = new Date("2026-09-30T07:54:00.000Z");
  assert.equal(isScheduleFtpFileFresh(new Date("2026-09-30T08:00:00.000Z"), now), true);
  assert.equal(isScheduleFtpFileFresh(new Date("2026-09-28T08:00:00.000Z"), now), false);
  assert.equal(isScheduleFtpFileFresh(null, now), false);
});

test("empty or invalid schedule feeds fail validation before snapshot replacement", () => {
  assert.throws(
    () => parseOutstandingScheduleCsv(Buffer.from("ID,Visit StartDate\n"), dailyFilename),
    isNoActiveScheduleVisitsError,
  );
  assert.throws(
    () => parseOutstandingScheduleCsv(Buffer.from("Visit StartDate\n01/10/2026"), dailyFilename),
    error => error?.code === "missing_job_id_column",
  );
});