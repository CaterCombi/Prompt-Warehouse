import assert from "node:assert/strict";
import test from "node:test";
import {
  createNonOverlappingRunner,
  DAILY_FTP_REFRESH_HOUR,
  DAILY_FTP_REFRESH_MINUTE,
  DAILY_FTP_REFRESH_TIME_ZONE,
  DAILY_RENTAL_REMINDER_HOUR,
  DAILY_RENTAL_REMINDER_MINUTE,
  DAILY_RENTAL_REMINDER_TIME_ZONE,
  nextDailyRunAt,
  DEFAULT_FTP_POLL_INTERVAL_MINUTES,
  resolveFtpPollIntervalMs,
  startDailyPolling,
  startFtpPolling,
} from "../src/lib/serviceDeskSchedulerCore.ts";

const minute = 60_000;

test("FTP polling defaults to 15 minutes and accepts a configured interval", () => {
  assert.equal(DEFAULT_FTP_POLL_INTERVAL_MINUTES, 15);
  assert.equal(resolveFtpPollIntervalMs(undefined), 15 * minute);
  assert.equal(resolveFtpPollIntervalMs(" 30 "), 30 * minute);
});

test("FTP polling rejects invalid or unsafe intervals", () => {
  for (const value of ["0", "-2", "1.5", "abc", "1441"]) {
    assert.throws(() => resolveFtpPollIntervalMs(value), /SERVICE_DESK_FTP_POLL_INTERVAL_MINUTES/);
  }
});

test("daily FTP refresh defaults to 09:15 Europe/London", () => {
  assert.equal(DAILY_FTP_REFRESH_TIME_ZONE, "Europe/London");
  assert.equal(DAILY_FTP_REFRESH_HOUR, 9);
  assert.equal(DAILY_FTP_REFRESH_MINUTE, 15);
});

test("rental service reminders are scheduled for 10:00 Europe/London year-round", () => {
  assert.equal(DAILY_RENTAL_REMINDER_TIME_ZONE, "Europe/London");
  assert.equal(DAILY_RENTAL_REMINDER_HOUR, 10);
  assert.equal(DAILY_RENTAL_REMINDER_MINUTE, 0);
  assert.equal(
    nextDailyRunAt(new Date("2026-10-02T07:00:00.000Z"), DAILY_RENTAL_REMINDER_TIME_ZONE, DAILY_RENTAL_REMINDER_HOUR, DAILY_RENTAL_REMINDER_MINUTE).toISOString(),
    "2026-10-02T09:00:00.000Z",
  );
  assert.equal(
    nextDailyRunAt(new Date("2026-10-25T08:30:00.000Z"), DAILY_RENTAL_REMINDER_TIME_ZONE, DAILY_RENTAL_REMINDER_HOUR, DAILY_RENTAL_REMINDER_MINUTE).toISOString(),
    "2026-10-25T10:00:00.000Z",
  );
});

test("daily FTP refresh schedules the next 09:15 London time and handles daylight-saving changes", () => {
  assert.equal(
    nextDailyRunAt(new Date("2026-10-02T07:00:00.000Z"), "Europe/London", 9, 15).toISOString(),
    "2026-10-02T08:15:00.000Z",
  );
  assert.equal(
    nextDailyRunAt(new Date("2026-10-02T08:30:00.000Z"), "Europe/London", 9, 15).toISOString(),
    "2026-10-03T08:15:00.000Z",
  );
  assert.equal(
    nextDailyRunAt(new Date("2026-03-28T09:30:00.000Z"), "Europe/London", 9, 15).toISOString(),
    "2026-03-29T08:15:00.000Z",
  );
  assert.equal(
    nextDailyRunAt(new Date("2026-12-15T08:00:00.000Z"), "Europe/London", 9, 15).toISOString(),
    "2026-12-15T09:15:00.000Z",
  );
});

test("daily FTP polling reschedules for the next local day after running", async () => {
  let now = new Date("2026-10-02T07:00:00.000Z");
  const delays = [];
  const callbacks = [];
  let unrefCalls = 0;
  let runs = 0;

  startDailyPolling(
    async () => {
      runs += 1;
      now = new Date("2026-10-02T08:15:00.000Z");
    },
    "Europe/London",
    9,
    15,
    error => { throw error; },
    (callback, delay) => {
      callbacks.push(callback);
      delays.push(delay);
      return { unref() { unrefCalls += 1; } };
    },
    () => now,
  );

  assert.equal(delays[0], 75 * minute);
  assert.equal(unrefCalls, 1);
  callbacks[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);
  assert.equal(delays[1], 24 * 60 * minute);
  assert.equal(unrefCalls, 2);
});

test("FTP polling starts immediately and schedules later polls at the configured interval", async () => {
  let nextPoll;
  let configuredInterval;
  let unrefCalled = false;
  let imports = 0;

  startFtpPolling(
    async () => { imports += 1; },
    resolveFtpPollIntervalMs("5"),
    error => { throw error; },
    (callback, intervalMs) => {
      nextPoll = callback;
      configuredInterval = intervalMs;
      return { unref() { unrefCalled = true; } };
    },
  );

  assert.equal(configuredInterval, 5 * minute);
  assert.equal(unrefCalled, true);
  assert.equal(imports, 1);
  await new Promise(resolve => setImmediate(resolve));
  nextPoll();
  assert.equal(imports, 2);
});

test("an initial FTP poll failure is handled and later polls can still run", async () => {
  let nextPoll;
  const errors = [];
  let attempts = 0;

  startFtpPolling(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary FTP failure");
    },
    minute,
    error => errors.push(error),
    callback => {
      nextPoll = callback;
      return { unref() {} };
    },
  );

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "temporary FTP failure");

  nextPoll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(errors.length, 1);
});

test("a timed FTP poll does not overlap the immediate startup poll", async () => {
  let nextPoll;
  let releaseFirst;
  let attempts = 0;

  startFtpPolling(
    () => {
      attempts += 1;
      if (attempts === 1) return new Promise(resolve => { releaseFirst = resolve; });
      return Promise.resolve();
    },
    minute,
    error => { throw error; },
    callback => {
      nextPoll = callback;
      return { unref() {} };
    },
  );

  assert.equal(attempts, 1);
  nextPoll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);

  releaseFirst();
  await new Promise(resolve => setImmediate(resolve));
  nextPoll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
});

test("shared ingestion runner prevents overlapping FTP and HubSpot syncs", async () => {
  const runWithLock = createNonOverlappingRunner();
  let releaseFirst;
  const first = runWithLock(() => new Promise(resolve => { releaseFirst = resolve; }));

  assert.deepEqual(await runWithLock(async () => "overlap"), { locked: true });
  releaseFirst("finished");
  assert.deepEqual(await first, { locked: false, value: "finished" });
  assert.deepEqual(await runWithLock(async () => "next"), { locked: false, value: "next" });
});