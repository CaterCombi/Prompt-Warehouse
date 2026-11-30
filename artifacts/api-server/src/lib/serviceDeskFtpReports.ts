import { createHash } from "node:crypto";

const scheduleReportTitles = new Set([
  "outstanding jobs by engineer",
  "engineer visits past 14 days + future visits",
]);

export function isServiceDeskScheduleFtpFilename(filename: string): boolean {
  const title = filename
    .replace(/\.csv$/i, "")
    .replace(/_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return scheduleReportTitles.has(title);
}

export function serviceDeskFtpFilePath(directory: string, filename: string): string {
  const normalizedDirectory = directory.trim().replace(/\/+$/, "");
  const normalizedFilename = filename.replace(/^\/+/, "");
  return `${normalizedDirectory}/${normalizedFilename}` || `/${normalizedFilename}`;
}
const futureClockSkewMs = 15 * 60 * 1000;
const scheduleFileMaxAgeMs = 24 * 60 * 60 * 1000;

export type ProcessedFtpReport = {
  contentSha256: string | null;
  processedAt: Date | string;
};

export type FtpReportContentState = "new" | "changed" | "unchanged" | "legacy-unchanged";

export function serviceDeskFtpReportFamily(filename: string): string | null {
  if (isServiceDeskScheduleFtpFilename(filename)) return "outstanding jobs by engineer";

  const lower = filename.toLowerCase();
  return [
    "outstanding jobs logged today or before",
    "all jobs",
    "all sites",
    "all assets",
  ].find(prefix => lower.startsWith(prefix) && lower.endsWith(".csv")) ?? null;
}

export function serviceDeskFtpContentSha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function classifyFtpReportContent(
  processed: ProcessedFtpReport | null,
  contentSha256: string,
  modifiedAt: Date | null | undefined,
): FtpReportContentState {
  if (!processed) return "new";
  if (processed.contentSha256 === contentSha256) return "unchanged";
  if (processed.contentSha256) return "changed";

  const modifiedTime = modifiedAt?.getTime() ?? Number.NaN;
  const processedTime = processed.processedAt instanceof Date
    ? processed.processedAt.getTime()
    : new Date(processed.processedAt).getTime();
  return Number.isFinite(modifiedTime) && Number.isFinite(processedTime) && modifiedTime <= processedTime
    ? "legacy-unchanged"
    : "changed";
}

export function isScheduleFtpFileFresh(
  modifiedAt: Date | null | undefined,
  now: Date = new Date(),
  maxAgeMs: number = scheduleFileMaxAgeMs,
): boolean {
  if (!modifiedAt || Number.isNaN(modifiedAt.getTime())) return false;
  const age = now.getTime() - modifiedAt.getTime();
  return age <= maxAgeMs && age >= -futureClockSkewMs;
}