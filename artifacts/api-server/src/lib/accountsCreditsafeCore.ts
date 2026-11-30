import type {
  CompanyReportDirector,
  CompanyReportSummary,
  CompanySearchMatch,
  CompanySearchResult,
} from "@workspace/api-zod";

export type CompanySearchKind = "name" | "number";

export function classifyCompanySearch(rawQuery: string): {
  searchType: CompanySearchKind;
  normalizedQuery: string;
} {
  const query = rawQuery.trim().replace(/\s+/g, " ");
  if (!query) throw new Error("Enter a company name or number.");
  if (query.length > 200) throw new Error("Search text must be 200 characters or fewer.");

  const compact = query.toUpperCase().replace(/[\s-]/g, "");
  const numberLike = /^[A-Z]{0,2}\d+$/.test(compact);
  if (numberLike) {
    if (/^\d{1,8}$/.test(compact)) {
      return { searchType: "number", normalizedQuery: compact.padStart(8, "0") };
    }
    if (/^(?:SC|NI|OC|SO|NC|LP|SL|SP|SA|SE|FC|IC|GE|GS|ES|SG|BR|FI|SI)\d{6}$/.test(compact)) {
      return { searchType: "number", normalizedQuery: compact };
    }
    throw new Error("Enter a valid UK company number, such as 01234567 or SC123456.");
  }

  if (query.length < 2) throw new Error("Enter at least 2 characters of the company name.");
  return { searchType: "name", normalizedQuery: query };
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

function pathValue(root: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    if (Array.isArray(value) && /^\d+$/.test(key)) return value[Number(key)];
    return record(value)?.[key];
  }, root);
}

function textValue(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function numberValue(value: unknown): number | null {
  const raw = record(value)?.value ?? value;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Number(raw.replace(/[£,\s]/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function firstText(root: unknown, paths: string[]): string | null {
  for (const path of paths) {
    const value = textValue(pathValue(root, path));
    if (value) return value;
  }
  return null;
}

function firstNumber(root: unknown, paths: string[]): number | null {
  for (const path of paths) {
    const value = numberValue(pathValue(root, path));
    if (value !== null) return value;
  }
  return null;
}

function displayAddress(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  const address = record(value);
  const parts = [
    address?.street,
    address?.city,
    address?.postCode,
    address?.country,
  ].map(textValue).filter(Boolean).join(", ");
  return textValue(address?.simpleValue)
    ?? textValue(address?.formattedValue)
    ?? (parts || null);
}

function normalizeMatch(value: unknown): CompanySearchMatch | null {
  const company = record(value);
  if (!company) return null;
  const connectId = firstText(company, ["connectId", "id", "companyId"]);
  const name = firstText(company, ["name", "businessName", "companyName"]);
  if (!connectId || !name) return null;
  return {
    connectId,
    companyNumber: firstText(company, ["regNo", "companyNumber", "registrationNumber"]),
    name,
    status: firstText(company, ["companyStatus.status", "status.status", "companyStatus", "status"]),
    address: displayAddress(company.address ?? company.registeredAddress),
  };
}

export function mapCompanySearchResponse(
  value: unknown,
  searchType: CompanySearchKind,
  normalizedQuery: string,
  environment: "sandbox" | "production",
): CompanySearchResult {
  const response = record(value);
  const companies = Array.isArray(response?.companies)
    ? response.companies
    : Array.isArray(response?.results)
      ? response.results
      : [];
  return {
    searchType,
    normalizedQuery,
    environment,
    matches: companies.map(normalizeMatch).filter((match): match is CompanySearchMatch => match !== null),
  };
}

function mapDirector(value: unknown): CompanyReportDirector | null {
  const director = record(value);
  if (!director) return null;
  const name = firstText(director, ["name", "directorName", "personName"])
    ?? [director.firstName, director.lastName].map(textValue).filter(Boolean).join(" ");
  if (!name) return null;
  return {
    name,
    role: firstText(director, ["role", "position", "appointmentType"]),
    appointedOn: firstText(director, ["appointedOn", "appointmentDate", "dateOfAppointment"]),
    resignedOn: firstText(director, ["resignedOn", "resignationDate", "dateOfResignation"]),
  };
}

function mapDirectors(report: unknown): CompanyReportDirector[] {
  const keys = [
    "directors.currentDirectors",
    "directors.previousDirectors",
    "directors.recentAppointments",
    "directors.recentResignations",
    "directors.appointments",
    "directors.resignations",
  ];
  const seen = new Set<string>();
  const result: CompanyReportDirector[] = [];
  for (const key of keys) {
    const value = pathValue(report, key);
    if (!Array.isArray(value)) continue;
    for (const candidate of value) {
      const director = mapDirector(candidate);
      if (!director) continue;
      const key = [
        director.name.toLocaleLowerCase("en-GB"),
        director.role?.toLocaleLowerCase("en-GB") ?? "",
        director.appointedOn ?? "",
        director.resignedOn ?? "",
      ].join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(director);
    }
  }
  return result;
}

function yearsBetween(dateText: string | null, now: Date): number | null {
  if (!dateText) return null;
  const date = new Date(dateText);
  if (!Number.isFinite(date.getTime()) || date.getTime() > now.getTime()) return null;
  const years = (now.getTime() - date.getTime()) / (365.2425 * 24 * 60 * 60 * 1000);
  return Math.round(years * 10) / 10;
}

function ccjSummary(report: unknown): { count: number | null; value: number | null } {
  const negative = pathValue(report, "negativeInformation");
  const candidatePaths = [
    "countyCourtJudgments.last12Months",
    "countyCourtJudgements.last12Months",
    "ccjs.last12Months",
    "courtJudgments.last12Months",
    "courtJudgements.last12Months",
  ];
  for (const path of candidatePaths) {
    const value = pathValue(negative, path);
    const summary = record(value);
    if (summary) {
      return {
        count: firstNumber(summary, ["count", "number", "totalCount"]),
        value: firstNumber(summary, ["value", "totalValue", "amount"]),
      };
    }
  }
  return {
    count: firstNumber(negative, [
      "ccjCountLast12Months",
      "countyCourtJudgmentsCountLast12Months",
      "countyCourtJudgementsCountLast12Months",
    ]),
    value: firstNumber(negative, [
      "ccjValueLast12Months",
      "countyCourtJudgmentsValueLast12Months",
      "countyCourtJudgementsValueLast12Months",
    ]),
  };
}

export function mapCreditsafeReport(
  value: unknown,
  connectId: string,
  environment: "sandbox" | "production",
  checkedAt = new Date(),
): CompanyReportSummary {
  const root = record(value);
  const report = root?.report ?? root?.companyReport ?? root?.companyCreditReport ?? value;
  const incorporationDate = firstText(report, [
    "companyIdentification.basicInformation.companyRegistrationDate",
    "companyIdentification.basicInformation.incorporationDate",
    "companySummary.companyRegistrationDate",
  ]);
  const ccjs = ccjSummary(report);
  const directors = mapDirectors(report);

  return {
    connectId,
    companyName: firstText(report, [
      "companySummary.businessName",
      "companySummary.name",
      "companyIdentification.basicInformation.businessName",
      "companyIdentification.basicInformation.companyName",
    ]),
    companyNumber: firstText(report, [
      "companyIdentification.basicInformation.companyRegistrationNumber",
      "companyIdentification.basicInformation.regNo",
      "companySummary.regNo",
    ]),
    companyStatus: firstText(report, [
      "companySummary.companyStatus.status",
      "companySummary.companyStatus.description",
      "companySummary.companyStatus",
    ]),
    creditScore: firstNumber(report, [
      "creditScore.currentCreditRating.providerValue.value",
      "creditScore.currentCreditRating.value",
      "creditScore.currentCreditRating.score",
    ]),
    ratingBand: firstText(report, [
      "creditScore.currentCreditRating.commonValue",
      "creditScore.currentCreditRating.rating",
    ]),
    ratingDescription: firstText(report, [
      "creditScore.currentCreditRating.commonDescription",
      "creditScore.currentCreditRating.description",
    ]),
    creditLimit: firstNumber(report, [
      "creditScore.currentCreditRating.creditLimit.value",
      "creditScore.currentCreditRating.creditLimit",
    ]),
    incorporationDate,
    yearsTrading: yearsBetween(incorporationDate, checkedAt),
    latestAccountsDate: firstText(report, [
      "financialStatements.0.yearEndDate",
      "financialStatements.0.accountsDate",
    ]),
    ccjCount12m: ccjs.count,
    ccjValue12m: ccjs.value,
    directors,
    environment,
    checkedAt: checkedAt.toISOString(),
  };
}
