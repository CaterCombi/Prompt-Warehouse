import assert from "node:assert/strict";
import test from "node:test";
import { requireManager } from "../src/middlewares/requireManager.ts";

function responseRecorder() {
  return {
    statusCode: 200,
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
}

test("manager-only routes admit the manager account and reject other signed-in users", () => {
  let managerNextCalled = false;
  const managerResponse = responseRecorder();
  requireManager(
    { user: { username: "manager" } },
    managerResponse,
    () => { managerNextCalled = true; },
  );
  assert.equal(managerNextCalled, true);
  assert.equal(managerResponse.statusCode, 200);

  let operatorNextCalled = false;
  const operatorResponse = responseRecorder();
  requireManager(
    { user: { username: "admin" } },
    operatorResponse,
    () => { operatorNextCalled = true; },
  );
  assert.equal(operatorNextCalled, false);
  assert.equal(operatorResponse.statusCode, 403);
  assert.deepEqual(operatorResponse.body, { error: "Manager access is required." });
});
