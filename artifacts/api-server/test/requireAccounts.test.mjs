import assert from "node:assert/strict";
import test from "node:test";
import { requireAccounts } from "../src/middlewares/requireAccounts.ts";

function invoke(user) {
  const response = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  let continued = false;
  requireAccounts(
    { user },
    response,
    () => {
      continued = true;
    },
  );
  return { response, continued };
}

test("Accounts access is granted to admins and explicitly enabled accounts users", () => {
  assert.equal(invoke({ isAdmin: true, accountsAccess: false }).continued, true);
  assert.equal(invoke({ isAdmin: false, accountsAccess: true }).continued, true);
});

test("Accounts access is denied to ordinary signed-in users", () => {
  const { response, continued } = invoke({ isAdmin: false, accountsAccess: false });
  assert.equal(continued, false);
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.error, "Accounts Desk access is required.");
});
