import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { gcAlerts, gcEvents, gcMandates, gcPayments, gcSettings, gcSubscriptions } from "@workspace/db/schema";
import {
  GoCardlessIntegrationError,
  getGoCardlessClient,
  isGoCardlessConfigured,
  listAllGoCardlessCustomers,
  listAllGoCardlessMandates,
  listAllGoCardlessSubscriptions,
  listGoCardlessEventsSince,
  listGoCardlessPaymentsSince,
  logGoCardlessSchedulerFailure,
} from "../integrations/gocardless.js";
import { resolveHubSpotCompanyMatches } from "../integrations/hubspotAccounts.js";
import { startDailyPolling } from "./serviceDeskSchedulerCore.js";
import { processPendingGoCardlessEvents } from "./gocardlessEvents.js";
import { logger } from "./logger.js";
import {
  GOCARDLESS_CATCHUP_HOUR,
  GOCARDLESS_CATCHUP_MINUTE,
  GOCARDLESS_CATCHUP_TIME_ZONE,
  getGoCardlessCatchupStart,
  getGoCardlessPaymentImportStart,
} from "./gocardlessCore.js";
export {
  GOCARDLESS_CATCHUP_HOUR,
  GOCARDLESS_CATCHUP_MINUTE,
  GOCARDLESS_CATCHUP_TIME_ZONE,
} from "./gocardlessCore.js";
import {
  ensureGoCardlessSettings,
  insertGoCardlessEvents,
  mapGoCardlessCustomer,
  mapGoCardlessEvent,
  mapGoCardlessMandate,
  mapGoCardlessPayment,
  mapGoCardlessSubscription,
  upsertGoCardlessCustomers,
  upsertGoCardlessMandates,
  upsertGoCardlessPayments,
  upsertGoCardlessSubscriptions,
  getPaymentFailureEventCount,
  markGoCardlessEventsProcessed,
  updateGoCardlessPaymentFailure,
} from "./gocardlessStore.js";

const BATCH_SIZE = 100;

type CustomerRaw = Record<string, unknown>;

async function updateSettings(values: Partial<typeof gcSettings.$inferInsert>): Promise<void> {
  await db.insert(gcSettings).values({ id: "default", ...values })
    .onConflictDoUpdate({
      target: gcSettings.id,
      set: { ...values, updatedAt: new Date() },
    });
}

async function importCustomerBatch(rawCustomers: CustomerRaw[]): Promise<void> {
  const matchable = rawCustomers.flatMap(raw => {
    const mapped = mapGoCardlessCustomer(raw);
    return mapped ? [{
      id: mapped.id,
      email: mapped.email,
      companyName: mapped.companyName,
    }] : [];
  });
  let matches = new Map<string, { companyId: string; companyName: string; method: "email" | "exact_name" }>();
  if (matchable.length) {
    try {
      matches = await resolveHubSpotCompanyMatches(matchable);
    } catch (error) {
      logger.warn({
        upstream: "hubspot",
        operation: "initial_customer_match",
        errorType: error instanceof Error ? error.name : "UnknownError",
      }, "GoCardless import could not match customers to HubSpot");
    }
  }

  const mapped = rawCustomers.flatMap(raw => {
    const customer = mapGoCardlessCustomer(raw);
    if (!customer) return [];
    const match = matches.get(customer.id);
    const withMatch = mapGoCardlessCustomer(raw, match);
    return withMatch ? [withMatch] : [];
  });
  await upsertGoCardlessCustomers(mapped);
}

async function importResources<T>(
  iterator: AsyncGenerator<T>,
  map: (value: T) => unknown | null,
  upsert: (values: unknown[]) => Promise<void>,
): Promise<void> {
  let batch: unknown[] = [];
  for await (const value of iterator) {
    const mapped = map(value);
    if (mapped) batch.push(mapped);
    if (batch.length >= BATCH_SIZE) {
      await upsert(batch);
      batch = [];
    }
  }
  if (batch.length) await upsert(batch);
}

function recordValue(recordValue: unknown, key: string): unknown {
  if (!recordValue || typeof recordValue !== "object" || Array.isArray(recordValue)) return undefined;
  return (recordValue as Record<string, unknown>)[key];
}

async function importGoCardlessEventHistory(since: string): Promise<string | null> {
  const failureCauses = new Map<string, { cause: string | null; description: string | null }>();
  let batch: Array<NonNullable<ReturnType<typeof mapGoCardlessEvent>>> = [];
  const storeBatch = async () => {
    if (!batch.length) return;
    const insertedIds = await insertGoCardlessEvents(batch);
    await markGoCardlessEventsProcessed(insertedIds);
    batch = [];
  };

  try {
    for await (const rawEvent of listGoCardlessEventsSince(since)) {
      const mapped = mapGoCardlessEvent(rawEvent, "initial-import", false);
      if (!mapped) continue;
      if (mapped.resourceType === "payments" && mapped.action === "failed" && mapped.resourceId) {
        failureCauses.set(mapped.resourceId, {
          cause: mapped.detailsCause,
          description: mapped.detailsDescription,
        });
      }
      batch.push(mapped);
      if (batch.length >= BATCH_SIZE) await storeBatch();
    }
    await storeBatch();
    for (const [paymentId, failure] of failureCauses) {
      const retryCount = await getPaymentFailureEventCount(paymentId);
      await updateGoCardlessPaymentFailure(
        paymentId,
        failure.cause,
        failure.description,
        retryCount,
      );
    }
    return null;
  } catch (error) {
    await storeBatch().catch(() => undefined);
    logger.warn({
      upstream: "gocardless",
      operation: "historical_event_import",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless payment event history was not fully imported");
    return "Historical event history was unavailable; the customer, mandate, subscription, and payment data was imported.";
  }
}

let importRunning = false;
let catchupRunning = false;

async function performInitialImport(): Promise<void> {
  const startedAt = new Date();
  try {
    await updateSettings({
      lastImportStartedAt: startedAt,
      lastImportFinishedAt: null,
      lastImportStatus: "running",
      lastImportError: null,
    });
    getGoCardlessClient();
    let customerBatch: CustomerRaw[] = [];
    for await (const customer of listAllGoCardlessCustomers()) {
      customerBatch.push(customer);
      if (customerBatch.length >= BATCH_SIZE) {
        await importCustomerBatch(customerBatch);
        customerBatch = [];
      }
    }
    if (customerBatch.length) await importCustomerBatch(customerBatch);

    await importResources(
      listAllGoCardlessMandates(),
      value => mapGoCardlessMandate(value),
      values => upsertGoCardlessMandates(values as Parameters<typeof upsertGoCardlessMandates>[0]),
    );
    await importResources(
      listAllGoCardlessSubscriptions(),
      value => mapGoCardlessSubscription(value),
      values => upsertGoCardlessSubscriptions(values as Parameters<typeof upsertGoCardlessSubscriptions>[0]),
    );

    const paymentStart = getGoCardlessPaymentImportStart().toISOString();
    await importResources(
      listGoCardlessPaymentsSince(paymentStart),
      value => mapGoCardlessPayment(value),
      values => upsertGoCardlessPayments(values as Parameters<typeof upsertGoCardlessPayments>[0]),
    );
    const historyWarning = await importGoCardlessEventHistory(paymentStart);
    await updateSettings({
      lastImportFinishedAt: new Date(),
      lastImportStatus: "succeeded",
      lastImportError: historyWarning,
    });
    logger.info({ operation: "initial_import", status: "success", durationMs: Date.now() - startedAt.getTime() }, "GoCardless initial import completed");
  } catch (error) {
    const safeMessage = error instanceof GoCardlessIntegrationError
      ? error.message
      : "GoCardless import failed. Check the service logs.";
    await updateSettings({
      lastImportFinishedAt: new Date(),
      lastImportStatus: "failed",
      lastImportError: safeMessage,
    });
    logGoCardlessSchedulerFailure("initial_import", error);
  } finally {
    importRunning = false;
  }
}

export async function startGoCardlessInitialImport(): Promise<boolean> {
  if (importRunning) return false;
  if (!isGoCardlessConfigured()) throw new GoCardlessIntegrationError("GoCardless is not configured.", 503);
  importRunning = true;
  void performInitialImport().catch(error => {
    logGoCardlessSchedulerFailure("initial_import", error);
    importRunning = false;
  });
  return true;
}

async function performCatchup(source: "manual" | "scheduled"): Promise<void> {
  const startedAt = new Date();
  try {
    const settings = await ensureGoCardlessSettings();
    const since = getGoCardlessCatchupStart(settings.lastCatchupFinishedAt);
    await updateSettings({
      lastCatchupStartedAt: startedAt,
      lastCatchupStatus: "running",
      lastCatchupError: null,
    });
    getGoCardlessClient();
    const origin = `${source}-catchup`;
    let batch: Array<NonNullable<ReturnType<typeof mapGoCardlessEvent>>> = [];
    for await (const event of listGoCardlessEventsSince(since.toISOString())) {
      const mapped = mapGoCardlessEvent(event, origin, false);
      if (mapped) batch.push(mapped);
      if (batch.length >= BATCH_SIZE) {
        await insertGoCardlessEvents(batch);
        batch = [];
      }
    }
    if (batch.length) await insertGoCardlessEvents(batch);
    await processPendingGoCardlessEvents();
    await updateSettings({
      lastCatchupFinishedAt: new Date(),
      lastCatchupStatus: "succeeded",
      lastCatchupError: null,
    });
    logger.info({
      operation: "catchup",
      source,
      status: "success",
      durationMs: Date.now() - startedAt.getTime(),
    }, "GoCardless catch-up completed");
  } catch (error) {
    const safeMessage = error instanceof GoCardlessIntegrationError
      ? error.message
      : "GoCardless catch-up failed. Check the service logs.";
    await updateSettings({
      lastCatchupStatus: "failed",
      lastCatchupError: safeMessage,
    });
    logGoCardlessSchedulerFailure("catchup", error);
  }
}

export async function startGoCardlessCatchup(source: "manual" | "scheduled" = "manual"): Promise<boolean> {
  if (catchupRunning) return false;
  if (!isGoCardlessConfigured()) throw new GoCardlessIntegrationError("GoCardless is not configured.", 503);
  catchupRunning = true;
  void performCatchup(source).catch(error => {
    logGoCardlessSchedulerFailure("catchup", error);
  }).finally(() => {
    catchupRunning = false;
  });
  return true;
}

export async function getGoCardlessHealth(): Promise<{
  activeMandates: number;
  pendingMandates: number;
  failedPayments: number;
  failedPaymentsAmountPence: number;
  cancelledMandatesLast30Days: number;
  dueNextSevenDaysPence: number;
  openAlerts: number;
}> {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const last30Days = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const [activeMandates, pendingMandates, dueNextSevenDays, openAlerts, failedPaymentEvents, cancelledMandateEvents] = await Promise.all([
    db.select({ value: sql<number>`count(*)::int` }).from(gcMandates).where(eq(gcMandates.status, "active")),
    db.select({ value: sql<number>`count(*)::int` }).from(gcMandates).where(inArray(gcMandates.status, [
      "pending_customer_approval",
      "pending_submission",
      "submitted",
      "created",
    ])),
    db.select({ value: sql<number>`coalesce(sum(${gcSubscriptions.amountPence}), 0)::int` })
      .from(gcSubscriptions)
      .where(and(
        eq(gcSubscriptions.status, "active"),
        gte(gcSubscriptions.upcomingPaymentDate, today),
        lte(gcSubscriptions.upcomingPaymentDate, nextWeek),
      )),
    db.select({ value: sql<number>`count(*)::int` })
      .from(gcAlerts)
      .where(isNull(gcAlerts.acknowledgedAt)),
    db.selectDistinct({ resourceId: gcEvents.resourceId })
      .from(gcEvents)
      .where(and(
        eq(gcEvents.resourceType, "payments"),
        eq(gcEvents.action, "failed"),
        gte(gcEvents.createdAt, last30Days),
      )),
    db.selectDistinct({ resourceId: gcEvents.resourceId })
      .from(gcEvents)
      .where(and(
        eq(gcEvents.resourceType, "mandates"),
        eq(gcEvents.action, "cancelled"),
        gte(gcEvents.createdAt, last30Days),
      )),
  ]);
  const failedPaymentIds = failedPaymentEvents.flatMap(row => row.resourceId ? [row.resourceId] : []);
  const [failedPaymentTotals] = failedPaymentIds.length
    ? await db.select({
      amountPence: sql<number>`coalesce(sum(${gcPayments.amountPence}), 0)::int`,
    }).from(gcPayments).where(inArray(gcPayments.id, failedPaymentIds))
    : [{ amountPence: 0 }];
  return {
    activeMandates: activeMandates[0]?.value ?? 0,
    pendingMandates: pendingMandates[0]?.value ?? 0,
    failedPayments: failedPaymentIds.length,
    failedPaymentsAmountPence: failedPaymentTotals?.amountPence ?? 0,
    cancelledMandatesLast30Days: cancelledMandateEvents.filter(row => row.resourceId).length,
    dueNextSevenDaysPence: dueNextSevenDays[0]?.value ?? 0,
    openAlerts: openAlerts[0]?.value ?? 0,
  };
}

export function scheduleGoCardlessCatchup(): void {
  if (isGoCardlessConfigured()) {
    const processQueue = () => {
      void processPendingGoCardlessEvents();
    };
    processQueue();
    setInterval(processQueue, 60_000).unref();
  }

  if (process.env.NODE_ENV !== "production") {
    logger.info("Nightly GoCardless catch-up is disabled outside production");
    return;
  }
  if (!isGoCardlessConfigured()) {
    logger.info("Nightly GoCardless catch-up is disabled because GoCardless credentials are incomplete");
    return;
  }

  const runCatchup = async () => {
    try {
      await startGoCardlessCatchup("scheduled");
    } catch (error) {
      logGoCardlessSchedulerFailure("scheduled_catchup", error);
    }
  };
  startDailyPolling(
    runCatchup,
    GOCARDLESS_CATCHUP_TIME_ZONE,
    GOCARDLESS_CATCHUP_HOUR,
    GOCARDLESS_CATCHUP_MINUTE,
    error => logGoCardlessSchedulerFailure("scheduled_catchup", error),
  );
  logger.info({
    hour: GOCARDLESS_CATCHUP_HOUR,
    minute: GOCARDLESS_CATCHUP_MINUTE,
    timeZone: GOCARDLESS_CATCHUP_TIME_ZONE,
  }, "Nightly GoCardless catch-up scheduled");
}

export function isGoCardlessImportRunning(): boolean {
  return importRunning;
}

export function isGoCardlessCatchupRunning(): boolean {
  return catchupRunning;
}
