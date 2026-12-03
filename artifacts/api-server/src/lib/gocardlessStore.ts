import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  gcAlerts,
  gcCustomers,
  gcEvents,
  gcMandates,
  gcPayments,
  gcSettings,
  gcSubscriptions,
} from "@workspace/db/schema";
import {
  getGoCardlessCustomerName,
  uniqueGoCardlessEventsById,
} from "./gocardlessCore.js";
export {
  getGoCardlessCustomerName,
  mapGoCardlessCustomer,
  mapGoCardlessEvent,
  mapGoCardlessMandate,
  mapGoCardlessPayment,
  mapGoCardlessSubscription,
} from "./gocardlessCore.js";
import {
  mapGoCardlessCustomer,
  mapGoCardlessEvent,
  mapGoCardlessMandate,
  mapGoCardlessPayment,
  mapGoCardlessSubscription,
} from "./gocardlessCore.js";

export async function ensureGoCardlessSettings() {
  await db.insert(gcSettings).values({ id: "default" }).onConflictDoNothing();
  const [settings] = await db.select().from(gcSettings).where(eq(gcSettings.id, "default")).limit(1);
  if (!settings) throw new Error("GoCardless settings row could not be initialized");
  return settings;
}

async function bulkUpsert<T extends { id: string }>(
  values: T[],
  insertRows: (rows: T[]) => Promise<unknown>,
): Promise<void> {
  for (let index = 0; index < values.length; index += 100) {
    await insertRows(values.slice(index, index + 100));
  }
}

export async function upsertGoCardlessCustomers(
  values: Array<NonNullable<ReturnType<typeof mapGoCardlessCustomer>>>,
): Promise<void> {
  if (!values.length) return;
  const existingManualRows = await db.select({
    id: gcCustomers.id,
    hubspotCompanyId: gcCustomers.hubspotCompanyId,
    hubspotCompanyName: gcCustomers.hubspotCompanyName,
  }).from(gcCustomers).where(and(
    inArray(gcCustomers.id, values.map(value => value.id)),
    eq(gcCustomers.matchMethod, "manual"),
  ));
  const manualRows = new Map(existingManualRows.map(row => [row.id, {
    companyId: row.hubspotCompanyId,
    companyName: row.hubspotCompanyName,
  }]));
  const safeValues = values.map(value => manualRows.has(value.id)
    ? {
      ...value,
      hubspotCompanyId: manualRows.get(value.id)?.companyId ?? null,
      hubspotCompanyName: manualRows.get(value.id)?.companyName ?? null,
      matchMethod: "manual",
    }
    : value);
  await bulkUpsert(safeValues, rows => db.insert(gcCustomers).values(rows).onConflictDoUpdate({
    target: gcCustomers.id,
    set: {
      companyName: sql`excluded.company_name`,
      givenName: sql`excluded.given_name`,
      familyName: sql`excluded.family_name`,
      email: sql`excluded.email`,
      createdAt: sql`excluded.created_at`,
      hubspotCompanyId: sql`excluded.hubspot_company_id`,
      hubspotCompanyName: sql`excluded.hubspot_company_name`,
      matchMethod: sql`excluded.match_method`,
      updatedAt: new Date(),
    },
  }));
}

export async function upsertGoCardlessMandates(values: Array<NonNullable<ReturnType<typeof mapGoCardlessMandate>>>): Promise<void> {
  await bulkUpsert(values, rows => db.insert(gcMandates).values(rows).onConflictDoUpdate({
    target: gcMandates.id,
    set: {
      customerId: sql`excluded.customer_id`,
      status: sql`excluded.status`,
      scheme: sql`excluded.scheme`,
      reference: sql`excluded.reference`,
      nextPossibleChargeDate: sql`excluded.next_possible_charge_date`,
      createdAt: sql`excluded.created_at`,
      updatedAt: new Date(),
    },
  }));
}

export async function upsertGoCardlessSubscriptions(values: Array<NonNullable<ReturnType<typeof mapGoCardlessSubscription>>>): Promise<void> {
  await bulkUpsert(values, rows => db.insert(gcSubscriptions).values(rows).onConflictDoUpdate({
    target: gcSubscriptions.id,
    set: {
      mandateId: sql`excluded.mandate_id`,
      name: sql`excluded.name`,
      amountPence: sql`excluded.amount_pence`,
      currency: sql`excluded.currency`,
      intervalUnit: sql`excluded.interval_unit`,
      status: sql`excluded.status`,
      upcomingPaymentDate: sql`excluded.upcoming_payment_date`,
      updatedAt: new Date(),
    },
  }));
}

export async function upsertGoCardlessPayments(values: Array<NonNullable<ReturnType<typeof mapGoCardlessPayment>>>): Promise<void> {
  await bulkUpsert(values, rows => db.insert(gcPayments).values(rows).onConflictDoUpdate({
    target: gcPayments.id,
    set: {
      mandateId: sql`excluded.mandate_id`,
      subscriptionId: sql`excluded.subscription_id`,
      amountPence: sql`excluded.amount_pence`,
      currency: sql`excluded.currency`,
      chargeDate: sql`excluded.charge_date`,
      status: sql`excluded.status`,
      description: sql`excluded.description`,
      failureCause: sql`coalesce(excluded.failure_cause, gc_payments.failure_cause)`,
      failureDescription: sql`coalesce(excluded.failure_description, gc_payments.failure_description)`,
      willAttemptRetry: sql`coalesce(excluded.will_attempt_retry, gc_payments.will_attempt_retry)`,
      updatedAt: new Date(),
    },
  }));
}

export async function insertGoCardlessEvents(values: Array<NonNullable<ReturnType<typeof mapGoCardlessEvent>>>): Promise<string[]> {
  const uniqueValues = uniqueGoCardlessEventsById(values);
  if (!uniqueValues.length) return [];
  const inserted: string[] = [];
  for (let index = 0; index < uniqueValues.length; index += 100) {
    const rows = uniqueValues.slice(index, index + 100);
    const result = await db.insert(gcEvents).values(rows).onConflictDoNothing().returning({ id: gcEvents.id });
    inserted.push(...result.map(row => row.id));
  }
  return inserted;
}

export async function getUnprocessedGoCardlessEvents(limit = 100) {
  return db.select().from(gcEvents)
    .where(isNull(gcEvents.processedAt))
    .orderBy(gcEvents.createdAt, gcEvents.receivedAt)
    .limit(limit);
}

export async function markGoCardlessEventProcessed(eventId: string): Promise<void> {
  await db.update(gcEvents)
    .set({ processedAt: new Date() })
    .where(eq(gcEvents.id, eventId));
}

export async function markGoCardlessEventsProcessed(eventIds: string[]): Promise<void> {
  for (let index = 0; index < eventIds.length; index += 100) {
    const batch = eventIds.slice(index, index + 100);
    if (!batch.length) continue;
    await db.update(gcEvents)
      .set({ processedAt: new Date() })
      .where(inArray(gcEvents.id, batch));
  }
}

export async function getPaymentFailureEventCount(paymentId: string): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` })
    .from(gcEvents)
    .where(and(
      eq(gcEvents.resourceType, "payments"),
      eq(gcEvents.resourceId, paymentId),
      eq(gcEvents.action, "failed"),
    ));
  return row?.count ?? 0;
}

export async function updateGoCardlessPaymentFailure(
  paymentId: string,
  failureCause: string | null,
  failureDescription: string | null,
  retryCount: number,
): Promise<void> {
  await db.update(gcPayments)
    .set({ failureCause, failureDescription, retryCount, updatedAt: new Date() })
    .where(eq(gcPayments.id, paymentId));
}

export async function createGoCardlessAlert(input: {
  eventId: string;
  severity: "red" | "amber" | "green";
  title: string;
  message: string;
  customerId: string | null;
  hubspotCompanyId: string | null;
}) {
  const [inserted] = await db.insert(gcAlerts).values(input)
    .onConflictDoNothing({ target: gcAlerts.eventId })
    .returning();
  return inserted ?? null;
}

export async function updateGoCardlessAlertDelivery(
  alertId: number,
  updates: {
    teamsDeliveryStatus?: string;
    hubspotTaskStatus?: string;
    hubspotTaskId?: string | null;
  },
): Promise<void> {
  await db.update(gcAlerts).set(updates).where(eq(gcAlerts.id, alertId));
}

export async function getGoCardlessSettingsForUpdate() {
  return ensureGoCardlessSettings();
}

export async function getRecentPaymentsForMandate(mandateId: string, limit = 2) {
  return db.select().from(gcPayments)
    .where(eq(gcPayments.mandateId, mandateId))
    .orderBy(desc(gcPayments.chargeDate), desc(gcPayments.updatedAt))
    .limit(limit);
}

export async function getCustomerById(customerId: string) {
  const [customer] = await db.select().from(gcCustomers).where(eq(gcCustomers.id, customerId)).limit(1);
  return customer ?? null;
}

export async function updateGoCardlessEventCustomer(eventId: string, customerId: string): Promise<void> {
  await db.update(gcEvents)
    .set({ customerId })
    .where(eq(gcEvents.id, eventId));
}

export async function getMandateById(mandateId: string) {
  const [mandate] = await db.select().from(gcMandates).where(eq(gcMandates.id, mandateId)).limit(1);
  return mandate ?? null;
}

export async function listOpenGoCardlessAlerts(limit = 50) {
  return db.select({
    alert: gcAlerts,
    customer: gcCustomers,
  }).from(gcAlerts)
    .leftJoin(gcCustomers, eq(gcAlerts.customerId, gcCustomers.id))
    .where(isNull(gcAlerts.acknowledgedAt))
    .orderBy(desc(gcAlerts.createdAt))
    .limit(limit);
}

export async function listGoCardlessEventsForCustomer(customerId: string, limit = 100) {
  return db.select().from(gcEvents)
    .where(eq(gcEvents.customerId, customerId))
    .orderBy(desc(gcEvents.createdAt), desc(gcEvents.receivedAt))
    .limit(limit);
}
