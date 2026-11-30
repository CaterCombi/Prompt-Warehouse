import { logger } from "../lib/logger.js";
import {
  companiesHouseBasicAuthorization,
  isValidCompaniesHouseNumber,
  mapCompaniesHouseCompany,
  mapCompaniesHouseSearchItems,
} from "./companiesHouseCore.js";
import type {
  CompaniesHouseCompany,
  CompaniesHouseSearchMatch,
  CompanyFiling,
  CompanyOfficer,
  CompanyProfile,
  CompanySearchItem,
} from "./companiesHouseCore.js";
export {
  companiesHouseBasicAuthorization,
  isValidCompaniesHouseNumber,
  mapCompaniesHouseCompany,
  mapCompaniesHouseSearchItems,
} from "./companiesHouseCore.js";
export type { CompaniesHouseCompany, CompaniesHouseSearchMatch } from "./companiesHouseCore.js";

const API_BASE = "https://api.company-information.service.gov.uk";
const REQUEST_TIMEOUT_MS = 12_000;

export class CompaniesHouseError extends Error {
  readonly statusCode: number;

  constructor(
    message: string,
    statusCode: number,
  ) {
    super(message);
    this.name = "CompaniesHouseError";
    this.statusCode = statusCode;
  }
}

function getApiKey(): string {
  const apiKey = process.env.COMPANIES_HOUSE_API_KEY?.trim();
  if (!apiKey) {
    throw new CompaniesHouseError("Companies House lookup is not configured.", 503);
  }
  return apiKey;
}

async function getCompaniesHouseJson<T>(path: string, operation: string): Promise<T> {
  const startedAt = Date.now();
  const response = await fetch(`${API_BASE}${path}`, {
    headers: {
      Accept: "application/json",
      Authorization: companiesHouseBasicAuthorization(getApiKey()),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch((error: unknown) => {
    logger.warn({
      operation,
      upstream: "companies_house",
      durationMs: Date.now() - startedAt,
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "Companies House request failed");
    throw new CompaniesHouseError("Companies House could not be reached. Try again shortly.", 502);
  });

  logger.info({
    operation,
    upstream: "companies_house",
    statusCode: response.status,
    durationMs: Date.now() - startedAt,
  }, "Companies House request completed");

  if (!response.ok) {
    if (response.status === 404) {
      throw new CompaniesHouseError("No Companies House record was found for that company.", 404);
    }
    if (response.status === 401) {
      throw new CompaniesHouseError("Companies House credentials were rejected. Check the configured API key.", 503);
    }
    if (response.status === 429) {
      throw new CompaniesHouseError("Companies House rate limit reached. Try again shortly.", 429);
    }
    throw new CompaniesHouseError("Companies House could not complete the request. Try again shortly.", 502);
  }

  return response.json() as Promise<T>;
}

export async function searchCompaniesHouseCompanies(query: string): Promise<CompaniesHouseSearchMatch[]> {
  const normalizedQuery = query.trim().slice(0, 120);
  if (normalizedQuery.length < 2) {
    throw new CompaniesHouseError("Enter at least two characters to search Companies House.", 400);
  }
  const params = new URLSearchParams({ q: normalizedQuery, items_per_page: "10" });
  const result = await getCompaniesHouseJson<{ items?: CompanySearchItem[] }>(
    `/search/companies?${params.toString()}`,
    "company_search",
  );
  return mapCompaniesHouseSearchItems(result.items ?? []);
}

export async function getCompaniesHouseCompany(companyNumber: string): Promise<CompaniesHouseCompany> {
  const normalizedNumber = companyNumber.trim().toUpperCase();
  if (!isValidCompaniesHouseNumber(normalizedNumber)) {
    throw new CompaniesHouseError("Enter a valid Companies House number.", 400);
  }

  const encodedNumber = encodeURIComponent(normalizedNumber);
  const [profile, officersResult, filingsResult] = await Promise.all([
    getCompaniesHouseJson<CompanyProfile>(`/company/${encodedNumber}`, "company_profile"),
    getCompaniesHouseJson<{ items?: CompanyOfficer[] }>(`/company/${encodedNumber}/officers?items_per_page=100`, "company_officers"),
    getCompaniesHouseJson<{ items?: CompanyFiling[] }>(`/company/${encodedNumber}/filing-history?items_per_page=20`, "company_filing_history"),
  ]);
  return mapCompaniesHouseCompany(
    profile,
    officersResult.items ?? [],
    filingsResult.items ?? [],
    new Date().toISOString(),
    normalizedNumber,
  );
}
