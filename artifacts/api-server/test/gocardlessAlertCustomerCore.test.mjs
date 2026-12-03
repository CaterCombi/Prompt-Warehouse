import assert from "node:assert/strict";
import test from "node:test";
import { resolveGoCardlessAlertCustomerId } from "../src/lib/gocardlessAlertCustomerCore.ts";

test("uses a customer ID already present on the event without provider lookup", async () => {
  const resolved = await resolveGoCardlessAlertCustomerId({
    resourceType: "mandates",
    resourceId: "MD123",
    customerId: "CU123",
    rawEvent: {},
  }, async () => {
    throw new Error("lookup should not be called");
  });

  assert.equal(resolved, "CU123");
});

test("resolves mandate events through the linked customer when the webhook omits it", async () => {
  const calls = [];
  const resolved = await resolveGoCardlessAlertCustomerId({
    resourceType: "mandates",
    resourceId: "MD123",
    customerId: null,
    rawEvent: {},
  }, async (resourceType, resourceId) => {
    calls.push(`${resourceType}:${resourceId}`);
    return { id: resourceId, links: { customer: "CU123" } };
  });

  assert.equal(resolved, "CU123");
  assert.deepEqual(calls, ["mandates:MD123"]);
});

test("resolves payment events through their mandate when needed", async () => {
  const calls = [];
  const resolved = await resolveGoCardlessAlertCustomerId({
    resourceType: "payments",
    resourceId: "PM123",
    customerId: null,
    rawEvent: {},
  }, async (resourceType, resourceId) => {
    calls.push(`${resourceType}:${resourceId}`);
    return resourceType === "payments"
      ? { id: resourceId, links: { mandate: "MD123" } }
      : { id: resourceId, links: { customer: "CU123" } };
  });

  assert.equal(resolved, "CU123");
  assert.deepEqual(calls, ["payments:PM123", "mandates:MD123"]);
});

test("does not guess a customer for unsupported or unlinked events", async () => {
  const unresolved = await resolveGoCardlessAlertCustomerId({
    resourceType: "unknown",
    resourceId: "R123",
    customerId: null,
    rawEvent: {},
  }, async () => {
    throw new Error("lookup should not be called");
  });

  assert.equal(unresolved, null);
});
