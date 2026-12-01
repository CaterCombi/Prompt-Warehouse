import assert from "node:assert/strict";
import test from "node:test";
import { prepareManualAllJobsReportObservation } from "../src/lib/serviceDeskManualAllJobsImportCore.ts";

test("manual All Jobs uploads use the received date and keep manual provenance", () => {
  const receivedAt = new Date("2026-12-01T09:00:00.000Z");
  const result = prepareManualAllJobsReportObservation(
    "All_Jobs_Report_(Standard)_1796115480867.csv",
    receivedAt,
    35,
  );

  assert.equal(result.filename, "All Jobs 2026-12-01.csv");
  assert.equal(result.uploadedFilename, "All_Jobs_Report_(Standard)_1796115480867.csv");
  assert.equal(result.source, "manual_upload");
  assert.equal(result.observation.status, "fresh");
  assert.equal(result.observation.sourceModifiedAt, receivedAt.toISOString());
});

test("manual freshness cannot be set from an unrelated CSV filename", () => {
  assert.throws(
    () => prepareManualAllJobsReportObservation(
      "Outstanding_Jobs.csv",
      new Date("2026-12-01T09:00:00.000Z"),
      35,
    ),
    /Joblogic All Jobs CSV/,
  );
});
