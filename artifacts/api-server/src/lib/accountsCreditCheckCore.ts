import type { CompanyReportSummary } from "@workspace/api-zod";

export type CreditDecision = "APPROVE" | "REFER" | "DECLINE";
export type CreditMatchResolution = "resolved" | "no_match" | "unresolved";

export type CreditCheckRules = {
  approveMinScore: number;
  declineBelowScore: number;
  minYearsTradingForApprove: number;
  ccjLookbackMonths: number;
  creditLimitMonthsOfRental: number;
  recheckAfterDays: number;
};

export const DEFAULT_CREDIT_CHECK_RULES: CreditCheckRules = {
  approveMinScore: 51,
  declineBelowScore: 30,
  minYearsTradingForApprove: 2,
  ccjLookbackMonths: 12,
  creditLimitMonthsOfRental: 6,
  recheckAfterDays: 90,
};

export type CreditDecisionResult = {
  decision: CreditDecision;
  reasons: string[];
};

function formatGbp(value: number): string {
  return `£${value.toLocaleString("en-GB", { maximumFractionDigits: 0 })}`;
}

function subtractMonths(date: Date, months: number): Date {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

function recentDate(value: string | null, months: number, now: Date): boolean {
  if (!value) return false;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getTime() > now.getTime()) return false;
  const cutoff = subtractMonths(now, months);
  return date.getTime() >= cutoff.getTime();
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function pathValue(root: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (Array.isArray(current) && /^\d+$/.test(key)) return current[Number(key)];
    return record(current)?.[key];
  }, root);
}

function rawCcjEntries(rawReport: unknown): Array<{ date: string | null; value: number | null }> | null {
  const root = record(rawReport);
  const report = root?.report ?? root?.companyReport ?? root?.companyCreditReport ?? rawReport;
  const paths = [
    "negativeInformation.countyCourtJudgments",
    "negativeInformation.countyCourtJudgements",
    "negativeInformation.ccjs",
    "negativeInformation.courtJudgments",
    "negativeInformation.courtJudgements",
  ];
  for (const path of paths) {
    const candidate = pathValue(report, path);
    const object = record(candidate);
    const entries = Array.isArray(candidate)
      ? candidate
      : [
        object?.items,
        object?.records,
        object?.judgments,
        object?.judgements,
        object?.entries,
        object?.results,
      ].find(Array.isArray);
    if (!Array.isArray(entries)) continue;
    return entries.flatMap(entry => {
      const judgment = record(entry);
      if (!judgment) return [];
      const rawValue = judgment.value ?? judgment.amount ?? judgment.registeredValue;
      const valueObject = record(rawValue);
      const numericValue = valueObject?.value ?? rawValue;
      const value = typeof numericValue === "number"
        ? numericValue
        : typeof numericValue === "string" && Number.isFinite(Number(numericValue.replace(/[£,\s]/g, "")))
          ? Number(numericValue.replace(/[£,\s]/g, ""))
          : null;
      const dateValue = judgment.judgmentDate ?? judgment.judgementDate ?? judgment.date
        ?? judgment.registeredDate ?? judgment.actionDate ?? judgment.recordDate;
      return [{
        date: typeof dateValue === "string" && dateValue.trim() ? dateValue.trim() : null,
        value: value !== null && Number.isFinite(value) ? value : null,
      }];
    });
  }
  return null;
}

export function evaluateCreditDecision(
  report: CompanyReportSummary | null,
  rules: CreditCheckRules,
  monthlyRental: number | null,
  matchResolution: CreditMatchResolution = "resolved",
  now = new Date(),
  rawReport?: unknown,
): CreditDecisionResult {
  const declineReasons: string[] = [];
  const referReasons: string[] = [];

  if (matchResolution === "no_match") {
    referReasons.push("No Creditsafe match – manual check needed.");
  } else if (matchResolution === "unresolved") {
    referReasons.push("More than one Creditsafe match remains unresolved.");
  }

  if (matchResolution === "resolved" && report) {
    const status = report.companyStatus?.trim();
    if (!status) {
      referReasons.push("Company status is not available.");
    } else if (status.toLocaleLowerCase("en-GB") !== "active") {
      declineReasons.push(`Company status is ${status} – the company is not active.`);
    }

    if (report.creditScore === null) {
      referReasons.push("Credit score is not available.");
    } else if (report.creditScore < rules.declineBelowScore) {
      declineReasons.push(`Credit score ${report.creditScore} is below the decline threshold of ${rules.declineBelowScore}.`);
    } else if (report.creditScore < rules.approveMinScore) {
      referReasons.push(`Credit score ${report.creditScore} is below the approval threshold of ${rules.approveMinScore}.`);
    }

    if (report.yearsTrading === null) {
      referReasons.push("Trading history is not available.");
    } else if (report.yearsTrading < rules.minYearsTradingForApprove) {
      referReasons.push(`Trading ${report.yearsTrading} years – below the ${rules.minYearsTradingForApprove}-year minimum.`);
    }

    const entries = rawCcjEntries(rawReport);
    let ccjCount: number | null = null;
    let ccjValue: number | null = null;
    if (entries) {
      const undated = entries.some(entry => !entry.date || !Number.isFinite(new Date(entry.date).getTime()));
      if (!undated) {
        const recent = entries.filter(entry => recentDate(entry.date, rules.ccjLookbackMonths, now));
        ccjCount = recent.length;
        ccjValue = recent.every(entry => entry.value !== null)
          ? recent.reduce((total, entry) => total + (entry.value ?? 0), 0)
          : null;
      }
    } else if (rules.ccjLookbackMonths === 12) {
      ccjCount = report.ccjCount12m;
      ccjValue = report.ccjValue12m;
    } else if (report.ccjCount12m === 0 && rules.ccjLookbackMonths < 12) {
      ccjCount = 0;
      ccjValue = 0;
    }
    if (ccjCount === null) {
      referReasons.push(`CCJ information for the last ${rules.ccjLookbackMonths} months is not available.`);
    } else if (ccjCount > 0) {
      const valueText = ccjValue === null ? "" : ` (${formatGbp(ccjValue)})`;
      referReasons.push(`${ccjCount} CCJ${ccjCount === 1 ? "" : "s"}${valueText} in the last ${rules.ccjLookbackMonths} months.`);
    }

    for (const director of report.directors) {
      const appointmentIsRecent = recentDate(director.appointedOn, 12, now);
      const resignationIsRecent = recentDate(director.resignedOn, 12, now);
      if (appointmentIsRecent || resignationIsRecent) {
        const action = appointmentIsRecent && resignationIsRecent
          ? "was appointed and resigned"
          : appointmentIsRecent
            ? "was appointed"
            : "resigned";
        referReasons.push(`${director.name} ${action} in the last 12 months.`);
      }
    }

    if (report.creditLimit === null) {
      referReasons.push("Recommended credit limit is not available.");
    } else if (monthlyRental !== null) {
      const requiredLimit = monthlyRental * rules.creditLimitMonthsOfRental;
      if (report.creditLimit < requiredLimit) {
        referReasons.push(
          `Recommended credit limit ${formatGbp(report.creditLimit)} is below ${rules.creditLimitMonthsOfRental} months of rental (${formatGbp(requiredLimit)}).`,
        );
      }
    }
  }

  return {
    decision: declineReasons.length ? "DECLINE" : referReasons.length ? "REFER" : "APPROVE",
    reasons: [...declineReasons, ...referReasons],
  };
}

export function effectiveCreditDecision(
  decision: CreditDecision,
  overrideDecision: "APPROVE" | "DECLINE" | null,
): CreditDecision {
  return overrideDecision ?? decision;
}

export function isCreditCheckStale(createdAt: Date | string, recheckAfterDays: number, now = new Date()): boolean {
  const timestamp = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt).getTime();
  if (!Number.isFinite(timestamp)) return true;
  return now.getTime() - timestamp > recheckAfterDays * 24 * 60 * 60 * 1000;
}
