import assert from "node:assert/strict";
import test from "node:test";
import {
  CreditsafeError,
  searchCreditsafeCompanies,
} from "../src/integrations/creditsafe.ts";

const logger = {
  info(fields, message) { this.entries.push({ fields, message }); },
  warn() {},
  error() {},
  entries: [],
};

test("rejects invalid number-like searches before making a provider request", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("Provider must not be called");
  };
  try {
    await assert.rejects(
      searchCreditsafeCompanies("SC123", logger),
      error => error instanceof CreditsafeError && /valid UK company number/.test(error.message),
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("caches tokens, refreshes once after an endpoint 401, and never retries failed authentication", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalEnv = {
    username: process.env.CREDITSAFE_USERNAME,
    password: process.env.CREDITSAFE_PASSWORD,
    environment: process.env.CREDITSAFE_ENV,
  };
  process.env.CREDITSAFE_USERNAME = "test-user";
  process.env.CREDITSAFE_PASSWORD = "test-password";
  process.env.CREDITSAFE_ENV = "sandbox";
  logger.entries.length = 0;

  let authAttempts = 0;
  let authFailures = 0;
  const searchAttempts = new Map();
  globalThis.setTimeout = (callback) => originalSetTimeout(callback, 0);
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/authenticate")) {
      authAttempts += 1;
      if (authFailures > 0) {
        authFailures -= 1;
        return new Response("{}", { status: 401 });
      }
      return Response.json({ token: `fake-token-${authAttempts}` });
    }
    if (parsed.pathname.endsWith("/companies/searchcriteria")) {
      return Response.json({ fields: ["regNo", "companyName"] });
    }
    if (parsed.pathname.endsWith("/companies")) {
      const query = parsed.searchParams.get("name") ?? parsed.searchParams.get("regNo") ?? "";
      const count = (searchAttempts.get(query) ?? 0) + 1;
      searchAttempts.set(query, count);
      const token = new Headers(init.headers).get("Authorization");
      if (query === "refresh-test" && count === 1) {
        return new Response("{}", { status: 401 });
      }
      if (query === "login-failure-test") {
        authFailures = 1;
        return new Response("{}", { status: 401 });
      }
      if (query === "rate-limit-test" && count < 3) {
        return new Response("{}", { status: 429 });
      }
      assert.ok(token?.startsWith("Bearer fake-token-"));
      return Response.json({
        companies: [{
          connectId: "GB-123",
          regNo: "00123456",
          name: "Example Ltd",
          companyStatus: { status: "Active" },
        }],
      });
    }
    throw new Error(`Unexpected endpoint: ${parsed.pathname}`);
  };

  try {
    await searchCreditsafeCompanies("first-test", logger);
    await searchCreditsafeCompanies("second-test", logger);
    assert.equal(authAttempts, 1, "the cached token should be reused");

    await searchCreditsafeCompanies("refresh-test", logger);
    assert.equal(authAttempts, 2, "an endpoint 401 should cause one fresh login");

    await assert.rejects(
      searchCreditsafeCompanies("login-failure-test", logger),
      error => error instanceof CreditsafeError && /login failed/i.test(error.message),
    );
    assert.equal(authAttempts, 3, "a failed /authenticate response must not loop");

    await searchCreditsafeCompanies("rate-limit-test", logger);
    assert.equal(authAttempts, 4);
    assert.equal(searchAttempts.get("rate-limit-test"), 3, "429 retries are limited to three attempts");
    assert.ok(logger.entries.every(entry => !JSON.stringify(entry).includes("fake-token")));
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    if (originalEnv.username === undefined) delete process.env.CREDITSAFE_USERNAME;
    else process.env.CREDITSAFE_USERNAME = originalEnv.username;
    if (originalEnv.password === undefined) delete process.env.CREDITSAFE_PASSWORD;
    else process.env.CREDITSAFE_PASSWORD = originalEnv.password;
    if (originalEnv.environment === undefined) delete process.env.CREDITSAFE_ENV;
    else process.env.CREDITSAFE_ENV = originalEnv.environment;
  }
});
