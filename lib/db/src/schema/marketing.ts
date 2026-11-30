import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const marketingRecommendationOverrides = pgTable("marketing_recommendation_overrides", {
  recommendationId: text("recommendation_id").primaryKey(),
  status: text("status").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const marketingMonthlyReportEmails = pgTable("marketing_monthly_report_emails", {
  reportMonth: text("report_month").primaryKey(),
  status: text("status").notNull(),
  errorMessage: text("error_message"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const insertMarketingRecommendationOverrideSchema = createInsertSchema(marketingRecommendationOverrides);
export type MarketingRecommendationOverride = z.infer<typeof insertMarketingRecommendationOverrideSchema>;