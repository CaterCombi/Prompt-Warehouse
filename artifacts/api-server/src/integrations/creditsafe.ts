import type { Logger } from "pino";
import type { CompanyReportSummary, CompanySearchResult } from "@workspace/api-zod";
import {
  classifyCompanySearch,
  mapCompanySearchResponse,
  mapCreditsafeReport,
} from "../lib/accountsCreditsafeCore";

type CreditsafeEnvironment = "sandbox" | "production";
type JsonRecord = Record<string, unknown>;

export class CreditsafeError extends Error {
  readonly statusCode: number;

  constructor(
    message: string,
    statusCode: number,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.name = "CreditsafeError";
  }
}

let cachedToken: { token: string; baseUrl: string; expiresAt: number } | null = null;
let authRequest: Promise<string> | null = null;
let cachedCriteria: { baseUrl: string; value: unknown; expiresAt: number } | null = null;

function config(): { baseUrl: string; environment: CreditsafeEnvironment; username: string; password: string } {
  const environment = (process.env.CREDITSAFE_ENV ?? "sandbox").toLowerCase();
  if (environment !== "sandbox" && environment !== "production") {
    throw new CreditsafeError("Creditsafe environment must be set to sandbox or production.", 503);
  }
  const username = process.env.CREDITSAFE_USERNAME;
  const password = process.env.CREDITSAFE_PASSWORD;
  if (!username || !password) {
    throw new CreditsafeError(
      "Creditsafe is not configured. Add CREDITSAFE_USERNAME and CREDITSAFE_PASSWORD to the API service's environment variables.",
      503,
    );
  }
  return {
    environment,
    username,
    password,
    baseUrl: environment === "production"
      ? "https://connect.creditsafe.com/v1"
      : "https://connect.sandbox.creditsafe.com/v1",
  };
}

export function getCreditsafeEnvironment(): CreditsafeEnvironment {
  return config().environment;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function logCall(logger: Logger, endpoint: string, statusCode: number | null, startedAt: number): void {
  logger.info(
    { service: "Creditsafe", endpoint, statusCode, durationMs: Date.now() - startedAt },
    "Creditsafe API call",
  );
}

async function fetchWithRateLimit(
  url: string,
  endpoint: string,
  init: RequestInit,
  logger: Logger,
): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetch(url, init);
      logCall(logger, endpoint, response.status, startedAt);
    } catch {
      logCall(logger, endpoint, null, startedAt);
      throw new CreditsafeError("Creditsafe could not be reached. Try again shortly.", 502);
    }
    if (response.status !== 429) return response;
    if (attempt < 2) await sleep(500 * 2 ** attempt);
  }
  throw new CreditsafeError("Creditsafe is busy. Try again in a minute.", 502);
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json() as unknown;
  } catch {
    throw new CreditsafeError("Creditsafe returned an unreadable response. Try again shortly.", 502);
  }
}

function publicFailure(status: number, endpoint: "search" | "report"): CreditsafeError {
  if (status === 401) {
    return new CreditsafeError("Creditsafe login failed. Check the API service credentials.", 502);
  }
  if (status === 403) {
    return new CreditsafeError("Creditsafe did not allow this request. Check the account's API access.", 502);
  }
  if (status === 404 && endpoint === "report") {
    return new CreditsafeError("Creditsafe does not have an online report for this company.", 404);
  }
  if (status === 400 && endpoint === "search") {
    return new CreditsafeError("Creditsafe could not process that search. Check the company name or number.", 400);
  }
  return new CreditsafeError(
    endpoint === "search"
      ? "Creditsafe company search failed. Try again shortly."
      : "Creditsafe report could not be retrieved. Try again shortly.",
    502,
  );
}

async function authenticate(logger: Logger, settings: ReturnType<typeof config>): Promise<string> {
  const response = await fetchWithRateLimit(
    `${settings.baseUrl}/authenticate`,
    "/authenticate",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: settings.username, password: settings.password }),
    },
    logger,
  );
  if (response.status === 401) {
    throw new CreditsafeError("Creditsafe login failed. Check the API service credentials.", 502);
  }
  if (!response.ok) throw publicFailure(response.status, "search");
  const payload = record(await readJson(response));
  const token = [payload.token, payload.jwt, payload.accessToken]
    .find((value): value is string => typeof value === "string" && value.length > 0);
  if (!token) throw new CreditsafeError("Creditsafe login did not return an access token.", 502);
  cachedToken = {
    token,
    baseUrl: settings.baseUrl,
    expiresAt: Date.now() + 55 * 60 * 1000,
  };
  return token;
}

async function getToken(logger: Logger, settings: ReturnType<typeof config>): Promise<string> {
  if (
    cachedToken
    && cachedToken.baseUrl === settings.baseUrl
    && cachedToken.expiresAt > Date.now()
  ) return cachedToken.token;
  if (!authRequest) {
    authRequest = authenticate(logger, settings).finally(() => {
      authRequest = null;
    });
  }
  return authRequest;
}

async function requestJson(
  path: string,
  endpoint: string,
  logger: Logger,
  failureKind: "search" | "report",
): Promise<unknown> {
  const settings = config();
  let retriedAuth = false;
  while (true) {
    const token = await getToken(logger, settings);
    const response = await fetchWithRateLimit(
      `${settings.baseUrl}${path}`,
      endpoint,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
      logger,
    );
    if (response.status === 401 && !retriedAuth) {
      cachedToken = null;
      retriedAuth = true;
      continue;
    }
    if (!response.ok) throw publicFailure(response.status, failureKind);
    return readJson(response);
  }
}

function criteriaSupports(criteria: unknown, searchType: "name" | "number"): boolean {
  const serialized = JSON.stringify(criteria).toLowerCase().replace(/[^a-z0-9]/g, "");
  return searchType === "number"
    ? serialized.includes("regno") || serialized.includes("registrationnumber")
    : serialized.includes("companyname") || serialized.includes("businessname") || serialized.includes("name");
}

async function getSearchCriteria(
  logger: Logger,
  settings: ReturnType<typeof config>,
): Promise<unknown> {
  if (
    cachedCriteria
    && cachedCriteria.baseUrl === settings.baseUrl
    && cachedCriteria.expiresAt > Date.now()
  ) return cachedCriteria.value;
  const criteria = await requestJson(
    "/companies/searchcriteria?countries=GB",
    "/companies/searchcriteria",
    logger,
    "search",
  );
  cachedCriteria = {
    baseUrl: settings.baseUrl,
    value: criteria,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  };
  return criteria;
}

export async function searchCreditsafeCompanies(
  rawQuery: string,
  logger: Logger,
): Promise<CompanySearchResult> {
  let search: ReturnType<typeof classifyCompanySearch>;
  try {
    search = classifyCompanySearch(rawQuery);
  } catch (error) {
    throw new CreditsafeError(
      error instanceof Error ? error.message : "Enter a valid UK company name or number.",
      400,
    );
  }
  const { searchType, normalizedQuery } = search;
  const settings = config();
  const criteria = await getSearchCriteria(logger, settings);
  if (!criteriaSupports(criteria, searchType)) {
    throw new CreditsafeError(
      "Creditsafe's GB search criteria did not confirm the requested search field.",
      502,
    );
  }

  const query = new URLSearchParams({ countries: "GB", page: "1", pageSize: "20" });
  query.set(searchType === "number" ? "regNo" : "name", normalizedQuery);
  const response = await requestJson(
    `/companies?${query.toString()}`,
    "/companies",
    logger,
    "search",
  );
  return mapCompanySearchResponse(response, searchType, normalizedQuery, settings.environment);
}

export async function getCreditsafeCompanyReport(
  connectId: string,
  logger: Logger,
): Promise<CompanyReportSummary> {
  const result = await getCreditsafeCompanyReportDetails(connectId, logger);
  return result.summary;
}

export async function getCreditsafeCompanyReportDetails(
  connectId: string,
  logger: Logger,
): Promise<{ summary: CompanyReportSummary; rawReport: Record<string, unknown> }> {
  const id = connectId.trim();
  if (!id || id.length > 200) throw new CreditsafeError("Choose a company from the search results.", 400);
  const settings = config();
  const rawReport = await requestJson(
    `/companies/${encodeURIComponent(id)}?language=en`,
    "/companies/{connectId}",
    logger,
    "report",
  );
  if (!rawReport || typeof rawReport !== "object" || Array.isArray(rawReport)) {
    throw new CreditsafeError("Creditsafe returned an unreadable company report. Try again shortly.", 502);
  }
  return {
    summary: mapCreditsafeReport(rawReport, id, settings.environment),
    rawReport: rawReport as Record<string, unknown>,
  };
}
