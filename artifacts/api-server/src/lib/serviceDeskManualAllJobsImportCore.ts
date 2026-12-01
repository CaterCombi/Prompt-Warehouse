import {
  buildAllJobsSharePointFilename,
  buildMonthlyAllJobsReportObservation,
  type MonthlyAllJobsReportObservation,
} from "./joblogicAllJobsReportCore.js";

export type ManualAllJobsReportObservation = {
  filename: string;
  uploadedFilename: string;
  receivedAt: string;
  source: "manual_upload";
  observation: MonthlyAllJobsReportObservation;
};

export function prepareManualAllJobsReportObservation(
  uploadedFilename: string,
  receivedAt: Date,
  maxAgeDays: number,
): ManualAllJobsReportObservation {
  const trimmedFilename = uploadedFilename.trim();
  if (!/^All[_ ]Jobs(?:[_ ].*)?\.csv$/i.test(trimmedFilename)) {
    throw new Error("Choose a Joblogic All Jobs CSV export.");
  }
  if (!(receivedAt instanceof Date) || !Number.isFinite(receivedAt.getTime())) {
    throw new Error("A valid upload time is required.");
  }

  const filename = buildAllJobsSharePointFilename(receivedAt);
  const receivedAtIso = receivedAt.toISOString();
  const observation = buildMonthlyAllJobsReportObservation({
    status: "uploaded",
    filename,
    sourceModifiedAt: receivedAtIso,
  }, receivedAt, maxAgeDays);

  return {
    filename,
    uploadedFilename: trimmedFilename,
    receivedAt: receivedAtIso,
    source: "manual_upload",
    observation,
  };
}
