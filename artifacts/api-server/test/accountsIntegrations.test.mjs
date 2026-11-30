import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import * as webhooks from "gocardless-nodejs/webhooks";
import {
  companiesHouseBasicAuthorization,
  isValidCompaniesHouseNumber,
  mapCompaniesHouseCompany,
  mapCompaniesHouseSearchItems,
} from "../src/integrations/companiesHouseCore.ts";
import {
  GOCARDLESS_CATCHUP_HOUR,
  GOCARDLESS_CATCHUP_MINUTE,
  GOCARDLESS_CATCHUP_TIME_ZONE,
  GOCARDLESS_PAGE_SIZE,
  classifyGoCardlessAlert,
  getGoCardlessCatchupStart,
  getGoCardlessPaymentImportStart,
  getNextGoCardlessCursor,
  goCardlessEventOriginMatchesEnvironment,
  mapGoCardlessEvent,
  mapGoCardlessPayment,
  uniqueGoCardlessEventsById,
} from "../src/lib/gocardlessCore.ts";

test("Companies House company numbers are validated without rejecting prefixed UK numbers", () => {
  assert.equal(isValidCompaniesHouseNumber("SC123456"), true);
  assert.equal(isValidCompaniesHouseNumber("00123456"), true);
  assert.equal(isValidCompaniesHouseNumber("SC 123456"), false);
  assert.equal(isValidCompaniesHouseNumber(""), false);
  assert.equal(isValidCompaniesHouseNumber("NOT/SAFE"), false);
});

test("Companies House API keys are encoded for Basic auth without a password", () => {
  assert.equal(
    companiesHouseBasicAuthorization("test-only-api-key"),
    `Basic ${Buffer.from("test-only-api-key:").toString("base64")}`,
  );
});

test("Companies House search and profile mapping keep only the public fields required by Accounts", () => {
  assert.deepEqual(mapCompaniesHouseSearchItems([
    { title: "Example Ltd", company_number: "00123456", company_status: "active", address_snippet: "London" },
    { title: "Missing number" },
  ]), [{
    companyNumber: "00123456",
    companyName: "Example Ltd",
    companyStatus: "active",
    companyType: null,
    incorporatedOn: null,
    address: "London",
  }]);

  const company = mapCompaniesHouseCompany({
    company_name: "Example Ltd",
    company_status: "active",
    company_type: "ltd",
    date_of_creation: "2018-05-02",
    jurisdiction: "england-wales",
    sic_codes: ["56103"],
    registered_office_address: { address_line_1: "1 Example Street", locality: "London" },
    accounts: {
      last_accounts: { made_up_to: "2025-05-31", overdue: false },
      next_due: "2026-02-28",
      accounting_reference_date: { day: "31", month: "05" },
    },
    confirmation_statement: { last_made_up_to: "2025-05-31", next_due: "2026-06-14", overdue: true },
    has_charges: true,
    has_insolvency_history: false,
  }, [
    { name: "Jane Example", officer_role: "director", appointed_on: "2020-01-01", nationality: "British", date_of_birth: { month: 4, year: 1980 } },
    { name: "Incomplete officer" },
  ], [
    { category: "accounts", date: "2025-05-31", description: "Accounts filed", type: "AA", action_date: "2025-06-01" },
    { category: "accounts" },
  ], "2026-11-30T12:00:00.000Z", "00123456");

  assert.equal(company.companyNumber, "00123456");
  assert.deepEqual(company.registeredOfficeAddress, ["1 Example Street", "London"]);
  assert.deepEqual(company.sicCodes, ["56103"]);
  assert.equal(company.accounts.accountingReferenceDate, "31/05");
  assert.equal(company.confirmationStatement.overdue, true);
  assert.equal(company.hasCharges, true);
  assert.deepEqual(company.officers, [{
    name: "Jane Example",
    role: "director",
    appointedOn: "2020-01-01",
    resignedOn: null,
    nationality: "British",
    occupation: null,
  }]);
  assert.equal(JSON.stringify(company).includes("date_of_birth"), false);
  assert.equal(company.filings.length, 1);
  assert.equal(company.source, "Companies House");
});

test("GoCardless environment origin comparison distinguishes sandbox and live", () => {
  assert.equal(goCardlessEventOriginMatchesEnvironment("https://api-sandbox.gocardless.com", "sandbox"), true);
  assert.equal(goCardlessEventOriginMatchesEnvironment("https://api.gocardless.com", "sandbox"), false);
  assert.equal(goCardlessEventOriginMatchesEnvironment("live", "live"), true);
  assert.equal(goCardlessEventOriginMatchesEnvironment(null, "sandbox"), false);
});

test("GoCardless event storage allowlists fields and amounts remain in pence", () => {
  const event = mapGoCardlessEvent({
    id: "EV123",
    resource_type: "payments",
    action: "failed",
    created_at: "2026-11-30T10:00:00Z",
    links: {
      customer: "CU123",
      payment: "PM123",
      customer_bank_account: "do-not-store-this",
    },
    details: {
      cause: "insufficient_funds",
      description: "Payment failed",
      account_number: "do-not-store-this",
    },
    account_number: "do-not-store-this",
  }, "https://api-sandbox.gocardless.com", false);
  const payment = mapGoCardlessPayment({
    id: "PM123",
    amount: 4599,
    currency: "GBP",
    status: "failed",
    charge_date: "2026-11-28",
    will_attempt_retry: true,
    links: { mandate: "MD123" },
  }, "insufficient_funds", "Insufficient funds");

  assert.equal(event.id, "EV123");
  assert.deepEqual(event.rawEvent.links, { customer: "CU123", payment: "PM123" });
  assert.deepEqual(event.rawEvent.details, { cause: "insufficient_funds", description: "Payment failed" });
  assert.equal(JSON.stringify(event.rawEvent).includes("do-not-store-this"), false);
  assert.equal(payment.amountPence, 4599);
  assert.equal(payment.currency, "GBP");
  assert.equal(payment.failureCause, "insufficient_funds");
  assert.equal(payment.failureDescription, "Insufficient funds");
  assert.equal(payment.willAttemptRetry, true);
});

test("GoCardless failure events classify red and amber rules without alerting ordinary events", () => {
  assert.deepEqual(classifyGoCardlessAlert("payments", "failed"), { severity: "red", kind: "payment_failed" });
  assert.deepEqual(classifyGoCardlessAlert("payments", "charged_back"), { severity: "red", kind: "payment_charged_back" });
  assert.deepEqual(classifyGoCardlessAlert("payments", "late_failure_settled"), { severity: "red", kind: "late_payment_failure" });
  assert.deepEqual(classifyGoCardlessAlert("payments", "resubmission_requested"), { severity: "amber", kind: "payment_resubmission" });
  assert.deepEqual(classifyGoCardlessAlert("payments", "unknown_failure_action"), { severity: "amber", kind: "payment_failure_other" });
  assert.deepEqual(classifyGoCardlessAlert("mandates", "blocked"), { severity: "red", kind: "mandate_inactive" });
  assert.deepEqual(classifyGoCardlessAlert("subscriptions", "cancelled"), { severity: "amber", kind: "subscription_cancelled" });
  assert.deepEqual(classifyGoCardlessAlert("mandates", "active"), { severity: "green", kind: "mandate_active" });
  assert.equal(classifyGoCardlessAlert("payments", "paid"), null);
  assert.equal(classifyGoCardlessAlert("new_resource", "failed"), null);
});

test("GoCardless webhook SDK verifies valid signatures and rejects tampering", () => {
  const secret = "test-only-webhook-secret";
  const body = Buffer.from(JSON.stringify({ events: [{ id: "EV-test", resource_type: "unknown", action: "new_action" }] }));
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const parsed = webhooks.parse(body, secret, signature);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, "EV-test");
  assert.throws(() => webhooks.parse(body, secret, "00".repeat(32)), { name: "InvalidSignatureError" });
});

test("GoCardless pagination uses the provider cursor and event IDs deduplicate", () => {
  assert.equal(GOCARDLESS_PAGE_SIZE, 500);
  assert.equal(getNextGoCardlessCursor({ meta: { cursors: { after: "cursor-2" } } }), "cursor-2");
  assert.equal(getNextGoCardlessCursor({ meta: { cursors: { after: null } } }), undefined);
  assert.deepEqual(uniqueGoCardlessEventsById([
    { id: "EV1", action: "failed" },
    { id: "EV1", action: "failed" },
    { id: "EV2", action: "cancelled" },
  ]), [
    { id: "EV1", action: "failed" },
    { id: "EV2", action: "cancelled" },
  ]);
});

test("GoCardless imports use a rolling 12-month payment window and preserve the last catch-up cursor", () => {
  const now = new Date("2026-11-30T16:00:00.000Z");
  assert.equal(getGoCardlessPaymentImportStart(now).toISOString(), "2025-11-30T16:00:00.000Z");
  assert.equal(getGoCardlessCatchupStart(null, now).toISOString(), "2026-11-30T15:55:00.000Z");
  const checkpoint = new Date("2026-11-29T02:00:00.000Z");
  assert.equal(getGoCardlessCatchupStart(checkpoint, now), checkpoint);
});

test("GoCardless nightly catch-up is scheduled at 02:00 London time", () => {
  assert.equal(GOCARDLESS_CATCHUP_TIME_ZONE, "Europe/London");
  assert.equal(GOCARDLESS_CATCHUP_HOUR, 2);
  assert.equal(GOCARDLESS_CATCHUP_MINUTE, 0);
});
