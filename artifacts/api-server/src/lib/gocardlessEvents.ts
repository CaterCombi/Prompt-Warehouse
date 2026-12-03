import { eq, isNull } from "drizzle-orm";
import { db } from "@workspace/db";
import { gcEvents } from "@workspace/db/schema";
import {
  findGoCardlessResource,
  getGoCardlessEnvironment,
  logGoCardlessSchedulerFailure,
  type GoCardlessEnvironment,
  goCardlessEventOriginMatchesEnvironment,
} from "../integrations/gocardless.js";
import {
  createHubSpotAlertTask,
  resolveHubSpotCompanyMatches,
} from "../integrations/hubspotAccounts.js";
import { sendGoCardlessTeamsAlert } from "../integrations/teamsAlerts.js";
import { logger } from "./logger.js";
import { classifyGoCardlessAlert } from "./gocardlessCore.js";
import { resolveGoCardlessAlertCustomerId } from "./gocardlessAlertCustomerCore.js";
import {
  createGoCardlessAlert,
  getCustomerById,
  getGoCardlessCustomerName,
  getGoCardlessSettingsForUpdate,
  getPaymentFailureEventCount,
  getMandateById,
  mapGoCardlessCustomer,
  mapGoCardlessMandate,
  mapGoCardlessPayment,
  mapGoCardlessSubscription,
  markGoCardlessEventProcessed,
  updateGoCardlessAlertDelivery,
  updateGoCardlessPaymentFailure,
  upsertGoCardlessCustomers,
  upsertGoCardlessMandates,
  upsertGoCardlessPayments,
  upsertGoCardlessSubscriptions,
  updateGoCardlessEventCustomer,
} from "./gocardlessStore.js";

type EventRow = {
  id: string;
  resourceType: string | null;
  action: string | null;
  resourceId: string | null;
  customerId: string | null;
  detailsCause: string | null;
  detailsDescription: string | null;
  originMismatch: boolean;
  rawEvent: Record<string, unknown>;
};

function readLink(event: EventRow, key: string): string | null {
  const links = event.rawEvent.links;
  if (!links || typeof links !== "object") return null;
  const value = (links as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function matchCustomerToHubSpot(rawCustomer: Record<string, unknown>) {
  const mapped = mapGoCardlessCustomer(rawCustomer);
  if (!mapped) return null;
  try {
    const matches = await resolveHubSpotCompanyMatches([{
      id: mapped.id,
      email: mapped.email,
      companyName: mapped.companyName,
    }]);
    return mapGoCardlessCustomer(rawCustomer, matches.get(mapped.id));
  } catch (error) {
    logger.warn({
      upstream: "hubspot",
      operation: "customer_company_match",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless customer could not be matched to HubSpot");
    return mapped;
  }
}

export async function ensureGoCardlessCustomerRecord(customerId: string | null) {
  if (!customerId) return null;
  const existing = await getCustomerById(customerId);
  if (existing) return existing;
  try {
    const raw = await findGoCardlessResource("customers", customerId);
    const customer = await matchCustomerToHubSpot(raw);
    if (!customer) return null;
    await upsertGoCardlessCustomers([customer]);
    return await getCustomerById(customerId);
  } catch (error) {
    logger.warn({
      upstream: "gocardless",
      operation: "alert_customer_lookup",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless customer could not be loaded for an alert");
    return null;
  }
}

async function ensureEventCustomer(event: EventRow): Promise<string | null> {
  if (event.resourceType === "customers") {
    return event.customerId ?? readLink(event, "customer");
  }
  const customerId = await resolveGoCardlessAlertCustomerId(event, findGoCardlessResource);
  if (!customerId) return null;
  await ensureGoCardlessCustomerRecord(customerId);
  await updateGoCardlessEventCustomer(event.id, customerId);
  event.customerId = customerId;
  return customerId;
}

async function createAlert(
  event: EventRow,
  severity: "red" | "amber" | "green",
  title: string,
  description: string,
  customerId: string | null,
): Promise<void> {
  const customer = customerId ? await getCustomerById(customerId) : null;
  const customerName = customer ? getGoCardlessCustomerName(customer) : "GoCardless customer";
  const message = description
    ? `${customerName}: ${description}`
    : `${customerName}: ${title.toLowerCase()}.`;
  const alert = await createGoCardlessAlert({
    eventId: event.id,
    severity,
    title,
    message,
    customerId: customer?.id ?? null,
    hubspotCompanyId: customer?.hubspotCompanyId ?? null,
  });
  if (!alert) return;

  const deliveryStatus = severity === "red"
    ? await sendGoCardlessTeamsAlert({ title, message, severity, alertId: alert.id })
    : "not_configured";
  await updateGoCardlessAlertDelivery(alert.id, {
    teamsDeliveryStatus: deliveryStatus,
  });

  if (severity !== "red" || !customer?.hubspotCompanyId) return;
  const settings = await getGoCardlessSettingsForUpdate();
  if (!settings.createHubspotTasks) return;
  if (!settings.alertOwnerId) {
    await updateGoCardlessAlertDelivery(alert.id, { hubspotTaskStatus: "failed" });
    return;
  }

  try {
    const taskId = await createHubSpotAlertTask({
      companyId: customer.hubspotCompanyId,
      ownerId: settings.alertOwnerId,
      title,
      details: message,
    });
    await updateGoCardlessAlertDelivery(alert.id, {
      hubspotTaskStatus: "created",
      hubspotTaskId: taskId,
    });
  } catch (error) {
    logger.warn({
      upstream: "hubspot",
      operation: "alert_task",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless alert could not create a HubSpot follow-up");
    await updateGoCardlessAlertDelivery(alert.id, { hubspotTaskStatus: "failed" });
  }
}

async function handleMandateEvent(event: EventRow, customerId: string | null): Promise<void> {
  if (!event.resourceId) return;
  const raw = await findGoCardlessResource("mandates", event.resourceId);
  const mandate = mapGoCardlessMandate(raw);
  if (!mandate) return;
  await upsertGoCardlessMandates([mandate]);
  const linkedCustomerId = customerId ?? mandate.customerId;
  await ensureGoCardlessCustomerRecord(linkedCustomerId);
  const classification = classifyGoCardlessAlert("mandates", event.action);
  if (classification?.kind === "mandate_active" && mandate.status === "active") {
    const name = linkedCustomerId ? await customerName(linkedCustomerId) : "GoCardless customer";
    await createAlert(event, "green", `New Direct Debit active – ${name}`, "A new direct debit mandate is active.", linkedCustomerId);
    return;
  }
  if (classification?.severity === "red") {
    const name = linkedCustomerId ? await customerName(linkedCustomerId) : "GoCardless customer";
    const title = classification.kind === "mandate_failed"
      ? `Direct Debit setup failed – ${name}`
      : classification.kind === "mandate_cancelled"
        ? `Direct Debit cancelled – ${name}`
        : `Direct Debit ${event.action} – ${name}`;
    await createAlert(event, classification.severity, title, event.detailsDescription ?? event.detailsCause ?? "The mandate needs attention.", linkedCustomerId);
  }
}

function formatPaymentAmount(amountPence: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: currency.toUpperCase(),
      minimumFractionDigits: 2,
    }).format(amountPence / 100);
  } catch {
    return `${currency.toUpperCase()} ${(amountPence / 100).toFixed(2)}`;
  }
}

async function handlePaymentEvent(event: EventRow, customerId: string | null): Promise<void> {
  if (!event.resourceId) return;
  const raw = await findGoCardlessResource("payments", event.resourceId);
  const payment = mapGoCardlessPayment(raw, event.detailsCause, event.detailsDescription);
  if (!payment) return;
  await upsertGoCardlessPayments([payment]);

  const linkedCustomerId = customerId ?? readLink(event, "customer");
  const action = event.action?.toLowerCase() ?? "";
  if (action === "failed") {
    const retryCount = await getPaymentFailureEventCount(payment.id);
    await updateGoCardlessPaymentFailure(
      payment.id,
      event.detailsCause,
      event.detailsDescription,
      retryCount,
    );
  }
  if (["paid", "paid_out"].includes(action) && payment.mandateId) {
    const rawMandate = await findGoCardlessResource("mandates", payment.mandateId);
    const mappedMandate = mapGoCardlessMandate(rawMandate);
    if (mappedMandate) await upsertGoCardlessMandates([mappedMandate]);
    const mandate = await getMandateById(payment.mandateId);
    if (mandate && ["cancelled", "failed"].includes(mandate.status ?? "")) {
      await createAlert(
        event,
        "amber",
        "Payment collected against an inactive mandate",
        "A payment was paid while its mandate was cancelled or failed.",
        linkedCustomerId ?? mandate.customerId,
      );
    }
  }

  const classification = classifyGoCardlessAlert("payments", action);
  if (!classification) return;
  const customer = linkedCustomerId ? await getCustomerById(linkedCustomerId) : null;
  const customerName = customer ? getGoCardlessCustomerName(customer) : "GoCardless customer";
  const amount = formatPaymentAmount(payment.amountPence, payment.currency);
  const chargeDate = payment.chargeDate ?? "date not supplied";
  const reason = event.detailsDescription ?? event.detailsCause ?? payment.failureDescription ?? payment.failureCause;

  const severity = classification.severity === "green" ? "amber" : classification.severity;
  let title: string;
  if (classification.kind === "payment_failed") {
    title = `Direct Debit failed – ${customerName} – ${amount}`;
  } else if (classification.kind === "payment_charged_back") {
    title = `Payment charged back (indemnity claim) – ${customerName}`;
  } else if (classification.kind === "late_payment_failure") {
    title = `Late payment failure – ${customerName}`;
  } else if (classification.kind === "payment_cancelled") {
    title = `Payment cancelled – ${customerName}`;
  } else if (classification.kind === "payment_resubmission") {
    title = `Payment being resubmitted – ${customerName}`;
  } else {
    title = `Payment issue (${action.replaceAll("_", " ")}) – ${customerName}`;
  }
  const retryNote = action === "failed" && payment.willAttemptRetry ? " GoCardless will retry." : "";
  const amountNote = `Amount ${amount}; charge date ${chargeDate}.${retryNote}`;
  const description = [amountNote, reason ? `Reason: ${reason}` : null].filter(Boolean).join(" ");
  await createAlert(event, severity, title, description, linkedCustomerId);
}

async function handleSubscriptionEvent(event: EventRow, customerId: string | null): Promise<void> {
  if (!event.resourceId) return;
  const raw = await findGoCardlessResource("subscriptions", event.resourceId);
  const subscription = mapGoCardlessSubscription(raw);
  if (subscription) await upsertGoCardlessSubscriptions([subscription]);
  if (classifyGoCardlessAlert("subscriptions", event.action)?.kind !== "subscription_cancelled" || !subscription) return;
  let linkedCustomerId = customerId;
  if (!linkedCustomerId && subscription.mandateId) {
    let mandate = await getMandateById(subscription.mandateId);
    if (!mandate) {
      const rawMandate = await findGoCardlessResource("mandates", subscription.mandateId);
      const mappedMandate = mapGoCardlessMandate(rawMandate);
      if (mappedMandate) {
        await upsertGoCardlessMandates([mappedMandate]);
        mandate = await getMandateById(subscription.mandateId);
      }
    }
    linkedCustomerId = mandate?.customerId ?? null;
  }
  await ensureGoCardlessCustomerRecord(linkedCustomerId);
  await createAlert(
    event,
    "amber",
    `Rental subscription cancelled – ${linkedCustomerId ? await customerName(linkedCustomerId) : "GoCardless customer"}`,
    event.detailsDescription ?? event.detailsCause ?? "The rental subscription was cancelled.",
    linkedCustomerId,
  );
}

async function customerName(customerId: string): Promise<string> {
  const customer = await getCustomerById(customerId);
  return customer ? getGoCardlessCustomerName(customer) : "GoCardless customer";
}

async function processEvent(event: EventRow): Promise<void> {
  if (event.originMismatch) {
    await markGoCardlessEventProcessed(event.id);
    return;
  }
  if (!["customers", "mandates", "payments", "subscriptions"].includes(event.resourceType ?? "")) {
    await markGoCardlessEventProcessed(event.id);
    return;
  }

  const customerId = await ensureEventCustomer(event);
  if (event.resourceType === "customers" && event.resourceId) {
    const rawCustomer = await findGoCardlessResource("customers", event.resourceId);
    const customer = await matchCustomerToHubSpot(rawCustomer);
    if (customer) await upsertGoCardlessCustomers([customer]);
  } else if (event.resourceType === "mandates") {
    await handleMandateEvent(event, customerId);
  } else if (event.resourceType === "payments") {
    await handlePaymentEvent(event, customerId);
  } else if (event.resourceType === "subscriptions") {
    await handleSubscriptionEvent(event, customerId);
  }

  await markGoCardlessEventProcessed(event.id);
}

let processing = false;

export async function processPendingGoCardlessEvents(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    for (let batch = 0; batch < 5; batch += 1) {
      const events = await db.select().from(gcEvents)
        .where(isNull(gcEvents.processedAt))
        .orderBy(gcEvents.createdAt)
        .limit(100);
      if (!events.length) return;
      for (const event of events) {
        try {
          await processEvent(event);
        } catch (error) {
          logGoCardlessSchedulerFailure("event_processing", error);
          return;
        }
      }
    }
  } catch (error) {
    logGoCardlessSchedulerFailure("event_processing", error);
  } finally {
    processing = false;
  }
}

export async function processGoCardlessEventById(eventId: string): Promise<void> {
  try {
    const [event] = await db.select().from(gcEvents).where(eq(gcEvents.id, eventId)).limit(1);
    if (event && !event.processedAt) await processEvent(event);
  } catch (error) {
    logGoCardlessSchedulerFailure("event_processing", error);
  }
}

export function readEventEnvironment(origin: string | null): boolean {
  return goCardlessEventOriginMatchesEnvironment(origin, getGoCardlessEnvironment());
}
