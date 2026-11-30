import assert from "node:assert/strict";
import test from "node:test";
import {
  parseOutstandingScheduleCsv,
  parseOutstandingScheduleCsvPreview,
  safeScheduleCsvImportErrorMessage,
  safeScheduleCsvLogMessage,
  ScheduleCsvImportError,
} from "../src/lib/serviceDeskScheduleCsv.ts";

const parseCsv = (csv) => parseOutstandingScheduleCsv(Buffer.from(csv), "schedule.csv");

test("schedule CSV validation distinguishes a missing job ID column", () => {
  assert.throws(
    () => parseCsv("Visit StartDate\n01/10/2026"),
    error => error instanceof ScheduleCsvImportError && error.code === "missing_job_id_column",
  );
});

test("schedule CSV validation distinguishes a missing appointment date column", () => {
  assert.throws(
    () => parseCsv("ID,Job Status\nJ-100,Open"),
    error => error instanceof ScheduleCsvImportError && error.code === "missing_schedule_date_column",
  );
});

test("active visits without job IDs are rejected with an actionable reason", () => {
  assert.throws(
    () => parseCsv("ID,Visit StartDate\n,01/10/2026"),
    error => error instanceof ScheduleCsvImportError && error.code === "missing_job_ids",
  );
});

test("active visits with invalid dates are rejected before they can replace the schedule", () => {
  assert.throws(
    () => parseCsv("ID,Visit StartDate\nJ-100,31/02/2026"),
    error => error instanceof ScheduleCsvImportError && error.code === "invalid_schedule_dates",
  );
});

test("active visits missing both required values report both causes", () => {
  assert.throws(
    () => parseCsv("ID,Visit StartDate\n,not-a-date"),
    error => error instanceof ScheduleCsvImportError && error.code === "missing_job_ids_and_invalid_dates",
  );
});

test("invalid visits report issue counts and physical CSV rows, including quoted multiline records", () => {
  const csv = [
    "ID,Visit StartDate,Visit Status",
    "J-100,01/10/2026,Open",
    ",01/10/2026,Open",
    "J-200,31/02/2026,Open",
    ",31/02/2026,Open",
    'J-300,"not a date',
    'still not a date",Open',
    "",
    ",01/10/2026,Open",
  ].join("\n");

  assert.throws(() => parseCsv(csv), error => {
    assert.ok(error instanceof ScheduleCsvImportError);
    assert.equal(error.code, "missing_job_ids_and_invalid_dates");
    assert.deepEqual(error.issueRows, {
      missingJobIdRows: [3, 5, 9],
      invalidScheduleDateRows: [4, 5, 6],
    });
    const message = safeScheduleCsvImportErrorMessage(error);
    assert.match(message, /Missing job ID: 3 visits \(CSV rows 3, 5, 9\)/);
    assert.match(message, /Invalid appointment date: 3 visits \(CSV rows 4-6\)/);
    return true;
  });
});

test("completed and cancelled visits produce a no-active-visits reason", () => {
  assert.throws(
    () => parseCsv("ID,Visit StartDate,Job Status\nJ-100,,Completed\nJ-200,,Cancelled"),
    error => error instanceof ScheduleCsvImportError && error.code === "no_active_visits",
  );
});

test("valid active visits are parsed and retained", () => {
  const visits = parseCsv("ID,Visit StartDate,Site\nJ-100,01/10/2026,Leeds");

  assert.equal(visits.length, 1);
  assert.equal(visits[0].jobRef, "J-100");
  assert.equal(visits[0].site, "Leeds");
  assert.ok(visits[0].scheduledAt instanceof Date);
});

test("parses Joblogic engineer visits exports using Visit Start", () => {
  const csv = [
    "Job ID,Visit Start,Visit End,Engineer,Site",
    "J-100,16/10/2026 07:00,16/10/2026 08:00,Engineer A,Site A",
    "J-101,16/10/2026 08:00,16/10/2026 09:00,Engineer A,Site B",
    "J-102,16/10/2026 09:00,16/10/2026 10:00,Engineer A,Site C",
    "J-103,16/10/2026 14:00,16/10/2026 15:30,Engineer A,Site D",
    "J-104,16/10/2026 15:30,16/10/2026 16:30,Engineer A,Site E",
    "J-105,19/10/2026 09:00,19/10/2026 10:00,Engineer A,Site F",
  ].join("\n");

  const visits = parseCsv(csv);
  assert.equal(visits.length, 6);
  assert.equal(visits.filter(visit => visit.scheduledAt.toISOString().startsWith("2026-10-16")).length, 5);
  assert.equal(visits.filter(visit => visit.scheduledAt.toISOString().startsWith("2026-10-19")).length, 1);
});

test("schedule previews include valid visits and identify invalid rows without discarding either", () => {
  const preview = parseOutstandingScheduleCsvPreview(Buffer.from([
    "ID,Visit StartDate,Engineer",
    "J-100,01/10/2026,Lee",
    ",02/10/2026,Sam",
    "J-200,31/02/2026,Alex",
  ].join("\n")), "schedule.csv");

  assert.equal(preview.visits.length, 1);
  assert.equal(preview.visits[0].jobRef, "J-100");
  assert.deepEqual(preview.invalidRows, [
    { csvRowNumber: 3, jobRef: null, scheduledValue: "02/10/2026", issues: ["missing_job_id"] },
    { csvRowNumber: 4, jobRef: "J-200", scheduledValue: "31/02/2026", issues: ["invalid_schedule_date"] },
  ]);
});

test("stored import errors are allowlisted before being displayed", () => {
  assert.match(
    safeScheduleCsvLogMessage("One or more active visits are missing a job ID. Add a job ID to each active visit; existing bookings were kept."),
    /missing a job ID/,
  );
  assert.doesNotMatch(
    safeScheduleCsvLogMessage("Database connection failed: private host"),
    /private host/,
  );
  assert.match(
    safeScheduleCsvImportErrorMessage(new Error("parser exposed internal details")),
    /Check its format, headers and quoting/,
  );
});

test("stored diagnostics display only validated row numbers and known issue types", () => {
  const message = safeScheduleCsvLogMessage(
    "One or more active visits are missing a job ID, and one or more have a missing or invalid appointment date. Correct both fields; existing bookings were kept.",
    { issueRows: { missingJobIdRows: [3, 5, 8], invalidScheduleDateRows: [4, 5, 6] } },
  );
  assert.match(message, /Missing job ID: 3 visits \(CSV rows 3, 5, 8\)/);
  assert.match(message, /Invalid appointment date: 3 visits \(CSV rows 4-6\)/);

  const unsafe = safeScheduleCsvLogMessage(
    "Database connection failed: private host",
    { issueRows: { missingJobIdRows: ["private host"], invalidScheduleDateRows: [] } },
  );
  assert.doesNotMatch(unsafe, /private host/);
});