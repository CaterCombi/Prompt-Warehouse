import assert from "node:assert/strict";
import test from "node:test";
import {
  previewScheduleChanges,
  scheduleFingerprint,
} from "../src/lib/serviceDeskSchedulePreview.ts";

const visit = (jobRef, scheduledAt, changes = {}) => ({
  externalId: `joblogic:scheduled:${jobRef.toLowerCase()}:${new Date(scheduledAt).toISOString()}`,
  jobRef,
  jobType: "Repair",
  assetRef: "A-100",
  site: "Leeds",
  engineer: "Lee",
  status: "Open",
  scheduledAt: new Date(scheduledAt),
  ...changes,
});

test("schedule preview classifies added, changed-date updated, changed-details updated, unchanged and removed visits", () => {
  const current = [
    visit("J-100", "2026-10-01T09:00:00Z"),
    visit("J-200", "2026-10-02T09:00:00Z"),
    visit("J-300", "2026-10-03T09:00:00Z"),
    visit("J-400", "2026-10-04T09:00:00Z"),
  ];
  const incoming = [
    visit("J-100", "2026-10-01T09:00:00Z", { engineer: "Morgan" }),
    visit("J-200", "2026-10-02T11:00:00Z"),
    visit("J-300", "2026-10-03T09:00:00Z"),
    visit("J-500", "2026-10-05T09:00:00Z"),
  ];

  const changes = previewScheduleChanges(incoming, current);
  assert.deepEqual(changes.additions.map(row => row.jobRef), ["J-500"]);
  assert.deepEqual(changes.updates.map(change => change.after.jobRef).sort(), ["J-100", "J-200"]);
  assert.deepEqual(changes.removals.map(row => row.jobRef), ["J-400"]);
  assert.equal(changes.unchangedCount, 1);
  assert.equal(changes.updates.find(change => change.after.jobRef === "J-200").before.scheduledAt.toISOString(), "2026-10-02T09:00:00.000Z");
});

test("schedule fingerprints do not depend on row ordering", () => {
  const rows = [
    visit("J-100", "2026-10-01T09:00:00Z"),
    visit("J-200", "2026-10-02T09:00:00Z"),
  ];
  assert.equal(scheduleFingerprint(rows), scheduleFingerprint([...rows].reverse()));
  assert.notEqual(scheduleFingerprint(rows), scheduleFingerprint([rows[0]]));
});

test("ambiguous repeated job references are not guessed as date-change updates", () => {
  const current = [
    visit("J-100", "2026-10-01T09:00:00Z"),
    visit("J-100", "2026-10-02T09:00:00Z"),
  ];
  const incoming = [visit("J-100", "2026-10-03T09:00:00Z")];
  const changes = previewScheduleChanges(incoming, current);
  assert.equal(changes.additions.length, 1);
  assert.equal(changes.updates.length, 0);
  assert.equal(changes.removals.length, 2);
});