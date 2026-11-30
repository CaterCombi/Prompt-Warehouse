import type { logger } from "./logger.js";
import type { JoblogicAllJobsUploadError } from "./joblogicAllJobsReport.js";
import type { JoblogicAllJobsUploadResult } from "./joblogicAllJobsReport.js";
import type {
  JoblogicAllJobsReportEarlyWarning,
  JoblogicAllJobsReportFile,
} from "./joblogicAllJobsReportCore.js";

export const JOBLOGIC_REPORT_TIME_ZONE = "Europe/London";
export const JOBLOGIC_REPORT_HOUR = 16;
export const JOBLOGIC_REPORT_MINUTE = 0;

type MonthlyAllJobsReportRunResult =
  | JoblogicAllJobsUploadResult
  | { status: "not_due" };

type MonthlyAllJobsReportSchedulerDependencies = {
  ready: boolean;
  isProduction: boolean;
  getMaxAgeDays: () => Promise<number>;
  warningReady: boolean;
  getWarningLeadDays: () => Promise<number>;
  inspectNewestReport: () => Promise<JoblogicAllJobsReportFile | null>;
  buildEarlyWarning: (
    report: JoblogicAllJobsReportFile,
    maxAgeDays: number,
    warningLeadDays: number,
    now: Date,
  ) => JoblogicAllJobsReportEarlyWarning | null;
  sendEarlyWarning: (warning: JoblogicAllJobsReportEarlyWarning) => Promise<unknown>;
  runReport: (maxAgeDays: number) => Promise<MonthlyAllJobsReportRunResult>;
  recordObservation: (
    result: JoblogicAllJobsUploadResult,
    maxAgeDays: number,
  ) => Promise<void>;
  recordCheckOutcome: (status: "success" | "failed") => Promise<void>;
  isUploadError: (error: unknown) => error is JoblogicAllJobsUploadError;
  startDaily: (
    run: () => Promise<unknown>,
    timeZone: string,
    hour: number,
    minute: number,
    onError: (error: unknown) => void,
  ) => unknown;
  log: Pick<typeof logger, "info" | "warn" | "error">;
};

export function scheduleMonthlyAllJobsReport({
  ready,
  isProduction,
  getMaxAgeDays,
  warningReady,
  getWarningLeadDays,
  inspectNewestReport,
  buildEarlyWarning,
  sendEarlyWarning,
  runReport,
  recordObservation,
  recordCheckOutcome,
  isUploadError,
  startDaily,
  log,
}: MonthlyAllJobsReportSchedulerDependencies): void {
  if (ready && isProduction) {
    let inFlight = false;
    const saveCheckOutcome = async (status: "success" | "failed") => {
      try {
        await recordCheckOutcome(status);
      } catch {
        log.error(
          { status },
          "Monthly Joblogic All Jobs check outcome could not be saved",
        );
      }
    };
    const run = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        let maxAgeDays: number;
        try {
          maxAgeDays = await getMaxAgeDays();
        } catch (error) {
          await saveCheckOutcome("failed");
          log.error({
            errorType: error instanceof Error ? error.name : "UnknownError",
          }, "Monthly Joblogic All Jobs check was skipped because its age limit could not be loaded");
          return;
        }
        if (warningReady) {
          try {
            const warningLeadDays = await getWarningLeadDays();
            if (warningLeadDays > 0) {
              const newestReport = await inspectNewestReport();
              if (newestReport) {
                const warning = buildEarlyWarning(
                  newestReport,
                  maxAgeDays,
                  warningLeadDays,
                  new Date(),
                );
                if (warning) await sendEarlyWarning(warning);
              }
            }
          } catch (error) {
            log.error({
              errorType: error instanceof Error ? error.name : "UnknownError",
            }, "Joblogic All Jobs early-warning check failed");
          }
        }
        const result = await runReport(maxAgeDays);
        if (result.status === "not_due") return;
        await saveCheckOutcome("success");
        try {
          await recordObservation(result, maxAgeDays);
        } catch (error) {
          log.error({
            error: error instanceof Error ? error.message : "Unknown observation storage error",
          }, "Monthly Joblogic All Jobs report status could not be saved");
        }
        if (result.status === "no_report") {
          log.error(
            { stage: "ftp_list" },
            "Monthly Joblogic All Jobs upload failed: no All Jobs_*.csv file was found in the FTP login folder",
          );
          return;
        }
        if (result.status === "stale") {
          log.warn({
            filename: result.filename,
            sourceModifiedAt: result.sourceModifiedAt,
            ageDays: result.ageDays,
            maxAgeDays: result.maxAgeDays,
          }, "Newest Joblogic All Jobs report is stale; it was not uploaded");
          return;
        }
        if (result.status === "already_uploaded") {
          const alreadyUploadedFields = {
            filename: result.filename,
            sourceModifiedAt: result.sourceModifiedAt,
            sourceSizeBytes: result.sourceSizeBytes,
            sharePointSizeBytes: result.sharePointSizeBytes,
            sizeMatches: result.sizeMatches,
          };
          if (result.sizeMatches) {
            log.info(
              alreadyUploadedFields,
              "Monthly Joblogic All Jobs report already exists in SharePoint; it was not replaced",
            );
          } else {
            log.warn(
              alreadyUploadedFields,
              "A same-name Joblogic All Jobs file exists in SharePoint with a different size; it was not replaced",
            );
          }
          return;
        }
        log.info({
          filename: result.filename,
          sourceModifiedAt: result.sourceModifiedAt,
          sourceSizeBytes: result.sourceSizeBytes,
          sharePointSizeBytes: result.sharePointSizeBytes,
        }, "Monthly Joblogic All Jobs report uploaded and verified in SharePoint");
      } catch (error) {
        await saveCheckOutcome("failed");
        if (isUploadError(error)) {
          log.error({
            stage: error.stage,
            httpStatus: error.httpStatus,
          }, "Monthly Joblogic All Jobs report transfer failed");
        } else {
          log.error({
            errorType: error instanceof Error ? error.name : "UnknownError",
          }, "Monthly Joblogic All Jobs schedule check failed");
        }
      } finally {
        inFlight = false;
      }
    };

    void run();
    startDaily(
      run,
      JOBLOGIC_REPORT_TIME_ZONE,
      JOBLOGIC_REPORT_HOUR,
      JOBLOGIC_REPORT_MINUTE,
      error => log.error(
        { errorType: error instanceof Error ? error.name : "UnknownError" },
        "Monthly Joblogic All Jobs schedule timer failed",
      ),
    );
    log.info({
      hour: JOBLOGIC_REPORT_HOUR,
      minute: JOBLOGIC_REPORT_MINUTE,
      timeZone: JOBLOGIC_REPORT_TIME_ZONE,
      rule: "last working day of each month; England and Wales bank holidays excluded",
    }, "Monthly Joblogic All Jobs report upload scheduled");
    if (warningReady) {
      log.info("Joblogic All Jobs early-warning emails are enabled");
    } else {
      log.info("Joblogic All Jobs early-warning emails are disabled because no manager recipient is configured");
    }
  } else if (ready) {
    log.info("Monthly Joblogic All Jobs report upload is disabled outside Railway production");
  } else if (isProduction) {
    log.error(
      "Monthly Joblogic All Jobs report upload is disabled because FTP or SharePoint credentials are not configured",
    );
  }
}
