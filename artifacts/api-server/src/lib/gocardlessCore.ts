type Raw = Record<string, unknown>;

export type GoCardlessEnvironment = "sandbox" | "live";
export type GoCardlessAlertSeverity = "red" | "amber" | "green";

export type GoCardlessAlertClassification = {
  severity: GoCardlessAlertSeverity;
  kind: string;
};

export const GOCARDLESS_CATCHUP_TIME_ZONE = "Europe/London";
export const GOCARDLESS_CATCHUP_HOUR = 2;
export const GOCARDLESS_CATCHUP_MINUTE = 0;
export const GOCARDLESS_PAGE_SIZE = 500;

export function getNextGoCardlessCursor(page: unknown): string | undefined {
  const record = page && typeof page === "object" ? page as Record<string, unknown> : {};
  const meta = record.meta && typeof record.meta === "object" ? record.meta as Record<string, unknown> : {};
  const cursors = meta.cursors && typeof meta.cursors === "object" ? meta.cursors as Record<string, unknown> : {};
  const after = cursors.after;
  return typeof after === "string" && after.trim() ? after : undefined;
}

export function uniqueGoCardlessEventsById<T extends { id: string }>(events: T[]): T[] {
  const seen = new Set<string>();
  return events.filter(event => {
    if (!event.id || seen.has(event.id)) return false;
    seen.add(event.id);
    return true;
  });
}

export function getGoCardlessPaymentImportStart(now = new Date()): Date {
  return new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
}

export function getGoCardlessCatchupStart(lastFinishedAt: Date | null, now = new Date()): Date {
  return lastFinishedAt ?? new Date(now.getTime() - 5 * 60 * 1000);
}

export function classifyGoCardlessAlert(
  resourceType: string | null,
  actionValue: string | null,
): GoCardlessAlertClassification | null {
  const action = actionValue?.trim().toLowerCase() ?? "";
  if (resourceType === "mandates") {
    if (action === "active") return { severity: "green", kind: "mandate_active" };
    if (action === "failed") return { severity: "red", kind: "mandate_failed" };
    if (action === "cancelled" || action === "canceled") return { severity: "red", kind: "mandate_cancelled" };
    if (action === "expired" || action === "blocked") return { severity: "red", kind: "mandate_inactive" };
    return null;
  }
  if (resourceType === "subscriptions" && (action === "cancelled" || action === "canceled")) {
    return { severity: "amber", kind: "subscription_cancelled" };
  }
  if (resourceType !== "payments") return null;
  if (action === "failed") return { severity: "red", kind: "payment_failed" };
  if (action === "charged_back" || action === "chargeback") return { severity: "red", kind: "payment_charged_back" };
  if (action === "late_failure_settled") return { severity: "red", kind: "late_payment_failure" };
  if (action === "cancelled" || action === "canceled") return { severity: "amber", kind: "payment_cancelled" };
  if (action === "resubmission_requested") return { severity: "amber", kind: "payment_resubmission" };
  if (/(fail|charged.?back|indemnity|reject|declin|return|revers|refus|blocked|expired)/i.test(action)) {
    return { severity: "amber", kind: "payment_failure_other" };
  }
  return null;
}

function asRecord(value: unknown): Raw {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {};
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asDate(value: unknown): Date | null {
  const text = asText(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date : null;
}

function asDateString(value: unknown): string | null {
  const text = asText(value);
  if (!text) return null;
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
  return date.toISOString().slice(0, 10);
}

function asAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

export function getGoCardlessCustomerName(customer: {
  companyName: string | null;
  givenName: string | null;
  familyName: string | null;
}): string {
  return customer.companyName || [customer.givenName, customer.familyName].filter(Boolean).join(" ") || "Unnamed customer";
}

export function mapGoCardlessCustomer(
  rawValue: unknown,
  match?: { companyId: string; companyName: string; method: "email" | "exact_name" },
) {
  const raw = asRecord(rawValue);
  const id = asText(raw.id);
  if (!id) return null;
  return {
    id,
    companyName: asText(raw.company_name),
    givenName: asText(raw.given_name),
    familyName: asText(raw.family_name),
    email: asText(raw.email),
    createdAt: asDate(raw.created_at),
    hubspotCompanyId: match?.companyId ?? null,
    hubspotCompanyName: match?.companyName ?? null,
    matchMethod: match?.method ?? "none",
    updatedAt: new Date(),
  };
}

export function mapGoCardlessMandate(rawValue: unknown) {
  const raw = asRecord(rawValue);
  const id = asText(raw.id);
  if (!id) return null;
  const links = asRecord(raw.links);
  return {
    id,
    customerId: asText(links.customer),
    status: asText(raw.status),
    scheme: asText(raw.scheme),
    reference: asText(raw.reference),
    nextPossibleChargeDate: asDateString(raw.next_possible_charge_date),
    createdAt: asDate(raw.created_at),
    updatedAt: new Date(),
  };
}

export function mapGoCardlessSubscription(rawValue: unknown) {
  const raw = asRecord(rawValue);
  const id = asText(raw.id);
  if (!id) return null;
  const links = asRecord(raw.links);
  const upcomingPayments = Array.isArray(raw.upcoming_payments) ? raw.upcoming_payments : [];
  const firstUpcomingPayment = asRecord(upcomingPayments[0]);
  return {
    id,
    mandateId: asText(links.mandate),
    name: asText(raw.name),
    amountPence: asAmount(raw.amount),
    currency: asText(raw.currency),
    intervalUnit: asText(raw.interval_unit),
    status: asText(raw.status),
    upcomingPaymentDate: asDateString(firstUpcomingPayment.charge_date),
    updatedAt: new Date(),
  };
}

export function mapGoCardlessPayment(
  rawValue: unknown,
  failureCause: string | null = null,
  failureDescription: string | null = null,
) {
  const raw = asRecord(rawValue);
  const id = asText(raw.id);
  const amountPence = asAmount(raw.amount);
  const currency = asText(raw.currency);
  const status = asText(raw.status);
  if (!id || amountPence === null || !currency || !status) return null;
  const links = asRecord(raw.links);
  return {
    id,
    mandateId: asText(links.mandate),
    subscriptionId: asText(links.subscription),
    amountPence,
    currency,
    chargeDate: asDateString(raw.charge_date),
    status,
    description: asText(raw.description),
    failureCause,
    failureDescription: failureDescription ?? asText(raw.failure_description),
    willAttemptRetry: typeof raw.will_attempt_retry === "boolean" ? raw.will_attempt_retry : null,
    retryCount: 0,
    updatedAt: new Date(),
  };
}

function eventResourceId(resourceType: string | null, links: Raw): string | null {
  if (!resourceType) return null;
  const linkName = resourceType.replace(/s$/, "");
  return asText(links[linkName]);
}

export function mapGoCardlessEvent(rawValue: unknown, sourceOrigin: string | null, originMismatch: boolean) {
  const raw = asRecord(rawValue);
  const id = asText(raw.id);
  if (!id) return null;
  const links = asRecord(raw.links);
  const details = asRecord(raw.details);
  const resourceType = asText(raw.resource_type);
  const source = asRecord(raw.source);
  const safeLinks = Object.fromEntries(
    ["customer", "mandate", "payment", "subscription"].flatMap(key => {
      const value = asText(links[key]);
      return value ? [[key, value]] : [];
    }),
  );
  const safeDetails = Object.fromEntries(
    ["origin", "cause", "description"].flatMap(key => {
      const value = asText(details[key]);
      return value ? [[key, value]] : [];
    }),
  );
  return {
    id,
    resourceType,
    action: asText(raw.action),
    resourceId: eventResourceId(resourceType, links),
    customerId: asText(links.customer),
    detailsOrigin: asText(details.origin),
    detailsCause: asText(details.cause),
    detailsDescription: asText(details.description),
    sourceOrigin: sourceOrigin ?? asText(source.type),
    originMismatch,
    createdAt: asDate(raw.created_at),
    receivedAt: new Date(),
    processedAt: null,
    rawEvent: {
      id,
      resource_type: resourceType,
      action: asText(raw.action),
      created_at: asText(raw.created_at),
      links: safeLinks,
      details: safeDetails,
    },
  };
}

export function goCardlessEventOriginMatchesEnvironment(origin: string | null, environment: GoCardlessEnvironment): boolean {
  if (!origin?.trim()) return false;
  const normalized = origin.trim().toLowerCase().replace(/\/+$/, "");
  const sandboxValues = new Set([
    "sandbox",
    "api-sandbox.gocardless.com",
    "https://api-sandbox.gocardless.com",
  ]);
  const liveValues = new Set([
    "live",
    "api.gocardless.com",
    "https://api.gocardless.com",
  ]);
  return environment === "sandbox" ? sandboxValues.has(normalized) : liveValues.has(normalized);
}
