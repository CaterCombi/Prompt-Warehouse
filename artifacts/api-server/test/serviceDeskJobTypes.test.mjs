import assert from "node:assert/strict";
import test from "node:test";
import { canonicalServiceDeskJobType } from "../src/lib/serviceDeskJobTypes.ts";

test("blank installation job types use the Joblogic installation reference", () => {
  assert.equal(canonicalServiceDeskJobType(null, "INST003441"), "Rental installation");
  assert.equal(canonicalServiceDeskJobType("  ", "inst003442"), "Rental installation");
});

test("an explicit Joblogic job type takes precedence over its reference prefix", () => {
  assert.equal(canonicalServiceDeskJobType("Rental repair", "INST003441"), "Rental repair");
});

test("blank job types without an installation reference retain the current fallback", () => {
  assert.equal(canonicalServiceDeskJobType(null, "REP003441"), "Rental repair");
});
