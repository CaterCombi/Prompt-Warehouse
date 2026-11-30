import { desc, eq } from "drizzle-orm";
import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import {
  GetAccountsCreditCheckSettingsResponse,
  GetAccountsCreditChecksQueryParams,
  GetAccountsCreditChecksResponse,
  GetAccountsHubSpotOwnersResponse,
  GetCompaniesHouseCompanyParams,
  GetCompaniesHouseCompanyResponse,
  OverrideAccountsCreditCheckBody,
  OverrideAccountsCreditCheckParams,
  OverrideAccountsCreditCheckResponse,
  RecheckAccountsCreditCheckParams,
  RecheckAccountsCreditCheckResponse,
  RequestAccountsCompanyReportBody,
  RequestAccountsCompanyReportResponse,
  RunAccountsCreditCheckBody,
  RunAccountsCreditCheckResponse,
  SearchCompaniesHouseBody,
  SearchCompaniesHouseResponse,
  SearchAccountsCompanyBody,
  SearchAccountsCompanyResponse,
  SearchAccountsHubSpotDealsQueryParams,
  SearchAccountsHubSpotDealsResponse,
  UpdateAccountsCreditCheckSettingsBody,
  UpdateAccountsCreditCheckSettingsResponse,
} from "@workspace/api-zod";
import { db, creditChecks, creditCheckRules } from "@workspace/db";
import { requireAccounts } from "../middlewares/requireAccounts.js";
import { requireAuth } from "../middlewares/requireAuth.js";
import {
  CreditsafeError,
  getCreditsafeCompanyReportDetails,
  getCreditsafeEnvironment,
  getCreditsafeCompanyReport,
  searchCreditsafeCompanies,
} from "../integrations/creditsafe.js";
import {
  CompaniesHouseError,
  getCompaniesHouseCompany,
  searchCompaniesHouseCompanies,
} from "../integrations/companiesHouse.js";
import {
  HubSpotAccountsError,
  fetchHubSpotOwners,
  searchHubSpotDeals,
  writeCreditCheckToHubSpot,
} from "../integrations/hubspotAccounts.js";
import {
  evaluateCreditDecision,
  type CreditDecision,
} from "../lib/accountsCreditCheckCore.js";
import {
  ensureCreditCheckRules,
  findCreditChecks,
  toCreditCheckRecord,
  toCreditCheckSettings,
} from "../lib/creditCheckStore.js";

const router: IRouter = Router();
router.use(requireAuth, requireAccounts);

type AuthenticatedUser = { username?: string; isAdmin?: boolean };

function currentUser(req: Request): AuthenticatedUser {
  return (req as Request & { user?: AuthenticatedUser }).user ?? {};
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!currentUser(req).isAdmin) {
    res.status(403).json({ error: "Administrator access is required." });
    return;
  }
  next();
}

function safeHubSpotWarning(error: unknown): string {
  return error instanceof HubSpotAccountsError
    ? error.message
    : "The credit check was saved locally, but HubSpot could not be updated.";
}

async function writeCheckToHubSpot(
  check: typeof creditChecks.$inferSelect,
  referralOwnerId: string | null,
): Promise<{ check: typeof creditChecks.$inferSelect; warning: string | null }> {
  if (!check.hubspotDealId) return { check, warning: null };
  try {
    const companyId = await writeCreditCheckToHubSpot({
      dealId: check.hubspotDealId,
      decision: check.overrideDecision as CreditDecision | null ?? check.decision as CreditDecision,
      checkedAt: check.createdAt,
      companyName: check.companyName ?? check.searchQuery,
      companyNumber: check.companyNumber,
      creditScore: check.creditScore,
      creditLimit: check.creditLimit,
      reasons: check.overrideNote
        ? [...check.reasons, `Administrator override: ${check.overrideDecision} — ${check.overrideNote}`]
        : check.reasons,
      referralOwnerId,
    });
    const [updated] = await db.update(creditChecks)
      .set({
        hubspotCompanyId: companyId,
        hubspotSyncStatus: "succeeded",
        hubspotSyncError: null,
      })
      .where(eq(creditChecks.id, check.id))
      .returning();
    return { check: updated ?? check, warning: null };
  } catch (error) {
    const warning = safeHubSpotWarning(error);
    const [updated] = await db.update(creditChecks)
      .set({
        hubspotSyncStatus: "failed",
        hubspotSyncError: warning,
      })
      .where(eq(creditChecks.id, check.id))
      .returning();
    return { check: updated ?? check, warning };
  }
}

async function saveCheck(
  input: {
    query: string;
    connectId?: string;
    monthlyRental?: number;
    hubSpotDealId?: string;
    unresolvedMatch?: boolean;
  },
  req: Request,
  matchResolution: "resolved" | "no_match" | "unresolved",
  reportDetails: Awaited<ReturnType<typeof getCreditsafeCompanyReportDetails>> | null,
  match?: Awaited<ReturnType<typeof searchCreditsafeCompanies>>["matches"][number],
) {
  const rules = await ensureCreditCheckRules();
  const summary = reportDetails?.summary ?? null;
  const evaluation = evaluateCreditDecision(
    summary,
    rules,
    input.monthlyRental ?? null,
    matchResolution,
    new Date(),
    reportDetails?.rawReport,
  );
  const [saved] = await db.insert(creditChecks).values({
    checkedBy: currentUser(req).username ?? "unknown",
    searchQuery: input.query,
    companyNumber: summary?.companyNumber ?? match?.companyNumber ?? null,
    connectId: summary?.connectId ?? match?.connectId ?? input.connectId ?? null,
    companyName: summary?.companyName ?? match?.name ?? null,
    companyStatus: summary?.companyStatus ?? match?.status ?? null,
    creditScore: summary?.creditScore ?? null,
    ratingBand: summary?.ratingBand ?? null,
    creditLimit: summary?.creditLimit ?? null,
    yearsTrading: summary?.yearsTrading ?? null,
    ccjCount12m: summary?.ccjCount12m ?? null,
    ccjValue12m: summary?.ccjValue12m ?? null,
    monthlyRental: input.monthlyRental ?? null,
    decision: evaluation.decision,
    reasons: evaluation.reasons,
    hubspotDealId: input.hubSpotDealId ?? null,
    hubspotSyncStatus: input.hubSpotDealId ? "pending" : "not_requested",
    environment: summary?.environment ?? getCreditsafeEnvironment(),
    rawReport: reportDetails?.rawReport ?? null,
  }).returning();

  const { check, warning } = await writeCheckToHubSpot(
    saved!,
    rules.referralOwnerId,
  );
  return {
    check: toCreditCheckRecord(check, rules.recheckAfterDays),
    hubspotWarning: warning,
  };
}

async function runCreditCheck(
  input: {
    query: string;
    connectId?: string;
    monthlyRental?: number;
    hubSpotDealId?: string;
    unresolvedMatch?: boolean;
  },
  req: Request,
) {
  const result = await searchCreditsafeCompanies(input.query, req.log);
  const matches = result.matches;

  if (input.connectId) {
    const selected = matches.find(match => match.connectId === input.connectId);
    if (!selected) {
      throw new CreditsafeError("Choose a company from the current search results.", 400);
    }
    const details = await getCreditsafeCompanyReportDetails(selected.connectId, req.log);
    const saved = await saveCheck(input, req, "resolved", details, selected);
    return { matches, selectionRequired: false, ...saved };
  }

  if (matches.length > 1 && !input.unresolvedMatch) {
    return { matches, selectionRequired: true, check: null, hubspotWarning: null };
  }
  if (matches.length > 1 && input.unresolvedMatch) {
    return {
      matches,
      selectionRequired: false,
      ...await saveCheck(input, req, "unresolved", null),
    };
  }
  if (matches.length === 0) {
    return {
      matches,
      selectionRequired: false,
      ...await saveCheck(input, req, "no_match", null),
    };
  }

  const selected = matches[0]!;
  const details = await getCreditsafeCompanyReportDetails(selected.connectId, req.log);
  return {
    matches,
    selectionRequired: false,
    ...await saveCheck(input, req, "resolved", details, selected),
  };
}

router.post("/companies-house/search", async (req, res) => {
  const parsed = SearchCompaniesHouseBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter at least two characters to search Companies House." });
    return;
  }

  try {
    const result = { matches: await searchCompaniesHouseCompanies(parsed.data.query) };
    res.json(SearchCompaniesHouseResponse.parse(result));
  } catch (error) {
    if (error instanceof CompaniesHouseError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    req.log.error({ operation: "company search", errorType: error instanceof Error ? error.name : "unknown" }, "Companies House search failed");
    res.status(502).json({ error: "Companies House could not complete the search. Try again shortly." });
  }
});

router.get("/companies-house/company/:companyNumber", async (req, res) => {
  const parsed = GetCompaniesHouseCompanyParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter a valid Companies House number." });
    return;
  }

  try {
    const result = await getCompaniesHouseCompany(parsed.data.companyNumber);
    res.json(GetCompaniesHouseCompanyResponse.parse(result));
  } catch (error) {
    if (error instanceof CompaniesHouseError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    req.log.error({ operation: "company profile", errorType: error instanceof Error ? error.name : "unknown" }, "Companies House company profile failed");
    res.status(502).json({ error: "Companies House could not load the company profile. Try again shortly." });
  }
});

router.post("/companies/search", async (req, res) => {
  const parsed = SearchAccountsCompanyBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter a company name or a valid UK company number." });
    return;
  }

  try {
    const result = await searchCreditsafeCompanies(parsed.data.query, req.log);
    res.json(SearchAccountsCompanyResponse.parse(result));
  } catch (error) {
    if (error instanceof CreditsafeError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    req.log.error({ operation: "company search", errorType: error instanceof Error ? error.name : "unknown" }, "Creditsafe company search failed");
    res.status(502).json({ error: "Creditsafe company search failed. Try again shortly." });
  }
});

router.post("/companies/report", async (req, res) => {
  const parsed = RequestAccountsCompanyReportBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Choose a company from the search results." });
    return;
  }

  try {
    const report = await getCreditsafeCompanyReport(parsed.data.connectId, req.log);
    res.json(RequestAccountsCompanyReportResponse.parse(report));
  } catch (error) {
    if (error instanceof CreditsafeError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    req.log.error({ operation: "company report", errorType: error instanceof Error ? error.name : "unknown" }, "Creditsafe company report request failed");
    res.status(502).json({ error: "Creditsafe report could not be retrieved. Try again shortly." });
  }
});

router.post("/credit-checks/run", async (req, res) => {
  const parsed = RunAccountsCreditCheckBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter a company name or choose a valid Creditsafe match." });
    return;
  }
  try {
    res.json(RunAccountsCreditCheckResponse.parse(await runCreditCheck({
      ...parsed.data,
      query: parsed.data.query.trim(),
    }, req)));
  } catch (error) {
    if (error instanceof CreditsafeError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    req.log.error({ operation: "credit_check_run", errorType: error instanceof Error ? error.name : "UnknownError" }, "Creditsafe check could not be saved");
    res.status(502).json({ error: "The credit check could not be completed. Try again shortly." });
  }
});

router.get("/credit-checks", async (req, res) => {
  const parsed = GetAccountsCreditChecksQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Check history search is invalid." });
    return;
  }
  const [rules, checks] = await Promise.all([
    ensureCreditCheckRules(),
    findCreditChecks(parsed.data.search),
  ]);
  res.json(GetAccountsCreditChecksResponse.parse({
    checks: checks.map(check => toCreditCheckRecord(check, rules.recheckAfterDays)),
  }));
});

router.post("/credit-checks/:checkId/recheck", async (req, res) => {
  const parsed = RecheckAccountsCreditCheckParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Choose a valid saved credit check." });
    return;
  }
  const [previous] = await db.select().from(creditChecks).where(eq(creditChecks.id, parsed.data.checkId));
  if (!previous) {
    res.status(404).json({ error: "Saved credit check was not found." });
    return;
  }
  try {
    const result = await runCreditCheck({
      query: previous.searchQuery,
      ...(previous.connectId ? { connectId: previous.connectId } : {}),
      ...(previous.monthlyRental !== null ? { monthlyRental: previous.monthlyRental } : {}),
      ...(previous.hubspotDealId ? { hubSpotDealId: previous.hubspotDealId } : {}),
    }, req);
    res.json(RecheckAccountsCreditCheckResponse.parse(result));
  } catch (error) {
    if (error instanceof CreditsafeError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    req.log.error({ operation: "credit_check_recheck", errorType: error instanceof Error ? error.name : "UnknownError" }, "Creditsafe recheck failed");
    res.status(502).json({ error: "The credit check could not be refreshed. Try again shortly." });
  }
});

router.post("/credit-checks/:checkId/override", requireAdmin, async (req, res) => {
  const params = OverrideAccountsCreditCheckParams.safeParse(req.params);
  const body = OverrideAccountsCreditCheckBody.safeParse(req.body);
  if (!params.success || !body.success || !body.data.note.trim()) {
    res.status(400).json({ error: "Choose an override decision and enter a note." });
    return;
  }
  const [existing] = await db.select().from(creditChecks).where(eq(creditChecks.id, params.data.checkId));
  if (!existing) {
    res.status(404).json({ error: "Saved credit check was not found." });
    return;
  }
  if (existing.decision !== "REFER") {
    res.status(400).json({ error: "Only referred checks can be overridden." });
    return;
  }
  const [updated] = await db.update(creditChecks).set({
    overrideDecision: body.data.decision,
    overrideBy: currentUser(req).username ?? "admin",
    overrideNote: body.data.note.trim(),
  }).where(eq(creditChecks.id, existing.id)).returning();
  const rules = await ensureCreditCheckRules();
  const result = await writeCheckToHubSpot(updated!, rules.referralOwnerId);
  res.json(OverrideAccountsCreditCheckResponse.parse(
    toCreditCheckRecord(result.check, rules.recheckAfterDays),
  ));
});

router.get("/credit-checks/settings", requireAdmin, async (_req, res) => {
  const rules = await ensureCreditCheckRules();
  res.json(GetAccountsCreditCheckSettingsResponse.parse(toCreditCheckSettings(rules)));
});

router.patch("/credit-checks/settings", requireAdmin, async (req, res) => {
  const parsed = UpdateAccountsCreditCheckSettingsBody.safeParse(req.body);
  if (!parsed.success || Object.keys(parsed.data ?? {}).length === 0) {
    res.status(400).json({ error: "Change at least one valid Creditsafe decision rule." });
    return;
  }
  const current = await ensureCreditCheckRules();
  const next = { ...current, ...parsed.data };
  if (next.approveMinScore <= next.declineBelowScore) {
    res.status(400).json({ error: "The approval score must be higher than the decline score." });
    return;
  }
  const [updated] = await db.insert(creditCheckRules).values({
    id: "default",
    approveMinScore: next.approveMinScore,
    declineBelowScore: next.declineBelowScore,
    minYearsTradingForApprove: next.minYearsTradingForApprove,
    ccjLookbackMonths: next.ccjLookbackMonths,
    creditLimitMonthsOfRental: next.creditLimitMonthsOfRental,
    recheckAfterDays: next.recheckAfterDays,
    referralOwnerId: next.referralOwnerId,
    updatedBy: currentUser(req).username ?? "admin",
  }).onConflictDoUpdate({
    target: creditCheckRules.id,
    set: {
      approveMinScore: next.approveMinScore,
      declineBelowScore: next.declineBelowScore,
      minYearsTradingForApprove: next.minYearsTradingForApprove,
      ccjLookbackMonths: next.ccjLookbackMonths,
      creditLimitMonthsOfRental: next.creditLimitMonthsOfRental,
      recheckAfterDays: next.recheckAfterDays,
      referralOwnerId: next.referralOwnerId,
      updatedBy: currentUser(req).username ?? "admin",
      updatedAt: new Date(),
    },
  }).returning();
  res.json(UpdateAccountsCreditCheckSettingsResponse.parse(toCreditCheckSettings(updated!)));
});

router.get("/hubspot/deals", async (req, res) => {
  const parsed = SearchAccountsHubSpotDealsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Enter at least two characters to search HubSpot deals." });
    return;
  }
  try {
    res.json(SearchAccountsHubSpotDealsResponse.parse({
      deals: await searchHubSpotDeals(parsed.data.query),
    }));
  } catch (error) {
    if (error instanceof HubSpotAccountsError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    req.log.error({ operation: "credit_check_hubspot_deals", errorType: error instanceof Error ? error.name : "UnknownError" }, "HubSpot deal search failed");
    res.status(502).json({ error: "HubSpot deals could not be searched. Try again shortly." });
  }
});

router.get("/hubspot/owners", async (req, res): Promise<void> => {
  try {
    res.json(GetAccountsHubSpotOwnersResponse.parse({
      owners: await fetchHubSpotOwners(),
    }));
  } catch (error) {
    if (error instanceof HubSpotAccountsError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    req.log.error({ operation: "credit_check_hubspot_owners", errorType: error instanceof Error ? error.name : "UnknownError" }, "HubSpot owner list failed");
    res.status(502).json({ error: "HubSpot owners could not be loaded. Try again shortly." });
  }
});

export default router;
