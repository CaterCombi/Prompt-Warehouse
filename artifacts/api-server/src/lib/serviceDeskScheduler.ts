import { db } from "@workspace/db";
import { serviceDeskIngestionLog } from "@workspace/db/schema";
import { logger } from "./logger.js";
import { runServiceDeskFtpSync, runServiceDeskHubSpotSync } from "./serviceDeskIngestion.js";
import {
  runServiceDeskRentalReminderEmails,
  sendJoblogicAllJobsReportEarlyWarning,
} from "./serviceDeskReminderEmails.js";
import {
  JoblogicAllJobsUploadError,
  inspectNewestAllJobsReport,
  uploadNewestAllJobsReport,
} from "./joblogicAllJobsReport.js";
import {
  assessAllJobsReportEarlyWarning,
  buildMonthlyAllJobsReportObservation,
  isLastWorkingDayOfLondonMonth,
  isLondonAtOrAfterTime,
  parseEnglandAndWalesBankHolidayDates,
} from "./joblogicAllJobsReportCore.js";
import {
  getJoblogicAllJobsReportMaxAgeDays,
  getJoblogicAllJobsReportWarningLeadDays,
} from "./joblogicAllJobsReportSettings.js";
import {
  scheduleMonthlyAllJobsReport,
  JOBLOGIC_REPORT_HOUR,
  JOBLOGIC_REPORT_MINUTE,
  JOBLOGIC_REPORT_TIME_ZONE,
} from "./joblogicAllJobsReportSchedulerCore.js";
import {
  DAILY_FTP_REFRESH_HOUR,
  DAILY_FTP_REFRESH_MINUTE,
  DAILY_FTP_REFRESH_TIME_ZONE,
  DAILY_RENTAL_REMINDER_HOUR,
  DAILY_RENTAL_REMINDER_MINUTE,
  DAILY_RENTAL_REMINDER_TIME_ZONE,
  resolveFtpPollIntervalMs,
  startDailyPolling,
  startFtpPolling,
} from "./serviceDeskSchedulerCore.js";

const UK_BANK_HOLIDAY_URL = "https://www.gov.uk/bank-holidays.json";
const BANK_HOLIDAY_CACHE_MS = 12 * 60 * 60 * 1000;
let cachedBankHolidayDates: { fetchedAt: number; dates: Set<string> } | null = null;

export async function getEnglandAndWalesBankHolidayDates(): Promise<Set<string>> {
  const now = Date.now();
  if (cachedBankHolidayDates && now - cachedBankHolidayDates.fetchedAt < BANK_HOLIDAY_CACHE_MS) {
    return cachedBankHolidayDates.dates;
  }

  const response = await fetch(UK_BANK_HOLIDAY_URL);
  if (!response.ok) {
    throw new Error(`GOV.UK bank holiday calendar returned HTTP ${response.status}`);
  }
  const dates = parseEnglandAndWalesBankHolidayDates(await response.json());
  cachedBankHolidayDates = { fetchedAt: now, dates };
  return dates;
}

async function runMonthlyAllJobsReportIfDue(maxAgeDays: number) {
  const now = new Date();
  if (!isLondonAtOrAfterTime(now, JOBLOGIC_REPORT_HOUR, JOBLOGIC_REPORT_MINUTE)) {
    return { status: "not_due" as const };
  }

  const bankHolidayDates = await getEnglandAndWalesBankHolidayDates();
  if (!isLastWorkingDayOfLondonMonth(now, bankHolidayDates)) {
    return { status: "not_due" as const };
  }

  return uploadNewestAllJobsReport(maxAgeDays);
}

async function recordMonthlyAllJobsReportObservation(
  result: Awaited<ReturnType<typeof uploadNewestAllJobsReport>>,
  maxAgeDays: number,
): Promise<void> {
  const observedAt = new Date();
  const observation = buildMonthlyAllJobsReportObservation(result, observedAt, maxAgeDays);
  await db.insert(serviceDeskIngestionLog).values({
    source: "joblogic_all_jobs",
    status: observation.status,
    metadata: { kind: "monthly_all_jobs_report", source: "joblogic_ftp", ...observation },
    createdAt: observedAt,
  });
}

async function recordMonthlyAllJobsReportCheckOutcome(
  status: "success" | "failed",
): Promise<void> {
  const checkedAt = new Date();
  await db.insert(serviceDeskIngestionLog).values({
    source: "joblogic_all_jobs",
    status: status === "success" ? "success" : "error",
    metadata: {
      kind: "monthly_all_jobs_check",
      outcome: status,
      checkedAt: checkedAt.toISOString(),
    },
    createdAt: checkedAt,
  });
}

/** Poll FTP frequently; keep HubSpot on its original daily 06:00 schedule. */
export function scheduleServiceDeskSync(): void {
  const hubspotReady = Boolean(process.env.HUBSPOT_TOKEN);
  const ftpReady = Boolean(process.env.FTP_HOST && process.env.FTP_USER && process.env.FTP_PASSWORD);
  const rentalRemindersReady = Boolean(process.env.SERVICE_DESK_REMINDER_RECIPIENT_EMAIL);
  const monthlyAllJobsReportReady = Boolean(
    process.env.FTP_PASSWORD
    && process.env.AZURE_TENANT_ID
    && process.env.AZURE_CLIENT_ID
    && process.env.AZURE_CLIENT_SECRET,
  );
  if (!hubspotReady && !ftpReady && !rentalRemindersReady && !monthlyAllJobsReportReady) {
    logger.info("Service Desk scheduler disabled because integration credentials are incomplete");
    return;
  }

  if (ftpReady) {
    try {
      const intervalMs = resolveFtpPollIntervalMs(process.env.SERVICE_DESK_FTP_POLL_INTERVAL_MINUTES);
      logger.info({ intervalMinutes: intervalMs / 60_000 }, "Service Desk FTP polling enabled");
      startFtpPolling(
        runServiceDeskFtpSync,
        intervalMs,
        error => logger.error({ error }, "Scheduled Service Desk FTP poll failed"),
      );
      const runDailyFtpRefresh = async (retry = 0): Promise<void> => {
        const result = await runServiceDeskFtpSync();
        if (result.locked && retry < 3) {
          logger.warn("Daily Service Desk FTP refresh delayed because another sync is in progress");
          setTimeout(() => {
            void runDailyFtpRefresh(retry + 1).catch(error =>
              logger.error({ error }, "Scheduled daily Service Desk FTP refresh failed"),
            );
          }, 60_000).unref();
        } else if (result.locked) {
          logger.error("Daily Service Desk FTP refresh could not start after three retries");
        }
      };
      startDailyPolling(
        runDailyFtpRefresh,
        DAILY_FTP_REFRESH_TIME_ZONE,
        DAILY_FTP_REFRESH_HOUR,
        DAILY_FTP_REFRESH_MINUTE,
        error => logger.error({ error }, "Scheduled daily Service Desk FTP refresh failed"),
      );
      logger.info({
        hour: DAILY_FTP_REFRESH_HOUR,
        minute: DAILY_FTP_REFRESH_MINUTE,
        timeZone: DAILY_FTP_REFRESH_TIME_ZONE,
      }, "Daily Service Desk FTP refresh scheduled");
    } catch (error) {
      logger.error({ error }, "Service Desk FTP polling disabled because its interval configuration is invalid");
    }
  }

  if (hubspotReady) {
    let hubspotRetryScheduled = false;
    const runHubSpotSync = () => {
      if (hubspotRetryScheduled) return;
      void runServiceDeskHubSpotSync().then(result => {
        if (result.locked) {
          logger.warn("Scheduled HubSpot sync delayed because another Service Desk sync is in progress");
          hubspotRetryScheduled = true;
          setTimeout(() => {
            hubspotRetryScheduled = false;
            runHubSpotSync();
          }, 60_000).unref();
        }
      }).catch(error => logger.error({ error }, "Scheduled Service Desk HubSpot sync failed"));
    };
    const now = new Date();
    const next = new Date(now);
    next.setHours(6, 0, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    setTimeout(() => {
      runHubSpotSync();
      setInterval(runHubSpotSync, 24 * 60 * 60 * 1000).unref();
    }, next.getTime() - now.getTime()).unref();
  }

  if (rentalRemindersReady && process.env.NODE_ENV === "production") {
    void runServiceDeskRentalReminderEmails().catch(error =>
      logger.error({ error }, "Startup rental service reminder email check failed"),
    );
    startDailyPolling(
      runServiceDeskRentalReminderEmails,
      DAILY_RENTAL_REMINDER_TIME_ZONE,
      DAILY_RENTAL_REMINDER_HOUR,
      DAILY_RENTAL_REMINDER_MINUTE,
      error => logger.error({ error }, "Scheduled rental service reminder email check failed"),
    );
    logger.info({
      hour: DAILY_RENTAL_REMINDER_HOUR,
      minute: DAILY_RENTAL_REMINDER_MINUTE,
      timeZone: DAILY_RENTAL_REMINDER_TIME_ZONE,
    }, "Daily rental service reminder email check scheduled");
  } else if (rentalRemindersReady) {
    logger.info("Rental service reminder emails are disabled outside production");
  }

  const isRailwayProduction = process.env.RAILWAY_ENVIRONMENT_NAME === "production";
  scheduleMonthlyAllJobsReport({
    ready: monthlyAllJobsReportReady,
    isProduction: isRailwayProduction,
    getMaxAgeDays: getJoblogicAllJobsReportMaxAgeDays,
    warningReady: Boolean(
      ftpReady && process.env.SERVICE_DESK_REMINDER_RECIPIENT_EMAIL?.trim(),
    ),
    getWarningLeadDays: getJoblogicAllJobsReportWarningLeadDays,
    inspectNewestReport: inspectNewestAllJobsReport,
    buildEarlyWarning: (report, maxAgeDays, warningLeadDays, now) => {
      const assessment = assessAllJobsReportEarlyWarning(
        new Date(report.sourceModifiedAt),
        now,
        maxAgeDays,
        warningLeadDays,
      );
      return assessment.shouldWarn
        ? {
            ...report,
            ageDays: assessment.ageDays,
            maxAgeDays: assessment.maxAgeDays,
            remainingDays: assessment.remainingDays,
          }
        : null;
    },
    sendEarlyWarning: sendJoblogicAllJobsReportEarlyWarning,
    runReport: runMonthlyAllJobsReportIfDue,
    recordObservation: recordMonthlyAllJobsReportObservation,
    recordCheckOutcome: recordMonthlyAllJobsReportCheckOutcome,
    isUploadError: (error): error is JoblogicAllJobsUploadError =>
      error instanceof JoblogicAllJobsUploadError,
    startDaily: startDailyPolling,
    log: logger,
  });
}
