import { and, desc, eq, gte, ilike, isNull, isNotNull, or, sql } from "drizzle-orm";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import {
  AcknowledgeDirectDebitsAlertBody,
  AcknowledgeDirectDebitsAlertParams,
  AcknowledgeDirectDebitsAlertResponse,
  ResolveDirectDebitsAlertCustomerParams,
  ResolveDirectDebitsAlertCustomerResponse,
  GetDirectDebitsAlertsQueryParams,
  GetDirectDebitsAlertsResponse,
  GetDirectDebitsCustomersQueryParams,
  GetDirectDebitsCustomersResponse,
  GetDirectDebitsMandatesQueryParams,
  GetDirectDebitsMandatesResponse,
  GetDirectDebitsOverviewResponse,
  GetDirectDebitsOwnersResponse,
  GetDirectDebitsPaymentsQueryParams,
  GetDirectDebitsPaymentsResponse,
  GetDirectDebitsSettingsResponse,
  GetDirectDebitsTimelineQueryParams,
  GetDirectDebitsTimelineResponse,
  SearchDirectDebitsHubspotCompaniesQueryParams,
  SearchDirectDebitsHubspotCompaniesResponse,
  UpdateDirectDebitsCustomerCompanyBody,
  UpdateDirectDebitsCustomerCompanyParams,
  UpdateDirectDebitsCustomerCompanyResponse,
  UpdateDirectDebitsSettingsBody,
  UpdateDirectDebitsSettingsResponse,
} from "@workspace/api-zod";
import { db } from "@workspace/db";
import {
  gcAlerts,
  gcCustomers,
  gcEvents,
  gcMandates,
  gcPayments,
  gcSettings,
} from "@workspace/db/schema";
import { requireAccounts } from "../middlewares/requireAccounts.js";
import { requireAuth } from "../middlewares/requireAuth.js";
import {
  GoCardlessIntegrationError,
  findGoCardlessResource,
  getGoCardlessEnvironment,
  isGoCardlessConfigured,
  isGoCardlessWebhookConfigured,
} from "../integrations/gocardless.js";
import {
  fetchHubSpotOwners,
  getHubSpotCompanyById,
  HubSpotAccountsError,
  searchHubSpotCompanies,
} from "../integrations/hubspotAccounts.js";
import { ensureGoCardlessSettings, getGoCardlessCustomerName, updateGoCardlessEventCustomer } from "../lib/gocardlessStore.js";
import { ensureGoCardlessCustomerRecord } from "../lib/gocardlessEvents.js";
import { resolveGoCardlessAlertCustomerId } from "../lib/gocardlessAlertCustomerCore.js";
import {
  getGoCardlessHealth,
  startGoCardlessCatchup,
  startGoCardlessInitialImport,
} from "../lib/gocardlessSync.js";
import { logger } from "../lib/logger.js";

const router: IRouter = Router();
router.use(requireAuth, requireAccounts);

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const user = (req as Request & { user?: { isAdmin?: boolean } }).user;
  if (!user?.isAdmin) {
    res.status(403).json({ error: "Administrator access is required." });
    return;
  }
  next();
}

function safeErrorMessage(error: unknown, fallback: string): string {
  return error instanceof GoCardlessIntegrationError || error instanceof HubSpotAccountsError
    ? error.message
    : fallback;
}

function safeErrorStatus(error: unknown): number {
  if (error instanceof GoCardlessIntegrationError || error instanceof HubSpotAccountsError) {
    return error.statusCode ?? 502;
  }
  return 502;
}

async function getAlertRows(filters: {
  severity?: string;
  acknowledged?: boolean;
  limit?: number;
}) {
  const conditions = [];
  if (filters.severity) conditions.push(eq(gcAlerts.severity, filters.severity));
  if (filters.acknowledged === true) conditions.push(isNotNull(gcAlerts.acknowledgedAt));
  if (filters.acknowledged === false) conditions.push(isNull(gcAlerts.acknowledgedAt));
  return db.select({ alert: gcAlerts, customer: gcCustomers })
    .from(gcAlerts)
    .leftJoin(gcCustomers, eq(gcAlerts.customerId, gcCustomers.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(gcAlerts.createdAt))
    .limit(filters.limit ?? 100);
}

function formatAlertRow(row: Awaited<ReturnType<typeof getAlertRows>>[number]) {
  const customerName = row.customer ? getGoCardlessCustomerName(row.customer) : null;
  return {
    id: row.alert.id,
    eventId: row.alert.eventId,
    severity: row.alert.severity as "red" | "amber" | "green",
    title: customerName ? row.alert.title.replaceAll("GoCardless customer", customerName) : row.alert.title,
    message: customerName ? row.alert.message.replaceAll("GoCardless customer", customerName) : row.alert.message,
    customerId: row.customer?.id ?? row.alert.customerId,
    customerName,
    hubspotCompanyId: row.customer?.hubspotCompanyId ?? row.alert.hubspotCompanyId,
    hubspotCompanyName: row.customer?.hubspotCompanyName ?? null,
    createdAt: row.alert.createdAt,
    acknowledgedBy: row.alert.acknowledgedBy,
    acknowledgedAt: row.alert.acknowledgedAt,
    acknowledgementNote: row.alert.acknowledgementNote,
  };
}

async function getMandateRows(search?: string, status?: string, limit = 100) {
  const conditions = [];
  if (status) conditions.push(eq(gcMandates.status, status));
  if (search?.trim()) {
    const term = `%${search.trim()}%`;
    conditions.push(or(
      ilike(gcCustomers.companyName, term),
      ilike(gcCustomers.givenName, term),
      ilike(gcCustomers.familyName, term),
      ilike(gcCustomers.email, term),
      ilike(gcMandates.reference, term),
      ilike(gcMandates.id, term),
    )!);
  }
  return db.select({
      mandate: gcMandates,
      customer: gcCustomers,
      subscriptionAmountPence: sql<number | null>`(
        select amount_pence from gc_subscriptions
        where mandate_id = ${gcMandates.id} and status = 'active'
        order by updated_at desc limit 1
      )`,
      subscriptionCurrency: sql<string | null>`(
        select currency from gc_subscriptions
        where mandate_id = ${gcMandates.id} and status = 'active'
        order by updated_at desc limit 1
      )`,
      intervalUnit: sql<string | null>`(
        select interval_unit from gc_subscriptions
        where mandate_id = ${gcMandates.id} and status = 'active'
        order by updated_at desc limit 1
      )`,
      lastPaymentStatus: sql<string | null>`(
        select status from gc_payments
        where mandate_id = ${gcMandates.id}
        order by charge_date desc nulls last, updated_at desc limit 1
      )`,
    })
    .from(gcMandates)
    .leftJoin(gcCustomers, eq(gcMandates.customerId, gcCustomers.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(gcMandates.createdAt))
    .limit(limit);
}

function formatMandateRow(row: Awaited<ReturnType<typeof getMandateRows>>[number]) {
  return {
    id: row.mandate.id,
    customerId: row.customer?.id ?? row.mandate.customerId,
    customerName: row.customer ? getGoCardlessCustomerName(row.customer) : null,
    email: row.customer?.email ?? null,
    hubspotCompanyId: row.customer?.hubspotCompanyId ?? null,
    hubspotCompanyName: row.customer?.hubspotCompanyName ?? null,
    status: row.mandate.status,
    scheme: row.mandate.scheme,
    reference: row.mandate.reference,
    nextPossibleChargeDate: row.mandate.nextPossibleChargeDate,
    subscriptionAmountPence: row.subscriptionAmountPence,
    subscriptionCurrency: row.subscriptionCurrency,
    intervalUnit: row.intervalUnit,
    lastPaymentStatus: row.lastPaymentStatus,
    createdAt: row.mandate.createdAt,
  };
}

async function getPaymentRows(status?: string, search?: string, limit = 100, sinceDate?: string) {
  const conditions = [];
  if (status) conditions.push(eq(gcPayments.status, status));
  if (sinceDate) conditions.push(gte(gcPayments.chargeDate, sinceDate));
  if (search?.trim()) {
    const term = `%${search.trim()}%`;
    conditions.push(or(
      ilike(gcCustomers.companyName, term),
      ilike(gcCustomers.givenName, term),
      ilike(gcCustomers.familyName, term),
      ilike(gcCustomers.email, term),
      ilike(gcPayments.description, term),
      ilike(gcPayments.id, term),
    )!);
  }
  return db.select({
    payment: gcPayments,
    mandate: gcMandates,
    customer: gcCustomers,
    laterPaymentSucceeded: sql<boolean>`exists (
      select 1 from gc_payments later
      where later.mandate_id = ${gcPayments.mandateId}
        and later.status in ('paid', 'paid_out')
        and (
          later.charge_date > ${gcPayments.chargeDate}
          or (later.charge_date = ${gcPayments.chargeDate} and later.updated_at > ${gcPayments.updatedAt})
        )
    )`,
  })
    .from(gcPayments)
    .leftJoin(gcMandates, eq(gcPayments.mandateId, gcMandates.id))
    .leftJoin(gcCustomers, eq(gcMandates.customerId, gcCustomers.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(gcPayments.chargeDate), desc(gcPayments.updatedAt))
    .limit(limit);
}

function formatPaymentRow(row: Awaited<ReturnType<typeof getPaymentRows>>[number]) {
  return {
    id: row.payment.id,
    customerId: row.customer?.id ?? row.mandate?.customerId ?? null,
    customerName: row.customer ? getGoCardlessCustomerName(row.customer) : null,
    email: row.customer?.email ?? null,
    mandateId: row.payment.mandateId,
    subscriptionId: row.payment.subscriptionId,
    amountPence: row.payment.amountPence,
    currency: row.payment.currency,
    chargeDate: row.payment.chargeDate,
    status: row.payment.status,
    description: row.payment.description,
    failureCause: row.payment.failureCause,
    failureDescription: row.payment.failureDescription,
    willAttemptRetry: row.payment.willAttemptRetry,
    retryCount: row.payment.retryCount,
    laterPaymentSucceeded: row.laterPaymentSucceeded,
    updatedAt: row.payment.updatedAt,
  };
}

function settingsResponse(settings: Awaited<ReturnType<typeof ensureGoCardlessSettings>>) {
  return {
    configured: isGoCardlessConfigured(),
    environment: getGoCardlessEnvironment(),
    webhookSecretConfigured: isGoCardlessWebhookConfigured(),
    webhookUrl: process.env.GOCARDLESS_WEBHOOK_URL?.trim() || null,
    createHubspotTasks: settings.createHubspotTasks,
    alertOwnerId: settings.alertOwnerId,
    lastImportStartedAt: settings.lastImportStartedAt,
    lastImportFinishedAt: settings.lastImportFinishedAt,
    lastImportStatus: settings.lastImportStatus,
    lastImportError: settings.lastImportError,
    lastCatchupStartedAt: settings.lastCatchupStartedAt,
    lastCatchupFinishedAt: settings.lastCatchupFinishedAt,
    lastCatchupStatus: settings.lastCatchupStatus,
    lastCatchupError: settings.lastCatchupError,
    lastWebhookReceivedAt: settings.lastWebhookReceivedAt,
  };
}

router.get("/overview", async (_req, res) => {
  try {
    const settings = await ensureGoCardlessSettings();
    const health = await getGoCardlessHealth();
    const lastWebhookAt = settings.lastWebhookReceivedAt;
    const webhookTooOld = !lastWebhookAt || Date.now() - lastWebhookAt.getTime() > 7 * 24 * 60 * 60 * 1000;
    const webhookHealthStatus = settings.lastCatchupStatus === "failed"
      ? "error"
      : !isGoCardlessWebhookConfigured() || webhookTooOld
        ? "warning"
        : "healthy";
    const recentFailedSince = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const [alerts, mandates, failedPayments] = await Promise.all([
      getAlertRows({ acknowledged: false, limit: 8 }),
      getMandateRows(undefined, "active", 8),
      getPaymentRows("failed", undefined, 8, recentFailedSince),
    ]);
    const response = {
      configured: isGoCardlessConfigured(),
      environment: getGoCardlessEnvironment(),
      ...health,
      lastImportAt: settings.lastImportFinishedAt,
      lastCatchupAt: settings.lastCatchupFinishedAt,
      lastWebhookReceivedAt: settings.lastWebhookReceivedAt,
      lastCatchupStatus: settings.lastCatchupStatus,
      webhookHealthy: webhookHealthStatus === "healthy",
      webhookHealthStatus,
      alerts: alerts.map(formatAlertRow),
      mandates: mandates.map(formatMandateRow),
      failedPaymentsList: failedPayments.map(formatPaymentRow),
    };
    res.json(GetDirectDebitsOverviewResponse.parse(response));
  } catch (error) {
    logger.error({ operation: "direct_debits_overview", errorType: error instanceof Error ? error.name : "UnknownError" }, "Direct Debits overview failed");
    res.status(502).json({ error: "Direct Debits overview is temporarily unavailable." });
  }
});

router.get("/alerts", async (req, res) => {
  const parsed = GetDirectDebitsAlertsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Alert filters are invalid." });
    return;
  }
  try {
    const rows = await getAlertRows(parsed.data);
    res.json(GetDirectDebitsAlertsResponse.parse({ alerts: rows.map(formatAlertRow) }));
  } catch (error) {
    logger.error({ operation: "direct_debits_alerts", errorType: error instanceof Error ? error.name : "UnknownError" }, "Direct Debits alerts could not be loaded");
    res.status(502).json({ error: "Direct Debits alerts are temporarily unavailable." });
  }
});

router.post("/alerts/:alertId/resolve-customer", async (req, res): Promise<void> => {
  const params = ResolveDirectDebitsAlertCustomerParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Alert ID is invalid." });
    return;
  }

  const [row] = await db.select({
    alert: gcAlerts,
    event: gcEvents,
  }).from(gcAlerts)
    .innerJoin(gcEvents, eq(gcAlerts.eventId, gcEvents.id))
    .where(eq(gcAlerts.id, params.data.alertId))
    .limit(1);
  if (!row) {
    res.status(404).json({ error: "Alert not found." });
    return;
  }

  let customerId: string | null;
  try {
    customerId = await resolveGoCardlessAlertCustomerId(row.event, findGoCardlessResource);
  } catch (error) {
    req.log.warn({
      operation: "direct_debits_alert_customer_lookup",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless customer lookup failed for an alert");
    res.status(502).json({ error: "GoCardless customer details could not be retrieved. Try again shortly." });
    return;
  }
  if (!customerId) {
    res.status(404).json({ error: "No GoCardless customer link is available for this alert." });
    return;
  }

  const customer = await ensureGoCardlessCustomerRecord(customerId);
  if (!customer) {
    res.status(502).json({ error: "GoCardless customer details could not be loaded. Check the integration and retry." });
    return;
  }

  await updateGoCardlessEventCustomer(row.event.id, customerId);
  const [updated] = await db.update(gcAlerts)
    .set({
      customerId,
      hubspotCompanyId: customer.hubspotCompanyId,
    })
    .where(eq(gcAlerts.id, row.alert.id))
    .returning();
  if (!updated) {
    res.status(404).json({ error: "Alert not found." });
    return;
  }

  res.json(ResolveDirectDebitsAlertCustomerResponse.parse(formatAlertRow({ alert: updated, customer })));
});

router.post("/alerts/:alertId/acknowledge", async (req, res) => {
  const params = AcknowledgeDirectDebitsAlertParams.safeParse(req.params);
  const body = AcknowledgeDirectDebitsAlertBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Alert acknowledgement is invalid." });
    return;
  }
  const user = (req as Request & { user?: { username?: string } }).user;
  const acknowledgedAt = new Date();
  const [updated] = await db.update(gcAlerts)
    .set({
      acknowledgedBy: user?.username ?? "accounts-user",
      acknowledgedAt,
      acknowledgementNote: body.data.note?.trim() || null,
    })
    .where(eq(gcAlerts.id, params.data.alertId))
    .returning();
  if (!updated) {
    res.status(404).json({ error: "Alert not found." });
    return;
  }
  const [customer] = updated.customerId
    ? await db.select().from(gcCustomers).where(eq(gcCustomers.id, updated.customerId)).limit(1)
    : [];
  res.json(AcknowledgeDirectDebitsAlertResponse.parse(formatAlertRow({ alert: updated, customer: customer ?? null })));
});

router.get("/mandates", async (req, res) => {
  const parsed = GetDirectDebitsMandatesQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Mandate filters are invalid." });
    return;
  }
  const rows = await getMandateRows(parsed.data.search, parsed.data.status);
  res.json(GetDirectDebitsMandatesResponse.parse({ mandates: rows.map(formatMandateRow) }));
});

router.get("/customers", async (req, res) => {
  const parsed = GetDirectDebitsCustomersQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Customer search is invalid." });
    return;
  }
  const search = parsed.data.search?.trim();
  const term = search ? `%${search}%` : null;
  const customers = await db.select().from(gcCustomers)
    .where(term ? or(
      ilike(gcCustomers.companyName, term),
      ilike(gcCustomers.givenName, term),
      ilike(gcCustomers.familyName, term),
      ilike(gcCustomers.email, term),
      ilike(gcCustomers.hubspotCompanyName, term),
    ) : undefined)
    .orderBy(gcCustomers.companyName, gcCustomers.givenName)
    .limit(200);
  res.json(GetDirectDebitsCustomersResponse.parse({
    customers: customers.map(customer => ({
      id: customer.id,
      name: getGoCardlessCustomerName(customer),
      email: customer.email,
      hubspotCompanyId: customer.hubspotCompanyId,
      hubspotCompanyName: customer.hubspotCompanyName,
      matchMethod: customer.matchMethod,
    })),
  }));
});

router.put("/customers/:customerId/hubspot-company", async (req, res) => {
  const params = UpdateDirectDebitsCustomerCompanyParams.safeParse(req.params);
  const body = UpdateDirectDebitsCustomerCompanyBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Customer company mapping is invalid." });
    return;
  }

  let company: Awaited<ReturnType<typeof getHubSpotCompanyById>> | null = null;
  if (body.data.companyId) {
    try {
      company = await getHubSpotCompanyById(body.data.companyId);
    } catch (error) {
      res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, "HubSpot company could not be verified.") });
      return;
    }
  }

  const [customer] = await db.update(gcCustomers).set({
    hubspotCompanyId: company?.id ?? null,
    hubspotCompanyName: company?.name ?? null,
    matchMethod: company ? "manual" : "none",
    updatedAt: new Date(),
  }).where(eq(gcCustomers.id, params.data.customerId)).returning();
  if (!customer) {
    res.status(404).json({ error: "GoCardless customer not found." });
    return;
  }
  await db.update(gcAlerts)
    .set({ hubspotCompanyId: company?.id ?? null })
    .where(eq(gcAlerts.customerId, customer.id));
  res.json(UpdateDirectDebitsCustomerCompanyResponse.parse({
    id: customer.id,
    name: getGoCardlessCustomerName(customer),
    email: customer.email,
    hubspotCompanyId: customer.hubspotCompanyId,
    hubspotCompanyName: customer.hubspotCompanyName,
    matchMethod: customer.matchMethod,
  }));
});

router.get("/hubspot/companies", async (req, res) => {
  const parsed = SearchDirectDebitsHubspotCompaniesQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter at least two characters to search HubSpot companies." });
    return;
  }
  try {
    const companies = await searchHubSpotCompanies(parsed.data.query);
    res.json(SearchDirectDebitsHubspotCompaniesResponse.parse({ companies }));
  } catch (error) {
    res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, "HubSpot company search failed.") });
  }
});

router.get("/payments", async (req, res) => {
  const parsed = GetDirectDebitsPaymentsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Payment filters are invalid." });
    return;
  }
  const rows = await getPaymentRows(parsed.data.status, parsed.data.search);
  res.json(GetDirectDebitsPaymentsResponse.parse({ payments: rows.map(formatPaymentRow) }));
});

router.get("/timeline", async (req, res) => {
  const parsed = GetDirectDebitsTimelineQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Customer timeline request is invalid." });
    return;
  }
  const events = await db.select().from(gcEvents)
    .where(eq(gcEvents.customerId, parsed.data.customerId))
    .orderBy(desc(gcEvents.createdAt), desc(gcEvents.receivedAt))
    .limit(100);
  res.json(GetDirectDebitsTimelineResponse.parse({
    events: events.map(event => ({
      id: event.id,
      resourceType: event.resourceType,
      action: event.action,
      detailsCause: event.detailsCause,
      detailsDescription: event.detailsDescription,
      createdAt: event.createdAt,
      receivedAt: event.receivedAt,
      originMismatch: event.originMismatch,
    })),
  }));
});

router.get("/settings", requireAdmin, async (_req, res) => {
  try {
    const settings = await ensureGoCardlessSettings();
    res.json(GetDirectDebitsSettingsResponse.parse(settingsResponse(settings)));
  } catch (error) {
    logger.error({ operation: "direct_debits_settings", errorType: error instanceof Error ? error.name : "UnknownError" }, "Direct Debits settings could not be loaded");
    res.status(502).json({ error: "Direct Debits settings are temporarily unavailable." });
  }
});

router.patch("/settings", requireAdmin, async (req, res) => {
  const parsed = UpdateDirectDebitsSettingsBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Direct Debits settings are invalid." });
    return;
  }
  const current = await ensureGoCardlessSettings();
  const createHubspotTasks = parsed.data.createHubspotTasks ?? current.createHubspotTasks;
  const alertOwnerId = parsed.data.alertOwnerId === undefined ? current.alertOwnerId : parsed.data.alertOwnerId;
  if (createHubspotTasks && !alertOwnerId) {
    res.status(400).json({ error: "Choose a HubSpot owner before enabling automatic alert tasks." });
    return;
  }
  const user = (req as Request & { user?: { username?: string } }).user;
  const [updated] = await db.insert(gcSettings).values({
    id: "default",
    createHubspotTasks,
    alertOwnerId,
    updatedBy: user?.username ?? "admin",
  }).onConflictDoUpdate({
    target: gcSettings.id,
    set: {
      createHubspotTasks,
      alertOwnerId,
      updatedBy: user?.username ?? "admin",
      updatedAt: new Date(),
    },
  }).returning();
  res.json(UpdateDirectDebitsSettingsResponse.parse(settingsResponse(updated!)));
});

router.get("/settings/owners", requireAdmin, async (_req, res) => {
  try {
    res.json(GetDirectDebitsOwnersResponse.parse({ owners: await fetchHubSpotOwners() }));
  } catch (error) {
    res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, "HubSpot owners could not be loaded.") });
  }
});

router.post("/import", requireAdmin, async (_req, res) => {
  try {
    const started = await startGoCardlessInitialImport();
    res.status(202).json({
      status: "running",
      message: started ? "Initial GoCardless import started." : "An initial import is already running.",
    });
  } catch (error) {
    res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, "GoCardless import could not start.") });
  }
});

router.post("/catch-up", requireAdmin, async (_req, res) => {
  try {
    const started = await startGoCardlessCatchup("manual");
    res.status(202).json({
      status: "running",
      message: started ? "GoCardless catch-up started." : "A catch-up is already running.",
    });
  } catch (error) {
    res.status(safeErrorStatus(error)).json({ error: safeErrorMessage(error, "GoCardless catch-up could not start.") });
  }
});

export default router;
