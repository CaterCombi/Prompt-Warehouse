import { eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { serviceDeskJoblogicReportSettings } from "@workspace/db/schema";
import {
  ALL_JOBS_REPORT_MAX_AGE_DAYS_ENV,
  resolveAllJobsReportWarningLeadDays,
  resolveAllJobsReportMaxAgeDays,
  validateAllJobsReportMaxAgeDays,
} from "./joblogicAllJobsReportCore.js";

const SETTING_ID = "monthly_all_jobs_report";

export type JoblogicAllJobsReportAgeSetting = {
  maxAgeDays: number;
  source: "manager" | "environment" | "default";
  updatedAt: string | null;
  updatedBy: string | null;
};

export async function getJoblogicAllJobsReportAgeSetting(): Promise<JoblogicAllJobsReportAgeSetting> {
  const [savedSetting] = await db
    .select()
    .from(serviceDeskJoblogicReportSettings)
    .where(eq(serviceDeskJoblogicReportSettings.id, SETTING_ID))
    .limit(1);

  if (savedSetting) {
    return {
      maxAgeDays: validateAllJobsReportMaxAgeDays(savedSetting.maxAgeDays),
      source: "manager",
      updatedAt: savedSetting.updatedAt.toISOString(),
      updatedBy: savedSetting.updatedBy,
    };
  }

  const environmentValue = process.env[ALL_JOBS_REPORT_MAX_AGE_DAYS_ENV];
  return {
    maxAgeDays: resolveAllJobsReportMaxAgeDays(environmentValue),
    source: environmentValue === undefined ? "default" : "environment",
    updatedAt: null,
    updatedBy: null,
  };
}

export async function getJoblogicAllJobsReportMaxAgeDays(): Promise<number> {
  return (await getJoblogicAllJobsReportAgeSetting()).maxAgeDays;
}

export async function getJoblogicAllJobsReportWarningLeadDays(): Promise<number> {
  return resolveAllJobsReportWarningLeadDays();
}

export async function saveJoblogicAllJobsReportAgeSetting(
  maxAgeDays: unknown,
  updatedBy: string,
): Promise<JoblogicAllJobsReportAgeSetting> {
  const validatedMaxAgeDays = validateAllJobsReportMaxAgeDays(maxAgeDays);
  const updatedAt = new Date();
  await db
    .insert(serviceDeskJoblogicReportSettings)
    .values({
      id: SETTING_ID,
      maxAgeDays: validatedMaxAgeDays,
      updatedBy,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: serviceDeskJoblogicReportSettings.id,
      set: { maxAgeDays: validatedMaxAgeDays, updatedBy, updatedAt },
    });

  return {
    maxAgeDays: validatedMaxAgeDays,
    source: "manager",
    updatedAt: updatedAt.toISOString(),
    updatedBy,
  };
}
