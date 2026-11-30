import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRentalReminderEmail,
  getUpcomingServiceAnniversary,
  normaliseReminderAssetRef,
  parseReminderAssetRefs,
} from "../src/lib/serviceDeskReminderCore.ts";

test("anniversary dates use London calendar days and find the next service date", () => {
  assert.deepEqual(
    getUpcomingServiceAnniversary(
      new Date("2025-10-01T23:30:00.000Z"),
      new Date("2026-09-02T12:00:00.000Z"),
    ),
    { dueDate: "2026-10-02", daysUntilDue: 30 },
  );
});

test("a reminder is not due one day after the 30-day window", () => {
  assert.deepEqual(
    getUpcomingServiceAnniversary(
      new Date("2025-10-01T23:30:00.000Z"),
      new Date("2026-09-03T12:00:00.000Z"),
    ),
    { dueDate: "2026-10-02", daysUntilDue: 29 },
  );
});

test("February 29 installations use February 28 in non-leap years", () => {
  assert.deepEqual(
    getUpcomingServiceAnniversary(
      new Date("2024-02-29T12:00:00.000Z"),
      new Date("2027-01-29T12:00:00.000Z"),
    ),
    { dueDate: "2027-02-28", daysUntilDue: 30 },
  );
});

test("future installation dates are not treated as past anniversaries", () => {
  assert.equal(
    getUpcomingServiceAnniversary(
      new Date("2026-10-03T12:00:00.000Z"),
      new Date("2026-10-02T12:00:00.000Z"),
    ),
    null,
  );
});

test("asset references match the Service Desk's leading-zero and separator rules", () => {
  assert.equal(normaliseReminderAssetRef(" 004112 "), "4112");
  assert.deepEqual(parseReminderAssetRefs("004112, 4113 - 4114"), ["4112", "4113", "4114"]);
});

test("reminder emails include the service date and available asset details", () => {
  const email = buildRentalReminderEmail(
    { assetRef: "004112", customer: "North Site", description: "Combi oven" },
    new Date("2025-10-01T23:30:00.000Z"),
    "2026-10-02",
    30,
  );

  assert.equal(email.subject, "Annual rental service due in 30 days — 004112");
  assert.match(email.content, /due in 30 days, on 2 October 2026/);
  assert.match(email.content, /Installation date: 2 October 2025/);
  assert.match(email.content, /Site\/customer: North Site/);
  assert.match(email.content, /Equipment: Combi oven/);
});