import { createInsertSchema } from "drizzle-zod";
import {
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { z } from "zod/v4";

export const creditChecks = pgTable("credit_checks", {
  id: serial("id").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  checkedBy: text("checked_by").notNull(),
  searchQuery: text("search_query").notNull(),
  companyNumber: text("company_number"),
  connectId: text("connect_id"),
  companyName: text("company_name"),
  companyStatus: text("company_status"),
  creditScore: doublePrecision("credit_score"),
  ratingBand: text("rating_band"),
  creditLimit: doublePrecision("credit_limit"),
  yearsTrading: doublePrecision("years_trading"),
  ccjCount12m: integer("ccj_count_12m"),
  ccjValue12m: doublePrecision("ccj_value_12m"),
  monthlyRental: doublePrecision("monthly_rental"),
  decision: text("decision").notNull(),
  reasons: jsonb("reasons").$type<string[]>().notNull().default([]),
  overrideDecision: text("override_decision"),
  overrideBy: text("override_by"),
  overrideNote: text("override_note"),
  hubspotCompanyId: text("hubspot_company_id"),
  hubspotDealId: text("hubspot_deal_id"),
  hubspotSyncStatus: text("hubspot_sync_status").notNull().default("not_requested"),
  hubspotSyncError: text("hubspot_sync_error"),
  environment: text("environment").notNull().default("sandbox"),
  rawReport: jsonb("raw_report").$type<Record<string, unknown> | null>(),
}, table => [
  index("credit_checks_created_idx").on(table.createdAt),
  index("credit_checks_company_number_idx").on(table.companyNumber),
  index("credit_checks_connect_id_idx").on(table.connectId),
  index("credit_checks_hubspot_deal_idx").on(table.hubspotDealId),
]);

export const creditCheckRules = pgTable("credit_check_rules", {
  id: text("id").primaryKey().default("default"),
  approveMinScore: integer("approve_min_score").notNull().default(51),
  declineBelowScore: integer("decline_below_score").notNull().default(30),
  minYearsTradingForApprove: doublePrecision("min_years_trading_for_approve").notNull().default(2),
  ccjLookbackMonths: integer("ccj_lookback_months").notNull().default(12),
  creditLimitMonthsOfRental: integer("credit_limit_months_of_rental").notNull().default(6),
  recheckAfterDays: integer("recheck_after_days").notNull().default(90),
  referralOwnerId: text("referral_owner_id"),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertCreditCheckSchema = createInsertSchema(creditChecks).omit({ id: true, createdAt: true });
export type InsertCreditCheck = z.infer<typeof insertCreditCheckSchema>;
export type CreditCheck = typeof creditChecks.$inferSelect;
export type CreditCheckRule = typeof creditCheckRules.$inferSelect;
