import gocardless, { Environments } from "gocardless-nodejs";
import { logger } from "../lib/logger.js";
import {
  getNextGoCardlessCursor,
  GOCARDLESS_PAGE_SIZE,
  goCardlessEventOriginMatchesEnvironment,
} from "../lib/gocardlessCore.js";
import type { GoCardlessEnvironment } from "../lib/gocardlessCore.js";
export { goCardlessEventOriginMatchesEnvironment } from "../lib/gocardlessCore.js";
export type { GoCardlessEnvironment } from "../lib/gocardlessCore.js";

export type GoCardlessResourceType = "customers" | "mandates" | "subscriptions" | "payments" | "events";
type GoCardlessClient = ReturnType<typeof gocardless>;

export class GoCardlessIntegrationError extends Error {
  readonly statusCode: number | null;

  constructor(
    message: string,
    statusCode: number | null = null,
  ) {
    super(message);
    this.name = "GoCardlessIntegrationError";
    this.statusCode = statusCode;
  }
}

function getApiToken(): string {
  const token = process.env.GOCARDLESS_ACCESS_TOKEN?.trim();
  if (!token) throw new GoCardlessIntegrationError("GoCardless is not configured.", 503);
  return token;
}

export function getGoCardlessEnvironment(): GoCardlessEnvironment {
  const configured = process.env.GOCARDLESS_ENV?.trim().toLowerCase() ?? "sandbox";
  if (configured !== "sandbox" && configured !== "live") {
    throw new GoCardlessIntegrationError("GOCARDLESS_ENV must be sandbox or live.", 503);
  }
  return configured;
}

export function isGoCardlessConfigured(): boolean {
  try {
    getApiToken();
    getGoCardlessEnvironment();
    return true;
  } catch {
    return false;
  }
}

export function isGoCardlessWebhookConfigured(): boolean {
  return Boolean(process.env.GOCARDLESS_WEBHOOK_SECRET?.trim());
}

export function getGoCardlessClient(): GoCardlessClient {
  const environment = getGoCardlessEnvironment();
  return gocardless(
    getApiToken(),
    environment === "live" ? Environments.Live : Environments.Sandbox,
    { timeout: 20_000 },
  );
}

function statusFromError(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const value = error as {
    statusCode?: number;
    response?: { statusCode?: number };
    responseBody?: { error?: string };
  };
  return value.response?.statusCode ?? value.statusCode ?? null;
}

async function trackedApiCall<T>(endpoint: string, call: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await call();
      const response = result as T & { __response__?: { statusCode?: number } };
      logger.info({
        upstream: "gocardless",
        endpoint,
        statusCode: response?.__response__?.statusCode ?? 200,
        durationMs: Date.now() - startedAt,
      }, "GoCardless request completed");
      return result;
    } catch (error) {
      const statusCode = statusFromError(error);
      logger.warn({
        upstream: "gocardless",
        endpoint,
        statusCode,
        durationMs: Date.now() - startedAt,
      }, "GoCardless request failed");
      if (statusCode === 429 && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 250 * (2 ** attempt)));
        continue;
      }
      throw new GoCardlessIntegrationError(
        statusCode === 429
          ? "GoCardless rate limit reached. Try again shortly."
          : "GoCardless could not complete the request. Try again shortly.",
        statusCode,
      );
    }
  }
  throw new GoCardlessIntegrationError("GoCardless could not complete the request. Try again shortly.");
}

type ListPage = {
  [key: string]: unknown;
  meta?: { cursors?: { after?: string | null } };
};

async function* listAll<T>(
  resourceType: GoCardlessResourceType,
  itemKey: string,
  params: Record<string, unknown> = {},
): AsyncGenerator<T> {
  const client = getGoCardlessClient();
  const service = (client as unknown as Record<string, {
    list: (parameters: Record<string, unknown>) => Promise<ListPage>;
  }>)[resourceType];
  if (!service) throw new GoCardlessIntegrationError("Unsupported GoCardless resource.", 400);

  let after: string | undefined;
  do {
    const requestParams = { ...params, limit: GOCARDLESS_PAGE_SIZE, ...(after ? { after } : {}) };
    const page = await trackedApiCall(`GET /${resourceType}`, () => service.list(requestParams));
    const records = page[itemKey];
    if (Array.isArray(records)) {
      for (const record of records) yield record as T;
    }
    after = getNextGoCardlessCursor(page);
  } while (after);
}

export function listAllGoCardlessCustomers() {
  return listAll<Record<string, unknown>>("customers", "customers");
}

export function listAllGoCardlessMandates() {
  return listAll<Record<string, unknown>>("mandates", "mandates");
}

export function listAllGoCardlessSubscriptions() {
  return listAll<Record<string, unknown>>("subscriptions", "subscriptions");
}

export function listGoCardlessPaymentsSince(isoDate: string) {
  return listAll<Record<string, unknown>>("payments", "payments", { created_at: { gte: isoDate } });
}

export function listGoCardlessEventsSince(isoDate: string) {
  return listAll<Record<string, unknown>>("events", "events", { created_at: { gt: isoDate } });
}

export async function findGoCardlessResource(
  resourceType: "customers" | "mandates" | "payments" | "subscriptions",
  resourceId: string,
): Promise<Record<string, unknown>> {
  const client = getGoCardlessClient();
  const service = (client as unknown as Record<string, {
    find: (identity: string) => Promise<Record<string, unknown>>;
  }>)[resourceType];
  if (!service) throw new GoCardlessIntegrationError("Unsupported GoCardless resource.", 400);
  return trackedApiCall(`GET /${resourceType}/{id}`, () => service.find(resourceId));
}

export function logGoCardlessSchedulerFailure(endpoint: string, error: unknown): void {
  logger.error({
    upstream: "gocardless",
    endpoint,
    statusCode: statusFromError(error),
    errorType: error instanceof Error ? error.name : "UnknownError",
  }, "GoCardless scheduled operation failed");
}
