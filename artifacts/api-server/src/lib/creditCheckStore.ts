import { and, desc, eq, ilike, or } from "drizzle-orm";
import { db, creditChecks, creditCheckRules } from "@workspace/db";
import type { CreditCheckRecord, CreditCheckSettings } from "@workspace/api-zod";
import {
  effectiveCreditDecision,
  isCreditCheckStale,
  type CreditDecision,
} from "./accountsCreditCheckCore.js";

export async function ensureCreditCheckRules() {
  await db.insert(creditCheckRules)
    .values({ id: "default" })
    .onConflictDoNothing({ target: creditCheckRules.id });
  const [rules] = await db.select().from(creditCheckRules).where(eq(creditCheckRules.id, "default"));
  if (!rules) throw new Error("Creditsafe decision rules could not be loaded.");
  return rules;
}

export function toCreditCheckSettings(
  rules: Awaited<ReturnType<typeof ensureCreditCheckRules>>,
): CreditCheckSettings {
  return {
    approveMinScore: rules.approveMinScore,
    declineBelowScore: rules.declineBelowScore,
    minYearsTradingForApprove: rules.minYearsTradingForApprove,
    ccjLookbackMonths: rules.ccjLookbackMonths,
    creditLimitMonthsOfRental: rules.creditLimitMonthsOfRental,
    recheckAfterDays: rules.recheckAfterDays,
    referralOwnerId: rules.referralOwnerId,
    updatedBy: rules.updatedBy,
    updatedAt: rules.updatedAt.toISOString(),
  };
}

export function toCreditCheckRecord(
  check: typeof creditChecks.$inferSelect,
  recheckAfterDays: number,
): CreditCheckRecord {
  const decision = check.decision as CreditDecision;
  const overrideDecision = check.overrideDecision as "APPROVE" | "DECLINE" | null;
  return {
    id: check.id,
    createdAt: check.createdAt.toISOString(),
    checkedBy: check.checkedBy,
    searchQuery: check.searchQuery,
    companyNumber: check.companyNumber,
    connectId: check.connectId,
    companyName: check.companyName,
    companyStatus: check.companyStatus,
    creditScore: check.creditScore,
    ratingBand: check.ratingBand,
    creditLimit: check.creditLimit,
    yearsTrading: check.yearsTrading,
    ccjCount12m: check.ccjCount12m,
    ccjValue12m: check.ccjValue12m,
    monthlyRental: check.monthlyRental,
    decision,
    effectiveDecision: effectiveCreditDecision(decision, overrideDecision),
    reasons: check.reasons ?? [],
    overrideDecision,
    overrideBy: check.overrideBy,
    overrideNote: check.overrideNote,
    hubspotCompanyId: check.hubspotCompanyId,
    hubspotDealId: check.hubspotDealId,
    hubspotSyncStatus: check.hubspotSyncStatus as CreditCheckRecord["hubspotSyncStatus"],
    hubspotSyncError: check.hubspotSyncError,
    environment: check.environment as CreditCheckRecord["environment"],
    isStale: isCreditCheckStale(check.createdAt, recheckAfterDays),
  };
}

export async function findCreditChecks(search?: string) {
  const normalized = search?.trim().replace(/[%_\\]/g, "\\$&");
  const where = normalized
    ? or(
      ilike(creditChecks.companyName, `%${normalized}%`),
      ilike(creditChecks.companyNumber, `%${normalized}%`),
      ilike(creditChecks.searchQuery, `%${normalized}%`),
    )
    : undefined;
  return db.select()
    .from(creditChecks)
    .where(where ? and(where) : undefined)
    .orderBy(desc(creditChecks.createdAt))
    .limit(500);
}
