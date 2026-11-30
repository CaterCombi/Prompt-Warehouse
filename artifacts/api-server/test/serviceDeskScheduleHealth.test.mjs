import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveServiceDeskScheduleHealth,
  SERVICE_DESK_SCHEDULE_FRESHNESS_HOURS,
} from "../src/lib/serviceDeskScheduleHealth.ts";

const now = new Date("2026-09-28T12:00:00.000Z");
const record = (hoursAgo, status, rowsImported = 10) => ({
  createdAt: new Date(now.getTime() - hoursAgo * 60 * 60 * 1000),
  status,
  rowsImported,
});

test("a recent successful schedule import is fresh", () => {
  const result = deriveServiceDeskScheduleHealth(
    [record(2, "success")],
    [record(0.25, "success")],
    now,
  );

  assert.equal(SERVICE_DESK_SCHEDULE_FRESHNESS_HOURS, 24);
  assert.equal(result.freshness, "fresh");
  assert.equal(result.consecutivePollFailures, 0);
  assert.equal(result.lastSuccessfulImportAt.toISOString(), record(2, "success").createdAt.toISOString());
});

test("a schedule import older than the freshness window is stale", () => {
  const result = deriveServiceDeskScheduleHealth([record(25, "success")], [], now);

  assert.equal(result.freshness, "stale");
});

test("repeated FTP poll failures report their consecutive count and timestamp", () => {
  const failures = [record(0.25, "error"), record(0.5, "error"), record(0.75, "error")];
  const result = deriveServiceDeskScheduleHealth([record(1, "success")], failures, now);

  assert.equal(result.consecutivePollFailures, 3);
  assert.equal(result.lastPollFailureAt.toISOString(), failures[0].createdAt.toISOString());
});

test("a later successful import clears the prior poll failure warning", () => {
  const latestFailure = record(1, "error");
  const recoveredImport = record(0.5, "success", 12);
  const result = deriveServiceDeskScheduleHealth(
    [recoveredImport, record(30, "success")],
    [latestFailure, record(2, "error")],
    now,
  );

  assert.equal(result.freshness, "fresh");
  assert.equal(result.consecutivePollFailures, 0);
  assert.equal(result.lastPollFailureAt, null);
});

test("an empty import does not count as the last successful schedule snapshot", () => {
  const result = deriveServiceDeskScheduleHealth(
    [record(0, "empty", 0), record(26, "success", 8)],
    [],
    now,
  );

  assert.equal(result.freshness, "stale");
  assert.equal(result.lastSuccessfulImportAt.toISOString(), record(26, "success", 8).createdAt.toISOString());
});

test("a legacy FTP import without a row count still provides its time and source", () => {
  const legacyImport = {
    createdAt: new Date("2026-09-26T10:46:00.000Z"),
    status: "success",
    rowsImported: null,
    source: "ftps",
  };
  const result = deriveServiceDeskScheduleHealth([legacyImport], [], now);

  assert.equal(result.freshness, "stale");
  assert.equal(result.latestSuccessfulImport.source, "ftps");
  assert.equal(result.lastSuccessfulImportAt.toISOString(), legacyImport.createdAt.toISOString());
});